//! The artifact channel on the instance: a bundle is fetched, verified and kept with the document that names
//! it, and a document whose bundle cannot be fetched does not activate. `artifacts_v1.json` and
//! `artifacts_v2.json` are the control plane's own documents for one API with two revisions, written by
//! `test/artifacts.test.ts`, with the bytes each names (`artifacts_bundle_v*.json`) as the control plane
//! stores them. Downloads that do not hash to their digest are refused by `control_requires_…` in `mod.rs`,
//! and a tampered instance cache by `snapshot_cache.rs`.

use super::*;
use crate::snapshot_cache::SnapshotCache;
use std::fs;

const V1: &str = include_str!("../testdata/artifacts_v1.json");
const V2: &str = include_str!("../testdata/artifacts_v2.json");
const BUNDLE_V1: &[u8] = include_bytes!("../testdata/artifacts_bundle_v1.json");

const JSON: &str = "application/json";

async fn origin() -> Backend {
    Backend::start(|_| {
        (
            Duration::ZERO,
            Status::OK,
            JSON,
            r#"{"orderId":"ord_1"}"#.into(),
        )
    })
    .await
}

/// A pet order to the one route both revisions publish.
async fn add_pet(address: SocketAddr, body: &str) -> Answer {
    call(
        address,
        "POST",
        &at("/pets/pets"),
        &[("content-type", JSON)],
        body,
    )
    .await
}

#[tokio::test]
async fn a_config_whose_bundle_cannot_be_fetched_does_not_activate() {
    let backend = origin().await;
    // The document names a bundle no one serves: exactly the situation an instance must not activate into.
    let mut plane = Plane::start(&[V1], backend.addr).await;
    assert!(plane.poll().await.is_err());
    assert!(plane.gateway.active.load_full().is_none());
    let health = plane.health().await;
    assert!(!health["activationBlocked"].is_null(), "{health}");
    // Nothing is active, so the gateway is not ready: a caller gets no route, never an unvalidated one.
    let answer = add_pet(plane.address, r#"{"name":"rex"}"#).await;
    assert_eq!(answer.status, Status::SERVICE_UNAVAILABLE);
    assert!(backend.requests().is_empty());
}

#[tokio::test]
async fn the_previous_config_keeps_serving_while_a_new_bundle_is_missing_and_rollback_clears_the_block()
 {
    let backend = origin().await;
    // Revision 1's bundle is served; revision 2's is not.
    let mut plane = plane_with_artifacts(&[V1, V2], &[BUNDLE_V1], backend.addr).await;
    assert!(plane.poll().await.unwrap());
    let first = plane.digest(0).to_owned();

    plane.fake.serve(1);
    assert!(plane.poll().await.is_err());
    // Still serving, still the old digest, and the reason is reported rather than inferred.
    assert_eq!(plane.gateway.active.load_full().unwrap().digest, first);
    assert!(!plane.health().await["activationBlocked"].is_null());
    let answer = add_pet(plane.address, r#"{"name":"rex"}"#).await;
    assert_eq!(answer.status, Status::OK);

    // Rolled back to what the instance is serving: nothing is blocked any more.
    plane.fake.serve(0);
    assert!(!plane.poll().await.unwrap());
    assert!(plane.health().await["activationBlocked"].is_null());
}

#[tokio::test]
async fn a_cold_instance_with_a_warm_cache_and_a_dead_control_plane_still_validates() {
    let backend = origin().await;
    let dir = std::env::temp_dir().join(format!(
        "apim-artifacts-warm-{}-{}",
        std::process::id(),
        time::OffsetDateTime::now_utc().unix_timestamp_nanos()
    ));
    let path = dir.join("config.json");

    // A warm instance: it activates the document and persists it, with the bundle, to its cache.
    let fake = FakeControl::start(vec![fixture(V1, backend.addr)]).await;
    fake.serve_artifact(BUNDLE_V1);
    let url = fake.url.clone();
    let cache = SnapshotCache::new(path.clone(), &url, "warm", CONTROL_AUTH.as_bytes()).unwrap();
    let mut warm = fake.control("warm").with_cache(Some(cache));
    let gateway = test_gateway("warm").build_arc();
    assert!(poll_once(&gateway, &mut warm).await.unwrap());
    drop(warm);

    // Same cache, control plane gone: the instance restores from disk and validates from the bundle it kept.
    drop(fake);
    let cold = test_gateway("warm").build_arc();
    let mut control = Control::new(
        url.clone(),
        HeaderValue::from_static(CONTROL_AUTH),
        "warm".into(),
        "warm".into(),
        ControlClient::Http(client()),
    )
    .with_cache(Some(
        SnapshotCache::new(path, &url, "warm", CONTROL_AUTH.as_bytes()).unwrap(),
    ));
    let snapshot = control
        .restore()
        .await
        .unwrap()
        .expect("the warm cache is read back");
    cold.activate(snapshot, true);
    let (address, _server) = listen(cold.clone()).await;

    let violating = add_pet(address, r#"{"age":3}"#).await;
    assert_eq!(violating.status, Status::BAD_REQUEST);
    let conforming = add_pet(address, r#"{"name":"rex","age":3}"#).await;
    assert_eq!(conforming.status, Status::OK);
    // Still enforcing from the persisted bundle, and the backend saw only the conforming order.
    assert_eq!(backend.requests().len(), 1);
    fs::remove_dir_all(dir).unwrap();
}
