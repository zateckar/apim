use crate::{Body, BoxError, Charge, full, strip_hops};
use base64::{Engine, engine::general_purpose::STANDARD};
use bytes::Bytes;
use futures_util::{
    SinkExt, StreamExt,
    stream::{SplitSink, SplitStream},
};
use hyper::{
    HeaderMap, Method, Request, Response, StatusCode, Version,
    body::{Body as HttpBody, Frame, Incoming},
    header::{self, HeaderValue},
    upgrade::{self, OnUpgrade, Upgraded},
};
use hyper_util::rt::TokioIo;
use serde::Deserialize;
use serde_json::Value;
use std::{
    collections::HashSet,
    future::{Future, pending},
    pin::Pin,
    sync::{
        Arc, OnceLock,
        atomic::{AtomicU64, AtomicUsize, Ordering::Relaxed},
    },
    task::{Context, Poll},
    time::Duration,
};
use tokio::{
    sync::watch,
    time::{Instant, Sleep, sleep, sleep_until, timeout},
};
use tokio_tungstenite::{
    WebSocketStream,
    tungstenite::{
        Message,
        handshake::derive_accept_key,
        protocol::{CloseFrame, Role, WebSocketConfig, frame::coding::CloseCode},
    },
};

const KEY: &str = "sec-websocket-key";
const VERSION: &str = "sec-websocket-version";
const ACCEPT: &str = "sec-websocket-accept";
const PROTOCOL: &str = "sec-websocket-protocol";
const EXTENSIONS: &str = "sec-websocket-extensions";
const MAX_WS_MESSAGE: usize = 16 << 20;

#[derive(Clone, Copy, Default, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct StreamRule {
    pub websocket: bool,
    pub sse: bool,
    stream_idle_timeout_sec: Option<u64>,
    max_connection_sec: Option<u64>,
    max_concurrent_connections: Option<usize>,
    max_bytes_per_connection: Option<u64>,
}

impl StreamRule {
    pub fn compile(value: &Value) -> Result<Self, &'static str> {
        let rule: Self =
            serde_json::from_value(value.clone()).map_err(|_| "invalid stream policy")?;
        if !(rule.sse || rule.websocket)
            || [rule.stream_idle_timeout_sec, rule.max_connection_sec]
                .into_iter()
                .flatten()
                .any(|value| !(1..=86_400).contains(&value))
            || rule
                .max_concurrent_connections
                .is_some_and(|count| !(1..=100_000).contains(&count))
            || rule
                .max_bytes_per_connection
                .is_some_and(|bytes| bytes > 1 << 40)
        {
            return Err("unsupported stream policy");
        }
        Ok(rule)
    }

    /// Takes the instance's slot and then the route's, as Bun's `StreamRegistry.admit` (stream.ts)
    /// checks them, and says which one refused.
    pub fn reserve(
        &self,
        total: &Arc<AtomicUsize>,
        cap: usize,
        route: &Arc<AtomicUsize>,
    ) -> Result<Slots, Ceiling> {
        let total = Charge::new(total, 1, cap).ok_or(Ceiling::Instance)?;
        let route = match self.max_concurrent_connections {
            Some(limit) => Some(Charge::new(route, 1, limit).ok_or(Ceiling::Route)?),
            None => None,
        };
        Ok(Slots {
            _total: total,
            _route: route,
        })
    }

    fn budget(self) -> u64 {
        self.max_bytes_per_connection
            .filter(|&cap| cap != 0)
            .unwrap_or(u64::MAX)
    }
}

pub struct Slots {
    _total: Charge,
    _route: Option<Charge>,
}

/// Which ceiling refused a stream or an upgrade. Bun names the two apart (`pipeline/response.ts`,
/// `upstream.ts`) because which one fired is the whole diagnosis: one says buy more instances, the other
/// says raise this route's limit (plan [R3-09]).
#[derive(Clone, Copy)]
pub enum Ceiling {
    Route,
    Instance,
}

impl Ceiling {
    /// The outcome the access line and the counters carry (`shared/telemetry.ts`).
    pub fn outcome(self) -> &'static str {
        match self {
            Self::Route => "upgrade-rejected",
            Self::Instance => "upgrade-saturated",
        }
    }

    /// Bun's answer: a 503 in the route's error format, saying which ceiling, and when to come back.
    pub fn refusal(self, errors: &crate::rpc::Errors<'_>) -> Response<Body> {
        let message = match self {
            Self::Route => "this route is at its concurrent-connection ceiling",
            Self::Instance => "this gateway instance is at its concurrent-stream ceiling",
        };
        let mut reply = errors.problem(StatusCode::SERVICE_UNAVAILABLE, message);
        reply
            .headers_mut()
            .insert(header::RETRY_AFTER, HeaderValue::from_static("5"));
        reply
    }
}

#[derive(Default)]
pub struct Access {
    pub subscriptions: HashSet<String>,
    pub stopping: bool,
    pub ready: bool,
}

async fn closed(mut access: watch::Receiver<Access>, subscription: Option<String>) -> Close {
    loop {
        {
            let current = access.borrow_and_update();
            if current.stopping {
                return Close::Shutdown;
            }
            if !current.ready
                || subscription
                    .as_ref()
                    .is_some_and(|id| !current.subscriptions.contains(id))
            {
                return Close::Revoked;
            }
        }
        if access.changed().await.is_err() {
            return Close::Shutdown;
        }
    }
}

#[derive(Clone, Copy)]
enum Close {
    Idle,
    Lifetime,
    Revoked,
    Shutdown,
    Budget,
    Backpressure,
    Peer,
}

impl Close {
    fn reason(self) -> &'static str {
        match self {
            Self::Idle => "idle",
            Self::Lifetime => "max-connection",
            Self::Revoked => "revoked",
            Self::Shutdown => "shutdown",
            Self::Budget => "byte-budget",
            Self::Backpressure => "backpressure",
            Self::Peer => "peer",
        }
    }
}

pub struct TunnelSummary {
    pub reason: &'static str,
    pub bytes_in: usize,
    pub bytes_out: usize,
}

pub struct EventBody {
    body: Option<Body>,
    life: Option<Pin<Box<Sleep>>>,
    idle: Option<(Duration, Pin<Box<Sleep>>)>,
    closed: Pin<Box<dyn Future<Output = Close> + Send>>,
    remaining: u64,
    terminal: Option<Arc<OnceLock<&'static str>>>,
    _slots: Slots,
    _flight: Charge,
    _route_flight: Option<Charge>,
}

impl EventBody {
    pub fn new(
        body: Body,
        rule: StreamRule,
        access: watch::Receiver<Access>,
        subscription: Option<String>,
        slots: Slots,
        flight: Charge,
        route_flight: Option<Charge>,
    ) -> Self {
        let idle = rule.stream_idle_timeout_sec.map(Duration::from_secs);
        Self {
            body: Some(body),
            life: rule
                .max_connection_sec
                .map(|secs| Box::pin(sleep(Duration::from_secs(secs)))),
            idle: idle.map(|period| (period, Box::pin(sleep(period)))),
            closed: Box::pin(closed(access, subscription)),
            remaining: rule.budget(),
            terminal: None,
            _slots: slots,
            _flight: flight,
            _route_flight: route_flight,
        }
    }

    pub fn with_observer(mut self, terminal: Option<Arc<OnceLock<&'static str>>>) -> Self {
        self.terminal = terminal;
        self
    }

    fn close(&mut self, cause: Close) -> Poll<Option<Result<Frame<Bytes>, BoxError>>> {
        if let Some(terminal) = &self.terminal {
            let _ = terminal.set(cause.reason());
        }
        self.body = None;
        Poll::Ready(None)
    }
}

impl HttpBody for EventBody {
    type Data = Bytes;
    type Error = BoxError;

    fn poll_frame(
        mut self: Pin<&mut Self>,
        ctx: &mut Context<'_>,
    ) -> Poll<Option<Result<Frame<Bytes>, BoxError>>> {
        if self.body.is_none() {
            return Poll::Ready(None);
        }
        if let Poll::Ready(cause) = self.closed.as_mut().poll(ctx) {
            return self.close(cause);
        }
        if self
            .life
            .as_mut()
            .is_some_and(|timer| timer.as_mut().poll(ctx).is_ready())
        {
            return self.close(Close::Lifetime);
        }
        if self
            .idle
            .as_mut()
            .is_some_and(|(_, timer)| timer.as_mut().poll(ctx).is_ready())
        {
            return self.close(Close::Idle);
        }
        let body = self.body.as_mut().expect("event body remains active");
        let frame = std::task::ready!(Pin::new(body).poll_frame(ctx));
        if let Some(Ok(frame)) = &frame
            && let Some(data) = frame.data_ref()
        {
            if data.len() as u64 > self.remaining {
                return self.close(Close::Budget);
            }
            self.remaining -= data.len() as u64;
            if let Some((period, timer)) = &mut self.idle {
                timer.as_mut().reset(Instant::now() + *period);
            }
        }
        Poll::Ready(frame)
    }
}

pub struct Upgrade {
    client: OnUpgrade,
    key: HeaderValue,
    protocols: Vec<HeaderValue>,
}

impl Upgrade {
    pub fn request(request: &mut Request<()>) -> Option<Self> {
        let headers = request.headers();
        if request.version() != Version::HTTP_11
            || request.method() != Method::GET
            || !is_websocket(headers)
            || single(headers, VERSION)? != "13"
        {
            return None;
        }
        let key = single(headers, KEY)?.clone();
        let mut nonce = [0; 18];
        if STANDARD.decode_slice(key.as_bytes(), &mut nonce).ok()? != 16 {
            return None;
        }
        let protocols = headers.get_all(PROTOCOL).iter().cloned().collect();
        Some(Self {
            client: upgrade::on(request),
            key,
            protocols,
        })
    }

    pub fn headers(&self, headers: &mut HeaderMap) {
        upgrade_headers(headers);
        headers.insert(KEY, self.key.clone());
        headers.insert(VERSION, HeaderValue::from_static("13"));
        headers.remove(PROTOCOL);
        headers.remove(EXTENSIONS);
        for protocol in &self.protocols {
            headers.append(PROTOCOL, protocol.clone());
        }
    }

    pub fn response(self, mut response: Response<Incoming>) -> Option<(Response<Body>, Tunnel)> {
        let accept = derive_accept_key(self.key.as_bytes());
        if response.status() != StatusCode::SWITCHING_PROTOCOLS
            || !is_websocket(response.headers())
            || response.headers().contains_key(EXTENSIONS)
            || single(response.headers(), ACCEPT)?.as_bytes() != accept.as_bytes()
        {
            return None;
        }
        let protocol = if response.headers().contains_key(PROTOCOL) {
            let selected = single(response.headers(), PROTOCOL)?;
            let token = selected.to_str().ok()?;
            if !self
                .protocols
                .iter()
                .filter_map(|value| value.to_str().ok())
                .flat_map(|value| value.split(','))
                .any(|offered| offered.trim() == token)
            {
                return None;
            }
            Some(selected.clone())
        } else {
            None
        };
        let backend = upgrade::on(&mut response);
        let (mut parts, _) = response.into_parts();
        strip_hops(&mut parts.headers);
        parts.headers.remove(header::CONTENT_LENGTH);
        parts
            .headers
            .insert(ACCEPT, HeaderValue::from_str(&accept).ok()?);
        if let Some(protocol) = protocol {
            parts.headers.insert(PROTOCOL, protocol);
        }
        upgrade_headers(&mut parts.headers);
        Some((
            Response::from_parts(parts, full(Bytes::new())),
            Tunnel {
                client: self.client,
                backend,
            },
        ))
    }
}

fn single<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a HeaderValue> {
    let mut values = headers.get_all(name).iter();
    values.next().filter(|_| values.next().is_none())
}

fn is_websocket(headers: &HeaderMap) -> bool {
    single(headers, "upgrade")
        .is_some_and(|value| value.as_bytes().eq_ignore_ascii_case(b"websocket"))
        && headers
            .get_all(header::CONNECTION)
            .iter()
            .filter_map(|value| value.to_str().ok())
            .flat_map(|value| value.split(','))
            .any(|token| token.trim().eq_ignore_ascii_case("upgrade"))
}

fn upgrade_headers(headers: &mut HeaderMap) {
    headers.insert(header::CONNECTION, HeaderValue::from_static("upgrade"));
    headers.insert(header::UPGRADE, HeaderValue::from_static("websocket"));
}

pub struct Tunnel {
    client: OnUpgrade,
    backend: OnUpgrade,
}

type Socket = WebSocketStream<TokioIo<Upgraded>>;

impl Tunnel {
    pub async fn run(
        self,
        rule: StreamRule,
        access: watch::Receiver<Access>,
        subscription: Option<String>,
    ) -> TunnelSummary {
        let Ok(Ok((client, backend))) = timeout(Duration::from_secs(10), async {
            tokio::try_join!(self.client, self.backend)
        })
        .await
        else {
            return TunnelSummary {
                reason: "handshake-failed",
                bytes_in: 0,
                bytes_out: 0,
            };
        };
        let config = WebSocketConfig::default()
            .write_buffer_size(0)
            .max_write_buffer_size(MAX_WS_MESSAGE + 1024)
            .max_message_size(Some(MAX_WS_MESSAGE))
            .max_frame_size(Some(MAX_WS_MESSAGE));
        let client =
            WebSocketStream::from_raw_socket(TokioIo::new(client), Role::Server, Some(config))
                .await;
        let backend =
            WebSocketStream::from_raw_socket(TokioIo::new(backend), Role::Client, Some(config))
                .await;
        let (mut client_tx, client_rx) = client.split();
        let (mut backend_tx, backend_rx) = backend.split();
        let remaining = AtomicU64::new(rule.budget());
        let bytes_in = AtomicUsize::new(0);
        let bytes_out = AtomicUsize::new(0);
        let (activity, idle) = watch::channel(Instant::now());
        let reason = tokio::select! {
            reason = closed(access, subscription) => reason,
            _ = wait_for(rule.max_connection_sec) => Close::Lifetime,
            _ = idle_since(idle, rule.stream_idle_timeout_sec) => Close::Idle,
            reason = forward(client_rx, &mut backend_tx, &remaining, &activity, &bytes_in) => reason,
            reason = forward(backend_rx, &mut client_tx, &remaining, &activity, &bytes_out) => reason,
        };
        let summary = TunnelSummary {
            reason: reason.reason(),
            bytes_in: bytes_in.load(Relaxed),
            bytes_out: bytes_out.load(Relaxed),
        };
        if matches!(reason, Close::Peer) {
            // A peer Close was forwarded. Flush the protocol's locally queued reply as well.
            let _ = timeout(Duration::from_secs(1), async {
                let _ = tokio::join!(client_tx.flush(), backend_tx.flush());
            })
            .await;
            return summary;
        }
        let (code, text) = match reason {
            Close::Revoked => (CloseCode::Policy, "revoked"),
            Close::Backpressure => (CloseCode::Again, "backpressure"),
            Close::Idle => (CloseCode::Normal, "idle"),
            Close::Lifetime => (CloseCode::Normal, "max-connection"),
            Close::Budget => (CloseCode::Normal, "byte-budget"),
            Close::Shutdown => (CloseCode::Away, "shutdown"),
            Close::Peer => unreachable!(),
        };
        let frame = CloseFrame {
            code,
            reason: text.into(),
        };
        let _ = timeout(Duration::from_secs(1), async {
            let _ = tokio::join!(
                client_tx.send(Message::Close(Some(frame.clone()))),
                backend_tx.send(Message::Close(Some(frame)))
            );
        })
        .await;
        summary
    }
}

async fn forward(
    mut rx: SplitStream<Socket>,
    tx: &mut SplitSink<Socket, Message>,
    remaining: &AtomicU64,
    activity: &watch::Sender<Instant>,
    bytes: &AtomicUsize,
) -> Close {
    while let Some(Ok(message)) = rx.next().await {
        activity.send_replace(Instant::now());
        if matches!(message, Message::Ping(_) | Message::Pong(_)) {
            // The frame codec queues its own pong for the source leg.
            continue;
        }
        let closing = matches!(message, Message::Close(_));
        let length = message.len();
        if !closing
            && remaining
                .try_update(Relaxed, Relaxed, |left| left.checked_sub(length as u64))
                .is_err()
        {
            return Close::Budget;
        }
        if !matches!(
            timeout(Duration::from_secs(10), tx.send(message)).await,
            Ok(Ok(()))
        ) {
            return Close::Backpressure;
        }
        if closing {
            return Close::Peer;
        }
        bytes.fetch_add(length, Relaxed);
    }
    Close::Peer
}

async fn idle_since(mut activity: watch::Receiver<Instant>, seconds: Option<u64>) {
    let Some(seconds) = seconds else {
        return pending::<()>().await;
    };
    let idle = Duration::from_secs(seconds);
    loop {
        let deadline = *activity.borrow_and_update() + idle;
        tokio::select! {
            _ = sleep_until(deadline) => {
                if *activity.borrow() + idle <= Instant::now() { return; }
            }
            changed = activity.changed() => {
                if changed.is_err() { return; }
            }
        }
    }
}

async fn wait_for(seconds: Option<u64>) {
    if let Some(seconds) = seconds {
        sleep(Duration::from_secs(seconds)).await;
    } else {
        pending::<()>().await;
    }
}
