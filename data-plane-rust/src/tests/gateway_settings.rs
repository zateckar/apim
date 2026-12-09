//! The gateway-settings family, as a running gateway takes them: a changed setting applies on its next poll
//! with no restart (the body cap moves at once), and an instance restarted while the control plane is down
//! comes back on the settings it saved. The documents are the control plane's own, written by
//! `test/gateway-settings-api.test.ts` (`testdata/gateway_settings*.json`): the defaults, the document after
//! the body cap is set to 1 KiB, and the document after the fleet's response cache and telemetry change.

use super::*;

const DEFAULTS: &str = include_str!("../testdata/gateway_settings.json");
const CAPPED: &str = include_str!("../testdata/gateway_settings_phase1.json");
const FLEET: &str = include_str!("../testdata/gateway_settings_phase2.json");

/// A POST of `bytes` of JSON to the fixture's route, whose body the cap under test is about.
async fn post(plane: &Plane, bytes: usize) -> Answer {
    let body = json!({"pad": "x".repeat(bytes)}).to_string();
    call(
        plane.address,
        "POST",
        &at("/petstore/pet"),
        &[("content-type", "application/json")],
        &body,
    )
    .await
}

#[tokio::test]
async fn a_changed_setting_applies_on_the_next_poll_with_no_restart() {
    let backend = Backend::echo().await;
    let mut plane = Plane::start(&[DEFAULTS, CAPPED], backend.addr).await;
    assert!(plane.poll().await.unwrap());
    assert_eq!(post(&plane, 2048).await.status, StatusCode::OK);

    // The control plane now carries a 1 KiB cap; the next poll applies it and the same body is refused.
    plane.fake.serve(1);
    assert!(plane.poll().await.unwrap());
    assert_eq!(
        post(&plane, 2048).await.status,
        StatusCode::PAYLOAD_TOO_LARGE
    );
    assert_eq!(plane.health().await["settings"]["maxBodyBytes"], 1024);
}

#[tokio::test]
async fn an_instance_restarted_during_an_outage_comes_back_on_the_fleet_settings_it_saved() {
    let backend = Backend::echo().await;
    let fake = FakeControl::start(vec![fixture(FLEET, backend.addr)]).await;
    let url = fake.url.clone();
    let path = std::env::temp_dir().join(format!(
        "gateway-settings-restart-{}.json",
        std::process::id()
    ));
    let _ = std::fs::remove_file(&path);
    let cache = || {
        snapshot_cache::SnapshotCache::new(
            path.clone(),
            &url,
            "data-plane",
            CONTROL_AUTH.as_bytes(),
        )
        .unwrap()
    };

    let first = test_gateway("data-plane").build();
    let mut control = fake.control("data-plane").with_cache(Some(cache()));
    assert!(poll_once(&first, &mut control).await.unwrap());
    drop(control);

    // The control plane goes away; the restarted instance comes back off the snapshot it saved.
    drop(fake);
    let restarted = test_gateway("data-plane").build_arc();
    let (address, _listener) = listen(restarted.clone()).await;
    let poller = tokio::spawn({
        let restarted = restarted.clone();
        let control = Control::new(
            url.clone(),
            HeaderValue::from_static(CONTROL_AUTH),
            "data-plane".into(),
            "data-plane".into(),
            ControlClient::Http(client()),
        )
        .with_cache(Some(cache()))
        .with_status(restarted.poll.clone());
        async move { restarted.poll(control, Duration::from_millis(10)).await }
    });
    eventually(async || {
        call(address, "GET", "/healthz", &[], "").await.json()["settings"]["responseCacheMaxEntries"]
            == 7
    })
    .await;

    // Not the build's defaults: an estate that had turned counting off does not turn it back on because a
    // container was restarted while the portal was down.
    let health = call(address, "GET", "/healthz", &[], "").await.json();
    assert_eq!(health["settings"]["responseCacheMaxEntries"], 7);
    assert_eq!(health["telemetry"]["enabled"], false);
    poller.abort();
    let _ = std::fs::remove_file(&path);
}
