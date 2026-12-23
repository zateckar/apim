use crate::backend_tls::{SecureBackend, TlsPolicy};
use hyper::{Method, StatusCode as Status, Uri};
use serde::Deserialize;
use serde_json::Value;
use std::{
    collections::VecDeque,
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering::Relaxed},
    },
    time::Duration,
};
use tokio::time::Instant;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct WireRetry {
    attempts: usize,
    on: Vec<String>,
    idempotent_only: Option<bool>,
}

pub struct Retry {
    pub attempts: usize,
    pub connect: bool,
    /// `timeout` in `on`. Honoured as the qualification contract states it: a timed-out
    /// attempt is repeated only while the exchange deadline has room, which `proxy_origins` checks
    /// before each attempt. Every attempt shares that one deadline, so in practice the condition
    /// never fires, and a timed-out attempt answers 504 (backend-integration-surface, "A request
    /// times out"). Accepting it keeps the control plane's own default `retries` value servable.
    pub timeout: bool,
    statuses: Vec<Status>,
}

impl Retry {
    pub fn compile(raw: &Value) -> Result<Self, &'static str> {
        let wire: WireRetry =
            serde_json::from_value(raw.clone()).map_err(|_| "invalid retry policy")?;
        // `idempotentOnly: false` stays refused. The control plane refuses it at publish, and the
        // spec says a write is never replayed (rust-gateway-qualification, "a write SHALL NOT be
        // replayed"), which is not honoured elsewhere (`idempotentOnly !== false`).
        if wire.idempotent_only == Some(false)
            || !(1..=8).contains(&wire.attempts)
            || wire.on.is_empty()
        {
            return Err("unsupported retry policy");
        }
        let mut connect = false;
        let mut timeout = false;
        let mut statuses = Vec::new();
        for condition in wire.on {
            match condition.as_str() {
                "connect" => connect = true,
                "502" => statuses.push(Status::BAD_GATEWAY),
                "503" => statuses.push(Status::SERVICE_UNAVAILABLE),
                "504" => statuses.push(Status::GATEWAY_TIMEOUT),
                "timeout" => timeout = true,
                _ => return Err("unsupported retry condition"),
            }
        }
        Ok(Self {
            attempts: wire.attempts,
            connect,
            timeout,
            statuses,
        })
    }

    /// Whether a request with this method may be repeated: the methods RFC 9110 calls idempotent,
    /// which is `isIdempotent` in `shared/policy.ts` and the default `idempotentOnly: true`. The
    /// body is a separate question, answered by whether it was buffered (`proxy_origins`).
    pub fn allows(&self, method: &Method) -> bool {
        matches!(
            *method,
            Method::GET
                | Method::HEAD
                | Method::OPTIONS
                | Method::TRACE
                | Method::PUT
                | Method::DELETE
        )
    }

    pub fn on_status(&self, status: Status) -> bool {
        self.statuses.contains(&status)
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct WireBreaker {
    failures: usize,
    window_sec: u64,
    open_sec: u64,
    half_open_probes: Option<usize>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub struct BreakerSettings {
    failures: usize,
    window: Duration,
    open: Duration,
    probes: usize,
}

impl BreakerSettings {
    pub fn compile(raw: &Value) -> Result<Self, &'static str> {
        let wire: WireBreaker =
            serde_json::from_value(raw.clone()).map_err(|_| "invalid circuit breaker")?;
        let probes = wire.half_open_probes.unwrap_or(1);
        if !(1..=10_000).contains(&wire.failures)
            || wire.window_sec == 0
            || wire.open_sec == 0
            || probes == 0
        {
            return Err("invalid circuit breaker thresholds");
        }
        Ok(Self {
            failures: wire.failures,
            window: Duration::from_secs(wire.window_sec),
            open: Duration::from_secs(wire.open_sec),
            probes,
        })
    }
}

#[derive(Clone, Copy, Default)]
enum Mode {
    #[default]
    Closed,
    Open(Instant),
    HalfOpen,
}

#[derive(Default)]
struct State {
    mode: Mode,
    failures: VecDeque<Instant>,
    in_flight: usize,
    generation: u64,
}

pub struct Breaker {
    pub settings: BreakerSettings,
    state: Mutex<State>,
}

impl Breaker {
    pub fn new(settings: BreakerSettings) -> Self {
        Self {
            settings,
            state: Mutex::default(),
        }
    }

    /// `open` or `half-open` while the breaker refuses or probes the origin; `None` when closed.
    /// Read by `/healthz`, which lists only the breakers that are not closed, as the shared breaker's snapshot
    /// does (`CircuitBreaker.snapshot` in `shared/backend.ts`).
    pub fn open_state(&self) -> Option<&'static str> {
        match self.state.lock().ok()?.mode {
            Mode::Closed => None,
            Mode::Open(_) => Some("open"),
            Mode::HalfOpen => Some("half-open"),
        }
    }

    /// Whether the breaker refuses a request now, read without taking a probe: the test a WebSocket's
    /// backend is chosen by (the first backend whose breaker is not open).
    /// A WebSocket reports no outcome to the breaker, so nothing here settles anything.
    pub fn refuses(&self) -> bool {
        let Ok(state) = self.state.lock() else {
            return true;
        };
        match state.mode {
            Mode::Open(since) => {
                Instant::now().duration_since(since) < self.settings.open || state.in_flight != 0
            }
            Mode::Closed | Mode::HalfOpen => false,
        }
    }

    /// How long until this breaker admits a probe again, while it refuses; `None` unless it is open.
    /// `CircuitBreaker.reopensInMs` (`shared/backend.ts`), which sets the Retry-After of a pool with nothing to try.
    pub fn reopens_in(&self) -> Option<Duration> {
        match self.state.lock().ok()?.mode {
            Mode::Open(since) => Some(
                self.settings
                    .open
                    .saturating_sub(Instant::now().duration_since(since)),
            ),
            Mode::Closed | Mode::HalfOpen => None,
        }
    }

    pub fn admit(&self) -> Option<Attempt<'_>> {
        let mut state = self.state.lock().ok()?;
        let now = Instant::now();
        if let Mode::Open(since) = state.mode {
            if now.duration_since(since) < self.settings.open || state.in_flight != 0 {
                return None;
            }
            state.mode = Mode::HalfOpen;
        }
        let probe = matches!(state.mode, Mode::HalfOpen);
        if probe {
            if state.in_flight >= self.settings.probes {
                return None;
            }
            state.in_flight += 1;
        }
        Some(Attempt {
            breaker: self,
            probe,
            generation: state.generation,
            outcome: None,
        })
    }
}

pub struct Attempt<'a> {
    breaker: &'a Breaker,
    probe: bool,
    generation: u64,
    outcome: Option<bool>,
}

impl Attempt<'_> {
    pub fn settle(mut self, success: bool) {
        self.outcome = Some(success);
    }
}

impl Drop for Attempt<'_> {
    fn drop(&mut self) {
        let Ok(mut state) = self.breaker.state.lock() else {
            return;
        };
        if self.probe {
            state.in_flight -= 1;
        }
        if self.generation != state.generation {
            return;
        }
        let Some(success) = self.outcome else { return };
        if success {
            state.failures.clear();
            if self.probe {
                state.mode = Mode::Closed;
                state.generation += 1;
            }
        } else {
            let now = Instant::now();
            let settings = self.breaker.settings;
            while state
                .failures
                .front()
                .is_some_and(|at| now.duration_since(*at) >= settings.window)
            {
                state.failures.pop_front();
            }
            state.failures.push_back(now);
            if self.probe || state.failures.len() >= settings.failures {
                state.mode = Mode::Open(now);
                state.failures.clear();
                state.generation += 1;
            }
        }
    }
}

pub struct Origin {
    pub uri: Uri,
    pub breaker: Option<Arc<Breaker>>,
    /// Present on an HTTPS origin: its own exception, or the route's policy. An exception naming one
    /// backend must not relax the others (trust-store spec, "An exception names one backend of a pool").
    pub tls: Option<TlsPolicy>,
    /// The client built from `tls` at activation.
    pub secure: Option<Arc<SecureBackend>>,
}

pub struct Rotation {
    orders: Box<[[usize; 8]]>,
    peers: usize,
    cursor: AtomicUsize,
}

impl Rotation {
    pub fn new(weights: impl ExactSizeIterator<Item = usize>) -> Self {
        let peers = weights.len();
        let expanded: Vec<_> = weights
            .enumerate()
            .flat_map(|(index, weight)| std::iter::repeat_n(index, weight.clamp(1, 10)))
            .collect();
        let orders = (0..expanded.len())
            .map(|start| {
                let mut order = [0; 8];
                let mut seen = 0u8;
                let mut count = 0;
                for &index in expanded[start..].iter().chain(&expanded[..start]) {
                    if seen & (1 << index) == 0 {
                        order[count] = index;
                        count += 1;
                        seen |= 1 << index;
                    }
                }
                order
            })
            .collect();
        Self {
            orders,
            peers,
            cursor: AtomicUsize::new(1),
        }
    }

    pub fn next_order(&self) -> &[usize] {
        let next = self.cursor.fetch_add(1, Relaxed) % 1_000_000;
        &self.orders[next % self.orders.len()][..self.peers]
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn weighted_rotation_lists_each_origin_once() {
        let rotation = Rotation::new([2, 1, 1].into_iter());
        assert_eq!(rotation.next_order(), &[0, 1, 2]);
        assert_eq!(rotation.next_order(), &[1, 2, 0]);
        assert_eq!(rotation.next_order(), &[2, 0, 1]);
        assert_eq!(rotation.next_order(), &[0, 1, 2]);
    }

    #[test]
    fn canceled_and_stale_probes_release_slots_without_changing_the_new_generation() {
        let breaker = Breaker::new(BreakerSettings {
            failures: 1,
            window: Duration::from_secs(30),
            open: Duration::ZERO,
            probes: 2,
        });
        breaker.admit().unwrap().settle(false);
        let first = breaker.admit().unwrap();
        let second = breaker.admit().unwrap();
        assert!(breaker.admit().is_none());
        drop(first);
        let third = breaker.admit().unwrap();
        second.settle(false);
        assert!(breaker.admit().is_none());
        third.settle(true);
        assert!(matches!(breaker.state.lock().unwrap().mode, Mode::Open(_)));
        breaker.admit().unwrap().settle(true);
        assert!(matches!(breaker.state.lock().unwrap().mode, Mode::Closed));
    }
}
