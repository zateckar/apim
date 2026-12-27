//! The migration family: a gateway and a control plane that speak different wire versions (plan §10).
//! The refusal is the control plane's own answer, written by `test/migration.test.ts`.

use super::*;
use crate::config::WIRE_VERSION;

const BASELINE: &str = include_str!("../testdata/data_plane.json");
const REFUSAL: &str = include_str!("../testdata/migration_refusal.json");

/// A control plane that refuses this build's wire version suspends admission, names both
/// versions in `lastError` and `activationBlocked` on `/healthz`, and sends the same reason on every
/// poll until the refusal is lifted (`activationBlocked`).
#[tokio::test]
async fn a_gateway_speaking_another_wire_version_blocks_new_requests_until_confirmed() {
    let backend = Backend::echo().await;
    let mut plane = Plane::start(&[BASELINE], backend.addr).await;
    assert!(plane.poll().await.unwrap());
    let held = fixture_key("petstore");

    // The refusal exactly as the control plane wrote it: status, content type and body.
    let refusal: Value = serde_json::from_str(REFUSAL).unwrap();
    plane.fake.refuse(
        refusal["status"].as_u64().unwrap() as u16,
        refusal["contentType"].as_str().unwrap(),
        &refusal["body"].to_string(),
    );
    let gateway = plane.gateway.clone();
    let control = plane.take_control();
    let poller =
        tokio::spawn(async move { gateway.follow(control, Duration::from_millis(10)).await });

    let blocked = |health: &Value| {
        health["lastError"]
            .as_str()
            .is_some_and(|reason| reason.contains("wire version"))
    };
    eventually(async || blocked(&plane.health().await)).await;

    let health = plane.health().await;
    let reason = health["lastError"].as_str().unwrap().to_owned();
    // Both versions: this build's, and the one the control plane names in its refusal.
    let speaks = refusal["body"]["expected"].as_u64().unwrap();
    assert!(
        reason.contains(&format!("wire version {WIRE_VERSION} ")),
        "{reason}"
    );
    assert!(
        reason.contains(&format!("which speaks {speaks}")),
        "{reason}"
    );
    assert!(reason.contains("suspended"), "{reason}");
    assert_eq!(health["activationBlocked"], health["lastError"]);
    assert_eq!(health["configDigest"], plane.digest(0));

    // A direct call is refused even before a load balancer drains this replica.
    assert_eq!(
        plane
            .get("/petstore/x", &[("X-Api-Key", &held)])
            .await
            .status,
        StatusCode::SERVICE_UNAVAILABLE
    );
    assert_eq!(health["ok"], false);

    // The reason travels on the poll that follows the refusal, not just on /healthz.
    eventually(async || {
        plane
            .fake
            .polls()
            .last()
            .is_some_and(|poll| poll["instance"]["activationBlocked"] == reason.as_str())
    })
    .await;

    // Once the refusal is lifted the reason clears.
    plane.fake.resume();
    eventually(async || plane.health().await["lastError"].is_null()).await;
    assert_eq!(plane.health().await["activationBlocked"], Value::Null);
    eventually(async || plane.health().await["ok"] == true).await;
    assert_eq!(
        plane
            .get("/petstore/x", &[("X-Api-Key", &held)])
            .await
            .status,
        StatusCode::OK
    );
    poller.abort();
}
