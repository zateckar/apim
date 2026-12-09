//! The concurrency family: route and instance ceilings, the shed answers, a streamed body holding
//! its slot, and a caller that leaves taking its upstream call with it. The documents are the
//! control plane's own, written by `test/concurrency.test.ts`: `concurrency.json` is the routes,
//! and `concurrency_capped.json` is a plane whose fleet ceiling is one request.

use super::*;
use std::{net::SocketAddr, sync::atomic::Ordering::Relaxed};
use tokio::{io::AsyncWriteExt, net::TcpStream, sync::watch};

const CONCURRENCY: &str = include_str!("../testdata/concurrency.json");
const CAPPED: &str = include_str!("../testdata/concurrency_capped.json");

/// A request to `path` from a task of its own, so it can be parked while the test goes on.
fn parked(address: SocketAddr, path: &'static str) -> tokio::task::JoinHandle<Answer> {
    tokio::spawn(async move { call(address, "GET", path, &[], "").await })
}

// ------------------------------------------------------------------------------ the ceilings

#[tokio::test]
async fn a_saturated_route_sheds_503_while_another_route_keeps_answering() {
    let (release, gate) = watch::channel(false);
    let origin = gated_origin(gate).await;
    let mut plane = Plane::start(&[CONCURRENCY], origin.addr).await;
    assert!(plane.poll().await.unwrap());
    let address = plane.address;

    // Two requests in, both held by the backend, neither answered.
    let held = [
        parked(address, "/it/solution/slow/pet"),
        parked(address, "/it/solution/slow/pet"),
    ];
    eventually(async || origin.seen.load(Relaxed) == 2).await;
    assert_eq!(plane.gateway.in_flight.load(Relaxed), 2);

    // The third is shed rather than queued, and says when to come back.
    let shed = call(address, "GET", "/it/solution/slow/pet", &[], "").await;
    assert_eq!(shed.status, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(shed.header("retry-after"), Some("3"));
    // Shed means shed: the backend never saw it.
    assert_eq!(origin.seen.load(Relaxed), 2);

    // The whole point: a different route is completely unaffected.
    let fast = call(address, "GET", "/it/solution/fast/pet", &[], "").await;
    assert_eq!(fast.status, StatusCode::OK);
    assert_eq!(fast.json(), json!({"fast": true}));

    // The slots come back when the answers have finished.
    release.send(true).unwrap();
    for request in held {
        let answer = request.await.unwrap();
        assert_eq!(answer.status, StatusCode::OK);
        assert_eq!(answer.json(), json!({"slow": true}));
    }
    eventually(async || plane.gateway.in_flight.load(Relaxed) == 0).await;
}

#[tokio::test]
#[ignore = "parity: Rust's route shed answers 'Route concurrency limit reached' with no scope and no 'shed rather than queued'; Bun says so (bun concurrency.test.ts 'a saturated route sheds 503')"]
async fn a_shed_route_answer_names_its_scope_and_says_it_was_shed() {
    let (release, gate) = watch::channel(false);
    let origin = gated_origin(gate).await;
    let mut plane = Plane::start(&[CONCURRENCY], origin.addr).await;
    assert!(plane.poll().await.unwrap());
    let address = plane.address;
    let held = [
        parked(address, "/it/solution/slow/pet"),
        parked(address, "/it/solution/slow/pet"),
    ];
    eventually(async || origin.seen.load(Relaxed) == 2).await;

    let shed = call(address, "GET", "/it/solution/slow/pet", &[], "").await;
    assert_eq!(shed.json()["scope"], "route");
    assert!(
        shed.json()["detail"]
            .as_str()
            .is_some_and(|detail| detail.contains("shed rather than queued"))
    );
    release.send(true).unwrap();
    for request in held {
        request.await.unwrap();
    }
}

#[tokio::test]
async fn the_instance_ceiling_protects_routes_that_have_no_unit_attached() {
    let (release, gate) = watch::channel(false);
    let origin = gated_origin(gate).await;
    let mut plane = Plane::start(&[CAPPED], origin.addr).await;
    assert!(plane.poll().await.unwrap());
    let address = plane.address;

    let held = parked(address, "/it/solution/plain/pet");
    eventually(async || origin.seen.load(Relaxed) == 1).await;

    let shed = call(address, "GET", "/it/solution/plain/pet", &[], "").await;
    assert_eq!(shed.status, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(plane.gateway.in_flight.load(Relaxed), 1);

    release.send(true).unwrap();
    assert_eq!(held.await.unwrap().status, StatusCode::OK);
}

#[tokio::test]
#[ignore = "parity: Rust's instance refusal has no scope and no maxInFlight; Bun says scope 'instance' and maxInFlight 1 (bun concurrency.test.ts 'the instance ceiling protects routes')"]
async fn the_instance_ceiling_answer_names_the_instance() {
    let (release, gate) = watch::channel(false);
    let origin = gated_origin(gate).await;
    let mut plane = Plane::start(&[CAPPED], origin.addr).await;
    assert!(plane.poll().await.unwrap());
    let address = plane.address;
    let held = parked(address, "/it/solution/plain/pet");
    eventually(async || origin.seen.load(Relaxed) == 1).await;

    let shed = call(address, "GET", "/it/solution/plain/pet", &[], "").await;
    assert_eq!(shed.json()["scope"], "instance");
    assert_eq!(shed.json()["maxInFlight"], 1);
    release.send(true).unwrap();
    held.await.unwrap();
}

#[tokio::test]
async fn a_full_route_on_a_capped_instance_is_refused_with_503() {
    // The route's ceiling is one, and so is the instance's. The route is full, so the request is
    // refused with 503 whichever ceiling is checked first; which one is named is the parity test below.
    let (release, gate) = watch::channel(false);
    let origin = gated_origin(gate).await;
    let mut plane = Plane::start(&[CAPPED], origin.addr).await;
    assert!(plane.poll().await.unwrap());
    let address = plane.address;
    let held = parked(address, "/it/solution/sick/pet");
    eventually(async || origin.seen.load(Relaxed) == 1).await;

    let shed = call(address, "GET", "/it/solution/sick/pet", &[], "").await;
    assert_eq!(shed.status, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(origin.seen.load(Relaxed), 1);
    release.send(true).unwrap();
    held.await.unwrap();
}

#[tokio::test]
#[ignore = "parity: Rust checks the instance ceiling before the route's, so a full route with a full instance is named as the instance (bun concurrency.test.ts 'the route ceiling is checked first')"]
async fn the_route_ceiling_is_checked_before_the_instance_ceiling() {
    let (release, gate) = watch::channel(false);
    let origin = gated_origin(gate).await;
    let mut plane = Plane::start(&[CAPPED], origin.addr).await;
    assert!(plane.poll().await.unwrap());
    let address = plane.address;
    let held = parked(address, "/it/solution/sick/pet");
    eventually(async || origin.seen.load(Relaxed) == 1).await;

    let shed = call(address, "GET", "/it/solution/sick/pet", &[], "").await;
    assert_eq!(shed.json()["scope"], "route");
    release.send(true).unwrap();
    held.await.unwrap();
}

#[tokio::test]
async fn an_ordinary_streaming_body_holds_its_routes_slot_until_it_is_cancelled() {
    let (first_feed, first_body) = feed();
    let (second_feed, second_body) = feed();
    first_feed.send("first chunk");
    second_feed.send("second");
    drop(second_feed);
    // The script: the streamed answer, then a plain answer for `/fast`, then the next streamed one.
    let origin = ScriptedOrigin::start(vec![
        Scripted::Stream("text/plain", first_body),
        Scripted::Fixed(Status::OK, "text/plain", Bytes::from_static(b"fast")),
        Scripted::Stream("text/plain", second_body),
    ])
    .await;
    let mut plane = Plane::start(&[CONCURRENCY], origin.addr).await;
    assert!(plane.poll().await.unwrap());
    let address = plane.address;

    let mut first = open(address, "/it/solution/body/pet", &[]).await;
    assert_eq!(
        chunk_of(first.body_mut()).await,
        Chunk::Data("first chunk".into())
    );
    assert_eq!(plane.gateway.in_flight.load(Relaxed), 1);

    // The route is full while the first body is unfinished; the refused request never reaches the
    // origin, and another route still answers.
    assert_eq!(
        call(address, "GET", "/it/solution/body/pet", &[], "")
            .await
            .status,
        StatusCode::SERVICE_UNAVAILABLE
    );
    let fast = call(address, "GET", "/it/solution/fast/pet", &[], "").await;
    assert_eq!(fast.body, Bytes::from_static(b"fast"));

    // Cancelling the body frees the slot, and the next request is admitted.
    drop(first);
    eventually(async || plane.gateway.in_flight.load(Relaxed) == 0).await;
    let next = call(address, "GET", "/it/solution/body/pet", &[], "").await;
    assert_eq!(next.status, StatusCode::OK);
    assert_eq!(next.body, Bytes::from_static(b"second"));
    drop(first_feed);
}

#[tokio::test]
async fn rejected_requests_never_take_a_slot_so_a_closed_route_cannot_be_saturated() {
    let origin = ScriptedOrigin::start(vec![]).await;
    let mut plane = Plane::start(&[CONCURRENCY], origin.addr).await;
    assert!(plane.poll().await.unwrap());
    let address = plane.address;

    // A hundred unauthenticated requests: all 401, none of them holding anything.
    for _ in 0..100 {
        let answer = call(address, "GET", "/it/solution/closed/pet", &[], "").await;
        assert_eq!(answer.status, StatusCode::UNAUTHORIZED);
    }
    assert_eq!(plane.gateway.in_flight.load(Relaxed), 0);
    assert_eq!(origin.calls(), 0);
}

// ----------------------------------------------------------------------- a caller that leaves

#[tokio::test]
async fn a_disconnected_client_frees_the_slot_instead_of_waiting_out_the_timeout() {
    let (release, gate) = watch::channel(false);
    let origin = gated_origin(gate).await;
    // The route's timeoutMs is a minute: waiting it out would fail this test rather than pass it slowly.
    let mut plane = Plane::start(&[CONCURRENCY], origin.addr).await;
    assert!(plane.poll().await.unwrap());
    let address = plane.address;

    let mut socket = TcpStream::connect(address).await.unwrap();
    socket
        .write_all(b"GET /it/solution/one/pet HTTP/1.1\r\nHost: gateway\r\n\r\n")
        .await
        .unwrap();
    eventually(async || origin.seen.load(Relaxed) == 1).await;
    assert_eq!(plane.gateway.in_flight.load(Relaxed), 1);

    // The caller gives up. The gateway stops waiting on the backend too.
    drop(socket);
    eventually(async || plane.gateway.in_flight.load(Relaxed) == 0).await;
    assert_eq!(series_with(&plane.gateway, "client-gone").len(), 1);

    // And the freed slot is immediately usable, which is the point of freeing it.
    release.send(true).unwrap();
    assert_eq!(
        call(address, "GET", "/it/solution/one/pet", &[], "")
            .await
            .status,
        StatusCode::OK
    );
}

#[tokio::test]
async fn a_caller_that_leaves_is_counted_as_its_own_outcome_not_as_a_backend_timeout() {
    let (release, gate) = watch::channel(false);
    let origin = gated_origin(gate).await;
    let mut plane = Plane::start(&[CONCURRENCY], origin.addr).await;
    assert!(plane.poll().await.unwrap());
    let address = plane.address;

    let mut socket = TcpStream::connect(address).await.unwrap();
    socket
        .write_all(b"GET /it/solution/slow/pet HTTP/1.1\r\nHost: gateway\r\n\r\n")
        .await
        .unwrap();
    eventually(async || origin.seen.load(Relaxed) == 1).await;
    drop(socket);
    eventually(async || plane.gateway.in_flight.load(Relaxed) == 0).await;

    let closed = series_with(&plane.gateway, "client-gone");
    assert_eq!(closed.len(), 1, "{closed:?}");
    assert_eq!(closed[0]["status"], 499);
    // The distinction is the whole point: this must not inflate the backend's timeout count.
    assert!(
        series_with(&plane.gateway, "backend-timeout").is_empty(),
        "a leaving caller is not a backend timeout"
    );
    release.send(true).unwrap();
}

#[tokio::test]
async fn a_shed_request_is_counted_as_its_own_outcome_not_as_an_upstream_error() {
    let (release, gate) = watch::channel(false);
    let origin = gated_origin(gate).await;
    let mut plane = Plane::start(&[CONCURRENCY], origin.addr).await;
    assert!(plane.poll().await.unwrap());
    let address = plane.address;

    let held = parked(address, "/it/solution/one/pet");
    eventually(async || origin.seen.load(Relaxed) == 1).await;
    assert_eq!(
        call(address, "GET", "/it/solution/one/pet", &[], "")
            .await
            .status,
        StatusCode::SERVICE_UNAVAILABLE
    );
    assert_eq!(series_with(&plane.gateway, "route-saturated").len(), 1);
    release.send(true).unwrap();
    assert_eq!(held.await.unwrap().status, StatusCode::OK);
}
