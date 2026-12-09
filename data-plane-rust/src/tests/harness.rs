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
use std::{convert::Infallible, net::SocketAddr, sync::Mutex, time::Instant};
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
    let digest = format!("sha256:{:x}", Sha256::digest(body.to_string().as_bytes()));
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
            stream_access: watch::channel(streaming::Access::default()).0,
            serving_from_cache: AtomicBool::new(false),
            failures: std::array::from_fn(|_| AtomicUsize::new(0)),
            warning: Arc::default(),
            key_exchange: crate::key_exchange::Handshakes::new(),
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
    /// The stored text of each artifact, by digest, as the control plane serves it.
    artifacts: std::collections::HashMap<String, String>,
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
        // Served as stored: the gateway checks the digest of these exact bytes.
        let state = state.lock().unwrap();
        return match state.artifacts.get(digest) {
            Some(text) => response(Status::OK, "application/json", text.clone().into()),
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
    if poll["instance"]["activeDigest"] == document["digest"] {
        return response(
            Status::OK,
            "application/json",
            r#"{"unchanged":true}"#.into(),
        );
    }
    response(
        Status::OK,
        "application/json",
        json!({"config": document}).to_string().into(),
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
        let control = fake.control("data-plane").with_status(gateway.poll.clone());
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
    /// [`Plane::start`] with the gateway configured first, for what a test sets on the struct before
    /// the first request: the trusted proxies a caller's address and certificate headers depend on.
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
        // As `main` does: the control client is told a trusted proxy verifies certificates.
        // One poll status shared by the poll and `/healthz`, as `main` wires them.
        let control = fake
            .control("data-plane")
            .with_client_certificates(!gateway.trusted_proxies.is_empty())
            .with_status(gateway.poll.clone());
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
    /// The artifacts this control plane serves, by digest, as their stored text. A digest it does not
    /// hold is a 404, as the control plane answers one it does not store.
    pub(crate) fn serve_artifacts(&self, artifacts: &Value) {
        let mut state = self.state.lock().unwrap();
        state.artifacts = artifacts
            .as_object()
            .expect("artifacts are an object of digest to text")
            .iter()
            .map(|(digest, text)| {
                (
                    digest.clone(),
                    text.as_str().expect("artifact text").to_owned(),
                )
            })
            .collect();
    }
}
