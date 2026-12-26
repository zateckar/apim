use crate::{Body, BoxError, Charge, UploadEnd, full};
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

    /// Takes the instance's slot and then the route's, as `StreamRegistry.admit`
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

/// Which ceiling refused a stream or an upgrade. The two are named apart because which one fired is the whole diagnosis: one says buy more instances, the other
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

    /// The answer: a 503 in the route's error format, saying which ceiling, and when to come back.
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
    /// The gateway has been told to stop. A WebSocket closes now: it has no end to wait for, and its close frame
    /// tells the client to connect again. An event stream may still end by itself.
    pub draining: bool,
    /// The wait for event streams is over, and what is still open is cut.
    pub stopping: bool,
    pub ready: bool,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Kind {
    Events,
    Socket,
}

async fn closed(
    mut access: watch::Receiver<Access>,
    subscription: Option<String>,
    kind: Kind,
) -> Close {
    loop {
        {
            let current = access.borrow_and_update();
            if current.stopping || (current.draining && kind == Kind::Socket) {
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

/// Why a WebSocket tunnel ended. The reason is
/// the access line's and the counter's; `frame` is the close the client is sent for it.
#[derive(Clone, Copy)]
enum Close {
    Idle,
    Lifetime,
    Revoked,
    Shutdown,
    Budget,
    Backpressure,
    /// The client closed or its connection dropped: nothing is sent back to it.
    Client,
    /// The backend closed, dropped or refused: the client is closed `1000` with this reason.
    Backend,
    /// The backend did not open within the route's deadline: the client is closed `1011`.
    BackendTimeout,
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
            Self::Client => "client",
            Self::Backend => "backend",
            Self::BackendTimeout => "backend-timeout",
        }
    }

    /// The close sent to the client for each reason: `1008` for a revoked
    /// subscription, `1013` for backpressure, `1011` for a stalled backend, and `1000` for the rest.
    /// Nothing is sent for a client that has already gone.
    fn frame(self) -> Option<(CloseCode, &'static str)> {
        let code = match self {
            Self::Client => return None,
            Self::Revoked => CloseCode::Policy,
            Self::Backpressure => CloseCode::Again,
            Self::BackendTimeout => CloseCode::Error,
            Self::Idle | Self::Lifetime | Self::Shutdown | Self::Budget | Self::Backend => {
                CloseCode::Normal
            }
        };
        Some((code, self.reason()))
    }
}

/// A `Close` that outlives the statement that armed it: the timers the bridge arms when it starts
/// which run through the handshake and are not reset by the client's pending messages.
/// `None` is a deadline that never comes.
fn deadline(seconds: Option<u64>) -> Pin<Box<dyn Future<Output = ()> + Send>> {
    match seconds {
        Some(seconds) => Box::pin(sleep(Duration::from_secs(seconds))),
        None => Box::pin(pending()),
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
    _flight: UploadEnd,
}

impl EventBody {
    pub fn new(
        body: Body,
        rule: StreamRule,
        access: watch::Receiver<Access>,
        subscription: Option<String>,
        slots: Slots,
        flight: UploadEnd,
    ) -> Self {
        let idle = rule.stream_idle_timeout_sec.map(Duration::from_secs);
        Self {
            body: Some(body),
            life: rule
                .max_connection_sec
                .map(|secs| Box::pin(sleep(Duration::from_secs(secs)))),
            idle: idle.map(|period| (period, Box::pin(sleep(period)))),
            closed: Box::pin(closed(access, subscription, Kind::Events)),
            remaining: rule.budget(),
            terminal: None,
            _slots: slots,
            _flight: flight,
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
        if matches!(cause, Close::Shutdown) {
            // Broken off, not ended: an event stream carries no mark of its own end, so a clean one here would
            // pass half an answer off as the whole.
            return Poll::Ready(Some(Err("the gateway is stopping".into())));
        }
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

    /// The 101 the client is answered with, before the backend is contacted (the upgrade step,
    /// The server: "all that is left is the 101"). Its accept key is derived from the client's own nonce,
    /// because the backend's answer does not exist yet; what the backend answers is checked against
    /// `Expectation` once it arrives, and a refusal closes the client rather than changing the 101.
    pub fn switch(self) -> (Response<Body>, OnUpgrade, Expectation) {
        let accept = derive_accept_key(self.key.as_bytes());
        let mut response = Response::new(full(Bytes::new()));
        *response.status_mut() = StatusCode::SWITCHING_PROTOCOLS;
        upgrade_headers(response.headers_mut());
        response.headers_mut().insert(
            ACCEPT,
            HeaderValue::from_str(&accept).expect("a base64 accept key is a header value"),
        );
        (
            response,
            self.client,
            Expectation {
                accept,
                protocols: self.protocols,
            },
        )
    }
}

/// What a backend's answer to the upgrade must say for the tunnel to open: the accept key of the
/// client's nonce, no extensions, and a protocol only if the client offered it.
pub struct Expectation {
    accept: String,
    protocols: Vec<HeaderValue>,
}

impl Expectation {
    fn accepts(&self, response: &Response<Incoming>) -> bool {
        if response.status() != StatusCode::SWITCHING_PROTOCOLS
            || !is_websocket(response.headers())
            || response.headers().contains_key(EXTENSIONS)
            || single(response.headers(), ACCEPT)
                .is_none_or(|value| value.as_bytes() != self.accept.as_bytes())
        {
            return false;
        }
        match single(response.headers(), PROTOCOL) {
            None => !response.headers().contains_key(PROTOCOL),
            Some(selected) => selected.to_str().is_ok_and(|token| {
                self.protocols
                    .iter()
                    .filter_map(|value| value.to_str().ok())
                    .flat_map(|value| value.split(','))
                    .any(|offered| offered.trim() == token)
            }),
        }
    }
}

/// The backend side of a WebSocket: the upgraded connection to the backend, once its answer was
/// accepted. `response` is `None` when the backend could not be reached or failed the request, and
/// any refusal is the reason `"backend"` (closing with 1000).
pub async fn upgraded_backend(
    response: Option<Response<Incoming>>,
    expectation: &Expectation,
) -> Result<Socket, &'static str> {
    let mut response = response.ok_or("backend")?;
    if !expectation.accepts(&response) {
        return Err("backend");
    }
    let upgraded = upgrade::on(&mut response).await.map_err(|_| "backend")?;
    Ok(WebSocketStream::from_raw_socket(
        TokioIo::new(upgraded),
        Role::Client,
        Some(socket_config()),
    )
    .await)
}

fn socket_config() -> WebSocketConfig {
    WebSocketConfig::default()
        .write_buffer_size(0)
        .max_write_buffer_size(MAX_WS_MESSAGE + 1024)
        .max_message_size(Some(MAX_WS_MESSAGE))
        .max_frame_size(Some(MAX_WS_MESSAGE))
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

type Socket = WebSocketStream<TokioIo<Upgraded>>;

/// The backend's side of the upgrade, from the request to the upgraded connection; it resolves to the
/// socket, or to the reason the backend never opened (`"backend"`).
pub type BackendUpgrade = Pin<Box<dyn Future<Output = Result<Socket, &'static str>> + Send>>;

/// Client messages held while the backend has not answered yet, as the bridge holds them
/// (gateway-qualification, the WebSocket hold requirement): at most this many, and this many bytes.
const MAX_PENDING_MESSAGES: usize = 32;
const MAX_PENDING_BYTES: usize = 1024 * 1024;

pub struct Tunnel {
    client: OnUpgrade,
    backend: BackendUpgrade,
    /// The route's deadline for the backend to open (`timeoutMs`): a backend that has not answered by
    /// then closes the client with 1011 `backend-timeout` (`handshakeTimer`).
    handshake: Duration,
}

impl Tunnel {
    pub fn new(client: OnUpgrade, backend: BackendUpgrade, handshake: Duration) -> Self {
        Self {
            client,
            backend,
            handshake,
        }
    }

    pub async fn run(
        self,
        rule: StreamRule,
        access: watch::Receiver<Access>,
        subscription: Option<String>,
    ) -> TunnelSummary {
        let Ok(Ok(client)) = timeout(Duration::from_secs(10), self.client).await else {
            return TunnelSummary {
                reason: "handshake-failed",
                bytes_in: 0,
                bytes_out: 0,
            };
        };
        let client = WebSocketStream::from_raw_socket(
            TokioIo::new(client),
            Role::Server,
            Some(socket_config()),
        )
        .await;
        let (mut client_tx, mut client_rx) = client.split();
        let remaining = AtomicU64::new(rule.budget());
        let bytes_in = AtomicUsize::new(0);
        let bytes_out = AtomicUsize::new(0);

        // The idle and lifetime timers are armed when the bridge starts, before the backend is
        // opened, so both run through the handshake. Only traffic resets the idle one; the client's messages
        // held for the handshake do not, because the client-message path touches nothing until the upstream opens.
        let (activity, idle) = watch::channel(Instant::now());
        let mut lifetime = deadline(rule.max_connection_sec);

        // Until the backend has answered, the client's messages wait here in order. A backend that refuses or
        // stalls closes the client; so does a revocation, a shutdown or an idle or lifetime limit that fires first.
        let mut backend = self.backend;
        let handshake = sleep(self.handshake);
        tokio::pin!(handshake);
        let mut held: Vec<Message> = Vec::new();
        let mut held_bytes = 0usize;
        let socket = loop {
            tokio::select! {
                outcome = &mut backend => match outcome {
                    Ok(socket) => break Ok(socket),
                    // A refused upgrade and an unreachable backend are the same answer (`finish("backend")`).
                    Err(_) => break Err(Close::Backend),
                },
                _ = &mut handshake => break Err(Close::BackendTimeout),
                reason = closed(access.clone(), subscription.clone(), Kind::Socket) => break Err(reason),
                _ = &mut lifetime => break Err(Close::Lifetime),
                _ = idle_since(idle.clone(), rule.stream_idle_timeout_sec) => break Err(Close::Idle),
                message = client_rx.next() => {
                    let Some(Ok(message)) = message else {
                        return TunnelSummary { reason: Close::Client.reason(), bytes_in: bytes_in.load(Relaxed), bytes_out: 0 };
                    };
                    if matches!(message, Message::Ping(_) | Message::Pong(_)) {
                        continue;
                    }
                    if matches!(message, Message::Close(_)) {
                        return TunnelSummary { reason: Close::Client.reason(), bytes_in: bytes_in.load(Relaxed), bytes_out: 0 };
                    }
                    let length = message.len();
                    bytes_in.fetch_add(length, Relaxed);
                    if remaining
                        .try_update(Relaxed, Relaxed, |left| left.checked_sub(length as u64))
                        .is_err()
                    {
                        close_client(&mut client_tx, CloseCode::Normal, "byte-budget").await;
                        return TunnelSummary { reason: "byte-budget", bytes_in: bytes_in.load(Relaxed), bytes_out: 0 };
                    }
                    if held.len() >= MAX_PENDING_MESSAGES || held_bytes + length > MAX_PENDING_BYTES {
                        close_client(&mut client_tx, CloseCode::Again, "backpressure").await;
                        return TunnelSummary { reason: "backpressure", bytes_in: bytes_in.load(Relaxed), bytes_out: 0 };
                    }
                    held_bytes += length;
                    held.push(message);
                }
            }
        };
        let backend = match socket {
            Ok(socket) => socket,
            Err(close) => {
                if let Some((code, text)) = close.frame() {
                    close_client(&mut client_tx, code, text).await;
                }
                return TunnelSummary {
                    reason: close.reason(),
                    bytes_in: bytes_in.load(Relaxed),
                    bytes_out: 0,
                };
            }
        };
        // The backend is open: the idle timer is touched, then what the client held is sent, in order.
        activity.send_replace(Instant::now());
        let (mut backend_tx, backend_rx) = backend.split();
        // Beside the limits below and not before them: a backend that took each message slowly kept a revoked
        // subscription's socket open for as long as that lasted (review 2026-12-23, round 4).
        let from_client = async {
            for message in held {
                if !matches!(
                    timeout(Duration::from_secs(10), backend_tx.send(message)).await,
                    Ok(Ok(()))
                ) {
                    return Close::Backend;
                }
            }
            forward(
                client_rx,
                &mut backend_tx,
                &remaining,
                &activity,
                &bytes_in,
                Close::Client,
            )
            .await
        };
        let reason = tokio::select! {
            reason = closed(access, subscription, Kind::Socket) => reason,
            _ = &mut lifetime => Close::Lifetime,
            _ = idle_since(idle, rule.stream_idle_timeout_sec) => Close::Idle,
            reason = from_client => reason,
            reason = forward(backend_rx, &mut client_tx, &remaining, &activity, &bytes_out, Close::Backend) => reason,
        };
        let summary = TunnelSummary {
            reason: reason.reason(),
            bytes_in: bytes_in.load(Relaxed),
            bytes_out: bytes_out.load(Relaxed),
        };
        // The finish step runs on both sides of the tunnel, bounded in time. The client receives the close for the
        // reason (nothing when the client itself went, and only a flush of the reply the protocol queued).
        // The backend receives a close with no status, because the close sent to the backend carries no status; a
        // backend that closed first is not sent one.
        let client_side = async {
            match reason.frame() {
                Some((code, text)) => {
                    let _ = client_tx
                        .send(Message::Close(Some(CloseFrame {
                            code,
                            reason: text.into(),
                        })))
                        .await;
                }
                None => {
                    let _ = client_tx.flush().await;
                }
            }
        };
        let backend_side = async {
            if !matches!(reason, Close::Backend) {
                let _ = backend_tx.send(Message::Close(None)).await;
            }
        };
        let _ = timeout(Duration::from_secs(1), async {
            tokio::join!(client_side, backend_side)
        })
        .await;
        summary
    }
}

/// Closes the client before the tunnel has opened: the close the bridge sends for the same reason.
async fn close_client(
    client_tx: &mut SplitSink<Socket, Message>,
    code: CloseCode,
    reason: &'static str,
) {
    let frame = CloseFrame {
        code,
        reason: reason.into(),
    };
    let _ = timeout(
        Duration::from_secs(1),
        client_tx.send(Message::Close(Some(frame))),
    )
    .await;
}

/// How long a client that cannot take the next message may hold up the tunnel before it is closed `1013`
/// (gateway-qualification, "A WebSocket client that cannot keep up"). The wait is for the send buffer
/// to take the message; a client that drains it in time is never closed for being slow.
const CLIENT_SEND_WAIT: Duration = Duration::from_secs(10);

/// Copies one direction of the tunnel. It returns `source` when that side closes or drops, which is the
/// reason recorded (`client` or `backend`); a budget or a stalled write returns its own reason.
///
/// Ping and pong are the protocol's own traffic, not messages: they do not reset the idle timer. The runtime
/// answers them without calling the bridge. A close frame is not copied: the other side is closed
/// with the reason, rather than with whatever code this peer chose.
async fn forward(
    mut rx: SplitStream<Socket>,
    tx: &mut SplitSink<Socket, Message>,
    remaining: &AtomicU64,
    activity: &watch::Sender<Instant>,
    bytes: &AtomicUsize,
    source: Close,
) -> Close {
    while let Some(Ok(message)) = rx.next().await {
        // The frame codec queues its own pong for the source leg.
        if matches!(message, Message::Ping(_) | Message::Pong(_)) {
            continue;
        }
        activity.send_replace(Instant::now());
        if matches!(message, Message::Close(_)) {
            return source;
        }
        let length = message.len();
        if remaining
            .try_update(Relaxed, Relaxed, |left| left.checked_sub(length as u64))
            .is_err()
        {
            return Close::Budget;
        }
        if !matches!(
            timeout(CLIENT_SEND_WAIT, tx.send(message)).await,
            Ok(Ok(()))
        ) {
            return Close::Backpressure;
        }
        bytes.fetch_add(length, Relaxed);
    }
    source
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
