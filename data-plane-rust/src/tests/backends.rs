//! The backends family: origin pools (round robin, failover), retries to the next origin, the
//! circuit breaker per origin per instance, the pool-open answer, the 4xx rule, and the whole-request
//! timeout budget. The documents are the control plane's own, written by `test/backends.test.ts`
//! (`testdata/backends.json`): every pool names `http://127.0.0.1:1/a` and `/b`, which each test
//! maps to its own local origins with [`fixture_origins`].
//!
//! The selection-order rules of the old Bun `shared/backend.ts` are not repeated here:
//! `origin_pool.rs` tests the weighted rotation, and the tests below answer through the gateway.

use super::*;
use crate::origin_pool::{Breaker, BreakerSettings, Rotation};
use std::{net::SocketAddr, time::Duration as StdDuration};

const BACKENDS: &str = include_str!("../testdata/backends.json");

/// How long an open breaker takes to half-open. `openSec` is whole seconds, so the smallest is one.
const OPEN_WINDOW: StdDuration = StdDuration::from_millis(1100);

/// A backend that answers every request with `status` and `body`, at once.
async fn origin(status: Status, body: &'static str) -> Backend {
    Backend::start(move |_| {
        (
            StdDuration::ZERO,
            status,
            "application/json",
            Bytes::from_static(body.as_bytes()),
        )
    })
    .await
}

/// A plane over the pool fixtures, with the pool's two placeholders mapped to `a` and `b`.
async fn pools(a: SocketAddr, b: SocketAddr) -> Plane {
    let mut plane = plane_of(vec![fixture_origins(
        BACKENDS,
        &[("http://127.0.0.1:1/a", a), ("http://127.0.0.1:1/b", b)],
    )])
    .await;
    assert!(plane.poll().await.unwrap());
    plane
}

fn settings(failures: u64, window_sec: u64) -> BreakerSettings {
    BreakerSettings::compile(&json!({
        "failures": failures,
        "windowSec": window_sec,
        "openSec": 1,
        "halfOpenProbes": 1,
    }))
    .unwrap()
}

// --------------------------------------------------------------------------- the breaker itself

#[tokio::test]
async fn the_breaker_opens_on_repeated_failures_and_admits_one_probe_after_its_window() {
    let breaker = Breaker::new(settings(3, 60));
    for _ in 0..3 {
        breaker.admit().unwrap().settle(false);
    }
    assert_eq!(breaker.open_state(), Some("open"));
    assert!(breaker.admit().is_none());

    tokio::time::sleep(OPEN_WINDOW).await;
    let probe = breaker
        .admit()
        .expect("the window has passed, so one probe is admitted");
    // One probe at a time: half-open is not "open the floodgates and see".
    assert!(breaker.admit().is_none());
    probe.settle(true);
    assert_eq!(breaker.open_state(), None);
    assert!(breaker.admit().is_some());
}

#[tokio::test]
async fn a_probe_that_learned_nothing_gives_its_slot_back() {
    let breaker = Breaker::new(settings(3, 60));
    for _ in 0..3 {
        breaker.admit().unwrap().settle(false);
    }
    tokio::time::sleep(OPEN_WINDOW).await;
    // Dropped unsettled: it ran out of time before it was sent. That is no news about the origin,
    // and without the release the slot would be held for good (`formal/Formal/Breaker.lean`).
    drop(breaker.admit().unwrap());
    assert_eq!(breaker.open_state(), Some("half-open"));
    assert!(
        breaker.admit().is_some(),
        "the slot came back, so the next probe is admitted"
    );
}

#[tokio::test]
async fn a_failed_probe_reopens_immediately() {
    let breaker = Breaker::new(settings(3, 60));
    for _ in 0..3 {
        breaker.admit().unwrap().settle(false);
    }
    tokio::time::sleep(OPEN_WINDOW).await;
    breaker.admit().unwrap().settle(false);
    // Not "two more failures to reopen": one probe was enough to learn the answer.
    assert_eq!(breaker.open_state(), Some("open"));
    assert!(breaker.admit().is_none());
}

#[tokio::test]
async fn failures_outside_the_window_do_not_accumulate() {
    let breaker = Breaker::new(settings(3, 1));
    breaker.admit().unwrap().settle(false);
    breaker.admit().unwrap().settle(false);
    tokio::time::sleep(OPEN_WINDOW).await;
    breaker.admit().unwrap().settle(false);
    // Three failures, but spread over more than `windowSec`: an origin that fails twice an hour is
    // not an origin that is down.
    assert_eq!(breaker.open_state(), None);
}

// ------------------------------------------------------------------------ the rotation itself

/// The weighted order (`origin_pool.rs`, `Rotation`): every order names each origin once, and across a
/// cycle an origin leads as many times as its weight, so the heavier one takes three of every four.
#[test]
fn a_weighted_rotation_leads_each_cycle_in_proportion_to_weight() {
    let rotation = Rotation::new([3, 1].into_iter());
    let mut leads = [0usize; 2];
    for _ in 0..4 {
        let order = rotation.next_order().to_vec();
        assert_eq!(order.len(), 2);
        assert_ne!(order[0], order[1]);
        leads[order[0]] += 1;
    }
    assert_eq!(leads, [3, 1]);
}

// ----------------------------------------------------------------------- pools, through a gateway

#[tokio::test]
async fn round_robin_spreads_requests_across_the_pool() {
    let a = origin(Status::OK, r#"{"who":"a"}"#).await;
    let b = origin(Status::OK, r#"{"who":"b"}"#).await;
    let plane = pools(a.addr, b.addr).await;
    let key = fixture_key("pool-rr");

    for _ in 0..6 {
        assert_eq!(
            get(plane.address, "/pool-rr/ping", &[("X-Api-Key", &key)])
                .await
                .status,
            StatusCode::OK
        );
    }
    assert_eq!(a.requests().len(), 3);
    assert_eq!(b.requests().len(), 3);
}

#[tokio::test]
async fn failover_pins_to_the_primary_while_it_is_healthy() {
    let primary = origin(Status::OK, r#"{"who":"primary"}"#).await;
    let secondary = origin(Status::OK, r#"{"who":"secondary"}"#).await;
    let plane = pools(primary.addr, secondary.addr).await;
    let key = fixture_key("pool-failover");

    for _ in 0..5 {
        assert_eq!(
            get(plane.address, "/pool-failover/ping", &[("X-Api-Key", &key)])
                .await
                .status,
            StatusCode::OK
        );
    }
    assert_eq!(primary.requests().len(), 5);
    // Failover means the secondary is idle until it is needed, not spread evenly for resilience.
    assert_eq!(secondary.requests().len(), 0);
}

#[tokio::test]
async fn a_retry_goes_to_the_next_origin_not_the_one_that_just_failed() {
    let failing = origin(Status::SERVICE_UNAVAILABLE, "nope").await;
    let healthy = origin(Status::OK, r#"{"who":"healthy"}"#).await;
    let plane = pools(failing.addr, healthy.addr).await;
    let key = fixture_key("pool-retry");

    let answer = get(plane.address, "/pool-retry/ping", &[("X-Api-Key", &key)]).await;
    assert_eq!(answer.status, StatusCode::OK);
    assert_eq!(answer.json(), json!({"who": "healthy"}));
    assert_eq!(failing.requests().len(), 1);
    assert_eq!(healthy.requests().len(), 1);
}

#[tokio::test]
async fn the_breaker_opens_on_repeated_failures_and_then_skips_that_origin() {
    let failing = origin(Status::SERVICE_UNAVAILABLE, "nope").await;
    let healthy = origin(Status::OK, r#"{"who":"healthy"}"#).await;
    let plane = pools(failing.addr, healthy.addr).await;
    let key = fixture_key("pool-breaker");

    // Two calls: each tries the failing primary, then succeeds on the secondary. Two failures is the
    // threshold, so the breaker opens.
    assert_eq!(
        get(plane.address, "/pool-breaker/ping", &[("X-Api-Key", &key)])
            .await
            .status,
        StatusCode::OK
    );
    assert_eq!(
        get(plane.address, "/pool-breaker/ping", &[("X-Api-Key", &key)])
            .await
            .status,
        StatusCode::OK
    );
    assert_eq!(failing.requests().len(), 2);

    // From here the failing origin is skipped entirely: not retried, not probed.
    for _ in 0..4 {
        assert_eq!(
            get(plane.address, "/pool-breaker/ping", &[("X-Api-Key", &key)])
                .await
                .status,
            StatusCode::OK
        );
    }
    assert_eq!(failing.requests().len(), 2);
    assert_eq!(healthy.requests().len(), 6);

    let health = plane.health().await;
    let open = health["breakers"].as_array().unwrap();
    assert_eq!(open.len(), 1);
    assert_eq!(open[0]["state"], "open");
    assert!(
        open[0]["key"]
            .as_str()
            .unwrap()
            .contains(&failing.addr.to_string())
    );
}

#[tokio::test]
async fn every_origin_open_is_a_503_pool_refusal() {
    let one = origin(Status::SERVICE_UNAVAILABLE, "nope").await;
    let two = origin(Status::SERVICE_UNAVAILABLE, "nope").await;
    let plane = pools(one.addr, two.addr).await;
    let key = fixture_key("pool-open");

    // The first call trips both, since a retry moves on and fails too.
    get(plane.address, "/pool-open/ping", &[("X-Api-Key", &key)]).await;
    let refused = get(plane.address, "/pool-open/ping", &[("X-Api-Key", &key)]).await;
    assert_eq!(refused.status, StatusCode::SERVICE_UNAVAILABLE);
    // Neither origin was asked again: the second call was refused by the pool, not forwarded.
    assert_eq!(one.requests().len(), 1);
    assert_eq!(two.requests().len(), 1);
}

#[tokio::test]
async fn every_origin_open_names_the_breaker_and_sends_retry_after() {
    let one = origin(Status::SERVICE_UNAVAILABLE, "nope").await;
    let two = origin(Status::SERVICE_UNAVAILABLE, "nope").await;
    let plane = pools(one.addr, two.addr).await;
    let key = fixture_key("pool-open");
    get(plane.address, "/pool-open/ping", &[("X-Api-Key", &key)]).await;
    let refused = get(plane.address, "/pool-open/ping", &[("X-Api-Key", &key)]).await;
    assert!(
        refused
            .header("retry-after")
            .and_then(|value| value.parse::<u64>().ok())
            .is_some_and(|secs| secs > 0 && secs <= 30)
    );
    assert!(
        refused.json()["detail"]
            .as_str()
            .is_some_and(|detail| detail.contains("circuit breaker is open"))
    );
}

#[tokio::test]
async fn a_4xx_is_never_a_breaker_failure() {
    let fussy = origin(Status::BAD_REQUEST, "bad request").await;
    let plane = pools(fussy.addr, fussy.addr).await;
    let key = fixture_key("pool-4xx");

    for _ in 0..5 {
        assert_eq!(
            get(plane.address, "/pool-4xx/ping", &[("X-Api-Key", &key)])
                .await
                .status,
            StatusCode::BAD_REQUEST
        );
    }
    // Still closed after five rejections: the origin is doing its job.
    assert_eq!(plane.health().await["breakers"], json!([]));
    assert_eq!(fussy.requests().len(), 5);
}

#[tokio::test]
async fn breaker_state_is_per_instance_one_gateways_fault_does_not_trip_another() {
    let failing = origin(Status::SERVICE_UNAVAILABLE, "nope").await;
    let healthy = origin(Status::OK, "ok").await;
    let first = pools(failing.addr, healthy.addr).await;
    let key = fixture_key("pool-instance");

    // One attempt and one retry, both refused: the breaker opens on this instance.
    get(first.address, "/pool-instance/ping", &[("X-Api-Key", &key)]).await;
    assert_eq!(
        first.health().await["breakers"].as_array().unwrap().len(),
        1
    );

    // A second instance of the same document, with its own opinion of the same origin.
    let second = pools(failing.addr, healthy.addr).await;
    assert_eq!(second.health().await["breakers"], json!([]));
}

#[tokio::test]
async fn an_origin_without_a_breaker_is_never_skipped() {
    // `solo` has no circuitBreaker unit: fifty failures reach the origin as fifty plain 503s, never a
    // pool refusal, because there is no breaker to open.
    let failing = origin(Status::SERVICE_UNAVAILABLE, "nope").await;
    let healthy = origin(Status::OK, "ok").await;
    let plane = pools(failing.addr, healthy.addr).await;
    let key = fixture_key("solo");

    for _ in 0..50 {
        let answer = get(plane.address, "/solo/ping", &[("X-Api-Key", &key)]).await;
        assert_eq!(answer.status, StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(answer.body, Bytes::from_static(b"nope"));
    }
    assert_eq!(failing.requests().len(), 50);
}

#[tokio::test]
async fn the_whole_request_timeout_is_a_budget_so_retries_do_not_multiply_the_wait() {
    // Two origins, because a pool may not name one origin twice; both are equally slow.
    let slow = || {
        Backend::start(|_| {
            (
                StdDuration::from_millis(400),
                Status::OK,
                "application/json",
                Bytes::from_static(b"{\"ok\":true}"),
            )
        })
    };
    let (first, second) = (slow().await, slow().await);
    let plane = pools(first.addr, second.addr).await;
    let key = fixture_key("pool-timeout");

    let started = std::time::Instant::now();
    let answer = get(plane.address, "/pool-timeout/ping", &[("X-Api-Key", &key)]).await;
    let elapsed = started.elapsed();
    assert_eq!(
        answer.status,
        StatusCode::GATEWAY_TIMEOUT,
        "{}",
        String::from_utf8_lossy(&answer.body)
    );
    // Three attempts at 250 ms each would be 750; the budget is 250 for the request as a whole.
    assert!(elapsed < StdDuration::from_millis(600), "took {elapsed:?}");
}
