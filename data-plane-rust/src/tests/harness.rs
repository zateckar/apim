//! The plumbing every gateway test shares. A family file (`tests/<family>.rs`) uses these and
//! nothing else from this module, so the rules a family relies on live in one place:
//!
//! * [`test_gateway`]: the one way a test makes a `Gateway`. A new `Gateway` field is one edit here,
//!   not one in every test that builds the struct by hand.
//! * [`FakeControl`]: a control plane that serves documents phase by phase, answers refusals on
//!   demand, and keeps every poll body it was sent.
//! * [`fixture`]: a document the bun control plane wrote under `src/testdata/`, with its backends
//!   pointed at a local origin and re-sealed (see the placeholder rules on [`FIXTURE_ORIGIN`]).
//! * [`Plane`] and [`Backend`]: a gateway served on a real listener, fed by a fake control plane,
//!   in front of a recording backend. [`call`], [`get`], [`raw`] and [`eventually`] are the ways a
//!   test talks to them.
//! * [`poll_once`] and [`check_poll_report`]: one poll the way the poll loop runs it, and the
//!   recorder that keeps the bun replay honest about what this gateway really sends.

use crate::*;
use hyper::{header::AUTHORIZATION, server::conn::http1};
use sha2::{Digest, Sha256};
use std::{collections::HashMap, convert::Infallible, net::SocketAddr, sync::Mutex, time::Instant};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpStream,
};

/// Keys sorted the way the control plane's canonical JSON sorts them, all the way down.
fn canonical(value: Value) -> Value {
    match value {
        Value::Object(map) => {
            let mut members: Vec<(String, Value)> = map.into_iter().collect();
            members.sort_by(|a, b| a.0.encode_utf16().cmp(b.0.encode_utf16()));
            Value::Object(
                members
                    .into_iter()
                    .map(|(k, v)| (k, canonical(v)))
                    .collect(),
            )
        }
        Value::Array(items) => Value::Array(items.into_iter().map(canonical).collect()),
        other => other,
    }
}

/// A document as a control plane would serve it: canonical, with the digest its content hashes
/// to. The gateway refuses any other since incremental-config, so a fake control plane needs this.
pub(crate) fn sealed(document: Value) -> Value {
    let mut document = document;
    let members = document.as_object_mut().unwrap();
    members.remove("digest");
    members.remove("generatedAt");
    let body = canonical(document);
    let digest = format!(
        "sha256:{:x}",
        crate::digest::sha256(body.to_string().as_bytes())
    );
    let mut document = body;
    document["digest"] = json!(digest);
    canonical(document)
}

/// A gateway serving `snapshot` (if any) with every field at the value the production constructor
/// gives it, except the ones a test asks for. Add a `Gateway` field in one place: here.
pub(crate) fn test_gateway(name: &str) -> TestGateway {
    TestGateway {
        name: name.to_owned(),
        snapshot: None,
        body_buffers: false,
    }
}

pub(crate) struct TestGateway {
    name: String,
    snapshot: Option<Snapshot>,
    body_buffers: bool,
}

impl TestGateway {
    /// Serve this snapshot from the start, as a gateway that already activated it would.
    pub(crate) fn snapshot(mut self, snapshot: Snapshot) -> Self {
        self.snapshot = Some(snapshot);
        self
    }

    /// Give the gateway the body-buffer pool production uses by default.
    pub(crate) fn body_buffers(mut self) -> Self {
        self.body_buffers = true;
        self
    }

    pub(crate) fn build(self) -> Gateway {
        Gateway {
            active: ArcSwapOption::new(self.snapshot.map(Arc::new)),
            bytes: Arc::default(),
            body_buffers: self
                .body_buffers
                .then(|| Arc::new(body_buffer::Pool::default())),
            gzip_direct_output: false,
            write_stall: Duration::from_secs(30),
            in_flight: Arc::default(),
            peak_in_flight: AtomicUsize::new(0),
            poll: Arc::default(),
            requests_total: AtomicUsize::new(0),
            served: AtomicUsize::new(0),
            id: AtomicUsize::new(0),
            run_id: self.name.clone(),
            name: self.name,
            log: None,
            telemetry: Arc::default(),
            client: client(),
            optimized: true,
            require_full_coverage: true,
            trusted_proxies: Vec::new(),
            unix_ingress: false,
            cert_headers: CertificateHeaders::default(),
            identity: IdentityTransport::new(None),
            counters: Arc::default(),
            streams: Arc::default(),
            stream_access: watch::channel(crate::streaming::Access::default()).0,
            serving_from_cache: AtomicBool::new(false),
            failures: std::array::from_fn(|_| AtomicUsize::new(0)),
            warning: Arc::default(),
            key_exchange: Arc::new(crate::key_exchange::Handshakes::new()),
        }
    }

    pub(crate) fn build_arc(self) -> Arc<Gateway> {
        Arc::new(self.build())
    }
}

/// The authorization header every fake control plane expects, and every test control client sends.
pub(crate) const CONTROL_AUTH: &str = "Bearer fixture-control";

/// A control plane for one gateway test. It serves `phases` in order (the test moves between them
/// with [`FakeControl::serve`]), answers every poll with a refusal while one is set, and keeps each
/// poll body it received so an assertion can read what the gateway reported.
pub(crate) struct FakeControl {
    pub(crate) url: String,
    state: Arc<Mutex<FakeState>>,
    server: tokio::task::JoinHandle<()>,
}

#[derive(Default)]
struct FakeState {
    phases: Vec<Value>,
    phase: usize,
    refusal: Option<(u16, String, String)>,
    polls: Vec<Value>,
    /// Bundles served at `GET /api/gateway/artifacts/<digest>`, by digest. See `serve_artifact`.
    artifacts: HashMap<String, Bytes>,
    /// Client identities served at `GET /api/gateway/certificates/<id>`, by id. See `serve_certificates`.
    certificates: HashMap<String, Bytes>,
    /// The fleet quota aggregates every reply carries (`quotaAggregates`), set by
    /// [`FakeControl::serve_aggregates`].
    aggregates: Vec<Value>,
    /// The delta answered to an instance that holds its `base` and asks for one (see
    /// [`FakeControl::serve_delta`]).
    delta: Option<Value>,
    /// The status every artifact and certificate fetch answers with, when set (see `refuse_assets`).
    asset_refusal: Option<u16>,
}

impl FakeControl {
    /// `phases` are sealed documents ([`sealed`] or [`fixture`]). The first one is served until the
    /// test says otherwise.
    pub(crate) async fn start(phases: Vec<Value>) -> Self {
        let state = Arc::new(Mutex::new(FakeState {
            phases,
            ..FakeState::default()
        }));
        let (address, server) = local_http({
            let state = state.clone();
            move |request: Request<Incoming>, _| {
                let state = state.clone();
                async move { answer(&state, request).await }
            }
        })
        .await;
        Self {
            url: format!("http://{address}"),
            state,
            server,
        }
    }

    /// Serve phase `phase` from the next poll on.
    pub(crate) fn serve(&self, phase: usize) {
        self.state.lock().unwrap().phase = phase;
    }

    /// Answer every poll with this status, content type and body until [`FakeControl::resume`].
    /// A wire-version refusal is a `400` with the control plane's own body (`testdata/migration_
    /// refusal.json`); `304`, `401` and `403` are the other answers the gateway must survive.
    pub(crate) fn refuse(&self, status: u16, content_type: &str, body: &str) {
        self.state.lock().unwrap().refusal =
            Some((status, content_type.to_owned(), body.to_owned()));
    }

    pub(crate) fn resume(&self) {
        self.state.lock().unwrap().refusal = None;
    }

    /// Every poll body received so far, oldest first, as the gateway sent it.
    pub(crate) fn polls(&self) -> Vec<Value> {
        self.state.lock().unwrap().polls.clone()
    }

    /// A control client for this plane, authenticated as the gateway would be.
    pub(crate) fn control(&self, name: &str) -> Control {
        Control::new(
            self.url.clone(),
            HeaderValue::from_static(CONTROL_AUTH),
            name.to_owned(),
            name.to_owned(),
            ControlClient::Http(client()),
        )
    }
}

impl Drop for FakeControl {
    fn drop(&mut self) {
        self.server.abort();
    }
}

async fn answer(state: &Mutex<FakeState>, request: Request<Incoming>) -> Response<Body> {
    if request
        .headers()
        .get(AUTHORIZATION)
        .map(HeaderValue::as_bytes)
        != Some(CONTROL_AUTH.as_bytes())
    {
        return response(Status::UNAUTHORIZED, "application/json", "{}".into());
    }
    if let Some(digest) = request.uri().path().strip_prefix("/api/gateway/artifacts/") {
        let state = state.lock().unwrap();
        if let Some(status) = state.asset_refusal {
            return response(
                Status::from_u16(status).unwrap(),
                "application/json",
                "{}".into(),
            );
        }
        return match state.artifacts.get(digest) {
            Some(bytes) => response(Status::OK, "application/json", bytes.clone()),
            None => response(Status::NOT_FOUND, "application/json", "{}".into()),
        };
    }
    if let Some(id) = request
        .uri()
        .path()
        .strip_prefix("/api/gateway/certificates/")
    {
        let state = state.lock().unwrap();
        if let Some(status) = state.asset_refusal {
            return response(
                Status::from_u16(status).unwrap(),
                "application/json",
                "{}".into(),
            );
        }
        return match state.certificates.get(id) {
            Some(bytes) => response(Status::OK, "application/json", bytes.clone()),
            None => response(Status::NOT_FOUND, "application/json", "{}".into()),
        };
    }
    if request.uri().path() != "/api/gateway/poll" {
        return response(Status::NOT_FOUND, "application/json", "{}".into());
    }
    let raw = collect(&mut request.into_body(), 8 << 20, true)
        .await
        .expect("a poll body");
    let poll: Value = serde_json::from_slice(&raw).expect("a poll body is JSON");
    let mut state = state.lock().unwrap();
    state.polls.push(poll.clone());
    if let Some((status, content_type, body)) = &state.refusal {
        // Built by hand: `response` takes a `'static` media type, and a refusal's is the test's own.
        let mut refused = Response::new(full(body.clone().into()));
        *refused.status_mut() = Status::from_u16(*status).expect("a status the test chose");
        refused.headers_mut().insert(
            hyper::header::CONTENT_TYPE,
            HeaderValue::from_str(content_type).expect("a media type the test chose"),
        );
        return refused;
    }
    let document = state.phases[state.phase].clone();
    // The gateway applies aggregates before it looks at the document, so an unchanged reply carries them too.
    let aggregates = state.aggregates.clone();
    // The report's sequence is acknowledged as the control plane does (`quotaAck`): applied here, and
    // every answer says so. Null when the poll carried no report, which the gateway reads as none.
    let quota_ack = poll["quota"]["seq"].clone();
    // A delta, to an instance that holds the document it is a difference from and asks for one.
    if let Some(delta) = state.delta.clone()
        && poll["instance"]["acceptsDelta"] == true
        && poll["instance"]["activeDigest"] == delta["base"]
    {
        return response(
            Status::OK,
            "application/json",
            json!({"wireVersion": 8, "delta": delta, "quotaAggregates": aggregates, "quotaAck": quota_ack,"usageAck":poll["usage"]["seq"],"usageCheck":7})
                .to_string()
                .into(),
        );
    }
    if poll["instance"]["activeDigest"] == document["digest"] {
        return response(
            Status::OK,
            "application/json",
            json!({"wireVersion": 8, "unchanged": true, "quotaAggregates": aggregates, "quotaAck": quota_ack,"usageAck":poll["usage"]["seq"],"usageCheck":7})
                .to_string()
                .into(),
        );
    }
    response(
        Status::OK,
        "application/json",
        json!({"wireVersion": 8, "config": document, "quotaAggregates": aggregates, "quotaAck": quota_ack,"usageAck":poll["usage"]["seq"],"usageCheck":7})
            .to_string()
            .into(),
    )
}

/// The origin a bun fixture writes for every backend. Substituted with the test's own origin when
/// the fixture is loaded, because only the port of the local origin is not known until it binds.
///
/// Rules, so a fixture stays the control plane's output apart from this substitution:
/// * `127.0.0.1` is written, not `localhost` — the control plane's self-egress rule denies
///   `localhost` on every port, so a fixture written with it would never have been valid.
/// * Port `1` is reserved for this. A substitution matches `http://127.0.0.1:1` only where the next
///   character is not a digit, so `:10` or `:1234` in a fixture are left alone.
/// * [`FIXTURE_DEAD`] is the same for a backend that must be unreachable; it is left as written.
pub(crate) const FIXTURE_ORIGIN: &str = "http://127.0.0.1:1";

/// A backend nothing listens on, for a route the test expects to fail to connect (502).
pub(crate) const FIXTURE_DEAD: &str = "http://127.0.0.1:2";

/// Loads a document the bun control plane wrote: [`FIXTURE_ORIGIN`] becomes `origin`, and the
/// document is re-sealed, so its digest is the one its new content hashes to.
pub(crate) fn fixture(text: &str, origin: SocketAddr) -> Value {
    let text = replace_origin(text, FIXTURE_ORIGIN, &format!("http://{origin}"));
    sealed(serde_json::from_str(&text).expect("a fixture is JSON"))
}

fn replace_origin(text: &str, placeholder: &str, replacement: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(at) = rest.find(placeholder) {
        let end = at + placeholder.len();
        out.push_str(&rest[..at]);
        if rest[end..].starts_with(|c: char| c.is_ascii_digit()) {
            out.push_str(placeholder);
        } else {
            out.push_str(replacement);
        }
        rest = &rest[end..];
    }
    out.push_str(rest);
    out
}

/// The subscription key a fixture names for an API. A bun producer writes the hash of this string,
/// so a Rust test presents exactly this string and is authorised by the document.
pub(crate) fn fixture_key(api: &str) -> String {
    format!("sk_dev_fixture_{api}")
}

/// One poll, the way the poll loop runs it: a document that verifies is activated and `Ok(true)`
/// is returned; anything else leaves the serving table alone and returns `Ok(false)` or the error.
pub(crate) async fn poll_once(
    gateway: &Gateway,
    control: &mut Control,
) -> Result<bool, ControlError> {
    let digest = gateway
        .active
        .load_full()
        .map(|snapshot| snapshot.digest.clone())
        .unwrap_or_default();
    match control
        .poll(&digest, gateway.requests_total.load(Relaxed), None)
        .await?
    {
        Some(snapshot) => {
            gateway.activate(snapshot, false);
            Ok(true)
        }
        None => Ok(false),
    }
}

/// Records a poll body the gateway sent, normalised, as `src/testdata/<name>.json`. With
/// `UPDATE_FIXTURES=1` the file is written; otherwise the body must be what the file already holds,
/// byte for byte. The bun side replays the file through `poll()` (`test/data-plane.test.ts`).
pub(crate) fn check_poll_report(name: &str, body: &Value) {
    let mut body = body.clone();
    normalise_poll(&mut body);
    let text = format!("{}\n", serde_json::to_string_pretty(&body).unwrap());
    let path = format!("{}/src/testdata/{name}.json", env!("CARGO_MANIFEST_DIR"));
    if std::env::var("UPDATE_FIXTURES").as_deref() == Ok("1") {
        std::fs::write(&path, &text).unwrap();
    }
    let written = std::fs::read_to_string(&path)
        .unwrap_or_else(|error| panic!("{path}: {error}; run UPDATE_FIXTURES=1 cargo test"));
    assert!(
        written == text,
        "{path} is out of date: run UPDATE_FIXTURES=1 cargo test to rewrite it"
    );
}

/// What differs from run to run and carries no information the control plane acts on: when the
/// instance started, its process counters, and the run identifier.
fn normalise_poll(body: &mut Value) {
    let instance = &mut body["instance"];
    instance["startedAt"] = json!("1970-01-01T00:00:00.000Z");
    instance["process"] = json!({"rssBytes": 1, "cpuUserMs": 1, "cpuSystemMs": 1, "uptimeSec": 1});
    instance["runId"] = json!("fixture-run");
}

/// A local HTTP origin answering `handler`, on an ephemeral port: the backend, or a control plane.
pub(crate) async fn local_http<F, Fut>(handler: F) -> (SocketAddr, tokio::task::JoinHandle<()>)
where
    F: Fn(Request<Incoming>, SocketAddr) -> Fut + Clone + Send + 'static,
    Fut: Future<Output = Response<Body>> + Send + 'static,
{
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        while let Ok((socket, peer)) = listener.accept().await {
            let handler = handler.clone();
            tokio::spawn(async move {
                let service = hyper::service::service_fn(move |request| {
                    let reply = handler(request, peer);
                    async { Ok::<_, Infallible>(reply.await) }
                });
                let _ = http1::Builder::new()
                    .serve_connection(TokioIo::new(socket), service)
                    .await;
            });
        }
    });
    (address, server)
}

/// A request to a gateway under test, with a caller-supplied key and a credential the gateway must
/// never forward.
pub(crate) async fn send(
    client: &Client,
    address: SocketAddr,
    method: &str,
    path: &str,
    key: Option<&str>,
    body: &'static str,
) -> Response<Incoming> {
    let mut request = Request::builder()
        .method(method)
        .uri(format!("http://{address}{path}"))
        .header("authorization", "Bearer must-stay-at-gateway")
        .header("x-order", "client");
    if let Some(key) = key {
        request = request.header("x-subscription-key", key);
    }
    if !body.is_empty() {
        request = request.header("content-type", "application/json");
    }
    client
        .request(
            request
                .body(full(Bytes::from_static(body.as_bytes())))
                .unwrap(),
        )
        .await
        .unwrap()
}

/// What a backend received, as the gateway sent it.
#[derive(Clone)]
pub(crate) struct Seen {
    pub(crate) method: String,
    /// The path and query as the backend saw them.
    pub(crate) target: String,
    pub(crate) headers: HeaderMap,
    pub(crate) body: Bytes,
}

impl Seen {
    pub(crate) fn header(&self, name: &str) -> Option<&str> {
        self.headers.get(name).and_then(|value| value.to_str().ok())
    }
}

/// How a test backend answers one request: after `delay`, with this status, content type and body.
pub(crate) type Reply = (Duration, Status, &'static str, Bytes);

/// A backend that records every request and answers what its `answer` says.
pub(crate) struct Backend {
    pub(crate) addr: SocketAddr,
    seen: Arc<Mutex<Vec<Seen>>>,
    _server: tokio::task::JoinHandle<()>,
}

impl Backend {
    pub(crate) async fn start(answer: impl Fn(&Seen) -> Reply + Clone + Send + 'static) -> Self {
        let seen = Arc::new(Mutex::new(Vec::new()));
        let (addr, server) = local_http({
            let seen = seen.clone();
            move |request: Request<Incoming>, _| {
                let (seen, answer) = (seen.clone(), answer.clone());
                async move {
                    let (parts, mut incoming) = request.into_parts();
                    let body = collect(&mut incoming, 8 << 20, true)
                        .await
                        .unwrap_or_default();
                    let target = parts
                        .uri
                        .path_and_query()
                        .map_or("/", |value| value.as_str())
                        .to_owned();
                    let entry = Seen {
                        method: parts.method.to_string(),
                        target,
                        headers: parts.headers,
                        body,
                    };
                    seen.lock().unwrap().push(entry.clone());
                    let (delay, status, content_type, body) = answer(&entry);
                    tokio::time::sleep(delay).await;
                    response(status, content_type, body)
                }
            }
        })
        .await;
        Self {
            addr,
            seen,
            _server: server,
        }
    }

    /// A backend that answers 200 with what it saw, immediately.
    pub(crate) async fn echo() -> Self {
        Self::start(|seen| {
            (
                Duration::ZERO,
                Status::OK,
                "application/json",
                json!({"saw": seen.target}).to_string().into(),
            )
        })
        .await
    }

    pub(crate) fn requests(&self) -> Vec<Seen> {
        self.seen.lock().unwrap().clone()
    }
}

/// One answer from the gateway, read to the end.
pub(crate) struct Answer {
    pub(crate) status: Status,
    pub(crate) headers: HeaderMap,
    pub(crate) body: Bytes,
}

impl Answer {
    pub(crate) fn json(&self) -> Value {
        serde_json::from_slice(&self.body).expect("a JSON answer")
    }

    pub(crate) fn header(&self, name: &str) -> Option<&str> {
        self.headers.get(name).and_then(|value| value.to_str().ok())
    }
}

/// A caller's request, through the real gateway listener.
pub(crate) async fn call(
    address: SocketAddr,
    method: &str,
    path: &str,
    headers: &[(&str, &str)],
    body: &str,
) -> Answer {
    let mut request = Request::builder()
        .method(method)
        .uri(format!("http://{address}{path}"));
    for (name, value) in headers {
        request = request.header(*name, *value);
    }
    let mut reply = client()
        .request(
            request
                .body(full(Bytes::copy_from_slice(body.as_bytes())))
                .unwrap(),
        )
        .await
        .unwrap();
    let status = reply.status();
    let headers = reply.headers().clone();
    let body = collect(reply.body_mut(), 8 << 20, true).await.unwrap();
    Answer {
        status,
        headers,
        body,
    }
}

/// A `GET` through the domain every fixture API is published under (`underDomain`, test/helpers.ts).
pub(crate) const PREFIX: &str = "/it/solution";

pub(crate) fn at(path: &str) -> String {
    format!("{PREFIX}{path}")
}

/// A `GET` of `path`, which is taken relative to the fixture domain.
pub(crate) async fn get(address: SocketAddr, path: &str, headers: &[(&str, &str)]) -> Answer {
    call(address, "GET", &at(path), headers, "").await
}

/// Serves `gateway` on a real listener, as the production accept loop does for one peer.
pub(crate) async fn listen(gateway: Arc<Gateway>) -> (SocketAddr, tokio::task::JoinHandle<()>) {
    local_http(move |request, peer| {
        let gateway = gateway.clone();
        async move { gateway.handle(request, IngressPeer::Tcp(peer.ip())).await }
    })
    .await
}

/// Serves `gateway` over HTTP/1.x with the production per-connection path, which is what answers a
/// probe that sends no `Host` header.
pub(crate) async fn listen_http1(gateway: Arc<Gateway>) -> SocketAddr {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    // The sender stays alive with the accept loop: dropping it reads as a shutdown to every peer.
    let (stop, shutdown) = watch::channel(false);
    tokio::spawn(async move {
        let _stop = stop;
        while let Ok((socket, peer)) = listener.accept().await {
            tokio::spawn(serve_peer(
                gateway.clone(),
                socket,
                IngressPeer::Tcp(peer.ip()),
                shutdown.clone(),
                IngressProtocol::Http1,
                None,
            ));
        }
    });
    address
}

/// Writes raw bytes to the gateway in pieces and reads the answer to the end of the connection.
pub(crate) async fn raw(address: SocketAddr, pieces: &[&[u8]]) -> Vec<u8> {
    let mut socket = TcpStream::connect(address).await.unwrap();
    for piece in pieces {
        socket.write_all(piece).await.unwrap();
    }
    let mut answer = Vec::new();
    socket.read_to_end(&mut answer).await.unwrap();
    answer
}

/// The status code of a raw HTTP/1.x answer.
pub(crate) fn status_of(answer: &[u8]) -> u16 {
    String::from_utf8_lossy(answer)
        .split(' ')
        .nth(1)
        .and_then(|code| code.parse().ok())
        .expect("a status line")
}

/// One chunk of a chunked request body, framed.
pub(crate) fn chunk(data: &[u8]) -> Vec<u8> {
    let mut framed = format!("{:x}\r\n", data.len()).into_bytes();
    framed.extend_from_slice(data);
    framed.extend_from_slice(b"\r\n");
    framed
}

/// Waits until `ready` answers true, or fails the test after three seconds.
pub(crate) async fn eventually(mut ready: impl AsyncFnMut() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(3);
    while !ready().await {
        assert!(
            Instant::now() < deadline,
            "the condition did not hold within 3 s"
        );
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

/// A gateway for one test, served on a real listener and fed by a fake control plane whose phases
/// are `texts` (fixtures, loaded against `backend`). Polled by hand with [`Plane::poll`], or handed
/// to the real poll loop with [`Plane::take_control`].
pub(crate) struct Plane {
    pub(crate) gateway: Arc<Gateway>,
    control: Option<Control>,
    pub(crate) fake: FakeControl,
    pub(crate) address: SocketAddr,
    /// The sealed document of each phase, as served.
    pub(crate) documents: Vec<Value>,
    _listener: tokio::task::JoinHandle<()>,
}

impl Plane {
    pub(crate) async fn start(texts: &[&str], backend: SocketAddr) -> Self {
        let documents: Vec<Value> = texts.iter().map(|text| fixture(text, backend)).collect();
        let fake = FakeControl::start(documents.clone()).await;
        let gateway = test_gateway("data-plane").build_arc();
        // One poll status shared by the poll and `/healthz`, as `main` wires them.
        // The subscriber counters too, so the poll reports this gateway's deltas and applies its aggregates.
        let control = fake
            .control("data-plane")
            .with_status(gateway.poll.clone())
            .with_counters(gateway.counters.clone());
        let (address, listener) = listen(gateway.clone()).await;
        Self {
            gateway,
            control: Some(control),
            fake,
            address,
            documents,
            _listener: listener,
        }
    }

    /// Sends the telemetry report with every poll from now on, as production does: what a test of the
    /// report's own fields needs, and what the fixture-checked polls do not carry.
    pub(crate) fn reporting_telemetry(mut self) -> Self {
        let control = self.control.take().expect("this plane polls by hand");
        self.control = Some(
            control.with_telemetry(self.gateway.telemetry.clone(), self.gateway.warning.clone()),
        );
        self
    }

    /// One poll, as the poll loop makes it.
    pub(crate) async fn poll(&mut self) -> Result<bool, ControlError> {
        let control = self.control.as_mut().expect("this plane polls by hand");
        poll_once(&self.gateway, control).await
    }

    /// The digest the fixture `phase` carries, as the gateway must report it once it serves it.
    pub(crate) fn digest(&self, phase: usize) -> &str {
        self.documents[phase]["digest"].as_str().unwrap()
    }

    /// The control client, for handing to the real poll loop.
    pub(crate) fn take_control(&mut self) -> Control {
        self.control.take().expect("a control client to hand over")
    }

    pub(crate) async fn get(&self, path: &str, headers: &[(&str, &str)]) -> Answer {
        get(self.address, path, headers).await
    }

    pub(crate) async fn health(&self) -> Value {
        // Not `get`: that prefixes the fixture domain, and `/healthz` is answered at the root.
        call(self.address, "GET", "/healthz", &[], "").await.json()
    }
}

// --------------------------------------------------------------------------------------------------
// Streams, gated origins and pools: the helpers the streaming, concurrency, backends and shutdown
// families share. Appended here so the families do not edit the same lines.

use futures_util::{SinkExt, StreamExt, stream::poll_fn};
use http_body_util::{BodyExt, StreamBody};
use hyper::{body::Frame, body::Incoming, upgrade};
use hyper_util::rt::TokioIo;
use std::{
    collections::VecDeque,
    sync::atomic::{AtomicUsize, Ordering},
    time::Duration as StdDuration,
};
use time::OffsetDateTime;
use tokio::sync::{mpsc, watch};
use tokio_tungstenite::{
    WebSocketStream,
    tungstenite::{Message, handshake::derive_accept_key, protocol::Role},
};

/// Rewrites a fixture whose pools name several local origins. Each `placeholder` is a URL the bun
/// producer wrote (for example `http://127.0.0.1:1/a`), and is replaced by the origin it is paired
/// with; the rest of the document is re-sealed as [`fixture`] does.
pub(crate) fn fixture_origins(text: &str, origins: &[(&str, SocketAddr)]) -> Value {
    let mut text = text.to_owned();
    for (placeholder, origin) in origins {
        // The closing quote is part of the match, so `:1/a` cannot also rewrite `:1/ab`.
        text = text.replace(&format!("{placeholder}\""), &format!("http://{origin}\""));
    }
    sealed(serde_json::from_str(&text).expect("a fixture is JSON"))
}

/// A plane over documents the caller has already loaded (see [`fixture_origins`]); [`Plane::start`]
/// is this with every origin the same.
pub(crate) async fn plane_of(documents: Vec<Value>) -> Plane {
    let fake = FakeControl::start(documents.clone()).await;
    let gateway = test_gateway("data-plane").build_arc();
    let control = fake.control("data-plane").with_status(gateway.poll.clone());
    let (address, listener) = listen(gateway.clone()).await;
    Plane {
        gateway,
        control: Some(control),
        fake,
        address,
        documents,
        _listener: listener,
    }
}

/// The writing end of a streamed body: each `send` is one chunk, `fail` breaks the stream, and
/// dropping the feed ends it cleanly.
pub(crate) struct Feed(mpsc::UnboundedSender<Result<Frame<Bytes>, BoxError>>);

impl Feed {
    pub(crate) fn send(&self, text: &str) {
        let _ = self
            .0
            .send(Ok(Frame::data(Bytes::copy_from_slice(text.as_bytes()))));
    }

    pub(crate) fn fail(&self) {
        let _ = self.0.send(Err("the origin stopped mid-stream".into()));
    }
}

/// A response body a test writes by hand, with the feed that writes it.
pub(crate) fn feed() -> (Feed, Body) {
    let (sender, mut receiver) = mpsc::unbounded_channel::<Result<Frame<Bytes>, BoxError>>();
    let stream = poll_fn(move |cx| receiver.poll_recv(cx));
    (Feed(sender), StreamBody::new(stream).boxed_unsync())
}

/// What a [`ScriptedOrigin`] answers to one request.
pub(crate) enum Scripted {
    /// A fixed answer: status, content type and body.
    Fixed(Status, &'static str, Bytes),
    /// A streamed answer with this content type; the body is written by its [`Feed`].
    Stream(&'static str, Body),
}

/// An origin that answers its requests in the order of `script`, and counts them. Once the script
/// is spent it answers 500, so an extra request is a visible failure rather than a hang.
pub(crate) struct ScriptedOrigin {
    pub(crate) addr: SocketAddr,
    calls: Arc<AtomicUsize>,
    _server: tokio::task::JoinHandle<()>,
}

impl ScriptedOrigin {
    pub(crate) async fn start(script: Vec<Scripted>) -> Self {
        let script = Arc::new(Mutex::new(VecDeque::from(script)));
        let calls = Arc::new(AtomicUsize::new(0));
        let (addr, server) = local_http({
            let (script, calls) = (script.clone(), calls.clone());
            move |request: Request<Incoming>, _| {
                let (script, calls) = (script.clone(), calls.clone());
                async move {
                    let mut body = request.into_body();
                    let _ = collect(&mut body, 8 << 20, true).await;
                    calls.fetch_add(1, Ordering::Relaxed);
                    // The guard is a temporary of this statement, so it is not held across an await.
                    let next = script.lock().unwrap().pop_front();
                    match next {
                        Some(Scripted::Stream(media, stream)) => {
                            let mut reply = Response::new(stream);
                            reply.headers_mut().insert(
                                hyper::header::CONTENT_TYPE,
                                HeaderValue::from_static(media),
                            );
                            reply
                        }
                        Some(Scripted::Fixed(status, media, bytes)) => {
                            response(status, media, bytes)
                        }
                        None => response(
                            Status::INTERNAL_SERVER_ERROR,
                            "text/plain",
                            Bytes::from_static(b"script spent"),
                        ),
                    }
                }
            }
        })
        .await;
        Self {
            addr,
            calls,
            _server: server,
        }
    }

    pub(crate) fn calls(&self) -> usize {
        self.calls.load(Ordering::Relaxed)
    }
}

/// An origin that answers `/fast` at once and holds every other request until `gate` is set to
/// true, so a test keeps requests in flight for as long as it needs and releases them on purpose.
pub(crate) struct GatedOrigin {
    pub(crate) addr: SocketAddr,
    /// Requests that reached the origin, held or answered.
    pub(crate) seen: Arc<AtomicUsize>,
    _server: tokio::task::JoinHandle<()>,
}

pub(crate) async fn gated_origin(gate: watch::Receiver<bool>) -> GatedOrigin {
    let seen = Arc::new(AtomicUsize::new(0));
    let (addr, server) = local_http({
        let seen = seen.clone();
        move |request: Request<Incoming>, _| {
            let (mut gate, seen) = (gate.clone(), seen.clone());
            async move {
                seen.fetch_add(1, Ordering::Relaxed);
                let fast = request.uri().path().contains("/fast");
                if !fast {
                    let _ = gate.wait_for(|open| *open).await;
                }
                let answer = if fast {
                    json!({"fast": true})
                } else {
                    json!({"slow": true})
                };
                response(Status::OK, "application/json", answer.to_string().into())
            }
        }
    })
    .await;
    GatedOrigin {
        addr,
        seen,
        _server: server,
    }
}

/// A WebSocket origin: it accepts HTTP/1.1 upgrades, echoes each text message with an `echo:`
/// prefix, and records every upgrade request's headers and every message it received. With a
/// `stall` gate, it holds each upgrade until the gate is set to true.
pub(crate) struct WsOrigin {
    pub(crate) addr: SocketAddr,
    pub(crate) upgrades: Arc<Mutex<Vec<HeaderMap>>>,
    pub(crate) received: Arc<Mutex<Vec<String>>>,
    _server: tokio::task::JoinHandle<()>,
}

pub(crate) async fn ws_origin(stall: Option<watch::Receiver<bool>>) -> WsOrigin {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let upgrades = Arc::new(Mutex::new(Vec::new()));
    let received = Arc::new(Mutex::new(Vec::new()));
    let server = tokio::spawn({
        let (upgrades, received) = (upgrades.clone(), received.clone());
        async move {
            while let Ok((socket, _)) = listener.accept().await {
                let (upgrades, received, stall) =
                    (upgrades.clone(), received.clone(), stall.clone());
                tokio::spawn(async move {
                    let service = hyper::service::service_fn(move |request: Request<Incoming>| {
                        let (upgrades, received, stall) =
                            (upgrades.clone(), received.clone(), stall.clone());
                        async move {
                            Ok::<_, Infallible>(ws_answer(request, upgrades, received, stall).await)
                        }
                    });
                    let _ = http1::Builder::new()
                        .serve_connection(TokioIo::new(socket), service)
                        .with_upgrades()
                        .await;
                });
            }
        }
    });
    WsOrigin {
        addr,
        upgrades,
        received,
        _server: server,
    }
}

async fn ws_answer(
    request: Request<Incoming>,
    upgrades: Arc<Mutex<Vec<HeaderMap>>>,
    received: Arc<Mutex<Vec<String>>>,
    stall: Option<watch::Receiver<bool>>,
) -> Response<Body> {
    upgrades.lock().unwrap().push(request.headers().clone());
    let Some(key) = request.headers().get("sec-websocket-key").cloned() else {
        return response(Status::BAD_REQUEST, "text/plain", Bytes::new());
    };
    if let Some(mut gate) = stall {
        let _ = gate.wait_for(|open| *open).await;
    }
    let accept = derive_accept_key(key.as_bytes());
    let on_upgrade = upgrade::on(request);
    tokio::spawn(async move {
        let Ok(upgraded) = on_upgrade.await else {
            return;
        };
        let mut socket =
            WebSocketStream::from_raw_socket(TokioIo::new(upgraded), Role::Server, None).await;
        while let Some(Ok(message)) = socket.next().await {
            if let Message::Text(text) = message {
                received.lock().unwrap().push(text.to_string());
                if socket
                    .send(Message::Text(format!("echo:{text}").into()))
                    .await
                    .is_err()
                {
                    break;
                }
            }
        }
    });
    let mut reply = Response::new(full(Bytes::new()));
    *reply.status_mut() = Status::SWITCHING_PROTOCOLS;
    reply.headers_mut().insert(
        hyper::header::UPGRADE,
        HeaderValue::from_static("websocket"),
    );
    reply.headers_mut().insert(
        hyper::header::CONNECTION,
        HeaderValue::from_static("upgrade"),
    );
    reply.headers_mut().insert(
        "sec-websocket-accept",
        HeaderValue::from_str(&accept).expect("an accept key is a header value"),
    );
    reply
}

/// A WebSocket client through the gateway. A refused upgrade is the `Err`, with the answer inside.
pub(crate) async fn ws_connect(
    address: SocketAddr,
    path: &str,
) -> Result<WebSocketStream<TcpStream>, tokio_tungstenite::tungstenite::Error> {
    let socket = TcpStream::connect(address).await.unwrap();
    let (stream, _) =
        tokio_tungstenite::client_async(format!("ws://{address}{path}"), socket).await?;
    Ok(stream)
}

/// A request whose answer is read as it arrives: the body comes back unread.
pub(crate) async fn open(
    address: SocketAddr,
    path: &str,
    headers: &[(&str, &str)],
) -> Response<Incoming> {
    let mut request = Request::builder()
        .method("GET")
        .uri(format!("http://{address}{path}"));
    for (name, value) in headers {
        request = request.header(*name, *value);
    }
    client()
        .request(request.body(full(Bytes::new())).unwrap())
        .await
        .unwrap()
}

/// One step of a streamed answer, as a test reads it.
#[derive(Debug, PartialEq)]
pub(crate) enum Chunk {
    Data(String),
    End,
    Broken,
}

/// The next chunk of a streamed answer. Waits up to three seconds, then fails the test.
pub(crate) async fn chunk_of(body: &mut Incoming) -> Chunk {
    match tokio::time::timeout(StdDuration::from_secs(3), body.frame()).await {
        Err(_) => panic!("no chunk within 3 s"),
        Ok(None) => Chunk::End,
        Ok(Some(Err(_))) => Chunk::Broken,
        Ok(Some(Ok(frame))) => Chunk::Data(
            String::from_utf8_lossy(&frame.into_data().unwrap_or_default()).into_owned(),
        ),
    }
}

/// Every telemetry series with this outcome. The report is taken a couple of minutes ahead, so the
/// current minute is sealed and included, as a poll a few minutes later would include it.
pub(crate) fn series_with(gateway: &Gateway, outcome: &str) -> Vec<Value> {
    let at = OffsetDateTime::now_utc() + StdDuration::from_secs(180);
    let report = gateway.telemetry.report(at, 64, 1 << 20);
    report.value["windows"]
        .as_array()
        .into_iter()
        .flatten()
        .flat_map(|window| window["series"].as_array().cloned().unwrap_or_default())
        .filter(|series| series["outcome"] == outcome)
        .collect()
}

impl FakeControl {
    /// Serves `bytes` at `GET /api/gateway/artifacts/<digest>`, under the digest they hash to, as the
    /// control plane serves a stored bundle. Returns that digest, which is the one a document names.
    pub(crate) fn serve_artifact(&self, bytes: &'static [u8]) -> String {
        let digest = format!("sha256:{:x}", crate::digest::sha256(bytes));
        self.state
            .lock()
            .unwrap()
            .artifacts
            .insert(digest.clone(), Bytes::from_static(bytes));
        digest
    }
}

/// A [`Plane`] whose control plane also serves `artifacts` (each a bundle the bun producer wrote,
/// included with `include_bytes!`), so the gateway can fetch and verify what its documents name.
pub(crate) async fn plane_with_artifacts(
    texts: &[&str],
    artifacts: &[&'static [u8]],
    backend: SocketAddr,
) -> Plane {
    let plane = Plane::start(texts, backend).await;
    for bytes in artifacts {
        plane.fake.serve_artifact(bytes);
    }
    plane
}

impl Backend {
    /// A backend whose answer is a whole response, for the cases that shape one: headers of its own, a
    /// compressed body, a stream that fails or never ends. [`Backend::start`] answers with one status,
    /// one media type and one body, which cannot say any of that.
    pub(crate) async fn full(
        answer: impl Fn(&Seen) -> Response<Body> + Clone + Send + 'static,
    ) -> Self {
        let seen = Arc::new(Mutex::new(Vec::new()));
        let (addr, server) = local_http({
            let seen = seen.clone();
            move |request: Request<Incoming>, _| {
                let (seen, answer) = (seen.clone(), answer.clone());
                async move {
                    let (parts, mut incoming) = request.into_parts();
                    let body = collect(&mut incoming, 8 << 20, true)
                        .await
                        .unwrap_or_default();
                    let target = parts
                        .uri
                        .path_and_query()
                        .map_or("/", |value| value.as_str())
                        .to_owned();
                    let entry = Seen {
                        method: parts.method.to_string(),
                        target,
                        headers: parts.headers,
                        body,
                    };
                    seen.lock().unwrap().push(entry.clone());
                    answer(&entry)
                }
            }
        })
        .await;
        Self {
            addr,
            seen,
            _server: server,
        }
    }
}

impl Plane {
    /// [`Plane::start`] with the gateway configured first, before it is shared: what a production gateway
    /// gets from its environment (an access log, say) and a test needs too, and what a test sets on the
    /// struct before the first request: the trusted proxies a caller's address and certificate headers
    /// depend on.
    pub(crate) async fn start_configured(
        texts: &[&str],
        backend: SocketAddr,
        configure: impl FnOnce(&mut Gateway),
    ) -> Self {
        let documents: Vec<Value> = texts.iter().map(|text| fixture(text, backend)).collect();
        let fake = FakeControl::start(documents.clone()).await;
        let mut gateway = test_gateway("data-plane").build();
        configure(&mut gateway);
        let gateway = Arc::new(gateway);
        // The control client is told a trusted proxy verifies certificates. One poll status is shared by
        // the poll and `/healthz`. The subscriber counters too, so the poll reports this gateway's deltas
        // and applies its aggregates.
        let control = fake
            .control("data-plane")
            .with_client_certificates(!gateway.trusted_proxies.is_empty())
            .with_status(gateway.poll.clone())
            .with_counters(gateway.counters.clone());
        let (address, listener) = listen(gateway.clone()).await;
        Self {
            gateway,
            control: Some(control),
            fake,
            address,
            documents,
            _listener: listener,
        }
    }
}

/// Attaches an access log writing to `path` (created with its directory), as `main` does at start.
pub(crate) fn access_log_to(gateway: &mut Gateway, path: &std::path::Path) {
    let (log, _drain) = crate::access_log::Log::spawn(Some(path.to_path_buf())).unwrap();
    gateway.log = Some(log);
}

/// The access log lines written to `path` so far, parsed. A file that does not exist yet has none.
pub(crate) fn log_lines(path: &std::path::Path) -> Vec<Value> {
    std::fs::read_to_string(path)
        .unwrap_or_default()
        .lines()
        .filter(|line| !line.is_empty())
        .map(|line| serde_json::from_str(line).expect("an access log line is JSON"))
        .collect()
}

/// A file under the system temp directory, unique to this test run, for a log or a cache.
pub(crate) fn scratch_path(name: &str) -> std::path::PathBuf {
    // Process ids repeat in disposable namespaces. Never append to an old log or remove a
    // previous run's directory just because the process id happens to match.
    let stamp = time::OffsetDateTime::now_utc().unix_timestamp_nanos();
    std::env::temp_dir().join(format!("apim-{}-{stamp}-{name}", std::process::id()))
}

/// The compiled artifacts a fixture set holds (`<name>_artifacts.json`, written by `test/fixtures.ts`
/// `writeArtifacts`), by digest, in the form [`FakeControl::serve_artifacts`] takes.
pub(crate) fn artifacts(text: &str) -> Value {
    serde_json::from_str(text).expect("an artifact fixture is a JSON object")
}

// The quota family's fleet aggregates, which every reply carries until the test changes them.
impl FakeControl {
    /// The fleet quota aggregates every reply carries from now on: the control plane's sum of what the
    /// instances reported, as `quotaAggregates` (`{subscriptionId, scopeKind, scopeId, periodSec,
    /// windowStart, count}`). Served on the next poll, changed or not.
    pub(crate) fn serve_aggregates(&self, aggregates: Vec<Value>) {
        self.state.lock().unwrap().aggregates = aggregates;
    }

    /// The delta answered to an instance that holds its `base` and asks for one (`acceptsDelta`). `None`
    /// answers in full from the phase again.
    pub(crate) fn serve_delta(&self, delta: Option<Value>) {
        self.state.lock().unwrap().delta = delta;
    }
}

impl Plane {
    /// [`Plane::start`] for documents that are already sealed: served exactly as they are, because a
    /// delta names their digests and a re-seal with this test's origin would change them.
    pub(crate) async fn start_sealed(documents: Vec<Value>) -> Self {
        let fake = FakeControl::start(documents.clone()).await;
        let gateway = test_gateway("data-plane").build_arc();
        let control = fake
            .control("data-plane")
            .with_status(gateway.poll.clone())
            .with_counters(gateway.counters.clone());
        let (address, listener) = listen(gateway.clone()).await;
        Self {
            gateway,
            control: Some(control),
            fake,
            address,
            documents,
            _listener: listener,
        }
    }
}

/// Serves `gateway` as though every connection came from `peer`: a caller's address for a test,
/// without a socket bound to that address. Trusted-proxy and allowlist cases need both kinds of peer.
pub(crate) async fn listen_as(gateway: Arc<Gateway>, peer: std::net::IpAddr) -> SocketAddr {
    local_http(move |request, _| {
        let gateway = gateway.clone();
        async move { gateway.handle(request, IngressPeer::Tcp(peer)).await }
    })
    .await
    .0
}

impl FakeControl {
    /// The artifacts this control plane serves, by digest, as their stored text: the JSON object a
    /// fixture writes. A digest it does not hold is a 404, as the control plane answers one it does not
    /// store. Replaces what [`FakeControl::serve_artifact`] has served before.
    pub(crate) fn serve_artifacts(&self, artifacts: &Value) {
        let mut state = self.state.lock().unwrap();
        state.artifacts = artifacts
            .as_object()
            .expect("artifacts are an object of digest to text")
            .iter()
            .map(|(digest, text)| {
                (
                    digest.clone(),
                    Bytes::from(text.as_str().expect("artifact text").to_owned()),
                )
            })
            .collect();
    }
}

// --------------------------------------------------------------------------------------------------
// TLS origins: an HTTPS origin the test makes, trusted by an anchor the test puts in the document. A
// backend's client identity and its server verification are both decided by the gateway, so a test
// that needs either needs a real chain, not a plain origin. Appended here like the rest of the plumbing.

use rcgen::{BasicConstraints, CertificateParams, DnType, IsCa, KeyPair, SanType};
use rustls::{
    ServerConfig,
    pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer},
};
use std::net::{IpAddr, Ipv4Addr};
use tokio_rustls::TlsAcceptor;

/// The placeholder for an HTTPS origin in a fixture (`test/fixtures.ts`, `FIXTURE_TLS_ORIGIN`).
pub(crate) const FIXTURE_TLS_ORIGIN: &str = "https://127.0.0.1:1";

/// A certificate authority a test makes for one run: the anchor a document carries to trust it, and
/// the leaves it issues to the TLS origins the test serves.
pub(crate) struct TestAuthority {
    cert: rcgen::Certificate,
    key: KeyPair,
}

impl TestAuthority {
    pub(crate) fn new(name: &str) -> Self {
        let key = KeyPair::generate().unwrap();
        let mut params = CertificateParams::new(Vec::new()).unwrap();
        params.distinguished_name.push(DnType::CommonName, name);
        params.is_ca = IsCa::Ca(BasicConstraints::Unconstrained);
        let cert = params.self_signed(&key).unwrap();
        Self { cert, key }
    }

    /// The anchor a document carries for this authority, live for a day.
    pub(crate) fn anchor(&self) -> Value {
        self.anchor_until(time::OffsetDateTime::now_utc() + time::Duration::days(1))
    }

    /// The anchor, dropped by the gateway on its own clock once `expires` has passed.
    pub(crate) fn anchor_until(&self, expires: time::OffsetDateTime) -> Value {
        json!({
            "thumbprint": format!("{:X}", crate::digest::sha256(self.cert.der().as_ref())),
            "notAfter": expires.format(&time::format_description::well_known::Rfc3339).unwrap(),
            "pem": self.cert.pem(),
        })
    }

    /// A leaf for `names` issued by this authority, with the key a listener presents.
    fn leaf(&self, names: Vec<SanType>) -> (Vec<CertificateDer<'static>>, PrivateKeyDer<'static>) {
        let key = KeyPair::generate().unwrap();
        let mut params = CertificateParams::new(Vec::new()).unwrap();
        params.subject_alt_names = names;
        let cert = params
            .signed_by(
                &key,
                &rcgen::Issuer::from_ca_cert_der(self.cert.der(), &self.key).unwrap(),
            )
            .unwrap();
        (
            vec![cert.der().clone()],
            PrivateKeyDer::from(PrivatePkcs8KeyDer::from(key.serialize_der())),
        )
    }
}

/// A TLS listener on loopback whose leaf `authority` issued, answering `handler` as [`local_http`]
/// does. The returned handle is the accept loop; abort it to stop serving.
pub(crate) async fn tls_origin<F, Fut>(
    authority: &TestAuthority,
    handler: F,
) -> (SocketAddr, tokio::task::JoinHandle<()>)
where
    F: Fn(Request<Incoming>, SocketAddr) -> Fut + Clone + Send + 'static,
    Fut: Future<Output = Response<Body>> + Send + 'static,
{
    let (address, server, _) = tls_origin_for(
        authority,
        vec![SanType::IpAddress(IpAddr::V4(Ipv4Addr::LOCALHOST))],
        None,
        handler,
    )
    .await;
    (address, server)
}

impl Backend {
    /// [`Backend::start`] over HTTPS: the same recording, behind a TLS origin `authority` issued.
    pub(crate) async fn start_tls(
        authority: &TestAuthority,
        answer: impl Fn(&Seen) -> Reply + Clone + Send + 'static,
    ) -> Self {
        let seen = Arc::new(Mutex::new(Vec::new()));
        let (addr, server) = tls_origin(authority, {
            let seen = seen.clone();
            move |request: Request<Incoming>, _| {
                let (seen, answer) = (seen.clone(), answer.clone());
                async move {
                    let (parts, mut incoming) = request.into_parts();
                    let body = collect(&mut incoming, 8 << 20, true)
                        .await
                        .unwrap_or_default();
                    let target = parts
                        .uri
                        .path_and_query()
                        .map_or("/", |value| value.as_str())
                        .to_owned();
                    let entry = Seen {
                        method: parts.method.to_string(),
                        target,
                        headers: parts.headers,
                        body,
                    };
                    seen.lock().unwrap().push(entry.clone());
                    let (delay, status, content_type, body) = answer(&entry);
                    tokio::time::sleep(delay).await;
                    response(status, content_type, body)
                }
            }
        })
        .await;
        Self {
            addr,
            seen,
            _server: server,
        }
    }
}

/// [`fixture`] for an HTTPS origin: the placeholder [`FIXTURE_TLS_ORIGIN`] becomes `origin`, the document
/// trusts `authority` through an anchor it carries, and it is re-sealed so its digest is the new one.
pub(crate) fn fixture_tls(text: &str, origin: SocketAddr, authority: &TestAuthority) -> Value {
    let text = replace_origin(text, FIXTURE_TLS_ORIGIN, &format!("https://{origin}"));
    let mut document: Value = serde_json::from_str(&text).expect("a fixture is JSON");
    document["trustAnchors"]
        .as_array_mut()
        .expect("a fixture carries its trust anchors")
        .push(authority.anchor());
    sealed(document)
}

impl Plane {
    /// [`Plane::start_configured`] over documents already loaded with [`fixture_tls`].
    pub(crate) async fn start_documents(
        documents: Vec<Value>,
        configure: impl FnOnce(&mut Gateway),
    ) -> Self {
        let fake = FakeControl::start(documents.clone()).await;
        let mut gateway = test_gateway("data-plane").build();
        configure(&mut gateway);
        let gateway = Arc::new(gateway);
        let control = fake
            .control("data-plane")
            .with_client_certificates(!gateway.trusted_proxies.is_empty())
            .with_status(gateway.poll.clone())
            .with_counters(gateway.counters.clone());
        let (address, listener) = listen(gateway.clone()).await;
        Self {
            gateway,
            control: Some(control),
            fake,
            address,
            documents,
            _listener: listener,
        }
    }
}

/// [`fixture`] with the HTTPS placeholder pointed at a plain HTTP origin, and no anchor: the shape the
/// control plane refuses to write when a client identity sits on it (`assertIdentityOverHttps`). It
/// exists so a test can show what the gateway does with a document of that shape anyway.
pub(crate) fn fixture_over_plain_http(text: &str, origin: SocketAddr) -> Value {
    let text = replace_origin(text, FIXTURE_TLS_ORIGIN, &format!("http://{origin}"));
    sealed(serde_json::from_str(&text).expect("a fixture is JSON"))
}

impl FakeControl {
    /// The client identities this control plane serves at `GET /api/gateway/certificates/<id>`, by id, as
    /// the object a fixture writes (`<name>_certificates.json`: each value is the response body the control
    /// plane answers with, `{id, thumbprint, certPem, keyPem, chainPem?}`). A route's identity is fetched by
    /// id, so a document that names one is refused with a 404 unless this is served. Replaces the map.
    pub(crate) fn serve_certificates(&self, certificates: &Value) {
        let mut state = self.state.lock().unwrap();
        state.certificates = certificates
            .as_object()
            .expect("certificates are an object of id to identity")
            .iter()
            .map(|(id, identity)| (id.clone(), Bytes::from(identity.to_string())))
            .collect();
    }
}

// TLS origins, generalised: a leaf for any names, the pin a document would write for that leaf, and an
// origin that verifies a client chain against roots the test holds. `tls_origin` is the loopback case.

use rustls::{RootCertStore, server::WebPkiClientVerifier};

/// A TLS origin of [`tls_origin_for`]: its address, its accept loop, and the pin for its leaf, in the form
/// `ConfigBackendTls.pinThumbprint` takes (SHA-256 of the DER, lower-case byte pairs joined by colons).
pub(crate) async fn tls_origin_for<F, Fut>(
    authority: &TestAuthority,
    names: Vec<SanType>,
    client_roots: Option<RootCertStore>,
    handler: F,
) -> (SocketAddr, tokio::task::JoinHandle<()>, String)
where
    F: Fn(Request<Incoming>, SocketAddr) -> Fut + Clone + Send + 'static,
    Fut: Future<Output = Response<Body>> + Send + 'static,
{
    let (chain, key) = authority.leaf(names);
    let pin = Sha256::digest(chain[0].as_ref())
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect::<Vec<_>>()
        .join(":");
    let builder = ServerConfig::builder_with_provider(Arc::new(
        rustls::crypto::aws_lc_rs::default_provider(),
    ))
    .with_safe_default_protocol_versions()
    .unwrap();
    let config = match client_roots {
        Some(roots) => builder.with_client_cert_verifier(
            WebPkiClientVerifier::builder_with_provider(
                Arc::new(roots),
                Arc::new(rustls::crypto::aws_lc_rs::default_provider()),
            )
            .build()
            .unwrap(),
        ),
        None => builder.with_no_client_auth(),
    }
    .with_single_cert(chain, key)
    .unwrap();
    let acceptor = TlsAcceptor::from(Arc::new(config));
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        while let Ok((socket, peer)) = listener.accept().await {
            let (acceptor, handler) = (acceptor.clone(), handler.clone());
            tokio::spawn(async move {
                let Ok(stream) = acceptor.accept(socket).await else {
                    return;
                };
                let service = hyper::service::service_fn(move |request| {
                    let reply = handler(request, peer);
                    async { Ok::<_, Infallible>(reply.await) }
                });
                let _ = http1::Builder::new()
                    .serve_connection(TokioIo::new(stream), service)
                    .await;
            });
        }
    });
    (address, server, pin)
}

impl TestAuthority {
    /// The roots a server verifies a client chain against: this authority's own certificate.
    pub(crate) fn roots(&self) -> RootCertStore {
        let mut roots = RootCertStore::empty();
        roots.add(self.cert.der().clone()).unwrap();
        roots
    }

    /// An authority this one signs: the intermediate a client chain carries.
    pub(crate) fn subordinate(&self, name: &str) -> TestAuthority {
        let key = KeyPair::generate().unwrap();
        let mut params = CertificateParams::new(Vec::new()).unwrap();
        params.distinguished_name.push(DnType::CommonName, name);
        params.is_ca = IsCa::Ca(BasicConstraints::Unconstrained);
        let cert = params
            .signed_by(
                &key,
                &rcgen::Issuer::from_ca_cert_der(self.cert.der(), &self.key).unwrap(),
            )
            .unwrap();
        TestAuthority { cert, key }
    }

    /// A client identity this authority issues, in the shape the control plane serves at
    /// `/api/gateway/certificates/<id>`. The chain is this authority's certificate, which the gateway sends
    /// after the leaf.
    pub(crate) fn client_identity(&self, id: &str, name: &str) -> Value {
        let key = KeyPair::generate().unwrap();
        let mut params = CertificateParams::new(Vec::new()).unwrap();
        params.distinguished_name.push(DnType::CommonName, name);
        let cert = params
            .signed_by(
                &key,
                &rcgen::Issuer::from_ca_cert_der(self.cert.der(), &self.key).unwrap(),
            )
            .unwrap();
        json!({
            "id": id,
            "thumbprint": format!("{:X}", crate::digest::sha256(cert.der().as_ref())),
            "certPem": cert.pem(),
            "keyPem": key.serialize_pem(),
            "chainPem": self.cert.pem(),
        })
    }
}

/// An origin that answers every connection with `reply`, verbatim, after reading the request head. For the
/// framing a hyper server will not write: a 205 with no `Content-Length`, a 304 carrying validators. The
/// connection is closed after the reply.
pub(crate) async fn raw_origin(reply: &'static [u8]) -> SocketAddr {
    use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(async move {
        while let Ok((mut socket, _)) = listener.accept().await {
            tokio::spawn(async move {
                let mut head = Vec::new();
                let mut buffer = [0u8; 1024];
                while !head.windows(4).any(|window| window == b"\r\n\r\n") {
                    match socket.read(&mut buffer).await {
                        Ok(0) | Err(_) => return,
                        Ok(read) => head.extend_from_slice(&buffer[..read]),
                    }
                }
                let _ = socket.write_all(reply).await;
                let _ = socket.shutdown().await;
            });
        }
    });
    address
}

// Appended for the parity observability tests: every artifact and certificate fetch answers with a status.
impl FakeControl {
    /// Answers every artifact and certificate fetch with `status`, as a control plane that will not hand a
    /// bundle over does. The polls are unaffected.
    pub(crate) fn refuse_assets(&self, status: u16) {
        self.state.lock().unwrap().asset_refusal = Some(status);
    }
}
