//! The shutdown family: an orderly stop must not lose the access log. The signal handling itself is
//! `main`'s and is exercised by the lifecycle suite; these tests cover what the stop path relies on,
//! which is the log task writing every line queued before its last sender goes.

use super::*;
use std::{
    fs,
    path::{Path, PathBuf},
};

/// A directory no other test or run shares, created empty.
fn scratch_dir(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("apim-shutdown-{}-{name}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    dir
}

fn written(path: &Path) -> Vec<Value> {
    fs::read_to_string(path)
        .unwrap_or_default()
        .lines()
        .map(|line| serde_json::from_str(line).expect("each line is a JSON object"))
        .collect()
}

#[tokio::test]
async fn closing_the_access_log_writes_the_lines_still_queued() {
    let dir = scratch_dir("close");
    let path = dir.join("close.log");
    let (log, task) = crate::access_log::Log::spawn(Some(path.clone())).unwrap();
    let queue = log.reserve().await.unwrap();
    queue.send(crate::access_log::Line {
        value: crate::access_log::Record::Other(json!({"requestId": "r1", "status": 200})),
        max_bytes: 134_217_728,
        keep: 5,
    });

    // The line is queued, and then the last sender goes: the log task drains the queue and ends.
    drop(queue);
    drop(log);
    task.await.unwrap();
    assert_eq!(
        written(&path),
        vec![json!({"requestId": "r1", "status": 200})]
    );
    let _ = fs::remove_dir_all(dir);
}

#[tokio::test]
async fn the_gateways_stop_flushes_the_lines_it_logged() {
    let dir = scratch_dir("stop");
    let path = dir.join("stop.log");
    let (log, task) = crate::access_log::Log::spawn(Some(path.clone())).unwrap();
    // No snapshot: the request is refused, and a refused request is still a line, which is the
    // compliance question more often than "a call succeeded".
    let mut gateway = test_gateway("shutdown-1").build();
    gateway.log = Some(log);
    let gateway = Arc::new(gateway);
    let (address, listener) = listen(gateway.clone()).await;

    // `Connection: close` ends the connection after the answer, so nothing holds the gateway.
    let answer = raw(
        address,
        &[b"GET /nothing-here HTTP/1.1\r\nHost: gateway\r\nConnection: close\r\n\r\n"],
    )
    .await;
    assert!(status_of(&answer) >= 400, "refused: {}", status_of(&answer));

    // What `serve` does once the listener and the peers are gone: the last reference to the gateway
    // goes, the log's last sender with it, and the log task is awaited before the process exits.
    listener.abort();
    drop(gateway);
    task.await.unwrap();
    let lines = written(&path);
    assert_eq!(lines.len(), 1, "{lines:?}");
    assert!(lines[0].to_string().contains("/nothing-here"));
    let _ = fs::remove_dir_all(dir);
}

// ------------------------------------------------------------------------------ the wind-down

const STREAMING: &str = include_str!("../testdata/streaming.json");

/// One event stream open through a gateway, with its first event read.
async fn streaming_plane() -> (Plane, Feed, Response<hyper::body::Incoming>) {
    let (source, body) = feed();
    source.send("data: one\n\n");
    let origin = ScriptedOrigin::start(vec![Scripted::Stream("text/event-stream", body)]).await;
    let mut plane = Plane::start(&[STREAMING], origin.addr).await;
    assert!(plane.poll().await.unwrap());
    let key = fixture_key("sse-plain");
    let path = at("/sse-plain/events");
    let mut answer = open(plane.address, &path, &[("x-api-key", &key)]).await;
    let first = chunk_of(answer.body_mut()).await;
    assert_eq!(first, Chunk::Data("data: one\n\n".into()));
    (plane, source, answer)
}

/// `wind_down` as `serve` runs it, over no connections of its own: the stream count is what it waits for here.
fn stopping(
    gateway: Arc<Gateway>,
    streams: Duration,
    limit: Duration,
) -> tokio::task::JoinHandle<bool> {
    tokio::spawn(async move {
        crate::wind_down(&gateway, &mut tokio::task::JoinSet::new(), streams, limit).await
    })
}

#[tokio::test]
async fn an_event_stream_that_ends_within_the_wait_is_delivered_whole() {
    let (plane, source, mut answer) = streaming_plane().await;
    let started = Instant::now();
    let long = Duration::from_secs(60);
    let stopped = stopping(plane.gateway.clone(), long, long);
    tokio::time::sleep(Duration::from_millis(300)).await;
    source.send("data: two\n\n");
    let second = chunk_of(answer.body_mut()).await;
    assert_eq!(second, Chunk::Data("data: two\n\n".into()));
    drop(source);
    assert_eq!(chunk_of(answer.body_mut()).await, Chunk::End);
    assert!(stopped.await.unwrap());
    // It waits for the streams, not for the clock.
    assert!(started.elapsed() < Duration::from_secs(10));
}

#[tokio::test]
async fn an_event_stream_past_the_wait_is_broken_off_rather_than_ended() {
    let (plane, _source, mut answer) = streaming_plane().await;
    let wait = Duration::from_millis(300);
    let stopped = stopping(plane.gateway.clone(), wait, Duration::from_secs(60));
    // A clean end would pass half an answer off as the whole.
    assert_eq!(chunk_of(answer.body_mut()).await, Chunk::Broken);
    assert!(stopped.await.unwrap());
}

#[tokio::test]
async fn a_websocket_is_closed_at_once_when_the_gateway_stops() {
    use futures_util::StreamExt;
    let origin = ws_origin(None).await;
    let mut plane = Plane::start(&[STREAMING], origin.addr).await;
    assert!(plane.poll().await.unwrap());
    let address = listen_http1(plane.gateway.clone()).await;
    let key = fixture_key("ws-plain");
    let mut socket = ws_connect(address, &at(&format!("/ws-plain/ws?key={key}")))
        .await
        .unwrap();
    eventually(async || plane.gateway.streams.load(Relaxed) == 1).await;

    let long = Duration::from_secs(60);
    let stopped = stopping(plane.gateway.clone(), long, long);
    let frame = tokio::time::timeout(Duration::from_secs(5), socket.next())
        .await
        .expect("closed at once, not after the wait for event streams");
    match frame {
        Some(Ok(tokio_tungstenite::tungstenite::Message::Close(Some(frame)))) => assert_eq!(
            (u16::from(frame.code), frame.reason.to_string()),
            (1000, "shutdown".to_owned())
        ),
        other => panic!("expected a shutdown close, got {other:?}"),
    }
    assert!(stopped.await.unwrap());
}

#[tokio::test]
async fn a_wind_down_that_does_not_finish_says_so() {
    let gateway = test_gateway("stuck").build_arc();
    let mut peers = tokio::task::JoinSet::new();
    peers.spawn(std::future::pending::<()>());
    let short = Duration::from_millis(50);
    assert!(!crate::wind_down(&gateway, &mut peers, short, 2 * short).await);
}
