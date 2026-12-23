//! The quota family: the fleet-wide allowance a subscriber is held to, as the gateway counts it and
//! enforces it. The document is the control plane's own answer, written by `test/quota.test.ts`
//! (`testdata/quota.json`): a route with emitted headers (`/meter`, 3 calls an hour), a route two
//! instances share (`/shared`, 4), and a product scope (`/pool`, 2). The reports this file's
//! two-instance and delta tests send are recorded for the bun replays (`testdata/quota_report_*.json`);
//! the control plane's half of the exchange is bun's.
//!
//! The counter itself (the table bound, the sequenced report, the monotone fleet count) is covered by
//! the unit tests in `subscription_limits.rs`, which this file does not repeat.

use super::*;
use time::{OffsetDateTime, format_description::well_known::Rfc3339};

const QUOTA: &str = include_str!("../testdata/quota.json");

/// The recorded reports name their windows at the epoch; the bun replay moves them to its own clock.
const EPOCH: &str = "1970-01-01T00:00:00.000Z";

/// The subscription the fixture gives the product `product`: its alias and the product's alias.
fn subscription_for(plane: &Plane, product: &str) -> (String, String) {
    let name = format!("Orders -> {product}-product");
    let found = plane.documents[0]["subscriptions"]
        .as_array()
        .expect("the fixture lists its subscriptions")
        .iter()
        .find(|subscription| subscription["subscriptionName"] == name)
        .unwrap_or_else(|| panic!("no subscription named {name}"));
    (
        found["id"].as_str().unwrap().to_owned(),
        found["productId"].as_str().unwrap().to_owned(),
    )
}

/// The resource id of the route under `base_path` (the fixture's paths carry the domain prefix).
fn resource_for(plane: &Plane, base_path: &str) -> String {
    plane.documents[0]["routes"]
        .as_array()
        .expect("the fixture lists its routes")
        .iter()
        .find(|route| {
            route["basePath"]
                .as_str()
                .is_some_and(|path| path.ends_with(base_path))
        })
        .map(|route| route["resourceId"].as_str().unwrap().to_owned())
        .unwrap_or_else(|| panic!("no route under {base_path}"))
}

/// The start of the hourly window the clock is in, as the control plane names it.
fn hour_start() -> String {
    let now = OffsetDateTime::now_utc().unix_timestamp();
    let start = now.div_euclid(3600) * 3600;
    OffsetDateTime::from_unix_timestamp(start)
        .unwrap()
        .format(&Rfc3339)
        .unwrap()
}

/// A fleet aggregate for an hourly window, as the control plane would send it.
fn aggregate(subscription: &str, scope: &str, id: &str, count: u64) -> Value {
    json!({
        "subscriptionId": subscription, "scopeKind": scope, "scopeId": id,
        "periodSec": 3600, "windowStart": hour_start(), "count": count,
    })
}

/// A poll body as the bun replay reads it: the quota windows at the epoch, the telemetry's timing (the
/// telemetry family's concern) zeroed out, and the held digest left out. The digest is re-sealed with
/// the test's own backend port, so it differs from run to run.
fn recorded(mut body: Value) -> Value {
    for delta in body["quota"]["deltas"].as_array_mut().into_iter().flatten() {
        delta["windowStart"] = json!(EPOCH);
    }
    body["instance"]["activeDigest"] = Value::Null;
    body["telemetry"] = json!({"droppedSeries": 0, "droppedWindows": 0, "windows": []});
    body
}

/// The last poll's quota deltas, as the gateway sent them.
fn last_deltas(plane: &Plane) -> Vec<Value> {
    plane
        .fake
        .polls()
        .last()
        .and_then(|body| body["quota"]["deltas"].as_array().cloned())
        .unwrap_or_default()
}

#[tokio::test]
async fn past_the_quota_the_answer_is_403_with_a_reset_not_429() {
    let backend = Backend::echo().await;
    let mut plane = Plane::start(&[QUOTA], backend.addr).await;
    assert!(plane.poll().await.unwrap());
    let key = fixture_key("meter");
    let keyed = [("X-Api-Key", key.as_str())];

    for _ in 0..3 {
        assert_eq!(
            plane.get("/meter/tick", &keyed).await.status,
            StatusCode::OK
        );
    }
    // 403 rather than 429: a rate limit says "slow down", a quota says "you have spent your allowance",
    // and only one of those is fixed by waiting a second. The reset says when the allowance comes back.
    let over = plane.get("/meter/tick", &keyed).await;
    assert_eq!(over.status, StatusCode::FORBIDDEN);
    assert_eq!(over.json()["limit"], 3);
    assert!(over.json()["resetSec"].as_i64().unwrap() > 0);
    assert_eq!(backend.requests().len(), 3);
}

#[tokio::test]
async fn windows_align_to_the_epoch_so_the_reset_has_an_answer() {
    let backend = Backend::echo().await;
    let mut plane = Plane::start(&[QUOTA], backend.addr).await;
    assert!(plane.poll().await.unwrap());
    let key = fixture_key("meter");
    let answer = plane
        .get("/meter/tick", &[("X-Api-Key", key.as_str())])
        .await;

    // Not rolling: the hour ends at the top of the hour from the epoch, so every instance agrees on it
    // from the same clock, with nothing exchanged.
    let reset: i64 = answer.header("x-quota-reset").unwrap().parse().unwrap();
    let expected = 3600 - OffsetDateTime::now_utc().unix_timestamp().rem_euclid(3600);
    assert!(
        (reset - expected).abs() <= 2,
        "reset {reset}, expected about {expected}"
    );
}

#[tokio::test]
async fn the_fleet_aggregate_plus_this_instances_own_delta_is_what_is_enforced() {
    let backend = Backend::echo().await;
    let mut plane = Plane::start(&[QUOTA], backend.addr).await;
    assert!(plane.poll().await.unwrap());
    let key = fixture_key("meter");
    let keyed = [("X-Api-Key", key.as_str())];
    let (subscription, _) = subscription_for(&plane, "meter");
    let resource = resource_for(&plane, "/meter");

    // The fleet has used two of three as of this poll; this instance may take one more.
    plane
        .fake
        .serve_aggregates(vec![aggregate(&subscription, "route", &resource, 2)]);
    plane.poll().await.unwrap();
    assert_eq!(
        plane.get("/meter/tick", &keyed).await.status,
        StatusCode::OK
    );
    assert_eq!(
        plane.get("/meter/tick", &keyed).await.status,
        StatusCode::FORBIDDEN
    );
}

#[tokio::test]
async fn a_delta_is_handed_over_once_and_an_acknowledged_aggregate_absorbs_it() {
    let backend = Backend::echo().await;
    let mut plane = Plane::start(&[QUOTA], backend.addr).await;
    assert!(plane.poll().await.unwrap());
    let key = fixture_key("meter");
    let keyed = [("X-Api-Key", key.as_str())];
    for _ in 0..3 {
        assert_eq!(
            plane.get("/meter/tick", &keyed).await.status,
            StatusCode::OK
        );
    }

    plane.poll().await.unwrap();
    let handed = last_deltas(&plane);
    assert_eq!(handed.len(), 1);
    assert_eq!(handed[0]["count"], 3);

    // Moved aside by that poll: the next one sends nothing for this subscription.
    plane.poll().await.unwrap();
    assert!(last_deltas(&plane).is_empty());

    // The control plane's answer already holds the three; the allowance stays spent.
    let (subscription, _) = subscription_for(&plane, "meter");
    let resource = resource_for(&plane, "/meter");
    plane
        .fake
        .serve_aggregates(vec![aggregate(&subscription, "route", &resource, 3)]);
    plane.poll().await.unwrap();
    assert_eq!(
        plane.get("/meter/tick", &keyed).await.status,
        StatusCode::FORBIDDEN
    );
}

#[tokio::test]
async fn enforcement_continues_through_a_control_plane_outage_at_the_last_aggregate() {
    let backend = Backend::echo().await;
    let mut plane = Plane::start(&[QUOTA], backend.addr).await;
    let key = fixture_key("meter");
    let keyed = [("X-Api-Key", key.as_str())];
    let (subscription, _) = subscription_for(&plane, "meter");
    let resource = resource_for(&plane, "/meter");
    plane
        .fake
        .serve_aggregates(vec![aggregate(&subscription, "route", &resource, 2)]);
    assert!(plane.poll().await.unwrap());

    // The control plane goes away: no further aggregates, and this instance keeps counting on top of
    // the last one it was given. Staleness makes it permissive, never blind.
    plane.fake.refuse(503, "application/json", "{}");
    assert!(plane.poll().await.is_err());
    assert_eq!(
        plane.get("/meter/tick", &keyed).await.status,
        StatusCode::OK
    );
    assert_eq!(
        plane.get("/meter/tick", &keyed).await.status,
        StatusCode::FORBIDDEN
    );
}

#[tokio::test]
async fn a_quota_with_no_subscription_to_attribute_is_not_enforced() {
    let backend = Backend::echo().await;
    let mut plane = Plane::start(&[QUOTA], backend.addr).await;
    assert!(plane.poll().await.unwrap());

    // Refused for want of a key, before the quota is reached, and nothing is counted against the route.
    assert_eq!(
        plane.get("/meter/tick", &[]).await.status,
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(plane.health().await["quotaKeys"], 0);
    assert!(backend.requests().is_empty());
}

#[tokio::test]
async fn a_product_scope_shares_one_allowance_across_the_product_and_reports_it_as_such() {
    let backend = Backend::echo().await;
    let mut plane = Plane::start(&[QUOTA], backend.addr).await;
    assert!(plane.poll().await.unwrap());
    let key = fixture_key("pool");
    let keyed = [("X-Api-Key", key.as_str())];

    assert_eq!(plane.get("/pool/tick", &keyed).await.status, StatusCode::OK);
    assert_eq!(plane.get("/pool/tick", &keyed).await.status, StatusCode::OK);
    assert_eq!(
        plane.get("/pool/tick", &keyed).await.status,
        StatusCode::FORBIDDEN
    );

    // Counted against the product, not the route, which is what makes it shared.
    plane.poll().await.unwrap();
    let (_, product) = subscription_for(&plane, "pool");
    let deltas = last_deltas(&plane);
    assert_eq!(deltas[0]["scopeKind"], "product");
    assert_eq!(deltas[0]["scopeId"], product.as_str());
}

#[tokio::test]
async fn deltas_ride_the_poll_that_already_exists_and_are_recorded_for_the_control_plane() {
    let backend = Backend::echo().await;
    let mut plane = Plane::start(&[QUOTA], backend.addr).await;
    assert!(plane.poll().await.unwrap());
    let key = fixture_key("meter");
    let keyed = [("X-Api-Key", key.as_str())];
    for _ in 0..3 {
        assert_eq!(
            plane.get("/meter/tick", &keyed).await.status,
            StatusCode::OK
        );
    }

    // One POST carries the telemetry and the quota up; nothing else is sent.
    plane.poll().await.unwrap();
    let body = plane.fake.polls().last().unwrap().clone();
    assert_eq!(last_deltas(&plane)[0]["count"], 3);
    check_poll_report("quota_report_deltas", &recorded(body));
}

#[tokio::test]
async fn a_report_the_control_plane_did_not_answer_is_sent_again_under_the_same_sequence() {
    let backend = Backend::echo().await;
    let mut plane = Plane::start(&[QUOTA], backend.addr).await;
    assert!(plane.poll().await.unwrap());
    let key = fixture_key("meter");
    let keyed = [("X-Api-Key", key.as_str())];
    for _ in 0..3 {
        assert_eq!(
            plane.get("/meter/tick", &keyed).await.status,
            StatusCode::OK
        );
    }

    // The control plane fails the answer: it may already have counted the report, so the gateway
    // must not put the counts back into its own counters.
    plane.fake.refuse(500, "application/json", "{}");
    assert!(plane.poll().await.is_err());
    plane.fake.resume();
    plane.poll().await.unwrap();

    // Sent twice, and identically: the same deltas under the same sequence, so the control plane
    // counts the three once.
    let polls = plane.fake.polls();
    let first = &polls[polls.len() - 2]["quota"];
    let second = &polls[polls.len() - 1]["quota"];
    assert_eq!(second["seq"], 1);
    assert_eq!(first, second);
    assert_eq!(second["deltas"][0]["count"], 3);

    // Acknowledged, so the next poll reports nothing for it.
    plane.poll().await.unwrap();
    assert!(last_deltas(&plane).is_empty());
}

#[tokio::test]
async fn two_instances_share_one_allowance_once_the_control_plane_has_summed_their_reports() {
    let backend = Backend::echo().await;
    let mut one = Plane::start(&[QUOTA], backend.addr).await;
    let mut two = Plane::start(&[QUOTA], backend.addr).await;
    assert!(one.poll().await.unwrap());
    assert!(two.poll().await.unwrap());
    let key = fixture_key("shared");
    let keyed = [("X-Api-Key", key.as_str())];

    // Three on one instance, one on the other: four in total, which is the whole allowance.
    for _ in 0..3 {
        assert_eq!(one.get("/shared/tick", &keyed).await.status, StatusCode::OK);
    }
    assert_eq!(two.get("/shared/tick", &keyed).await.status, StatusCode::OK);
    one.poll().await.unwrap();
    two.poll().await.unwrap();
    let (subscription, _) = subscription_for(&one, "shared");
    let resource = resource_for(&one, "/shared");

    // The control plane sums what both reported, and both are told the total.
    assert_eq!(last_deltas(&one)[0]["count"], 3);
    assert_eq!(last_deltas(&two)[0]["count"], 1);
    let total = aggregate(&subscription, "route", &resource, 4);
    one.fake.serve_aggregates(vec![total.clone()]);
    two.fake.serve_aggregates(vec![total]);
    one.poll().await.unwrap();
    two.poll().await.unwrap();

    // Neither instance had counted four itself; without the exchange each would still have one or
    // three left, which is the "times the fleet size" error.
    assert_eq!(
        one.get("/shared/tick", &keyed).await.status,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        two.get("/shared/tick", &keyed).await.status,
        StatusCode::FORBIDDEN
    );

    let first = one.fake.polls()[1].clone();
    let second = two.fake.polls()[1].clone();
    check_poll_report("quota_report_shared_a", &recorded(first));
    check_poll_report("quota_report_shared_b", &recorded(second));
}
