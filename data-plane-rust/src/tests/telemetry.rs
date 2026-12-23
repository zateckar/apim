//! What the gateway counts and reports: outcomes, the gateway/backend latency split, bytes out, the
//! series cap, and the two switches (`accessLog`, `telemetry`) that turn counting or lines off.
//!
//! The reverse-direction cases record the poll body the gateway sends (`testdata/telemetry_report_*`),
//! which `test/telemetry.test.ts` replays through `poll()`. A poll ships only closed minutes, and a test
//! cannot wait a minute, so the body is the production `Telemetry::report` taken at a later instant,
//! inside the same envelope `poll_document` sends. Its timings vary from run to run, so the recorded
//! body carries them zeroed; the live assertions in each case are what establish them.

use super::*;
use crate::config::WIRE_VERSION;
use std::sync::{Arc, atomic::Ordering::Relaxed};
use time::{Duration as Span, OffsetDateTime};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
};

const TELEMETRY: &str = include_str!("../testdata/telemetry.json");
const CAPPED: &str = include_str!("../testdata/telemetry_capped.json");
const QUIET: &str = include_str!("../testdata/telemetry_quiet.json");
const SWITCHED_OFF: &str = include_str!("../testdata/telemetry_off.json");
const TELEMETRY_ARTIFACTS: &str = include_str!("../testdata/telemetry_artifacts.json");
const CAPPED_ARTIFACTS: &str = include_str!("../testdata/telemetry_capped_artifacts.json");
const QUIET_ARTIFACTS: &str = include_str!("../testdata/telemetry_quiet_artifacts.json");
const OFF_ARTIFACTS: &str = include_str!("../testdata/telemetry_off_artifacts.json");

/// A report at an instant two minutes on, so every minute the test wrote is closed and shipped.
fn closed_report(plane: &Plane) -> Value {
    let mut report = plane
        .gateway
        .telemetry
        .report(OffsetDateTime::now_utc() + Span::minutes(2), 15, 768 << 10)
        .value;
    report["validation"] = serde_json::to_value(plane.gateway.telemetry.validation(0, 0)).unwrap();
    report
}

/// The poll body the gateway's poll loop sends with `report` in it (`config::poll_document`).
fn poll_body(plane: &Plane, report: Value) -> Value {
    json!({"wireVersion": WIRE_VERSION, "instance": {
        // No held digest in the recorded body: the digest is re-sealed with this test's backend port.
        "name": "data-plane", "runId": plane.gateway.run_id, "activeDigest": null,
        "process": {"rssBytes": 1, "cpuUserMs": 1, "cpuSystemMs": 1, "uptimeSec": 1},
        "startedAt": "1970-01-01T00:00:00.000Z", "requestsTotal": plane.gateway.requests_total.load(Relaxed),
        "activationBlocked": null, "acceptsDelta": false
    }, "telemetry": report})
}

/// Every series in a report, across its windows.
fn series(report: &Value) -> Vec<Value> {
    report["windows"]
        .as_array()
        .unwrap()
        .iter()
        .flat_map(|window| window["series"].as_array().unwrap().clone())
        .collect()
}

fn total(report: &Value, field: &str) -> f64 {
    series(report)
        .iter()
        .map(|row| row[field].as_f64().unwrap())
        .sum()
}

/// The zeroed timings the recorded bodies carry (see the module note). The series and the windows come
/// out of a map, so their order is not the gateway's to promise: the recorded body sorts them by content.
fn zero_timings(report: &mut Value) {
    assert!(report["completeBeforeMs"].is_i64());
    report["completeBeforeMs"] = json!(120_000);
    for window in report["windows"].as_array_mut().unwrap() {
        window["windowStart"] = json!("1970-01-01T00:00:00.000Z");
        for row in window["series"].as_array_mut().unwrap() {
            for field in ["durationMsSum", "durationMsMax", "backendMsSum"] {
                row[field] = json!(0.0);
            }
            for field in ["buckets", "gatewayBuckets"] {
                row[field] = json!(vec![0; row[field].as_array().unwrap().len()]);
            }
        }
        window["series"]
            .as_array_mut()
            .unwrap()
            .sort_by_cached_key(|row| row.to_string());
    }
    report["windows"]
        .as_array_mut()
        .unwrap()
        .sort_by_cached_key(|window| window.to_string());
}

/// An origin that answers each request with what `answer` says for its request target, read from the
/// request head and written by hand, so a test controls the headers a stock server would not let it set.
async fn raw_origin(
    answer: impl Fn(&str) -> Vec<u8> + Send + Sync + 'static,
) -> std::net::SocketAddr {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let answer = Arc::new(answer);
    tokio::spawn(async move {
        while let Ok((mut socket, _)) = listener.accept().await {
            let answer = answer.clone();
            tokio::spawn(async move {
                let mut head = Vec::new();
                let mut byte = [0u8; 1];
                while !head.ends_with(b"\r\n\r\n") {
                    if socket.read(&mut byte).await.unwrap_or(0) == 0 {
                        return;
                    }
                    head.push(byte[0]);
                }
                let target = String::from_utf8_lossy(&head)
                    .split(' ')
                    .nth(1)
                    .unwrap_or("/")
                    .to_owned();
                let _ = socket.write_all(&answer(&target)).await;
                let _ = socket.shutdown().await;
            });
        }
    });
    address
}

/// The status a path asks for: its last segment, as the status-in-path fixtures use it.
fn status_of_target(target: &str) -> u16 {
    target
        .rsplit('/')
        .next()
        .and_then(|segment| segment.parse().ok())
        .unwrap_or(200)
}

// ------------------------------------------------------------------------- what is counted

/// Client requests, `requestsTotal` and the control plane's sum agree: four requests of three outcomes,
/// counted once each, reported as the control plane will store them.
#[tokio::test]
async fn the_gateway_counts_what_it_serves_and_reports_one_series_per_exit() {
    let backend = Backend::echo().await;
    let mut plane = Plane::start(&[TELEMETRY], backend.addr).await;
    plane.fake.serve_artifacts(&artifacts(TELEMETRY_ARTIFACTS));
    assert!(plane.poll().await.unwrap());
    let held = fixture_key("counted");
    let keyed = [("X-Api-Key", held.as_str())];

    assert_eq!(
        plane.get("/counted/pet", &keyed).await.status,
        StatusCode::OK
    );
    assert_eq!(
        plane.get("/counted/pet", &keyed).await.status,
        StatusCode::OK
    );
    assert_eq!(
        plane.get("/counted/pet", &[]).await.status,
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        plane.get("/nothing-here", &[]).await.status,
        StatusCode::NOT_FOUND
    );
    plane.gateway.telemetry.usage.acknowledge(Some(1), None);
    let evidence = plane.gateway.telemetry.usage.report();
    assert_eq!(evidence["calls"].as_array().unwrap().len(), 1);
    assert!(evidence["calls"][0]["subscription"].is_string());
    assert!(evidence["calls"][0]["product"].is_string());
    assert_eq!(plane.gateway.requests_total.load(Relaxed), 4);

    let report = closed_report(&plane);
    assert_eq!(total(&report, "count"), 4.0);
    let outcome = |name: &str| -> f64 {
        series(&report)
            .iter()
            .filter(|row| row["outcome"] == name)
            .map(|row| row["count"].as_f64().unwrap())
            .sum()
    };
    assert_eq!(outcome("ok"), 2.0);
    // A missing key is one of the refusals, counted as "no-key" (the name the gateway gives it).
    assert_eq!(outcome("no-key"), 1.0);
    assert_eq!(outcome("no-route"), 1.0);

    let mut body = poll_body(&plane, report);
    zero_timings(&mut body["telemetry"]);
    check_poll_report("telemetry_report_counted", &body);
}

/// A rejection never reaches a backend, so its whole duration is the gateway's, in the sub-millisecond
/// buckets. The timing is the live one; the recorded body carries it zeroed.
#[tokio::test]
async fn a_rejected_request_attributes_its_whole_duration_to_the_gateway() {
    let backend = Backend::echo().await;
    let mut plane = Plane::start(&[TELEMETRY], backend.addr).await;
    plane.fake.serve_artifacts(&artifacts(TELEMETRY_ARTIFACTS));
    assert!(plane.poll().await.unwrap());

    // No key: refused at the authentication step, and the backend is never reached.
    assert_eq!(
        plane.get("/refused/pet", &[]).await.status,
        StatusCode::UNAUTHORIZED
    );
    assert!(backend.requests().is_empty());

    let report = closed_report(&plane);
    let rows = series(&report);
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0]["outcome"], "no-key");
    plane.gateway.telemetry.usage.acknowledge(Some(1), None);
    assert_eq!(
        plane.gateway.telemetry.usage.report()["calls"]
            .as_array()
            .unwrap()
            .len(),
        0
    );
    assert_eq!(rows[0]["backendCount"], 0);
    assert_eq!(rows[0]["backendMsSum"], 0.0);
    // Measured, not rounded up to a floor: the fraction of a millisecond it took.
    assert!(rows[0]["durationMsSum"].as_f64().unwrap() < 10.0);
    let gateway_buckets = rows[0]["gatewayBuckets"].as_array().unwrap();
    assert_eq!(
        gateway_buckets
            .iter()
            .map(|n| n.as_u64().unwrap())
            .sum::<u64>(),
        1
    );

    let mut body = poll_body(&plane, report);
    zero_timings(&mut body["telemetry"]);
    check_poll_report("telemetry_report_refused", &body);
}

/// A slow backend moves total latency and leaves the gateway's own share alone. The live numbers are
/// asserted here; the recorded body keeps the counts and the backend count only.
#[tokio::test]
async fn a_slow_backend_moves_total_latency_and_leaves_the_gateways_share_alone() {
    let backend = Backend::start(|_| {
        (
            Duration::from_millis(120),
            Status::OK,
            "text/plain",
            Bytes::from_static(b"ok"),
        )
    })
    .await;
    let mut plane = Plane::start(&[TELEMETRY], backend.addr).await;
    plane.fake.serve_artifacts(&artifacts(TELEMETRY_ARTIFACTS));
    assert!(plane.poll().await.unwrap());
    let held = fixture_key("attributed");
    for _ in 0..2 {
        assert_eq!(
            plane
                .get("/attributed/pet", &[("X-Api-Key", &held)])
                .await
                .status,
            StatusCode::OK
        );
    }

    let report = closed_report(&plane);
    // The caller waited for the backend's 120 ms, and essentially none of it was the gateway's.
    let backend_ms = total(&report, "backendMsSum");
    let total_ms = total(&report, "durationMsSum");
    let gateway_ms = total_ms - backend_ms;
    assert!(backend_ms >= 240.0, "{backend_ms}");
    assert!(gateway_ms < 50.0, "{gateway_ms}");
    assert_eq!(total(&report, "backendCount"), 2.0);

    let mut body = poll_body(&plane, report);
    zero_timings(&mut body["telemetry"]);
    check_poll_report("telemetry_report_attributed", &body);
}

/// A keyless request to a keyed API is outcome "no-key", not "bad-key": the refusal's title is "A
/// subscription key is required" and the classifier matches it as a missing key.
#[tokio::test]
async fn a_missing_key_is_counted_as_no_key() {
    let backend = Backend::echo().await;
    let mut plane = Plane::start(&[TELEMETRY], backend.addr).await;
    plane.fake.serve_artifacts(&artifacts(TELEMETRY_ARTIFACTS));
    assert!(plane.poll().await.unwrap());
    assert_eq!(
        plane.get("/refused/pet", &[]).await.status,
        StatusCode::UNAUTHORIZED
    );
    let rows = series(&closed_report(&plane));
    assert_eq!(rows[0]["outcome"], "no-key");
}

// ------------------------------------------------------------------------------- bytes out

/// Response bytes come from the declared length when it can be trusted, and are counted off the stream
/// when it cannot: a gzip body's declared length is the compressed size, and the body arrives expanded.
#[tokio::test]
async fn response_bytes_come_from_content_length_when_it_can_be_trusted_and_from_the_stream_when_not()
 {
    let plain = "y".repeat(5000);
    let gzipped = gzip(plain.as_bytes());
    let origin = raw_origin(move |target| {
        let (headers, body): (String, Vec<u8>) = if target.ends_with("/gzip") {
            (
                format!(
                    "Content-Encoding: gzip\r\nContent-Length: {}\r\n",
                    gzipped.len()
                ),
                gzipped.clone(),
            )
        } else if target.ends_with("/chunked") {
            ("Transfer-Encoding: chunked\r\n".to_owned(), {
                let mut framed = format!("{:x}\r\n", 5000).into_bytes();
                framed.extend_from_slice("y".repeat(5000).as_bytes());
                framed.extend_from_slice(b"\r\n0\r\n\r\n");
                framed
            })
        } else {
            (
                "Content-Length: 5000\r\n".to_owned(),
                "y".repeat(5000).into_bytes(),
            )
        };
        let mut answer = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nConnection: close\r\n{headers}\r\n"
        )
        .into_bytes();
        answer.extend(body);
        answer
    })
    .await;
    let mut plane = Plane::start(&[TELEMETRY], origin).await;
    plane.fake.serve_artifacts(&artifacts(TELEMETRY_ARTIFACTS));
    assert!(plane.poll().await.unwrap());

    // What is counted is what the client was sent, whichever way the body was measured: the declared
    // length where it can be trusted, the stream where it cannot.
    let mut received = 0;
    for path in ["/sized/plain", "/sized/chunked"] {
        let response = plane.get(path, &[]).await;
        assert_eq!(response.status, StatusCode::OK, "{path}");
        assert_eq!(response.body.len(), 5000, "{path}");
        received += response.body.len();
    }
    let gzip_response = plane.get("/sized/gzip", &[]).await;
    assert_eq!(gzip_response.status, StatusCode::OK);
    received += gzip_response.body.len();

    let report = closed_report(&plane);
    assert_eq!(total(&report, "bytesOut"), received as f64);
}

/// A gzip answer to a caller that negotiated nothing is delivered decoded, so the five thousand bytes are
/// what the client receives and what is counted (openspec data-plane-gateway, "The caller negotiated no
/// encoding"). The origin compresses although the gateway asked it not to.
#[tokio::test]
async fn a_gzip_answer_is_delivered_decoded_to_a_caller_that_asked_for_nothing() {
    let plain = "y".repeat(5000);
    let gzipped = gzip(plain.as_bytes());
    let origin = raw_origin(move |_| {
        let mut answer = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Encoding: gzip\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            gzipped.len()
        )
        .into_bytes();
        answer.extend(gzipped.clone());
        answer
    })
    .await;
    let mut plane = Plane::start(&[TELEMETRY], origin).await;
    plane.fake.serve_artifacts(&artifacts(TELEMETRY_ARTIFACTS));
    assert!(plane.poll().await.unwrap());

    let response = plane.get("/sized/gzip", &[]).await;
    assert_eq!(response.body.len(), 5000);
    assert_eq!(total(&closed_report(&plane), "bytesOut"), 5000.0);
}

fn gzip(bytes: &[u8]) -> Vec<u8> {
    let mut writer = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
    writer.write_all(bytes).unwrap();
    writer.finish().unwrap()
}

// ------------------------------------------------------------------------- the two switches

/// `accessLog` off stops the per-request line and nothing else: the request is served and counted.
#[tokio::test]
async fn an_access_log_switched_off_writes_no_line_and_still_counts() {
    let backend = Backend::echo().await;
    let path = scratch_path("telemetry-quiet.log");
    let mut plane = Plane::start_configured(&[QUIET], backend.addr, |gateway| {
        access_log_to(gateway, &path)
    })
    .await;
    plane.fake.serve_artifacts(&artifacts(QUIET_ARTIFACTS));
    assert!(plane.poll().await.unwrap());

    assert_eq!(plane.get("/logged/pet", &[]).await.status, StatusCode::OK);
    // The line, were there one, is written by the log's own task: give it time to show itself.
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert!(log_lines(&path).is_empty());

    assert_eq!(plane.gateway.requests_total.load(Relaxed), 1);
    assert_eq!(plane.health().await["process"]["served"], 1);
    assert_eq!(series(&closed_report(&plane)).len(), 1);
}

/// `telemetry` off serves the traffic intact and reports nothing.
#[tokio::test]
async fn telemetry_switched_off_serves_traffic_and_reports_nothing() {
    let backend = Backend::start(|_| {
        (
            Duration::ZERO,
            Status::OK,
            "text/plain",
            Bytes::from_static(b"ok"),
        )
    })
    .await;
    let mut plane = Plane::start(&[SWITCHED_OFF], backend.addr).await;
    plane.fake.serve_artifacts(&artifacts(OFF_ARTIFACTS));
    assert!(plane.poll().await.unwrap());

    let response = plane.get("/quiet/pet", &[]).await;
    assert_eq!(response.status, StatusCode::OK);
    assert!(String::from_utf8_lossy(&response.body).contains("ok"));

    let health = plane.health().await;
    assert_eq!(health["telemetry"]["enabled"], false);
    plane.gateway.telemetry.usage.acknowledge(Some(1), None);
    assert_eq!(
        plane.gateway.telemetry.usage.report()["calls"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    assert!(series(&closed_report(&plane)).is_empty());
    assert_eq!(health["process"]["served"], 1);
}

/// With telemetry off, health's top-level `requestsTotal` is telemetry's own count and stays zero, while
/// `process.served` counts every answer (rust-gateway-qualification, the telemetry requirements).
#[tokio::test]
async fn switched_off_telemetry_leaves_requests_total_at_zero_while_served_counts() {
    let backend = Backend::echo().await;
    let mut plane = Plane::start(&[SWITCHED_OFF], backend.addr).await;
    plane.fake.serve_artifacts(&artifacts(OFF_ARTIFACTS));
    assert!(plane.poll().await.unwrap());
    assert_eq!(plane.get("/quiet/pet", &[]).await.status, StatusCode::OK);

    let health = plane.health().await;
    assert_eq!(health["requestsTotal"], 0);
    assert_eq!(health["process"]["served"], 1);
}

/// Past the series cap, further keys fold into one series and the drop is counted, so a high-cardinality
/// status cannot multiply the rows the control plane has to keep.
#[tokio::test]
async fn past_the_series_cap_further_keys_fold_into_one_and_the_drop_is_counted() {
    let origin = raw_origin(|target| {
        let status = status_of_target(target);
        format!("HTTP/1.1 {status} X\r\nContent-Length: 1\r\nConnection: close\r\n\r\nx")
            .into_bytes()
    })
    .await;
    let mut plane = Plane::start(&[CAPPED], origin).await;
    plane.fake.serve_artifacts(&artifacts(CAPPED_ARTIFACTS));
    assert!(plane.poll().await.unwrap());
    // The status comes from the path, so four requests are four distinct keys.
    for status in [200, 404, 500, 503] {
        plane.get(&format!("/folding/{status}"), &[]).await;
    }

    assert_eq!(plane.gateway.requests_total.load(Relaxed), 4);
    let report = closed_report(&plane);
    assert!(report["droppedSeries"].as_u64().unwrap() > 0, "{report}");
    assert!(series(&report).len() <= 3);
    plane.gateway.telemetry.usage.acknowledge(Some(1), None);
    let evidence = plane.gateway.telemetry.usage.report();
    assert_eq!(evidence["calls"].as_array().unwrap().len(), 1);
    assert_eq!(evidence["lost"], false);
    assert_eq!(total(&report, "count"), 4.0);
}

#[tokio::test]
async fn usage_round_trip_retries_without_waiting_for_a_chart_minute() {
    let backend = Backend::echo().await;
    let mut plane = Plane::start(&[TELEMETRY], backend.addr)
        .await
        .reporting_telemetry();
    plane.fake.serve_artifacts(&artifacts(TELEMETRY_ARTIFACTS));
    assert!(plane.poll().await.unwrap());
    let key = fixture_key("counted");
    let headers = [("X-Api-Key", key.as_str())];
    assert_eq!(
        plane.get("/counted/pet", &headers).await.status,
        StatusCode::OK
    );
    plane.fake.refuse(503, "text/plain", "unavailable");
    assert!(plane.poll().await.is_err());
    assert_eq!(
        plane.get("/counted/pet", &headers).await.status,
        StatusCode::OK
    );
    plane.fake.resume();
    for _ in 0..3 {
        plane.poll().await.unwrap();
    }
    let polls = plane.fake.polls();
    assert_eq!(polls[1]["usage"]["check"], 7);
    assert_eq!(polls[1]["usage"]["seq"], 2);
    assert_eq!(polls[1]["usage"], polls[2]["usage"]);
    assert_eq!(polls[2]["usage"]["calls"], polls[3]["usage"]["calls"]);
    assert_eq!(polls[3]["usage"]["calls"].as_array().unwrap().len(), 1);
    assert_eq!(polls[3]["instance"]["process"]["usageQueued"], 1);
    assert_eq!(polls[4]["instance"]["process"]["usageQueued"], 0);
    assert_eq!(polls[4]["usage"]["calls"], json!([]));
}
