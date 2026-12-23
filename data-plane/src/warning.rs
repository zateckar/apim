use crate::{Body, BoxError, Charge, ContentEncoding, Validation, body_admission::Budget};
use bytes::Bytes;
use http_body_util::BodyExt;
use hyper::body::{Body as HttpBody, Frame, SizeHint};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    pin::Pin,
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering::Relaxed},
    },
    task::{Context, Poll, ready},
    time::{Duration, Instant},
};

const SAMPLE_KEYS: usize = 20_000;

#[derive(Clone, Copy, PartialEq, Deserialize)]
#[serde(rename_all = "lowercase")]
enum KeyPart {
    Operation,
    Subscription,
}

#[derive(Clone, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct Sampling {
    rate: f64,
    cold_start: u32,
    always_under_bytes: usize,
    on_failure_escalate_sec: u64,
    key: Vec<KeyPart>,
}

impl Default for Sampling {
    fn default() -> Self {
        Self {
            rate: 0.1,
            cold_start: 20,
            always_under_bytes: 65_536,
            on_failure_escalate_sec: 300,
            key: vec![KeyPart::Operation, KeyPart::Subscription],
        }
    }
}

impl Sampling {
    pub fn valid(&self) -> bool {
        0.0 < self.rate
            && self.rate <= 1.0
            && self.cold_start <= 10_000
            && self.always_under_bytes <= 16 << 20
            && self.on_failure_escalate_sec <= 86_400
    }

    fn key(&self, operation: &str, subscription: Option<&str>) -> String {
        match (
            self.key.contains(&KeyPart::Operation),
            self.key.contains(&KeyPart::Subscription),
        ) {
            (true, true) => format!("{operation}|{}", subscription.unwrap_or("-")),
            (true, false) => operation.to_owned(),
            (false, true) => subscription.unwrap_or("-").to_owned(),
            (false, false) => String::new(),
        }
    }
}

#[derive(Default)]
struct SampleState {
    seen: u32,
    until: Option<Instant>,
}

#[derive(Default)]
pub struct Sampler {
    keys: Mutex<HashMap<String, SampleState>>,
}

pub struct Escalation {
    sampler: Arc<Sampler>,
    key: String,
    duration: Duration,
}

pub struct Sample {
    pub escalation: Option<Escalation>,
}

impl Escalation {
    fn record(self) {
        let mut keys = self.sampler.keys.lock().expect("warning sample keys");
        if keys.len() < SAMPLE_KEYS || keys.contains_key(&self.key) {
            keys.entry(self.key).or_default().until = Some(Instant::now() + self.duration);
        }
    }
}

impl Sampler {
    pub fn select(
        self: &Arc<Self>,
        policy: &Sampling,
        operation: &str,
        subscription: Option<&str>,
        request_id: &[u8],
        bytes: usize,
    ) -> Option<Sample> {
        if policy.rate == 1.0 {
            return Some(Sample { escalation: None });
        }
        let key = policy.key(operation, subscription);
        let selected = bytes <= policy.always_under_bytes
            || self.cold_or_escalated(&key, policy.cold_start)
            || {
                let mut hash = Sha256::new();
                hash.update(key.as_bytes());
                hash.update(b"|");
                hash.update(request_id);
                let digest = hash.finalize();
                let first = u32::from_be_bytes(digest[..4].try_into().expect("SHA256 prefix"));
                f64::from(first) / 4_294_967_296.0 < policy.rate
            };
        selected.then(|| Sample {
            escalation: (policy.on_failure_escalate_sec > 0).then(|| Escalation {
                sampler: self.clone(),
                key,
                duration: Duration::from_secs(policy.on_failure_escalate_sec),
            }),
        })
    }

    fn cold_or_escalated(&self, key: &str, cold: u32) -> bool {
        let mut keys = self.keys.lock().expect("warning sample keys");
        if let Some(state) = keys.get_mut(key) {
            if state.until.is_some_and(|until| until > Instant::now()) {
                return true;
            }
            state.seen = state.seen.saturating_add(1);
            return state.seen <= cold;
        }
        if keys.len() < SAMPLE_KEYS {
            keys.insert(
                key.to_owned(),
                SampleState {
                    seen: 1,
                    until: None,
                },
            );
            return cold > 0;
        }
        false
    }
}

#[derive(Default)]
pub struct Warnings {
    pub observed: AtomicUsize,
    pub dropped: AtomicUsize,
    jobs: Arc<AtomicUsize>,
}

pub struct Observation {
    pub rule: Arc<Validation>,
    pub warnings: Arc<Warnings>,
    pub cap: usize,
    pub optimized: bool,
    pub coding: ContentEncoding,
    pub budget: usize,
    pub pool: Arc<Budget>,
    pub workers: usize,
    pub escalation: Option<Escalation>,
}

impl Observation {
    fn failed(&mut self) {
        self.warnings.observed.fetch_add(1, Relaxed);
        if let Some(escalation) = self.escalation.take() {
            escalation.record();
        }
    }

    fn warning_budget(&self) -> usize {
        self.budget - self.budget / 4
    }

    fn slot(&self) -> Option<Charge> {
        (self.pool.used() <= self.warning_budget())
            .then(|| Charge::new(&self.warnings.jobs, 1, self.workers))
            .flatten()
    }

    pub fn submit(self, bytes: Bytes) {
        let Some(slot) = self.slot() else {
            self.warnings.dropped.fetch_add(1, Relaxed);
            return;
        };
        self.run(bytes, slot, None);
    }

    fn run(mut self, bytes: Bytes, slot: Charge, reservation: Option<Charge>) {
        tokio::task::spawn_blocking(move || {
            let _reservation = reservation;
            let _slot = slot;
            let bytes = match self.coding {
                ContentEncoding::Identity => bytes,
                coding => {
                    let _scratch = if coding.scratch() > 0 {
                        let Some(scratch) = self
                            .pool
                            .try_charge(coding.scratch(), self.warning_budget())
                        else {
                            self.warnings.dropped.fetch_add(1, Relaxed);
                            return;
                        };
                        Some(scratch)
                    } else {
                        None
                    };
                    let Some(decoded) = self.pool.try_charge(self.cap, self.warning_budget())
                    else {
                        self.warnings.dropped.fetch_add(1, Relaxed);
                        return;
                    };
                    match coding.decompress(&bytes, self.cap) {
                        Ok(bytes) => Bytes::from_owner(crate::ChargedBytes {
                            bytes,
                            _charge: decoded,
                        }),
                        Err(_) => {
                            self.failed();
                            return;
                        }
                    }
                }
            };
            if self.rule.check(&bytes, self.optimized).is_err() {
                self.failed();
            }
        });
    }

    pub fn stream(self, body: Body) -> Body {
        let length = body
            .size_hint()
            .exact()
            .and_then(|n| usize::try_from(n).ok());
        let limit = length.unwrap_or(self.cap);
        let Some((slot, reservation)) = self.slot().and_then(|slot| {
            if limit > self.cap {
                return None;
            }
            self.pool
                .try_charge(limit, self.warning_budget())
                .map(|reservation| (slot, reservation))
        }) else {
            self.warnings.dropped.fetch_add(1, Relaxed);
            return body;
        };
        if body.is_end_stream() {
            self.run(Bytes::new(), slot, Some(reservation));
            return body;
        }
        SampleBody {
            body,
            sample: Some((self, slot, reservation)),
            limit,
            bytes: Vec::new(),
        }
        .boxed_unsync()
    }
}

struct SampleBody {
    body: Body,
    sample: Option<(Observation, Charge, Charge)>,
    limit: usize,
    bytes: Vec<u8>,
}

impl SampleBody {
    fn drop_sample(&mut self) {
        if let Some((observation, _, _)) = self.sample.take() {
            observation.warnings.dropped.fetch_add(1, Relaxed);
            self.bytes = Vec::new();
        }
    }
}

impl Drop for SampleBody {
    fn drop(&mut self) {
        self.drop_sample();
    }
}

impl HttpBody for SampleBody {
    type Data = Bytes;
    type Error = BoxError;

    fn poll_frame(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
    ) -> Poll<Option<Result<Frame<Bytes>, BoxError>>> {
        let frame = ready!(Pin::new(&mut self.body).poll_frame(cx));
        if self.sample.is_some() {
            match &frame {
                Some(Ok(frame)) => {
                    if let Some(data) = frame.data_ref() {
                        self.record(data);
                    }
                }
                Some(Err(_)) => self.drop_sample(),
                None => (),
            }
            if (frame.is_none() || self.body.is_end_stream())
                && let Some((observation, slot, reservation)) = self.sample.take()
            {
                observation.run(
                    std::mem::take(&mut self.bytes).into(),
                    slot,
                    Some(reservation),
                );
            }
        }
        Poll::Ready(frame)
    }

    fn is_end_stream(&self) -> bool {
        self.body.is_end_stream()
    }

    fn size_hint(&self) -> SizeHint {
        self.body.size_hint()
    }
}

impl SampleBody {
    fn record(&mut self, data: &Bytes) {
        if data.len() > self.limit - self.bytes.len() {
            self.drop_sample();
        } else {
            let needed = self.bytes.len() + data.len();
            if needed > self.bytes.capacity() {
                let capacity = self
                    .bytes
                    .capacity()
                    .saturating_mul(2)
                    .max(needed)
                    .min(self.limit);
                self.bytes.reserve_exact(capacity - self.bytes.len());
            }
            self.bytes.extend_from_slice(data);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn warning_observations_reserve_a_slot_before_copying_streams() {
        let pool = Arc::new(Budget::default());
        let warnings = Arc::new(Warnings::default());
        let observe = |length| {
            Observation {
                rule: Arc::new(Validation::json_structure(16, 16).unwrap()),
                warnings: warnings.clone(),
                cap: 100,
                optimized: true,
                coding: ContentEncoding::Identity,
                budget: 100,
                pool: pool.clone(),
                workers: 1,
                escalation: None,
            }
            .stream(crate::full(Bytes::from(vec![b' '; length])))
        };
        let sampled = observe(60);
        assert_eq!(pool.used(), 60);
        let skipped = observe(10);
        assert_eq!(pool.used(), 60);
        assert_eq!(warnings.dropped.load(Relaxed), 1);
        drop((sampled, skipped));
        assert_eq!(pool.used(), 0);

        let blocking = pool.try_charge(60, 100).unwrap();
        let skipped = observe(16);
        assert_eq!(pool.used(), 60);
        assert_eq!(warnings.dropped.load(Relaxed), 3);
        let more_blocking = pool.try_charge(40, 100).unwrap();
        assert_eq!(pool.used(), 100);
        drop((blocking, more_blocking, skipped));
    }

    #[test]
    fn warning_sampling_respects_cost_cold_start_and_escalation() {
        let sampler = Arc::new(Sampler::default());
        let policy = Sampling {
            rate: f64::MIN_POSITIVE,
            cold_start: 1,
            always_under_bytes: 32,
            on_failure_escalate_sec: 1,
            key: vec![KeyPart::Operation, KeyPart::Subscription],
        };
        let pick = |length| sampler.select(&policy, "operation", Some("subscriber"), b"id", length);
        assert!(pick(32).is_some());
        let first = pick(33).unwrap();
        assert!(pick(33).is_none());
        first.escalation.unwrap().record();
        assert!(pick(33).is_some());
        assert!(
            sampler
                .select(&policy, "operation", Some("second"), b"id", 33)
                .is_some()
        );
        assert!(
            sampler
                .select(&policy, "operation", Some("second"), b"id", 33)
                .is_none()
        );
        assert!(
            Arc::new(Sampler::default())
                .select(&policy, "operation", Some("subscriber"), b"id", 33)
                .is_some()
        );
    }

    #[test]
    fn warning_sampler_does_not_grow_at_capacity() {
        let sampler = Arc::new(Sampler::default());
        for i in 0..SAMPLE_KEYS {
            assert!(sampler.cold_or_escalated(&i.to_string(), 1));
        }
        assert!(!sampler.cold_or_escalated("overflow", 1));
        Escalation {
            sampler: sampler.clone(),
            key: "overflow".into(),
            duration: Duration::from_secs(1),
        }
        .record();
        assert_eq!(sampler.keys.lock().unwrap().len(), SAMPLE_KEYS);
    }
}
