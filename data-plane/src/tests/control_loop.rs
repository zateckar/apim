//! The control loop and the fleet quota, held to the config client's behaviour
//! and quota store (`shared/quota.ts`): the timeouts, the answer a poll must carry, the cadence of
//! polls, the path a control plane under a prefix is reached at, the credential, and the aggregates a poll
//! brings back.

use super::*;
use crate::config::{ASSET_TIMEOUT, Control, ControlClient, POLL_TIMEOUT, PollStatus};
use crate::subscription_limits::{Counters, WireQuota};
use crate::{control_url, gateway_token, next_poll_wait};
use hyper::{Request, body::Incoming, header::HeaderValue};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use time::{OffsetDateTime, format_description::well_known::Rfc3339};
use tokio::time::Instant;

/// Row 30 (the answers a poll must carry): a `200` that does not state this build's wire version is refused and
/// leaves the poll refused with the reason, whether the version is another one or absent. A `200` that states it
/// is an ordinary answer.
#[tokio::test]
async fn a_poll_answer_must_state_this_builds_wire_version() {
    for body in [
        r#"{"unchanged":true}"#,
        r#"{"wireVersion":6,"unchanged":true}"#,
    ] {
        let fake = FakeControl::start(Vec::new()).await;
        fake.refuse(200, "application/json", body);
        let status = Arc::new(PollStatus::default());
        let mut control = fake.control("data-plane").with_status(status.clone());

        assert!(control.poll("sha256:0", 0, None).await.is_err(), "{body}");
        let refusal = status.view().refusal.unwrap_or_default();
        assert!(refusal.contains("wire version"), "{body}: {refusal}");
    }

    let fake = FakeControl::start(Vec::new()).await;
    fake.refuse(
        200,
        "application/json",
        r#"{"wireVersion":8,"unchanged":true}"#,
    );
    let mut control = fake.control("data-plane");
    assert!(control.poll("sha256:0", 0, None).await.unwrap().is_none());
}

#[tokio::test]
async fn incomplete_or_oversized_manifest_is_not_an_activation() {
    for body in [
        r#"{"wireVersion":8,"digest":"bad","manifest":{"generation":"bad","bytes":2,"hashes":[]}}"#,
        r#"{"wireVersion":8,"digest":"bad","manifest":{"generation":"bad","bytes":536870913,"hashes":["bad"]}}"#,
        r#"{"wireVersion":8,"digest":"bad","manifest":{"generation":"bad","bytes":1,"hashes":["bad"]},"config":{}}"#,
    ] {
        let fake = FakeControl::start(Vec::new()).await;
        fake.refuse(200, "application/json", body);
        let mut control = fake.control("data-plane");
        assert!(control.poll("active", 0, None).await.is_err());
    }
}

#[tokio::test]
async fn diagnostic_confirmation_must_match_the_active_digest() {
    let fake = FakeControl::start(Vec::new()).await;
    fake.refuse(
        200,
        "application/json",
        r#"{"wireVersion":9,"unchanged":true,"digest":"other"}"#,
    );
    let mut control = fake.control("data-plane");
    assert!(control.poll("active", 0, None).await.is_err());
    fake.refuse(
        200,
        "application/json",
        r#"{"wireVersion":9,"unchanged":true,"digest":"active"}"#,
    );
    assert!(control.poll("active", 0, None).await.unwrap().is_none());
}

/// Row 30 (timeouts): a poll is abandoned after ten seconds and an artifact or certificate after thirty, the
/// limits the fetches carried.
#[test]
fn the_poll_and_the_asset_fetches_have_their_own_timeouts() {
    assert_eq!(POLL_TIMEOUT, Duration::from_secs(10));
    assert_eq!(ASSET_TIMEOUT, Duration::from_secs(30));
}

/// Row 30 (cadence): regular polls wait for the next tick of a grid that starts at the loop's origin. A tick
/// that falls inside a poll is skipped, so a slow poll is not followed at once by a second one.
#[test]
fn polls_run_on_the_interval_grid_and_a_tick_inside_a_poll_is_skipped() {
    let origin = Instant::now();
    let interval = Duration::from_secs(5);
    let at = |seconds: u64| origin + Duration::from_secs(seconds);

    assert_eq!(
        next_poll_wait(origin, interval, origin),
        Duration::from_secs(5)
    );
    assert_eq!(
        next_poll_wait(origin, interval, at(3)),
        Duration::from_secs(2)
    );
    // Exactly on a tick: that tick has begun, so the next one is the one waited for.
    assert_eq!(
        next_poll_wait(origin, interval, at(5)),
        Duration::from_secs(5)
    );
    // A poll that ran from 8 to 12 seconds lost the tick at 10 and waits for the one at 15.
    assert_eq!(
        next_poll_wait(origin, interval, at(12)),
        Duration::from_secs(3)
    );
}

/// Row 30 (control plane under a path prefix, accepted): every request, the poll included, goes
/// under the prefix, and a trailing slash in the setting does not double the separator.
#[tokio::test]
async fn a_control_plane_under_a_path_prefix_gets_every_request_under_it() {
    let paths = Arc::new(Mutex::new(Vec::<String>::new()));
    let (address, _server) = local_http({
        let paths = paths.clone();
        move |request: Request<Incoming>, _| {
            let paths = paths.clone();
            async move {
                paths.lock().unwrap().push(request.uri().path().to_owned());
                response(
                    Status::OK,
                    "application/json",
                    r#"{"wireVersion":8,"unchanged":true}"#.into(),
                )
            }
        }
    })
    .await;

    let (url, tls) = control_url(&format!("http://{address}/gateway/prefix/")).unwrap();
    assert!(!tls);
    let mut control = Control::new(
        url,
        HeaderValue::from_static(CONTROL_AUTH),
        "data-plane".into(),
        "run".into(),
        ControlClient::Http(client()),
    );
    assert!(control.poll("sha256:0", 0, None).await.unwrap().is_none());
    assert_eq!(
        *paths.lock().unwrap(),
        vec!["/gateway/prefix/api/gateway/poll".to_owned()]
    );
}

/// Row 30 (the setting's shape): an origin, optionally under a path, over HTTP or HTTPS. A query, a fragment,
/// user information or another scheme is refused at startup.
#[test]
fn the_control_plane_address_is_an_origin_under_an_optional_prefix() {
    assert_eq!(
        control_url("http://cp:8080/").unwrap(),
        ("http://cp:8080".to_owned(), false)
    );
    assert_eq!(
        control_url("https://cp.example/apim/").unwrap(),
        ("https://cp.example/apim".to_owned(), true)
    );
    for refused in [
        "",
        "cp:8080",
        "ftp://cp",
        "http://cp?x=1",
        "http://user@cp",
        "http://cp/#fragment",
    ] {
        assert!(control_url(refused).is_err(), "{refused}");
    }
}

/// Row 30 (the credential): the token file is read when its variable is set, else the token variable is read.
/// A token file variable that is set but empty is refused rather than read as unset (hardening,
/// gateway-qualification).
#[test]
fn the_gateway_credential_is_the_token_file_when_it_is_set_and_an_empty_one_is_refused() {
    let read = |path: &str| -> std::io::Result<String> {
        if path == "/run/token" {
            Ok("file-token\n".to_owned())
        } else {
            Err(std::io::Error::from(std::io::ErrorKind::NotFound))
        }
    };
    assert_eq!(
        gateway_token(Some("/run/token"), Some("env-token"), read).unwrap(),
        "file-token"
    );
    assert_eq!(
        gateway_token(None, Some(" env-token "), read).unwrap(),
        "env-token"
    );
    assert!(gateway_token(Some(""), Some("env-token"), read).is_err());
    assert!(gateway_token(Some("/run/token"), None, |_| Ok("  \n".to_owned())).is_err());
    assert!(gateway_token(None, None, read).is_err());
}

/// A control loop that panics is started again: the gateway goes on asking, and takes up a document as soon as
/// nothing is in the way. Once it was over for good, with nothing to show it (2026-12-27).
#[tokio::test]
async fn a_control_loop_that_panics_is_started_again() {
    let backend = Backend::echo().await;
    let mut plane =
        Plane::start(&[include_str!("../testdata/data_plane.json")], backend.addr).await;
    assert!(plane.poll().await.unwrap());

    // A lock poisoned by another panic: what a refused token has to write down panics from here on.
    let status = plane.gateway.poll.clone();
    let poisoned = status.clone();
    let _ = std::thread::spawn(move || {
        let _held = poisoned.persisted.lock().unwrap();
        panic!("poisons the lock");
    })
    .join();
    plane.fake.refuse(401, "application/json", "{}");
    let asked = plane.fake.polls().len();
    let gateway = plane.gateway.clone();
    let control = plane.take_control();
    let follower =
        tokio::spawn(async move { gateway.follow(control, Duration::from_millis(10)).await });
    eventually(async || plane.fake.polls().len() >= asked + 3).await;

    status.persisted.clear_poison();
    plane.fake.resume();
    eventually(async || plane.health().await["configDigest"] == plane.digest(0)).await;
    follower.abort();
}

/// Row 35 (fleet aggregates): a count for a window that starts after this gateway's clock is kept, because the
/// control plane's clock can be ahead at a window boundary. The count is stored at once.
#[test]
fn a_fleet_count_for_a_window_that_starts_after_this_clock_is_kept() {
    let period = 60_i64;
    let now = OffsetDateTime::now_utc().unix_timestamp();
    let start = now.div_euclid(period) * period + period;
    let window = OffsetDateTime::from_unix_timestamp(start)
        .unwrap()
        .format(&Rfc3339)
        .unwrap();
    let wire: WireQuota = serde_json::from_value(json!({
        "subscriptionId": "subscriber", "scopeKind": "route", "scopeId": "route",
        "periodSec": period, "windowStart": format!("{}.000Z", window.trim_end_matches('Z')),
        "count": 5
    }))
    .unwrap();

    let counters = Counters::default();
    counters.apply_aggregates(vec![wire]);
    assert_eq!(counters.quota_keys(), 1);
}
