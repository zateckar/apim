//! The streaming family: what a caller and a backend see of a `passthrough` route, SSE and
//! WebSocket alike. The documents are the control plane's own, written by `test/streaming.test.ts`
//! (`testdata/streaming*.json`): every route is named for the test that uses it, and the phases are
//! cumulative — `streaming_phase1` deletes the `sse-revoke` and `ws-revoke` subscriptions.
//! `streaming_limits` is a plane of its own with `maxConcurrentUpgrades: 1`.

use super::*;
use futures_util::{SinkExt, StreamExt};
use hyper::body::Incoming;
use std::{net::SocketAddr, sync::atomic::Ordering::Relaxed, time::Duration as StdDuration};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpStream,
    sync::watch,
};
use tokio_tungstenite::{WebSocketStream, tungstenite::Message};

const STREAMING: &str = include_str!("../testdata/streaming.json");
const STREAMING_PHASE1: &str = include_str!("../testdata/streaming_phase1.json");
const STREAMING_LIMITS: &str = include_str!("../testdata/streaming_limits.json");

/// The comment every real SSE server sends first, so the headers are on the wire before an event.
const PREAMBLE: &str = ": open\n\n";

/// The headers of a WebSocket handshake. A raw request needs them to be an upgrade at all: without
/// the key and version the gateway treats it as a plain GET, and the upgrade's own ceilings and
/// rejections never run.
const UPGRADE: &[(&str, &str)] = &[
    ("upgrade", "websocket"),
    ("connection", "Upgrade"),
    ("sec-websocket-version", "13"),
    ("sec-websocket-key", "dGhlIHNhbXBsZSBub25jZQ=="),
];

/// A backend-side event stream that begins with the preamble, as a real SSE origin does.
fn event_stream() -> (Feed, Body) {
    let (source, body) = feed();
    source.send(PREAMBLE);
    (source, body)
}

fn sse_answer(body: Body) -> Scripted {
    Scripted::Stream("text/event-stream", body)
}

/// Reads chunks until the answer ends or breaks, and returns everything delivered before that.
async fn drain_body(body: &mut Incoming) -> (String, Chunk) {
    let mut delivered = String::new();
    loop {
        match chunk_of(body).await {
            Chunk::Data(text) => delivered.push_str(&text),
            end => return (delivered, end),
        }
    }
}

// ----------------------------------------------------------------------------------------- SSE

#[tokio::test]
async fn the_http_deadline_ends_at_admission_and_stream_policy_governs_the_live_socket() {
    let (source, body) = event_stream();
    let origin = ScriptedOrigin::start(vec![sse_answer(body)]).await;
    let mut plane = Plane::start(&[STREAMING], origin.addr).await;
    assert!(plane.poll().await.unwrap());
    let key = fixture_key("sse-deadline");

    // The route's timeoutMs is 250 ms. The answer's headers arrive inside it; the stream does not.
    let mut answer = open(
        plane.address,
        &at("/sse-deadline/events"),
        &[("x-api-key", &key)],
    )
    .await;
    assert_eq!(answer.status(), StatusCode::OK);
    assert_eq!(
        chunk_of(answer.body_mut()).await,
        Chunk::Data(PREAMBLE.into())
    );
    assert_eq!(plane.gateway.streams.load(Relaxed), 1);

    tokio::time::sleep(StdDuration::from_millis(300)).await;
    source.send("data: after deadline\n\n");
    assert_eq!(
        chunk_of(answer.body_mut()).await,
        Chunk::Data("data: after deadline\n\n".into())
    );
    drop(source);
    assert_eq!(chunk_of(answer.body_mut()).await, Chunk::End);
    eventually(async || plane.gateway.streams.load(Relaxed) == 0).await;
}

#[tokio::test]
async fn an_event_reaches_the_client_before_the_backend_has_finished_the_stream() {
    let (source, body) = event_stream();
    let origin = ScriptedOrigin::start(vec![sse_answer(body)]).await;
    let mut plane = Plane::start(&[STREAMING], origin.addr).await;
    assert!(plane.poll().await.unwrap());
    let key = fixture_key("sse-plain");

    // The whole point: the response is readable while the backend still holds the stream open. A
    // gateway that buffered would hang here rather than fail an assertion.
    let mut answer = open(
        plane.address,
        &at("/sse-plain/events"),
        &[("x-api-key", &key)],
    )
    .await;
    assert_eq!(answer.status(), StatusCode::OK);
    assert_eq!(
        answer
            .headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok()),
        Some("text/event-stream")
    );
    assert_eq!(
        chunk_of(answer.body_mut()).await,
        Chunk::Data(PREAMBLE.into())
    );
    source.send("data: one\n\n");
    assert_eq!(
        chunk_of(answer.body_mut()).await,
        Chunk::Data("data: one\n\n".into())
    );
    source.send("data: two\n\n");
    assert_eq!(
        chunk_of(answer.body_mut()).await,
        Chunk::Data("data: two\n\n".into())
    );
    assert_eq!(plane.gateway.streams.load(Relaxed), 1);

    drop(source);
    assert_eq!(chunk_of(answer.body_mut()).await, Chunk::End);
    eventually(async || plane.gateway.streams.load(Relaxed) == 0).await;
}

#[tokio::test]
async fn the_byte_budget_ends_the_stream_and_the_over_budget_chunk_is_not_delivered() {
    let (source, body) = event_stream();
    let origin = ScriptedOrigin::start(vec![sse_answer(body)]).await;
    let mut plane = Plane::start(&[STREAMING], origin.addr).await;
    assert!(plane.poll().await.unwrap());
    let key = fixture_key("sse-budget");

    let mut answer = open(
        plane.address,
        &at("/sse-budget/events"),
        &[("x-api-key", &key)],
    )
    .await;
    assert_eq!(
        chunk_of(answer.body_mut()).await,
        Chunk::Data(PREAMBLE.into())
    );
    source.send("data: one\n\n");
    assert_eq!(
        chunk_of(answer.body_mut()).await,
        Chunk::Data("data: one\n\n".into())
    );

    // Not truncated to the budget: a half-event is worse than no event, so the chunk that crosses
    // the line is dropped whole and the stream ends.
    source.send(&format!("data: {}\n\n", "x".repeat(100)));
    let (delivered, end) = drain_body(answer.body_mut()).await;
    assert!(!delivered.contains("xxx"));
    assert!(matches!(end, Chunk::End | Chunk::Broken));
    eventually(async || plane.gateway.streams.load(Relaxed) == 0).await;
}

#[tokio::test]
async fn the_idle_timeout_bounds_silence_not_the_whole_stream() {
    let (source, body) = event_stream();
    let origin = ScriptedOrigin::start(vec![sse_answer(body)]).await;
    let mut plane = Plane::start(&[STREAMING], origin.addr).await;
    assert!(plane.poll().await.unwrap());
    let key = fixture_key("sse-idle");

    let mut answer = open(
        plane.address,
        &at("/sse-idle/events"),
        &[("x-api-key", &key)],
    )
    .await;
    assert_eq!(
        chunk_of(answer.body_mut()).await,
        Chunk::Data(PREAMBLE.into())
    );
    source.send("data: one\n\n");
    assert_eq!(
        chunk_of(answer.body_mut()).await,
        Chunk::Data("data: one\n\n".into())
    );

    // Half the one-second timeout later, an event re-arms it, so a busy stream is never closed for
    // being long, only for being quiet.
    tokio::time::sleep(StdDuration::from_millis(500)).await;
    source.send("data: two\n\n");
    assert_eq!(
        chunk_of(answer.body_mut()).await,
        Chunk::Data("data: two\n\n".into())
    );
    assert_eq!(plane.gateway.streams.load(Relaxed), 1);

    // Then silence: the stream ends on its own, with the feed still open.
    assert_eq!(chunk_of(answer.body_mut()).await, Chunk::End);
    eventually(async || plane.gateway.streams.load(Relaxed) == 0).await;
    drop(source);
}

#[tokio::test]
async fn max_connection_sec_closes_a_stream_that_is_still_busy() {
    let (source, body) = event_stream();
    let origin = ScriptedOrigin::start(vec![sse_answer(body)]).await;
    let mut plane = Plane::start(&[STREAMING], origin.addr).await;
    assert!(plane.poll().await.unwrap());
    let key = fixture_key("sse-lifetime");

    // Busy the whole time, so only the lifetime can end it: that is what makes a revoked credential
    // eventually stop working on a connection nothing re-authenticates.
    tokio::spawn(async move {
        loop {
            source.send(": ping\n\n");
            tokio::time::sleep(StdDuration::from_millis(100)).await;
        }
    });
    let mut answer = open(
        plane.address,
        &at("/sse-lifetime/events"),
        &[("x-api-key", &key)],
    )
    .await;
    let (delivered, end) = drain_body(answer.body_mut()).await;
    assert!(delivered.contains("ping"));
    assert_eq!(end, Chunk::End);
    eventually(async || plane.gateway.streams.load(Relaxed) == 0).await;
}

#[tokio::test]
async fn a_revoked_subscriptions_stream_is_closed_at_the_next_poll() {
    let (source, body) = event_stream();
    let origin = ScriptedOrigin::start(vec![sse_answer(body)]).await;
    let mut plane = Plane::start(&[STREAMING, STREAMING_PHASE1], origin.addr).await;
    assert!(plane.poll().await.unwrap());
    let key = fixture_key("sse-revoke");

    let mut answer = open(
        plane.address,
        &at("/sse-revoke/events"),
        &[("x-api-key", &key)],
    )
    .await;
    assert_eq!(
        chunk_of(answer.body_mut()).await,
        Chunk::Data(PREAMBLE.into())
    );
    source.send("data: one\n\n");
    assert_eq!(
        chunk_of(answer.body_mut()).await,
        Chunk::Data("data: one\n\n".into())
    );

    // The one place a config update reaches backwards into work already in flight.
    plane.fake.serve(1);
    assert!(plane.poll().await.unwrap());
    let (_, end) = drain_body(answer.body_mut()).await;
    assert_eq!(end, Chunk::End);
    eventually(async || plane.gateway.streams.load(Relaxed) == 0).await;
    drop(source);
}

#[tokio::test]
async fn a_stream_that_breaks_mid_way_is_not_retried_the_first_byte_has_already_gone() {
    let (source, body) = event_stream();
    let origin = ScriptedOrigin::start(vec![sse_answer(body)]).await;
    let mut plane = Plane::start(&[STREAMING], origin.addr).await;
    assert!(plane.poll().await.unwrap());
    let key = fixture_key("sse-retry");

    // Retries live before the response headers. Once a byte has been delivered the request is no
    // longer replayable: re-running it would repeat every event the client already saw.
    let mut answer = open(
        plane.address,
        &at("/sse-retry/events"),
        &[("x-api-key", &key)],
    )
    .await;
    assert_eq!(
        chunk_of(answer.body_mut()).await,
        Chunk::Data(PREAMBLE.into())
    );
    source.send("data: one\n\n");
    assert_eq!(
        chunk_of(answer.body_mut()).await,
        Chunk::Data("data: one\n\n".into())
    );

    source.fail();
    let (_, end) = drain_body(answer.body_mut()).await;
    assert!(matches!(end, Chunk::End | Chunk::Broken));
    eventually(async || plane.gateway.streams.load(Relaxed) == 0).await;
    assert_eq!(origin.calls(), 1);
}

#[tokio::test]
async fn a_retryable_failure_before_the_first_byte_still_retries() {
    let (source, body) = feed();
    source.send("data: after the retry\n\n");
    drop(source);
    let origin = ScriptedOrigin::start(vec![
        Scripted::Fixed(
            Status::SERVICE_UNAVAILABLE,
            "text/plain",
            Bytes::from_static(b"busy"),
        ),
        sse_answer(body),
    ])
    .await;
    let mut plane = Plane::start(&[STREAMING], origin.addr).await;
    assert!(plane.poll().await.unwrap());
    let key = fixture_key("sse-retry-503");

    let mut answer = open(
        plane.address,
        &at("/sse-retry-503/events"),
        &[("x-api-key", &key)],
    )
    .await;
    assert_eq!(answer.status(), StatusCode::OK);
    let (delivered, _) = drain_body(answer.body_mut()).await;
    assert!(delivered.contains("data: after the retry"));
    assert_eq!(origin.calls(), 2);
}

#[tokio::test]
async fn the_route_connection_ceiling_refuses_the_second_stream_with_503() {
    let (first, first_body) = event_stream();
    let (second, second_body) = event_stream();
    // The admission check is after the backend answers its headers, so the second request reaches
    // the origin too and needs an answer of its own.
    let origin = ScriptedOrigin::start(vec![sse_answer(first_body), sse_answer(second_body)]).await;
    let mut plane = Plane::start(&[STREAMING], origin.addr).await;
    assert!(plane.poll().await.unwrap());
    let key = fixture_key("sse-ceiling");

    let mut held = open(
        plane.address,
        &at("/sse-ceiling/events"),
        &[("x-api-key", &key)],
    )
    .await;
    assert_eq!(
        chunk_of(held.body_mut()).await,
        Chunk::Data(PREAMBLE.into())
    );
    assert_eq!(plane.gateway.streams.load(Relaxed), 1);

    let refused = open(
        plane.address,
        &at("/sse-ceiling/events"),
        &[("x-api-key", &key)],
    )
    .await;
    assert_eq!(refused.status(), StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(plane.gateway.streams.load(Relaxed), 1);
    drop((first, second));
}

#[tokio::test]
async fn the_route_connection_ceiling_names_the_route_and_sends_retry_after() {
    let (first, first_body) = event_stream();
    let (second, second_body) = event_stream();
    let origin = ScriptedOrigin::start(vec![sse_answer(first_body), sse_answer(second_body)]).await;
    let mut plane = Plane::start(&[STREAMING], origin.addr).await;
    assert!(plane.poll().await.unwrap());
    let key = fixture_key("sse-ceiling");
    let _held = open(
        plane.address,
        &at("/sse-ceiling/events"),
        &[("x-api-key", &key)],
    )
    .await;

    let refused = call(
        plane.address,
        "GET",
        &at("/sse-ceiling/events"),
        &[("x-api-key", &key)],
        "",
    )
    .await;
    assert_eq!(refused.header("retry-after"), Some("5"));
    assert!(refused.json()["detail"].as_str().is_some_and(|detail| {
        detail.contains("this route is at its concurrent-connection ceiling")
    }));
    drop((first, second));
}

#[tokio::test]
async fn the_instance_ceiling_refuses_the_second_stream_with_503() {
    let (first, first_body) = event_stream();
    let (second, second_body) = event_stream();
    let origin = ScriptedOrigin::start(vec![sse_answer(first_body), sse_answer(second_body)]).await;
    let mut plane = Plane::start(&[STREAMING_LIMITS], origin.addr).await;
    assert!(plane.poll().await.unwrap());
    let key = fixture_key("sse-plain");

    let mut held = open(
        plane.address,
        &at("/sse-plain/events"),
        &[("x-api-key", &key)],
    )
    .await;
    assert_eq!(
        chunk_of(held.body_mut()).await,
        Chunk::Data(PREAMBLE.into())
    );
    let refused = open(
        plane.address,
        &at("/sse-plain/events"),
        &[("x-api-key", &key)],
    )
    .await;
    assert_eq!(refused.status(), StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(plane.gateway.streams.load(Relaxed), 1);
    drop((first, second));
}

#[tokio::test]
async fn the_instance_ceiling_names_the_instance() {
    let (first, first_body) = event_stream();
    let (second, second_body) = event_stream();
    let origin = ScriptedOrigin::start(vec![sse_answer(first_body), sse_answer(second_body)]).await;
    let mut plane = Plane::start(&[STREAMING_LIMITS], origin.addr).await;
    assert!(plane.poll().await.unwrap());
    let key = fixture_key("sse-plain");
    let _held = open(
        plane.address,
        &at("/sse-plain/events"),
        &[("x-api-key", &key)],
    )
    .await;

    let refused = call(
        plane.address,
        "GET",
        &at("/sse-plain/events"),
        &[("x-api-key", &key)],
        "",
    )
    .await;
    assert!(refused.json()["detail"].as_str().is_some_and(|detail| {
        detail.contains("this gateway instance is at its concurrent-stream ceiling")
    }));
    assert_eq!(refused.status, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(refused.header("retry-after"), Some("5"));
    drop((first, second));
}

/// The demo backend's bounded event stream, against a Rust origin: three events arrive one by one
/// and the stream ends when the origin is done. (The test reads the petstore's `x-backend-
/// instance` header as well; that header is the demo's own and is not gateway behaviour.)
#[tokio::test]
async fn a_bounded_event_stream_arrives_event_by_event_and_closes_itself() {
    let (source, body) = event_stream();
    let origin = ScriptedOrigin::start(vec![sse_answer(body)]).await;
    let mut plane = Plane::start(&[STREAMING], origin.addr).await;
    assert!(plane.poll().await.unwrap());
    let key = fixture_key("sse-plain");

    let mut answer = open(
        plane.address,
        &at("/sse-plain/events"),
        &[("x-api-key", &key)],
    )
    .await;
    assert_eq!(answer.status(), StatusCode::OK);
    assert_eq!(
        chunk_of(answer.body_mut()).await,
        Chunk::Data(PREAMBLE.into())
    );
    for seq in 1..=3 {
        source.send(&format!("event: pet\ndata: {{\"seq\":{seq}}}\n\n"));
        assert_eq!(
            chunk_of(answer.body_mut()).await,
            Chunk::Data(format!("event: pet\ndata: {{\"seq\":{seq}}}\n\n"))
        );
    }
    drop(source);
    assert_eq!(chunk_of(answer.body_mut()).await, Chunk::End);
    eventually(async || plane.gateway.streams.load(Relaxed) == 0).await;
}

// ------------------------------------------------------------------------------------ WebSocket

/// Serves `plane` over HTTP/1.x with upgrades, the way the production listener does.
async fn ws_listener(plane: &Plane) -> SocketAddr {
    listen_http1(plane.gateway.clone()).await
}

/// An origin that reads each request and answers with `answer`, whatever it asked for: a backend
/// that refuses the upgrade in its own words.
async fn answering_origin(answer: &'static [u8]) -> SocketAddr {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(async move {
        while let Ok((mut socket, _)) = listener.accept().await {
            tokio::spawn(async move {
                let mut request = vec![0; 8192];
                let _ = socket.read(&mut request).await;
                let _ = socket.write_all(answer).await;
            });
        }
    });
    address
}

/// The close a client is left with: its code as a number, and its reason.
async fn closed_with(socket: &mut WebSocketStream<TcpStream>) -> (u16, String) {
    match socket.next().await {
        Some(Ok(Message::Close(Some(frame)))) => (u16::from(frame.code), frame.reason.to_string()),
        other => panic!("expected a close frame, got {other:?}"),
    }
}

#[tokio::test]
async fn a_stalled_upstream_upgrade_is_answered_101_then_closes_1011_backend_timeout() {
    // The 101 is written as soon as the request side has run, and only then is the backend opened. A backend
    // that never releases its handshake therefore closes the client at the route's deadline, not with a
    // 504 (backend-integration-surface, "An upstream WebSocket handshake stalls").
    let (_release, gate) = watch::channel(false);
    let origin = ws_origin(Some(gate)).await;
    let mut plane = Plane::start(&[STREAMING], origin.addr).await;
    assert!(plane.poll().await.unwrap());
    let address = ws_listener(&plane).await;
    let key = fixture_key("ws-stall");

    let mut socket = ws_connect(address, &at(&format!("/ws-stall/ws?key={key}")))
        .await
        .expect("the upgrade is accepted before the backend answers");
    assert_eq!(
        closed_with(&mut socket).await,
        (1011, "backend-timeout".to_owned())
    );
    eventually(async || plane.gateway.streams.load(Relaxed) == 0).await;
}

#[tokio::test]
async fn a_backend_that_refuses_the_upgrade_closes_the_client_1000_backend_after_the_101() {
    let refusal = answering_origin(
        b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
    )
    .await;
    let mut plane = Plane::start(&[STREAMING], refusal).await;
    assert!(plane.poll().await.unwrap());
    let address = ws_listener(&plane).await;
    let key = fixture_key("ws-plain");

    let mut socket = ws_connect(address, &at(&format!("/ws-plain/ws?key={key}")))
        .await
        .expect("the client is switched before the backend has said anything");
    assert_eq!(closed_with(&mut socket).await, (1000, "backend".to_owned()));
}

#[tokio::test]
async fn a_backend_that_cannot_be_reached_closes_the_client_1000_backend_after_the_101() {
    // A port nothing listens on: the connection is refused, which the gateway sees as the socket's error.
    let unreachable = {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        listener.local_addr().unwrap()
    };
    let mut plane = Plane::start(&[STREAMING], unreachable).await;
    assert!(plane.poll().await.unwrap());
    let address = ws_listener(&plane).await;
    let key = fixture_key("ws-plain");

    let mut socket = ws_connect(address, &at(&format!("/ws-plain/ws?key={key}")))
        .await
        .expect("the client is switched before the backend has been reached");
    assert_eq!(closed_with(&mut socket).await, (1000, "backend".to_owned()));
}

#[tokio::test]
async fn messages_sent_before_the_backend_opens_arrive_in_order_once_it_does() {
    // The client's messages are held until the backend is open, then sent
    // them on in the order they came.
    let (release, gate) = watch::channel(false);
    let origin = ws_origin(Some(gate)).await;
    let mut plane = Plane::start(&[STREAMING], origin.addr).await;
    assert!(plane.poll().await.unwrap());
    let address = ws_listener(&plane).await;
    let key = fixture_key("ws-stall");

    let mut socket = ws_connect(address, &at(&format!("/ws-stall/ws?key={key}")))
        .await
        .expect("the upgrade is accepted before the backend answers");
    for text in ["first", "second", "third"] {
        socket.send(Message::Text(text.into())).await.unwrap();
    }
    tokio::time::sleep(StdDuration::from_millis(100)).await;
    assert!(origin.received.lock().unwrap().is_empty());

    release.send(true).unwrap();
    for expected in ["echo:first", "echo:second", "echo:third"] {
        match socket.next().await {
            Some(Ok(Message::Text(text))) => assert_eq!(text.as_str(), expected),
            other => panic!("expected {expected}, got {other:?}"),
        }
    }
    assert_eq!(
        *origin.received.lock().unwrap(),
        ["first", "second", "third"]
    );
}

#[tokio::test]
async fn a_client_that_floods_a_stalled_backend_is_closed_1013_before_it_opens() {
    // The hold is bounded at 32 messages (MAX_PENDING_MESSAGES): one more is a backpressure
    // close, and the backend is never opened for them.
    let (_release, gate) = watch::channel(false);
    let origin = ws_origin(Some(gate)).await;
    let mut plane = Plane::start(&[STREAMING], origin.addr).await;
    assert!(plane.poll().await.unwrap());
    let address = ws_listener(&plane).await;
    let key = fixture_key("ws-stall");

    let mut socket = ws_connect(address, &at(&format!("/ws-stall/ws?key={key}")))
        .await
        .expect("the upgrade is accepted before the backend answers");
    for n in 0..33 {
        let _ = socket.send(Message::Text(format!("m{n}").into())).await;
    }
    assert_eq!(
        closed_with(&mut socket).await,
        (1013, "backpressure".to_owned())
    );
    assert!(origin.received.lock().unwrap().is_empty());
}

#[tokio::test]
async fn a_client_that_stops_reading_is_closed_1013_after_the_send_wait() {
    // The echo answers every message, and this client never reads them, so the reply backs up against its
    // socket. The gateway waits ten seconds for the client to take the next message before it closes the
    // client `1013 backpressure` (rust-gateway-qualification, "A WebSocket client that cannot keep up").
    let origin = ws_origin(None).await;
    let mut plane = Plane::start(&[STREAMING], origin.addr).await;
    assert!(plane.poll().await.unwrap());
    let address = ws_listener(&plane).await;
    let key = fixture_key("ws-plain");
    let mut socket = ws_connect(address, &at(&format!("/ws-plain/ws?key={key}")))
        .await
        .expect("the upgrade is accepted");

    // 32 MiB in 64 KiB messages: far more than the two socket buffers hold, so the send wait is reached.
    let payload = "x".repeat(64 << 10);
    let started = std::time::Instant::now();
    let _ = tokio::time::timeout(StdDuration::from_secs(60), async {
        for _ in 0..512 {
            if socket
                .send(Message::Text(payload.clone().into()))
                .await
                .is_err()
            {
                break;
            }
        }
    })
    .await;
    // Echoes queued before the close are still in the socket, so they are skipped. The gateway drops the
    // socket while this client still has unread input, and the kernel can reset the connection before the
    // client reads the close frame; that reset is the other way this end can look. Either way the tunnel
    // ended after the send wait, which is what the timing check below pins.
    let close = tokio::time::timeout(StdDuration::from_secs(60), async {
        loop {
            match socket.next().await {
                Some(Ok(
                    Message::Ping(_) | Message::Pong(_) | Message::Text(_) | Message::Binary(_),
                )) => continue,
                Some(Ok(Message::Close(Some(frame)))) => {
                    break (u16::from(frame.code), frame.reason.to_string());
                }
                Some(Err(_)) | None => break (0, "reset".to_owned()),
                other => panic!("expected the 1013 close or a reset, got {other:?}"),
            }
        }
    })
    .await
    .expect("the tunnel ends");
    assert!(
        close == (1013, "backpressure".to_owned()) || close.1 == "reset",
        "closed with {close:?}"
    );
    assert!(
        started.elapsed() >= StdDuration::from_secs(9),
        "the close came before the send wait ran out"
    );
}

#[tokio::test]
async fn the_upgrade_runs_the_request_pipeline_first_no_key_no_socket() {
    let origin = ws_origin(None).await;
    let mut plane = Plane::start(&[STREAMING], origin.addr).await;
    assert!(plane.poll().await.unwrap());
    let address = ws_listener(&plane).await;

    let refused = call(address, "GET", &at("/ws-plain/ws"), UPGRADE, "").await;
    assert_eq!(refused.status, StatusCode::UNAUTHORIZED);
    // Nothing reached the backend and nothing was registered: a refused upgrade costs exactly one
    // rejection, not a connection.
    assert!(origin.upgrades.lock().unwrap().is_empty());
    assert_eq!(plane.gateway.streams.load(Relaxed), 0);
    assert!(ws_connect(address, &at("/ws-plain/ws")).await.is_err());
}

#[tokio::test]
async fn ip_allow_and_rate_limit_are_enforced_before_the_101() {
    let origin = ws_origin(None).await;
    let mut plane = Plane::start(&[STREAMING], origin.addr).await;
    assert!(plane.poll().await.unwrap());
    let address = ws_listener(&plane).await;
    let key = fixture_key("ws-ip");

    // ipAllow names 10/8 and every caller here is 127.0.0.1, so the pipeline stops at step four.
    let blocked = call(
        address,
        "GET",
        &at(&format!("/ws-ip/ws?key={key}")),
        UPGRADE,
        "",
    )
    .await;
    assert_eq!(blocked.status, StatusCode::FORBIDDEN);
    assert!(origin.upgrades.lock().unwrap().is_empty());

    // The rate limit is spent by the first upgrade the pipeline admits, and the second is refused.
    let key = fixture_key("ws-limited");
    let first = ws_connect(address, &at(&format!("/ws-limited/ws?key={key}"))).await;
    assert!(first.is_ok(), "the first upgrade is admitted: {first:?}");
    let limited = call(
        address,
        "GET",
        &at(&format!("/ws-limited/ws?key={key}")),
        UPGRADE,
        "",
    )
    .await;
    assert_eq!(limited.status, StatusCode::TOO_MANY_REQUESTS);
    assert!(
        limited
            .header("retry-after")
            .is_some_and(|value| !value.is_empty())
    );
}

#[tokio::test]
async fn bytes_flow_both_ways_and_the_connection_is_counted_once_when_it_ends() {
    let origin = ws_origin(None).await;
    let mut plane = Plane::start(&[STREAMING], origin.addr).await;
    assert!(plane.poll().await.unwrap());
    let address = ws_listener(&plane).await;
    let key = fixture_key("ws-plain");

    let mut socket = ws_connect(address, &at(&format!("/ws-plain/ws?key={key}")))
        .await
        .unwrap();
    eventually(async || plane.gateway.streams.load(Relaxed) == 1).await;

    socket.send(Message::Text("hello".into())).await.unwrap();
    match socket.next().await {
        Some(Ok(Message::Text(text))) => assert_eq!(text.as_str(), "echo:hello"),
        other => panic!("expected the echo, got {other:?}"),
    }
    assert_eq!(origin.received.lock().unwrap().as_slice(), ["hello"]);
    // The upgrade carried this gateway's own forwarding headers, and the address is the one the
    // socket reported: no proxy is configured, so nothing the caller sent is trusted.
    let upgrades = origin.upgrades.lock().unwrap().clone();
    assert!(
        upgrades[0]
            .get("x-forwarded-for")
            .is_some_and(|value| value.to_str().unwrap_or_default().contains("127.0.0.1"))
    );
    assert_eq!(upgrades[0].get("x-forwarded-proto").unwrap(), "http");

    socket.close(None).await.unwrap();
    while socket.next().await.is_some() {}
    eventually(async || plane.gateway.streams.load(Relaxed) == 0).await;
    // One record, at the 101 the client received, with both directions counted.
    let closed = series_with(&plane.gateway, "stream-closed");
    assert_eq!(closed.len(), 1, "{closed:?}");
    assert_eq!(closed[0]["status"], 101);
    assert_eq!(closed[0]["count"], 1);
    assert_eq!(closed[0]["bytesIn"], 5);
    assert_eq!(closed[0]["bytesOut"], 10);
    assert!(
        closed[0]["subscriptionId"]
            .as_str()
            .is_some_and(|id| !id.is_empty())
    );
}

#[tokio::test]
async fn a_revoked_subscription_is_closed_with_1008_at_the_next_poll() {
    let origin = ws_origin(None).await;
    let mut plane = Plane::start(&[STREAMING, STREAMING_PHASE1], origin.addr).await;
    assert!(plane.poll().await.unwrap());
    let address = ws_listener(&plane).await;
    let key = fixture_key("ws-revoke");

    let mut socket = ws_connect(address, &at(&format!("/ws-revoke/ws?key={key}")))
        .await
        .unwrap();
    eventually(async || plane.gateway.streams.load(Relaxed) == 1).await;

    plane.fake.serve(1);
    assert!(plane.poll().await.unwrap());
    // 1008 is "policy violation", which is what a revocation is from the client's side.
    match socket.next().await {
        Some(Ok(Message::Close(Some(frame)))) => {
            assert_eq!(u16::from(frame.code), 1008);
            assert_eq!(frame.reason.as_str(), "revoked");
        }
        other => panic!("expected a 1008 close, got {other:?}"),
    }
}

#[tokio::test]
async fn max_connection_sec_forces_the_reconnect_that_re_authenticates() {
    let origin = ws_origin(None).await;
    let mut plane = Plane::start(&[STREAMING], origin.addr).await;
    assert!(plane.poll().await.unwrap());
    let address = ws_listener(&plane).await;
    let key = fixture_key("ws-lifetime");

    let mut socket = ws_connect(address, &at(&format!("/ws-lifetime/ws?key={key}")))
        .await
        .unwrap();
    match socket.next().await {
        Some(Ok(Message::Close(Some(frame)))) => {
            assert_eq!(u16::from(frame.code), 1000);
            assert_eq!(frame.reason.as_str(), "max-connection");
        }
        other => panic!("expected a 1000 close, got {other:?}"),
    }
}

#[tokio::test]
async fn the_idle_timeout_closes_a_silent_socket_and_traffic_re_arms_it() {
    let origin = ws_origin(None).await;
    let mut plane = Plane::start(&[STREAMING], origin.addr).await;
    assert!(plane.poll().await.unwrap());
    let address = ws_listener(&plane).await;
    let key = fixture_key("ws-idle");

    let mut socket = ws_connect(address, &at(&format!("/ws-idle/ws?key={key}")))
        .await
        .unwrap();
    tokio::time::sleep(StdDuration::from_millis(500)).await;
    socket
        .send(Message::Text("still here".into()))
        .await
        .unwrap();
    assert!(matches!(socket.next().await, Some(Ok(Message::Text(_)))));

    // Re-armed by that exchange, so the socket outlives the first timeout.
    tokio::time::sleep(StdDuration::from_millis(700)).await;
    assert_eq!(plane.gateway.streams.load(Relaxed), 1);
    match socket.next().await {
        Some(Ok(Message::Close(Some(frame)))) => assert_eq!(frame.reason.as_str(), "idle"),
        other => panic!("expected an idle close, got {other:?}"),
    }
}

#[tokio::test]
async fn the_byte_budget_counts_both_directions_together() {
    // 24 bytes: "hello" in and "echo:hello" back is 15, so the second exchange crosses it.
    let origin = ws_origin(None).await;
    let mut plane = Plane::start(&[STREAMING], origin.addr).await;
    assert!(plane.poll().await.unwrap());
    let address = ws_listener(&plane).await;
    let key = fixture_key("ws-budget");

    let mut socket = ws_connect(address, &at(&format!("/ws-budget/ws?key={key}")))
        .await
        .unwrap();
    socket.send(Message::Text("hello".into())).await.unwrap();
    assert!(matches!(socket.next().await, Some(Ok(Message::Text(_)))));
    socket.send(Message::Text("hello".into())).await.unwrap();
    match socket.next().await {
        Some(Ok(Message::Close(Some(frame)))) => assert_eq!(frame.reason.as_str(), "byte-budget"),
        other => panic!("expected a byte-budget close, got {other:?}"),
    }
}

#[tokio::test]
async fn the_route_upgrade_ceiling_refuses_a_second_upgrade_before_the_backend_sees_it() {
    let origin = ws_origin(None).await;
    let mut plane = Plane::start(&[STREAMING], origin.addr).await;
    assert!(plane.poll().await.unwrap());
    let address = ws_listener(&plane).await;
    let key = fixture_key("ws-ceiling");

    let _held = ws_connect(address, &at(&format!("/ws-ceiling/ws?key={key}")))
        .await
        .unwrap();
    eventually(async || origin.upgrades.lock().unwrap().len() == 1).await;

    // A refused upgrade never reaches the backend, so the ceiling protects the backend too.
    let refused = call(
        address,
        "GET",
        &at(&format!("/ws-ceiling/ws?key={key}")),
        UPGRADE,
        "",
    )
    .await;
    assert_eq!(refused.status, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(origin.upgrades.lock().unwrap().len(), 1);
    assert!(
        ws_connect(address, &at(&format!("/ws-ceiling/ws?key={key}")))
            .await
            .is_err()
    );
}

#[tokio::test]
async fn the_route_upgrade_ceiling_names_the_route() {
    let origin = ws_origin(None).await;
    let mut plane = Plane::start(&[STREAMING], origin.addr).await;
    assert!(plane.poll().await.unwrap());
    let address = ws_listener(&plane).await;
    let key = fixture_key("ws-ceiling");
    let _held = ws_connect(address, &at(&format!("/ws-ceiling/ws?key={key}")))
        .await
        .unwrap();
    let refused = call(
        address,
        "GET",
        &at(&format!("/ws-ceiling/ws?key={key}")),
        UPGRADE,
        "",
    )
    .await;
    assert!(refused.json()["detail"].as_str().is_some_and(|detail| {
        detail.contains("this route is at its concurrent-connection ceiling")
    }));
    assert_eq!(refused.header("retry-after"), Some("5"));
}

#[tokio::test]
async fn the_instance_upgrade_ceiling_is_separate_from_the_routes() {
    let origin = ws_origin(None).await;
    let mut plane = Plane::start(&[STREAMING_LIMITS], origin.addr).await;
    assert!(plane.poll().await.unwrap());
    let address = ws_listener(&plane).await;
    let key = fixture_key("ws-plain");

    let _held = ws_connect(address, &at(&format!("/ws-plain/ws?key={key}")))
        .await
        .unwrap();
    eventually(async || plane.gateway.streams.load(Relaxed) == 1).await;
    // The route has no ceiling of its own, so the refusal is the instance's.
    let refused = call(
        address,
        "GET",
        &at(&format!("/ws-plain/ws?key={key}")),
        UPGRADE,
        "",
    )
    .await;
    assert_eq!(refused.status, StatusCode::SERVICE_UNAVAILABLE);
}

#[tokio::test]
async fn shutdown_closes_every_open_stream_with_1000() {
    let origin = ws_origin(None).await;
    let mut plane = Plane::start(&[STREAMING], origin.addr).await;
    assert!(plane.poll().await.unwrap());
    let address = ws_listener(&plane).await;
    let key = fixture_key("ws-plain");

    let mut socket = ws_connect(address, &at(&format!("/ws-plain/ws?key={key}")))
        .await
        .unwrap();
    eventually(async || plane.gateway.streams.load(Relaxed) == 1).await;

    // A stream outlives the request that opened it, so shutdown ends it explicitly: `serve` sets the
    // same flag when the stop signal arrives.
    plane
        .gateway
        .stream_access
        .send_modify(|access| access.stopping = true);
    match socket.next().await {
        Some(Ok(Message::Close(Some(frame)))) => {
            assert_eq!(u16::from(frame.code), 1000);
            assert_eq!(frame.reason.as_str(), "shutdown");
        }
        other => panic!("expected a shutdown close, got {other:?}"),
    }
    eventually(async || plane.gateway.streams.load(Relaxed) == 0).await;
}

// The tests for a partly-written upgrade (a client sending 700 KiB while the backend's 101 is
// pending, closed 1013 'backpressure') and for the upgrade's byte budget before the 101 are not
// ported: Rust relays no client bytes before the backend has upgraded, so there is no pending
// window to bound. The backpressure close after the 101 is the timed send in `Tunnel::run`.
