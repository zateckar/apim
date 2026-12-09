//! Parity of what operators and the control plane read, held to the Bun gateway field by field: the access
//! line (`data-plane/src/accesslog.ts`, `pipeline/exchange.ts` `writeLog`), the telemetry the poll carries
//! (`telemetry.ts`, `shared/telemetry.ts`), and the artifact and certificate channel (`artifacts.ts`). The
//! table that records every row is `.data/parity-sweep-4.md`; each case below names the row it pins.

use super::trust::{TRUST, in_seconds, loopback, origin};
use super::*;
use crate::telemetry::{Key, Sample, Telemetry};
use time::OffsetDateTime;

const ARTIFACTS_V1: &str = include_str!("../testdata/artifacts_v1.json");

fn at(seconds: i64) -> OffsetDateTime {
    OffsetDateTime::from_unix_timestamp(seconds).unwrap()
}

fn sample(
    resource: &str,
    outcome: &'static str,
    duration_us: u64,
    backend_us: Option<u64>,
) -> Sample {
    Sample {
        key: Key {
            resource_id: resource.into(),
            outcome,
            status: 200,
            ..Key::default()
        },
        duration: std::time::Duration::from_micros(duration_us),
        backend: backend_us.map(std::time::Duration::from_micros),
        bytes_in: 1,
        bytes_out: 2,
    }
}

/// Every series row of a report, across its windows.
fn rows(report: &Value) -> Vec<Value> {
    report["windows"]
        .as_array()
        .unwrap()
        .iter()
        .flat_map(|window| window["series"].as_array().unwrap().clone())
        .collect()
}

/// telemetry.ts: `stream-closed` counts toward requests, bytes and total latency, and is absent from both
/// attributions. Rust counted it in `gatewayBuckets` and `backendMsSum` before this case (parity row
/// "stream-closed attribution").
#[test]
fn a_stream_counts_toward_total_latency_but_not_either_attribution() {
    let telemetry = Telemetry::default();
    telemetry.record(
        sample("socket", "stream-closed", 2_000_000, Some(700)),
        at(60),
        100,
        5,
    );
    let report = telemetry.report(at(120), 5, 2048).value;
    let row = &rows(&report)[0];
    assert_eq!(row["count"], 1);
    assert_eq!(row["bytesOut"], 2);
    // 2000 ms sits in the 2500 ms bucket (index 12) of the total-latency histogram...
    assert_eq!(row["buckets"][12], 1, "{row}");
    // ...and in neither attribution.
    assert!(
        row["gatewayBuckets"]
            .as_array()
            .unwrap()
            .iter()
            .all(|n| n == 0),
        "{row}"
    );
    assert_eq!(row["backendCount"], 0);
    assert_eq!(row["backendMsSum"], 0.0);
}

/// telemetry.ts `seriesCount`: the series ceiling is on everything held, not per minute. A per-minute
/// ceiling let `max_windows x max_series` series reach one report (parity row "series ceiling").
#[test]
fn the_series_ceiling_holds_across_minutes_as_bun_holds_it() {
    let telemetry = Telemetry::default();
    telemetry.record(sample("a", "ok", 100, None), at(60), 2, 5);
    telemetry.record(sample("b", "ok", 100, None), at(60), 2, 5);
    // A third series in a later minute: two series are already held, so it folds into the overflow row.
    telemetry.record(sample("c", "ok", 100, None), at(120), 2, 5);
    let report = telemetry.report(at(180), 5, 2048).value;
    assert_eq!(report["droppedSeries"], 1, "{report}");
    let folded: Vec<Value> = rows(&report)
        .into_iter()
        .filter(|row| row["outcome"] == "overflow")
        .collect();
    assert_eq!(folded.len(), 1, "{report}");
    assert_eq!(folded[0]["count"], 1);
    assert!(
        rows(&report).iter().all(|row| row["resourceId"] != "c"),
        "{report}"
    );
}

/// artifacts.ts `download`: an artifact the control plane refuses with 401 or 403 leaves the document blocked
/// and the instance's enrolment intact. Rust read the refusal as a revocation and decommissioned the gateway (parity
/// row "asset refusal"). Only the poll revokes an instance (config-client.ts).
#[tokio::test]
async fn a_refused_artifact_blocks_the_document_and_does_not_revoke_the_instance() {
    let backend = Backend::echo().await;
    let mut plane = Plane::start(&[ARTIFACTS_V1], backend.addr).await;
    plane.fake.refuse_assets(403);
    assert!(plane.poll().await.is_err());
    assert!(plane.gateway.active.load_full().is_none());
    let health = plane.health().await;
    assert!(!health["activationBlocked"].is_null(), "{health}");
    assert_eq!(health["decommissioned"], false, "{health}");
}

/// artifacts.ts `certificate`: a client identity whose thumbprint is not the one the document names is
/// refused, as a missing one is, rather than held under the name it was asked for (parity row "certificate
/// thumbprint"). The identity itself is a valid one, so before the check the origin would have accepted it.
#[tokio::test]
async fn a_client_identity_with_another_thumbprint_is_not_presented() {
    let server = TestAuthority::new("corp-root");
    let client_root = TestAuthority::new("client-root");
    let intermediate = client_root.subordinate("client-intermediate");
    let (mutual, _) = origin(&server, loopback(), Some(client_root.roots())).await;
    let identity = intermediate.client_identity("cert_gateway_client", "gateway-client");
    let mut bound = fixture_tls(TRUST, mutual, &server);
    bound["routes"][0]["backend"]["clientCertRef"] = json!("cert_gateway_client");
    bound["certificates"] = json!([{
        "id": "cert_gateway_client",
        "name": "gateway-client",
        "thumbprint": identity["thumbprint"],
        "notAfter": in_seconds(3600),
    }]);
    let mut other = identity.clone();
    other["thumbprint"] = json!("00".repeat(32));
    let mut plane = Plane::start_documents(vec![sealed(bound)], |_| {}).await;
    plane
        .fake
        .serve_certificates(&json!({ "cert_gateway_client": other }));
    // Refused at activation, as a missing identity is: the document does not serve, and the reason is reported.
    assert!(plane.poll().await.is_err());
    assert!(plane.gateway.active.load_full().is_none());
    assert!(!plane.health().await["activationBlocked"].is_null());
}

/// accesslog.ts `rotate`: a rotation that fails is reported, the file is reopened, and the line is still
/// written (data-plane-gateway, "The file reaches its rotation size"). A directory where the first
/// generation belongs makes the rename fail on Unix. Before this the `?` on the rename skipped the write,
/// so every line after the threshold was dropped for as long as rotation kept failing (parity row "log
/// rotation failure").
#[tokio::test]
async fn a_failed_rotation_is_reported_and_the_lines_are_still_written() {
    let dir = scratch_path("rotation-fails");
    let path = dir.join("access.log");
    std::fs::create_dir_all(dir.join("access.log.1")).unwrap();
    std::fs::write(dir.join("access.log.1").join("blocker"), "x").unwrap();
    let (log, _drain) = crate::access_log::Log::spawn(Some(path.clone())).unwrap();
    for n in 0..20 {
        let permit = log.reserve().await.unwrap();
        permit.send(crate::access_log::Line {
            value: json!({"n": n, "filler": "x".repeat(64)}),
            max_bytes: 512,
            keep: 1,
        });
    }
    eventually(async || {
        std::fs::read_to_string(&path).is_ok_and(|text| text.lines().count() == 20)
    })
    .await;
    let _ = std::fs::remove_dir_all(&dir);
}

/// accesslog.ts `rotate` with `accessLogKeep: 0`: the live file is renamed to `.1` and nothing older is
/// kept, which is what the Bun gateway does. Truncating it in place is what the spec forbids (parity row
/// "log rotation keep zero").
#[tokio::test]
async fn keep_zero_renames_the_live_file_to_one_generation_and_does_not_truncate() {
    let dir = scratch_path("rotation-keep-zero");
    let path = dir.join("access.log");
    let (log, _drain) = crate::access_log::Log::spawn(Some(path.clone())).unwrap();
    for n in 0..20 {
        let permit = log.reserve().await.unwrap();
        permit.send(crate::access_log::Line {
            value: json!({"n": n, "filler": "x".repeat(64)}),
            max_bytes: 512,
            keep: 0,
        });
    }
    eventually(async || log.lines.load(std::sync::atomic::Ordering::Relaxed) == 20).await;
    assert!(dir.join("access.log.1").exists());
    assert!(!dir.join("access.log.2").exists());
    let newest_in = |file: &std::path::Path| {
        std::fs::read_to_string(file)
            .unwrap_or_default()
            .lines()
            .any(|line| serde_json::from_str::<Value>(line).unwrap()["n"] == 19)
    };
    assert!(newest_in(&path) || newest_in(&dir.join("access.log.1")));
    let _ = std::fs::remove_dir_all(&dir);
}

/// parity-sweep-4 row 12 (O2): a failing sink reports on the powers of two only, so a sink that fails on every
/// line does not flood stderr. Hardening, recorded in openspec/specs/rust-gateway-qualification.
#[test]
fn a_failing_sink_reports_its_errors_on_powers_of_two_only() {
    let reported: Vec<usize> = (1..=1000)
        .filter(|count| crate::access_log::sink_report_due(*count))
        .collect();
    assert_eq!(reported, vec![1, 2, 4, 8, 16, 32, 64, 128, 256, 512]);
}

/// parity-sweep-4 row 32 (O4): `/healthz` carries `trustAnchors` and the validation gauges under Bun's field names
/// (Bun `health`, server.ts). `validation` is what the next poll would carry, as Bun's
/// `ValidationCounterSet.snapshot()` is. `queueDepth` and `poolDropped` are absent: this runtime has no sampling
/// pool (the spec's "absent rather than zero" rule).
#[tokio::test]
async fn healthz_reports_live_trust_anchors_and_the_validation_gauges_under_bun_names() {
    let authority = TestAuthority::new("corp-root");
    let (address, _) = origin(&authority, loopback(), None).await;
    let document = fixture_tls(TRUST, address, &authority);
    let mut plane = Plane::start_documents(vec![document], |_| {}).await;
    assert!(plane.poll().await.unwrap());
    let health = plane.health().await;
    assert_eq!(health["trustAnchors"], json!(1));
    let validation = &health["validation"];
    for key in [
        "rejected",
        "observed",
        "sampleDropped",
        "unavailable",
        "budgetShed",
        "blockingBytesInUse",
        "blockingBudgetBytes",
    ] {
        assert!(validation[key].is_u64(), "{key} is a count in {validation}");
    }
    assert!(validation.get("queueDepth").is_none());
    assert!(validation.get("poolDropped").is_none());
    assert!(validation["blockingBudgetBytes"].as_u64().unwrap() > 0);
    assert_eq!(validation["rejected"], json!(0));
}

/// parity-sweep-4 row 26: a 413 halves the report byte budget to a 2 KiB floor (Bun `telemetry.ts` `halveBatch`
/// halves the window count). The reset on an accepted report is `Control::poll_document`; this pins the arithmetic.
#[test]
fn a_413_halves_the_report_budget_to_a_floor() {
    use crate::config::{DEFAULT_REPORT_BYTES, halved_report_bytes};
    assert_eq!(halved_report_bytes(DEFAULT_REPORT_BYTES), 384 << 10);
    let mut bytes = DEFAULT_REPORT_BYTES;
    for _ in 0..20 {
        bytes = halved_report_bytes(bytes);
    }
    assert_eq!(bytes, 2048);
}

/// parity-sweep-4 row 31 (startup): `TRUSTED_PROXY_CLIENT_CERT_HEADERS` pairs the Bun gateway skips without a word
/// (`server.ts` `parseClientCertHeaders`: a pair with no key or no value is `continue`d) are refused here, along
/// with a duplicate header name. A misspelt or empty entry names its own mistake at startup instead of leaving
/// the default in force. Hardening, recorded in openspec/specs/rust-gateway-qualification.
#[test]
fn a_client_certificate_header_pair_that_names_nothing_is_refused_at_startup() {
    use crate::client_mtls::CertificateHeaders;
    assert!(CertificateHeaders::from_env("dn=").is_err());
    assert!(CertificateHeaders::from_env("dn").is_err());
    assert!(CertificateHeaders::from_env("dn=x-dn,issuer=x-dn").is_err());
    assert!(CertificateHeaders::from_env("dn=x-dn,issuer=x-issuer").is_ok());
    assert!(CertificateHeaders::from_env("").is_ok());
}

/// Parity row 17b (a retried success): the Bun gateway sets the failure of each failed attempt on the request and
/// never clears it, so a 200 that a retry produced writes the first attempt's error. The Rust gateway writes the
/// error of a failed request only (rust-gateway-qualification, "A retried success carries no error"). This pins
/// the Rust reading: the first origin fails, the second answers, and the line is a 200 with no error.
#[tokio::test]
async fn a_retried_success_writes_no_error_in_its_access_line() {
    const BACKENDS: &str = include_str!("../testdata/backends.json");
    let failing = Backend::start(|_| {
        (
            std::time::Duration::ZERO,
            Status::SERVICE_UNAVAILABLE,
            "text/plain",
            "nope".into(),
        )
    })
    .await;
    let healthy = Backend::start(|_| {
        (
            std::time::Duration::ZERO,
            Status::OK,
            "application/json",
            r#"{"who":"healthy"}"#.into(),
        )
    })
    .await;
    let path = scratch_path("retried-success.log");
    let document = fixture_origins(
        BACKENDS,
        &[
            ("http://127.0.0.1:1/a", failing.addr),
            ("http://127.0.0.1:1/b", healthy.addr),
        ],
    );
    let mut plane =
        Plane::start_documents(vec![document], |gateway| access_log_to(gateway, &path)).await;
    assert!(plane.poll().await.unwrap());

    let key = fixture_key("pool-retry");
    let answer = plane.get("/pool-retry/ping", &[("X-Api-Key", &key)]).await;
    assert_eq!(answer.status, StatusCode::OK);
    assert_eq!(failing.requests().len(), 1);
    assert_eq!(healthy.requests().len(), 1);

    eventually(async || !log_lines(&path).is_empty()).await;
    let line = log_lines(&path).remove(0);
    assert_eq!(line["status"], 200);
    assert_eq!(line["backendStatus"], 200);
    assert!(line["error"].is_null(), "{line}");
}

/// Parity (access line `note`): the Bun gateway's `deny` passes the refusal's outcome as the note, and a
/// precondition passes `precondition:<check>` (`pipeline/inbound.ts`, `checkNameOf`). A served answer has no note.
#[tokio::test]
async fn a_refusal_writes_its_outcome_or_its_precondition_as_the_note() {
    const BASELINE: &str = include_str!("../testdata/data_plane.json");
    let backend = Backend::echo().await;
    let path = scratch_path("refusal-note.log");
    let mut plane = Plane::start_configured(&[BASELINE], backend.addr, |gateway| {
        access_log_to(gateway, &path)
    })
    .await;
    assert!(plane.poll().await.unwrap());
    let held = fixture_key("guarded");

    plane.get("/guarded/store/inventory", &[]).await;
    plane
        .get("/guarded/store/inventory", &[("X-Api-Key", &held)])
        .await;
    plane
        .get(
            "/guarded/store/inventory",
            &[("X-Api-Key", &held), ("X-Request-Origin", "skoda-portal")],
        )
        .await;

    eventually(async || log_lines(&path).len() >= 3).await;
    let lines = log_lines(&path);
    // A refusal the gateway wrote names its outcome, whichever refusal it was.
    assert_eq!(lines[0]["outcome"], "no-key");
    assert_eq!(lines[0]["note"], "no-key");
    assert_eq!(lines[1]["outcome"], "precondition");
    assert_eq!(lines[1]["note"], "precondition:header:X-Request-Origin");
    assert_eq!(lines[2]["outcome"], "ok");
    assert!(lines[2]["note"].is_null(), "{}", lines[2]);
}
