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
use std::{net::SocketAddr, sync::atomic::Ordering::Relaxed};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    sync::watch,
};
use tokio_tungstenite::{WebSocketStream, tungstenite::Message};

const STREAMING: &str = include_str!("../testdata/streaming.json");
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
