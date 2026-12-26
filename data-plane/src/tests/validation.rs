//! The request and response validation a route's `validate` unit asks for, through the gateway. The
//! documents are the control plane's own answers, written by `test/validation.test.ts`:
//! `validation.json` (one API per policy state, each with its own path and key), `validation_budget.json`
//! (a one-mebibyte body buffer) and `validation_bundle.json`, the one compiled bundle both name. The
//! origin answers by its first path segment: `/ok` a conforming order, `/bad` an order whose `orderId` is
//! a number (which breaks the contract), `/good` a conforming one, `/big` a body over the buffer budget.

use super::*;
use crate::warning::{Sampler, Sampling};
use std::sync::atomic::Ordering::Relaxed;

const DOCUMENT: &str = include_str!("../testdata/validation.json");
const BUDGET: &str = include_str!("../testdata/validation_budget.json");
const BUNDLE: &[u8] = include_bytes!("../testdata/validation_bundle.json");

const VALID: &str = r#"{"sku":"ABC-1234","qty":2}"#;

async fn origin() -> Backend {
    Backend::start(|seen| {
        let (status, body) = match seen.target.split('/').nth(1) {
            Some("bad") => (Status::OK, r#"{"orderId":7}"#.into()),
            Some("good") => (Status::OK, r#"{"orderId":"ord_9"}"#.into()),
            Some("big") => (
                Status::OK,
                format!(r#"{{"orderId":"{}"}}"#, "x".repeat(1_500_000)).into(),
            ),
            _ => (Status::OK, r#"{"orderId":"ord_1"}"#.into()),
        };
        (Duration::ZERO, status, "application/json", body)
    })
    .await
}

/// A plane serving `document`, activated: every test starts from a config that is already in force.
async fn start(document: &str, backend: &Backend) -> Plane {
    let mut plane = plane_with_artifacts(&[document], &[BUNDLE], backend.addr).await;
    assert!(plane.poll().await.unwrap());
    plane
}

/// A POST to `api`'s order route, authorised by the key the document names for it.
async fn post(
    plane: &Plane,
    api: &str,
    query: &str,
    tenant: Option<&str>,
    content_type: &str,
    body: &str,
) -> Answer {
    let key = fixture_key(api);
    let mut headers = vec![("x-api-key", key.as_str()), ("content-type", content_type)];
    if let Some(tenant) = tenant {
        headers.push(("x-tenant", tenant));
    }
    call(
        plane.address,
        "POST",
        &at(&format!("/{api}/orders{query}")),
        &headers,
        body,
    )
    .await
}

/// A conforming order to `api`, with the tenant header every order carries.
async fn order(plane: &Plane, api: &str, body: &str) -> Answer {
    post(
        plane,
        api,
        "?channel=web",
        Some("acme"),
        "application/json",
        body,
    )
    .await
}

fn sampling(policy: Value) -> Sampling {
    serde_json::from_value(policy).expect("a sampling policy the schema accepts")
}

#[tokio::test]
async fn a_route_with_no_validate_unit_still_validates() {
    let backend = origin().await;
    let plane = start(DOCUMENT, &backend).await;
    assert_eq!(order(&plane, "default", VALID).await.status, Status::OK);
    let refused = order(&plane, "default", r#"{"sku":"nope","qty":2}"#).await;
    assert_eq!(refused.status, Status::BAD_REQUEST);
    assert_eq!(backend.requests().len(), 1);
}

#[tokio::test]
async fn the_body_is_checked_against_the_operation_schema_and_the_backend_never_sees_it() {
    let backend = origin().await;
    let plane = start(DOCUMENT, &backend).await;
    for body in [
        r#"{"qty":2}"#,
        r#"{"sku":"ABC-1234"}"#,
        r#"{"sku":"ABC-1234","qty":0}"#,
        r#"{"sku":"ABC-1234","qty":100}"#,
        r#"{"sku":"ABC-1234","qty":2,"extra":true}"#,
        r#"{"sku":"abc-1234","qty":2}"#,
        r#"{"sku":"ABC-1234","qty":"2"}"#,
    ] {
        let answer = order(&plane, "default", body).await;
        assert_eq!(answer.status, Status::BAD_REQUEST, "{body}");
        // The failure says where, not just that it failed: a consumer has to be able to fix it.
        assert!(
            !answer.json()["detail"]
                .as_str()
                .unwrap_or_default()
                .is_empty(),
            "{body}"
        );
    }
    assert!(backend.requests().is_empty());
}

#[tokio::test]
async fn a_required_query_parameter_and_a_required_header_are_enforced() {
    let backend = origin().await;
    let plane = start(DOCUMENT, &backend).await;
    let cases = [
        ("", Some("acme"), Status::BAD_REQUEST),
        ("?channel=fax", Some("acme"), Status::BAD_REQUEST),
        ("?channel=web", None, Status::BAD_REQUEST),
        ("?channel=web", Some("ab"), Status::BAD_REQUEST),
        ("?channel=web", Some("acme"), Status::OK),
    ];
    for (query, tenant, status) in cases {
        let answer = post(&plane, "default", query, tenant, "application/json", VALID).await;
        assert_eq!(answer.status, status, "query {query:?}, tenant {tenant:?}");
    }
    assert_eq!(backend.requests().len(), 1);
}

#[tokio::test]
async fn a_path_parameter_that_does_not_match_its_schema_is_refused() {
    let backend = origin().await;
    let plane = start(DOCUMENT, &backend).await;
    let key = fixture_key("default");
    let headers = [("x-api-key", key.as_str())];
    assert_eq!(
        get(plane.address, "/default/orders/ord_7", &headers)
            .await
            .status,
        Status::OK
    );
    assert_eq!(
        get(plane.address, "/default/orders/7", &headers)
            .await
            .status,
        Status::BAD_REQUEST
    );
}

#[tokio::test]
async fn headers_only_or_body_only_is_a_real_distinction() {
    let backend = origin().await;
    let plane = start(DOCUMENT, &backend).await;
    // body-only: the header schema is not checked, the body schema still is.
    let bad_body = r#"{"sku":"nope","qty":1}"#;
    let with_tenant = |api, tenant, body| {
        post(
            &plane,
            api,
            "?channel=web",
            Some(tenant),
            "application/json",
            body,
        )
    };
    assert_eq!(
        with_tenant("body-only", "ab", VALID).await.status,
        Status::OK
    );
    assert_eq!(
        with_tenant("body-only", "acme", bad_body).await.status,
        Status::BAD_REQUEST
    );
    // headers-only: the reverse.
    assert_eq!(
        with_tenant("headers-only", "acme", bad_body).await.status,
        Status::OK
    );
    assert_eq!(
        with_tenant("headers-only", "ab", VALID).await.status,
        Status::BAD_REQUEST
    );
}

/// The headers a caller can compare across two answers: everything except the two values that cannot
/// match between requests (`x-request-id`, and `date` at one-second resolution).
fn comparable(answer: &Answer) -> Vec<(String, String)> {
    let mut headers: Vec<(String, String)> = answer
        .headers
        .iter()
        .map(|(name, value)| {
            let value = match name.as_str() {
                "x-request-id" | "date" => String::new(),
                _ => value.to_str().unwrap_or_default().to_owned(),
            };
            (name.to_string(), value)
        })
        .collect();
    headers.sort();
    headers
}

#[tokio::test]
async fn a_non_conforming_request_succeeds_and_the_response_is_what_it_would_have_been() {
    let backend = origin().await;
    let plane = start(DOCUMENT, &backend).await;
    let bad = r#"{"sku":"nope","qty":1}"#;
    let baseline = order(&plane, "baseline-off", bad).await;
    let observed = order(&plane, "warning", bad).await;
    assert_eq!(observed.status, baseline.status);
    assert_eq!(observed.body, baseline.body);
    // Not one header differs: warning mode that added one would be a change a consumer must tolerate.
    assert_eq!(comparable(&observed), comparable(&baseline));
    assert_eq!(backend.requests().len(), 2);
    // It was counted, though: observation that records nothing is not observation.
    eventually(async || plane.gateway.warning.observed.load(Relaxed) > 0).await;
    assert_eq!(plane.gateway.warning.observed.load(Relaxed), 1);
}

#[tokio::test]
async fn the_always_block_holds_in_every_state() {
    let backend = origin().await;
    let plane = start(DOCUMENT, &backend).await;
    let huge = format!(
        r#"{{"sku":"ABC-1234","qty":2,"note":"{}"}}"#,
        "x".repeat(4096)
    );
    let mut nested = String::from(r#"{"deep":true}"#);
    for _ in 0..10 {
        nested = format!(r#"{{"nested":{nested}}}"#);
    }
    for api in ["always-blocking", "always-warning", "always-disabled"] {
        // 415: a content type outside the declared set, whatever the state.
        let wrong = post(&plane, api, "?channel=web", Some("acme"), "text/csv", VALID).await;
        assert_eq!(wrong.status, Status::UNSUPPORTED_MEDIA_TYPE, "{api}");
        // 413: over the ceiling, whatever the state.
        assert_eq!(
            order(&plane, api, &huge).await.status,
            Status::PAYLOAD_TOO_LARGE,
            "{api}"
        );
        // Depth: a limit that bounds what the parser will do cannot be turned off.
        assert_eq!(
            order(&plane, api, &nested).await.status,
            Status::BAD_REQUEST,
            "{api}"
        );
    }
    assert!(backend.requests().is_empty());
}

#[tokio::test]
async fn duplicate_keys_are_rejected_rather_than_silently_resolved() {
    let backend = origin().await;
    let plane = start(DOCUMENT, &backend).await;
    // Two `qty` values: whichever one wins, a validator and a backend could disagree about it.
    let answer = order(
        &plane,
        "dupe-reject",
        r#"{"sku":"ABC-1234","qty":1,"qty":99}"#,
    )
    .await;
    assert_eq!(answer.status, Status::BAD_REQUEST);
    assert!(
        answer.json()["detail"]
            .as_str()
            .unwrap_or_default()
            .contains("duplicate")
    );
    assert!(backend.requests().is_empty());
}

#[tokio::test]
async fn last_wins_is_available_and_then_the_winner_is_what_is_validated() {
    let backend = origin().await;
    let plane = start(DOCUMENT, &backend).await;
    let winner = order(
        &plane,
        "dupe-last",
        r#"{"sku":"ABC-1234","qty":1,"qty":99}"#,
    )
    .await;
    assert_eq!(winner.status, Status::OK);
    // The last value is the one checked: 100 is over the maximum.
    let loser = order(
        &plane,
        "dupe-last",
        r#"{"sku":"ABC-1234","qty":1,"qty":100}"#,
    )
    .await;
    assert_eq!(loser.status, Status::BAD_REQUEST);
}

#[tokio::test]
async fn blocking_response_validation_turns_a_broken_contract_into_502() {
    let backend = origin().await;
    let plane = start(DOCUMENT, &backend).await;
    // 502, not 500: the gateway worked and the backend broke its contract. Not the backend's 200,
    // which a consumer that trusted the contract would have parsed as garbage.
    assert_eq!(
        order(&plane, "resp-bad", VALID).await.status,
        Status::BAD_GATEWAY
    );
    assert_eq!(backend.requests().len(), 1);
}

#[tokio::test]
async fn a_conforming_response_passes_through_untouched() {
    let backend = origin().await;
    let plane = start(DOCUMENT, &backend).await;
    let answer = order(&plane, "resp-good", VALID).await;
    assert_eq!(answer.status, Status::OK);
    assert_eq!(answer.body.as_ref(), br#"{"orderId":"ord_9"}"#);
}

/// A blocking check reads the body whole before the caller sees it; the headers a consumer verifies the
/// body with are the backend's own and go on unchanged.
#[tokio::test]
async fn a_validated_response_keeps_its_etag_and_digest_headers() {
    let backend = Backend::full(|_| {
        let mut reply = Response::new(full(Bytes::from_static(br#"{"orderId":"ord_9"}"#)));
        let headers = reply.headers_mut();
        headers.insert(
            header::CONTENT_TYPE,
            HeaderValue::from_static("application/json"),
        );
        headers.insert(header::ETAG, HeaderValue::from_static("\"v7\""));
        headers.insert(
            "content-md5",
            HeaderValue::from_static("Q2hlY2sgSW50ZWdyaXR5IQ=="),
        );
        headers.insert(
            "content-digest",
            HeaderValue::from_static("sha-256=:deadbeef:"),
        );
        reply
    })
    .await;
    let plane = start(DOCUMENT, &backend).await;
    let answer = order(&plane, "resp-good", VALID).await;
    assert_eq!(answer.status, Status::OK);
    assert_eq!(answer.header("etag"), Some("\"v7\""));
    assert_eq!(
        answer.header("content-md5"),
        Some("Q2hlY2sgSW50ZWdyaXR5IQ==")
    );
    assert_eq!(answer.header("content-digest"), Some("sha-256=:deadbeef:"));
}

#[tokio::test]
async fn warning_on_the_response_leaves_the_backends_body_exactly_as_it_was() {
    let backend = origin().await;
    let plane = start(DOCUMENT, &backend).await;
    let answer = order(&plane, "resp-warn", VALID).await;
    assert_eq!(answer.status, Status::OK);
    assert_eq!(answer.body.as_ref(), br#"{"orderId":7}"#);
    eventually(async || plane.gateway.warning.observed.load(Relaxed) > 0).await;
}

#[tokio::test]
async fn response_validation_is_off_by_default() {
    // The backend breaks the contract and the route has no validate unit: a backend contract, not a
    // consumer one, so the consumer still gets the answer.
    let backend = origin().await;
    let plane = start(DOCUMENT, &backend).await;
    let answer = order(&plane, "resp-off", VALID).await;
    assert_eq!(answer.status, Status::OK);
    assert_eq!(answer.body.as_ref(), br#"{"orderId":7}"#);
}

#[tokio::test]
async fn blocking_validation_charges_buffered_bytes_and_gives_them_back() {
    let backend = origin().await;
    let plane = start(BUDGET, &backend).await;
    let answer = order(&plane, "budget-charge", VALID).await;
    assert_eq!(answer.status, Status::OK);
    assert_eq!(answer.json(), json!({"orderId": "ord_1"}));
    assert_eq!(backend.requests().len(), 1);
    assert_eq!(plane.gateway.bytes.used(), 0);
}

#[tokio::test]
async fn optional_validation_replays_the_response_after_budget_exhaustion() {
    let backend = origin().await;
    let plane = start(BUDGET, &backend).await;
    // Over the one-mebibyte budget: the sample cannot be buffered, so it is dropped and counted, and
    // the caller still gets every byte the backend sent.
    let answer = order(&plane, "budget-replay", VALID).await;
    assert_eq!(answer.status, Status::OK);
    let expected = format!(r#"{{"orderId":"{}"}}"#, "x".repeat(1_500_000));
    assert_eq!(answer.body.as_ref(), expected.as_bytes());
    eventually(async || plane.gateway.warning.dropped.load(Relaxed) == 1).await;
    assert_eq!(plane.gateway.bytes.used(), 0);
}

#[tokio::test]
async fn blocking_validation_past_the_buffer_budget_sheds_503_and_never_forwards() {
    let backend = origin().await;
    let plane = start(BUDGET, &backend).await;
    // Too large to buffer within the budget: shed, not admitted unvalidated (design section 8.4).
    let big = format!(
        r#"{{"sku":"ABC-1234","qty":2,"note":"{}"}}"#,
        "x".repeat(1_500_000)
    );
    let answer = order(&plane, "budget-shed", &big).await;
    assert_eq!(answer.status, Status::SERVICE_UNAVAILABLE);
    assert!(backend.requests().is_empty());
}

#[tokio::test]
async fn a_budget_shed_tells_the_caller_when_to_retry() {
    let backend = origin().await;
    let plane = start(BUDGET, &backend).await;
    let big = format!(
        r#"{{"sku":"ABC-1234","qty":2,"note":"{}"}}"#,
        "x".repeat(1_500_000)
    );
    let answer = order(&plane, "budget-shed", &big).await;
    // The request-side shed tells the caller to come back in a second.
    assert_eq!(answer.header("retry-after"), Some("1"));
    assert!(String::from_utf8_lossy(&answer.body).contains("body-buffer ceiling"));
}

#[test]
fn the_sampling_decision_is_deterministic_in_the_key_and_the_request_id() {
    // Two independent samplers with no shared state: the same inputs give the same answer, or a report
    // could not be reproduced and a fleet would not sample consistently.
    let policy = sampling(
        json!({"rate": 0.5, "coldStart": 0, "alwaysUnderBytes": 0, "onFailureEscalateSec": 0}),
    );
    let (a, b) = (Arc::new(Sampler::default()), Arc::new(Sampler::default()));
    let ids: Vec<String> = (1..=40).map(|n| format!("r{n}")).collect();
    let mut picked = 0;
    for id in &ids {
        let first = a
            .select(&policy, "op", Some("sub"), id.as_bytes(), 1000)
            .is_some();
        assert_eq!(
            first,
            b.select(&policy, "op", Some("sub"), id.as_bytes(), 1000)
                .is_some()
        );
        picked += usize::from(first);
    }
    // And it is a rate, not a constant answer.
    assert!(picked > 0 && picked < ids.len());
}

#[test]
fn a_body_cheap_enough_to_check_is_always_checked() {
    let policy = sampling(
        json!({"rate": f64::MIN_POSITIVE, "coldStart": 0, "alwaysUnderBytes": 4096, "onFailureEscalateSec": 0}),
    );
    let sampler = Arc::new(Sampler::default());
    assert!(
        sampler
            .select(&policy, "op", Some("sub"), b"r", 100)
            .is_some()
    );
    assert!(
        sampler
            .select(&policy, "op", Some("sub"), b"r", 8192)
            .is_none()
    );
}

#[test]
fn the_first_requests_on_a_new_key_are_always_checked() {
    let policy = sampling(
        json!({"rate": f64::MIN_POSITIVE, "coldStart": 3, "alwaysUnderBytes": 0, "onFailureEscalateSec": 0}),
    );
    let sampler = Arc::new(Sampler::default());
    for n in 1..=3 {
        assert!(
            sampler
                .select(&policy, "fresh", None, format!("r{n}").as_bytes(), 9999)
                .is_some()
        );
    }
    assert!(
        sampler
            .select(&policy, "fresh", None, b"r4", 9999)
            .is_none()
    );
    // A new sampler, which is what a config change gives the instance, is armed again.
    assert!(
        Arc::new(Sampler::default())
            .select(&policy, "fresh", None, b"r4", 9999)
            .is_some()
    );
}

#[tokio::test]
async fn a_config_change_re_arms_sampling_on_the_instance() {
    let backend = origin().await;
    let mut plane = plane_with_artifacts(&[DOCUMENT, BUDGET], &[BUNDLE], backend.addr).await;
    assert!(plane.poll().await.unwrap());
    let before = plane.gateway.active.load_full().unwrap();
    let policy = sampling(
        json!({"rate": f64::MIN_POSITIVE, "coldStart": 1, "alwaysUnderBytes": 0, "onFailureEscalateSec": 0}),
    );
    assert!(
        before
            .sampler
            .select(&policy, "op", None, b"r1", 9999)
            .is_some()
    );
    assert!(
        before
            .sampler
            .select(&policy, "op", None, b"r2", 9999)
            .is_none()
    );

    plane.fake.serve(1);
    assert!(plane.poll().await.unwrap());
    let after = plane.gateway.active.load_full().unwrap();
    assert!(
        after
            .sampler
            .select(&policy, "op", None, b"r1", 9999)
            .is_some()
    );
}

#[tokio::test]
async fn validation_counters_travel_on_the_poll_and_are_subtracted_when_it_is_accepted() {
    let backend = origin().await;
    let mut plane = plane_with_artifacts(&[DOCUMENT], &[BUNDLE], backend.addr)
        .await
        .reporting_telemetry();
    assert!(plane.poll().await.unwrap());
    assert_eq!(
        order(&plane, "default", r#"{"sku":"nope","qty":1}"#)
            .await
            .status,
        Status::BAD_REQUEST
    );
    // The first poll activated the document, before the rejection, so the rejection is in the second.
    plane.poll().await.unwrap();
    let rejected = |body: &Value| body["telemetry"]["validation"]["rejected"].as_u64();
    assert_eq!(rejected(&plane.fake.polls()[1]), Some(1));
    // The report was accepted, so what it carried is gone; a re-sent report would double-count.
    plane.poll().await.unwrap();
    assert_eq!(rejected(&plane.fake.polls()[2]), Some(0));
}

#[tokio::test]
async fn healthz_exposes_the_validation_state_an_operator_needs() {
    let backend = origin().await;
    let plane = start(DOCUMENT, &backend).await;
    assert_eq!(
        order(&plane, "default", r#"{"sku":"nope","qty":1}"#)
            .await
            .status,
        Status::BAD_REQUEST
    );
    let health = plane.health().await;
    assert!(health["validationWarnings"].is_object(), "{health}");
    assert!(health["validationBufferUsage"].is_object(), "{health}");
}

// ------------------------------------------------------------------------------ bodies that are not JSON

const UPLOADS: &str = include_str!("../testdata/uploads.json");
const UPLOADS_BUNDLE: &[u8] = include_bytes!("../testdata/uploads_bundle.json");
const FILE: &str = "%PDF-1.7\u{0}\u{1} {\"not\": json";

/// The uploads plane: request and response validation blocking on `/uploads`, warning on `/uploads-warning`.
/// The origin answers in the media type `x-want` names: a JSON body that breaks its contract, or a file.
async fn uploads() -> (Backend, Plane) {
    let backend = Backend::full(|seen| {
        let (media, body) = match seen.headers.get("x-want").map(HeaderValue::as_bytes) {
            Some(b"pdf") => ("application/pdf", FILE),
            Some(b"html") => ("text/html", "<p>down</p>"),
            Some(b"bad") => ("application/json", r#"{"name":7}"#),
            _ => ("application/json", r#"{"name":"a"}"#),
        };
        response(Status::OK, media, Bytes::from_static(body.as_bytes()))
    })
    .await;
    let mut plane = plane_with_artifacts(&[UPLOADS], &[UPLOADS_BUNDLE], backend.addr).await;
    assert!(plane.poll().await.unwrap());
    (backend, plane)
}

async fn upload(plane: &Plane, path: &str, extra: &[(&str, &str)], body: &str) -> Answer {
    let key = fixture_key(path.split('/').nth(1).unwrap());
    let mut headers = vec![("x-api-key", key.as_str())];
    headers.extend_from_slice(extra);
    call(plane.address, "POST", &at(path), &headers, body).await
}

#[tokio::test]
async fn a_declared_body_that_is_not_json_is_forwarded_as_it_was_sent() {
    let (backend, plane) = uploads().await;
    for media in [
        "application/octet-stream",
        "Application/Octet-Stream; v=1",
        // Declared with a parameter, which is no part of the type.
        "multipart/form-data; boundary=other",
    ] {
        let answer = upload(&plane, "/uploads/files", &[("content-type", media)], FILE).await;
        assert_eq!(answer.status, Status::OK, "{media}: {:?}", answer.body);
        assert_eq!(
            backend.requests().last().unwrap().body.as_ref(),
            FILE.as_bytes()
        );
    }
    // An empty file is a body of its declared type, not a missing one.
    let empty = [("content-type", "application/octet-stream")];
    let answer = upload(&plane, "/uploads/raw", &empty, "").await;
    assert_eq!(answer.status, Status::OK);
    assert_eq!(plane.gateway.bytes.used(), 0);
}

#[tokio::test]
async fn an_upload_is_still_bounded_by_the_routes_body_ceiling() {
    let (backend, plane) = uploads().await;
    let large = "x".repeat(9 << 20);
    let media = [("content-type", "application/octet-stream")];
    let answer = upload(&plane, "/uploads/files", &media, &large).await;
    assert_eq!(answer.status, Status::PAYLOAD_TOO_LARGE);
    assert!(backend.requests().is_empty());
}

/// Not a way around the schema: what the operation declares as JSON is checked beside the uploads, a type it does
/// not declare is held to JSON structure as before, and under `*/*` the caller's own type changes nothing.
#[tokio::test]
async fn naming_another_type_does_not_get_a_json_body_past_its_schema() {
    let (backend, plane) = uploads().await;
    let wrong = r#"{"name":7}"#;
    for (path, media, body) in [
        ("/uploads/files", "application/json", wrong),
        ("/uploads/files", "text/plain", "plain text"),
        ("/uploads/any", "application/octet-stream", wrong),
        ("/uploads/any", "text/plain", "plain text"),
    ] {
        let answer = upload(&plane, path, &[("content-type", media)], body).await;
        assert_eq!(answer.status, Status::BAD_REQUEST, "{path} as {media}");
    }
    assert!(backend.requests().is_empty());
}

#[tokio::test]
async fn a_required_upload_that_is_missing_is_refused() {
    let (backend, plane) = uploads().await;
    let answer = upload(&plane, "/uploads/raw", &[], "").await;
    // No Content-Type and no body: nothing says an empty file was meant.
    assert_eq!(answer.status, Status::BAD_REQUEST);
    assert_eq!(answer.json()["detail"], "/: a request body is required");
    assert!(backend.requests().is_empty());
}

#[tokio::test]
async fn a_declared_answer_that_is_not_json_passes_blocking_response_validation() {
    let (_backend, plane) = uploads().await;
    let ask = async |want| {
        let headers = [
            ("content-type", "application/octet-stream"),
            ("x-want", want),
        ];
        upload(&plane, "/uploads/raw", &headers, FILE).await
    };
    let file = ask("pdf").await;
    assert_eq!(file.status, Status::OK);
    assert_eq!(file.body.as_ref(), FILE.as_bytes());
    assert_eq!(ask("bad").await.status, Status::BAD_GATEWAY);
    // A type the status does not declare is still not an answer the contract allows.
    assert_eq!(ask("html").await.status, Status::BAD_GATEWAY);
}

#[tokio::test]
async fn warning_mode_finds_nothing_wrong_with_an_upload() {
    let (_backend, plane) = uploads().await;
    let headers = [
        ("content-type", "application/octet-stream"),
        ("x-want", "pdf"),
    ];
    let answer = upload(&plane, "/uploads-warning/files", &headers, FILE).await;
    assert_eq!(answer.status, Status::OK);
    // Observations are counted on workers, so a JSON call that is wrong is counted first to know they have run.
    let json = [("content-type", "application/json")];
    upload(&plane, "/uploads-warning/files", &json, r#"{"name":7}"#).await;
    eventually(async || plane.gateway.warning.observed.load(Relaxed) > 0).await;
    assert_eq!(plane.gateway.warning.observed.load(Relaxed), 1);
    assert_eq!(plane.gateway.warning.dropped.load(Relaxed), 0);
}
