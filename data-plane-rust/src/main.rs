mod access_log;
mod backend_auth;
mod backend_tls;
mod bearer;
mod body_admission;
mod body_buffer;
mod buffered_io;
mod cache;
mod client_mtls;
mod compressed_body;
mod config;
mod config_delta;
mod edge_tls;
mod exchange;
mod json_reshape;
mod json_schema;
mod kafka_writers;
mod key_exchange;
mod mcp_rest;
mod origin_pool;
mod paced_body;
mod parameters;
mod policies;
mod proxy_protocol;
mod rpc;
mod scan;
mod snapshot_cache;
mod streaming;
mod subscription_limits;
mod telemetry;
mod template;
mod transform;
mod unix_ingress;
mod validation;
mod warning;
mod xsd_schema;

use arc_swap::ArcSwapOption;
use bearer::IdentityTransport;
use bytes::{Bytes, BytesMut};
use cache::{Cache, CacheKey, CacheRule};
use client_mtls::CertificateHeaders;
use config::{
    Control, ControlClient, ControlError, OperationRules, RouteRules, Settings, Snapshot,
};
use exchange::{Exchange, LogIdentity, RequestBody, mark_gateway_error};
use flate2::bufread::{MultiGzDecoder, ZlibDecoder};
use http_body_util::{BodyExt, Full, combinators::UnsyncBoxBody};
use hyper::{
    HeaderMap, Request, Response, StatusCode as Status, Uri,
    body::{Body as HttpBody, Frame, Incoming, SizeHint},
    header::{self, HeaderName, HeaderValue},
};
use hyper_util::{
    client::legacy::{Client as HyperClient, connect::HttpConnector},
    rt::{TokioExecutor, TokioIo, TokioTimer},
    server::conn::auto,
};
use serde_json::{Value, json};
use std::{
    env,
    error::Error,
    fs,
    io::Read,
    net::{IpAddr, Ipv4Addr, SocketAddr},
    pin::Pin,
    sync::{
        Arc, LazyLock,
        atomic::{
            AtomicBool, AtomicU64, AtomicUsize,
            Ordering::{Relaxed, SeqCst},
        },
    },
    task::{Context, Poll},
    time::Duration,
};
use tokio::{
    io::{AsyncRead, AsyncWrite},
    net::{TcpListener, TcpSocket},
    signal::unix::{SignalKind, signal},
    sync::watch,
    task::JoinSet,
    time::{Instant, Sleep, timeout},
};
use transform::SoapTransform;
use validation::{Issues, SoapVersion, Validation, envelope_started, soap_element};
use warning::{Observation, Warnings};

type BoxError = Box<dyn Error + Send + Sync>;
type Body = UnsyncBoxBody<Bytes, BoxError>;
type Client = HyperClient<HttpConnector, Body>;
const REQUEST_ID: HeaderName = HeaderName::from_static("x-request-id");
const KAFKA_RECORD: &[u8] = b"{\"value\":{\"type\":\"JSON\",\"data\":";
const KAFKA_END: &[u8] = b"}}";
/// The most records one batch produce carries (kafka-rest-proxy, "A batch is one record per element"),
/// as the topic API's contract declares in `maxItems`.
const KAFKA_BATCH_MAX: usize = 500;

/// The gateway's policy headers (rate, lifecycle,
/// CORS, deprecation) are written first and the route's `headers.response` rules after them, so a rule's `set`
/// wins and a rule's `remove` takes a policy header away. The policy headers are drained out of `policy`, so
/// the caller does not write them a second time; `Vary` is appended, as it always was.
fn with_policy_headers(
    headers: &mut HeaderMap,
    policy: &mut HeaderMap,
    rules: impl FnOnce(&mut HeaderMap),
) {
    if let Some(vary) = policy.remove(header::VARY) {
        headers.append(header::VARY, vary);
    }
    headers.extend(std::mem::take(policy));
    rules(headers);
}

fn full(bytes: Bytes) -> Body {
    Full::new(bytes)
        .map_err(|never| match never {})
        .boxed_unsync()
}

fn client() -> Client {
    client_builder().build(backend_connector())
}

fn backend_connector() -> HttpConnector {
    let mut connector = HttpConnector::new();
    connector.set_nodelay(true);
    connector.set_connect_timeout(Some(Duration::from_secs(10)));
    connector
}

fn client_builder() -> hyper_util::client::legacy::Builder {
    let mut client = HyperClient::builder(TokioExecutor::new());
    client
        .pool_timer(TokioTimer::new())
        .pool_max_idle_per_host(128)
        .pool_idle_timeout(Duration::from_secs(90));
    client
}

#[derive(Clone, Copy, Debug)]
enum ReadError {
    Size,
    Peer,
    /// The shared budget could not cover the bytes received within the admission wait.
    Budget,
}

/// Bodies at least this large are validated with `block_in_place`: a 40 MiB XSD check takes tens of
/// milliseconds, during which the worker's other tasks, including HTTP/2 connection drivers whose
/// streams all wait on them, move to another worker instead of stalling.
const BLOCKING_CHECK: usize = 1 << 20;
/// Decoded output per read when decompressing a buffered body: small enough to interleave with
/// other tasks and to charge just ahead of, large enough that the per-read cost is negligible.
const DECODE_BLOCK: usize = 64 << 10;

fn check_body(
    validator: &validation::Validation,
    bytes: &[u8],
    optimized: bool,
) -> Result<(), &'static str> {
    if bytes.len() >= BLOCKING_CHECK
        && tokio::runtime::Handle::current().runtime_flavor()
            == tokio::runtime::RuntimeFlavor::MultiThread
    {
        tokio::task::block_in_place(|| validator.check(bytes, optimized))
    } else {
        validator.check(bytes, optimized)
    }
}

/// Whether a blocking body is charged as it arrives instead of up front: bodies of unknown
/// length, and known bodies large enough that reserving their declared length before the first
/// byte would idle much of the budget while a slow sender is still uploading.
fn charged_on_arrival(length: Option<usize>) -> bool {
    length.is_none_or(|length| length >= body_admission::LARGE_BODY)
}

/// Collects a body into a lazily faulted mapping, growing `charge` ahead of each write in
/// `GROWTH_STEP` increments so the shared budget always covers the resident bytes.
async fn collect_charged(
    body: &mut (impl HttpBody<Data = Bytes> + Unpin),
    cap: usize,
    prefix: Bytes,
    pool: &body_admission::Budget,
    charge: &mut Charge,
    budget: usize,
    kind: body_admission::Reservation,
) -> Result<Bytes, ReadError> {
    let hint = input_length(body, prefix.len());
    if hint.is_some_and(|n| n > cap) || prefix.len() > cap {
        return Err(ReadError::Size);
    }
    let capacity = hint.unwrap_or(cap).max(1);
    let mut output = body_buffer::Mapped::new(capacity).ok_or(ReadError::Budget)?;
    let mut pending = (!prefix.is_empty()).then_some(prefix);
    loop {
        let data = match pending.take() {
            Some(data) => data,
            None => match body.frame().await {
                None => break,
                Some(frame) => match frame.map_err(|_| ReadError::Peer)?.into_data() {
                    Ok(data) => data,
                    Err(_) => continue,
                },
            },
        };
        let Some(written) = output.len().checked_add(data.len()).filter(|n| *n <= cap) else {
            return Err(ReadError::Size);
        };
        if written > capacity {
            // Longer than the declared length.
            return Err(ReadError::Peer);
        }
        if written > charge.amount {
            let target = written
                .next_multiple_of(body_admission::GROWTH_STEP)
                .min(capacity.next_multiple_of(4096));
            let patience = match kind {
                body_admission::Reservation::Request => body_admission::Patience::Request,
                _ => body_admission::Patience::Response,
            };
            if !pool.grow(charge, target, budget, patience).await {
                pool.reject(kind);
                return Err(ReadError::Budget);
            }
        }
        output.append(&data);
    }
    if hint.is_some_and(|hint| hint != output.len()) {
        return Err(ReadError::Peer);
    }
    // Pages past the last write were never faulted in.
    charge.shrink_to(output.len().next_multiple_of(4096));
    Ok(output.finish())
}

async fn collect(
    body: &mut (impl HttpBody<Data = Bytes> + Unpin),
    cap: usize,
    optimized: bool,
) -> Result<Bytes, ReadError> {
    collect_prefixed(body, cap, optimized, Bytes::new(), None).await
}

fn input_length(body: &impl HttpBody, prefix: usize) -> Option<usize> {
    usize::try_from(body.size_hint().exact()?)
        .ok()?
        .checked_add(prefix)
}

async fn collect_prefixed(
    body: &mut (impl HttpBody<Data = Bytes> + Unpin),
    cap: usize,
    optimized: bool,
    prefix: Bytes,
    pool: Option<&Arc<body_buffer::Pool>>,
) -> Result<Bytes, ReadError> {
    let hint = input_length(body, prefix.len());
    if hint.is_some_and(|n| n > cap) || prefix.len() > cap {
        return Err(ReadError::Size);
    }
    let mut read = prefix.len();
    let mut first = (!prefix.is_empty()).then_some(prefix);
    let mut combined = None::<body_buffer::Buffer>;
    while let Some(frame) = body.frame().await {
        let frame = frame.map_err(|_| ReadError::Peer)?;
        // Trailers carry no body bytes and are never forwarded (`strip_hops`).
        let Ok(data) = frame.into_data() else {
            continue;
        };
        if data.is_empty() {
            continue;
        }
        read = read
            .checked_add(data.len())
            .filter(|n| *n <= cap)
            .ok_or(ReadError::Size)?;
        if let Some(output) = &mut combined {
            output.append(&data);
        } else if let Some(initial) = first.take() {
            let capacity = if optimized {
                hint.unwrap_or(read.min(64 << 10)).max(read)
            } else {
                read
            };
            let pool = if optimized && hint.is_some() {
                pool
            } else {
                None
            };
            let mut output = body_buffer::Buffer::new(capacity, pool);
            output.append(&initial);
            output.append(&data);
            combined = Some(output);
        } else {
            first = Some(data);
        }
    }
    if hint.is_some_and(|hint| hint != read) {
        return Err(ReadError::Peer);
    }
    Ok(combined
        .map(body_buffer::Buffer::finish)
        .or(first)
        .unwrap_or_default())
}

async fn read_soap_operation(
    body: &mut (impl HttpBody<Data = Bytes> + Unpin),
    version: SoapVersion,
    max_prefix: usize,
    depth: usize,
    elements: usize,
    cap: usize,
) -> Result<(Bytes, String), SoapFault> {
    let mut saved = BytesMut::new();
    // Whether the prefix read so far holds the envelope's root: The scanner refuses a prefix without one, in its
    // own words, before it looks for a body child (shared/xml.ts, `scanEnvelope`).
    let mut started = false;
    while let Some(frame) = body.frame().await {
        let data = frame
            .map_err(|_| SoapFault::Read(ReadError::Peer))?
            .into_data()
            .map_err(|_| SoapFault::Read(ReadError::Peer))?;
        if data.is_empty() {
            continue;
        }
        if data.len() > cap - saved.len() {
            return Err(SoapFault::Read(ReadError::Size));
        }
        let assembling = !saved.is_empty();
        let buffer = if assembling {
            saved.extend_from_slice(&data);
            saved.as_ref()
        } else {
            data.as_ref()
        };
        let inspect = &buffer[..buffer.len().min(max_prefix)];
        if let Some(element) =
            soap_element(inspect, version, depth, elements).map_err(SoapFault::Envelope)?
        {
            let prefix = if assembling { saved.freeze() } else { data };
            return Ok((prefix, element));
        }
        started = envelope_started(inspect);
        if buffer.len() >= max_prefix {
            break;
        }
        if !assembling {
            saved.extend_from_slice(&data);
        }
    }
    if started {
        Err(SoapFault::NoElement)
    } else {
        Err(SoapFault::Envelope(
            "no SOAP Envelope found in the scanned prefix".to_owned(),
        ))
    }
}

/// Why a SOAP operation could not be read from the prefix of its envelope: the
/// body failed, the scanner refused the envelope, or the prefix ended before a body child.
#[derive(Debug)]
enum SoapFault {
    Read(ReadError),
    /// The scanner's sentence, after "the SOAP envelope was rejected: ".
    Envelope(String),
    /// No body child in the first `max_prefix` bytes, or the body ended first.
    NoElement,
}

async fn discard(body: &mut Incoming, cap: usize) -> bool {
    let mut remaining = cap as u64;
    if body.size_hint().exact().is_some_and(|n| n > remaining) {
        return false;
    }
    while let Some(frame) = body.frame().await {
        let Ok(frame) = frame else {
            return false;
        };
        if let Some(data) = frame.data_ref() {
            let Some(remainder) = remaining.checked_sub(data.len() as u64) else {
                return false;
            };
            remaining = remainder;
        }
    }
    true
}

struct Charge {
    pool: Arc<AtomicUsize>,
    amount: usize,
    body_queue: Option<Arc<body_admission::Queue>>,
    occupancy: Option<Box<body_admission::Occupancy>>,
}

impl Charge {
    fn new(pool: &Arc<AtomicUsize>, amount: usize, cap: usize) -> Option<Self> {
        // SeqCst pairs with the waiter registration in `body_admission::Queue::wait`.
        pool.try_update(SeqCst, SeqCst, |total| {
            total.checked_add(amount).filter(|n| *n <= cap)
        })
        .ok()?;
        Some(Self {
            pool: pool.clone(),
            amount,
            body_queue: None,
            occupancy: None,
        })
    }

    fn grow(&mut self, amount: usize, cap: usize) -> bool {
        let more = amount.saturating_sub(self.amount);
        if more != 0
            && self
                .pool
                .try_update(Relaxed, Relaxed, |total| {
                    total.checked_add(more).filter(|n| *n <= cap)
                })
                .is_err()
        {
            return false;
        }
        self.amount += more;
        if more != 0
            && let Some(occupancy) = &mut self.occupancy
        {
            occupancy.grow(more);
        }
        true
    }

    /// Returns bytes reserved beyond `amount`, such as spare growth capacity once a body is
    /// complete, so the forwarding phase holds only what it retains.
    fn shrink_to(&mut self, amount: usize) {
        let less = self.amount.saturating_sub(amount);
        if less == 0 {
            return;
        }
        self.amount -= less;
        if let Some(occupancy) = &mut self.occupancy {
            occupancy.shrink(less);
        }
        self.pool.fetch_sub(less, SeqCst);
        if let Some(queue) = &self.body_queue {
            queue.release();
        }
    }

    fn enter(&mut self, phase: body_admission::Phase) {
        if let Some(occupancy) = &mut self.occupancy {
            occupancy.enter(phase);
        }
    }
}

impl Drop for Charge {
    fn drop(&mut self) {
        self.pool.fetch_sub(self.amount, SeqCst);
        if self.amount != 0
            && let Some(queue) = &self.body_queue
        {
            queue.release();
        }
    }
}

struct ChargedBytes {
    bytes: Bytes,
    _charge: Charge,
}

impl AsRef<[u8]> for ChargedBytes {
    fn as_ref(&self) -> &[u8] {
        &self.bytes
    }
}

/// The longest a relayed response body may run once its headers have arrived. A token stream from
/// an inference backend is an ordinary chunked response, not SSE, and routinely outlives any
/// sensible `timeoutMs`; the lifecycle suite's NDJSON stream was cut mid-answer at the exchange
/// deadline. An hour bounds a body that never ends without bounding a generation that is merely
/// long; the 30 s write stall still cuts a client that stops reading.
const RELAYED_BODY_LIFETIME: Duration = Duration::from_secs(3600);

/// A response body under the route's `timeoutMs` as an idle bound: the timer restarts with every
/// frame, so a stream that keeps producing is never cut, and a backend that stalls after its
/// headers is cut `timeoutMs` after its last byte. Before the headers the whole-exchange deadline
/// applies unchanged (`timeout_at` around the exchange), so "accepts and never answers" is still a
/// 504 at `timeoutMs`.
struct TimedBody {
    body: Body,
    timer: Pin<Box<Sleep>>,
    idle: Duration,
    until: Instant,
    // Keep an admitted exchange charged until even passthrough bodies finish or disconnect.
    _flight: Charge,
    _route_flight: Option<Charge>,
    expired: bool,
}

struct StreamUpload {
    incoming: RequestBody,
    prefix: Bytes,
    remaining: usize,
    exceeded: Arc<AtomicBool>,
}

struct StreamDownload(Incoming);

/// What the client's request says about the response it can take: none of the body for `HEAD`,
/// and a validated body paced out to an HTTP/2 client rather than written at once.
#[derive(Clone, Copy)]
struct Reply {
    head: bool,
    paced: bool,
    /// Whether the caller negotiated an encoding and nothing on the response side has to read the
    /// body, so a compressed answer is carried through still encoded (`mayCarryEncoding` in
    /// the upstream request rules). When false a compressed answer is decoded here, as the
    /// runtime decodes it, because the caller did not ask to receive one.
    carry: bool,
}

enum Delivery {
    Http,
    Sse(streaming::StreamRule, streaming::Slots),
    // Boxed: the tunnel holds the upgrade futures and is far larger than the other variants.
    WebSocket(
        Box<streaming::Tunnel>,
        streaming::StreamRule,
        streaming::Slots,
    ),
}

impl HttpBody for StreamDownload {
    type Data = Bytes;
    type Error = BoxError;

    fn poll_frame(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
    ) -> Poll<Option<Result<Frame<Bytes>, BoxError>>> {
        loop {
            match std::task::ready!(Pin::new(&mut self.0).poll_frame(cx)) {
                Some(Ok(frame)) if frame.is_trailers() => continue,
                Some(Ok(frame)) => return Poll::Ready(Some(Ok(frame))),
                Some(Err(error)) => return Poll::Ready(Some(Err(error.into()))),
                None => return Poll::Ready(None),
            }
        }
    }

    fn is_end_stream(&self) -> bool {
        self.0.is_end_stream()
    }

    fn size_hint(&self) -> SizeHint {
        self.0.size_hint()
    }
}

impl HttpBody for StreamUpload {
    type Data = Bytes;
    type Error = BoxError;

    fn poll_frame(
        mut self: Pin<&mut Self>,
        ctx: &mut Context<'_>,
    ) -> Poll<Option<Result<Frame<Bytes>, BoxError>>> {
        let data = if self.prefix.is_empty() {
            match std::task::ready!(Pin::new(&mut self.incoming).poll_frame(ctx)) {
                Some(Ok(frame)) => frame.into_data().unwrap_or_default(),
                Some(Err(error)) => return Poll::Ready(Some(Err(error.into()))),
                None => return Poll::Ready(None),
            }
        } else {
            std::mem::take(&mut self.prefix)
        };
        let Some(remaining) = self.remaining.checked_sub(data.len()) else {
            self.exceeded.store(true, Relaxed);
            return Poll::Ready(Some(Err("request body exceeds route limit".into())));
        };
        self.remaining = remaining;
        Poll::Ready(Some(Ok(Frame::data(data))))
    }

    fn size_hint(&self) -> SizeHint {
        input_length(&self.incoming, self.prefix.len()).map_or_else(SizeHint::default, |length| {
            SizeHint::with_exact(length as u64)
        })
    }
}

impl HttpBody for TimedBody {
    type Data = Bytes;
    type Error = BoxError;

    fn poll_frame(
        mut self: Pin<&mut Self>,
        ctx: &mut Context<'_>,
    ) -> Poll<Option<Result<Frame<Bytes>, BoxError>>> {
        if self.expired {
            return Poll::Ready(None);
        }
        if self.timer.as_mut().poll(ctx).is_ready() {
            self.expired = true;
            return Poll::Ready(Some(Err("upstream response deadline exceeded".into())));
        }
        let frame = std::task::ready!(Pin::new(&mut self.body).poll_frame(ctx));
        if matches!(&frame, Some(Ok(frame)) if frame.is_data()) {
            let next = (Instant::now() + self.idle).min(self.until);
            self.timer.as_mut().reset(next);
        }
        Poll::Ready(frame)
    }

    fn is_end_stream(&self) -> bool {
        self.expired || self.body.is_end_stream()
    }
    fn size_hint(&self) -> SizeHint {
        self.body.size_hint()
    }
}

struct Gateway {
    active: ArcSwapOption<Snapshot>,
    bytes: Arc<body_admission::Budget>,
    body_buffers: Option<Arc<body_buffer::Pool>>,
    gzip_direct_output: bool,
    /// `APIM_RUST_WRITE_STALL_MS`: how long a client may accept no response byte.
    write_stall: Duration,
    in_flight: Arc<AtomicUsize>,
    peak_in_flight: AtomicUsize,
    /// Telemetry's own count: requests recorded while telemetry is on (`requestsTotal` on the poll
    /// and `/healthz`). Zero while counting is off, as `telemetry.requestsTotal` is.
    requests_total: AtomicUsize,
    /// Every request this process answered, counted whether or not telemetry is on (`process.served`).
    served: AtomicUsize,
    id: AtomicUsize,
    run_id: String,
    name: String,
    /// The control loop's outcome for `/healthz` (`lastPollAt`, `lastError`, ...); see
    /// [`config::PollStatus`]. Shared with the poll task, which writes it.
    poll: Arc<config::PollStatus>,
    log: Option<access_log::Log>,
    telemetry: Arc<telemetry::Telemetry>,
    client: Client,
    optimized: bool,
    require_full_coverage: bool,
    trusted_proxies: Vec<ipnet::IpNet>,
    unix_ingress: bool,
    cert_headers: CertificateHeaders,
    identity: IdentityTransport,
    counters: Arc<subscription_limits::Counters>,
    streams: Arc<AtomicUsize>,
    stream_access: watch::Sender<streaming::Access>,
    serving_from_cache: AtomicBool,
    failures: [AtomicUsize; FAILURES.len()],
    warning: Arc<Warnings>,
    key_exchange: Arc<key_exchange::Handshakes>,
}

#[derive(Clone, Copy)]
enum IngressPeer {
    Tcp(IpAddr),
    Unix,
}

#[derive(Clone, Copy)]
enum IngressProtocol {
    Http1,
    ProxyHttp2(Http2Windows),
    /// Direct TLS, with the key-exchange group its handshake used.
    Tls(Http2Windows, &'static str),
}

/// HTTP/2 receive windows. A stream waiting for blocking-validation memory is not read, so the
/// bytes its client already sent keep occupying the connection window; the connection window is
/// a multiple of the stream window so a few waiting streams cannot stall the streams that were
/// admitted on the same connection.
#[derive(Clone, Copy)]
struct Http2Windows {
    connection: u32,
    stream: u32,
}

/// What a PROXY protocol listener learned about one connection; `None` inside is a connection
/// that sent no header (a local health probe, or the front's own check).
#[derive(Clone)]
struct Proxied(Option<Arc<proxy_protocol::Header>>);

impl Proxied {
    /// A TLS-only front cannot rewrite HTTP, so whatever forwarded and certificate headers the
    /// client wrote are still on the request. Replace them with what the PROXY header asserts, in
    /// the shape an HTTP-mode front writes, so the trusted-proxy checks downstream stay the only
    /// place that reads them. Without a header nothing is asserted: the request is the loopback
    /// peer's own.
    fn rewrite(&self, headers: &mut HeaderMap, certificates: &CertificateHeaders) {
        for name in [
            "forwarded",
            "x-forwarded-for",
            "x-forwarded-host",
            "x-forwarded-proto",
        ] {
            headers.remove(name);
        }
        certificates.strip(headers);
        let Some(header) = &self.0 else {
            return;
        };
        if let Some(source) = header.source
            && let Ok(value) = HeaderValue::from_str(&source.to_string())
        {
            headers.insert("x-forwarded-for", value);
        }
        headers.insert(
            "x-forwarded-proto",
            HeaderValue::from_static(if header.tls { "https" } else { "http" }),
        );
        // TLV slots are subject, issuer, fingerprint, SANs; the header slots put verify at 2.
        for (slot, field) in [(0, 0), (1, 1), (2, 3), (3, 4)] {
            if let Some(value) = header.certificate[slot]
                .as_deref()
                .and_then(|value| HeaderValue::from_str(value).ok())
            {
                certificates.assert(headers, field, value);
            }
        }
        if header.verified && header.certificate[0].is_some() {
            certificates.assert(headers, 2, HeaderValue::from_static("SUCCESS"));
        }
    }
}

impl IngressPeer {
    fn trusted(self, proxies: &[ipnet::IpNet]) -> bool {
        match self {
            Self::Unix => true,
            Self::Tcp(ip) => policies::in_networks(ip, proxies),
        }
    }

    /// The client's address, canonical as `effectiveClientIp` (shared/net.ts) makes it: a dual-stack
    /// listener's `::ffff:a.b.c.d` is the IPv4 address it stands for, in the log, the allowlist and the
    /// rate-limit keys alike.
    fn client_ip(self, headers: &HeaderMap, proxies: &[ipnet::IpNet]) -> IpAddr {
        let fallback = match self {
            Self::Unix => IpAddr::V4(Ipv4Addr::LOCALHOST),
            Self::Tcp(ip) => ip.to_canonical(),
        };
        if self.trusted(proxies) {
            policies::forwarded_client_ip(fallback, headers, proxies).to_canonical()
        } else {
            fallback
        }
    }
}

#[derive(Clone, Copy, Debug)]
enum Failure {
    Transport,
    Timeout,
    Body,
    Encoding,
    Validation,
    Budget,
    Buffer,
    Pool,
}

enum Inspection {
    Complete(hyper::http::response::Parts, Bytes),
    Passthrough(Response<Body>),
}

impl Failure {
    fn label(self) -> &'static str {
        match self {
            Self::Transport => "transport",
            Self::Timeout => "timeout",
            Self::Body => "body",
            Self::Encoding => "encoding",
            Self::Validation => "validation",
            Self::Budget => "budget",
            Self::Buffer => "buffer",
            Self::Pool => "pool",
        }
    }
}

const FAILURES: [Failure; 8] = [
    Failure::Transport,
    Failure::Timeout,
    Failure::Body,
    Failure::Encoding,
    Failure::Validation,
    Failure::Budget,
    Failure::Buffer,
    Failure::Pool,
];

impl Gateway {
    fn activate(&self, snapshot: Snapshot, cached: bool) {
        let subscriptions = snapshot.subscription_ids();
        self.stream_access.send_modify(|access| {
            access.subscriptions = subscriptions;
            access.ready = true;
        });
        self.serving_from_cache.store(cached, Relaxed);
        self.active.store(Some(Arc::new(snapshot)));
    }

    async fn poll(&self, mut control: Control, interval: Duration) {
        self.poll.set_interval(interval);
        let mut reported: Option<String> = None;
        let mut can_restore = true;
        // The control plane learns of an activation only from the digest the next poll reports,
        // and operations and subscriptions waiting on the fleet wait for that report. So the poll
        // after an activation goes out at once instead of an interval later: one extra unchanged
        // poll per change, and every change converges one interval sooner.
        let acknowledge = Duration::from_millis(250).min(interval);
        // Regular polls run on a grid of ticks from here, as the interval timer did: a poll that
        // outlasts a tick loses that tick instead of being followed at once by a second poll.
        let origin = Instant::now();
        loop {
            // Set when the next poll should not wait for the grid (the activation and refusal cases above).
            let mut fast: Option<Duration> = None;
            let active = self.active.load_full();
            let digest = active.as_ref().map_or("", |cfg| &cfg.digest);
            let coverage = self.coverage_block(active.as_deref());
            // Only coverage is a block the gateway chooses; a refused document, a wire-version skew
            // and an unreachable control plane are reported through the poll itself
            // (`config::PollStatus`).
            match control
                .poll(
                    digest,
                    self.requests_total.load(Relaxed),
                    coverage.as_deref(),
                )
                .await
            {
                Ok(Some(snapshot)) => {
                    self.activate(snapshot, false);
                    can_restore = false;
                    reported = None;
                    fast = Some(acknowledge);
                }
                Ok(None) => {
                    self.serving_from_cache.store(false, Relaxed);
                    reported = None;
                }
                Err(ControlError::Revoked) => {
                    can_restore = false;
                    self.active.store(None);
                    self.serving_from_cache.store(false, Relaxed);
                    self.stream_access.send_modify(|access| {
                        access.subscriptions.clear();
                        access.ready = false;
                    });
                    control.invalidate_cache().await;
                    reported = None;
                }
                Err(ControlError::Resync(reason)) => {
                    // Not an outage and not a reason to restore from disk: what is serving is the
                    // last document that verified. The whole document is one poll away, so that
                    // poll goes out at once (incremental-config).
                    eprintln!("control plane poll: {reason}");
                    fast = Some(acknowledge);
                }
                Err(ControlError::Retry(reason)) => {
                    if reported.as_ref() != Some(&reason) {
                        eprintln!("control plane poll: {reason}");
                    }
                    reported = Some(reason);
                    if can_restore {
                        can_restore = false;
                        self.restore(&mut control).await;
                    }
                }
                Err(ControlError::Skew(reason)) => {
                    // The control plane speaks another wire version. Nothing it answers can be
                    // activated by this build, so what is serving is kept, and the reason goes out
                    // on every poll and on /healthz until the build is upgraded (the
                    // `activationBlocked`). The next poll goes out at the interval, as for any
                    // refusal: the answer does not change until someone upgrades a side.
                    if reported.as_ref() != Some(&reason) {
                        eprintln!("control plane poll: {reason}");
                    }
                    reported = Some(reason);
                    if can_restore {
                        can_restore = false;
                        self.restore(&mut control).await;
                    }
                }
            }
            let wait = fast.unwrap_or_else(|| next_poll_wait(origin, interval, Instant::now()));
            tokio::time::sleep(wait).await;
        }
    }

    /// The snapshot the control plane could not give this instance, restored from disk when a poll
    /// fails before anything is activated.
    async fn restore(&self, control: &mut Control) {
        match control.restore().await {
            Ok(Some(snapshot)) => self.activate(snapshot, true),
            Ok(None) => {}
            Err(ControlError::Retry(reason) | ControlError::Resync(reason)) => {
                eprintln!("could not restore the gateway snapshot: {reason}")
            }
            Err(ControlError::Skew(_) | ControlError::Revoked) => {
                unreachable!("snapshot restoration uses local assets")
            }
        }
    }

    /// Why this gateway will not activate the document it holds, when that reason is coverage:
    /// the Rust gateway lacks routes or operations the document has (`APIM_RUST_REQUIRE_FULL_COVERAGE`).
    fn coverage_block(&self, snapshot: Option<&Snapshot>) -> Option<String> {
        snapshot
            .filter(|cfg| self.require_full_coverage && !cfg.complete())
            .map(|cfg| {
                format!(
                    "Rust coverage: {} unsupported routes, {} unsupported operations",
                    cfg.total - cfg.supported,
                    cfg.unsupported_operations
                )
            })
    }

    /// Whether the active document lets this gateway serve: one is active, and when full coverage is required,
    /// it covers every route and operation. The one readiness rule, read by `GET` and `HEAD /readyz` alike.
    fn eligible(&self, snapshot: Option<&Snapshot>) -> bool {
        snapshot.is_some_and(|cfg| !self.require_full_coverage || cfg.complete())
    }

    /// `HEAD /readyz`: the readiness status `GET /readyz` answers, with no diagnostics collected and no body
    /// (data-plane-gateway, "Liveness and readiness are probed"). Diagnostics walk the whole estate, so a
    /// probe that asks only for the status must not pay for them on every call (review 2026-12-11 §G5).
    fn readiness_status(&self, snapshot: Option<&Snapshot>) -> Response<Body> {
        response(
            if self.eligible(snapshot) {
                Status::OK
            } else {
                Status::SERVICE_UNAVAILABLE
            },
            "application/json",
            Bytes::new(),
        )
    }

    fn status(&self, snapshot: Option<&Snapshot>, ready: bool) -> Response<Body> {
        let eligible = self.eligible(snapshot);
        let poll = self.poll.view();
        // The fields `/healthz` carries that a consumer relies on: the control
        // plane's poll state, what this instance enforces, and the counters an operator reads first.
        // Fields this runtime does not have (heap, DNS cache) and absent ones (concurrency gauge, artifact
        // cache) are not reported; see openspec/specs/data-plane-gateway/spec.md, "Health body".
        let blocked = self.coverage_block(snapshot).or(poll.refusal);
        let mut result = json!({"ok":eligible,"service":"data-plane","name":self.name,
            "routes":0,"configDigest":null,"environment":snapshot.map(|cfg| cfg.environment.as_str()),
            "subscriptions":snapshot.map_or(0, |cfg| cfg.subscription_count()),
            "trustSystemRoots":backend_tls::system_roots_enabled(),
            "lastPollAt":poll.last_poll_at,"stale":poll.stale,"decommissioned":poll.decommissioned,
            "lastError":poll.last_error,"activationBlocked":blocked,
            "settings":snapshot.map(|cfg| cfg.settings.in_force()),
            "telemetry":{"enabled":snapshot.is_none_or(|cfg| cfg.settings.telemetry)},
            "streams":{"open":self.streams.load(Relaxed),
                "maxTotal":snapshot.map(|cfg| cfg.settings.max_concurrent_upgrades)},
            "quotaKeys":self.counters.quota_keys(),
            "breakers":snapshot.map_or_else(Vec::new, |cfg| cfg.open_breakers()),
            "responseCache":snapshot.map_or(Value::Null, |cfg| cfg.cache.stats()),
            "runId":self.run_id,"link":{"runId":self.run_id},"requestsTotal":self.requests_total.load(Relaxed),
            "servingFromCache":self.serving_from_cache.load(Relaxed)});
        let mut process = process_stats();
        process["inFlight"] = json!(self.in_flight.load(Relaxed));
        process["peakInFlight"] = json!(self.peak_in_flight.load(Relaxed));
        process["served"] = json!(self.served.load(Relaxed));
        result["process"] = process;
        if let Some(config) = snapshot {
            result["routes"] = json!(config.total);
            result["supportedRoutes"] = json!(config.supported);
            result["fullySupportedRoutes"] = json!(config.fully_supported);
            result["unsupportedRoutes"] = json!(config.total - config.supported);
            result["unsupportedOperations"] = json!(config.unsupported_operations);
            result["configDigest"] = json!(config.digest);
        }
        result["upstreamFailures"] = FAILURES
            .into_iter()
            .map(|failure| {
                (
                    failure.label().to_owned(),
                    json!(self.failures[failure as usize].load(Relaxed)),
                )
            })
            .collect::<serde_json::Map<_, _>>()
            .into();
        if let Some(pool) = &self.body_buffers {
            let (eligible, reused) = pool.counts();
            result["validationBufferReuse"] = json!({"eligible":eligible,"reused":reused});
        }
        if let Some(stats) = self.bytes.stats() {
            result["validationBufferAdmission"] = json!(stats);
        }
        result["validationBufferUsage"] = json!(self.bytes.usage());
        if let Some(residency) = self.bytes.residency() {
            result["validationBufferResidency"] = json!(residency);
        }
        result["validationWarnings"] = json!({
            "observed": self.warning.observed.load(Relaxed),
            "sampleDropped": self.warning.dropped.load(Relaxed),
        });
        // The health report: the live trust anchors, and the validation counters as the next poll would carry
        // them (`ValidationCounterSet.snapshot()` is the count not yet accepted). `queueDepth` and
        // `poolDropped` have no counterpart here (no sampling pool; the spec lists them as absent).
        let now = time::OffsetDateTime::now_utc();
        result["trustAnchors"] = json!(snapshot.map_or(0, |cfg| {
            cfg.trust_anchors
                .iter()
                .filter(|expiry| **expiry > now)
                .count()
        }));
        let counted = self
            .telemetry
            .validation(
                self.warning.observed.load(Relaxed) as u64,
                self.warning.dropped.load(Relaxed) as u64,
            )
            .since(self.telemetry.validation_acked());
        result["validation"] = json!({
            "rejected": counted.rejected,
            "observed": counted.observed,
            "sampleDropped": counted.sample_dropped,
            "unavailable": counted.unavailable,
            "budgetShed": counted.budget_shed,
            "blockingBytesInUse": self.bytes.used(),
            "blockingBudgetBytes": snapshot.map_or(0, |cfg| cfg.settings.blocking_buffer_budget_bytes),
        });
        result["tlsKeyExchange"] =
            self.key_exchange
                .to_json(snapshot.map_or(key_exchange::Policy::default(), |cfg| {
                    cfg.settings.tls_key_exchange
                }));
        if let Some(log) = &self.log {
            result["accessLog"] = json!({"lines": log.lines.load(Relaxed), "errors": log.errors.load(Relaxed),
                "enabled": snapshot.is_none_or(|config| config.settings.access_log)});
        }
        response(
            if ready && !eligible {
                Status::SERVICE_UNAVAILABLE
            } else {
                Status::OK
            },
            "application/json",
            result.to_string().into(),
        )
    }

    async fn handle(&self, request: Request<Incoming>, peer: IngressPeer) -> Response<Body> {
        let started = std::time::Instant::now();
        let snapshot = self.active.load_full();
        let path = request.uri().path();
        if path == "/readyz" && request.method() == hyper::Method::HEAD {
            return self.readiness_status(snapshot.as_deref());
        }
        if path == "/healthz" || path == "/readyz" {
            return self.status(snapshot.as_deref(), path == "/readyz");
        }
        // Before the Unix-socket refusal below, because every problem body carries the request id.
        let id = request
            .headers()
            .get(&REQUEST_ID)
            .filter(|s| !s.is_empty() && s.len() <= 128 && s.to_str().is_ok())
            .cloned()
            .unwrap_or_else(|| {
                let index = self.id.fetch_add(1, Relaxed);
                HeaderValue::from_str(&format!("{}-{index:x}", self.run_id))
                    .expect("generated request ID")
            });
        if self.unix_ingress && matches!(peer, IngressPeer::Tcp(_)) {
            return problem(
                Status::NOT_FOUND,
                "Gateway API is served on the Unix socket",
                id.to_str().unwrap_or_default(),
            );
        }
        self.served.fetch_add(1, Relaxed);
        let settings = snapshot.as_ref().map(|cfg| &cfg.settings);
        let telemetry = settings.is_none_or(|settings| settings.telemetry).then(|| {
            (
                self.telemetry.clone(),
                settings.map_or(2000, |settings| settings.telemetry_max_series),
                settings.map_or(15, |settings| settings.telemetry_max_windows_per_report),
            )
        });
        // Telemetry's count, which is taken only when the request is recorded (`telemetry.record`).
        if telemetry.is_some() {
            self.requests_total.fetch_add(1, Relaxed);
        }
        let mut observed = Exchange::new(
            started,
            telemetry,
            settings.is_some_and(|settings| settings.server_timing),
        );
        observed.trace(request.headers());
        if settings.is_none_or(|settings| settings.access_log)
            && let Some(log) = &self.log
            && let Some(permit) = log.reserve().await
        {
            let ip = peer.client_ip(request.headers(), &self.trusted_proxies);
            observed.enable_log(
                log,
                permit,
                &request,
                LogIdentity {
                    request: &id,
                    environment: snapshot.as_ref().map_or("", |cfg| &cfg.environment),
                    gateway: &self.name,
                    instance: &self.run_id,
                    client: ip,
                },
                (
                    settings.map_or(128 << 20, |settings| settings.access_log_max_bytes),
                    settings.map_or(5, |settings| settings.access_log_keep),
                ),
            );
        }
        let (parts, incoming) = request.into_parts();
        let mut incoming = Some(observed.request_body(incoming));
        let mut policy_headers = HeaderMap::new();
        let mut result = self
            .dispatch(
                Request::from_parts(parts, ()),
                &mut incoming,
                (peer, &id),
                snapshot.as_deref(),
                &mut policy_headers,
                &mut observed,
            )
            .await;
        // A streaming HTTP/1 ingress may still be writing a rejected request. Drain it
        // within the gateway's limits so closing the upstream cannot replace our response.
        if let Some(incoming) = incoming.as_mut().filter(|body| !body.is_end_stream()) {
            let drained = if let Some(settings) = snapshot.as_ref().map(|cfg| &cfg.settings)
                && let Some(_slot) =
                    Charge::new(&self.in_flight, 1, settings.max_concurrent_requests)
            {
                timeout(
                    Duration::from_secs(30),
                    discard(&mut incoming.body, settings.max_body_bytes),
                )
                .await
                .unwrap_or(false)
            } else {
                false
            };
            if !drained {
                result
                    .headers_mut()
                    .insert(header::CONNECTION, HeaderValue::from_static("close"));
            }
        }
        // Answers that never reached a route's response rules (problems, refusals) take the policy headers here.
        // An answer that did was written with them already, by `with_policy_headers`, which drained them.
        with_policy_headers(result.headers_mut(), &mut policy_headers, |_| {});
        result.headers_mut().insert(&REQUEST_ID, id);
        if let Some(completion) = observed.observe(&mut result) {
            return result.map(|body| completion.wrap(body));
        }
        result
    }

    async fn dispatch(
        &self,
        mut request: Request<()>,
        input: &mut Option<RequestBody>,
        (peer, id): (IngressPeer, &HeaderValue),
        config: Option<&Snapshot>,
        policy_headers: &mut HeaderMap,
        observed: &mut Exchange,
    ) -> Response<Body> {
        let request_id = id.to_str().unwrap_or_default();
        let Some(config) = config else {
            // No document: either this instance was decommissioned (its token revoked, which clears the
            // snapshot) or it has never had one. The two are answered differently (`serve`).
            if self.poll.view().decommissioned {
                observed.outcome("decommissioned");
                return problem(Status::SERVICE_UNAVAILABLE, REVOKED_DETAIL, request_id);
            }
            observed.outcome("no-config");
            return problem(Status::SERVICE_UNAVAILABLE, NO_CONFIG_DETAIL, request_id);
        };
        let ingress_uri = request.uri().clone();
        let trusted_peer = peer.trusted(&self.trusted_proxies);
        // A direct-TLS connection's certificate headers were written by `Proxied::rewrite` from the
        // gateway's own handshake, so they are read as a trusted proxy's are. The peer is still not
        // a trusted proxy: `client_ip` and the forwarded scheme keep using `trusted_peer` alone.
        let certificate_trusted =
            trusted_peer || request.extensions().get::<edge_tls::DirectTls>().is_some();
        let public_scheme = rpc::public_scheme(&request, trusted_peer);
        let path = ingress_uri.path();
        if path.contains("//")
            || path.split('/').any(|segment| {
                matches!(segment, "." | "..")
                    || (segment.contains('%')
                        && ["%2e", ".%2e", "%2e.", "%2e%2e"]
                            .iter()
                            .any(|dot| segment.eq_ignore_ascii_case(dot)))
            })
        {
            return problem(Status::BAD_REQUEST, "Unsupported path encoding", request_id);
        }
        let authority = request
            .headers()
            .get(header::HOST)
            .and_then(|h| h.to_str().ok())
            .unwrap_or_default();
        let host = authority
            .split(':')
            .next()
            .unwrap_or_default()
            .to_ascii_lowercase();
        let Some(route) = config.route(&host, path) else {
            observed.outcome("no-route");
            return problem(
                Status::NOT_FOUND,
                "no published route matches this host and path",
                request_id,
            );
        };
        observed.route(&route.log);
        observed.redact_key(&ingress_uri, route.log.query_key.as_deref());
        // Built before the ceilings, so a refusal at either is in the route's own error format.
        let mut errors = rpc::Errors {
            format: route.error_format,
            request_id: id.to_str().unwrap_or_default(),
            id: Value::Null,
        };
        let concurrency = route
            .rules
            .as_ref()
            .ok()
            .and_then(|rules| rules.admission.concurrency.as_ref());
        let Some(flight) = Charge::new(&self.in_flight, 1, config.settings.max_concurrent_requests)
        else {
            // The gate checks the route's own ceiling before the instance's (`tryAcquire`): a full route on a full instance is named as the route, which is the
            // statement about that backend, not about the whole gateway.
            if let Some(gate) = concurrency.filter(|gate| gate.counter.load(Relaxed) >= gate.limit)
            {
                observed.outcome("route-saturated");
                return shed_route(&errors, gate);
            }
            observed.outcome("instance-saturated");
            let mut reply = errors.detail_with(
                Status::SERVICE_UNAVAILABLE,
                "this gateway instance is at its concurrent-request ceiling; the request was shed rather than queued",
                json!({"maxInFlight": config.settings.max_concurrent_requests, "scope": "instance"}),
            );
            // The route's own Retry-After when the route has a unit, and one second when not.
            let retry_after = concurrency.map_or(HeaderValue::from_static("1"), |gate| {
                gate.retry_after.clone()
            });
            reply.headers_mut().insert(header::RETRY_AFTER, retry_after);
            return reply;
        };
        // `/healthz`'s peakInFlight: the high-water mark, read where a request takes its slot.
        self.peak_in_flight
            .fetch_max(self.in_flight.load(Relaxed), Relaxed);
        if route.deprecated {
            policy_headers.insert("deprecation", HeaderValue::from_static("true"));
            if let Some(sunset) = &route.sunset {
                policy_headers.insert("sunset", sunset.clone());
            }
        }
        let Ok(rules) = &route.rules else {
            return errors.problem(
                Status::SERVICE_UNAVAILABLE,
                "Route requires a different gateway",
            );
        };
        if route.jsonrpc {
            observed.inspect_rpc(
                rules.cap,
                config.settings.blocking_buffer_budget_bytes,
                &self.bytes,
            );
        }
        // Inbound step 3: the declared length and the content type are read from the
        // headers before the IP allowlist, CORS and authentication, so a body refused for its size or type is
        // refused whoever sent it. A chunked body declares no length, and its streamed cap is enforced where it is read.
        if let Some(original) = input.as_mut() {
            if input_length(original, 0).is_some_and(|n| n > rules.cap) {
                return errors.problem(
                    Status::PAYLOAD_TOO_LARGE,
                    &too_large_declared(rules.cap, rules.cap_owner),
                );
            }
            // Any method but GET and HEAD may carry a body.
            let has_body = !matches!(*request.method(), hyper::Method::GET | hyper::Method::HEAD)
                && !original.is_end_stream();
            if has_body
                && !rules.media.is_empty()
                && !matches_media(request.headers(), &rules.media)
            {
                let media = media_of(request.headers());
                let got = if media.is_empty() {
                    "nothing"
                } else {
                    media.as_str()
                };
                return errors.problem(
                    Status::UNSUPPORTED_MEDIA_TYPE,
                    &format!(
                        "this route accepts only {} (got \"{got}\")",
                        rules.media.join(" or ")
                    ),
                );
            }
        }
        let client_ip = peer.client_ip(request.headers(), &self.trusted_proxies);
        let admission = &rules.admission;
        if let Some(cors) = &admission.cors {
            cors.response_headers(request.headers(), policy_headers);
        }
        if !admission.allow.is_empty() && !policies::in_networks(client_ip, &admission.allow) {
            observed.outcome("ip-denied");
            return errors.detail(
                Status::FORBIDDEN,
                "this client address is not allowed to call this API",
            );
        }
        if let Some(response) = admission
            .cors
            .as_ref()
            .and_then(|cors| cors.preflight(&request))
        {
            return response;
        }
        let agent_card = route.card.as_ref().filter(|card| card.matches(&request));
        let card_reply = |card: &rpc::AgentCard| {
            card.reply(
                &request,
                &route.base,
                rules
                    .subscription_key
                    .as_ref()
                    .and_then(config::SubscriptionKey::header_name),
                trusted_peer,
                request_id,
            )
        };
        if let Some(card) = agent_card.filter(|card| card.card_public) {
            return card_reply(card);
        }
        let subscription = match rules
            .subscription_key
            .as_ref()
            .map(|key| key.authorize(request.headers(), request.uri().query(), config))
        {
            Some(Ok(subscription)) => {
                observed.subscriber(&subscription.id, subscription.application_id.as_deref());
                Some(subscription)
            }
            Some(Err(refusal)) => {
                observed.outcome(refusal.outcome);
                return errors.detail(refusal.status, &refusal.detail);
            }
            None => None,
        };
        if let Some(response) = admission
            .basic
            .as_ref()
            .and_then(|auth| auth.authorize(request.headers(), &errors))
        {
            return response;
        }
        let jwt_identity = if let Some(jwt) = &admission.jwt {
            match jwt
                .authorize(request.headers(), &self.identity, &self.client)
                .await
            {
                Ok(identity) => Some(identity),
                Err((status, detail)) => return errors.detail(status, &detail),
            }
        } else {
            None
        };
        let introspected = if let Some(introspection) = &admission.introspection {
            match introspection
                .authorize(request.headers(), &self.identity, &self.client)
                .await
            {
                Ok(claims) => Some(claims),
                Err((status, detail)) => return errors.detail(status, &detail),
            }
        } else {
            None
        };
        if let Some(mtls) = &admission.mtls
            && let Err((status, detail)) =
                mtls.authorize(request.headers(), &self.cert_headers, certificate_trusted)
        {
            return errors.detail(status, detail);
        }
        if let Some(card) = agent_card {
            return card_reply(card);
        }
        if let Some(subscription) = subscription
            && let Err(refusal) = self.counters.check(
                &rules.subscriber_limits,
                subscription,
                &rules.resource_id,
                None,
                policy_headers,
            )
        {
            observed.outcome(if refusal.status == Status::FORBIDDEN {
                "quota-exceeded"
            } else {
                "rate-limited"
            });
            return errors.detail_with(refusal.status, &refusal.detail, refusal.extra);
        }
        // `trace.id` reads the header as sent, not as the trace context validated it. The
        // the trace-id reader takes the second field of any value with three or more, so a version or span
        // it would not continue still names its trace in a template.
        let trace_id = exchange::joined_header(request.headers(), "traceparent")
            .and_then(|bytes| String::from_utf8(bytes).ok())
            .and_then(|value| {
                let mut fields = value.split('-');
                let trace = fields.nth(1)?;
                fields.next()?;
                if trace
                    .bytes()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
                {
                    trace.as_bytes().try_into().ok()
                } else {
                    None
                }
            });
        let claims = jwt_identity
            .as_ref()
            .filter(|_| admission.mtls.is_none() && admission.introspection.is_none());
        // `${header.<name>}` reads the caller's headers as they arrived, and the request itself is changed and
        // consumed long before the response's templates render, so a route that names one keeps a copy.
        let inbound_headers = rules.reads_headers.then(|| request.headers().clone());
        // `${query.<name>}` reads the query the gateway forwards, so a subscription credential the gateway
        // strips from the query (`forwardCredentials` off) is not a value a template can copy (review
        // 2026-12-11 §G2). The same filter the forwarded query takes, below.
        let template_query = rules.subscription_key.as_ref().map_or_else(
            || ingress_uri.query().map(std::borrow::Cow::Borrowed),
            |key| key.upstream_query(ingress_uri.query()),
        );
        let mut template_context = template::Context {
            route,
            environment: &config.environment,
            subscription,
            operation: None,
            request_id: errors.request_id,
            trace_id,
            client_ip,
            query: template_query.as_deref(),
            headers: inbound_headers.as_ref(),
            claims: if admission.mtls.is_some() {
                None
            } else {
                introspected
                    .as_ref()
                    .map(|claims| &claims.values)
                    .or_else(|| claims.map(|identity| &identity.claims))
            },
            jwt: claims.is_some(),
            certificate: certificate_trusted
                .then(|| self.cert_headers.template_certificate(request.headers()))
                .flatten(),
            now: time::OffsetDateTime::now_utc(),
        };
        if let Some((label, response)) = admission.preconditions.iter().find_map(|rule| {
            rule.rejection(
                &request,
                certificate_trusted.then_some(&self.cert_headers),
                &errors,
                &template_context,
            )
            .map(|response| (rule.label(), response))
        }) {
            observed.outcome("precondition");
            observed.precondition(label);
            return response;
        }
        observed.start_capture(request.headers());
        let suffix = if route.base == "/" {
            path
        } else {
            &path[route.base.len()..]
        };
        let suffix = if suffix.is_empty() { "/" } else { suffix };
        let original = input.as_mut().expect("request body is available");
        // A request is taken as a WebSocket upgrade only on a route that allows one and that asks for it with
        // `Upgrade: websocket` . Any other upgrade on a route without a
        // WebSocket is refused (spec rust-gateway-qualification, "Forward explicitly unvalidated REST streams");
        // on a WebSocket route another protocol is an ordinary request. The handshake itself is
        // checked once the ceiling has admitted it, below, after the ceiling admits it.
        let websocket_route = rules.streams.is_some_and(|rule| rule.websocket);
        if request.headers().contains_key(header::UPGRADE) && !websocket_route {
            return errors.problem(Status::BAD_REQUEST, "Unsupported protocol upgrade");
        }
        let wants_websocket = websocket_route
            && request
                .headers()
                .get(header::UPGRADE)
                .is_some_and(|value| value.as_bytes().eq_ignore_ascii_case(b"websocket"));
        if wants_websocket && !original.is_end_stream() {
            return errors.problem(Status::BAD_REQUEST, "Unsupported protocol upgrade");
        }
        let mut prefix = Bytes::new();
        let mut rpc_body = None;
        let budget = config.settings.blocking_buffer_budget_bytes;
        let optimized = self.optimized;
        let op = if let Some(kind) = rules.rpc {
            if request.method() == hyper::Method::POST {
                // A body posted under a sub-path is not an RPC endpoint; any other method is answered by
                // the method's own refusal below, whatever the path.
                if suffix != "/" {
                    return errors.problem(Status::NOT_FOUND, "RPC endpoint not found");
                }
                if !matches!(encoding(request.headers()), Some(ContentEncoding::Identity)) {
                    return errors
                        .problem(Status::BAD_REQUEST, "Unsupported request content encoding");
                }
                let length = input_length(original, 0);
                if length.is_some_and(|n| n > rules.cap) {
                    return errors.problem(
                        Status::PAYLOAD_TOO_LARGE,
                        &too_large_declared(rules.cap, rules.cap_owner),
                    );
                }
                let body_deadline = Instant::now() + Duration::from_secs(240);
                let Some(charge) = self
                    .bytes
                    .admit(
                        length.unwrap_or(rules.cap),
                        budget,
                        body_admission::Priority::Request,
                    )
                    .await
                else {
                    self.bytes.reject(body_admission::Reservation::Request);
                    return body_budget_shed(&errors, observed);
                };
                let body = match tokio::time::timeout_at(
                    body_deadline,
                    collect(original, rules.cap, optimized),
                )
                .await
                {
                    Ok(Ok(bytes)) => bytes,
                    Ok(Err(ReadError::Size)) => {
                        return errors.problem(
                            Status::PAYLOAD_TOO_LARGE,
                            &too_large_while_streaming(rules.cap, rules.cap_owner),
                        );
                    }
                    Ok(Err(ReadError::Peer | ReadError::Budget)) => {
                        return errors.rpc(
                            Status::BAD_REQUEST,
                            -32700,
                            "Request body could not be read",
                        );
                    }
                    Err(_) => {
                        return errors
                            .problem(Status::REQUEST_TIMEOUT, "Request body deadline exceeded");
                    }
                };
                if rules
                    .json_scan
                    .as_ref()
                    .expect("RPC structural validator")
                    .check(&body, optimized)
                    .is_err()
                {
                    return errors.rpc(
                        Status::BAD_REQUEST,
                        -32700,
                        "Unacceptable JSON-RPC document",
                    );
                }
                let call = match rpc::Call::parse(kind, &body) {
                    Ok(call) => call,
                    Err(message) => return errors.rpc(Status::BAD_REQUEST, -32600, message),
                };
                errors.id = call.id;
                // Order: an undeclared method is named before a stream is refused.
                let Some(found) = rules.rpc_operation(&call.selector) else {
                    observed.outcome("rpc-unknown-method");
                    return errors.problem(
                        Status::NOT_FOUND,
                        &format!(
                            "\"{}\" is not an operation this API declares",
                            call.selector
                        ),
                    );
                };
                if kind.is_stream_method(&call.selector)
                    && rules.streams.is_none_or(|stream| !stream.sse)
                {
                    observed.outcome("rpc-unknown-method");
                    return errors.problem(
                        Status::SERVICE_UNAVAILABLE,
                        "streaming is not enabled for this route",
                    );
                }
                rpc_body = Some(Bytes::from_owner(ChargedBytes {
                    bytes: body,
                    _charge: charge,
                }));
                Some(found)
            } else if kind == rpc::Kind::Mcp
                && matches!(
                    *request.method(),
                    hyper::Method::GET | hyper::Method::DELETE
                )
                && suffix == "/"
                && let Some(session) = rules.rpc_session.as_ref()
            {
                Some(session)
            } else {
                // Stateless: the server offers no stream to GET and no session to DELETE, and says so
                // in the gateway's words: the stream and the session end need `passthrough.sse`.
                observed.outcome("no-route");
                let message = if kind == rpc::Kind::Mcp
                    && matches!(
                        *request.method(),
                        hyper::Method::GET | hyper::Method::DELETE
                    ) {
                    format!(
                        "{} on an mcp route opens the server→client stream or ends a session, which need \
                         passthrough.sse; without it this route accepts POST only",
                        request.method()
                    )
                } else {
                    format!("this {} route accepts POST", kind.name())
                };
                let mut reply = errors.problem(Status::METHOD_NOT_ALLOWED, &message);
                reply
                    .headers_mut()
                    .insert(header::ALLOW, HeaderValue::from_static("POST"));
                return reply;
            }
        } else if let (Some(version), Some((max_prefix, depth, elements))) =
            (route.soap, rules.soap_prefix)
        {
            if request.method() != hyper::Method::POST || suffix != "/" {
                observed.outcome("no-operation");
                return errors.problem(
                    Status::NOT_FOUND,
                    &format!(
                        "\"{} {suffix}\" is not an operation this API declares",
                        request.method()
                    ),
                );
            }
            if !matches!(encoding(request.headers()), Some(ContentEncoding::Identity)) {
                return errors.problem(Status::BAD_REQUEST, "Unsupported request content encoding");
            }
            if input_length(original, 0).is_some_and(|n| n > rules.cap) {
                return errors.problem(
                    Status::PAYLOAD_TOO_LARGE,
                    &too_large_declared(rules.cap, rules.cap_owner),
                );
            }
            let element = match timeout(
                Duration::from_secs(240),
                read_soap_operation(original, version, max_prefix, depth, elements, rules.cap),
            )
            .await
            {
                Ok(Ok((bytes, element))) => {
                    prefix = bytes;
                    element
                }
                Ok(Err(SoapFault::Read(ReadError::Size))) => {
                    return errors.problem(
                        Status::PAYLOAD_TOO_LARGE,
                        &too_large_while_streaming(rules.cap, rules.cap_owner),
                    );
                }
                Ok(Err(SoapFault::Read(ReadError::Peer | ReadError::Budget))) => {
                    return errors.problem(Status::BAD_REQUEST, "Invalid SOAP operation envelope");
                }
                // The two refusals while it reads the envelope: the scanner's, and the
                // prefix that held no operation element. Both are `soap-mismatch`.
                Ok(Err(SoapFault::Envelope(message))) => {
                    observed.outcome("soap-mismatch");
                    return errors.problem(
                        Status::BAD_REQUEST,
                        &format!("the SOAP envelope was rejected: {message}"),
                    );
                }
                Ok(Err(SoapFault::NoElement)) => {
                    observed.outcome("soap-mismatch");
                    return errors.problem(
                        Status::BAD_REQUEST,
                        &format!(
                            "no operation element was found in the first {max_prefix} bytes of the envelope"
                        ),
                    );
                }
                Err(_) => {
                    return errors
                        .problem(Status::REQUEST_TIMEOUT, "Request body deadline exceeded");
                }
            };
            let op = rules.soap_operation(&element);
            // The declaration is read with `headers.get`, which joins repeated values, and compared as
            // text (`actionAgrees`). A repeated header is therefore a disagreement, not a
            // separate refusal of its own.
            let declared = declared_soap_action(version, request.headers());
            // An element the contract does not declare is named as the operation refusal names it; an action
            // that disagrees with a declared element is the SOAP mismatch refusal.
            let Some(op) = op else {
                observed.outcome("soap-mismatch");
                return errors.problem(
                    Status::BAD_REQUEST,
                    &format!("the envelope body element {element} is not an operation of this API"),
                );
            };
            // Set before the refusal, so the line
            // names the operation whose declaration disagreed.
            observed.operation(&op.id);
            let bound = op.action.as_deref().unwrap_or_default();
            if declared != bound {
                observed.outcome("soap-mismatch");
                return errors.problem(
                    Status::BAD_REQUEST,
                    &format!(
                        "the declared action \"{declared}\" disagrees with the body, which is {} (action \"{bound}\")",
                        op.id
                    ),
                );
            }
            Some(op)
        } else {
            rules.operation(request.method(), suffix)
        };
        let Some(op) = op else {
            // REST (and a SOAP route's non-POST, above): the same sentence every protocol's undeclared
            // answer uses, with the method and path the caller sent.
            observed.outcome("no-operation");
            return errors.problem(
                Status::NOT_FOUND,
                &format!(
                    "\"{} {suffix}\" is not an operation this API declares",
                    request.method()
                ),
            );
        };
        observed.operation(&op.id);
        if !op.id.is_empty()
            && let (Some(jwt), Some(identity)) = (&admission.jwt, &jwt_identity)
            && let Err((status, detail)) =
                jwt.authorize_operation(&identity.scopes, &op.id, &op.method_template)
        {
            return errors.detail(status, &detail);
        }
        template_context.operation = (!op.id.is_empty()).then_some((op, suffix));
        let Ok(operation) = &op.rules else {
            return errors.problem(
                Status::SERVICE_UNAVAILABLE,
                "Operation requires a different gateway",
            );
        };
        if let Some(subscription) = subscription
            && let Err(refusal) = self.counters.check(
                &operation.subscriber_limits,
                subscription,
                &rules.resource_id,
                Some(&op.id),
                policy_headers,
            )
        {
            observed.outcome(if refusal.status == Status::FORBIDDEN {
                "quota-exceeded"
            } else {
                "rate-limited"
            });
            return errors.detail_with(refusal.status, &refusal.detail, refusal.extra);
        }
        if !operation
            .parameters
            .check(request.headers(), request.uri(), suffix, self.optimized)
        {
            if operation.warn_parameters {
                self.warning.observed.fetch_add(1, Relaxed);
            } else {
                let issues =
                    operation
                        .parameters
                        .request_issues(request.headers(), request.uri(), suffix);
                return errors.validation(Status::BAD_REQUEST, issues);
            }
        }
        let filtered_query;
        // The matched operation's own rewrite replaces the route's whole (api-policy-controls).
        let rewrite = op.rewrite.as_ref().unwrap_or(&rules.rewrite);
        let inbound_query = rewrite.copy_query.then(|| ingress_uri.query()).flatten();
        let query = if let Some(key) = &rules.subscription_key {
            filtered_query = key.upstream_query(inbound_query);
            filtered_query.as_deref()
        } else {
            inbound_query
        };
        let rewritten_query = rewrite.query.render(query, &template_context);
        let query = rewritten_query.as_deref();
        let kafka_path;
        let mut kafka_topic = None;
        let rewritten_path;
        let kafka = rules.kafka_cluster.as_deref();
        let upstream_path = if let Some(cluster) = kafka {
            let Some(topic) = op
                .topic_segment
                .and_then(|idx| parameters::segments(suffix).nth(idx))
                .filter(|topic| config::kafka_name(topic))
            else {
                return errors.problem(Status::BAD_REQUEST, "Invalid Kafka topic name");
            };
            if !matches_media(
                request.headers(),
                &["application/json", "application/*+json"],
            ) {
                // The sentence names the media type the caller sent.
                let media = request
                    .headers()
                    .get(header::CONTENT_TYPE)
                    .and_then(|value| value.to_str().ok())
                    .and_then(|value| value.split(';').next())
                    .map(|value| value.trim().to_ascii_lowercase())
                    .filter(|value| !value.is_empty())
                    .unwrap_or_else(|| "nothing".to_owned());
                return errors.problem(
                    Status::UNSUPPORTED_MEDIA_TYPE,
                    &format!(
                        "this route produces a JSON record, so it accepts application/json (got \"{media}\")"
                    ),
                );
            }
            kafka_topic = Some(topic);
            kafka_path = format!("/v3/clusters/{cluster}/topics/{topic}/records");
            &kafka_path
        } else if let Some(pattern) = rewrite.path.as_deref() {
            let rendered = template::render_path(pattern, suffix, op);
            rewritten_path = if rewrite.strip_base || route.base == "/" {
                rendered
            } else {
                format!("{}{}", route.base, rendered).into()
            };
            rewritten_path.as_ref()
        } else if rewrite.strip_base {
            suffix
        } else {
            path
        };
        let head = request.method() == hyper::Method::HEAD;
        let has_body = rpc_body.is_some() || !prefix.is_empty() || !original.is_end_stream();
        if kafka.is_some() && !has_body {
            // An empty body is what the JSON reader refuses first (readJsonBody).
            return errors.problem(
                Status::BAD_REQUEST,
                "the request body is not acceptable JSON: unexpected end of input",
            );
        }
        // Only a topic's writers produce to it (kafka-rest-proxy, "The shared proxy produces only for
        // a topic's writers"): before its body is read, as an authentication unit runs before validation.
        if let (Some(topic), Some(writers)) = (kafka_topic, &rules.kafka_writers)
            && let Err((status, detail)) = writers
                .authorize(
                    topic,
                    request.headers(),
                    &self.cert_headers,
                    certificate_trusted,
                    &self.identity,
                    &self.client,
                )
                .await
        {
            // Not a writer is the credential failing, as an `auth.mtls` or `auth.jwt` refusal is.
            observed.outcome("bad-credential");
            return errors.detail(status, &detail);
        }
        let cache = operation
            .cache
            .as_ref()
            .or(rules.cache.as_ref())
            .and_then(|rule| {
                // A caller's verified claims (a JWT or an introspected token) can reach the backend request
                // and the response through templates, and the key holds no identity but the subscription, so
                // such an exchange is never looked up or stored. The claims are not a key: keying on them
                // would keep one entry per token, and a token's claims change at each refresh (review
                // 2026-12-11 §G1; formal/Formal/RustCache.lean, `admittedKey`).
                if has_body
                    || operation.request_required
                    || !config.cache.enabled()
                    || admission.mtls.is_some()
                    || template_context.claims.is_some()
                    // A route whose templates read a caller's `${header.<name>}` answers each caller from
                    // those headers, and the key keys only the declared `vary` headers. Keying on the
                    // inbound values would need the referenced names kept on the route (config.rs), so such a
                    // route is not cached shared; `template_context.headers` is set exactly when it reads them
                    // (review 2026-12-11 follow-up, the G1 gap; formal/Formal/RustCache.lean, `admittedKey`).
                    || template_context.headers.is_some()
                    || template_context.certificate.is_some()
                    || rules
                        .subscription_key
                        .as_ref()
                        .is_some_and(|key| key.forwards_credentials())
                {
                    return None;
                }
                let query = request.uri().query();
                let query = rules.subscription_key.as_ref().map_or_else(
                    || query.map(std::borrow::Cow::Borrowed),
                    |key| key.upstream_query(query),
                );
                rule.key(
                    &rules.resource_id,
                    &request,
                    subscription.map(|entry| entry.id.as_str()),
                    query.as_deref(),
                )
                .map(|key| (rule, key))
            });
        let validator = operation
            .validate_request
            .as_ref()
            .filter(|_| operation.request_required || has_body)
            .map(|body| body.select(request.headers()).as_ref())
            .or_else(|| {
                if rules.rpc.is_none()
                    && has_body
                    && matches_media(
                        request.headers(),
                        &["application/json", "application/*+json"],
                    )
                {
                    rules.json_scan.as_ref()
                } else {
                    None
                }
            });
        let request_observation = |headers: &HeaderMap, bytes: usize| {
            let rule = operation.warn_request.as_ref()?.select(headers);
            let sample = config.sampler.select(
                operation.request_sampling.as_ref()?,
                &op.id,
                subscription.map(|subscription| subscription.id.as_str()),
                id.as_bytes(),
                bytes,
            )?;
            let mut observed = self.observation(rule, rules, &config.settings, headers)?;
            observed.escalation = sample.escalation;
            Some(observed)
        };
        let route_flight = if let Some(gate) = &admission.concurrency {
            let Some(charge) = Charge::new(&gate.counter, 1, gate.limit) else {
                observed.outcome("route-saturated");
                return shed_route(&errors, gate);
            };
            Some(charge)
        } else {
            None
        };
        let websocket = if wants_websocket {
            let rule = rules.streams.expect("WebSocket policy was checked");
            let slots = match rule.reserve(
                &self.streams,
                config.settings.max_concurrent_upgrades,
                &rules.stream_count,
            ) {
                Ok(slots) => slots,
                Err(ceiling) => {
                    observed.outcome(ceiling.outcome());
                    return ceiling.refusal(&errors);
                }
            };
            // A handshake the runtime refuses is answered only after the upgrade has admitted the stream
            // the 400 names the passthrough, and nothing was registered.
            let Some(upgrade) = streaming::Upgrade::request(&mut request) else {
                return errors.problem(
                    Status::BAD_REQUEST,
                    "this route is a WebSocket passthrough and the upgrade could not be completed",
                );
            };
            Some((upgrade, rule, slots))
        } else {
            None
        };
        if let Some((_, key)) = &cache
            && let Some(mut reply) = config.cache.get(key)
        {
            observed.outcome("cache-hit");
            with_policy_headers(reply.headers_mut(), policy_headers, |headers| {
                rules.response.apply(headers, &template_context);
            });
            return reply;
        }
        let mut exceeded = None;
        // A generated tool's REST request, once its arguments have passed the tool's schema (mcp-from-rest).
        let mut mapped: Option<mcp_rest::Mapped> = None;
        // The body as far as a retry can repeat it: `Some` when it is already in memory (or absent),
        // `None` when it streams upstream and the first attempt is its only send (`stream !== null`).
        let mut replay: Option<Bytes> = None;
        let checked = if let Some(body) = rpc_body {
            if let Some(validator) = validator
                && let Err(reason) = validator.check(&body, optimized)
            {
                return errors.validation(Status::BAD_REQUEST, validator.issues(&body, reason));
            }
            // A generated server answers its protocol methods itself, from the document. They never reach
            // a backend, so they have no request to map and no response to read.
            if let (Some(generated), None) = (rules.generated.as_ref(), op.rest.as_ref()) {
                let Some(reply) = generated.answer(&op.id, &errors.id, &body) else {
                    return errors.problem(Status::NOT_FOUND, "Operation not found");
                };
                let mut answer = match reply {
                    mcp_rest::Reply::Json(bytes) => response(
                        Status::OK,
                        "application/json; charset=utf-8",
                        Bytes::from(bytes),
                    ),
                    mcp_rest::Reply::Accepted => {
                        let mut empty = Response::new(full(Bytes::new()));
                        *empty.status_mut() = Status::ACCEPTED;
                        empty
                    }
                };
                with_policy_headers(answer.headers_mut(), policy_headers, |headers| {
                    rules.response.apply(headers, &template_context);
                });
                return answer;
            }
            // The tool's arguments become the request. An argument that cannot be sent faithfully is an
            // invalid-params error, and it is refused here, before the backend has been asked anything.
            if let Some(call) = op.rest.as_ref() {
                mapped = Some(match call.build(&body) {
                    Ok(built) => built,
                    Err(message) => return errors.rpc(Status::BAD_REQUEST, -32602, &message),
                });
            }
            if let Some(observation) = request_observation(request.headers(), body.len()) {
                observation.submit(body.clone());
            }
            let outbound = match mapped.as_ref() {
                Some(call) => {
                    *request.method_mut() = call.method.clone();
                    match call.body.clone() {
                        Some(json_body) => {
                            request.headers_mut().insert(
                                header::CONTENT_TYPE,
                                HeaderValue::from_static("application/json"),
                            );
                            request
                                .headers_mut()
                                .insert(header::CONTENT_LENGTH, HeaderValue::from(json_body.len()));
                            json_body
                        }
                        None => {
                            request.headers_mut().remove(header::CONTENT_TYPE);
                            request.headers_mut().remove(header::CONTENT_LENGTH);
                            Bytes::new()
                        }
                    }
                }
                None => body,
            };
            replay = Some(outbound.clone());
            request.map(|_| full(outbound))
        } else if let Some(validator) = validator {
            if !matches!(encoding(request.headers()), Some(ContentEncoding::Identity)) {
                return errors.problem(Status::BAD_REQUEST, "Unsupported request content encoding");
            }
            let length = input_length(original, prefix.len());
            let large_request = length.is_some_and(|size| size >= 8 * 1024 * 1024);
            if length.is_some_and(|n| n > rules.cap) {
                return errors.problem(
                    Status::PAYLOAD_TOO_LARGE,
                    &too_large_declared(rules.cap, rules.cap_owner),
                );
            }
            let body_deadline = Instant::now() + Duration::from_secs(240);
            let budget_refusal =
                |errors: &rpc::Errors, observed: &mut Exchange| body_budget_shed(errors, observed);
            let on_arrival = charged_on_arrival(length);
            // A large body claims its declared length from a bounded share before any bytes are
            // charged, so partially received bodies cannot fill the budget and wait on each other.
            let commitment = match length.filter(|_| on_arrival) {
                Some(declared) => {
                    let Some(claim) = self
                        .bytes
                        .commit_large(declared, budget, body_admission::Priority::Request)
                        .await
                    else {
                        self.bytes.reject(body_admission::Reservation::Request);
                        return budget_refusal(&errors, observed);
                    };
                    Some(claim)
                }
                None => None,
            };
            let initial = if on_arrival { Some(0) } else { length };
            let Some(mut charge) = self
                .bytes
                .admit(
                    initial.unwrap_or(rules.cap),
                    budget,
                    body_admission::Priority::Request,
                )
                .await
            else {
                self.bytes.reject(body_admission::Reservation::Request);
                return budget_refusal(&errors, observed);
            };
            self.bytes.track(
                &mut charge,
                if large_request {
                    body_admission::Phase::LargeRequestInspect
                } else {
                    body_admission::Phase::RequestInspect
                },
            );
            let collected = if on_arrival {
                tokio::time::timeout_at(
                    body_deadline,
                    collect_charged(
                        original,
                        rules.cap,
                        prefix,
                        &self.bytes,
                        &mut charge,
                        budget,
                        body_admission::Reservation::Request,
                    ),
                )
                .await
            } else {
                tokio::time::timeout_at(
                    body_deadline,
                    collect_prefixed(
                        original,
                        rules.cap,
                        optimized,
                        prefix,
                        self.body_buffers.as_ref(),
                    ),
                )
                .await
            };
            // The body is now resident and charged in full.
            drop(commitment);
            let body = match collected {
                Ok(Ok(bytes)) => bytes,
                Ok(Err(ReadError::Size)) => {
                    return errors.problem(
                        Status::PAYLOAD_TOO_LARGE,
                        &too_large_while_streaming(rules.cap, rules.cap_owner),
                    );
                }
                Ok(Err(ReadError::Peer)) => {
                    return errors.problem(Status::BAD_REQUEST, "Request body could not be read");
                }
                Ok(Err(ReadError::Budget)) => return budget_refusal(&errors, observed),
                Err(_) => {
                    return errors
                        .problem(Status::REQUEST_TIMEOUT, "Request body deadline exceeded");
                }
            };
            charge.enter(if large_request {
                body_admission::Phase::LargeRequestValidate
            } else {
                body_admission::Phase::RequestValidate
            });
            if (!body.is_empty() || operation.request_required)
                && let Err(reason) = check_body(validator, &body, optimized)
            {
                return errors.validation(Status::BAD_REQUEST, validator.issues(&body, reason));
            }
            charge.enter(body_admission::Phase::RequestForward);
            let mut body = Bytes::from_owner(ChargedBytes {
                bytes: body,
                _charge: charge,
            });
            if let Some(observation) = request_observation(request.headers(), body.len()) {
                observation.submit(body.clone());
            }
            if kafka.is_some() {
                // One record, or — on a batch operation — one per element of the array, in order, as
                // the REST Proxy's streamed produce takes them: records one after another in one body.
                let elements: Vec<&serde_json::value::RawValue> = if op.kafka_batch {
                    match serde_json::from_slice::<Vec<&serde_json::value::RawValue>>(&body) {
                        Ok(items) if (1..=KAFKA_BATCH_MAX).contains(&items.len()) => items,
                        _ => {
                            return errors.problem(
                                Status::BAD_REQUEST,
                                &format!(
                                    "a batch is a JSON array of 1 to {KAFKA_BATCH_MAX} records"
                                ),
                            );
                        }
                    }
                } else {
                    Vec::new()
                };
                let envelope = KAFKA_RECORD.len() + KAFKA_END.len() + 1;
                let Some(length) = (if op.kafka_batch {
                    elements.iter().try_fold(0usize, |sum, item| {
                        sum.checked_add(item.get().len())?.checked_add(envelope)
                    })
                } else {
                    body.len().checked_add(envelope - 1)
                }) else {
                    return errors.problem(Status::PAYLOAD_TOO_LARGE, "Kafka record is too large");
                };
                let Some(charge) = self.bytes.try_charge(length, budget) else {
                    self.bytes.reject(body_admission::Reservation::Request);
                    return body_budget_shed(&errors, observed);
                };
                let mut record = BytesMut::with_capacity(length);
                if op.kafka_batch {
                    for item in &elements {
                        record.extend_from_slice(KAFKA_RECORD);
                        record.extend_from_slice(item.get().as_bytes());
                        record.extend_from_slice(KAFKA_END);
                        record.extend_from_slice(b"\n");
                    }
                } else {
                    record.extend_from_slice(KAFKA_RECORD);
                    record.extend_from_slice(&body);
                    record.extend_from_slice(KAFKA_END);
                }
                drop(elements);
                body = Bytes::from_owner(ChargedBytes {
                    bytes: record.freeze(),
                    _charge: charge,
                });
                request.headers_mut().insert(
                    header::CONTENT_TYPE,
                    HeaderValue::from_static("application/json"),
                );
                request
                    .headers_mut()
                    .insert(header::CONTENT_LENGTH, HeaderValue::from(length));
            }
            replay = Some(body.clone());
            request.map(|_| full(body))
        } else if operation.stream_request && has_body {
            if input_length(original, prefix.len()).is_some_and(|n| n > rules.cap) {
                return errors.problem(
                    Status::PAYLOAD_TOO_LARGE,
                    &too_large_declared(rules.cap, rules.cap_owner),
                );
            }
            let over_limit = Arc::new(AtomicBool::new(false));
            exceeded = Some(over_limit.clone());
            let observation = request_observation(
                request.headers(),
                input_length(original, prefix.len()).unwrap_or_default(),
            );
            request.map(|_| {
                let body = StreamUpload {
                    incoming: input.take().expect("stream owns the request body"),
                    prefix,
                    remaining: rules.cap,
                    exceeded: over_limit,
                }
                .boxed_unsync();
                match observation {
                    Some(observation) => observation.stream(body),
                    None => body,
                }
            })
        } else {
            if has_body {
                return errors.problem(Status::BAD_REQUEST, "Unexpected request body");
            }
            if operation.request_required && request_observation(request.headers(), 0).is_some() {
                self.warning.observed.fetch_add(1, Relaxed);
            }
            request.headers_mut().remove(header::CONTENT_LENGTH);
            replay = Some(Bytes::new());
            request.map(|_| full(Bytes::new()))
        };
        // A generated tool's path and query are what its arguments name, not what the client sent to the endpoint.
        let (upstream_path, query) = match mapped.as_ref() {
            Some(call) => (call.path.as_str(), call.query.as_deref()),
            None => (upstream_path, query),
        };
        let (mut parts, body) = checked.into_parts();
        strip_hops(&mut parts.headers);
        self.cert_headers.strip(&mut parts.headers);
        // Read before the forwarding headers are cleared below: behind a trusted proxy the chain the proxy was
        // given is kept, as the outbound step keeps it (`x-forwarded-for`).
        let inbound_chain = parts
            .headers
            .get("x-forwarded-for")
            .and_then(|value| value.to_str().ok())
            .filter(|value| !value.is_empty())
            .map(str::to_owned);
        for key in [
            "forwarded",
            "x-forwarded-for",
            "x-forwarded-host",
            "x-forwarded-proto",
        ] {
            parts.headers.remove(key);
        }
        // X-Forwarded-Host is always written, empty when the caller sent no Host.
        let host = parts
            .headers
            .remove(header::HOST)
            .unwrap_or_else(|| HeaderValue::from_static(""));
        parts.headers.insert("x-forwarded-host", host);
        // A trusted peer's chain gets the socket peer appended, so the backend reads
        // `client, …, proxy`; otherwise the header is the socket address alone. A Unix-socket ingress has
        // no peer address, so the loopback fallback `IngressPeer::client_ip` uses stands in for it.
        let chain = if trusted_peer {
            let hop = match peer {
                IngressPeer::Tcp(ip) => ip.to_canonical(),
                IngressPeer::Unix => IpAddr::V4(Ipv4Addr::LOCALHOST),
            };
            match inbound_chain {
                Some(inbound) => format!("{inbound}, {hop}"),
                None => hop.to_string(),
            }
        } else {
            client_ip.to_string()
        };
        parts.headers.insert(
            "x-forwarded-for",
            HeaderValue::from_str(&chain).expect("forwarded chain is a header value"),
        );
        parts
            .headers
            .insert("x-forwarded-proto", HeaderValue::from_static(public_scheme));
        if let Some(key) = &rules.subscription_key {
            key.scrub_headers(&mut parts.headers);
        }
        // The inbound Authorization is removed when a
        // credential unit owns it and no owning unit forwards it. One forwarding unit keeps it for the backend.
        let owns_authorization = rules.subscription_key.is_some()
            || admission.basic.is_some()
            || admission.jwt.is_some()
            || admission.introspection.is_some();
        let forwards_authorization = rules
            .subscription_key
            .as_ref()
            .is_some_and(|key| key.forward)
            || admission.basic.as_ref().is_some_and(|auth| auth.forward)
            || admission.jwt.as_ref().is_some_and(|jwt| jwt.forward)
            || admission
                .introspection
                .as_ref()
                .is_some_and(|policy| policy.forward);
        if owns_authorization && !forwards_authorization {
            parts.headers.remove(header::AUTHORIZATION);
        }
        // Hardening (qualification spec, "Strip the route's own credential"): a JWT read from a custom header
        // is the route's credential too, so it is stripped when the unit does not forward it. Other runtimes leave a custom
        // header in place; the Authorization case is the rule above.
        if let Some(jwt) = &admission.jwt
            && !jwt.forward
            && jwt.header != header::AUTHORIZATION
        {
            parts.headers.remove(&jwt.header);
        }
        // The caller's own Accept-Encoding goes on unchanged
        // only when the caller negotiated one and nothing here has to read the body; otherwise the
        // backend is asked for identity, which is how a proxy that must read the body asks for one it
        // can read (`outboundRequest`). A body the backend compresses anyway is decoded.
        // The cache gate tests the cache unit and the method (`!(cacheUnit && isCacheable(req.method))`), not on whether
        // this exchange can use the cache: a POST on a cached route is still read, so it is asked for identity.
        let cacheable_here = (operation.cache.is_some() || rules.cache.is_some())
            && matches!(parts.method, hyper::Method::GET | hyper::Method::HEAD);
        let carry = negotiated_encoding(&parts.headers)
            && !(cacheable_here
                || operation.response.is_some()
                || rules.transform.is_some()
                || rules.reshape.is_some()
                || rules.rpc.is_some()
                || rules.streams.is_some_and(|streams| streams.sse)
                || observed.capturing());
        if !carry {
            parts.headers.insert(
                header::ACCEPT_ENCODING,
                HeaderValue::from_static("identity"),
            );
        }
        // A generated tool's headers come after the scrubbing above, which is why the control plane refuses
        // every header that would be a credential or a hop's framing: nothing here can undo that.
        if let Some(call) = mapped.as_ref() {
            for (name, value) in &call.headers {
                parts.headers.insert(name.clone(), value.clone());
            }
        }
        rules.request.apply(&mut parts.headers, &template_context);
        // After the request rules, as the outbound step writes it: a rule on x-request-id cannot change
        // the id the backend reads, and the caller's id is still the one the gateway keeps.
        parts.headers.insert(&REQUEST_ID, id.clone());
        let credential_query;
        let query = if let Some(auth) = &admission.backend_auth {
            // The open operation of a route that declares no operations has no template; the signature covers the
            // request's own relative path there (`operationTemplate`), so that is what it gets.
            let template = op
                .method_template
                .split_once(' ')
                .map_or(suffix, |(_, template)| template);
            let authenticated = auth
                .apply(&mut parts.headers, &parts.method, template)
                .and_then(|()| auth.query(query));
            match authenticated {
                Ok(updated) => {
                    credential_query = updated;
                    credential_query.as_deref()
                }
                // A refused credential is `backend-unreachable`, not the default for a 503.
                Err(reason) => {
                    observed.outcome("backend-unreachable");
                    return errors.detail(Status::SERVICE_UNAVAILABLE, &reason);
                }
            }
        } else {
            query
        };
        let Ok(target) = upstream(&rules.origins[0].uri, upstream_path, query) else {
            return errors.problem(Status::BAD_REQUEST, "Invalid upstream path");
        };
        if let Some((upgrade, _, _)) = &websocket {
            // The upstream connector performs its ordinary HTTP/1.1 handshake, including TLS.
            upgrade.headers(&mut parts.headers);
        }
        parts.uri = target;
        let paced = parts.version == hyper::Version::HTTP_2;
        parts.version = hyper::Version::HTTP_11;
        let deadline = Instant::now() + op.timeout;
        // The JSON-RPC id the tool's result answers, when the call was a generated tool's.
        let mcp_id = mapped.is_some().then(|| errors.id.clone());
        let mut response_issues = Issues::default();
        let exchange = async {
            let oauth = admission
                .backend_auth
                .as_ref()
                .and_then(backend_auth::BackendAuth::oauth);
            let grant = if let Some(oauth) = oauth {
                match oauth.token(&self.identity, &self.client).await {
                    Ok(grant) => {
                        parts
                            .headers
                            .insert(header::AUTHORIZATION, grant.header.clone());
                        Some(grant)
                    }
                    Err(reason) => {
                        observed.outcome("backend-unreachable");
                        return Ok((
                            errors.detail(Status::SERVICE_UNAVAILABLE, &reason),
                            Delivery::Http,
                        ));
                    }
                }
            } else {
                None
            };
            observed.forwarded_headers(&mut parts.headers);
            if let Some((upgrade, rule, slots)) = websocket {
                // Order: the whole request side has run, the 101 is written,
                // and only then is the backend opened. A backend that stalls or refuses is therefore the
                // client's close (1011 `backend-timeout`, or 1000 `backend`), not a 504 or a 502. The
                // backend is the first origin whose breaker is not refusing (`firstBackend`), and no probe
                // is taken or settled: a WebSocket reports nothing to the breaker.
                let Some(index) = rules.origins.iter().position(|origin| {
                    origin
                        .breaker
                        .as_ref()
                        .is_none_or(|breaker| !breaker.refuses())
                }) else {
                    observed.outcome("pool-open");
                    return Ok((
                        errors.detail(
                            Status::SERVICE_UNAVAILABLE,
                            "every backend for this route is unavailable",
                        ),
                        Delivery::Http,
                    ));
                };
                if index != 0 {
                    parts.uri = upstream(&rules.origins[index].uri, upstream_path, query)
                        .map_err(|_| Failure::Transport)?;
                }
                observed.upstream_attempt(&parts.uri);
                let (switching, client_connection, expectation) = upgrade.switch();
                let request = Request::from_parts(parts, full(Bytes::new()));
                let connection = self.client.clone();
                let secure = rules.secure.clone();
                let backend: streaming::BackendUpgrade = Box::pin(async move {
                    let response = open_upstream(&connection, secure.as_deref(), request)
                        .await
                        .ok();
                    streaming::upgraded_backend(response, &expectation).await
                });
                let tunnel = streaming::Tunnel::new(client_connection, backend, op.timeout);
                return Ok((
                    switching,
                    Delivery::WebSocket(Box::new(tunnel), rule, slots),
                ));
            }
            let request = Request::from_parts(parts, body);
            observed.upstream_attempt(request.uri());
            let result = self
                .proxy_origins(
                    rules,
                    request,
                    (upstream_path, query),
                    replay,
                    deadline,
                    observed,
                )
                .await?;
            observed.upstream_status(result.status());
            if let (Some(oauth), Some(grant)) = (oauth, grant) {
                oauth.reject(result.status(), &grant);
            }
            if result.status() == Status::SWITCHING_PROTOCOLS {
                return Err(Failure::Transport);
            }
            let event_rule = rules.streams.filter(|rule| {
                rule.sse && !head && matches_media(result.headers(), &["text/event-stream"])
            });
            if let Some(rule) = event_rule {
                let slots = match rule.reserve(
                    &self.streams,
                    config.settings.max_concurrent_upgrades,
                    &rules.stream_count,
                ) {
                    Ok(slots) => slots,
                    Err(ceiling) => {
                        observed.outcome(ceiling.outcome());
                        return Ok((ceiling.refusal(&errors), Delivery::Http));
                    }
                };
                let mut response = self
                    .finish(
                        result,
                        rules,
                        None,
                        &config.settings,
                        Reply {
                            head,
                            paced: false,
                            carry,
                        },
                        &mut response_issues,
                    )
                    .await?;
                with_policy_headers(response.headers_mut(), policy_headers, |headers| {
                    rules.response.apply(headers, &template_context);
                });
                response.headers_mut().remove(header::CONTENT_LENGTH);
                response
                    .headers_mut()
                    .insert("x-accel-buffering", HeaderValue::from_static("no"));
                return Ok((response, Delivery::Sse(rule, slots)));
            }
            let mut response = self
                .finish(
                    result,
                    rules,
                    Some(operation),
                    &config.settings,
                    Reply { head, paced, carry },
                    &mut response_issues,
                )
                .await?;
            if let Some(id) = &mcp_id {
                response = self.mcp_result(response, id, rules.cap, budget).await?;
            }
            if kafka.is_some() && op.kafka_batch {
                response = self
                    .kafka_batch_response(response, rules.cap, budget)
                    .await?;
            }
            if let Some(transform) = rules.transform {
                response = self
                    .transform_response(response, transform, rules.cap, budget)
                    .await?;
            }
            // After soap-to-json, so a SOAP answer is reshaped as the JSON its caller receives.
            if let Some(reshape) = &rules.reshape {
                response = self
                    .reshape_response(response, reshape.clone(), rules.cap, budget)
                    .await?;
            }
            if let Some((rule, key)) = cache {
                response = self
                    .cache_response(response, &config.cache, rule, key, rules.cap, budget)
                    .await?;
            }
            with_policy_headers(response.headers_mut(), policy_headers, |headers| {
                rules.response.apply(headers, &template_context);
            });
            Ok::<_, Failure>((response, Delivery::Http))
        };
        match tokio::time::timeout_at(deadline, exchange).await {
            Ok(Ok((result, Delivery::Http))) => {
                let (parts, body) = result.into_parts();
                let now = Instant::now();
                let body = TimedBody {
                    body,
                    timer: Box::pin(tokio::time::sleep_until(now + op.timeout)),
                    idle: op.timeout,
                    until: now + RELAYED_BODY_LIFETIME,
                    _flight: flight,
                    _route_flight: route_flight,
                    expired: false,
                };
                Response::from_parts(parts, body.boxed_unsync())
            }
            Ok(Ok((result, Delivery::Sse(rule, slots)))) => {
                let (parts, body) = result.into_parts();
                let body = streaming::EventBody::new(
                    body,
                    rule,
                    self.stream_access.subscribe(),
                    subscription.map(|subscription| subscription.id.clone()),
                    slots,
                    flight,
                    route_flight,
                )
                .with_observer(observed.event_stream());
                Response::from_parts(parts, body.boxed_unsync())
            }
            Ok(Ok((mut result, Delivery::WebSocket(tunnel, rule, slots)))) => {
                let completion = observed.take_websocket(&mut result);
                let access = self.stream_access.subscribe();
                let subscriber = subscription.map(|subscription| subscription.id.clone());
                tokio::spawn(async move {
                    let _charges = (slots, flight, route_flight);
                    let summary = tunnel.run(rule, access, subscriber).await;
                    if let Some(completion) = completion {
                        completion.finish_websocket(summary);
                    }
                });
                result
            }
            Ok(Err(cause)) => {
                observed.failure(cause.label());
                self.failures[cause as usize].fetch_add(1, Relaxed);
                if matches!(cause, Failure::Timeout) {
                    return timed_out_or_body(&errors, observed, op.timeout);
                }
                if matches!(cause, Failure::Pool) {
                    observed.outcome("pool-open");
                    // The last refusing breaker's sentence, and a Retry-After from the soonest
                    // any refusing breaker admits a probe again, never less than a second.
                    let soonest = rules
                        .origins
                        .iter()
                        .filter_map(|origin| origin.breaker.as_ref()?.reopens_in())
                        .min()
                        .unwrap_or_default();
                    let retry_after = soonest.as_millis().div_ceil(1000).max(1);
                    let detail = observed
                        .transport_text()
                        .unwrap_or("no backend accepted the request")
                        .to_owned();
                    let mut reply = errors.detail_with(
                        Status::SERVICE_UNAVAILABLE,
                        &detail,
                        observed.backend_extra(),
                    );
                    reply.headers_mut().insert(
                        header::RETRY_AFTER,
                        HeaderValue::from(u64::try_from(retry_after).unwrap_or(u64::MAX)),
                    );
                    return reply;
                }
                if exceeded.is_some_and(|limit| limit.load(Relaxed)) {
                    return errors.problem(
                        Status::PAYLOAD_TOO_LARGE,
                        &too_large_while_streaming(rules.cap, rules.cap_owner),
                    );
                }
                // A blocking response the instance cannot reserve room for. The 503 is the Rust gateway's, recorded in
                // rust-gateway-qualification ("Blocking validation runs out of its shared buffering budget"), where the status differs:
                // the other runtime answers 502. The sentence is the same: only the status is the recorded difference.
                if matches!(cause, Failure::Budget) {
                    observed.outcome("validate-budget");
                    return errors.problem(
                        Status::SERVICE_UNAVAILABLE,
                        "this gateway is at its blocking-validation buffer ceiling, so the response could not be \
                         validated and is refused rather than passed through unchecked",
                    );
                }
                if matches!(cause, Failure::Buffer) {
                    observed.outcome("validate-budget");
                    return errors.problem(
                        Status::BAD_GATEWAY,
                        &format!(
                            "the backend's response is larger than {} bytes, so it could not be validated",
                            rules.cap
                        ),
                    );
                }
                if matches!(cause, Failure::Validation) {
                    observed.outcome("validation-rejected");
                    return errors.validation(Status::BAD_GATEWAY, response_issues);
                }
                // A body that failed after the backend answered is the response's failure, which is worded
                // as `failedBody` does: the body ended before it was complete.
                if observed.backend_answered() && matches!(cause, Failure::Body | Failure::Encoding)
                {
                    observed.outcome("upstream-error");
                    return errors.problem(
                        Status::BAD_GATEWAY,
                        "the backend's response body ended before it was complete",
                    );
                }
                // The words for a transport failure: the sentence the exchange holds, which names the
                // transport's own message and nothing beneath it.
                let detail = observed
                    .transport_text()
                    .unwrap_or("could not reach the backend")
                    .to_owned();
                errors.detail_with(Status::BAD_GATEWAY, &detail, observed.backend_extra())
            }
            Err(_) => {
                observed.failure(Failure::Timeout.label());
                self.failures[Failure::Timeout as usize].fetch_add(1, Relaxed);
                timed_out_or_body(&errors, observed, op.timeout)
            }
        }
    }

    async fn proxy_origins(
        &self,
        rules: &RouteRules,
        request: Request<Body>,
        // The path and query the backend URI is formed from (`upstream`).
        (path, query): (&str, Option<&str>),
        replay: Option<Bytes>,
        deadline: Instant,
        observed: &mut Exchange,
    ) -> Result<Response<Incoming>, Failure> {
        // `maxAttempts`: a retry needs an idempotent method and a body the gateway holds
        // in memory. A streamed body has gone upstream by the first attempt, so it is never repeated.
        let can_retry = rules
            .retries
            .as_ref()
            .filter(|retry| replay.is_some() && retry.allows(request.method()));
        // The fast path is for a route with nothing to decide. It used to skip the loop whenever
        // there was one origin and no breaker, retries or not, so `retries` on a single-backend
        // route was silently inert here while the reference gateway retried it (real-world run,
        // 2026-12-08: every transient 503 reached the caller).
        if rules.origins.len() == 1 && rules.origins[0].breaker.is_none() && can_retry.is_none() {
            return self.send_upstream(rules, request, observed).await;
        }
        let mut remaining = can_retry.map_or(1, |retry| retry.attempts + 1);
        let (parts, body) = request.into_parts();
        let mut first_body = Some(body);
        let mut last = Err(Failure::Pool);
        const FAILOVER: [usize; 8] = [0, 1, 2, 3, 4, 5, 6, 7];
        let order = rules.rotation.as_ref().map_or_else(
            || &FAILOVER[..rules.origins.len()],
            |rotation| rotation.next_order(),
        );
        // Each origin once in selection order, then the last one once more: a pool shorter than
        // the attempt count still gets its retry, as the reference gateway gives it
        // (one attempt per origin in the pool, plus one). `remaining` bounds the total.
        for index in order.iter().copied().chain(order.last().copied()) {
            let origin = &rules.origins[index];
            let probe = if let Some(breaker) = &origin.breaker {
                let Some(attempt) = breaker.admit() else {
                    // A refused admission is an attempt spent, as the proxy counts it, and its
                    // last-error is the pool's answer if nothing else follows. The next origin
                    // is still tried, which is the pool failover this route has always had.
                    remaining = remaining.saturating_sub(1);
                    observed.breaker_refused(&origin.uri);
                    last = Err(Failure::Pool);
                    continue;
                };
                Some(attempt)
            } else {
                None
            };
            // The remaining budget is checked after admission and before the backend is
            // called. A slot taken with no time left is released, not settled: nothing was asked.
            if Instant::now() >= deadline {
                return Err(Failure::Timeout);
            }
            let mut outbound = parts.clone();
            if index != 0 {
                outbound.uri = upstream(&origin.uri, path, query).map_err(|_| {
                    observed.transport_reason("the backend URI could not be formed".into());
                    Failure::Transport
                })?;
            }
            // A replayable body is sent again in full on every attempt, byte for byte.
            let body = match &replay {
                Some(bytes) => full(bytes.clone()),
                None => first_body.take().unwrap_or_else(|| full(Bytes::new())),
            };
            let request = Request::from_parts(outbound, body);
            // Bound each attempt by the exchange deadline here, so a backend that accepts the
            // connection and never answers still counts as a breaker failure instead of being
            // dropped unsettled by the outer timeout.
            let attempt_started = Instant::now();
            let attempted =
                tokio::time::timeout_at(deadline, self.send_upstream(rules, request, observed))
                    .await;
            let result = match attempted {
                Ok(result) => result,
                Err(_) => {
                    observed.backend_timeout(attempt_started.elapsed());
                    Err(Failure::Timeout)
                }
            };
            let failed = match &result {
                Ok(response) => rules
                    .retries
                    .as_ref()
                    .is_some_and(|retry| retry.on_status(response.status())),
                Err(_) => true,
            };
            if let Some(attempt) = probe {
                attempt.settle(!failed);
            }
            remaining = remaining.saturating_sub(1);
            // A timed-out attempt is repeated only under `timeout`, and only if the deadline still
            // has room: the check at the top of the loop answers 504 when it does not.
            let retry = remaining != 0
                && can_retry.is_some_and(|retry| match &result {
                    Ok(response) => retry.on_status(response.status()),
                    Err(Failure::Timeout) => retry.timeout,
                    Err(_) => retry.connect,
                });
            if !retry {
                return result;
            }
            last = result;
        }
        last
    }

    /// One attempt at one origin. The transport error goes to the exchange in the exchange's two words, so the 502
    /// says it could not reach the backend and the access line can say why (`exchange::Transport`).
    async fn send_upstream(
        &self,
        rules: &RouteRules,
        request: Request<Body>,
        observed: &mut Exchange,
    ) -> Result<Response<Incoming>, Failure> {
        let uri = request.uri().clone();
        if request.uri().scheme_str() == Some("https") {
            let mut detail = None;
            let result = rules
                .secure
                .as_ref()
                .ok_or(Failure::Transport)?
                .request(request, &mut detail)
                .await;
            if let Some(transport) = detail {
                observed.transport_failed(transport, &uri);
            }
            return result;
        }
        self.client.request(request).await.map_err(|error| {
            observed.transport_failed(exchange::Transport::of(&error), &uri);
            Failure::Transport
        })
    }

    async fn finish(
        &self,
        input: Response<Incoming>,
        rules: &RouteRules,
        operation: Option<&OperationRules>,
        settings: &Settings,
        Reply { head, paced, carry }: Reply,
        issues: &mut Issues,
    ) -> Result<Response<Body>, Failure> {
        let (mut parts, mut original) = input.into_parts();
        strip_hops(&mut parts.headers);
        let response = operation.and_then(|op| op.response.as_ref());
        let contract = response.and_then(|rules| {
            rules
                .contract(parts.status)
                .map(|contract| (rules.warning, contract))
        });
        let bodyless = head
            || matches!(
                parts.status,
                Status::NO_CONTENT | Status::RESET_CONTENT | Status::NOT_MODIFIED
            );
        if let Some((warning, contract)) = contract
            && !contract
                .headers
                .check_response(&parts.headers, self.optimized)
        {
            if !warning {
                *issues = contract.headers.response_issues(&parts.headers);
            } else {
                self.warning.observed.fetch_add(1, Relaxed);
            }
        }
        if bodyless {
            if !issues.items.is_empty() {
                return Err(Failure::Validation);
            }
            // The headers stay as the backend wrote them, and nothing is added to them: only the body is
            // dropped. A 205 with no declared length is not given a `Content-Length: 0` of the gateway's own.
            return Ok(Response::from_parts(parts, full(Bytes::new())));
        }
        let budget = settings.blocking_buffer_budget_bytes;
        let validator = contract.and_then(|(warning, rules)| {
            rules
                .body
                .as_ref()
                .map(|body| (warning, body.select(&parts.headers)))
        });
        let body = if let Some((false, validator)) = validator {
            let coding = encoding(&parts.headers).ok_or(Failure::Encoding)?;
            let length = original
                .size_hint()
                .exact()
                .and_then(|n| usize::try_from(n).ok());
            if length.is_some_and(|n| n > rules.cap) {
                return Err(Failure::Buffer);
            }
            let (bytes, mut charge) = if coding == ContentEncoding::Gzip {
                compressed_body::gzip(
                    &mut original,
                    rules.cap,
                    &self.bytes,
                    budget,
                    self.gzip_direct_output,
                )
                .await?
            } else {
                let on_arrival = charged_on_arrival(length);
                let commitment = match length.filter(|_| on_arrival) {
                    Some(declared) => Some(
                        self.bytes
                            .commit_large(declared, budget, body_admission::Priority::Response)
                            .await
                            .ok_or_else(|| {
                                self.bytes.reject(body_admission::Reservation::ResponseWire)
                            })?,
                    ),
                    None => None,
                };
                let initial = if on_arrival {
                    0
                } else {
                    length.unwrap_or(rules.cap)
                };
                let mut wire = self
                    .bytes
                    .admit(initial, budget, body_admission::Priority::Response)
                    .await
                    .ok_or_else(|| self.bytes.reject(body_admission::Reservation::ResponseWire))?;
                self.bytes
                    .track(&mut wire, body_admission::Phase::ResponseInspect);
                let collected = if on_arrival {
                    collect_charged(
                        &mut original,
                        rules.cap,
                        Bytes::new(),
                        &self.bytes,
                        &mut wire,
                        budget,
                        body_admission::Reservation::ResponseWire,
                    )
                    .await
                } else {
                    collect_prefixed(
                        &mut original,
                        rules.cap,
                        self.optimized,
                        Bytes::new(),
                        self.body_buffers
                            .as_ref()
                            .filter(|_| coding == ContentEncoding::Identity),
                    )
                    .await
                };
                drop(commitment);
                let bytes = collected.map_err(|err| match err {
                    ReadError::Size => Failure::Buffer,
                    ReadError::Peer => Failure::Body,
                    ReadError::Budget => Failure::Budget,
                })?;
                match coding {
                    ContentEncoding::Identity => (bytes, wire),
                    // Decoded output is charged as it grows, waiting like the wire bytes, where
                    // it used to reserve the whole route cap at once or refuse with a 503.
                    coding => {
                        let decoded =
                            compressed_body::decode(coding, bytes, rules.cap, &self.bytes, budget)
                                .await;
                        drop(wire);
                        decoded?
                    }
                }
            };
            if let Err(reason) = check_body(validator, &bytes, self.optimized) {
                issues.append(validator.issues(&bytes, reason));
            }
            if !issues.items.is_empty() {
                return Err(Failure::Validation);
            }
            charge.enter(body_admission::Phase::ResponseForward);
            parts.headers.remove(header::CONTENT_ENCODING);
            parts
                .headers
                .insert(header::CONTENT_LENGTH, HeaderValue::from(bytes.len()));
            let bytes = Bytes::from_owner(ChargedBytes {
                bytes,
                _charge: charge,
            });
            if paced {
                paced_body::Paced::new(bytes, self.write_stall).boxed_unsync()
            } else {
                full(bytes)
            }
        } else {
            if !issues.items.is_empty() {
                return Err(Failure::Validation);
            }
            // Expose upstream data frames as they arrive, without admitting undeclared trailers.
            // A buffering proxy in front must relay this one as it arrives too; it may buffer
            // the complete, validated responses, which frees their budget bytes sooner.
            parts
                .headers
                .insert("x-accel-buffering", HeaderValue::from_static("no"));
            // A compressed answer the caller did not ask for is decoded as it streams, as the runtime
            // decodes it (`mayCarryEncoding` is false). One the caller did ask for is carried through
            // still encoded, with framing that describes it and `Vary` naming the request header it was
            // chosen by (spec data-plane-gateway, "Carry a compressed response through untouched").
            let body = match encoding(&parts.headers) {
                Some(coding) if coding != ContentEncoding::Identity && !carry => {
                    let body = compressed_body::DecodedDownload::new(original, coding, rules.cap)?;
                    parts.headers.remove(header::CONTENT_ENCODING);
                    parts.headers.remove(header::CONTENT_LENGTH);
                    body.boxed_unsync()
                }
                _ => {
                    if carry && parts.headers.contains_key(header::CONTENT_ENCODING) {
                        vary_accept_encoding(&mut parts.headers);
                    }
                    StreamDownload(original).boxed_unsync()
                }
            };
            match validator {
                Some((true, rule)) if !matches_media(&parts.headers, &["text/event-stream"]) => {
                    match self.observation(rule, rules, settings, &parts.headers) {
                        Some(observation) => observation.stream(body),
                        None => body,
                    }
                }
                _ => body,
            }
        };
        Ok(Response::from_parts(parts, body))
    }

    async fn cache_response(
        &self,
        response: Response<Body>,
        cache: &Cache,
        rule: &CacheRule,
        key: CacheKey,
        cap: usize,
        budget: usize,
    ) -> Result<Response<Body>, Failure> {
        if !rule.accepts(response.status(), response.headers()) {
            return Ok(response);
        }
        match self
            .inspect_response(response, cap.min(rule.body_cap), budget)
            .await?
        {
            Inspection::Complete(mut parts, bytes) => {
                cache.put(key, rule, parts.status, &mut parts.headers, &bytes);
                Ok(Response::from_parts(parts, full(bytes)))
            }
            // Too large, or no budget to read it: the answer is streamed whole and not stored, and the
            // sample that would have been read is dropped and counted (the non-blocking
            // `readResumable` limit, `sampleDropped`).
            Inspection::Passthrough(response) => {
                self.warning.dropped.fetch_add(1, Relaxed);
                Ok(response)
            }
        }
    }

    async fn inspect_response(
        &self,
        response: Response<Body>,
        cap: usize,
        budget: usize,
    ) -> Result<Inspection, Failure> {
        let length = response
            .body()
            .size_hint()
            .exact()
            .and_then(|n| usize::try_from(n).ok());
        if length.is_some_and(|length| length > cap) {
            return Ok(Inspection::Passthrough(response));
        }
        let Some(charge) = self.bytes.try_charge(length.unwrap_or(cap), budget) else {
            return Ok(Inspection::Passthrough(response));
        };
        let (parts, mut body) = response.into_parts();
        let storage = if length.is_some() {
            body.collect().await.map_err(|_| Failure::Body)?.to_bytes()
        } else {
            let mut prefix = Vec::new();
            while let Some(frame) = body.frame().await {
                let frame = frame.map_err(|_| Failure::Body)?;
                let Ok(bytes) = frame.into_data() else {
                    continue;
                };
                if bytes.len() > cap - prefix.len() {
                    use futures_util::{StreamExt, stream};
                    let prefix = Bytes::from_owner(ChargedBytes {
                        bytes: prefix.into(),
                        _charge: charge,
                    });
                    let replay = stream::iter(
                        [prefix, bytes]
                            .into_iter()
                            .filter(|bytes| !bytes.is_empty())
                            .map(|bytes| Ok(Frame::data(bytes))),
                    );
                    let tail = stream::unfold(body, |mut body| async move {
                        body.frame().await.map(|frame| (frame, body))
                    });
                    return Ok(Inspection::Passthrough(Response::from_parts(
                        parts,
                        http_body_util::StreamBody::new(replay.chain(tail)).boxed_unsync(),
                    )));
                }
                let needed = prefix.len() + bytes.len();
                if needed > prefix.capacity() {
                    let capacity = prefix.capacity().saturating_mul(2).max(needed).min(cap);
                    prefix.reserve_exact(capacity - prefix.len());
                }
                prefix.extend_from_slice(&bytes);
            }
            prefix.into()
        };
        Ok(Inspection::Complete(
            parts,
            Bytes::from_owner(ChargedBytes {
                bytes: storage,
                _charge: charge,
            }),
        ))
    }

    async fn transform_response(
        &self,
        response: Response<Body>,
        transform: SoapTransform,
        cap: usize,
        budget: usize,
    ) -> Result<Response<Body>, Failure> {
        let Some(coding) = encoding(response.headers()) else {
            return Ok(response);
        };
        if response.body().is_end_stream() {
            return Ok(response);
        }
        let (mut parts, original) = match self.inspect_response(response, cap, budget).await? {
            Inspection::Complete(parts, bytes) => (parts, bytes),
            Inspection::Passthrough(response) => {
                self.warning.dropped.fetch_add(1, Relaxed);
                return Ok(response);
            }
        };
        let pool = self.bytes.clone();
        let coded = coding != ContentEncoding::Identity;
        // (bytes, transformed, decoded). A body that cannot be converted is sent as it was read
        // (rust-gateway-qualification, "A body the transform cannot read"): decoded when it was coded, so its Content-Encoding is dropped with the decoding
        // the raw bytes as they arrived when the decoding itself failed.
        let (bytes, transformed, decoded_body) = tokio::task::spawn_blocking(move || {
            let decoded = if coding == ContentEncoding::Identity {
                original.clone()
            } else {
                let Some(charge) = pool.try_charge(cap, budget) else {
                    return (original, false, false);
                };
                let Some(_scratch) = pool.try_charge(coding.scratch(), budget) else {
                    return (original, false, false);
                };
                let Ok(bytes) = coding.decompress(&original, cap) else {
                    return (original, false, false);
                };
                Bytes::from_owner(ChargedBytes {
                    bytes,
                    _charge: charge,
                })
            };
            let length = decoded.len();
            let reserve = length
                .saturating_mul(8)
                .saturating_add(transform.elements.min(length / 4).saturating_mul(512));
            let Some(charge) = pool.try_charge(reserve, budget) else {
                return (decoded, false, coded);
            };
            let Some(converted) = transform
                .convert(&decoded)
                .and_then(|value| serde_json::to_vec(&value).ok())
                .filter(|bytes| bytes.len() <= cap)
            else {
                return (decoded, false, coded);
            };
            (
                Bytes::from_owner(ChargedBytes {
                    bytes: converted.into(),
                    _charge: charge,
                }),
                true,
                coded,
            )
        })
        .await
        .map_err(|_| Failure::Body)?;
        if transformed {
            parts.headers.insert(
                header::CONTENT_TYPE,
                HeaderValue::from_static("application/json; charset=utf-8"),
            );
            parts
                .headers
                .insert(header::CONTENT_LENGTH, HeaderValue::from(bytes.len()));
            parts.headers.remove(header::CONTENT_ENCODING);
            for name in ["etag", "content-md5", "content-digest"] {
                parts.headers.remove(name);
            }
        } else if decoded_body {
            parts
                .headers
                .insert(header::CONTENT_LENGTH, HeaderValue::from(bytes.len()));
            parts.headers.remove(header::CONTENT_ENCODING);
        }
        Ok(Response::from_parts(parts, full(bytes)))
    }

    /// `transform.reshape` (json_reshape.rs): a JSON answer whose status the unit names is read whole,
    /// edited and sent with its new length. Anything else — another media type, a body over the cap or
    /// the budget, one that is not JSON, or one whose `select` names nothing — goes as it was read,
    /// decoded when it had to be decoded to be read, as `transform_response` sends a body it cannot convert.
    /// A streamed produce answers one JSON object per record, a line each; the batch's caller gets
    /// them as one JSON array, in record order (kafka-rest-proxy, "A batch is one record per
    /// element"). Each element keeps its own `error_code`, so a 200 can carry a record that failed.
    /// Anything else — a refusal of the whole request, an encoded body, one too large to hold — is
    /// passed on as the REST Proxy sent it.
    async fn kafka_batch_response(
        &self,
        response: Response<Body>,
        cap: usize,
        budget: usize,
    ) -> Result<Response<Body>, Failure> {
        if response.status() != Status::OK
            || response.body().is_end_stream()
            || encoding(response.headers()) != Some(ContentEncoding::Identity)
        {
            return Ok(response);
        }
        let (mut parts, original) = match self.inspect_response(response, cap, budget).await? {
            Inspection::Complete(parts, bytes) => (parts, bytes),
            Inspection::Passthrough(response) => {
                self.warning.dropped.fetch_add(1, Relaxed);
                return Ok(response);
            }
        };
        let lines: Vec<&[u8]> = original
            .split(|byte| *byte == b'\n')
            .map(<[u8]>::trim_ascii)
            .filter(|line| !line.is_empty())
            .collect();
        if lines
            .iter()
            .any(|line| serde_json::from_slice::<serde::de::IgnoredAny>(line).is_err())
        {
            return Ok(Response::from_parts(parts, full(original)));
        }
        let length = lines.iter().map(|line| line.len() + 1).sum::<usize>() + 1;
        let Some(charge) = self.bytes.try_charge(length, budget) else {
            return Ok(Response::from_parts(parts, full(original)));
        };
        let mut array = BytesMut::with_capacity(length);
        array.extend_from_slice(b"[");
        for (index, line) in lines.iter().enumerate() {
            if index > 0 {
                array.extend_from_slice(b",");
            }
            array.extend_from_slice(line);
        }
        array.extend_from_slice(b"]");
        drop(lines);
        let bytes = Bytes::from_owner(ChargedBytes {
            bytes: array.freeze(),
            _charge: charge,
        });
        parts.headers.insert(
            header::CONTENT_TYPE,
            HeaderValue::from_static("application/json"),
        );
        parts
            .headers
            .insert(header::CONTENT_LENGTH, HeaderValue::from(bytes.len()));
        for name in ["etag", "content-md5", "content-digest"] {
            parts.headers.remove(name);
        }
        Ok(Response::from_parts(parts, full(bytes)))
    }

    async fn reshape_response(
        &self,
        response: Response<Body>,
        reshape: Arc<json_reshape::Reshape>,
        cap: usize,
        budget: usize,
    ) -> Result<Response<Body>, Failure> {
        if !reshape.applies(response.status())
            || !matches_media(
                response.headers(),
                &["application/json", "application/*+json"],
            )
            || response.body().is_end_stream()
        {
            return Ok(response);
        }
        let Some(coding) = encoding(response.headers()) else {
            return Ok(response);
        };
        let (mut parts, original) = match self.inspect_response(response, cap, budget).await? {
            Inspection::Complete(parts, bytes) => (parts, bytes),
            Inspection::Passthrough(response) => {
                self.warning.dropped.fetch_add(1, Relaxed);
                return Ok(response);
            }
        };
        let pool = self.bytes.clone();
        let coded = coding != ContentEncoding::Identity;
        // (bytes, reshaped, decoded), as in `transform_response`.
        let (bytes, reshaped, decoded_body) = tokio::task::spawn_blocking(move || {
            let decoded = if coding == ContentEncoding::Identity {
                original.clone()
            } else {
                let Some(charge) = pool.try_charge(cap, budget) else {
                    return (original, false, false);
                };
                let Some(_scratch) = pool.try_charge(coding.scratch(), budget) else {
                    return (original, false, false);
                };
                let Ok(bytes) = coding.decompress(&original, cap) else {
                    return (original, false, false);
                };
                Bytes::from_owner(ChargedBytes {
                    bytes,
                    _charge: charge,
                })
            };
            // The parsed tree and the policy's literals are held while the edit runs: the literals are cloned
            // into the tree before anything is serialized, so they are charged with it (review 2026-12-11 §G4).
            let Some(working) = pool.try_charge(reshape.working_bytes(decoded.len()), budget) else {
                return (decoded, false, coded);
            };
            let Some(value) = serde_json::from_slice::<serde_json::Value>(&decoded)
                .ok()
                .and_then(|value| reshape.apply(value))
            else {
                return (decoded, false, coded);
            };
            // The writer stops at the cap, so an edited body that is too large is never built in full. The
            // window covers every byte it can reach; the body then keeps only a charge for the bytes it has.
            let Some(window) = pool.try_charge(cap, budget) else {
                return (decoded, false, coded);
            };
            let Some(edited) = json_reshape::to_capped_vec(&value, cap) else {
                return (decoded, false, coded);
            };
            drop(window);
            drop(value);
            drop(working);
            let Some(charge) = pool.try_charge(edited.len(), budget) else {
                return (decoded, false, coded);
            };
            (
                Bytes::from_owner(ChargedBytes {
                    bytes: edited.into(),
                    _charge: charge,
                }),
                true,
                coded,
            )
        })
        .await
        .map_err(|_| Failure::Body)?;
        if reshaped || decoded_body {
            parts
                .headers
                .insert(header::CONTENT_LENGTH, HeaderValue::from(bytes.len()));
            parts.headers.remove(header::CONTENT_ENCODING);
        }
        if reshaped {
            // The backend's validators described the body it sent, not this one.
            for name in ["etag", "content-md5", "content-digest"] {
                parts.headers.remove(name);
            }
        }
        Ok(Response::from_parts(parts, full(bytes)))
    }

    /// A generated tool's answer, read whole and turned into the MCP result (mcp-from-rest). A body too
    /// large to read, or one that arrived coded, cannot be turned into a result, so it is refused as a bad
    /// gateway: passing its bytes through would hand the client something it would misread as a result.
    async fn mcp_result(
        &self,
        upstream: Response<Body>,
        id: &Value,
        cap: usize,
        budget: usize,
    ) -> Result<Response<Body>, Failure> {
        let (parts, bytes) = match self.inspect_response(upstream, cap, budget).await? {
            Inspection::Complete(parts, bytes) => (parts, bytes),
            Inspection::Passthrough(_) => return Err(Failure::Buffer),
        };
        if !matches!(encoding(&parts.headers), Some(ContentEncoding::Identity)) {
            return Err(Failure::Encoding);
        }
        let media = parts
            .headers
            .get(header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok());
        let reply = mcp_rest::tool_result(id, parts.status, media, &bytes).ok_or(Failure::Body)?;
        if reply.len() > cap {
            return Err(Failure::Buffer);
        }
        Ok(response(
            Status::OK,
            "application/json; charset=utf-8",
            Bytes::from(reply),
        ))
    }

    fn observation(
        &self,
        rule: &Arc<Validation>,
        route: &RouteRules,
        settings: &Settings,
        headers: &HeaderMap,
    ) -> Option<Observation> {
        let coding = encoding(headers);
        let Some(coding) =
            coding.filter(|_| route.media.is_empty() || matches_media(headers, &route.media))
        else {
            self.warning.observed.fetch_add(1, Relaxed);
            return None;
        };
        Some(Observation {
            rule: rule.clone(),
            warnings: self.warning.clone(),
            cap: route.cap,
            optimized: self.optimized,
            coding,
            budget: settings.blocking_buffer_budget_bytes,
            pool: self.bytes.clone(),
            workers: settings.validate_pool_size,
            escalation: None,
        })
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum ContentEncoding {
    Identity,
    Gzip,
    Deflate,
    Brotli,
    Zstd,
}

impl ContentEncoding {
    fn scratch(self) -> usize {
        match self {
            Self::Brotli => 20 << 20,
            Self::Zstd => 10 << 20,
            _ => 0,
        }
    }

    fn decode_prefix(
        self,
        bytes: &[u8],
        limit: usize,
        output: &mut Vec<u8>,
    ) -> std::io::Result<usize> {
        let limit = limit as u64;
        match self {
            Self::Identity => bytes.take(limit).read_to_end(output),
            Self::Gzip => MultiGzDecoder::new(bytes).take(limit).read_to_end(output),
            Self::Deflate => ZlibDecoder::new(bytes).take(limit).read_to_end(output),
            Self::Brotli => brotli_decompressor::Decompressor::new(bytes, 4096)
                .take(limit)
                .read_to_end(output),
            Self::Zstd => {
                let mut decoder = zstd::stream::read::Decoder::with_buffer(bytes)?;
                decoder.window_log_max(23)?; // RFC 9659 restricts HTTP streams to an 8 MiB window.
                decoder.take(limit).read_to_end(output)
            }
        }
    }

    /// A decoder over `input`; over owned bytes it can be held across awaits while output is
    /// charged.
    fn reader<'a>(
        self,
        input: impl std::io::BufRead + Send + 'a,
    ) -> std::io::Result<Box<dyn Read + Send + 'a>> {
        Ok(match self {
            Self::Identity => Box::new(input),
            Self::Gzip => Box::new(MultiGzDecoder::new(input)),
            Self::Deflate => Box::new(ZlibDecoder::new(input)),
            Self::Brotli => Box::new(brotli_decompressor::Decompressor::new(input, 4096)),
            Self::Zstd => {
                let mut decoder = zstd::stream::read::Decoder::with_buffer(input)?;
                decoder.window_log_max(23)?; // RFC 9659 restricts HTTP streams to an 8 MiB window.
                Box::new(decoder)
            }
        })
    }

    /// Decodes into a lazily faulted mapping of `cap` bytes, so resident memory is the decoded
    /// length. `read_to_end` doubled its vector and could hold nearly twice the cap that callers
    /// charged for.
    fn decompress(self, bytes: &[u8], cap: usize) -> Result<Bytes, Failure> {
        let mut reader = self.reader(bytes).map_err(|_| Failure::Encoding)?;
        let mut output = body_buffer::Mapped::new(cap.max(1)).ok_or(Failure::Budget)?;
        let mut block = vec![0; DECODE_BLOCK];
        loop {
            let read = reader.read(&mut block).map_err(|_| Failure::Encoding)?;
            if read == 0 {
                return Ok(output.finish());
            }
            if !output.append(&block[..read]) {
                return Err(Failure::Buffer);
            }
        }
    }
}

fn encoding(headers: &HeaderMap) -> Option<ContentEncoding> {
    let mut values = headers.get_all(header::CONTENT_ENCODING).iter();
    let value = values
        .next()
        .map(HeaderValue::to_str)
        .transpose()
        .ok()?
        .unwrap_or("")
        .trim();
    if values.next().is_some() {
        return None;
    }
    if value.is_empty() || value.eq_ignore_ascii_case("identity") {
        return Some(ContentEncoding::Identity);
    }
    if value.eq_ignore_ascii_case("gzip") || value.eq_ignore_ascii_case("x-gzip") {
        return Some(ContentEncoding::Gzip);
    }
    if value.eq_ignore_ascii_case("deflate") {
        return Some(ContentEncoding::Deflate);
    }
    if value.eq_ignore_ascii_case("br") {
        return Some(ContentEncoding::Brotli);
    }
    if value.eq_ignore_ascii_case("zstd") {
        return Some(ContentEncoding::Zstd);
    }
    None
}

/// Whether the caller negotiated an encoding: an `Accept-Encoding` with something in it
/// (`mayCarryEncoding`). The runtime supplies one of its own when a request has none, so
/// a caller that asked for nothing must not be handed a compressed body it never agreed to.
fn negotiated_encoding(headers: &HeaderMap) -> bool {
    headers
        .get_all(header::ACCEPT_ENCODING)
        .iter()
        .any(|value| value.to_str().is_ok_and(|text| !text.trim().is_empty()))
}

/// Adds `Accept-Encoding` to `Vary` (spec data-plane-gateway, "Carry a compressed response through
/// untouched"), so no intermediary serves one caller's encoding to another. The same is done in
/// the backend response headers rule.
fn vary_accept_encoding(headers: &mut HeaderMap) {
    let named = headers
        .get_all(header::VARY)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(','))
        .any(|name| name.trim().eq_ignore_ascii_case("accept-encoding"));
    if !named {
        headers.append(header::VARY, HeaderValue::from_static("Accept-Encoding"));
    }
}

fn media_type(headers: &HeaderMap) -> Option<&str> {
    let mut values = headers.get_all(header::CONTENT_TYPE).iter();
    let value = values.next()?.to_str().ok()?;
    values
        .next()
        .is_none()
        .then(|| value.split(';').next().unwrap_or_default().trim())
}

/// `mediaTypeOf` (shared/soap.ts): the Content-Type's type and subtype, lowercased, with its parameters
/// dropped. Repeated headers are joined as `Headers.get` joins them, so they are read as one value. Empty when
/// there is no Content-Type.
fn media_of(headers: &HeaderMap) -> String {
    let joined = headers
        .get_all(header::CONTENT_TYPE)
        .iter()
        .map(|value| String::from_utf8_lossy(value.as_bytes()).into_owned())
        .collect::<Vec<_>>()
        .join(", ");
    joined
        .split(';')
        .next()
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase()
}

/// `matchesMedia` over `media_of`: the media type against each pattern, both lowercased.
/// A pattern is the type itself, `*/*`, `type/*`, or `type/*+suffix`, where the suffix is matched
/// (the media type ends with the suffix after its `+`). An absent media type matches nothing.
fn matches_media(headers: &HeaderMap, patterns: &[impl AsRef<str>]) -> bool {
    let media = media_of(headers);
    if media.is_empty() {
        return false;
    }
    patterns.iter().any(|pattern| {
        let pattern = pattern.as_ref().to_ascii_lowercase();
        if pattern == media || pattern == "*/*" {
            return true;
        }
        if let Some(major) = pattern.strip_suffix("/*") {
            return media.starts_with(&format!("{major}/"));
        }
        if let Some(star) = pattern.find('*').filter(|_| pattern.contains("*+")) {
            let suffix = &pattern[star + 1..];
            return media.starts_with(&pattern[..star]) && media.ends_with(&suffix[1..]);
        }
        false
    })
}

fn upstream(base: &Uri, suffix: &str, query: Option<&str>) -> Result<Uri, BoxError> {
    let mut parts = base.clone().into_parts();
    let mut path =
        String::with_capacity(base.path().len() + suffix.len() + 1 + query.map_or(0, str::len));
    path.push_str(base.path().trim_end_matches('/'));
    path.push_str(suffix);
    if let Some(base_query) = base.query() {
        path.push('?');
        path.push_str(base_query);
        if let Some(query) = query {
            path.push('&');
            path.push_str(query);
        }
    } else if let Some(query) = query {
        path.push('?');
        path.push_str(query);
    }
    parts.path_and_query = Some(path.parse()?);
    Ok(Uri::from_parts(parts)?)
}

/// One attempt at an origin, with no breaker, retry or pool choice: a WebSocket's upgrade is opened once
///. The TLS policy is the one `send_upstream` applies.
async fn open_upstream(
    client: &Client,
    secure: Option<&backend_tls::SecureBackend>,
    request: Request<Body>,
) -> Result<Response<Incoming>, Failure> {
    if request.uri().scheme_str() == Some("https") {
        let mut detail = None;
        return secure
            .ok_or(Failure::Transport)?
            .request(request, &mut detail)
            .await;
    }
    client
        .request(request)
        .await
        .map_err(|_| Failure::Transport)
}

fn strip_hops(headers: &mut HeaderMap) {
    let values = headers
        .get_all(header::CONNECTION)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(','))
        .filter_map(|value| HeaderName::from_bytes(value.trim().as_bytes()).ok())
        .collect::<Vec<_>>();
    for name in values {
        headers.remove(name);
    }
    for name in [
        "connection",
        "keep-alive",
        "proxy-authenticate",
        "proxy-authorization",
        "proxy-connection",
        "te",
        "trailer",
        "transfer-encoding",
        "upgrade",
    ] {
        headers.remove(name);
    }
}

/// A gateway-written body. The gateway's error body writes no `Cache-Control`, and neither does this:
/// an answer the gateway wrote is cacheable exactly as an answer without the header is.
fn response(code: Status, media: &'static str, bytes: Bytes) -> Response<Body> {
    let mut response = Response::new(full(bytes));
    *response.status_mut() = code;
    response
        .headers_mut()
        .insert(header::CONTENT_TYPE, HeaderValue::from_static(media));
    response
}

/// The `title` of every problem the gateway writes: the status-title table the qualification contract names,
/// `STATUS_TITLES`), so a consumer reads the same words whichever gateway answers. A status not in the table
/// takes the standard reason rather than "Error".
pub(crate) fn status_title(code: Status) -> &'static str {
    match code.as_u16() {
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        409 => "Conflict",
        413 => "Payload Too Large",
        415 => "Unsupported Media Type",
        429 => "Too Many Requests",
        499 => "Client Closed Request",
        500 => "Internal Server Error",
        502 => "Bad Gateway",
        503 => "Service Unavailable",
        504 => "Gateway Timeout",
        _ => code.canonical_reason().unwrap_or("Error"),
    }
}

/// The answer the revoked instance gives (rust-gateway-qualification, the revocation requirements).
const REVOKED_DETAIL: &str =
    "this gateway instance's token was revoked by the control plane; it is not serving traffic";
/// The answer an instance with no document and no cache gives (rust-gateway-qualification, the startup requirements).
const NO_CONFIG_DETAIL: &str = "no gateway configuration yet: the control plane has not been reached and there is no cached config";

/// One problem body, shaped as `gatewayError` writes it: `type`, `title`, `status`, `detail` and
/// `requestId`. API consumers read these bodies, so every gateway-written problem carries all five.
pub(crate) fn problem(code: Status, detail: &str, request_id: &str) -> Response<Body> {
    problem_with(code, detail, request_id, Value::Null)
}

/// Ids for the answers a panic produced, which have no request id of their own to echo.
static UNHANDLED: AtomicU64 = AtomicU64::new(1);

/// The uncaught-error answer: a panic while a request is answered is a `500` in the
/// problem format, with a generic sentence that says nothing of the panic, and an id that ties the answer to
/// the line in the log that carries the message. Without this a panicking request is a dropped connection.
pub(crate) async fn answered(answer: impl Future<Output = Response<Body>>) -> Response<Body> {
    match futures_util::FutureExt::catch_unwind(std::panic::AssertUnwindSafe(answer)).await {
        Ok(response) => response,
        Err(_) => {
            let id = format!("unhandled-{:x}", UNHANDLED.fetch_add(1, Relaxed));
            eprintln!("[gateway] unhandled error ({id})");
            problem(
                Status::INTERNAL_SERVER_ERROR,
                "the gateway failed while handling this request",
                &id,
            )
        }
    }
}

/// `problem`, with the fields a refusal adds on top (`extra`: a rate limit's `limit`, a backend's
/// `backend` origin). Extra fields follow the five, after the five, in the JSON body.
pub(crate) fn problem_with(
    code: Status,
    detail: &str,
    request_id: &str,
    extra: Value,
) -> Response<Body> {
    let mut body = json!({
        "type": "about:blank", "title": status_title(code), "status": code.as_u16(),
        "detail": detail, "requestId": request_id,
    });
    if let (Value::Object(body), Value::Object(extra)) = (&mut body, extra) {
        body.extend(extra);
    }
    mark_gateway_error(
        response(
            code,
            "application/problem+json; charset=utf-8",
            body.to_string().into(),
        ),
        code,
        detail,
    )
}

/// Words for a body that overran its cap while it was being read (`tooLarge`). The chunked case is the one a declared length cannot catch.
/// A body that outgrew its cap while it was being read. The other form says only `(enforced while streaming)`
/// the gateway also names the owner of the cap, as the declared refusal does, so a
/// caller learns which ceiling to raise. A deliberate difference, recorded in rust-gateway-qualification.
pub(crate) fn too_large_while_streaming(cap: usize, owner: &str) -> String {
    format!("body larger than {cap} bytes (enforced while streaming; {owner})")
}

/// A body whose declared length is over the cap, refused before it is read (step 3). The owner says which
/// ceiling the cap is: the gateway's, or the route's `validate.always`.
pub(crate) fn too_large_declared(cap: usize, owner: &str) -> String {
    format!("body larger than {cap} bytes ({owner})")
}

/// The 504 for a backend that did not answer within the operation's budget. The
/// budget is named, so a caller learns whether the time it was given was the problem.
fn timed_out(errors: &rpc::Errors<'_>, observed: &Exchange, after: Duration) -> Response<Body> {
    errors.detail_with(
        Status::GATEWAY_TIMEOUT,
        &format!("the backend did not respond within {}ms", after.as_millis()),
        observed.backend_extra(),
    )
}

/// The answer to a deadline that passed. Before the backend answered, it is the attempt's: the 504 names
/// its budget. After it, the time ran out on the response body, which is answered as its
/// `failedBody` does: a 504 with no backend field, and a sentence about the body.
fn timed_out_or_body(
    errors: &rpc::Errors<'_>,
    observed: &mut Exchange,
    after: Duration,
) -> Response<Body> {
    if observed.backend_answered() {
        observed.outcome("backend-timeout");
        return errors.problem(
            Status::GATEWAY_TIMEOUT,
            "the backend response body exceeded the deadline",
        );
    }
    timed_out(errors, observed, after)
}

/// The action a request declares (`declaredAction`): SOAP 1.1 takes the
/// SOAPAction header with its quotes taken off, SOAP 1.2 the `action` parameter of the media type. A
/// repeated header is read joined by ", " as `Headers.get` reads it, and a value that is not text is read
/// lossily, so it can only disagree with a binding. An absent declaration is the empty string, which is
/// what `actionAgrees` compares it as.
fn declared_soap_action(version: SoapVersion, headers: &HeaderMap) -> String {
    let name = match version {
        SoapVersion::V11 => HeaderName::from_static("soapaction"),
        SoapVersion::V12 => header::CONTENT_TYPE,
    };
    let raw = headers
        .get_all(name)
        .iter()
        .map(|value| String::from_utf8_lossy(value.as_bytes()).into_owned())
        .collect::<Vec<_>>()
        .join(", ");
    if version == SoapVersion::V11 {
        let value = raw.trim();
        let unquoted = value
            .strip_prefix('"')
            .and_then(|inner| inner.strip_suffix('"'))
            .filter(|_| value.len() >= 2);
        return unquoted.unwrap_or(value).to_owned();
    }
    media_type_action(&raw).unwrap_or_default()
}

/// The `action` parameter of a media type, found as the expression finds it
/// (`/;\s*action\s*=\s*("([^"]*)"|([^;]*))/i`): the first `;` after which the parameter
/// name, `=` and their whitespace stand, then a quoted value closed by the next quote, or else everything
/// up to the next `;`. The value is trimmed. A quote that never closes is therefore part of
/// an unquoted value.
fn media_type_action(media: &str) -> Option<String> {
    let is_space = |c: char| c.is_whitespace();
    for (index, _) in media.match_indices(';') {
        let rest = media[index + 1..].trim_start_matches(is_space);
        let Some(rest) = rest
            .get(..6)
            .filter(|name| name.eq_ignore_ascii_case("action"))
            .map(|_| &rest[6..])
        else {
            continue;
        };
        let Some(rest) = rest.trim_start_matches(is_space).strip_prefix('=') else {
            continue;
        };
        let rest = rest.trim_start_matches(is_space);
        if let Some(quoted) = rest.strip_prefix('"')
            && let Some(close) = quoted.find('"')
        {
            return Some(quoted[..close].trim().to_owned());
        }
        let end = rest.find(';').unwrap_or(rest.len());
        return Some(rest[..end].trim().to_owned());
    }
    None
}

fn soap_fault(
    code: Status,
    version: SoapVersion,
    detail: &str,
    request_id: &str,
) -> Response<Body> {
    use quick_xml::escape::escape;
    let detail = escape(detail);
    let request_id = escape(request_id);
    let namespace = version.namespace();
    let status = code.as_u16();
    let context = format!(
        r#"<apim:error xmlns:apim="urn:apim:error"><apim:status>{status}</apim:status><apim:requestId>{request_id}</apim:requestId></apim:error>"#
    );
    let (media, fault) = match version {
        SoapVersion::V11 => {
            let fault = if code.is_client_error() {
                "Client"
            } else {
                "Server"
            };
            (
                "text/xml; charset=utf-8",
                format!(
                    "<faultcode>s:{fault}</faultcode><faultstring>{detail}</faultstring><detail>{context}</detail>"
                ),
            )
        }
        SoapVersion::V12 => {
            let fault = if code.is_client_error() {
                "Sender"
            } else {
                "Receiver"
            };
            (
                "application/soap+xml; charset=utf-8",
                format!(
                    r#"<s:Code><s:Value>s:{fault}</s:Value></s:Code><s:Reason><s:Text xml:lang="en">{detail}</s:Text></s:Reason><s:Detail>{context}</s:Detail>"#
                ),
            )
        }
    };
    response(code, media, format!(r#"<?xml version="1.0" encoding="UTF-8"?><s:Envelope xmlns:s="{namespace}"><s:Body><s:Fault>{fault}</s:Fault></s:Body></s:Envelope>"#).into())
}

/// A route's own concurrency ceiling refused the request: the limit is named, and the
/// Retry-After is the unit's own.
fn shed_route(errors: &rpc::Errors<'_>, gate: &policies::Concurrency) -> Response<Body> {
    let mut reply = errors.detail_with(
        Status::SERVICE_UNAVAILABLE,
        &format!(
            "this route already has {} requests in flight to its backends on this instance; the request was shed rather than queued",
            gate.limit
        ),
        json!({"maxInFlight": gate.limit, "scope": "route"}),
    );
    reply
        .headers_mut()
        .insert(header::RETRY_AFTER, gate.retry_after.clone());
    reply
}

/// The request-side body-buffer ceiling refused a body that could not be held for inspection
///: the caller is told to come back in a second. A response that cannot be buffered is
/// a different answer, a 502 with no Retry-After, and is not this one.
fn body_budget_shed(errors: &rpc::Errors<'_>, observed: &mut Exchange) -> Response<Body> {
    observed.outcome("validate-budget");
    let mut reply = errors.problem(
        Status::SERVICE_UNAVAILABLE,
        "this gateway is at its body-buffer ceiling; the request was shed before it could be inspected",
    );
    reply
        .headers_mut()
        .insert(header::RETRY_AFTER, HeaderValue::from_static("1"));
    reply
}

fn process_stats() -> Value {
    let mut usage = std::mem::MaybeUninit::<libc::rusage>::zeroed();
    // getrusage writes a rusage for the current process when it succeeds.
    let (user, system) = unsafe {
        if libc::getrusage(libc::RUSAGE_SELF, usage.as_mut_ptr()) == 0 {
            let usage = usage.assume_init();
            let millis = |time: libc::timeval| time.tv_sec * 1000 + time.tv_usec / 1000;
            (millis(usage.ru_utime), millis(usage.ru_stime))
        } else {
            (0, 0)
        }
    };
    let resident = fs::read_to_string("/proc/self/statm")
        .ok()
        .and_then(|s| s.split_ascii_whitespace().nth(1)?.parse::<i64>().ok())
        .unwrap_or(0);
    // POSIX sysconf requires no pointers or mutable process state.
    let page_size = unsafe { libc::sysconf(libc::_SC_PAGESIZE) }.max(0);
    let mut stats = json!({"pid":std::process::id(),"cpuUserMs":user,"cpuSystemMs":system,"rssBytes":resident * page_size,
        "uptimeSec":STARTED.elapsed().as_secs()});
    // The direct-TLS listener's handshakes by group, so the fleet view can show what `hybrid-only`
    // would refuse before an administrator chooses it (gateway-settings, "A gateway's clients are
    // weighed before hybrid-only"). Cumulative: nothing is taken back on an accepted poll.
    if let Some(handshakes) = key_exchange::reported() {
        stats["tlsHandshakes"] = handshakes;
    }
    stats
}

/// When this process started, forced in `main` so `uptimeSec` counts from startup, not from the
/// first health check. Uptime is counted from this instant.
static STARTED: LazyLock<std::time::Instant> = LazyLock::new(std::time::Instant::now);

/// The settings retired to the control plane (`shared/gateway-settings.ts`), with
/// the variable each was read from. The document carries them now, so a variable still set here
/// would look like a limit this gateway enforces when it does not.
const RETIRED_SETTINGS: &[(&str, &str)] = &[
    ("maxConcurrentRequests", "MAX_CONCURRENT_REQUESTS"),
    ("maxConcurrentUpgrades", "MAX_CONCURRENT_UPGRADES"),
    ("maxBodyBytes", "MAX_BODY_BYTES"),
    ("blockingBufferBudgetBytes", "BLOCKING_BUFFER_BUDGET_BYTES"),
    ("validatePoolSize", "VALIDATE_POOL_SIZE"),
    ("responseCacheMaxEntries", "RESPONSE_CACHE_MAX_ENTRIES"),
    ("responseCacheMaxBytes", "RESPONSE_CACHE_MAX_BYTES"),
    ("jwksMinRefetchSec", "JWKS_MIN_REFETCH_SEC"),
    ("telemetry", "DP_TELEMETRY"),
    ("telemetryMaxSeries", "TELEMETRY_MAX_SERIES"),
    (
        "telemetryMaxWindowsPerReport",
        "TELEMETRY_MAX_WINDOWS_PER_REPORT",
    ),
    ("accessLog", "DP_ACCESS_LOG"),
    ("accessLogMaxBytes", "DP_ACCESS_LOG_MAX_BYTES"),
    ("accessLogKeep", "DP_ACCESS_LOG_KEEP"),
    ("serverTiming", "DP_SERVER_TIMING"),
    ("tlsKeyExchange", "APIM_RUST_TLS_KEY_EXCHANGE"),
];

/// Variables whose settings were removed outright: no gateway reads them any longer, so there is no
/// replacement to name. The gateway was the only reader of both, until it was retired.
const REMOVED_VARIABLES: &[(&str, &str)] = &[
    ("validateQueueDepth", "VALIDATE_QUEUE_DEPTH"),
    ("artifactCacheMaxBytes", "ARTIFACT_CACHE_MAX_BYTES"),
];

/// The startup check (`assertNoRetiredSettings`): a retired variable that is set refuses the start,
/// naming the variable and the setting that replaced it, so a fleet never serves with a limit its
/// own compose file appears to set and does not. A removed variable refuses the same way, saying
/// it is removed, for the same reason.
fn assert_no_retired_settings(variable: impl Fn(&str) -> Option<String>) -> Result<(), BoxError> {
    let set = |name: &str| variable(name).is_some_and(|value| !value.is_empty());
    let mut found: Vec<String> = RETIRED_SETTINGS
        .iter()
        .filter(|(_, name)| set(name))
        .map(|(key, name)| match *name {
            // It also chose the control-plane connection's groups, and that half stays a variable:
            // the setting arrives over that connection (gateway-settings, "A container still sets
            // a moved variable").
            "APIM_RUST_TLS_KEY_EXCHANGE" => format!(
                "{name} is now the \"{key}\" gateway setting for the direct TLS listener and the origins; the control-plane connection's is GATEWAY_CP_TLS_KEY_EXCHANGE"
            ),
            _ => format!("{name} is now the \"{key}\" gateway setting"),
        })
        .collect();
    found.extend(
        REMOVED_VARIABLES
            .iter()
            .filter(|(_, name)| set(name))
            .map(|(key, name)| {
                format!("{name} is removed: the \"{key}\" setting no longer exists")
            }),
    );
    if found.is_empty() {
        return Ok(());
    }
    Err(format!(
        "{} retired or removed environment variable(s) are set on this gateway:\n  {}\nRetired settings are decided by the control plane now and travel in the configuration document, so every gateway in a fleet has one value and it is visible in one place: set those on the portal's gateway settings — fleet-wide, per environment, or on this gateway alone. Removed settings have no replacement. Remove every variable listed from this container's environment. Until then this gateway refuses to start rather than serve with a limit its own compose file appears to set and does not.",
        found.len(),
        found.join("\n  ")
    )
    .into())
}

/// The credential this gateway polls with: the file `GATEWAY_TOKEN_FILE` names when that variable is set,
/// else `GATEWAY_TOKEN`, trimmed. A file variable that is set is read even when it is empty, so an empty
/// path is refused rather than read as unset (rust-gateway-qualification, "Startup refuses ...").
pub(crate) fn gateway_token(
    file: Option<&str>,
    token: Option<&str>,
    read: impl FnOnce(&str) -> std::io::Result<String>,
) -> Result<String, String> {
    let text = match file {
        Some(path) => {
            read(path).map_err(|error| format!("cannot read GATEWAY_TOKEN_FILE {path}: {error}"))?
        }
        None => token
            .ok_or("GATEWAY_TOKEN_FILE or GATEWAY_TOKEN is required")?
            .to_owned(),
    };
    let text = text.trim();
    if text.is_empty() {
        return Err("GATEWAY_TOKEN_FILE or GATEWAY_TOKEN must supply a non-empty token".into());
    }
    Ok(text.to_owned())
}

/// The control plane's address as `GATEWAY_CP_URL` gives it, and whether it is reached over TLS: an HTTP
/// or HTTPS origin, optionally under a path prefix that every request goes under, with no query, fragment
/// or user information. A trailing slash is dropped, so the prefix and each request path join with one `/`.
pub(crate) fn control_url(raw: &str) -> Result<(String, bool), &'static str> {
    const INVALID: &str =
        "GATEWAY_CP_URL must be an HTTP or HTTPS origin, optionally under a path prefix";
    let url = raw.trim_end_matches('/').to_owned();
    let uri: Uri = url.parse().map_err(|_| INVALID)?;
    if uri.authority().is_none_or(|a| a.as_str().contains('@'))
        || uri.query().is_some()
        || url.contains('#')
    {
        return Err(INVALID);
    }
    match uri.scheme_str() {
        Some("http") => Ok((url, false)),
        Some("https") => Ok((url, true)),
        _ => Err(INVALID),
    }
}

/// How long the poll loop waits before its next poll, when its polls run on the grid of ticks that start
/// at `origin` and step by `interval`. The tick that is next after `now` is the one kept: a tick that falls
/// inside a poll is skipped, not sent late, which is how the interval timer behaves.
pub(crate) fn next_poll_wait(origin: Instant, interval: Duration, now: Instant) -> Duration {
    let period = interval.as_nanos();
    if period == 0 {
        return Duration::ZERO;
    }
    let elapsed = now.saturating_duration_since(origin).as_nanos();
    let due = (elapsed / period + 1) * period;
    Duration::from_nanos(u64::try_from(due - elapsed).unwrap_or(u64::MAX))
}

/// The listener. `DP_REUSE_PORT=1` lets several instances share the port, the kernel spreading
/// connections across them, as the socket option `SO_REUSEPORT` does.
fn bind_listener(address: SocketAddr, reuse_port: bool) -> std::io::Result<TcpListener> {
    let socket = if address.is_ipv4() {
        TcpSocket::new_v4()?
    } else {
        TcpSocket::new_v6()?
    };
    socket.set_reuseaddr(true)?;
    if reuse_port {
        socket.set_reuseport(true)?;
    }
    socket.bind(address)?;
    socket.listen(1024)
}

fn main() -> Result<(), BoxError> {
    LazyLock::force(&STARTED);
    let workers = env::var("TOKIO_WORKER_THREADS")
        .unwrap_or_else(|_| "2".into())
        .parse::<usize>()?;
    if !(1..=64).contains(&workers) {
        return Err("TOKIO_WORKER_THREADS must be between 1 and 64".into());
    }
    tokio::runtime::Builder::new_multi_thread()
        .worker_threads(workers)
        .enable_all()
        .build()?
        .block_on(serve())
}

async fn serve() -> Result<(), BoxError> {
    assert_no_retired_settings(|variable| env::var(variable).ok())?;
    // Before the control-plane connection is built, and an unknown value stops the gateway here
    // rather than at the first poll. The listener's and the origins' policy is the document's.
    key_exchange::activate_control_plane(key_exchange::from_env()?);
    let edge_tls = edge_tls::from_env()?;
    // `edge_tls::from_env` refuses a client CA without the certificate and key it serves with, so
    // a CA with a listener means the listener verifies client certificates at the handshake.
    let direct_client_ca = edge_tls.is_some() && env::var_os("DP_TLS_CLIENT_CA_FILE").is_some();
    let token = gateway_token(
        env::var("GATEWAY_TOKEN_FILE").ok().as_deref(),
        env::var("GATEWAY_TOKEN").ok().as_deref(),
        |path| fs::read_to_string(path),
    )?;
    let mut token = HeaderValue::from_str(&format!("Bearer {token}"))
        .map_err(|_| "invalid GATEWAY_TOKEN_FILE or GATEWAY_TOKEN value")?;
    token.set_sensitive(true);
    let (url, tls) =
        control_url(&env::var("GATEWAY_CP_URL").map_err(|_| "GATEWAY_CP_URL is required")?)?;
    let transport = if tls {
        ControlClient::Https(backend_tls::control_client()?)
    } else {
        ControlClient::Http(client())
    };
    let port = env::var("DP_PORT")
        .unwrap_or_else(|_| "8081".into())
        .parse::<u16>()
        .ok()
        .filter(|port| *port > 0)
        .ok_or("DP_PORT must be between 1 and 65535")?;
    let unix_path = env::var_os("DP_UNIX_SOCKET").filter(|path| !path.is_empty());
    let default_address = if unix_path.is_some() {
        "127.0.0.1"
    } else {
        "0.0.0.0"
    };
    let address: IpAddr = env::var("DP_BIND_IP")
        .unwrap_or_else(|_| default_address.into())
        .parse()
        .map_err(|_| "DP_BIND_IP must be a literal IP address")?;
    if unix_path.is_some() && (!address.is_loopback() || edge_tls.is_some()) {
        return Err(
            "DP_UNIX_SOCKET requires a loopback health listener and TLS at the local proxy".into(),
        );
    }
    let interval = env::var("POLL_INTERVAL_SEC")
        .unwrap_or_else(|_| "5".into())
        .parse::<u64>()?;
    if interval == 0 {
        return Err("POLL_INTERVAL_SEC must be positive".into());
    }
    let run_id = fs::read_to_string("/proc/sys/kernel/random/uuid")?
        .trim()
        .to_owned();
    // The documented default (openspec/project.md, "Data Plane"); the Rust compose
    // file passes its own value, so this only matters for a bare binary.
    let name = env::var("DP_NAME").unwrap_or_else(|_| "dev-1".into());
    if env::var_os("GATEWAY_ARTIFACT_CACHE").is_some_and(|path| !path.is_empty()) {
        eprintln!(
            "GATEWAY_ARTIFACT_CACHE is accepted and ignored: the Rust gateway keeps each document's artifacts in its configuration cache (GATEWAY_CONFIG_CACHE)"
        );
    }
    let proxy_config = env::var("TRUSTED_PROXY_CIDRS").unwrap_or_default();
    let trusted_proxies: Vec<_> = proxy_config
        .split(',')
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(|value| {
            value
                .parse::<ipnet::IpNet>()
                .map_err(|_| "TRUSTED_PROXY_CIDRS contains an invalid IP prefix")
        })
        .collect::<Result<_, _>>()?;
    let cert_headers = CertificateHeaders::from_env(
        &env::var("TRUSTED_PROXY_CLIENT_CERT_HEADERS").unwrap_or_default(),
    )?;
    if edge_tls.is_some() && !trusted_proxies.is_empty() {
        return Err("Direct TLS requires TRUSTED_PROXY_CIDRS to be empty".into());
    }
    let proxy_http2 = env::var("APIM_RUST_PROXY_HTTP2").as_deref() == Ok("1");
    let http2_connection_window = env::var("APIM_RUST_HTTP2_CONN_WINDOW_MIB")
        .unwrap_or_else(|_| "16".into())
        .parse::<u32>()
        .ok()
        .filter(|mib| (1..=64).contains(mib))
        .map(|mib| mib << 20)
        .ok_or("APIM_RUST_HTTP2_CONN_WINDOW_MIB must be between 1 and 64")?;
    let http2_stream_window = env::var("APIM_RUST_HTTP2_STREAM_WINDOW_KIB")
        .unwrap_or_else(|_| "512".into())
        .parse::<u32>()
        .ok()
        .filter(|kib| (64..=16384).contains(kib))
        .map(|kib| kib << 10)
        .filter(|&stream| stream <= http2_connection_window)
        .ok_or(
            "APIM_RUST_HTTP2_STREAM_WINDOW_KIB must be between 64 and 16384 and fit the connection window",
        )?;
    let http2_windows = Http2Windows {
        connection: http2_connection_window,
        stream: http2_stream_window,
    };
    if proxy_http2
        && (!address.is_loopback()
            || trusted_proxies.is_empty()
            || unix_path.is_some()
            || edge_tls.is_some())
    {
        return Err(
            "APIM_RUST_PROXY_HTTP2 requires a trusted proxy on the clear loopback TCP listener"
                .into(),
        );
    }
    let proxy_protocol = env::var("APIM_RUST_PROXY_PROTOCOL").as_deref() == Ok("1");
    if proxy_protocol
        && (!address.is_loopback() || trusted_proxies.is_empty() || edge_tls.is_some())
    {
        return Err(
            "APIM_RUST_PROXY_PROTOCOL requires a trusted proxy on the clear loopback TCP listener"
                .into(),
        );
    }
    let counters = Arc::new(subscription_limits::Counters::default());
    // The configuration cache is on by default at the documented path, so a restart while the
    // control plane is down still serves the last document that verified.
    let cache_path = env::var_os("GATEWAY_CONFIG_CACHE")
        .filter(|path| !path.is_empty())
        .unwrap_or_else(|| format!(".data/dp-{name}-config.json").into());
    let cache = Some(snapshot_cache::SnapshotCache::new(
        cache_path.into(),
        &url,
        &name,
        token.as_bytes(),
    )?);
    let telemetry = Arc::new(telemetry::Telemetry::default());
    let warnings = Arc::new(Warnings::default());
    // Waiting is the default: a full budget is transient whenever admitted exchanges are making
    // progress, and a 503 for it was the dominant failure at four-vCPU capacity. Two seconds,
    // not thirty: behind NGINX a 30 s wait let some 1,500 waiters convoy and halved throughput,
    // while 2 s took the 1,050/s mixed window from 7,000-9,400 refusals at zero wait to between
    // 175 and 4,550 (four-vCPU lab, 2026-12-06; reports/gateway-capacity.md). Zero restores
    // immediate refusal.
    let validation_wait = env::var("APIM_RUST_VALIDATION_WAIT_MS")
        .unwrap_or_else(|_| "2000".into())
        .parse::<u64>()
        .ok()
        .filter(|&value| value <= 120_000)
        .ok_or("APIM_RUST_VALIDATION_WAIT_MS must be between 0 and 120000")?;
    // Thirty seconds is half NGINX's default 60 s send_timeout. Behind a relaying front a stalled
    // client stops the front reading, and the gateway releases the response's budget bytes before
    // the front gives up; a direct client never parks a validated response for longer.
    let write_stall = env::var("APIM_RUST_WRITE_STALL_MS")
        .unwrap_or_else(|_| "30000".into())
        .parse::<u64>()
        .ok()
        .filter(|value| (1000..=600_000).contains(value))
        .ok_or("APIM_RUST_WRITE_STALL_MS must be between 1000 and 600000")?;
    let (log, log_task) = access_log::Log::spawn(
        env::var_os("DP_ACCESS_LOG_PATH")
            .filter(|path| !path.is_empty())
            .map(Into::into),
    )?;
    let poll_status = Arc::<config::PollStatus>::default();
    let control = Control::new(url, token, name.clone(), run_id.clone(), transport)
        .with_client_certificates(
            !trusted_proxies.is_empty() || unix_path.is_some() || direct_client_ca,
        )
        .with_counters(counters.clone())
        .with_telemetry(telemetry.clone(), warnings.clone())
        .with_cache(cache)
        .with_status(poll_status.clone());
    let gateway = Arc::new(Gateway {
        active: ArcSwapOption::empty(),
        bytes: Arc::new(
            body_admission::Budget::new(Duration::from_millis(validation_wait))
                .with_residency(env::var("APIM_RUST_VALIDATION_RESIDENCY").as_deref() == Ok("1")),
        ),
        body_buffers: (env::var("APIM_RUST_BODY_BUFFER_REUSE").as_deref() != Ok("0"))
            .then(|| Arc::new(body_buffer::Pool::default())),
        gzip_direct_output: env::var("APIM_RUST_GZIP_DIRECT_OUTPUT").as_deref() == Ok("1"),
        write_stall: Duration::from_millis(write_stall),
        in_flight: Arc::default(),
        peak_in_flight: AtomicUsize::new(0),
        requests_total: AtomicUsize::new(0),
        served: AtomicUsize::new(0),
        id: AtomicUsize::new(0),
        run_id,
        name,
        poll: poll_status,
        log: Some(log),
        telemetry,
        client: client(),
        optimized: env::var("APIM_RUST_BASELINE").as_deref() != Ok("1"),
        require_full_coverage: env::var("APIM_RUST_REQUIRE_FULL_COVERAGE").as_deref() != Ok("0"),
        trusted_proxies,
        unix_ingress: unix_path.is_some(),
        cert_headers,
        identity: IdentityTransport::new(backend_tls::control_client().ok()),
        counters,
        streams: Arc::default(),
        stream_access: watch::channel(streaming::Access::default()).0,
        serving_from_cache: AtomicBool::new(false),
        failures: std::array::from_fn(|_| AtomicUsize::new(0)),
        warning: warnings,
        key_exchange: Arc::new(key_exchange::Handshakes::new()),
    });
    if edge_tls.is_some() {
        key_exchange::report(gateway.key_exchange.clone());
    }
    let reuse_port = env::var("DP_REUSE_PORT").as_deref() == Ok("1");
    let listener = bind_listener(SocketAddr::new(address, port), reuse_port)?;
    let unix = if let Some(path) = unix_path {
        Some(unix_ingress::UnixIngress::bind(path.into()).await?)
    } else {
        None
    };
    let mut terminate = signal(SignalKind::terminate())?;
    let mut interrupt = signal(SignalKind::interrupt())?;
    let (shutdown, _) = watch::channel(false);
    let mut peers = JoinSet::new();
    // The control loop runs on a thread and runtime of its own. Reading, parsing and compiling a
    // multi-megabyte document is CPU work with almost no await in it; on the request runtime it held
    // a worker for hundreds of milliseconds per change, and with one worker every request in flight
    // waited behind it (real-world run, 2026-12-08: p99 of a 1 ms route rose to 400 ms under policy
    // churn on 1000 routes, and a 1 s origin crossed a 1.5 s timeout). Activation is one `ArcSwap`
    // store, so nothing on the request side needs to know which thread built the snapshot.
    let (stop_poll, poll_stopped) = tokio::sync::oneshot::channel::<()>();
    let poll = std::thread::Builder::new()
        .name("apim-control".into())
        .spawn({
            let gateway = gateway.clone();
            move || {
                let runtime = tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build()
                    .expect("the control loop's runtime");
                runtime.block_on(async move {
                    tokio::select! {
                        () = gateway.poll(control, Duration::from_secs(interval)) => {}
                        _ = poll_stopped => {}
                    }
                });
            }
        })?;
    loop {
        tokio::select! {
            _ = terminate.recv() => break,
            _ = interrupt.recv() => break,
            _ = peers.join_next(), if !peers.is_empty() => {}
            accepted = async {
                match &unix {
                    Some(listener) => listener.accept().await,
                    None => std::future::pending().await,
                }
            } => match accepted {
                Ok(socket) => {
                    peers.spawn(serve_peer(gateway.clone(), socket, IngressPeer::Unix, shutdown.subscribe(), IngressProtocol::Http1, None));
                }
                Err(error) => {
                    eprintln!("Unix accept: {error}");
                    tokio::time::sleep(Duration::from_millis(100)).await;
                }
            },
            accepted = listener.accept() => match accepted {
                Ok((socket, peer)) => {
                    let gateway = gateway.clone();
                    let mut shutdown = shutdown.subscribe();
                    let tls = edge_tls.clone();
                    peers.spawn(async move {
                        let peer = IngressPeer::Tcp(peer.ip());
                        if socket.set_nodelay(true).is_err() { return; }
                        if let Some(tls) = tls {
                            // The policy of the document active as this handshake starts: a
                            // `tlsKeyExchange` change picks another prebuilt acceptor and touches no
                            // connection already made (gateway-settings, "The TLS key exchange is changed").
                            let policy = gateway.active.load().as_ref().map_or(key_exchange::Policy::default(), |cfg| cfg.settings.tls_key_exchange);
                            let acceptor = tls.get(policy).clone();
                            let stream = tokio::select! {
                                result = timeout(Duration::from_secs(10), acceptor.accept(buffered_io::BufferedTcp::new(socket))) => result,
                                _ = async { let _ = shutdown.wait_for(|stop| *stop).await; } => return,
                            };
                            match stream {
                                Ok(Ok(stream)) => {
                                    let group = stream.get_ref().1.negotiated_key_exchange_group().map(|group| group.name());
                                    gateway.key_exchange.record(group);
                                    let label = key_exchange::label(group);
                                    // The certificate this handshake verified, asserted through the same
                                    // rewrite a PROXY front goes through. Every direct-TLS connection gets
                                    // one, even without a certificate, so a client cannot supply the headers.
                                    let proxied = Proxied(Some(Arc::new(edge_tls::presented_certificate(stream.get_ref().1))));
                                    serve_peer(gateway, stream, peer, shutdown, IngressProtocol::Tls(http2_windows, label), Some(proxied)).await;
                                }
                                // Every handshake that did not complete counts, whatever the cause: no
                                // shared group, a bad certificate, plaintext on the port, or the ten
                                // seconds running out. The connection is closed either way.
                                Ok(Err(_)) | Err(_) => gateway.key_exchange.fail(),
                            }
                        } else {
                            let trusted = peer.trusted(&gateway.trusted_proxies);
                            let protocol = if proxy_http2 && trusted {
                                IngressProtocol::ProxyHttp2(http2_windows)
                            } else {
                                IngressProtocol::Http1
                            };
                            if proxy_protocol && trusted {
                                // The same ten seconds hyper allows for a request head. No block
                                // reads here: 64 KiB reads on the decrypted stream did not move
                                // gateway CPU (2.05 vs 2.07 user vCPU at 1,050/s).
                                let accepted = tokio::select! {
                                    result = timeout(Duration::from_secs(10), proxy_protocol::accept(socket)) => result,
                                    _ = async { let _ = shutdown.wait_for(|stop| *stop).await; } => return,
                                };
                                if let Ok(Ok((header, stream))) = accepted {
                                    let proxied = Proxied(header.map(Arc::new));
                                    serve_peer(gateway, stream, peer, shutdown, protocol, Some(proxied)).await;
                                }
                            } else {
                                serve_peer(gateway, socket, peer, shutdown, protocol, None).await;
                            }
                        }
                    });
                }
                Err(error) => {
                    eprintln!("accept: {error}");
                    tokio::time::sleep(Duration::from_millis(100)).await;
                }
            }
        }
    }
    drop(listener);
    drop(unix);
    // Stopped before the drain, as the aborted task was: no new document activates mid-drain.
    let _ = stop_poll.send(());
    let _ = tokio::task::spawn_blocking(move || poll.join()).await;
    gateway
        .stream_access
        .send_modify(|access| access.stopping = true);
    shutdown.send_replace(true);
    let _ = timeout(Duration::from_secs(245), async {
        while peers.join_next().await.is_some() {}
        while gateway.streams.load(Relaxed) != 0 {
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    })
    .await;
    peers.shutdown().await;
    drop(gateway);
    let _ = log_task.await;
    Ok(())
}

async fn serve_peer<T: AsyncRead + AsyncWrite + Send + Unpin + 'static>(
    gateway: Arc<Gateway>,
    socket: T,
    peer: IngressPeer,
    mut shutdown: watch::Receiver<bool>,
    protocol: IngressProtocol,
    proxied: Option<Proxied>,
) {
    let socket = buffered_io::WriteStall::new(socket, gateway.write_stall);
    let service = hyper::service::service_fn(move |mut request: Request<Incoming>| {
        let gateway = gateway.clone();
        let proxied = proxied.clone();
        async move {
            if let Some(proxied) = proxied {
                proxied.rewrite(request.headers_mut(), &gateway.cert_headers);
            }
            let direct_tls = matches!(protocol, IngressProtocol::Tls(..));
            if let IngressProtocol::Tls(_, group) = protocol {
                request.extensions_mut().insert(edge_tls::DirectTls(group));
            }
            if request.version() == hyper::Version::HTTP_2
                && (direct_tls || !request.headers().contains_key(header::HOST))
                && let Some(host) = request.uri().authority()
                && let Ok(host) = HeaderValue::from_str(host.as_str())
            {
                request.headers_mut().insert(header::HOST, host);
            }
            Ok::<_, std::convert::Infallible>(answered(gateway.handle(request, peer)).await)
        }
    });
    let connection_window = match protocol {
        IngressProtocol::Http1 => {
            let mut builder = hyper::server::conn::http1::Builder::new();
            builder
                .timer(TokioTimer::new())
                .header_read_timeout(Duration::from_secs(10));
            let mut connection = std::pin::pin!(
                builder
                    .serve_connection(TokioIo::new(socket), service)
                    .with_upgrades()
            );
            tokio::select! {
                _ = &mut connection => {}
                _ = async { let _ = shutdown.wait_for(|stop| *stop).await; } => {
                    connection.as_mut().graceful_shutdown();
                    let _ = connection.await;
                }
            }
            return;
        }
        IngressProtocol::ProxyHttp2(windows) | IngressProtocol::Tls(windows, _) => windows,
    };
    let mut builder = auto::Builder::new(TokioExecutor::new());
    builder
        .http1()
        .timer(TokioTimer::new())
        .header_read_timeout(Duration::from_secs(10));
    builder
        .http2()
        .timer(TokioTimer::new())
        .initial_connection_window_size(connection_window.connection)
        .initial_stream_window_size(connection_window.stream)
        .max_concurrent_streams(128);
    let mut connection =
        std::pin::pin!(builder.serve_connection_with_upgrades(TokioIo::new(socket), service));
    tokio::select! {
        _ = &mut connection => {}
        _ = async { let _ = shutdown.wait_for(|stop| *stop).await; } => {
            connection.as_mut().graceful_shutdown();
            let _ = connection.await;
        }
    }
}

#[cfg(test)]
mod tests;
