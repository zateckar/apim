//! Parity of the trace context, field by field (W3C Trace Context as the gateway continues it): a repeated
//! `traceparent` is one value, a repeated `tracestate` is forwarded as one, and vendor state is carried as the
//! bytes the caller sent. The table that records every row is `.data/parity-sweep-4c.md`; each case below names
//! the row it pins.

use super::*;

const ACCESSLOG: &str = include_str!("../testdata/accesslog.json");
const ARTIFACTS: &str = include_str!("../testdata/accesslog_artifacts.json");

const TRACE: &str = "4bf92f3577b34da6a3ce929d0e0e4736";
const CALLER_SPAN: &str = "00f067aa0ba902b7";

fn pet() -> String {
    format!("/accesslog/pet?sk={}", fixture_key("accesslog"))
}

/// A plane serving the `accesslog` API, polled once, so its document is the one answering.
async fn served() -> (Plane, Backend) {
    let backend = Backend::echo().await;
    let mut plane = Plane::start(&[ACCESSLOG], backend.addr).await;
    plane.fake.serve_artifacts(&artifacts(ARTIFACTS));
    assert!(plane.poll().await.unwrap());
    (plane, backend)
}

/// Row 24 (trace continuation): a `traceparent` the caller repeated is one malformed value, as the runtime's
/// `Headers.get` reads it (`00-…, 00-…` fails the trace grammar), so the gateway starts a new trace rather
/// than continuing either one.
#[tokio::test]
async fn a_repeated_traceparent_is_one_malformed_value_and_starts_a_new_trace() {
    let (plane, backend) = served().await;
    let caller = format!("00-{TRACE}-{CALLER_SPAN}-01");
    let answer = plane
        .get(
            &pet(),
            &[("traceparent", &caller), ("traceparent", &caller)],
        )
        .await;
    assert_eq!(answer.status, StatusCode::OK);

    let sent = backend.requests().remove(0);
    let forwarded = sent.header("traceparent").unwrap();
    assert!(forwarded.starts_with("00-"), "{forwarded}");
    assert!(!forwarded.contains(TRACE), "{forwarded}");
    assert!(!forwarded.contains(CALLER_SPAN), "{forwarded}");
}

/// Row 24 (tracestate): repeated `tracestate` values reach the backend as the one value Bun forwards, the
/// values joined with `, `.
#[tokio::test]
async fn a_repeated_tracestate_is_forwarded_as_one_joined_value() {
    let (plane, backend) = served().await;
    let caller = format!("00-{TRACE}-{CALLER_SPAN}-01");
    let answer = plane
        .get(
            &pet(),
            &[
                ("traceparent", &caller),
                ("tracestate", "a=1"),
                ("tracestate", "b=2"),
            ],
        )
        .await;
    assert_eq!(answer.status, StatusCode::OK);
    assert_eq!(
        backend.requests().remove(0).header("tracestate"),
        Some("a=1, b=2")
    );
}

/// Row 24 (tracestate): vendor state is opaque bytes. A value that is UTF-8 but not visible ASCII is forwarded
/// byte for byte, where a value that failed `to_str` used to be dropped.
#[tokio::test]
async fn a_tracestate_that_is_not_ascii_is_forwarded_byte_for_byte() {
    let (plane, backend) = served().await;
    let request = format!(
        "GET {} HTTP/1.1\r\nHost: 127.0.0.1\r\ntraceparent: 00-{TRACE}-{CALLER_SPAN}-01\r\n\
         tracestate: vendor=caf\u{e9}\r\nConnection: close\r\n\r\n",
        at(&pet())
    );
    let answer = raw(plane.address, &[request.as_bytes()]).await;
    assert_eq!(status_of(&answer), 200);

    let sent = backend.requests().remove(0);
    let state = sent
        .headers
        .get("tracestate")
        .expect("tracestate forwarded");
    assert_eq!(state.as_bytes(), "vendor=caf\u{e9}".as_bytes());
}
