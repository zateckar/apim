//! The gateway-settings family, as a running gateway takes them: a changed setting applies on its next poll
//! with no restart (the body cap moves at once), and an instance restarted while the control plane is down
//! comes back on the settings it saved. The documents are the control plane's own, written by
//! `test/gateway-settings-api.test.ts` (`testdata/gateway_settings*.json`): the defaults, the document after
//! the body cap is set to 1 KiB, and the document after the fleet's response cache and telemetry change.

use super::*;
use crate::wire::WIRE_VERSION;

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

/// A snapshot saved by a build of another wire version is nothing to restore. The poll loop used to stop on
/// it for good, so the instance answered 503 until someone restarted it (review 2026-12-23 §H1).
#[tokio::test]
async fn a_snapshot_saved_by_another_version_does_not_stop_the_poll_loop() {
    let backend = Backend::echo().await;
    for control_plane_down in [true, false] {
        let mut other = fixture(FLEET, backend.addr);
        other["configVersion"] = json!(WIRE_VERSION - 1);
        let other = sealed(other);
        let fake = FakeControl::start(vec![other.clone(), fixture(FLEET, backend.addr)]).await;
        if control_plane_down {
            fake.refuse(502, "text/plain", "down");
        }
        let path = scratch_path("other-version.json");
        let cache = snapshot_cache::SnapshotCache::new(
            path.clone(),
            &fake.url,
            "data-plane",
            CONTROL_AUTH.as_bytes(),
        )
        .unwrap();
        cache
            .write(
                serde_json::value::RawValue::from_string(other.to_string()).unwrap(),
                Default::default(),
            )
            .await
            .unwrap();
        let gateway = test_gateway("data-plane").build_arc();
        let (address, _listener) = listen(gateway.clone()).await;
        let poller = tokio::spawn({
            let gateway = gateway.clone();
            let control = fake
                .control("data-plane")
                .with_cache(Some(cache))
                .with_status(gateway.poll.clone());
            async move { gateway.follow(control, Duration::from_millis(10)).await }
        });
        // Past the restore, which only the first failed poll makes.
        eventually(async || fake.polls().len() >= 3).await;
        assert!(!poller.is_finished());
        assert_eq!(
            call(address, "GET", "/readyz", &[], "").await.status,
            StatusCode::SERVICE_UNAVAILABLE
        );

        // The upgrade finishes: the next document this build can read is served.
        fake.resume();
        fake.serve(1);
        eventually(async || {
            call(address, "GET", "/readyz", &[], "").await.status == StatusCode::OK
        })
        .await;
        poller.abort();
        let _ = std::fs::remove_file(&path);
    }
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
        async move { restarted.follow(control, Duration::from_millis(10)).await }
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

/// Operator report 2026-12-29: gateways of 480 MB carried the default budget of 512 MiB.
#[test]
fn the_body_budget_stays_within_what_the_container_can_hold() {
    const MIB: usize = 1 << 20;
    let budget = |settings: &str, memory: Option<usize>| {
        let document: Value = serde_json::from_str(DEFAULTS).unwrap();
        let mut document = document["settings"].clone();
        for (name, value) in serde_json::from_str::<Value>(settings)
            .unwrap()
            .as_object()
            .unwrap()
        {
            document[name] = value.clone();
        }
        let mut settings: config::Settings = serde_json::from_value(document).unwrap();
        settings.fit(memory);
        assert_eq!(
            settings.in_force()["blockingBufferBudgetBytes"],
            settings.blocking_buffer_budget_bytes
        );
        settings.blocking_buffer_budget_bytes / MIB
    };
    assert_eq!(budget("{}", None), 512);
    assert_eq!(budget("{}", Some(2560 * MIB)), 512);
    assert_eq!(budget("{}", Some(8192 * MIB)), 512);
    assert_eq!(budget("{}", Some(1536 * MIB)), 307);
    // Two bodies of the largest size always fit.
    assert_eq!(budget("{}", Some(480 * MIB)), 96);
    assert_eq!(budget("{}", Some(128 * MIB)), 96);
    // A lower setting is the operator's own and stays.
    let low = r#"{"blockingBufferBudgetBytes":33554432}"#;
    assert_eq!(budget(low, Some(480 * MIB)), 32);
}

#[test]
fn a_container_limit_is_found_in_either_version_of_control_groups() {
    let found = |group: &str| limit_files(group).next().unwrap();
    assert_eq!(found("0::/\n"), "/sys/fs/cgroup/memory.max");
    assert_eq!(
        found("0::/system.slice/gateway.service\n"),
        "/sys/fs/cgroup/system.slice/gateway.service/memory.max"
    );
    assert!(
        limit_files("9:memory:/docker/abc\n").any(|path| path.ends_with("/memory.limit_in_bytes"))
    );
}
