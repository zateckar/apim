//! The data-plane family: what a caller and a backend see of a published API. Every document here is
//! the control plane's own answer, written by `test/data-plane.test.ts` (see `testdata/data_plane*`).
//! The phases are cumulative: `data_plane_phase1` revokes the petstore key, `phase2` withdraws
//! petstore, `phase3` changes the fleet API and publishes `new-api`. `data_plane_limits` is a plane
//! of its own with a 1 KiB body cap and Server-Timing on.

use super::*;
use std::collections::HashMap;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpStream,
    sync::Notify,
};

const BASELINE: &str = include_str!("../testdata/data_plane.json");
const PHASE1: &str = include_str!("../testdata/data_plane_phase1.json");
const PHASE2: &str = include_str!("../testdata/data_plane_phase2.json");
const PHASE3: &str = include_str!("../testdata/data_plane_phase3.json");
const LIMITS: &str = include_str!("../testdata/data_plane_limits.json");

#[tokio::test]
async fn no_key_and_an_unknown_key_are_401_problems_and_never_reach_the_backend() {
    let backend = Backend::echo().await;
    let mut plane = Plane::start(&[BASELINE], backend.addr).await;
    assert!(plane.poll().await.unwrap());

    let none = plane.get("/petstore/store/inventory", &[]).await;
    assert_eq!(none.status, StatusCode::UNAUTHORIZED);
    assert!(
        none.header("content-type")
            .is_some_and(|value| value.contains("application/problem+json"))
    );
    assert!(none.json()["detail"].as_str().is_some());

    let unknown = plane
        .get("/petstore/store/inventory", &[("X-Api-Key", "sk_dev_nope")])
        .await;
    assert_eq!(unknown.status, StatusCode::UNAUTHORIZED);
    assert!(backend.requests().is_empty());
}

#[tokio::test]
async fn a_revoked_key_is_401_from_the_next_document_that_drops_it() {
    let backend = Backend::echo().await;
    let mut plane = Plane::start(&[BASELINE, PHASE1], backend.addr).await;
    assert!(plane.poll().await.unwrap());
    let held = fixture_key("petstore");
    assert_eq!(
        plane
            .get("/petstore/store/inventory", &[("X-Api-Key", &held)])
            .await
            .status,
        StatusCode::OK
    );

    plane.fake.serve(1);
    assert!(plane.poll().await.unwrap());
    assert_eq!(
        plane
            .get("/petstore/store/inventory", &[("X-Api-Key", &held)])
            .await
            .status,
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(backend.requests().len(), 1);
}

#[tokio::test]
async fn a_valid_key_for_a_product_that_does_not_contain_this_api_is_403() {
    let backend = Backend::echo().await;
    let mut plane = Plane::start(&[BASELINE], backend.addr).await;
    assert!(plane.poll().await.unwrap());
    let one = fixture_key("one");
    let one = [("X-Api-Key", one.as_str())];

    assert_eq!(plane.get("/one/x", &one).await.status, StatusCode::OK);
    let wrong_product = plane.get("/two/x", &one).await;
    assert_eq!(wrong_product.status, StatusCode::FORBIDDEN);
    assert!(
        wrong_product.json()["detail"]
            .as_str()
            .is_some_and(|detail| detail.contains("product does not contain this API"))
    );
}

#[tokio::test]
async fn an_unknown_host_and_path_is_404() {
    let backend = Backend::echo().await;
    let mut plane = Plane::start(&[BASELINE], backend.addr).await;
    assert!(plane.poll().await.unwrap());
    let response = plane.get("/nothing/here", &[]).await;
    assert_eq!(response.status, StatusCode::NOT_FOUND);
    assert!(
        response.json()["detail"]
            .as_str()
            .is_some_and(|detail| detail.contains("no published route matches"))
    );
}

#[tokio::test]
async fn the_check_header_precondition_denies_with_its_configured_status_and_body() {
    let backend = Backend::echo().await;
    let mut plane = Plane::start(&[BASELINE], backend.addr).await;
    assert!(plane.poll().await.unwrap());
    let held = fixture_key("guarded");

    let missing = plane
        .get("/guarded/store/inventory", &[("X-Api-Key", &held)])
        .await;
    assert_eq!(missing.status, StatusCode::FORBIDDEN);
    assert!(
        missing
            .header("content-type")
            .is_some_and(|value| value.contains("application/json"))
    );
    assert_eq!(
        missing.json(),
        json!({"statusCode": 403, "message": "Forbidden - missing or invalid X-Request-Origin header"})
    );

    let wrong = plane
        .get(
            "/guarded/store/inventory",
            &[("X-Api-Key", &held), ("X-Request-Origin", "somewhere-else")],
        )
        .await;
    assert_eq!(wrong.status, StatusCode::FORBIDDEN);
    assert!(backend.requests().is_empty());

    let ok = plane
        .get(
            "/guarded/store/inventory",
            &[("X-Api-Key", &held), ("X-Request-Origin", "skoda-portal")],
        )
        .await;
    assert_eq!(ok.status, StatusCode::OK);
    assert_eq!(backend.requests().len(), 1);
}

#[tokio::test]
async fn a_rate_limit_rejects_the_calls_plus_one_th_request_with_retry_after() {
    let backend = Backend::echo().await;
    let mut plane = Plane::start(&[BASELINE], backend.addr).await;
    assert!(plane.poll().await.unwrap());
    let held = fixture_key("metered");
    let headers = [("X-Api-Key", held.as_str())];

    let first = plane.get("/metered/a", &headers).await;
    assert_eq!(first.status, StatusCode::OK);
    assert_eq!(first.header("x-ratelimit-limit"), Some("2"));
    assert_eq!(first.header("x-ratelimit-remaining"), Some("1"));

    assert_eq!(
        plane.get("/metered/b", &headers).await.status,
        StatusCode::OK
    );

    let limited = plane.get("/metered/c", &headers).await;
    assert_eq!(limited.status, StatusCode::TOO_MANY_REQUESTS);
    assert!(
        limited
            .header("retry-after")
            .and_then(|value| value.parse::<u64>().ok())
            .is_some_and(|value| value > 0)
    );
    assert_eq!(limited.header("x-ratelimit-remaining"), Some("0"));
    assert_eq!(backend.requests().len(), 2);
}

#[tokio::test]
async fn a_precondition_denial_still_consumes_rate_limit_budget() {
    let backend = Backend::echo().await;
    let mut plane = Plane::start(&[BASELINE], backend.addr).await;
    assert!(plane.poll().await.unwrap());
    let held = fixture_key("guarded-metered");
    let headers = [("X-Api-Key", held.as_str())];

    // Two requests denied by the precondition...
    assert_eq!(
        plane.get("/guarded-metered/a", &headers).await.status,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        plane.get("/guarded-metered/a", &headers).await.status,
        StatusCode::FORBIDDEN
    );
    // ...leave no budget for a request that would otherwise pass (pipeline order, section 5.2).
    let third = plane
        .get(
            "/guarded-metered/a",
            &[("X-Api-Key", &held), ("X-Request-Origin", "skoda-portal")],
        )
        .await;
    assert_eq!(third.status, StatusCode::TOO_MANY_REQUESTS);
}

#[tokio::test]
async fn rate_limits_are_per_subscription_not_global() {
    let backend = Backend::echo().await;
    let mut plane = Plane::start(&[BASELINE], backend.addr).await;
    assert!(plane.poll().await.unwrap());
    let a = fixture_key("limited-a");
    let b = fixture_key("limited-b");

    assert_eq!(
        plane.get("/limited-a/x", &[("X-Api-Key", &a)]).await.status,
        StatusCode::OK
    );
    assert_eq!(
        plane.get("/limited-a/x", &[("X-Api-Key", &a)]).await.status,
        StatusCode::TOO_MANY_REQUESTS
    );
    assert_eq!(
        plane.get("/limited-b/x", &[("X-Api-Key", &b)]).await.status,
        StatusCode::OK
    );
}

#[tokio::test]
async fn base_path_stripped_query_preserved_credentials_removed_forwarding_headers_set() {
    let backend = Backend::echo().await;
    let mut plane = Plane::start(&[BASELINE], backend.addr).await;
    assert!(plane.poll().await.unwrap());
    let held = fixture_key("petstore");

    let response = plane
        .get(
            "/petstore/store/inventory?status=available&page=2",
            &[
                ("X-Api-Key", &held),
                ("authorization", "Bearer inbound-token"),
                ("X-Internal-Debug", "remove-me"),
                ("X-Forwarded-For", "10.9.9.9"),
            ],
        )
        .await;
    assert_eq!(response.status, StatusCode::OK);

    let seen = backend.requests().remove(0);
    // The backend's own path segment survives, and the gateway base path does not.
    assert_eq!(seen.target, "/v2/store/inventory?status=available&page=2");
    assert!(seen.header("x-api-key").is_none());
    assert!(seen.header("authorization").is_none());
    assert!(seen.header("x-internal-debug").is_none());
    assert!(
        seen.header("x-subscription-name")
            .is_some_and(|value| value.contains("->"))
    );
    // Not behind a trusted proxy: an inbound X-Forwarded-For is a claim, not evidence. The test's
    // client connects from loopback, so that is the address the backend is told.
    assert_eq!(seen.header("x-forwarded-for"), Some("127.0.0.1"));
    assert!(
        seen.header("x-request-id")
            .is_some_and(|value| !value.is_empty())
    );
}

/// The other half of the test above: nothing asserted that everything else survives. A published API
/// is a proxy for its backend, so an inbound header no rule mentions reaches it.
#[tokio::test]
async fn a_header_no_rule_mentions_is_forwarded_and_the_gateways_own_headers_win() {
    let backend = Backend::echo().await;
    let mut plane = Plane::start(&[BASELINE], backend.addr).await;
    assert!(plane.poll().await.unwrap());
    let held = fixture_key("forward");
    let caller_trace = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";

    let response = plane
        .get(
            "/forward/store/inventory",
            &[
                ("X-Api-Key", &held),
                ("X-Tenant-Hint", "nordics"),
                ("X-Server-Ms", "42"),
                ("Accept-Language", "cs-CZ"),
                ("X-Tenant", "caller-said-this"),
                ("X-Region", "apac"),
                ("traceparent", caller_trace),
                ("X-Forwarded-Proto", "gopher"),
                ("X-Forwarded-Host", "elsewhere.test"),
                ("Proxy-Authorization", "Basic Zm9vOmJhcg=="),
            ],
        )
        .await;
    assert_eq!(response.status, StatusCode::OK);

    let seen = backend.requests().remove(0);
    // No rule mentions either, so both arrive as the caller wrote them.
    assert_eq!(seen.header("x-tenant-hint"), Some("nordics"));
    assert_eq!(seen.header("x-server-ms"), Some("42"));
    assert_eq!(seen.header("accept-language"), Some("cs-CZ"));
    // `set` is the gateway speaking; `skip` is a default, and a default only fills an absence.
    assert_eq!(seen.header("x-tenant"), Some("platform"));
    assert_eq!(seen.header("x-region"), Some("apac"));
    // The caller's trace is continued, and its claim about the hop is not.
    assert!(
        seen.header("traceparent")
            .is_some_and(|value| value.contains("4bf92f3577b34da6a3ce929d0e0e4736"))
    );
    assert_ne!(seen.header("traceparent"), Some(caller_trace));
    assert_eq!(seen.header("x-forwarded-proto"), Some("http"));
    assert_ne!(seen.header("x-forwarded-host"), Some("elsewhere.test"));
    assert!(seen.header("proxy-authorization").is_none());
}

#[tokio::test]
async fn forward_credentials_lets_the_key_through_when_a_route_opts_in() {
    let backend = Backend::echo().await;
    let mut plane = Plane::start(&[BASELINE], backend.addr).await;
    assert!(plane.poll().await.unwrap());
    let held = fixture_key("forwarded");

    plane
        .get(
            "/forwarded/x",
            &[("X-Api-Key", &held), ("authorization", "Bearer keep-me")],
        )
        .await;
    let seen = backend.requests().remove(0);
    assert_eq!(seen.header("x-api-key"), Some(held.as_str()));
    assert_eq!(seen.header("authorization"), Some("Bearer keep-me"));
}

#[tokio::test]
async fn a_request_body_is_streamed_through_intact() {
    let backend = Backend::echo().await;
    let mut plane = Plane::start(&[BASELINE], backend.addr).await;
    assert!(plane.poll().await.unwrap());
    let held = fixture_key("body");
    let payload = r#"{"name":"fluffy","photoUrls":[]}"#;

    let response = call(
        plane.address,
        "POST",
        &at("/body/pet"),
        &[("X-Api-Key", &held), ("content-type", "application/json")],
        payload,
    )
    .await;
    assert_eq!(response.status, StatusCode::OK);
    let seen = backend.requests().remove(0);
    assert_eq!(seen.method, "POST");
    assert_eq!(seen.body, Bytes::from_static(payload.as_bytes()));
}

#[tokio::test]
async fn the_response_status_and_body_come_back_unchanged() {
    let backend = Backend::start(|_| {
        (
            Duration::ZERO,
            Status::NOT_FOUND,
            "application/json",
            r#"{"error":"no such pet"}"#.into(),
        )
    })
    .await;
    let mut plane = Plane::start(&[BASELINE], backend.addr).await;
    assert!(plane.poll().await.unwrap());
    let held = fixture_key("answers");

    let response = plane.get("/answers/pet/999", &[("X-Api-Key", &held)]).await;
    assert_eq!(response.status, StatusCode::NOT_FOUND);
    assert_eq!(response.json(), json!({"error": "no such pet"}));
}

#[tokio::test]
async fn a_declared_content_length_over_the_cap_is_413_before_the_backend_is_touched() {
    let backend = Backend::echo().await;
    let mut plane = Plane::start(&[LIMITS], backend.addr).await;
    assert!(plane.poll().await.unwrap());
    let held = fixture_key("small");
    let body = "x".repeat(2048);

    let response = call(
        plane.address,
        "POST",
        &at("/small/pet"),
        &[
            ("X-Api-Key", &held),
            ("content-type", "application/json"),
            ("content-length", "2048"),
        ],
        &body,
    )
    .await;
    assert_eq!(response.status, StatusCode::PAYLOAD_TOO_LARGE);
    assert!(backend.requests().is_empty());
}

#[tokio::test]
async fn a_body_with_no_declared_length_is_capped_while_streaming() {
    let backend = Backend::echo().await;
    let mut plane = Plane::start(&[LIMITS], backend.addr).await;
    assert!(plane.poll().await.unwrap());
    let held = fixture_key("small");

    // A chunked request declares no length, so the header check cannot see it.
    let head = format!(
        "POST {} HTTP/1.1\r\nHost: gateway\r\nX-Api-Key: {held}\r\nContent-Type: application/json\r\n\
         Transfer-Encoding: chunked\r\nConnection: close\r\n\r\n",
        at("/small/pet")
    );
    let first = chunk(&[b'x'; 768]);
    let second = chunk(&[b'x'; 768]);
    let answer = raw(
        plane.address,
        &[head.as_bytes(), &first[..], &second[..], b"0\r\n\r\n"],
    )
    .await;
    assert_eq!(status_of(&answer), 413);
    assert!(String::from_utf8_lossy(&answer).contains("while streaming"));
    assert!(backend.requests().is_empty());
}

#[tokio::test]
async fn a_slow_backend_is_504_and_an_unreachable_one_is_502() {
    let backend = Backend::start(|seen| {
        let delay = if seen.target.starts_with("/slow") {
            Duration::from_millis(300)
        } else {
            Duration::ZERO
        };
        (
            delay,
            Status::OK,
            "application/json",
            r#"{"late":true}"#.into(),
        )
    })
    .await;
    let mut plane = Plane::start(&[BASELINE], backend.addr).await;
    assert!(plane.poll().await.unwrap());

    let slow = fixture_key("slow");
    let timed_out = plane.get("/slow/x", &[("X-Api-Key", &slow)]).await;
    assert_eq!(timed_out.status, StatusCode::GATEWAY_TIMEOUT);
    assert!(
        timed_out.json()["detail"]
            .as_str()
            .is_some_and(|detail| detail.contains("60ms"))
    );

    // Once a backend was tried, both failures name its origin, as the body does.
    assert!(
        timed_out.json()["backend"]
            .as_str()
            .is_some_and(|origin| origin.starts_with("http://127.0.0.1:"))
    );

    let gone = fixture_key("gone");
    let unreachable = plane.get("/gone/x", &[("X-Api-Key", &gone)]).await;
    assert_eq!(unreachable.status, StatusCode::BAD_GATEWAY);
    assert!(
        unreachable.json()["detail"]
            .as_str()
            .is_some_and(|detail| detail.starts_with("could not reach the backend: "))
    );
}

#[tokio::test]
async fn a_large_chunked_upload_begins_reaching_the_backend_before_its_sender_finishes() {
    let arrived = Arc::new(Notify::new());
    let (origin, _origin) = local_http({
        let arrived = arrived.clone();
        move |request: Request<Incoming>, _| {
            let arrived = arrived.clone();
            async move {
                let mut body = request.into_body();
                let (mut total, mut sum) = (0usize, 0u64);
                while let Some(frame) = body.frame().await {
                    let Ok(frame) = frame else { break };
                    let Some(data) = frame.data_ref() else {
                        continue;
                    };
                    if total == 0 {
                        arrived.notify_one();
                    }
                    total += data.len();
                    sum += data.iter().map(|byte| u64::from(*byte)).sum::<u64>();
                }
                response(
                    Status::OK,
                    "application/json",
                    json!({"total": total, "sum": sum}).to_string().into(),
                )
            }
        }
    })
    .await;
    let mut plane = Plane::start(&[BASELINE], origin).await;
    assert!(plane.poll().await.unwrap());

    let first = vec![17u8; 256 * 1024];
    let remainder = vec![29u8; 2 * 1024 * 1024];
    let head = format!(
        "POST {} HTTP/1.1\r\nHost: gateway\r\nContent-Type: application/octet-stream\r\n\
         Transfer-Encoding: chunked\r\nConnection: close\r\n\r\n",
        at("/upload/blob")
    );
    let mut socket = TcpStream::connect(plane.address).await.unwrap();
    socket.write_all(head.as_bytes()).await.unwrap();
    socket.write_all(&chunk(&first)).await.unwrap();
    tokio::time::timeout(Duration::from_secs(2), arrived.notified())
        .await
        .expect("the backend saw the first chunk before the sender finished");
    socket.write_all(&chunk(&remainder)).await.unwrap();
    socket.write_all(b"0\r\n\r\n").await.unwrap();
    let mut answer = Vec::new();
    socket.read_to_end(&mut answer).await.unwrap();

    let text = String::from_utf8_lossy(&answer).into_owned();
    assert_eq!(status_of(&answer), 200, "{text}");
    let total = first.len() + remainder.len();
    let sum = first.len() as u64 * 17 + remainder.len() as u64 * 29;
    assert!(text.contains(&format!("\"total\":{total}")), "{text}");
    assert!(text.contains(&format!("\"sum\":{sum}")), "{text}");
}

#[tokio::test]
async fn fail_static_a_restarted_instance_serves_from_the_cache_with_the_control_plane_down() {
    let backend = Backend::echo().await;
    let fake = FakeControl::start(vec![fixture(BASELINE, backend.addr)]).await;
    let url = fake.url.clone();
    let path = std::env::temp_dir().join(format!(
        "data-plane-fail-static-{}.json",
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
    let held = fixture_key("petstore");
    let (first_address, _first) = listen(Arc::new(first)).await;
    assert_eq!(
        get(first_address, "/petstore/x", &[("X-Api-Key", &held)])
            .await
            .status,
        StatusCode::OK
    );

    // The control plane goes away; the instance restarts from what it saved. The first instance's
    // cache lock goes with it, so the restarted one can take the same file.
    drop(control);
    drop(fake);
    let restarted = test_gateway("data-plane").build_arc();
    let (restarted_address, _restarted) = listen(restarted.clone()).await;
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
        get(restarted_address, "/petstore/x", &[("X-Api-Key", &held)])
            .await
            .status
            == StatusCode::OK
    })
    .await;

    let health = call(restarted_address, "GET", "/healthz", &[], "")
        .await
        .json();
    assert_eq!(health["servingFromCache"], true);
    assert!(
        health["lastError"].is_string(),
        "a failed poll is reported: {health}"
    );
    poller.abort();
    let _ = std::fs::remove_file(&path);
}

/// A control plane that is gone without refusing the connection: the address is still routed and nothing answers.
/// The restart used to wait out the whole poll, ten seconds of 503s, before it looked at what it had saved.
#[tokio::test]
async fn a_silent_control_plane_does_not_hold_up_a_restart_that_has_a_saved_configuration() {
    let backend = Backend::echo().await;
    let polls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    // Answers the first poll, which fills the cache, and then takes every request and says nothing.
    let (address, _server) = local_http({
        let polls = polls.clone();
        let document = json!({"wireVersion": 8, "config": fixture(BASELINE, backend.addr)});
        move |_, _| {
            let nth = polls.fetch_add(1, Relaxed);
            let document = document.to_string();
            async move {
                if nth > 0 {
                    std::future::pending::<()>().await;
                }
                response(Status::OK, "application/json", document.into())
            }
        }
    })
    .await;
    let url = format!("http://{address}");
    let path = scratch_path("silent-control-plane.json");
    let _ = std::fs::remove_file(&path);
    let control = || {
        let cache = snapshot_cache::SnapshotCache::new(
            path.clone(),
            &url,
            "data-plane",
            CONTROL_AUTH.as_bytes(),
        );
        Control::new(
            url.clone(),
            HeaderValue::from_static(CONTROL_AUTH),
            "data-plane".into(),
            "data-plane".into(),
            ControlClient::Http(client()),
        )
        .with_cache(Some(cache.unwrap()))
    };
    let mut first = control();
    assert!(!first.hurry_first_poll(), "nothing is saved yet");
    let warm = test_gateway("data-plane").build();
    assert!(poll_once(&warm, &mut first).await.unwrap());
    drop(first);

    let restarted = test_gateway("data-plane").build_arc();
    let started = Instant::now();
    let poller = tokio::spawn({
        let (restarted, control) = (restarted.clone(), control());
        async move { restarted.follow(control, Duration::from_secs(60)).await }
    });
    while restarted.active.load().is_none() {
        assert!(started.elapsed() < Duration::from_secs(6), "still waiting");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert!(restarted.serving_from_cache.load(Relaxed));
    // Only slow, for all the gateway knows: it is asked again at once, not an interval later, and that poll has the
    // ordinary limit, or a control plane that needs three seconds would never be heard.
    eventually(async || polls.load(Relaxed) == 3).await;
    tokio::time::sleep(Duration::from_millis(2500)).await;
    assert_eq!(polls.load(Relaxed), 3);
    poller.abort();
    let _ = std::fs::remove_file(&path);
}

#[tokio::test]
async fn a_revoked_instance_token_fails_closed_every_request_becomes_503() {
    let backend = Backend::echo().await;
    let mut plane = Plane::start(&[BASELINE], backend.addr).await;
    let gateway = plane.gateway.clone();
    let control = plane.take_control();
    let poller =
        tokio::spawn(async move { gateway.follow(control, Duration::from_millis(10)).await });
    let held = fixture_key("petstore");
    eventually(async || plane.health().await["configDigest"] == plane.digest(0)).await;
    assert_eq!(
        plane
            .get("/petstore/x", &[("X-Api-Key", &held)])
            .await
            .status,
        StatusCode::OK
    );

    plane.fake.refuse(401, "application/json", "{}");
    eventually(async || {
        plane
            .get("/petstore/x", &[("X-Api-Key", &held)])
            .await
            .status
            == StatusCode::SERVICE_UNAVAILABLE
    })
    .await;

    let response = plane.get("/petstore/x", &[("X-Api-Key", &held)]).await;
    assert!(
        response.json()["detail"]
            .as_str()
            .is_some_and(|detail| detail.contains("revoked"))
    );
    assert_eq!(plane.health().await["ok"], false);
    poller.abort();
}

#[tokio::test]
async fn an_unchanged_config_is_not_rebuilt() {
    let backend = Backend::echo().await;
    let mut plane = Plane::start(&[BASELINE], backend.addr).await;
    assert!(plane.poll().await.unwrap());
    let before = plane.gateway.active.load_full().unwrap();

    assert!(!plane.poll().await.unwrap());
    let after = plane.gateway.active.load_full().unwrap();
    assert!(
        Arc::ptr_eq(&before, &after),
        "the same snapshot keeps serving"
    );
    assert_eq!(
        plane.fake.polls().last().unwrap()["instance"]["activeDigest"],
        plane.digest(0)
    );
}

#[tokio::test]
async fn an_api_and_a_policy_change_reach_two_live_replicas_when_each_polls() {
    let backend = Backend::echo().await;
    let fake = FakeControl::start(vec![
        fixture(BASELINE, backend.addr),
        fixture(PHASE3, backend.addr),
    ])
    .await;
    let mut replicas = Vec::new();
    for name in ["fleet-1", "fleet-2"] {
        let gateway = test_gateway(name).build_arc();
        let control = fake.control(name);
        let (address, _listener) = listen(gateway.clone()).await;
        replicas.push((gateway, control, address));
    }
    for (gateway, control, _) in &mut replicas {
        assert!(poll_once(gateway, control).await.unwrap());
    }
    let runs: Vec<String> = replicas
        .iter()
        .map(|(gateway, _, _)| gateway.run_id.clone())
        .collect();
    let held = fixture_key("fleet");
    for (_, _, address) in &replicas {
        assert_eq!(
            get(*address, "/fleet/x", &[("X-Api-Key", &held)])
                .await
                .status,
            StatusCode::OK
        );
    }

    // The fleet API's preconditions change and new-api is published. Only the replica that polls
    // sees it.
    fake.serve(1);
    let (first, rest) = replicas.split_at_mut(1);
    let (first_gateway, first_control, first_address) = &mut first[0];
    let (_, _, second_address) = rest[0];
    assert!(poll_once(first_gateway, first_control).await.unwrap());
    assert_eq!(
        get(*first_address, "/fleet/x", &[("X-Api-Key", &held)])
            .await
            .status,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        get(*first_address, "/new-api/x", &[]).await.status,
        StatusCode::OK
    );
    assert_eq!(
        get(second_address, "/fleet/x", &[("X-Api-Key", &held)])
            .await
            .status,
        StatusCode::OK
    );
    assert_eq!(
        get(second_address, "/new-api/x", &[]).await.status,
        StatusCode::NOT_FOUND
    );

    let (second_gateway, second_control, second_address) = &mut rest[0];
    assert!(poll_once(second_gateway, second_control).await.unwrap());
    assert_eq!(
        get(*second_address, "/fleet/x", &[("X-Api-Key", &held)])
            .await
            .status,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        get(*second_address, "/new-api/x", &[]).await.status,
        StatusCode::OK
    );
    let after: Vec<String> = replicas
        .iter()
        .map(|(gateway, _, _)| gateway.run_id.clone())
        .collect();
    assert_eq!(after, runs);
}

#[tokio::test]
async fn withdrawing_an_api_stops_it_being_served_after_the_next_poll() {
    let backend = Backend::echo().await;
    let mut plane = Plane::start(&[BASELINE, PHASE2], backend.addr).await;
    assert!(plane.poll().await.unwrap());
    let held = fixture_key("petstore");
    assert_eq!(
        plane
            .get("/petstore/x", &[("X-Api-Key", &held)])
            .await
            .status,
        StatusCode::OK
    );

    plane.fake.serve(1);
    assert!(plane.poll().await.unwrap());
    assert_eq!(
        plane
            .get("/petstore/x", &[("X-Api-Key", &held)])
            .await
            .status,
        StatusCode::NOT_FOUND
    );
}

#[tokio::test]
async fn healthz_reports_the_digest_the_instance_actually_serves() {
    let backend = Backend::echo().await;
    let mut plane = Plane::start(&[BASELINE], backend.addr).await;
    assert!(plane.poll().await.unwrap());
    let health = plane.health().await;
    assert_eq!(health["ok"], true);
    assert_eq!(
        health["routes"],
        plane.documents[0]["routes"].as_array().unwrap().len()
    );
    assert_eq!(health["configDigest"], plane.digest(0));

    // The instance reports the digest it has activated, so the fleet learns it on the next poll.
    assert!(!plane.poll().await.unwrap());
}

#[tokio::test]
async fn http_1_0_probes_without_a_host_pass_through_the_real_listener() {
    let backend = Backend::echo().await;
    let mut plane = Plane::start(&[BASELINE], backend.addr).await;
    let address = listen_http1(plane.gateway.clone()).await;
    let probe = |path: &str| {
        let request = format!("GET {path} HTTP/1.0\r\nConnection: close\r\n\r\n");
        async move { status_of(&raw(address, &[request.as_bytes()]).await) }
    };
    assert_eq!(probe("/healthz").await, 200);
    assert_eq!(probe("/readyz").await, 503);
    let head_probe: &[&[u8]] = &[b"HEAD /readyz HTTP/1.0\r\n\r\n"];
    assert_eq!(status_of(&raw(address, head_probe).await), 503);

    assert!(plane.poll().await.unwrap());
    assert_eq!(probe("/readyz?probe=1").await, 200);
    let head = raw(address, head_probe).await;
    assert_eq!(status_of(&head), 200);
    assert!(head.ends_with(b"\r\n\r\n"), "a HEAD answer has no body");
    assert_eq!(plane.health().await["requestsTotal"], 0);
}

#[tokio::test]
async fn with_no_config_and_no_cache_every_request_is_503_rather_than_a_wrong_answer() {
    let gateway = test_gateway("data-plane").build_arc();
    let mut control = Control::new(
        FIXTURE_DEAD.to_owned(),
        HeaderValue::from_static(CONTROL_AUTH),
        "data-plane".into(),
        "data-plane".into(),
        ControlClient::Http(client()),
    );
    assert!(poll_once(&gateway, &mut control).await.is_err());
    let (address, _listener) = listen(gateway).await;
    let response = get(address, "/petstore/x", &[]).await;
    assert_eq!(response.status, StatusCode::SERVICE_UNAVAILABLE);
    assert!(
        response.json()["detail"]
            .as_str()
            .is_some_and(|detail| detail.contains("no gateway configuration"))
    );
}

/// `gw;dur=1.25, backend;dur=30.5` -> `{gw: 1.25, backend: 30.5}`.
fn timings(header: Option<&str>) -> HashMap<String, f64> {
    let mut out = HashMap::new();
    for part in header.unwrap_or_default().split(',') {
        let mut fields = part.trim().split(';');
        let name = fields.next().unwrap_or_default().trim().to_owned();
        for field in fields {
            if let Some(value) = field.trim().strip_prefix("dur=") {
                out.insert(name.clone(), value.parse().unwrap());
            }
        }
    }
    out
}

#[tokio::test]
async fn server_timing_is_not_disclosed_unless_the_estate_asks_for_it() {
    let backend = Backend::echo().await;
    let mut plane = Plane::start(&[BASELINE], backend.addr).await;
    assert!(plane.poll().await.unwrap());
    let held = fixture_key("petstore");

    let ok = plane.get("/petstore/x", &[("X-Api-Key", &held)]).await;
    assert_eq!(ok.status, StatusCode::OK);
    assert!(ok.header("server-timing").is_none());
    // Including on the answers the gateway writes itself, which is where a leak would be missed.
    assert!(
        plane
            .get("/petstore/x", &[])
            .await
            .header("server-timing")
            .is_none()
    );
}

#[tokio::test]
async fn a_proxied_request_reports_the_backend_share_and_the_gateway_share_separately() {
    let backend = Backend::start(|_| {
        (
            Duration::from_millis(30),
            Status::OK,
            "application/json",
            r#"{"ok":true}"#.into(),
        )
    })
    .await;
    let mut plane = Plane::start(&[LIMITS], backend.addr).await;
    assert!(plane.poll().await.unwrap());
    let held = fixture_key("timed");

    let response = plane.get("/timed/x", &[("X-Api-Key", &held)]).await;
    assert_eq!(response.status, StatusCode::OK);
    let header = response
        .header("server-timing")
        .unwrap_or_default()
        .to_owned();
    let timing = timings(Some(&header));
    // The backend was told to take 30 ms and the gateway was not, so the split is unambiguous.
    assert!(timing["backend"] >= 25.0, "{header}");
    assert!(timing["gw"] >= 0.0);
    assert!(timing["gw"] < timing["backend"]);
    // Two segments, gateway first, each with a duration: fractions allowed, since the number usually
    // sits below a whole millisecond.
    let segments: Vec<&str> = header.split(", ").collect();
    assert_eq!(segments.len(), 2, "{header}");
    assert!(
        segments[0].starts_with("gw;dur=") && segments[1].starts_with("backend;dur="),
        "{header}"
    );
}

#[tokio::test]
async fn an_answer_the_gateway_wrote_itself_has_no_backend_segment_to_report() {
    let backend = Backend::echo().await;
    let mut plane = Plane::start(&[LIMITS], backend.addr).await;
    assert!(plane.poll().await.unwrap());

    let rejected = plane.get("/timed/x", &[]).await;
    assert_eq!(rejected.status, StatusCode::UNAUTHORIZED);
    let header = rejected
        .header("server-timing")
        .unwrap_or_default()
        .to_owned();
    // Not `backend;dur=0`: a zero would read as "the backend answered instantly".
    assert!(!header.contains("backend"), "{header}");
    assert!(
        timings(Some(&header))
            .get("gw")
            .is_some_and(|value| *value >= 0.0)
    );
    assert!(backend.requests().is_empty());
}

#[tokio::test]
async fn the_two_server_timing_segments_add_up_to_the_request_total() {
    let backend = Backend::start(|_| {
        (
            Duration::from_millis(20),
            Status::OK,
            "application/json",
            r#"{"ok":true}"#.into(),
        )
    })
    .await;
    let mut plane = Plane::start(&[LIMITS], backend.addr).await;
    assert!(plane.poll().await.unwrap());
    let held = fixture_key("timed");

    let response = plane.get("/timed/x", &[("X-Api-Key", &held)]).await;
    let timing = timings(response.header("server-timing"));
    // `gw` is defined as the total minus the backend, so the sum is the total by construction.
    let total = timing["gw"] + timing["backend"];
    assert!(total >= 20.0, "{total}");
    assert!(total < 5_000.0, "{total}");
}

/// The first poll a gateway sends, recorded as `testdata/poll_report.json` for the bun replay
/// (`test/data-plane.test.ts`): the control plane must store what these bytes report.
#[tokio::test]
async fn the_first_poll_the_gateway_sends_is_the_one_the_control_plane_replays() {
    let backend = Backend::echo().await;
    let mut plane = Plane::start(&[BASELINE], backend.addr).await;
    assert!(plane.poll().await.unwrap());
    let polls = plane.fake.polls();
    assert_eq!(polls.len(), 1);
    check_poll_report("poll_report", &polls[0]);
}

/// The problem body (gateway-qualification, the error-format requirement): every problem the gateway writes carries the same
/// five fields, the title is the status's word from the status table, and the `requestId` in the body is the
/// one on the response.
#[tokio::test]
async fn every_gateway_problem_carries_type_title_status_detail_and_the_request_id() {
    let backend = Backend::echo().await;
    let mut plane = Plane::start(&[BASELINE], backend.addr).await;
    assert!(plane.poll().await.unwrap());

    let no_route = plane.get("/nothing/here", &[]).await;
    let no_key = plane.get("/petstore/store/inventory", &[]).await;
    for (response, status, title) in [
        (&no_route, 404, "Not Found"),
        (&no_key, 401, "Unauthorized"),
    ] {
        let body = response.json();
        assert_eq!(body["type"], "about:blank");
        assert_eq!(body["title"], title);
        assert_eq!(body["status"], status);
        assert!(
            body["detail"]
                .as_str()
                .is_some_and(|detail| !detail.is_empty())
        );
        assert!(body["requestId"].as_str().is_some_and(|id| !id.is_empty()));
        assert_eq!(body["requestId"].as_str(), response.header("x-request-id"));
    }
    // The header the key goes in is named as the operator wrote it.
    assert!(
        no_key.json()["detail"]
            .as_str()
            .is_some_and(|detail| detail.contains("X-Api-Key header"))
    );
}

/// The trace rules (gateway-qualification, the trace requirements): a continued trace keeps its id and gets a fresh span
/// for this hop; `tracestate` travels only with a trace that was continued; and a `traceparent` this
/// gateway cannot use starts a new trace rather than being repaired into one.
#[tokio::test]
async fn a_trace_is_continued_with_a_fresh_span_and_tracestate_only_with_it() {
    let backend = Backend::echo().await;
    let mut plane = Plane::start(&[BASELINE], backend.addr).await;
    assert!(plane.poll().await.unwrap());
    let held = fixture_key("forward");
    let trace = "4bf92f3577b34da6a3ce929d0e0e4736";
    let caller_span = "00f067aa0ba902b7";

    plane
        .get(
            "/forward/x",
            &[
                ("X-Api-Key", &held),
                ("traceparent", &format!("00-{trace}-{caller_span}-01")),
                ("tracestate", "vendor=1"),
            ],
        )
        .await;
    let continued = backend.requests().remove(0);
    let forwarded = continued.header("traceparent").unwrap_or_default();
    let fields: Vec<&str> = forwarded.split('-').collect();
    assert_eq!(fields.len(), 4, "{forwarded}");
    assert_eq!(fields[0], "00");
    assert_eq!(fields[1], trace);
    assert_eq!(fields[2].len(), 16);
    assert_ne!(
        fields[2], caller_span,
        "the hop must name itself as the parent"
    );
    assert_eq!(fields[3], "01");
    assert_eq!(continued.header("tracestate"), Some("vendor=1"));

    // Version 01 is not understood, so the trace starts here: a new id, and no vendor state.
    plane
        .get(
            "/forward/x",
            &[
                ("X-Api-Key", &held),
                ("traceparent", &format!("01-{trace}-{caller_span}-01")),
                ("tracestate", "vendor=1"),
            ],
        )
        .await;
    let started = backend.requests().pop().unwrap();
    let forwarded = started.header("traceparent").unwrap_or_default();
    assert!(
        forwarded.starts_with("00-") && !forwarded.contains(trace),
        "{forwarded}"
    );
    assert!(started.header("tracestate").is_none());
}
