use crate::{
    Body, BoxError, Charge, ContentEncoding,
    access_log::{self, Excerpt, Fields, Line, Queue, Record},
    body_admission::Budget,
    telemetry::{self, Telemetry},
};
use bytes::Bytes;
use http_body_util::BodyExt;
use hyper::{
    HeaderMap, StatusCode as Status, Uri,
    body::{Body as HttpBody, Frame, Incoming, SizeHint},
    header::{self, HeaderValue},
};
use ring::rand::{SecureRandom, SystemRandom};
use serde_json::{Value, json};
use std::{
    net::IpAddr,
    pin::Pin,
    sync::{
        Arc, Mutex, OnceLock,
        atomic::{AtomicUsize, Ordering::Relaxed},
    },
    task::{Context, Poll},
    time::{Duration, Instant},
};
use time::OffsetDateTime;

#[derive(Default)]
pub struct RouteLog {
    pub id: String,
    pub name: Option<String>,
    pub version: Option<String>,
    pub rev: Option<u64>,
    pub revision_id: Option<String>,
    pub capture_until: Option<OffsetDateTime>,
    pub query_key: Option<String>,
}

#[derive(Default)]
pub struct Input {
    bytes: AtomicUsize,
    excerpt: OnceLock<Mutex<Excerpt>>,
}

pub struct RequestBody {
    pub body: Incoming,
    pub observer: Option<Arc<Input>>,
}

impl HttpBody for RequestBody {
    type Data = Bytes;
    type Error = hyper::Error;

    fn poll_frame(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
    ) -> Poll<Option<Result<Frame<Bytes>, Self::Error>>> {
        let frame = Pin::new(&mut self.body).poll_frame(cx);
        if let Poll::Ready(Some(Ok(frame))) = &frame
            && let Some(data) = frame.data_ref()
            && let Some(input) = &self.observer
        {
            input.bytes.fetch_add(data.len(), Relaxed);
            if let Some(excerpt) = input.excerpt.get() {
                excerpt.lock().unwrap().extend(data);
            }
        }
        frame
    }

    fn is_end_stream(&self) -> bool {
        self.body.is_end_stream()
    }
    fn size_hint(&self) -> SizeHint {
        self.body.size_hint()
    }
}

/// The sentence the gateway wrote for a response it produced itself. Carried to the access log in
/// a response extension, because the error writers are not given the exchange; `observe` reads it
/// (`rpc::Errors` and the gateway's own problem responses set it for every 5xx they write).
#[derive(Clone)]
pub struct GatewayDetail(pub String);

/// The findings behind a rejection the gateway answered, for the `validation.failed` line. Set by
/// the error writer that rejected, for the same reason as `GatewayDetail`.
#[derive(Clone)]
pub struct ValidationDetail {
    pub schema: &'static str,
    pub issues: Vec<Value>,
    pub truncated: bool,
}

/// Marks a 5xx the gateway wrote itself with the sentence it wrote, so the access line can say
/// why. A 4xx is the caller's and is not marked.
pub fn mark_gateway_error(
    mut response: hyper::Response<Body>,
    status: Status,
    message: &str,
) -> hyper::Response<Body> {
    if status.is_server_error() {
        response
            .extensions_mut()
            .insert(GatewayDetail(message.to_owned()));
    }
    response
}

/// The origin of a backend URI as the access line writes it (`scheme://authority`), so the lines and
/// bodies name a backend the same way.
fn origin_text(uri: &Uri) -> Option<String> {
    match (uri.scheme_str(), uri.authority()) {
        (Some(scheme), Some(authority)) => Some(format!("{scheme}://{authority}")),
        (_, authority) => authority.map(|value| value.to_string()),
    }
}

/// A transport failure in the two words the access line and the 502 share. `message` is
/// the error's own message, which is all the 502 names. `cause` is the one error beneath it, which only the
/// access line's `error` adds: the access line writes `error.message` and then `cause.message`, and goes no further down.
/// A TLS failure usually arrives as such a wrapper, whose cause is the reason.
pub struct Transport {
    message: String,
    cause: Option<String>,
}

impl Transport {
    pub fn of(error: &(dyn std::error::Error + 'static)) -> Self {
        Self {
            message: error.to_string(),
            cause: error.source().map(|cause| cause.to_string()),
        }
    }

    /// A failure that is already a sentence, with no error beneath it.
    pub fn words(message: String) -> Self {
        Self {
            message,
            cause: None,
        }
    }
}

struct LogContext {
    queue: Arc<Queue>,
    errors: Arc<AtomicUsize>,
    environment: String,
    values: Fields,
    max_bytes: usize,
    keep: usize,
}

pub struct LogIdentity<'a> {
    pub request: &'a HeaderValue,
    pub environment: &'a str,
    pub gateway: &'a str,
    pub instance: &'a str,
    pub client: IpAddr,
}

struct Trace {
    id: String,
    parent: Option<String>,
    span: String,
    flags: String,
}

/// W3C Trace Context on the one hop this gateway is (gateway-qualification, the trace requirements). Made for
/// every request, logged or not: the backend is always handed a `traceparent` naming this hop, so the
/// access line's ids are the ones the backend saw.
/// A header as `Headers.get` reads it: every value of a repeated
/// name, joined with `, `. A repeated `traceparent` is therefore one malformed value, and a
/// repeated `tracestate` is forwarded as the one value the caller sent.
pub(crate) fn joined_header(headers: &HeaderMap, name: &str) -> Option<Vec<u8>> {
    let mut values = headers.get_all(name).iter();
    let mut joined = values.next()?.as_bytes().to_vec();
    for value in values {
        joined.extend_from_slice(b", ");
        joined.extend_from_slice(value.as_bytes());
    }
    Some(joined)
}

/// The bytes of one trace id and one span id, from a block each thread reads at a time: a system call for every
/// request showed in the profile (reports/gateway-capacity.md, 2026-12-23).
fn random_ids() -> Option<[u8; 24]> {
    const IDS: usize = 170;
    thread_local! {
        static BLOCK: std::cell::RefCell<(usize, [u8; 24 * IDS])> = const { std::cell::RefCell::new((IDS, [0; 24 * IDS])) };
    }
    BLOCK.with_borrow_mut(|(used, block)| {
        if *used == IDS {
            SystemRandom::new().fill(block).ok()?;
            *used = 0;
        }
        let ids = block[*used * 24..][..24].try_into().ok();
        *used += 1;
        ids
    })
}

impl Trace {
    fn new(headers: &HeaderMap) -> Option<Self> {
        let incoming = joined_header(headers, "traceparent")
            .and_then(|bytes| String::from_utf8(bytes).ok())
            .and_then(|value| {
                let mut fields = value.trim().split('-');
                let (version, id, parent, flags) = (
                    fields.next()?,
                    fields.next()?,
                    fields.next()?,
                    fields.next()?,
                );
                let hex = |part: &str, len| {
                    part.len() == len
                        && part.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
                };
                (version == "00"
                    && hex(id, 32)
                    && hex(parent, 16)
                    && hex(flags, 2)
                    && id.bytes().any(|b| b != b'0')
                    && parent.bytes().any(|b| b != b'0')
                    && fields.next().is_none())
                .then(|| (id.to_owned(), Some(parent.to_owned()), flags.to_owned()))
            });
        let bytes = random_ids()?;
        let encode = |bytes: &[u8]| {
            const DIGITS: &[u8; 16] = b"0123456789abcdef";
            let mut text = String::with_capacity(bytes.len() * 2);
            for byte in bytes {
                text.push(DIGITS[usize::from(byte >> 4)] as char);
                text.push(DIGITS[usize::from(byte & 15)] as char);
            }
            text
        };
        let (id, parent, flags) =
            incoming.unwrap_or_else(|| (encode(&bytes[..16]), None, "01".into()));
        Some(Self {
            id,
            parent,
            span: encode(&bytes[16..]),
            flags,
        })
    }
}

pub struct Exchange {
    started: Instant,
    input: Option<Arc<Input>>,
    log: Option<LogContext>,
    /// This hop's trace context: continued from the caller's `traceparent` or started here.
    trace: Option<Trace>,
    telemetry: Option<(Arc<Telemetry>, usize, usize)>,
    pub usage: Option<crate::usage::Admission>,
    route: Option<Arc<RouteLog>>,
    capture: bool,
    subscription: String,
    operation: Option<String>,
    application: Option<String>,
    status: Status,
    outcome: Option<&'static str>,
    backend: Option<(Instant, Option<Duration>, Option<Status>)>,
    origin: Option<String>,
    failure: Option<&'static str>,
    /// The sentence the last failed backend attempt, or the timeout, gives the caller (the 502 or 504 detail).
    transport: Option<String>,
    /// The same words as the access line's `error` says them: a transport failure names its backend
    /// as the logged failure does (`... (backend <origin>)`). The 5xx body keeps `transport` alone.
    transport_log: Option<String>,
    /// The sentence of the 5xx the gateway wrote for this request, if it wrote one.
    gateway: Option<String>,
    duration: Duration,
    stream_note: Option<&'static str>,
    /// The access line's note for a refusal by a precondition: `precondition:<check>`.
    precondition_note: Option<String>,
    event_end: Option<Arc<OnceLock<&'static str>>>,
    stream: bool,
    rpc_limit: Option<RpcLimit>,
    server_timing: bool,
}

impl Exchange {
    pub fn new(
        started: Instant,
        telemetry: Option<(Arc<Telemetry>, usize, usize)>,
        server_timing: bool,
    ) -> Self {
        Self {
            started,
            input: None,
            log: None,
            trace: None,
            telemetry,
            usage: None,
            route: None,
            capture: false,
            subscription: String::new(),
            operation: None,
            application: None,
            status: Status::SERVICE_UNAVAILABLE,
            outcome: None,
            backend: None,
            origin: None,
            failure: None,
            transport: None,
            transport_log: None,
            gateway: None,
            duration: Duration::ZERO,
            stream_note: None,
            precondition_note: None,
            event_end: None,
            stream: false,
            rpc_limit: None,
            server_timing,
        }
    }

    /// Continues the caller's trace or starts one, for this request. Called once, before anything that
    /// forwards or logs, so the backend and the access line see the same ids.
    pub fn trace(&mut self, headers: &HeaderMap) {
        self.trace = Trace::new(headers);
    }

    pub fn enable_log(
        &mut self,
        log: &access_log::Log,
        queue: Arc<Queue>,
        request: &hyper::Request<Incoming>,
        id: LogIdentity<'_>,
        limits: (usize, usize),
    ) {
        let (trace_id, span_id, parent_span_id) =
            self.trace.as_ref().map_or((None, None, None), |t| {
                (Some(t.id.clone()), Some(t.span.clone()), t.parent.clone())
            });
        let uri = request.uri();
        let host = request.headers().get(header::HOST);
        let mut values = Fields::new();
        values.set("requestId", id.request.to_str().ok());
        values.set("traceId", trace_id);
        values.set("spanId", span_id);
        values.set("parentSpanId", parent_span_id);
        values.set("environment", id.environment);
        values.set("gateway", id.gateway);
        values.set("instance", id.instance);
        values.set("method", request.method().as_str());
        values.set("path", uri.path());
        values.set("query", access_log::redact_query(uri.query(), None));
        values.set("host", host.and_then(|host| host.to_str().ok()));
        values.set("clientIp", json!(id.client));
        // Only a request the gateway terminated TLS for carries the key-exchange group; a line
        // without the field came in clear, through a front that terminated TLS, or through NGINX.
        if let Some(tls) = request.extensions().get::<crate::edge_tls::DirectTls>() {
            values.set("tls", json!({"kxGroup": tls.0}));
        }
        self.log = Some(LogContext {
            queue,
            errors: log.errors.clone(),
            environment: id.environment.to_owned(),
            values,
            max_bytes: limits.0,
            keep: limits.1,
        });
    }

    /// A failure before any backend was reached, in words: the 502 says it could not reach the backend
    /// (`could not reach the backend: ...`), and the line says the same words.
    pub fn transport_reason(&mut self, text: String) {
        self.transport_log = Some(text.clone());
        self.transport = Some(format!("could not reach the backend: {text}"));
    }

    /// A backend attempt that failed in the transport, as the access line writes it. The 502's
    /// detail and the 5xx body are `could not reach the backend: <message>`. The access line's `error` is the
    /// message, the one cause beneath it, and the backend origin, which the logged failure names too.
    pub fn transport_failed(&mut self, transport: Transport, uri: &Uri) {
        let cause = transport
            .cause
            .map_or_else(String::new, |cause| format!(": {cause}"));
        self.transport_log = Some(match origin_text(uri) {
            Some(origin) => format!("{}{cause} (backend {origin})", transport.message),
            None => format!("{}{cause}", transport.message),
        });
        self.transport = Some(format!(
            "could not reach the backend: {}",
            transport.message
        ));
    }

    /// A breaker refused an origin before any attempt was made. The last refusal is the pool's answer,
    /// in the gateway's sentence and with the origin it names (`lastError`).
    pub fn breaker_refused(&mut self, uri: &Uri) {
        let origin = origin_text(uri);
        self.transport = origin
            .as_ref()
            .map(|origin| format!("the circuit breaker is open for {origin}"));
        self.transport_log = None;
        self.origin = origin;
    }

    /// What the last failed backend attempt said, in words, if it said anything.
    pub fn transport_text(&self) -> Option<&str> {
        self.transport.as_deref()
    }

    /// The `backend` field added to a 502 or 504 once a backend was tried
    /// (gateway-qualification, the 502 and 504 requirements). Null when no backend was reached.
    pub fn backend_extra(&self) -> Value {
        self.origin
            .as_ref()
            .map_or(Value::Null, |origin| json!({ "backend": origin }))
    }

    /// A backend that did not answer within `after`, in the words a transport failure uses.
    pub fn backend_timeout(&mut self, after: Duration) {
        // The 504's sentence is the body; the line's `error` adds the backend it was waiting on.
        let text = format!("the backend did not respond within {}ms", after.as_millis());
        self.transport_log = Some(match self.origin.as_deref() {
            Some(origin) => format!("{text} (backend {origin})"),
            None => text.clone(),
        });
        self.transport = Some(text);
    }

    pub fn request_body(&mut self, body: Incoming) -> RequestBody {
        if (self.telemetry.is_some() || self.log.is_some()) && !body.is_end_stream() {
            self.input = Some(Arc::default());
        }
        RequestBody {
            body,
            observer: self.input.clone(),
        }
    }

    pub fn route(&mut self, route: &Arc<RouteLog>) {
        if self.log.is_none() && self.telemetry.is_none() {
            return;
        }
        self.route = Some(route.clone());
    }

    pub fn inspect_rpc(&mut self, cap: usize, budget: usize, pool: &Arc<Budget>) {
        if self.log.is_some() || self.telemetry.is_some() {
            self.rpc_limit = Some(RpcLimit {
                cap,
                budget,
                pool: pool.clone(),
            });
        }
    }

    pub fn start_capture(&mut self, headers: &HeaderMap) {
        self.capture = self.log.is_some()
            && self
                .route
                .as_ref()
                .and_then(|route| route.capture_until)
                .is_some_and(|until| until > OffsetDateTime::now_utc());
        if self.capture
            && matches!(
                crate::encoding(headers),
                Some(crate::ContentEncoding::Identity)
            )
            && let Some(input) = &self.input
        {
            let _ = input.excerpt.set(Mutex::new(Excerpt::body()));
        }
    }

    /// Whether this exchange is capturing its bodies. A captured body has to be read, so the backend
    /// is asked for identity and a compressed answer is decoded (`mayCarryEncoding`).
    pub fn capturing(&self) -> bool {
        self.capture
    }

    pub fn forwarded_headers(&self, headers: &mut HeaderMap) {
        if self.capture {
            headers.insert(
                header::ACCEPT_ENCODING,
                HeaderValue::from_static("identity"),
            );
        }
        // The gateway always sets this, and deletes a `tracestate` it would not carry; the caller's
        // `traceparent` is replaced, never forwarded, because its parent id names the caller's hop.
        if let Some(trace) = &self.trace {
            let value = format!("00-{}-{}-{}", trace.id, trace.span, trace.flags);
            headers.insert(
                "traceparent",
                HeaderValue::from_str(&value).expect("validated trace context"),
            );
            let state = joined_header(headers, "tracestate");
            headers.remove("tracestate");
            // Vendor data is carried as bytes: a UTF-8 value is forwarded unchanged, and a value
            // that is not visible ASCII must not be dropped on the way through.
            if trace.parent.is_some()
                && let Some(state) = state.and_then(|bytes| {
                    let text = String::from_utf8_lossy(&bytes);
                    let text = text.trim();
                    (!text.is_empty() && text.len() <= 512)
                        .then(|| HeaderValue::from_bytes(text.as_bytes()).ok())
                        .flatten()
                })
            {
                headers.insert("tracestate", state);
            }
        }
    }

    pub fn redact_key(&mut self, uri: &Uri, key: Option<&str>) {
        if let Some(log) = self.log.as_mut()
            && key.is_some()
        {
            log.values
                .set("query", access_log::redact_query(uri.query(), key));
        }
    }

    pub fn subscriber(&mut self, id: &str, application: Option<&str>) {
        if self.log.is_some() || self.telemetry.is_some() {
            self.subscription = id.to_owned();
        }
        if self.log.is_some() {
            self.application = application.map(str::to_owned);
        }
    }

    pub fn operation(&mut self, id: &str) {
        if self.log.is_some() && !id.is_empty() {
            self.operation = Some(id.to_owned());
        }
    }

    pub fn outcome(&mut self, value: &'static str) {
        self.outcome = Some(value);
    }
    /// The check a precondition refused the request by, for the access line's `note`.
    pub fn precondition(&mut self, label: &str) {
        self.precondition_note = Some(format!("precondition:{label}"));
    }
    pub fn failure(&mut self, value: &'static str) {
        self.failure = Some(value);
    }
    pub fn event_stream(&mut self) -> Option<Arc<OnceLock<&'static str>>> {
        self.stream = true;
        if self.log.is_some() || self.telemetry.is_some() {
            self.event_end = Some(Arc::default());
        }
        self.event_end.clone()
    }

    pub fn upstream_attempt(&mut self, uri: &Uri) {
        self.backend
            .get_or_insert_with(|| (Instant::now(), None, None));
        // The origin as the access line writes it (`scheme://authority`), so the lines agree, and so
        // a 502 or 504 body can name the backend whether or not the access log is on.
        self.origin = origin_text(uri);
    }

    /// Whether the backend answered with a status line. A failure after that is the response's, not the
    /// attempt's: it is answered as `failedBody`, not as a transport failure.
    pub fn backend_answered(&self) -> bool {
        self.backend.is_some_and(|(_, _, status)| status.is_some())
    }

    pub fn upstream_status(&mut self, status: Status) {
        if let Some((started, elapsed, code)) = &mut self.backend {
            *elapsed = Some(started.elapsed());
            *code = Some(status);
        }
    }

    pub fn take_websocket(&mut self, response: &mut hyper::Response<Body>) -> Option<Completion> {
        std::mem::replace(self, Self::new(self.started, None, false)).observe(response)
    }

    pub fn observe(mut self, response: &mut hyper::Response<Body>) -> Option<Completion> {
        self.status = response.status();
        self.duration = self.started.elapsed();
        if let Some((start, elapsed, _)) = &mut self.backend
            && elapsed.is_none()
        {
            *elapsed = Some(start.elapsed());
        }
        if let Some(detail) = response.extensions().get::<GatewayDetail>() {
            self.gateway = Some(detail.0.clone());
        }
        if let Some(detail) = response.extensions().get::<ValidationDetail>() {
            self.validation_line(detail);
        }
        if self.server_timing {
            let backend = self.backend.and_then(|(_, elapsed, _)| elapsed);
            let gw = ms(self.duration.saturating_sub(backend.unwrap_or_default()));
            let value = backend.map_or_else(
                || format!("gw;dur={gw:.3}"),
                |time| format!("gw;dur={gw:.3}, backend;dur={:.3}", ms(time)),
            );
            response
                .headers_mut()
                .insert("server-timing", HeaderValue::from_str(&value).unwrap());
        }
        if self.log.is_none() && self.telemetry.is_none() && self.usage.is_none() {
            return None;
        }
        let coding = crate::encoding(response.headers());
        let supported_coding = coding.is_some();
        let capture_response = self.capture && supported_coding;
        let rpc = self.rpc_limit.take().and_then(|limit| {
            let coding = coding?;
            let length = response.body().size_hint().lower();
            if self.outcome.is_some()
                || self.status.as_u16() >= 400
                || self.stream
                || !crate::matches_media(
                    response.headers(),
                    &["application/json", "application/*+json"],
                )
                || length > limit.cap as u64
            {
                return None;
            }
            RpcBody::new(limit, coding)
        });
        let compressed_excerpt =
            coding.filter(|coding| *coding != ContentEncoding::Identity && capture_response);
        let excerpt = if compressed_excerpt.is_some() {
            Some(Excerpt::new(64 << 10))
        } else if capture_response {
            Some(Excerpt::body())
        } else {
            None
        };
        Some(Completion {
            exchange: Some(self),
            excerpt,
            compressed_excerpt,
            rpc,
            bytes: 0,
        })
    }
}

fn ms(duration: Duration) -> f64 {
    duration.as_micros() as f64 / 1000.0
}

impl Exchange {
    /// One `validation.failed` line for a rejection the gateway answered (design section 5.1). It
    /// is written beside the request's own line, not instead of it, and the payload is not in it:
    /// a request body routinely carries personal data, and the findings name where it was wrong.
    /// Sent without waiting; a full queue counts the line as a sink error and the request goes on.
    fn validation_line(&self, detail: &ValidationDetail) {
        let Some(log) = self.log.as_ref() else {
            return;
        };
        let route = self.route.as_deref();
        let value = json!({
            "ts": telemetry::timestamp(OffsetDateTime::now_utc()), "event": "validation.failed",
            "requestId": log.values.get("requestId"), "mode": "blocking", "outcome": "rejected",
            "schema": detail.schema, "resourceId": route.map(|route| &route.id),
            "resourceName": route.and_then(|route| route.name.as_deref()),
            "apiVersion": route.and_then(|route| route.version.as_deref()),
            "rev": route.and_then(|route| route.rev), "revisionId": route.and_then(|route| route.revision_id.as_deref()),
            "environment": log.environment, "operationId": self.operation,
            "subscriptionId": (!self.subscription.is_empty()).then_some(&self.subscription),
            "applicationId": self.application, "errors": detail.issues, "truncated": detail.truncated,
        });
        let line = Line {
            value: Record::Other(value),
            max_bytes: log.max_bytes,
            keep: log.keep,
        };
        if !log.queue.try_send(line) {
            log.errors.fetch_add(1, Relaxed);
        }
    }

    /// The access line's `note`. A stream gives its close reason and a precondition
    /// its check. Every other refusal the gateway wrote itself carries its outcome, as the refusal path does:
    /// the refusal path passes the outcome as the note. A served or proxied answer carries none. An interrupted response
    /// body keeps the note it always had.
    fn note(&self, outcome: &str, error: bool) -> Option<String> {
        const SERVED: [&str; 5] = [
            "ok",
            "cache-hit",
            "stream-closed",
            "rpc-error",
            "upstream-error",
        ];
        self.stream_note
            .map(str::to_owned)
            .or_else(|| self.precondition_note.clone())
            .or_else(|| error.then(|| "response body interrupted".to_owned()))
            .or_else(|| (!SERVED.contains(&outcome)).then(|| outcome.to_owned()))
    }

    fn finish(
        &mut self,
        completed: bool,
        error: bool,
        excerpt: Option<&Excerpt>,
        rpc_error: bool,
        (stream_input, bytes): (usize, usize),
    ) {
        let at = OffsetDateTime::now_utc();
        let outcome = self.outcome.unwrap_or_else(|| {
            if error {
                return "backend-unreachable";
            }
            if !completed {
                return "client-gone";
            }
            if self.stream && self.status.is_success() {
                return "stream-closed";
            }
            if rpc_error {
                return "rpc-error";
            }
            match self.status.as_u16() {
                100..=399 => "ok",
                _ if self
                    .backend
                    .is_some_and(|(_, _, status)| status == Some(self.status)) =>
                {
                    "upstream-error"
                }
                401 | 403 => "bad-credential",
                404 => "no-operation",
                413 => "body-too-large",
                415 => "content-type",
                429 => "rate-limited",
                504 => "backend-timeout",
                502 => "backend-unreachable",
                503 => "validation-unavailable",
                _ => "validation-rejected",
            }
        });
        let (backend, backend_status) =
            self.backend.map_or((None, None), |(_, duration, status)| {
                (duration, status.map(|value| value.as_u16()))
            });
        let route = self.route.as_deref();
        let bytes_in = self
            .input
            .as_ref()
            .map_or(0, |input| input.bytes.load(Relaxed))
            .saturating_add(stream_input);
        if let Some(mut log) = self.log.take() {
            let values = &mut log.values;
            // Why the request failed, in words. Only for a failed request: a retry that succeeded
            // must not leave the first attempt's error on a 200 line.
            let failed = self.status.is_server_error()
                || (!self.status.is_success() && self.failure.is_some());
            let reason = failed
                .then(|| {
                    self.transport_log
                        .clone()
                        .or_else(|| self.gateway.clone())
                        .or_else(|| self.failure.map(str::to_owned))
                })
                .flatten();
            values.set("ts", telemetry::timestamp(at));
            values.set("status", self.status.as_u16());
            values.set("backendStatus", backend_status);
            values.set("outcome", outcome);
            values.set("resourceId", route.map(|route| route.id.as_str()));
            values.set(
                "resourceName",
                route.and_then(|route| route.name.as_deref()),
            );
            values.set(
                "apiVersion",
                route.and_then(|route| route.version.as_deref()),
            );
            values.set("rev", route.and_then(|route| route.rev));
            values.set("operationId", self.operation.as_deref());
            values.set(
                "subscriptionId",
                (!self.subscription.is_empty()).then_some(self.subscription.as_str()),
            );
            values.set("applicationId", self.application.as_deref());
            values.set("durationMs", ms(self.duration));
            values.set("backendMs", backend.map(ms));
            values.set("note", self.note(outcome, error));
            values.set("error", reason);
            // A WebSocket session's closure reason under the key `closeReason`, the key a stream line carries,
            // beside `note`, which holds the same reason.
            if let Some(reason) = self.stream_note {
                values.set("closeReason", reason);
            }
            if let Some(excerpt) = self.input.as_ref().and_then(|body| body.excerpt.get()) {
                let (body, truncated) = excerpt.lock().unwrap().logged();
                values.set("requestBody", body);
                values.set("requestBodyTruncated", truncated);
            }
            // A 5xx the gateway wrote carries its reason here whatever the capture window says: the
            // reason is the gateway's own sentence, not the caller's data (data-plane-gateway).
            let gateway_5xx = self.gateway.is_some() && self.status.is_server_error();
            if let Some(sentence) = gateway_5xx
                .then(|| self.transport.as_ref().or(self.gateway.as_ref()))
                .flatten()
            {
                values.set("responseBody", sentence.as_str());
                values.set("responseBodyTruncated", false);
            } else if let Some(excerpt) = excerpt {
                let (body, truncated) = excerpt.logged();
                values.set("responseBody", body);
                values.set("responseBodyTruncated", truncated);
            }
            log.queue.send(Line {
                value: Record::Request(log.values),
                max_bytes: log.max_bytes,
                keep: log.keep,
            });
        }
        if let Some((report, series, windows)) = self.telemetry.take() {
            report.record(
                telemetry::Sample {
                    key: telemetry::Key {
                        resource_id: route.map_or_else(String::new, |route| route.id.clone()),
                        subscription_id: std::mem::take(&mut self.subscription),
                        outcome,
                        status: self.status.as_u16(),
                    },
                    duration: self.duration,
                    backend,
                    bytes_in,
                    bytes_out: bytes,
                },
                at,
                series,
                windows,
            );
        }
    }
}

impl Drop for Exchange {
    fn drop(&mut self) {
        if self.log.is_some() || self.telemetry.is_some() {
            self.duration = self.started.elapsed();
            self.status = Status::from_u16(499).expect("valid client cancellation status");
            self.outcome = Some("client-gone");
            self.finish(false, false, None, false, (0, 0));
        }
    }
}

pub struct Completion {
    exchange: Option<Exchange>,
    excerpt: Option<Excerpt>,
    compressed_excerpt: Option<ContentEncoding>,
    rpc: Option<RpcBody>,
    bytes: usize,
}

impl Completion {
    fn finish(&mut self, completed: bool, error: bool) {
        if let Some(mut exchange) = self.exchange.take() {
            if let Some(reason) = &exchange.event_end {
                exchange.stream_note =
                    Some(reason.get().copied().unwrap_or(if completed || error {
                        "backend"
                    } else {
                        "client"
                    }));
                exchange.duration = exchange.started.elapsed();
                exchange.outcome = Some("stream-closed");
            }
            let decoded = self.compressed_excerpt.and_then(|coding| {
                self.excerpt
                    .as_ref()
                    .and_then(|excerpt| excerpt.decoded(coding, 8192))
            });
            let excerpt = if self.compressed_excerpt.is_some() {
                decoded.as_ref()
            } else {
                self.excerpt.as_ref()
            };
            let rpc_error = completed && self.rpc.take().is_some_and(RpcBody::has_error);
            exchange.finish(completed, error, excerpt, rpc_error, (0, self.bytes));
        }
    }

    pub fn finish_websocket(mut self, summary: crate::streaming::TunnelSummary) {
        if let Some(mut exchange) = self.exchange.take() {
            exchange.duration = exchange.started.elapsed();
            exchange.outcome = Some("stream-closed");
            exchange.stream_note = Some(summary.reason);
            exchange.finish(
                true,
                false,
                None,
                false,
                (summary.bytes_in, summary.bytes_out),
            );
        }
    }

    pub fn wrap(mut self, body: Body) -> Body {
        if body.is_end_stream() {
            self.finish(true, false);
            body
        } else {
            ObservedBody {
                body,
                completion: self,
            }
            .boxed_unsync()
        }
    }
}

impl Drop for Completion {
    fn drop(&mut self) {
        self.finish(false, false);
    }
}

struct ObservedBody {
    body: Body,
    completion: Completion,
}

impl HttpBody for ObservedBody {
    type Data = Bytes;
    type Error = BoxError;

    fn poll_frame(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
    ) -> Poll<Option<Result<Frame<Bytes>, BoxError>>> {
        let frame = Pin::new(&mut self.body).poll_frame(cx);
        match &frame {
            Poll::Ready(Some(Ok(frame))) => {
                if let Some(data) = frame.data_ref() {
                    self.completion.bytes = self.completion.bytes.saturating_add(data.len());
                    if let Some(excerpt) = &mut self.completion.excerpt {
                        excerpt.extend(data);
                    }
                    if self
                        .completion
                        .rpc
                        .as_mut()
                        .is_some_and(|rpc| !rpc.extend(data))
                    {
                        self.completion.rpc = None;
                    }
                }
                if self.body.is_end_stream() {
                    self.completion.finish(true, false);
                }
            }
            Poll::Ready(Some(Err(_))) => self.completion.finish(false, true),
            Poll::Ready(None) => self.completion.finish(true, false),
            Poll::Pending => {}
        }
        frame
    }

    fn is_end_stream(&self) -> bool {
        self.body.is_end_stream()
    }
    fn size_hint(&self) -> SizeHint {
        self.body.size_hint()
    }
}

struct RpcLimit {
    cap: usize,
    budget: usize,
    pool: Arc<Budget>,
}

struct RpcBody {
    limit: RpcLimit,
    coding: ContentEncoding,
    charge: Charge,
    body: Vec<u8>,
}

impl RpcBody {
    fn new(limit: RpcLimit, coding: ContentEncoding) -> Option<Self> {
        let charge = limit.pool.try_charge(0, limit.budget)?;
        Some(Self {
            limit,
            coding,
            charge,
            body: Vec::new(),
        })
    }

    fn extend(&mut self, data: &[u8]) -> bool {
        let size = self.body.len().saturating_add(data.len());
        if size > self.limit.cap {
            return false;
        }
        let capacity = self.body.capacity();
        if size > capacity {
            let target = size.max(capacity.saturating_mul(2).min(self.limit.cap));
            if !self.charge.grow(target, self.limit.budget)
                || self
                    .body
                    .try_reserve_exact(target - self.body.len())
                    .is_err()
            {
                return false;
            }
        }
        self.body.extend_from_slice(data);
        true
    }

    /// Read as a request body of its size is: a reply near the cap would hold the worker as long.
    fn has_error(self) -> bool {
        crate::parse_aside(self.body.len(), || self.reply_error())
    }

    fn reply_error(&self) -> bool {
        if self.coding == ContentEncoding::Identity {
            return crate::rpc::has_reply_error(&self.body);
        }
        let reserve = self.limit.cap.saturating_add(self.coding.scratch());
        let Some(_decoded) = self.limit.pool.try_charge(reserve, self.limit.budget) else {
            return false;
        };
        self.coding
            .decompress(&self.body, self.limit.cap)
            .is_ok_and(|bytes| crate::rpc::has_reply_error(&bytes))
    }
}
