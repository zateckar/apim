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
    let sender = log.sender();
    sender
        .send(crate::access_log::Line {
            value: json!({"requestId": "r1", "status": 200}),
            max_bytes: 134_217_728,
            keep: 5,
        })
        .await
        .unwrap();

    // The line is queued, and then the last sender goes: the log task drains the queue and ends.
    drop(sender);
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
