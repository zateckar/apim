//! The parity family for streams and for the refusals that come before one: the close codes and reasons
//! Bun writes when a WebSocket tunnel ends (data-plane/src/stream.ts, `finish`), the answers Bun gives a
//! handshake it cannot complete (server.ts, `fetch`), the body and content-type refusals Bun makes before
//! authentication (pipeline/inbound.ts, step 3), the preflight and the uncaught-error answer. Each test says
//! which Bun line it answers. The routes are the control plane's own fixtures (`testdata/streaming.json`,
//! `validation.json`, `policies.json`), so nothing here is hand-built.

use super::*;
use futures_util::{SinkExt, StreamExt};
use http_body_util::BodyExt;
use hyper::header::{CONTENT_TYPE, HeaderMap, HeaderValue};
use std::{
    net::SocketAddr,
    sync::{Arc, Mutex, atomic::Ordering::Relaxed},
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    sync::watch,
};
use tokio_tungstenite::{
    WebSocketStream,
    tungstenite::{Message, protocol::Role},
};

const STREAMING: &str = include_str!("../testdata/streaming.json");
const CAPPED: &str = include_str!("../testdata/concurrency_capped.json");
const SOAP_DOCUMENT: &str = include_str!("../testdata/soap.json");
const SOAP_BUNDLE: &[u8] = include_bytes!("../testdata/soap_bundle.json");
const A2A: &str = include_str!("../testdata/a2a.json");
const A2A_ARTIFACT: &[u8] = include_bytes!("../testdata/a2a_artifact.json");
const VALIDATION: &str = include_str!("../testdata/validation.json");
const POLICIES: &str = include_str!("../testdata/policies.json");
const POLICY_ARTIFACTS: &str = include_str!("../testdata/policies_artifacts.json");
const VALIDATION_BUNDLE: &[u8] = include_bytes!("../testdata/validation_bundle.json");

/// The key every upgrade here offers: RFC 6455's example, so the accept key a backend answers with is known.
const KEY: &str = "dGhlIHNhbXBsZSBub25jZQ==";
const ACCEPT: &str = "s3pPLMBiTxaQ9kYGzzhZRbK+xOo=";

/// The headers of a WebSocket handshake at `version`. `13` is the only version a handshake may ask for.
fn handshake(version: &str) -> Vec<(&str, &str)> {
    vec![
        ("upgrade", "websocket"),
        ("connection", "Upgrade"),
        ("sec-websocket-version", version),
        ("sec-websocket-key", KEY),
    ]
}

/// The close a client is left with: its code as a number, and its reason.
async fn closed_with(socket: &mut WebSocketStream<TcpStream>) -> (u16, String) {
    match socket.next().await {
        Some(Ok(Message::Close(Some(frame)))) => (u16::from(frame.code), frame.reason.to_string()),
        other => panic!("expected a close frame, got {other:?}"),
    }
}

/// A backend that completes the handshake and then goes away, as a backend does when it closes.
async fn closing_origin() -> SocketAddr {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(async move {
        while let Ok((mut socket, _)) = listener.accept().await {
            tokio::spawn(async move {
                let mut request = vec![0; 8192];
                let _ = socket.read(&mut request).await;
                let answer = format!(
                    "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {ACCEPT}\r\n\r\n"
                );
                let _ = socket.write_all(answer.as_bytes()).await;
                let _ = socket.shutdown().await;
            });
        }
    });
    address
}

/// The `note` and `outcome` of the stream's terminal access line, once it is written.
async fn stream_line(path: &std::path::Path) -> Value {
    eventually(async || {
        log_lines(path)
            .iter()
            .any(|line| line["outcome"] == "stream-closed")
    })
    .await;
    log_lines(path)
        .into_iter()
        .find(|line| line["outcome"] == "stream-closed")
        .expect("a terminal line for the stream")
}

// ------------------------------------------------------------------------------- stream closes

#[tokio::test]
async fn the_idle_timer_runs_through_a_stalled_handshake() {
    // Bun arms the idle and lifetime timers when the bridge starts (stream.ts, `armTimers`), before the backend
    // is opened, so a silent client on a route whose backend never answers is closed `idle` at the idle limit.
    // The handshake deadline is not what fires here.
    let (_release, gate) = watch::channel(false);
    let origin = ws_origin(Some(gate)).await;
    let mut plane = Plane::start(&[STREAMING], origin.addr).await;
    assert!(plane.poll().await.unwrap());
    let address = listen_http1(plane.gateway.clone()).await;
    let key = fixture_key("ws-idle");

    let mut socket = ws_connect(address, &at(&format!("/ws-idle/ws?key={key}")))
        .await
        .expect("the 101 is written before the backend answers");
    assert_eq!(closed_with(&mut socket).await, (1000, "idle".to_owned()));
    eventually(async || plane.gateway.streams.load(Relaxed) == 0).await;
}

#[tokio::test]
async fn the_lifetime_runs_through_a_stalled_handshake() {
    // The same arming (stream.ts, `armTimers`): `maxConnectionSec` counts from the 101, not from the backend's answer.
    let (_release, gate) = watch::channel(false);
    let origin = ws_origin(Some(gate)).await;
    let mut plane = Plane::start(&[STREAMING], origin.addr).await;
    assert!(plane.poll().await.unwrap());
    let address = listen_http1(plane.gateway.clone()).await;
    let key = fixture_key("ws-lifetime");

    let mut socket = ws_connect(address, &at(&format!("/ws-lifetime/ws?key={key}")))
        .await
        .expect("the 101 is written before the backend answers");
    assert_eq!(
        closed_with(&mut socket).await,
        (1000, "max-connection".to_owned())
    );
}

#[tokio::test]
async fn a_client_that_floods_a_pending_handshake_is_closed_1013() {
    // Bun holds 32 client messages and 1 MiB while the backend has not opened (stream.ts, `fromClient`); the
    // 33rd closes the client `1013 backpressure` (backend-integration-surface, "An upgraded WebSocket...").
    let (_release, gate) = watch::channel(false);
    let origin = ws_origin(Some(gate)).await;
    let mut plane = Plane::start(&[STREAMING], origin.addr).await;
    assert!(plane.poll().await.unwrap());
    let address = listen_http1(plane.gateway.clone()).await;
    let key = fixture_key("ws-stall");

    let mut socket = ws_connect(address, &at(&format!("/ws-stall/ws?key={key}")))
        .await
        .expect("the 101 is written before the backend answers");
    for n in 0..33 {
        // The gateway may close the socket at the 33rd message, so a send after that can fail.
        let _ = socket.send(Message::Text(format!("m{n}").into())).await;
    }
    assert_eq!(
        closed_with(&mut socket).await,
        (1013, "backpressure".to_owned())
    );
}

#[tokio::test]
async fn a_backend_that_closes_is_recorded_backend_and_the_client_is_closed_1000() {
    // Bun's `onclose` after the open is `finish("backend")`: the client is closed `1000 backend`, and the
    // access line says so (stream.ts). The backend's own close code is not passed on.
    let origin = closing_origin().await;
    let path = scratch_path("parity-streams-backend-close.log");
    let mut plane = Plane::start_configured(&[STREAMING], origin, |gateway| {
        access_log_to(gateway, &path)
    })
    .await;
    assert!(plane.poll().await.unwrap());
    let address = listen_http1(plane.gateway.clone()).await;
    let key = fixture_key("ws-plain");

    let mut socket = ws_connect(address, &at(&format!("/ws-plain/ws?key={key}")))
        .await
        .unwrap();
    assert_eq!(closed_with(&mut socket).await, (1000, "backend".to_owned()));
    assert_eq!(stream_line(&path).await["note"], "backend");
    // The reason under the key Bun's stream line uses (stream.ts, `closeReason`), beside `note`.
    assert_eq!(stream_line(&path).await["closeReason"], "backend");
}

#[tokio::test]
async fn a_client_that_closes_is_recorded_client_and_gets_no_close_back() {
    // Bun's `close` handler is `finish("client")`: nothing is sent to a socket that has gone.
    let origin = ws_origin(None).await;
    let path = scratch_path("parity-streams-client-close.log");
    let mut plane = Plane::start_configured(&[STREAMING], origin.addr, |gateway| {
        access_log_to(gateway, &path)
    })
    .await;
    assert!(plane.poll().await.unwrap());
    let address = listen_http1(plane.gateway.clone()).await;
    let key = fixture_key("ws-plain");

    let mut socket = ws_connect(address, &at(&format!("/ws-plain/ws?key={key}")))
        .await
        .unwrap();
    socket.close(None).await.unwrap();
    assert_eq!(stream_line(&path).await["note"], "client");
}

#[tokio::test]
async fn shutdown_closes_a_stream_with_1000_as_bun_does() {
    // stream.ts, `finish`: every reason that is not revoked, backpressure or a stalled backend closes with 1000.
    let origin = ws_origin(None).await;
    let mut plane = Plane::start(&[STREAMING], origin.addr).await;
    assert!(plane.poll().await.unwrap());
    let address = listen_http1(plane.gateway.clone()).await;
    let key = fixture_key("ws-plain");

    let mut socket = ws_connect(address, &at(&format!("/ws-plain/ws?key={key}")))
        .await
        .unwrap();
    eventually(async || plane.gateway.streams.load(Relaxed) == 1).await;
    plane
        .gateway
        .stream_access
        .send_modify(|access| access.stopping = true);
    assert_eq!(
        closed_with(&mut socket).await,
        (1000, "shutdown".to_owned())
    );
}

// ------------------------------------------------------------------------------ the handshake

#[tokio::test]
async fn a_handshake_the_runtime_refuses_is_the_passthrough_400_once_the_caller_is_admitted() {
    // server.ts, `fetch`: a request the pipeline admitted, whose upgrade the runtime then refuses, is the 400
    // that names the passthrough. Nothing was registered, so there is nothing to unwind.
    let origin = ws_origin(None).await;
    let mut plane = Plane::start(&[STREAMING], origin.addr).await;
    assert!(plane.poll().await.unwrap());
    let address = listen_http1(plane.gateway.clone()).await;
    let key = fixture_key("ws-plain");

    let refused = call(
        address,
        "GET",
        &at(&format!("/ws-plain/ws?key={key}")),
        &handshake("12"),
        "",
    )
    .await;
    assert_eq!(refused.status, StatusCode::BAD_REQUEST);
    assert_eq!(
        refused.json()["detail"].as_str(),
        Some("this route is a WebSocket passthrough and the upgrade could not be completed")
    );
    assert_eq!(plane.gateway.streams.load(Relaxed), 0);
}

#[tokio::test]
async fn a_malformed_handshake_from_an_unauthenticated_caller_is_refused_as_unauthenticated() {
    // Bun checks the credential first (inbound.ts, then upstream.ts), and the runtime's handshake check only
    // after both, so the caller is told what is wrong with the key, not with the handshake.
    let origin = ws_origin(None).await;
    let mut plane = Plane::start(&[STREAMING], origin.addr).await;
    assert!(plane.poll().await.unwrap());
    let address = listen_http1(plane.gateway.clone()).await;

    let refused = call(address, "GET", &at("/ws-plain/ws"), &handshake("12"), "").await;
    assert_eq!(refused.status, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn an_upgrade_on_a_route_without_a_websocket_is_refused() {
    // spec rust-gateway-qualification, "Forward explicitly unvalidated REST streams": an upgrade outside a
    // configured WebSocket route is refused. Bun forwards the request as an ordinary one; this is the hardening.
    let origin = ws_origin(None).await;
    let mut plane = Plane::start(&[STREAMING], origin.addr).await;
    assert!(plane.poll().await.unwrap());
    let address = listen_http1(plane.gateway.clone()).await;
    let key = fixture_key("sse-plain");

    let refused = call(
        address,
        "GET",
        &at("/sse-plain/events"),
        &[
            ("x-api-key", key.as_str()),
            ("upgrade", "h2c"),
            ("connection", "Upgrade"),
        ],
        "",
    )
    .await;
    assert_eq!(refused.status, StatusCode::BAD_REQUEST);
    assert_eq!(
        refused.json()["detail"].as_str(),
        Some("Unsupported protocol upgrade")
    );
}

// ------------------------------------------------------- bodies and content types before auth

#[tokio::test]
async fn a_declared_body_over_the_route_ceiling_is_refused_before_authentication_and_names_its_owner()
 {
    // inbound.ts, step 3: the declared length is checked before the credential, and the sentence names the
    // ceiling that is in force, here the route's `validate.always` (2048), not the gateway's.
    let backend = Backend::echo().await;
    let mut plane = plane_with_artifacts(&[VALIDATION], &[VALIDATION_BUNDLE], backend.addr).await;
    assert!(plane.poll().await.unwrap());
    let address = listen_http1(plane.gateway.clone()).await;

    let refused = call(
        address,
        "POST",
        &at("/always-blocking/orders"),
        &[("content-type", "application/json")],
        &"x".repeat(4096),
    )
    .await;
    assert_eq!(refused.status, StatusCode::PAYLOAD_TOO_LARGE);
    assert_eq!(
        refused.json()["detail"].as_str(),
        Some("body larger than 2048 bytes (this route's validate.always ceiling)")
    );
}

#[tokio::test]
async fn a_content_type_the_route_does_not_declare_is_refused_in_bun_words() {
    // inbound.ts, step 3: `this route accepts only <types> (got "<media type>")`, before authentication.
    let backend = Backend::echo().await;
    let mut plane = plane_with_artifacts(&[VALIDATION], &[VALIDATION_BUNDLE], backend.addr).await;
    assert!(plane.poll().await.unwrap());
    let address = listen_http1(plane.gateway.clone()).await;

    let refused = call(
        address,
        "POST",
        &at("/always-blocking/orders"),
        &[("content-type", "text/csv; charset=utf-8")],
        "a,b",
    )
    .await;
    assert_eq!(refused.status, StatusCode::UNSUPPORTED_MEDIA_TYPE);
    assert_eq!(
        refused.json()["detail"].as_str(),
        Some(r#"this route accepts only application/json or application/*+json (got "text/csv")"#)
    );
}

#[tokio::test]
async fn a_preflight_is_an_empty_204_without_a_content_length() {
    // inbound.ts, `preflightResponse`: Bun sends `content-length: 0` on its 204. RFC 9110 section 8.6 forbids a
    // Content-Length on a 204, and hyper drops it, so the Rust answer omits it: hardening, not a gap. The
    // preflight is still answered before the backend is called.
    let backend = Backend::echo().await;
    let mut plane = Plane::start(&[POLICIES], backend.addr).await;
    plane.fake.serve_artifacts(&artifacts(POLICY_ARTIFACTS));
    assert!(plane.poll().await.unwrap());
    let address = listen_http1(plane.gateway.clone()).await;

    let preflight = call(
        address,
        "OPTIONS",
        &at("/cors/orders"),
        &[
            ("origin", "https://app.test"),
            ("access-control-request-method", "GET"),
        ],
        "",
    )
    .await;
    assert_eq!(preflight.status, StatusCode::NO_CONTENT);
    assert_eq!(preflight.header("content-length"), None);
    assert!(
        backend.requests().is_empty(),
        "the preflight never reaches the origin"
    );
}

// ------------------------------------------------------------------------------- unit answers

#[tokio::test]
async fn a_panic_while_answering_is_the_problem_500_and_says_nothing_of_the_panic() {
    // server.ts, `error`: the uncaught error is a 500 with a generic sentence, and the panic's own words stay
    // in the log.
    let answer = crate::answered(async {
        let answer: Response<Body> = Response::new(full(Bytes::new()));
        if answer.status() == StatusCode::OK {
            panic!("the detail that must not reach the caller");
        }
        answer
    })
    .await;
    assert_eq!(answer.status(), StatusCode::INTERNAL_SERVER_ERROR);
    let body = answer.into_body().collect().await.unwrap().to_bytes();
    let value: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(
        value["detail"],
        "the gateway failed while handling this request"
    );
    assert!(!String::from_utf8_lossy(&body).contains("must not reach"));
}

#[test]
fn the_media_patterns_match_as_bun_matches_them() {
    // wire.ts, `matchesMedia` over shared/soap.ts, `mediaTypeOf`: the type and subtype, lowercased, without
    // parameters, against the type, `*/*`, `type/*`, and `type/*+suffix` (which matches a media type that ends in
    // the suffix's last word, as Bun's test does).
    let mut json = HeaderMap::new();
    json.insert(
        CONTENT_TYPE,
        HeaderValue::from_static("Application/JSON; charset=utf-8"),
    );
    assert_eq!(crate::media_of(&json), "application/json");
    assert!(crate::matches_media(&json, &["application/json"]));
    assert!(crate::matches_media(&json, &["application/*+json"]));

    let mut plain = HeaderMap::new();
    plain.insert(CONTENT_TYPE, HeaderValue::from_static("text/plain"));
    assert!(!crate::matches_media(&plain, &["application/json"]));
    assert!(crate::matches_media(&plain, &["*/*"]));
    assert!(crate::matches_media(&plain, &["text/*"]));

    assert!(
        !crate::matches_media(&HeaderMap::new(), &["*/*"]),
        "an absent Content-Type matches nothing"
    );
}

#[test]
fn the_declared_body_sentence_names_the_ceiling_that_owns_the_cap() {
    assert_eq!(
        crate::too_large_declared(2048, crate::config::CAP_OWNER_ROUTE),
        "body larger than 2048 bytes (this route's validate.always ceiling)"
    );
    assert_eq!(
        crate::too_large_declared(8, crate::config::CAP_OWNER_GATEWAY),
        "body larger than 8 bytes (this gateway's ceiling)"
    );
}

#[test]
fn the_envelope_scan_refuses_in_the_words_bun_scans_with() {
    // shared/xml.ts, `scanEnvelope`: the root's namespace and name, the element count, and the nesting are
    // checked as the scan reads them, and a prefix that ends before a body child has no operation.
    use crate::validation::{SoapVersion, soap_element};
    const ENVELOPE: &str = "http://schemas.xmlsoap.org/soap/envelope/";
    let v11 = SoapVersion::V11;

    let foreign = r#"<x:Envelope xmlns:x="urn:other"><x:Body/></x:Envelope>"#;
    assert_eq!(
        soap_element(foreign.as_bytes(), v11, 32, 100).unwrap_err(),
        "the root element is {urn:other}Envelope, not a SOAP Envelope"
    );

    let not_envelope = format!(r#"<e:Header xmlns:e="{ENVELOPE}"/>"#);
    assert_eq!(
        soap_element(not_envelope.as_bytes(), v11, 32, 100).unwrap_err(),
        "expected a SOAP Envelope, found Header"
    );

    let empty = format!(r#"<e:Envelope xmlns:e="{ENVELOPE}"><e:Body></e:Body></e:Envelope>"#);
    assert_eq!(soap_element(empty.as_bytes(), v11, 32, 100), Ok(None));

    // A sibling of Body is not an error: the scan ignores it and finds the operation.
    let sibling =
        format!(r#"<e:Envelope xmlns:e="{ENVELOPE}"><e:Note/><e:Body><op/></e:Body></e:Envelope>"#);
    assert_eq!(
        soap_element(sibling.as_bytes(), v11, 32, 100),
        Ok(Some("op".to_owned()))
    );
    assert_eq!(
        soap_element(sibling.as_bytes(), v11, 32, 2).unwrap_err(),
        "document has more than 2 elements"
    );

    // Header(1) > a(2) > b(3): with a ceiling of 2, b is nested deeper than the ceiling allows.
    let deep = format!(
        r#"<e:Envelope xmlns:e="{ENVELOPE}"><e:Header><a><b/></a></e:Header><e:Body><op/></e:Body></e:Envelope>"#
    );
    assert_eq!(
        soap_element(deep.as_bytes(), v11, 2, 100).unwrap_err(),
        "document nested deeper than 2 elements"
    );
    assert_eq!(
        soap_element(deep.as_bytes(), v11, 3, 100),
        Ok(Some("op".to_owned()))
    );
}

// ---------------------------------------- close frames the backend receives, pings, and the refusals

/// What each upgraded connection of a recording backend ended with: `Some((code, reason))`, or `None` for a close
/// that carries no status. Bun's `upstream.close()` takes no arguments, and a Bun client sends that as 1005.
type ClosesSeen = Arc<Mutex<Vec<Option<(u16, String)>>>>;

/// A backend that completes the handshake, keeps the connection until the gateway closes it, and records the
/// close frame it receives.
async fn recording_origin() -> (SocketAddr, ClosesSeen) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let seen: ClosesSeen = Arc::new(Mutex::new(Vec::new()));
    let record = seen.clone();
    tokio::spawn(async move {
        while let Ok((mut socket, _)) = listener.accept().await {
            let record = record.clone();
            tokio::spawn(async move {
                let mut request = vec![0; 8192];
                let read = socket.read(&mut request).await.unwrap_or(0);
                // The accept key answers the client's own nonce, which the client picks; a fixed key would be refused.
                let text = String::from_utf8_lossy(&request[..read]).into_owned();
                let key = text
                    .lines()
                    .find(|line| {
                        line.len() > 18 && line[..18].eq_ignore_ascii_case("sec-websocket-key:")
                    })
                    .map(|line| line[18..].trim().to_owned())
                    .unwrap_or_default();
                let accept =
                    tokio_tungstenite::tungstenite::handshake::derive_accept_key(key.as_bytes());
                let answer = format!(
                    "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {accept}\r\n\r\n"
                );
                if socket.write_all(answer.as_bytes()).await.is_err() {
                    return;
                }
                let mut ws = WebSocketStream::from_raw_socket(socket, Role::Server, None).await;
                while let Some(Ok(message)) = ws.next().await {
                    if let Message::Close(frame) = message {
                        record.lock().unwrap().push(
                            frame.map(|frame| (u16::from(frame.code), frame.reason.to_string())),
                        );
                        return;
                    }
                }
            });
        }
    });
    (address, seen)
}

/// Opens the WebSocket of a one-API fixture whose route and key are both named `api`, and waits until the gateway
/// counts it as a live stream.
async fn open_stream(plane: &Plane, address: SocketAddr, api: &str) -> WebSocketStream<TcpStream> {
    let key = fixture_key(api);
    let socket = ws_connect(address, &at(&format!("/{api}/ws?key={key}")))
        .await
        .expect("the 101 is written before the backend answers");
    eventually(async || plane.gateway.streams.load(Relaxed) == 1).await;
    socket
}

#[tokio::test]
async fn the_backend_gets_a_close_with_no_status_when_the_client_closes() {
    // Bun's `close` handler is `finish("client")`, which closes the upstream with `upstream.close()` and no
    // arguments (data-plane/src/stream.ts at 01bef54). The backend sees a close with no status.
    let (origin, closes) = recording_origin().await;
    let mut plane = Plane::start(&[STREAMING], origin).await;
    assert!(plane.poll().await.unwrap());
    let address = listen_http1(plane.gateway.clone()).await;
    let mut socket = open_stream(&plane, address, "ws-plain").await;
    // The tunnel opens once the backend answers; a close before that aborts the connect and sends the backend nothing.
    tokio::time::sleep(std::time::Duration::from_millis(500)).await;

    socket.close(None).await.unwrap();
    eventually(async || !closes.lock().unwrap().is_empty()).await;
    assert_eq!(*closes.lock().unwrap(), vec![None]);
}

#[tokio::test]
async fn the_backend_gets_a_close_with_no_status_when_the_gateway_shuts_the_stream() {
    // The same `upstream.close()` for `finish("shutdown")`: the client gets 1000, and the backend a close with no status.
    let (origin, closes) = recording_origin().await;
    let mut plane = Plane::start(&[STREAMING], origin).await;
    assert!(plane.poll().await.unwrap());
    let address = listen_http1(plane.gateway.clone()).await;
    let mut socket = open_stream(&plane, address, "ws-plain").await;
    // As above: the shutdown reaches the backend only once the tunnel is open.
    tokio::time::sleep(std::time::Duration::from_millis(500)).await;

    plane
        .gateway
        .stream_access
        .send_modify(|access| access.stopping = true);
    assert_eq!(
        closed_with(&mut socket).await,
        (1000, "shutdown".to_owned())
    );
    eventually(async || !closes.lock().unwrap().is_empty()).await;
    assert_eq!(*closes.lock().unwrap(), vec![None]);
}

#[tokio::test]
async fn a_client_ping_is_not_activity_so_the_idle_limit_still_closes_the_stream() {
    // stream.ts: only messages move the idle timer. The runtime answers a ping itself and never calls the bridge,
    // so the pings below are not activity. ws-idle's limit is one second; pings every 200 ms for four seconds must
    // not hold the stream open, and the close must arrive well before the pings stop.
    let origin = ws_origin(None).await;
    let mut plane = Plane::start(&[STREAMING], origin.addr).await;
    assert!(plane.poll().await.unwrap());
    let address = listen_http1(plane.gateway.clone()).await;
    let socket = open_stream(&plane, address, "ws-idle").await;

    let (mut tx, mut rx) = socket.split();
    let pings = tokio::spawn(async move {
        for n in 0..20u8 {
            if tx.send(Message::Ping(vec![n].into())).await.is_err() {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(200)).await;
        }
    });
    // The gateway answers each ping with a pong; those are the protocol's own replies, not the close being waited for.
    let frame = tokio::time::timeout(std::time::Duration::from_millis(2500), async {
        loop {
            match rx.next().await {
                Some(Ok(Message::Pong(_))) => continue,
                other => break other,
            }
        }
    })
    .await
    .expect("the idle limit closes the stream while the pings continue")
    .expect("a frame");
    pings.abort();
    match frame {
        Ok(Message::Close(Some(frame))) => assert_eq!(
            (u16::from(frame.code), frame.reason.to_string()),
            (1000, "idle".to_owned())
        ),
        other => panic!("expected the idle close, got {other:?}"),
    }
}

#[tokio::test]
async fn a_websocket_upgrade_that_carries_a_body_is_refused_400() {
    // A handshake with a body cannot become a tunnel. Bun forwards it as an ordinary request (upstream.ts,
    // `upgradeFor`); the gateway refuses it, as rust-gateway-qualification records under "Forward explicitly
    // unvalidated REST streams".
    let origin = ws_origin(None).await;
    let mut plane = Plane::start(&[STREAMING], origin.addr).await;
    assert!(plane.poll().await.unwrap());
    let address = listen_http1(plane.gateway.clone()).await;
    let key = fixture_key("ws-plain");
    let mut headers = handshake("13");
    headers.push(("content-length", "5"));

    let refused = call(
        address,
        "GET",
        &at(&format!("/ws-plain/ws?key={key}")),
        &headers,
        "hello",
    )
    .await;
    assert_eq!(refused.status, StatusCode::BAD_REQUEST);
    assert_eq!(
        refused.json()["detail"].as_str(),
        Some("Unsupported protocol upgrade")
    );
    assert_eq!(plane.gateway.streams.load(Relaxed), 0);
}

// ------------------------------------------------------------ answers the gateway writes itself

#[tokio::test]
async fn an_agent_card_is_json_and_only_a_public_card_is_marked_cacheable() {
    // inbound.ts, `agentCardResponse`: JSON with a charset and `cache-control: public, max-age=60`. Bun marks a
    // keyed card public as well. The gateway marks only the public card, so a shared cache cannot serve a keyed
    // card to a caller without the key (rust-gateway-qualification, the agent card).
    let backend = Backend::echo().await;
    let mut plane = plane_with_artifacts(&[A2A], &[A2A_ARTIFACT], backend.addr).await;
    assert!(plane.poll().await.unwrap());
    let address = listen_http1(plane.gateway.clone()).await;

    let public = call(
        address,
        "GET",
        &at("/a2a/.well-known/agent-card.json"),
        &[],
        "",
    )
    .await;
    assert_eq!(public.status, StatusCode::OK);
    assert_eq!(
        public.header("content-type"),
        Some("application/json; charset=utf-8")
    );
    assert_eq!(public.header("cache-control"), Some("public, max-age=60"));

    let key = fixture_key("a2a-unlisted");
    let keyed = call(
        address,
        "GET",
        &at("/a2a-unlisted/.well-known/agent-card.json"),
        &[("x-api-key", key.as_str())],
        "",
    )
    .await;
    assert_eq!(keyed.status, StatusCode::OK);
    assert_eq!(keyed.header("cache-control"), None);
}

#[tokio::test]
async fn a_streamed_response_is_marked_for_a_buffering_proxy() {
    // rust-gateway-qualification, "A buffering proxy fronts the gateway": a response the gateway did not buffer for
    // blocking validation carries `X-Accel-Buffering: no`. Bun sets no such mark, so this is hardening.
    let origin = Backend::start(|_| {
        (
            std::time::Duration::ZERO,
            StatusCode::OK,
            "text/event-stream",
            bytes::Bytes::from_static(b"data: hello\n\n"),
        )
    })
    .await;
    let mut plane = Plane::start(&[STREAMING], origin.addr).await;
    assert!(plane.poll().await.unwrap());
    let address = listen_http1(plane.gateway.clone()).await;
    let key = fixture_key("sse-plain");

    let streamed = call(
        address,
        "GET",
        &at("/sse-plain/events"),
        &[("x-api-key", key.as_str())],
        "",
    )
    .await;
    assert_eq!(streamed.status, StatusCode::OK);
    assert_eq!(streamed.header("x-accel-buffering"), Some("no"));

    // A response the gateway validated was buffered for it, and carries no mark: the proxy may take it whole.
    let validated = Backend::start(|_| {
        (
            std::time::Duration::ZERO,
            StatusCode::OK,
            "application/json",
            bytes::Bytes::from_static(br#"{"orderId":"ord_9"}"#),
        )
    })
    .await;
    let mut plane = plane_with_artifacts(&[VALIDATION], &[VALIDATION_BUNDLE], validated.addr).await;
    assert!(plane.poll().await.unwrap());
    let address = listen_http1(plane.gateway.clone()).await;
    let key = fixture_key("resp-good");
    let answer = call(
        address,
        "POST",
        &at("/resp-good/orders?channel=web"),
        &[
            ("content-type", "application/json"),
            ("x-api-key", key.as_str()),
            ("x-tenant", "acme"),
        ],
        r#"{"sku":"ABC-1234","qty":2}"#,
    )
    .await;
    assert_eq!(answer.status, StatusCode::OK);
    assert_eq!(answer.header("x-accel-buffering"), None);
}

#[tokio::test]
async fn a_client_that_stops_reading_is_disconnected_when_the_write_stall_limit_passes() {
    // rust-gateway-qualification, "A client stops reading a response": after the write-stall limit with no byte
    // accepted, the connection is closed and its blocking-budget bytes released. The limit is shortened to one
    // second here (the environment's minimum); Bun has no equivalent, and its idle socket limit is 120 s
    // (data-plane/src/server.ts `idleTimeout`, at 01bef54).
    const TOTAL: usize = 64 << 20;
    let origin = Backend::start(|_| {
        (
            std::time::Duration::ZERO,
            StatusCode::OK,
            "text/event-stream",
            bytes::Bytes::from(vec![b'x'; TOTAL]),
        )
    })
    .await;
    let mut plane = Plane::start_configured(&[STREAMING], origin.addr, |gateway| {
        gateway.write_stall = std::time::Duration::from_secs(1)
    })
    .await;
    assert!(plane.poll().await.unwrap());
    let address = listen_http1(plane.gateway.clone()).await;
    let key = fixture_key("sse-plain");

    let mut socket = TcpStream::connect(address).await.unwrap();
    let request = format!(
        "GET {} HTTP/1.1\r\nhost: gateway\r\nx-api-key: {key}\r\n\r\n",
        at("/sse-plain/events")
    );
    socket.write_all(request.as_bytes()).await.unwrap();
    // Read the head and then stop reading for longer than the limit.
    let mut head = Vec::new();
    while !head.ends_with(b"\r\n\r\n") {
        let mut byte = [0u8; 1];
        socket.read_exact(&mut byte).await.unwrap();
        head.push(byte[0]);
    }
    tokio::time::sleep(std::time::Duration::from_secs(4)).await;

    let mut received = 0usize;
    let mut buffer = vec![0u8; 1 << 16];
    loop {
        match socket.read(&mut buffer).await {
            Ok(0) | Err(_) => break,
            Ok(n) => received += n,
        }
    }
    assert!(
        received < TOTAL,
        "the stalled connection was closed before the body was delivered ({received} of {TOTAL} bytes)"
    );
}

#[tokio::test]
async fn a_request_at_a_full_instance_is_shed_before_its_operation_is_resolved() {
    // Bun resolves the operation (pipeline/operation.ts) before it gates the backend call (proxy.ts), so an
    // undeclared operation on a full instance is a 404 there. The gateway checks its instance ceiling before the operation is
    // resolved, so the same request is a 503 at saturation. Hardening, recorded in rust-gateway-qualification
    // under the instance ceiling.
    let origin = Backend::start(|_| {
        (
            std::time::Duration::from_secs(2),
            StatusCode::OK,
            "text/plain",
            bytes::Bytes::from_static(b"ok"),
        )
    })
    .await;
    let mut plane = Plane::start(&[CAPPED], origin.addr).await;
    assert!(plane.poll().await.unwrap());
    let address = plane.address;
    let held =
        tokio::spawn(async move { call(address, "GET", "/it/solution/plain/pet", &[], "").await });
    eventually(async || plane.gateway.in_flight.load(Relaxed) == 1).await;

    // A path the route serves but no operation declares: the operation is resolved after the gate, so the shed wins.
    let shed = call(address, "GET", "/it/solution/plain/nope", &[], "").await;
    assert_eq!(shed.status, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(shed.json()["scope"], "instance");
    held.await.unwrap();
}

#[tokio::test]
async fn a_streamed_body_over_its_cap_names_the_owner_of_the_cap() {
    // inbound.ts, step 3 names the owner for a declared length; the streamed refusal names it too, which Bun's
    // `(enforced while streaming)` does not (pipeline/exchange.ts). Deliberate, recorded in rust-gateway-qualification.
    let backend = Backend::echo().await;
    let mut plane = plane_with_artifacts(&[VALIDATION], &[VALIDATION_BUNDLE], backend.addr).await;
    assert!(plane.poll().await.unwrap());
    let address = listen_http1(plane.gateway.clone()).await;
    // The route is keyed: the body is read, and refused as streamed, only once the caller is admitted.
    let key = fixture_key("always-blocking");
    let body = "x".repeat(4096);
    let request = format!(
        "POST {} HTTP/1.1\r\nhost: gateway\r\ncontent-type: application/json\r\nx-api-key: {key}\r\nx-tenant: acme\r\ntransfer-encoding: chunked\r\nconnection: close\r\n\r\n{:x}\r\n{}\r\n0\r\n\r\n",
        at("/always-blocking/orders?channel=web"),
        body.len(),
        body
    );
    let answer = raw(address, &[request.as_bytes()]).await;
    let text = String::from_utf8_lossy(&answer);
    assert!(text.starts_with("HTTP/1.1 413"), "{text}");
    assert!(
        text.contains(
            "body larger than 2048 bytes (enforced while streaming; this route's validate.always ceiling)"
        ),
        "{text}"
    );
}

#[tokio::test]
async fn a_soap_prefix_with_no_envelope_root_is_refused_in_the_scanner_words() {
    // shared/xml.ts, `scanEnvelope`: a prefix that ends before the root is `no SOAP Envelope found in the scanned
    // prefix`, which pipeline/operation.ts wraps as `the SOAP envelope was rejected: ...`. A prefix with a root and
    // no body child is the other sentence, `no operation element was found`.
    let backend = Backend::echo().await;
    let mut plane = plane_with_artifacts(&[SOAP_DOCUMENT], &[SOAP_BUNDLE], backend.addr).await;
    assert!(plane.poll().await.unwrap());
    let address = listen_http1(plane.gateway.clone()).await;
    let key = fixture_key("petstore-soap");

    let refused = call(
        address,
        "POST",
        &at("/petstore-soap/"),
        &[
            ("content-type", "text/xml; charset=utf-8"),
            ("x-api-key", key.as_str()),
        ],
        "<?xml version=\"1.0\"?>",
    )
    .await;
    // A SOAP route answers its refusals as a SOAP fault, so the sentence is read from the body as text.
    assert_eq!(refused.status, StatusCode::BAD_REQUEST);
    let text = String::from_utf8_lossy(&refused.body);
    assert!(
        text.contains(
            "the SOAP envelope was rejected: no SOAP Envelope found in the scanned prefix"
        ),
        "{text}"
    );
}

#[tokio::test]
async fn a_soap_body_over_limits_xml_max_bytes_names_that_limit_as_its_owner() {
    // The SOAP cap is the smallest of the route ceiling, the gateway ceiling and limits.xml.maxBytes (config.rs).
    // Bun reads xml.maxBytes only when it validates; the gateway refuses at the cap whether or not the schema is
    // enabled. Hardening, recorded in rust-gateway-qualification, and the owner is named so the caller is not told
    // the gateway's own ceiling refused it.
    let small = SOAP_DOCUMENT.replace(
        "\"maxBytes\":8388608,\"maxDepth\":32",
        "\"maxBytes\":1024,\"maxDepth\":32",
    );
    assert_ne!(
        small, SOAP_DOCUMENT,
        "the fixture carries the limit this test lowers"
    );
    let backend = Backend::echo().await;
    let mut plane = plane_with_artifacts(&[small.as_str()], &[SOAP_BUNDLE], backend.addr).await;
    assert!(plane.poll().await.unwrap());
    let address = listen_http1(plane.gateway.clone()).await;
    let key = fixture_key("petstore-soap");

    let refused = call(
        address,
        "POST",
        &at("/petstore-soap/"),
        &[
            ("content-type", "text/xml; charset=utf-8"),
            ("x-api-key", key.as_str()),
        ],
        &"x".repeat(2048),
    )
    .await;
    // As above, a SOAP route's refusal is a SOAP fault: the owner is read from the body as text.
    assert_eq!(refused.status, StatusCode::PAYLOAD_TOO_LARGE);
    let text = String::from_utf8_lossy(&refused.body);
    assert!(text.contains("body larger than 1024 bytes"), "{text}");
    assert!(text.contains("limits.xml.maxBytes"), "{text}");
}
