//! The fleet family: a revoked gateway instance fails closed while the rest of the fleet keeps serving.
//! The document is the control plane's own answer, written by `test/fleet.test.ts` (`testdata/fleet.json`).
//! The control plane's half (it refuses the revoked token and answers the live one) stays on the control plane.

use super::*;

const FLEET: &str = include_str!("../testdata/fleet.json");

/// Design section 8.5: revocation always fails closed, and staleness never does. The revoked instance
/// answers 503 with the reason; the instance that was not revoked is untouched and keeps serving.
#[tokio::test]
async fn a_revoked_gateway_fails_closed_while_the_rest_of_the_fleet_is_untouched() {
    let backend = Backend::echo().await;
    // The revoked instance runs the real poll loop: it is the loop that drops the document a revoked
    // token no longer holds, which is what makes the next request fail closed.
    let mut revoked = Plane::start(&[FLEET], backend.addr).await;
    let mut live = Plane::start(&[FLEET], backend.addr).await;
    let gateway = revoked.gateway.clone();
    let control = revoked.take_control();
    let poller =
        tokio::spawn(async move { gateway.follow(control, Duration::from_millis(10)).await });
    let digest = revoked.digest(0).to_owned();
    eventually(async || revoked.health().await["configDigest"] == digest.as_str()).await;
    assert!(live.poll().await.unwrap());
    assert_eq!(revoked.get("/fleet/pet", &[]).await.status, StatusCode::OK);
    assert_eq!(live.get("/fleet/pet", &[]).await.status, StatusCode::OK);

    // The control plane revokes this instance's token, so its next poll is refused.
    revoked.fake.refuse(401, "application/json", "{}");
    eventually(async || {
        revoked.get("/fleet/pet", &[]).await.status == StatusCode::SERVICE_UNAVAILABLE
    })
    .await;
    let stopped = revoked.get("/fleet/pet", &[]).await;
    assert!(
        stopped.json()["detail"]
            .as_str()
            .is_some_and(|detail| detail.contains("revoked"))
    );
    assert_eq!(revoked.health().await["decommissioned"], true);
    poller.abort();

    // The rest of the fleet is untouched: it still serves, and it still polls.
    assert_eq!(live.get("/fleet/pet", &[]).await.status, StatusCode::OK);
    assert_eq!(live.health().await["decommissioned"], false);
}
