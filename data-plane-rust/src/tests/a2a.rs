//! The A2A family: a publisher's agent served through the gateway. The document is the control plane's
//! own answer, written by `test/a2a.test.ts` (`testdata/a2a.json`). Four routes: `/a2a` (listed),
//! `/a2a-unlisted` (the card needs a key), `/a2a-ipallow` (`ipAllow` 10.0.0.0/8) and `/a2a-sse`
//! (`passthrough.sse`). The origin is a fake of the demo agent (`tools/a2a/agent.ts`).

use super::*;
use hyper::header;
use sha2::{Digest, Sha256};
use time::{Duration as TimeDuration, OffsetDateTime};

const A2A: &str = include_str!("../testdata/a2a.json");
/// The compiled schema the routes reference, served by digest (`test/a2a.test.ts`).
const A2A_ARTIFACT: &str = include_str!("../testdata/a2a_artifact.json");

const CARD: &str = "/.well-known/agent-card.json";

fn fake_agent(request: &Seen) -> Response<Body> {
    let frame: Value = serde_json::from_slice(&request.body).unwrap_or(Value::Null);
    let method = frame["method"].as_str().unwrap_or_default();
    let id = frame["id"].clone();
    let text = frame["params"]["message"]["parts"][0]["text"]
        .as_str()
        .unwrap_or_default()
        .to_lowercase();
    let reply = if text.contains("kitty") {
        "kitty is pending."
    } else {
        "doggie is available."
    };
    match method {
        "message/send" => response(
            Status::OK,
            "application/json; charset=utf-8",
            json!({"jsonrpc": "2.0", "id": id, "result": {
                "id": "task-1", "kind": "task",
                "status": {"state": "completed", "message": {
                    "role": "agent", "kind": "message", "messageId": "m-reply",
                    "parts": [{"kind": "text", "text": reply}]}}}})
            .to_string()
            .into(),
        ),
        "message/stream" => {
            // Two states, each a whole JSON-RPC response, as the demo agent streams them.
            let working = json!({"jsonrpc": "2.0", "id": id, "result":
                {"id": "task-2", "kind": "task", "status": {"state": "working"}, "final": false}});
            let completed = json!({"jsonrpc": "2.0", "id": id, "result":
                {"id": "task-2", "kind": "status-update", "final": true,
                 "status": {"state": "completed", "message": {"role": "agent", "kind": "message",
                    "messageId": "m-stream", "parts": [{"kind": "text", "text": reply}]}}}});
            let mut reply = response(
                Status::OK,
                "text/event-stream",
                format!(": open\n\ndata: {working}\n\ndata: {completed}\n\n").into(),
            );
            reply
                .headers_mut()
                .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-cache"));
            reply
        }
        "tasks/cancel" => response(
            Status::OK,
            "application/json; charset=utf-8",
            json!({"jsonrpc": "2.0", "id": id, "error": {"code": -32001, "message": "no such task"}})
                .to_string()
                .into(),
        ),
        _ => response(
            Status::OK,
            "application/json; charset=utf-8",
            json!({"jsonrpc": "2.0", "id": id, "error": {"code": -32601, "message": format!("no method {method}")}})
                .to_string()
                .into(),
        ),
    }
}

/// The gateway serving the A2A fixture, polled once, against `origin`.
async fn served(origin: SocketAddr) -> Plane {
    let mut plane = Plane::start_with_artifacts(&[A2A], origin, &[A2A_ARTIFACT]).await;
    assert!(plane.poll().await.unwrap());
    plane
}

/// One POST to `api`'s base path with `key` (or none) and `body`.
async fn rpc(plane: &Plane, api: &str, key: Option<&str>, body: &str) -> Answer {
    let mut headers = vec![("content-type", "application/json")];
    if let Some(key) = key {
        headers.push(("x-api-key", key));
    }
    call(
        plane.address,
        "POST",
        &at(&format!("/{api}")),
        &headers,
        body,
    )
    .await
}

fn card_path(api: &str) -> String {
    at(&format!("/{api}{CARD}"))
}

const SEND: &str = r#"{"jsonrpc":"2.0","id":1,"method":"message/send","params":{"message":{"role":"user","kind":"message","messageId":"m1","parts":[{"kind":"text","text":"is doggie available?"}]}}}"#;

#[tokio::test]
async fn the_card_is_the_origins_with_the_url_and_security_schemes_replaced() {
    let origin = Backend::respond(fake_agent).await;
    let plane = served(origin.addr).await;
    let key = fixture_key("a2a");
    let answer = get(
        plane.address,
        &format!("/a2a{CARD}"),
        &[("x-api-key", &key)],
    )
    .await;
    assert_eq!(answer.status, StatusCode::OK);
    let card = answer.json();

    // A consumer that follows this card reaches the gateway, not the origin.
    let expected_url = format!("http://{}{}", plane.address, at("/a2a"));
    assert_eq!(card["url"], expected_url);
    assert!(
        !card["url"]
            .as_str()
            .unwrap()
            .contains(&origin.addr.port().to_string())
    );
    // And presents the key we issued.
    assert_eq!(
        card["securitySchemes"],
        json!({"subscriptionKey": {
            "type": "apiKey", "in": "header", "name": "x-api-key",
            "description": "A subscription key issued by the Integration Portal for this product."
        }})
    );
    assert_eq!(card["security"], json!([{"subscriptionKey": []}]));

    // Everything describing what the agent does survives: it is the same agent, reachable elsewhere.
    assert_eq!(card["name"], "Shelter agent");
    assert_eq!(card["capabilities"], json!({"streaming": true}));
    let skills: Vec<&str> = card["skills"]
        .as_array()
        .unwrap()
        .iter()
        .map(|skill| skill["id"].as_str().unwrap())
        .collect();
    assert_eq!(skills, ["pet-lookup", "adoption-advice"]);
    assert_eq!(card["provider"]["organization"], "Petstore Shelter");
    // Answered from config: the origin is never asked for its card while serving.
    assert!(origin.requests().is_empty());
}

#[tokio::test]
async fn the_card_is_public_for_a_listed_agent_and_needs_the_key_for_an_unlisted_one() {
    let origin = Backend::respond(fake_agent).await;
    let plane = served(origin.addr).await;

    let listed = get(plane.address, &format!("/a2a{CARD}"), &[]).await;
    assert_eq!(listed.status, StatusCode::OK);
    assert!(
        listed
            .header("cache-control")
            .is_some_and(|value| value.contains("public"))
    );

    // Discovery precedes credentials only for something meant to be discovered.
    let unlisted = get(plane.address, &format!("/a2a-unlisted{CARD}"), &[]).await;
    assert_eq!(unlisted.status, StatusCode::UNAUTHORIZED);
    let key = fixture_key("a2a-unlisted");
    let with_key = get(
        plane.address,
        &format!("/a2a-unlisted{CARD}"),
        &[("x-api-key", &key)],
    )
    .await;
    assert_eq!(with_key.status, StatusCode::OK);
    assert_eq!(with_key.json()["name"], "Shelter agent");
}

#[tokio::test]
async fn the_card_is_served_under_the_base_path_only() {
    let origin = Backend::respond(fake_agent).await;
    let plane = served(origin.addr).await;
    let elsewhere = call(plane.address, "GET", CARD, &[], "").await;
    assert_eq!(elsewhere.status, StatusCode::NOT_FOUND);
    assert!(
        elsewhere.json()["detail"]
            .as_str()
            .is_some_and(|detail| detail.contains("no published route matches"))
    );
}

/// The gateway behind a trusted proxy at 127.0.0.1, so a test can present any client address in
/// `X-Forwarded-For` (the socket peer of every test connection is loopback).
async fn served_behind_a_proxy(origin: SocketAddr) -> SocketAddr {
    let digest = format!("sha256:{:x}", Sha256::digest(A2A_ARTIFACT.as_bytes()));
    let fake = FakeControl::start_serving(
        vec![fixture(A2A, origin)],
        vec![(digest, A2A_ARTIFACT.to_owned())],
    )
    .await;
    let mut gateway = test_gateway("data-plane").build();
    gateway.trusted_proxies = vec!["127.0.0.1/32".parse().unwrap()];
    let mut control = fake.control("data-plane");
    assert!(poll_once(&gateway, &mut control).await.unwrap());
    let (address, _listener) = listen(Arc::new(gateway)).await;
    address
}

#[tokio::test]
async fn ip_allow_applies_to_the_card_because_it_is_served_after_the_checks() {
    let origin = Backend::respond(fake_agent).await;
    let address = served_behind_a_proxy(origin.addr).await;
    let card = card_path("a2a-ipallow");

    let denied = call(
        address,
        "GET",
        &card,
        &[("x-forwarded-for", "203.0.113.9")],
        "",
    )
    .await;
    assert_eq!(denied.status, StatusCode::FORBIDDEN);

    let allowed = call(
        address,
        "GET",
        &card,
        &[("x-forwarded-for", "10.1.2.3")],
        "",
    )
    .await;
    assert_eq!(allowed.status, StatusCode::OK);
}

#[tokio::test]
async fn message_send_is_proxied_validated_and_answered() {
    let origin = Backend::respond(fake_agent).await;
    let plane = served(origin.addr).await;
    let key = fixture_key("a2a");
    let answer = rpc(&plane, "a2a", Some(&key), SEND).await;
    assert_eq!(answer.status, StatusCode::OK);
    assert_eq!(
        answer.json()["result"]["status"]["message"]["parts"][0]["text"],
        "doggie is available."
    );
    assert_eq!(origin.requests().len(), 1);
}

#[tokio::test]
async fn a_malformed_message_is_rejected_here_with_the_pointer_that_failed() {
    let origin = Backend::respond(fake_agent).await;
    let plane = served(origin.addr).await;
    let key = fixture_key("a2a");
    // `role` is required and `parts` must have at least one entry.
    let answer = rpc(
        &plane,
        "a2a",
        Some(&key),
        r#"{"jsonrpc":"2.0","id":2,"method":"message/send","params":{"message":{"kind":"message","parts":[]}}}"#,
    )
    .await;
    assert_eq!(answer.status, StatusCode::BAD_REQUEST);
    let error = &answer.json()["error"];
    assert_eq!(error["code"], -32602);
    let message = error["message"].as_str().unwrap();
    assert!(
        message.contains("role") || message.contains("parts"),
        "{message}"
    );
    assert!(origin.requests().is_empty());
}

#[tokio::test]
async fn message_stream_without_passthrough_sse_is_refused_rather_than_buffered() {
    let origin = Backend::respond(fake_agent).await;
    let plane = served(origin.addr).await;
    let key = fixture_key("a2a");
    let answer = rpc(
        &plane,
        "a2a",
        Some(&key),
        r#"{"jsonrpc":"2.0","id":3,"method":"message/stream","params":{"message":{"role":"user","kind":"message","parts":[{"kind":"text","text":"kitty?"}]}}}"#,
    )
    .await;
    assert_eq!(answer.status, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(answer.json()["error"]["code"], -32004);
    assert!(origin.requests().is_empty());
}

#[tokio::test]
#[ignore = "parity: the streaming refusal is 'Streaming is not enabled for this route' (data-plane-rust main.rs:1420); bun says 'streaming is not enabled for this route' (data-plane/src/pipeline/operation.ts:143)"]
async fn message_stream_refusal_uses_bun_sentence() {
    let origin = Backend::respond(fake_agent).await;
    let plane = served(origin.addr).await;
    let key = fixture_key("a2a");
    let answer = rpc(
        &plane,
        "a2a",
        Some(&key),
        r#"{"jsonrpc":"2.0","id":3,"method":"message/stream","params":{"message":{"role":"user","kind":"message","parts":[{"kind":"text","text":"kitty?"}]}}}"#,
    )
    .await;
    assert!(
        answer.json()["error"]["message"]
            .as_str()
            .unwrap()
            .contains("streaming is not enabled")
    );
}

#[tokio::test]
async fn message_stream_with_passthrough_sse_streams_event_by_event() {
    let origin = Backend::respond(fake_agent).await;
    let plane = served(origin.addr).await;
    let key = fixture_key("a2a-sse");
    let answer = rpc(
        &plane,
        "a2a-sse",
        Some(&key),
        r#"{"jsonrpc":"2.0","id":4,"method":"message/stream","params":{"message":{"role":"user","kind":"message","parts":[{"kind":"text","text":"kitty?"}]}}}"#,
    )
    .await;
    assert_eq!(answer.status, StatusCode::OK);
    assert!(
        answer
            .header("content-type")
            .is_some_and(|value| value.contains("text/event-stream"))
    );
    let text = String::from_utf8_lossy(&answer.body).into_owned();
    // A stream of answers in order, each a whole JSON-RPC response, not one answer in pieces.
    let working = text
        .find("\"working\"")
        .expect("the working state is streamed");
    let completed = text
        .find("\"completed\"")
        .expect("the completed state is streamed");
    assert!(completed > working);
    assert!(text.contains("kitty is pending."));
}

#[tokio::test]
async fn tasks_cancel_on_an_unknown_task_is_a_json_rpc_error_counted_as_rpc_error() {
    let origin = Backend::respond(fake_agent).await;
    let plane = served(origin.addr).await;
    let key = fixture_key("a2a");
    let answer = rpc(
        &plane,
        "a2a",
        Some(&key),
        r#"{"jsonrpc":"2.0","id":5,"method":"tasks/cancel","params":{"id":"no-such-task"}}"#,
    )
    .await;
    // The agent is working; the answer is "no such task". A 200 carrying an error, counted as the
    // agent's answer rather than as the gateway's failure.
    assert_eq!(answer.status, StatusCode::OK);
    assert_eq!(answer.json()["error"]["code"], -32001);
    let report = plane.gateway.telemetry.report(
        OffsetDateTime::now_utc() + TimeDuration::seconds(120),
        100,
        1 << 20,
    );
    let rows: Vec<(String, u64)> = report.value["windows"]
        .as_array()
        .unwrap()
        .iter()
        .flat_map(|window| window["series"].as_array().unwrap().clone())
        .map(|row| {
            (
                row["outcome"].as_str().unwrap().to_owned(),
                row["status"].as_u64().unwrap(),
            )
        })
        .collect();
    assert!(rows.contains(&("rpc-error".to_owned(), 200)), "{rows:?}");
}

#[tokio::test]
async fn a_method_the_card_never_implied_is_32601_and_never_reaches_the_agent() {
    let origin = Backend::respond(fake_agent).await;
    let plane = served(origin.addr).await;
    let key = fixture_key("a2a");
    let answer = rpc(
        &plane,
        "a2a",
        Some(&key),
        r#"{"jsonrpc":"2.0","id":6,"method":"tasks/pushNotificationConfig/set","params":{"taskId":"t","pushNotificationConfig":{"url":"http://elsewhere.invalid/hook"}}}"#,
    )
    .await;
    assert_eq!(answer.status, StatusCode::NOT_FOUND);
    assert_eq!(answer.json()["error"]["code"], -32601);
    assert!(origin.requests().is_empty());
}

#[tokio::test]
async fn get_on_an_a2a_route_that_is_not_the_card_is_not_the_card() {
    let origin = Backend::respond(fake_agent).await;
    let plane = served(origin.addr).await;
    let key = fixture_key("a2a");
    let answer = get(plane.address, "/a2a/anything", &[("x-api-key", &key)]).await;
    assert_ne!(answer.status, StatusCode::OK);
    assert!(origin.requests().is_empty());
}

#[tokio::test]
#[ignore = "parity: GET on an a2a route that is not the card is 404 'Operation not found' (data-plane-rust main.rs:1496-1500); bun answers 405 'accepts POST' (data-plane/src/pipeline/operation.ts:111-112)"]
async fn get_on_an_a2a_route_that_is_not_the_card_is_405() {
    let origin = Backend::respond(fake_agent).await;
    let plane = served(origin.addr).await;
    let key = fixture_key("a2a");
    let answer = get(plane.address, "/a2a/anything", &[("x-api-key", &key)]).await;
    assert_eq!(answer.status, StatusCode::METHOD_NOT_ALLOWED);
    assert!(
        answer.json()["error"]["message"]
            .as_str()
            .is_some_and(|message| message.contains("accepts POST"))
    );
}
