//! The access log as the gateway writes it: one line per request whatever the answer, what a line may
//! and may not carry, the trace it continues, the body window, the validation line and the files it
//! rotates. The documents are the control plane's own (`test/accesslog.test.ts` writes them):
//! `accesslog.json` has no body window, `accesslog_phase1.json` opens one on the `accesslog` API and
//! `accesslog_phase2.json` closes it again.

use super::*;
use std::collections::HashMap;

const ACCESSLOG: &str = include_str!("../testdata/accesslog.json");
const WINDOW_OPEN: &str = include_str!("../testdata/accesslog_phase1.json");
const WINDOW_CLOSED: &str = include_str!("../testdata/accesslog_phase2.json");
/// The compiled schema of the validated route, by digest: what the control plane serves for it.
const ARTIFACTS: &str = include_str!("../testdata/accesslog_artifacts.json");

const TRACE: &str = "4bf92f3577b34da6a3ce929d0e0e4736";
const CALLER_SPAN: &str = "00f067aa0ba902b7";
const SECRET_BODY: &str = r#"{"name":"Rex","password":"hunter2"}"#;

/// The subscription key of the `accesslog` API, which the document authorises: a query parameter.
fn pet() -> String {
    format!("/accesslog/pet?sk={}", fixture_key("accesslog"))
}

/// A plane for `texts`, whose gateway writes its access log to a file of this test's own. Polled
/// once, so the first document is the one it serves.
async fn logged(name: &str, texts: &[&str]) -> (Plane, Backend, std::path::PathBuf) {
    let backend = Backend::echo().await;
    let path = scratch_path(&format!("{name}.log"));
    let mut plane =
        Plane::start_configured(texts, backend.addr, |gateway| access_log_to(gateway, &path)).await;
    plane.fake.serve_artifacts(&artifacts(ARTIFACTS));
    assert!(plane.poll().await.unwrap());
    (plane, backend, path)
}

/// Waits until the file holds `count` lines, then returns them all.
async fn lines_once(path: &std::path::Path, count: usize) -> Vec<Value> {
    eventually(async || log_lines(path).len() >= count).await;
    log_lines(path)
}

/// The resource id of the route published at `base_path` (with the fixture domain).
fn route_id(plane: &Plane, base_path: &str) -> String {
    plane.documents[0]["routes"]
        .as_array()
        .unwrap()
        .iter()
        .find(|route| route["basePath"] == base_path)
        .unwrap()["resourceId"]
        .as_str()
        .unwrap()
        .to_owned()
}

/// The subscription id of the subscription to the product named `product`.
fn subscription_id(plane: &Plane, product: &str) -> String {
    plane.documents[0]["subscriptions"]
        .as_array()
        .unwrap()
        .iter()
        .find(|subscription| subscription["productName"] == product)
        .unwrap()["id"]
        .as_str()
        .unwrap()
        .to_owned()
}

fn is_hex(text: &str, len: usize) -> bool {
    text.len() == len
        && text
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

// ------------------------------------------------------------------------------- redaction

#[test]
fn the_route_key_parameter_and_credential_shaped_names_are_redacted_by_name() {
    let query = crate::access_log::redact_query(
        Some("sk=secret&token=abc&api_key=xyz&sort_key=name&page=2"),
        Some("sk"),
    );
    let pairs: HashMap<String, String> =
        form_urlencoded::parse(query.trim_start_matches('?').as_bytes())
            .map(|(key, value)| (key.into_owned(), value.into_owned()))
            .collect();
    assert_eq!(pairs["sk"], "***");
    assert_eq!(pairs["token"], "***");
    assert_eq!(pairs["api_key"], "***");
    // Matched whole and case-insensitively: `sort_key` is not a key, and a substring rule would have
    // redacted it and made the rest of the query useless for debugging.
    assert_eq!(pairs["sort_key"], "name");
    assert_eq!(pairs["page"], "2");
}

#[test]
fn a_query_with_nothing_to_redact_is_left_exactly_as_it_arrived() {
    assert_eq!(
        crate::access_log::redact_query(Some("a=1&b=2"), None),
        "?a=1&b=2"
    );
    assert_eq!(crate::access_log::redact_query(None, None), "");
    assert_eq!(crate::access_log::redact_query(Some(""), None), "");
}

#[test]
fn credential_members_are_redacted_inside_a_body_and_inside_a_truncated_one() {
    let whole =
        crate::access_log::redact_body(r#"{"user":"pavel","password":"hunter2","note":"ok"}"#);
    assert!(whole.contains(r#""password":"***""#), "{whole}");
    assert!(whole.contains(r#""user":"pavel""#), "{whole}");
    // A fragment is what a truncated capture actually is, and a parser would refuse it.
    let fragment = crate::access_log::redact_body(r#"{"a":1,"access_token":"abc","b"#);
    assert!(fragment.contains(r#""access_token":"***""#), "{fragment}");
}

#[test]
fn an_excerpt_stops_at_the_cap_and_says_that_it_did() {
    let mut small = crate::access_log::Excerpt::body();
    small.extend(br#"{"ok":true}"#);
    assert_eq!(small.logged(), (r#"{"ok":true}"#.to_owned(), false));

    let mut large = crate::access_log::Excerpt::body();
    large.extend(&vec![b'x'; 16 << 10]);
    let (text, truncated) = large.logged();
    assert!(truncated);
    assert!(text.len() <= 8192, "{}", text.len());
}

// ----------------------------------------------------------------------------- the file

#[tokio::test]
async fn the_log_rotates_by_renaming_so_a_tailing_reader_finishes_the_file_it_is_on() {
    let dir = scratch_path("rotate");
    let path = dir.join("access.log");
    let (log, _drain) = crate::access_log::Log::spawn(Some(path.clone())).unwrap();
    // A tiny cap, so every few lines is a rotation.
    for n in 0..60 {
        let permit = log.reserve().await.unwrap();
        permit.send(crate::access_log::Line {
            value: crate::access_log::Record::Other(json!({"n": n, "filler": "x".repeat(64)})),
            max_bytes: 512,
            keep: 2,
        });
    }
    eventually(async || log.lines.load(std::sync::atomic::Ordering::Relaxed) == 60).await;

    assert!(path.exists());
    assert!(dir.join("access.log.1").exists());
    // `keep: 2` and not one more: the log's disk is (keep + 1) x max bytes and nothing beyond it.
    assert!(!dir.join("access.log.3").exists());

    // What survives is the newest generations, unbroken and in order, ending at the last line
    // written. Truncating in place would leave a reader holding an inode that no longer grows.
    let kept: Vec<u64> = [
        dir.join("access.log.2"),
        dir.join("access.log.1"),
        path.clone(),
    ]
    .iter()
    .filter(|path| path.exists())
    .flat_map(|path| {
        std::fs::read_to_string(path)
            .unwrap()
            .lines()
            .map(str::to_owned)
            .collect::<Vec<_>>()
    })
    .map(|line| {
        serde_json::from_str::<Value>(&line).unwrap()["n"]
            .as_u64()
            .unwrap()
    })
    .collect();
    assert_eq!(kept.last(), Some(&59));
    let first = kept[0];
    assert!(
        kept.iter().enumerate().all(|(i, n)| *n == first + i as u64),
        "{kept:?}"
    );
    assert!(kept.len() < 60);
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn a_directory_that_does_not_exist_yet_is_created_rather_than_losing_the_log() {
    let dir = scratch_path("deep");
    let path = dir.join("nested").join("access.log");
    let (log, _drain) = crate::access_log::Log::spawn(Some(path.clone())).unwrap();
    let permit = log.reserve().await.unwrap();
    permit.send(crate::access_log::Line {
        value: crate::access_log::Record::Other(json!({"hello": "world"})),
        max_bytes: 1 << 20,
        keep: 5,
    });
    let written = lines_once(&path, 1).await;
    assert_eq!(written[0]["hello"], "world");
    let _ = std::fs::remove_dir_all(&dir);
}

/// Every open stream held a slot in the queue, so with 4,096 of them open each new request waited 100 ms and
/// went unlogged (reports/gateway-capacity.md, 2026-12-23).
#[tokio::test]
async fn open_requests_take_no_room_from_the_lines_that_wait_to_be_written() {
    let dir = scratch_path("open-requests");
    let path = dir.join("access.log");
    let (log, _drain) = crate::access_log::Log::spawn(Some(path.clone())).unwrap();
    let mut open = Vec::new();
    for _ in 0..5000 {
        open.push(log.reserve().await.unwrap());
    }
    for queue in open {
        queue.send(crate::access_log::Line {
            value: crate::access_log::Record::Other(json!({"n": 1})),
            max_bytes: 128 << 20,
            keep: 1,
        });
    }
    eventually(async || log.lines.load(std::sync::atomic::Ordering::Relaxed) == 5000).await;
    assert_eq!(log.errors.load(std::sync::atomic::Ordering::Relaxed), 0);
    let _ = std::fs::remove_dir_all(&dir);
}

// ------------------------------------------------------------------------------ the line

#[tokio::test]
async fn one_line_per_request_whatever_the_answer() {
    let (plane, _backend, path) = logged("one-line", &[ACCESSLOG]).await;
    assert_eq!(plane.get(&pet(), &[]).await.status, StatusCode::OK);
    // Refused at the key check, before the route is known to have a subscriber.
    assert_eq!(
        plane.get("/accesslog/pet", &[]).await.status,
        StatusCode::UNAUTHORIZED
    );
    // Refused before a route exists at all.
    assert_eq!(
        plane.get("/nothing-published-here", &[]).await.status,
        StatusCode::NOT_FOUND
    );

    let lines = lines_once(&path, 3).await;
    assert_eq!(lines.len(), 3);
    assert_eq!(
        lines
            .iter()
            .map(|line| line["status"].as_u64().unwrap())
            .collect::<Vec<_>>(),
        [200, 401, 404]
    );
    // The route fields are absent-as-null on the refusal above the route, rather than the line being
    // absent: "a call arrived and was rejected" is the compliance question, more often than not.
    let resource = route_id(&plane, "/it/solution/accesslog");
    assert_eq!(lines[0]["resourceId"], resource);
    assert_eq!(lines[1]["resourceId"], resource);
    assert!(lines[2]["resourceId"].is_null());
    assert!(lines[2]["operationId"].is_null());
}

#[tokio::test]
async fn no_header_reaches_a_line_and_the_query_is_redacted() {
    let (plane, _backend, path) = logged("no-header", &[ACCESSLOG]).await;
    let path_and_query = format!("{}&token=abc&sort_key=name", pet());
    assert_eq!(
        plane
            .get(
                &path_and_query,
                &[
                    ("authorization", "Bearer super-secret-jwt"),
                    ("x-api-key", "another-secret"),
                    ("cookie", "session=abc"),
                ],
            )
            .await
            .status,
        StatusCode::OK
    );

    let line = lines_once(&path, 1).await.remove(0);
    let rendered = line.to_string();
    assert!(!rendered.contains("super-secret-jwt"), "{rendered}");
    assert!(!rendered.contains("another-secret"), "{rendered}");
    assert!(!rendered.contains(&fixture_key("accesslog")), "{rendered}");
    // Not "no credential header": no header at all. There is no field for one.
    assert!(!rendered.contains("authorization"), "{rendered}");
    assert!(!rendered.contains("headers"), "{rendered}");

    let query: HashMap<String, String> = form_urlencoded::parse(
        line["query"]
            .as_str()
            .unwrap()
            .trim_start_matches('?')
            .as_bytes(),
    )
    .map(|(key, value)| (key.into_owned(), value.into_owned()))
    .collect();
    assert_eq!(query["sk"], "***");
    assert_eq!(query["token"], "***");
    assert_eq!(query["sort_key"], "name");
}

#[tokio::test]
async fn the_line_says_where_who_what_and_how_long() {
    let (plane, _backend, path) = logged("fields", &[ACCESSLOG]).await;
    assert_eq!(plane.get(&pet(), &[]).await.status, StatusCode::OK);

    let line = lines_once(&path, 1).await.remove(0);
    let ts = line["ts"].as_str().unwrap();
    assert!(ts.ends_with('Z') && ts.contains('T'), "{ts}");
    assert_eq!(line["environment"], "dev");
    assert_eq!(line["gateway"], "data-plane");
    assert_eq!(line["instance"], plane.gateway.run_id);
    assert_eq!(line["method"], "GET");
    assert_eq!(line["path"], "/it/solution/accesslog/pet");
    assert_eq!(line["clientIp"], "127.0.0.1");
    // The telemetry vocabulary, not a second one: a line and a dashboard cell describing the same
    // request have to agree about what happened to it.
    assert_eq!(line["outcome"], "ok");
    assert_eq!(
        line["subscriptionId"],
        subscription_id(&plane, "accesslog-product")
    );
    assert_eq!(line["applicationId"], "application_orders");
    assert_eq!(line["operationId"], "listPets");
    assert_eq!(line["backendStatus"], 200);
    assert!(line["durationMs"].as_f64().unwrap() >= 0.0);
    assert!(line["backendMs"].as_f64().unwrap() >= 0.0);
    assert!(line["requestId"].as_str().is_some_and(|id| !id.is_empty()));
}

#[tokio::test]
async fn a_trace_is_continued_and_a_fresh_span_is_what_the_backend_is_told() {
    let (plane, backend, path) = logged("continued", &[ACCESSLOG]).await;
    let caller = format!("00-{TRACE}-{CALLER_SPAN}-01");
    assert_eq!(
        plane.get(&pet(), &[("traceparent", &caller)]).await.status,
        StatusCode::OK
    );

    let line = lines_once(&path, 1).await.remove(0);
    assert_eq!(line["traceId"], TRACE);
    assert_eq!(line["parentSpanId"], CALLER_SPAN);
    let span = line["spanId"].as_str().unwrap();
    assert_ne!(span, CALLER_SPAN);
    assert!(is_hex(span, 16), "{span}");

    // The backend is told about this hop, not the caller's.
    let forwarded = backend.requests().remove(0);
    assert_eq!(
        forwarded.header("traceparent"),
        Some(format!("00-{TRACE}-{span}-01").as_str())
    );
}

#[tokio::test]
async fn a_trace_is_started_when_the_caller_brings_none() {
    let (plane, backend, path) = logged("started", &[ACCESSLOG]).await;
    assert_eq!(plane.get(&pet(), &[]).await.status, StatusCode::OK);

    let line = lines_once(&path, 1).await.remove(0);
    let trace = line["traceId"].as_str().unwrap();
    let span = line["spanId"].as_str().unwrap();
    assert!(is_hex(trace, 32), "{trace}");
    assert!(is_hex(span, 16), "{span}");
    assert!(line["parentSpanId"].is_null());
    assert_eq!(
        backend.requests().remove(0).header("traceparent"),
        Some(format!("00-{trace}-{span}-01").as_str())
    );
}

#[tokio::test]
async fn an_invalid_traceparent_starts_a_new_trace_instead() {
    let (plane, _backend, path) = logged("invalid", &[ACCESSLOG]).await;
    let invalid = [
        "",
        "not-a-traceparent",
        "01-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
        "00-00000000000000000000000000000000-00f067aa0ba902b7-01",
        "00-4bf92f3577b34da6a3ce929d0e0e4736-0000000000000000-01",
    ];
    for header in invalid {
        assert_eq!(
            plane.get(&pet(), &[("traceparent", header)]).await.status,
            StatusCode::OK,
            "{header}"
        );
    }

    let lines = lines_once(&path, invalid.len()).await;
    for line in &lines {
        let trace = line["traceId"].as_str().unwrap();
        assert!(is_hex(trace, 32), "{trace}");
        assert_ne!(trace, "0".repeat(32));
        assert_ne!(trace, TRACE);
        assert!(line["parentSpanId"].is_null());
    }
}

#[tokio::test]
async fn tracestate_travels_only_on_a_continued_trace_and_only_within_its_bound() {
    let (plane, backend, _path) = logged("tracestate", &[ACCESSLOG]).await;
    let caller = format!("00-{TRACE}-{CALLER_SPAN}-01");
    let state_of = |backend: &Backend| {
        backend
            .requests()
            .last()
            .unwrap()
            .header("tracestate")
            .map(str::to_owned)
    };

    plane
        .get(
            &pet(),
            &[("traceparent", &caller), ("tracestate", "vendor=1")],
        )
        .await;
    assert_eq!(state_of(&backend).as_deref(), Some("vendor=1"));

    // A new trace has no vendor state to carry: forwarding one would attach another system's state to
    // a trace id that system has never seen.
    plane
        .get(
            &pet(),
            &[
                ("traceparent", "not-a-traceparent"),
                ("tracestate", "vendor=1"),
            ],
        )
        .await;
    assert_eq!(state_of(&backend), None);

    let too_long = "x".repeat(600);
    plane
        .get(
            &pet(),
            &[("traceparent", &caller), ("tracestate", &too_long)],
        )
        .await;
    assert_eq!(state_of(&backend), None);
}

// ------------------------------------------------------------------- below HTTP, and validation

#[tokio::test]
async fn a_backend_that_cannot_be_reached_writes_the_reason_and_the_gateway_sentence() {
    // Nothing listens on the dead origin: the connection is refused before any HTTP exists, which is the
    // case a status code alone cannot explain.
    let (plane, _backend, path) = logged("unreachable", &[ACCESSLOG]).await;
    assert_eq!(
        plane.get("/dead/pet", &[]).await.status,
        StatusCode::BAD_GATEWAY
    );

    let line = lines_once(&path, 1).await.remove(0);
    assert_eq!(line["outcome"], "backend-unreachable");
    let error = line["error"].as_str().unwrap();
    // The message of the failure, which ends the investigation and is not the caller's data.
    assert!(error.len() > 10, "{error}");
    // A 5xx the gateway wrote carries its own sentence in the body field (`could not reach the
    // backend: <message>`), and the line's `error` is the message alone, then the backend origin (`logged.failure`). The body and `error` therefore differ by the sentence's prefix and by the origin.
    let body = line["responseBody"].as_str().unwrap();
    let message = body
        .strip_prefix("could not reach the backend: ")
        .unwrap_or_else(|| panic!("{body}"));
    assert!(error.starts_with(message), "{body} / {error}");
    assert!(!body.contains("(backend "), "{body}");
    assert!(
        error.ends_with(&format!("(backend {FIXTURE_DEAD})")),
        "{error}"
    );
    assert_eq!(line["responseBodyTruncated"], false);
}

/// A transport failure appends the backend origin to the reason, so the line says which backend failed, and
/// the origin is carried by `exchange::Transport` and `transport_failed`. The qualification contract names the origin,
/// `logged.failure`, where the origin is the last thing written.
#[tokio::test]
async fn the_unreachable_line_names_the_backend_origin_that_failed() {
    let (plane, _backend, path) = logged("unreachable-origin", &[ACCESSLOG]).await;
    assert_eq!(
        plane.get("/dead/pet", &[]).await.status,
        StatusCode::BAD_GATEWAY
    );

    let line = lines_once(&path, 1).await.remove(0);
    let error = line["error"].as_str().unwrap();
    assert!(error.contains(FIXTURE_DEAD), "{error}");
}

#[tokio::test]
async fn a_blocking_rejection_writes_a_validation_line_beside_the_request_line() {
    let (plane, _backend, path) = logged("validation", &[ACCESSLOG]).await;
    let rejected = call(
        plane.address,
        "POST",
        &at("/orders/orders"),
        &[("content-type", "application/json")],
        r#"{"sku":"nope","qty":2}"#,
    )
    .await;
    assert_eq!(rejected.status, StatusCode::BAD_REQUEST);

    // Written beside the request's own line, never instead of it, and the payload is not in it.
    let lines = lines_once(&path, 2).await;
    let request = lines
        .iter()
        .find(|line| line.get("event").is_none())
        .unwrap();
    let finding = lines
        .iter()
        .find(|line| line["event"] == "validation.failed")
        .unwrap();
    assert_eq!(request["status"], 400);
    assert_eq!(finding["requestId"], request["requestId"]);
    assert_eq!(finding["mode"], "blocking");
    assert_eq!(finding["outcome"], "rejected");
    assert_eq!(finding["schema"], "request");
    // The revision the route was published at, as the document names it (the `validation.failed` finding).
    let published = plane.documents[0]["routes"]
        .as_array()
        .unwrap()
        .iter()
        .find(|route| route["basePath"] == "/it/solution/orders")
        .unwrap()["revisionId"]
        .clone();
    assert_eq!(finding["revisionId"], published);
    assert_eq!(finding["environment"], "dev");
    assert_eq!(
        finding["resourceId"],
        route_id(&plane, "/it/solution/orders")
    );
    assert!(!finding.to_string().contains("nope"), "{finding}");
    assert!(
        finding["errors"]
            .as_array()
            .is_some_and(|errors| !errors.is_empty())
    );
    assert_eq!(finding["truncated"], false);
}

#[tokio::test]
async fn a_validation_line_names_at_most_five_findings() {
    let (plane, _backend, path) = logged("findings", &[ACCESSLOG]).await;
    // Every property here breaks the schema: pattern, minimum, and additional properties.
    let rejected = call(
        plane.address,
        "POST",
        &at("/orders/orders"),
        &[("content-type", "application/json")],
        r#"{"sku":"nope","qty":0,"a":1,"b":2,"c":3,"d":4}"#,
    )
    .await;
    assert_eq!(rejected.status, StatusCode::BAD_REQUEST);

    let lines = lines_once(&path, 2).await;
    let finding = lines
        .iter()
        .find(|line| line["event"] == "validation.failed")
        .unwrap();
    let errors = finding["errors"].as_array().unwrap();
    assert_eq!(errors.len(), 5);
    // `truncated` is the validator's own word: it stops collecting at 20 findings, and five shown is
    // not that. The gateway writes the same (`errors: issues.slice(0, 5)`, `truncated: result.truncated`).
    assert_eq!(finding["truncated"], false);
    assert!(!finding.to_string().contains("nope"));
}

// --------------------------------------------------------------------------- bodies

#[tokio::test]
async fn with_no_window_open_there_is_no_body_on_either_side() {
    let (plane, _backend, path) = logged("no-window", &[ACCESSLOG]).await;
    let response = call(
        plane.address,
        "POST",
        &at(&pet()),
        &[("content-type", "application/json")],
        SECRET_BODY,
    )
    .await;
    assert_eq!(response.status, StatusCode::OK);

    let line = lines_once(&path, 1).await.remove(0);
    assert!(line.get("requestBody").is_none());
    assert!(line.get("responseBody").is_none());
    assert!(!line.to_string().contains("hunter2"));
}

#[tokio::test]
async fn inside_a_window_both_bodies_appear_redacted_and_the_call_still_works() {
    let (plane, backend, path) = logged("window", &[WINDOW_OPEN]).await;
    let response = call(
        plane.address,
        "POST",
        &at(&pet()),
        &[("content-type", "application/json")],
        SECRET_BODY,
    )
    .await;
    assert_eq!(response.status, StatusCode::OK);
    // The body still reached the backend in full: taking a copy for the log must not take it away
    // from the request.
    assert_eq!(backend.requests().remove(0).body, SECRET_BODY.as_bytes());

    let line = lines_once(&path, 1).await.remove(0);
    let body = line["requestBody"].as_str().unwrap();
    assert!(body.contains(r#""name":"Rex""#), "{body}");
    assert!(body.contains(r#""password":"***""#), "{body}");
    assert!(!body.contains("hunter2"));
    assert_eq!(line["requestBodyTruncated"], false);
    assert!(
        line["responseBody"]
            .as_str()
            .is_some_and(|text| !text.is_empty())
    );
}

#[tokio::test]
async fn a_large_body_is_cut_at_the_cap_and_marked() {
    let (plane, backend, path) = logged("large", &[WINDOW_OPEN]).await;
    let big = format!(r#"{{"blob":"{}"}}"#, "z".repeat(16 << 10));
    let response = call(
        plane.address,
        "POST",
        &at(&pet()),
        &[("content-type", "application/json")],
        &big,
    )
    .await;
    assert_eq!(response.status, StatusCode::OK);
    assert_eq!(backend.requests().remove(0).body, big.as_bytes());

    let line = lines_once(&path, 1).await.remove(0);
    assert_eq!(line["requestBodyTruncated"], true);
    assert!(line["requestBody"].as_str().unwrap().len() <= 8192);
}

#[tokio::test]
async fn closing_the_window_stops_the_capture_on_the_next_poll() {
    let (mut plane, _backend, path) = logged("closing", &[WINDOW_OPEN, WINDOW_CLOSED]).await;
    let post = |plane: &Plane| {
        let address = plane.address;
        async move {
            call(
                address,
                "POST",
                &at(&pet()),
                &[("content-type", "application/json")],
                SECRET_BODY,
            )
            .await
        }
    };
    assert_eq!(post(&plane).await.status, StatusCode::OK);
    assert!(lines_once(&path, 1).await[0].get("requestBody").is_some());

    plane.fake.serve(1);
    assert!(plane.poll().await.unwrap());
    assert_eq!(post(&plane).await.status, StatusCode::OK);
    let lines = lines_once(&path, 2).await;
    assert!(lines[1].get("requestBody").is_none());
}
