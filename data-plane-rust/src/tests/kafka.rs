//! The Kafka REST proxy family: a topic's generated API and the shared proxy in front of Kafka, on the
//! document `test/kafka-rest-proxy.test.ts` writes (`testdata/kafka.json`). The control-plane half of
//! that test (the shared proxy's placement, the generated API's ownership and listing, the key
//! rotation) stays in bun. The two-hop chain (topic API, then the shared proxy, then Kafka) stays in
//! bun too: this plane has one origin, so the topic API's hop would land on it directly.

use super::*;
use std::{net::SocketAddr, time::Duration};

const KAFKA: &str = include_str!("../testdata/kafka.json");
const ARTIFACTS: &str = include_str!("../testdata/kafka_artifacts.json");

/// The consumer's subscription key, as the fixture names it.
const CONSUMER: &str = "sk_dev_fixture_kafka_consumer";
/// The generated topic API, and the shared proxy in front of Kafka, as the fixture publishes them.
const TOPIC_API: &str = "/sales/orders/kafka-orders-created/v1";
const SHARED: &str = "/it/operation/kafka-rest-proxy/v1";

/// What the Confluent REST proxy answers for a produce.
const PROXY_ANSWER: &str = r#"{"error_code":200,"cluster_id":"local-cluster","topic_name":"orders.created","partition_id":0,"offset":0}"#;

/// A plane for the Kafka estate, with its origin answering as the REST proxy does.
async fn estate() -> (Plane, Backend) {
    let backend = Backend::start(|_| {
        (
            Duration::ZERO,
            StatusCode::OK,
            "application/json",
            PROXY_ANSWER.into(),
        )
    })
    .await;
    let mut plane = Plane::start_configured(&[KAFKA], backend.addr, |gateway| {
        gateway.body_buffers = Some(Arc::new(body_buffer::Pool::default()));
    })
    .await;
    plane
        .fake
        .serve_artifacts(&serde_json::from_str(ARTIFACTS).unwrap());
    assert!(plane.poll().await.unwrap());
    (plane, backend)
}

/// One produce through the gateway at `address`, with the caller's key when it has one.
async fn produce(address: SocketAddr, path: &str, key: Option<&str>, body: &str) -> Answer {
    let mut headers = vec![("content-type", "application/json")];
    if let Some(key) = key {
        headers.push(("x-api-key", key));
    }
    call(address, "POST", path, &headers, body).await
}

#[tokio::test]
async fn the_shared_proxy_refuses_a_consumers_own_key() {
    // Nobody but the platform subscribes to the shared proxy, so a consumer's key is refused there
    // even though the gateway knows it.
    let (plane, backend) = estate().await;
    let answer = produce(
        plane.address,
        &format!("{SHARED}/topics/orders.created"),
        Some(CONSUMER),
        r#"{"orderId":"o-3"}"#,
    )
    .await;
    assert_eq!(answer.status, StatusCode::FORBIDDEN);
    assert!(backend.requests().is_empty());
}

/// The topic's generated API carries the producer certificate as its client identity, and Rust refuses
/// that identity on an origin that is not HTTPS (data-plane-rust/src/config.rs:1254-1255), so the whole
/// route is refused and every call answers 503. Bun presents the identity over plain HTTP, and the bun
/// two-hop case runs exactly that (test/kafka-rest-proxy.test.ts, "a record through two hops").
#[tokio::test]
#[ignore = "parity: the topic API's client identity over an HTTP origin is refused by Rust (data-plane-rust/src/config.rs:1254-1255 \"backend client identity requires HTTPS\") and presented by bun (test/kafka-rest-proxy.test.ts:155-163)"]
async fn a_record_is_checked_against_its_schema_then_produced() {
    let (plane, backend) = estate().await;
    let path = format!("{TOPIC_API}/topics/orders.created");

    // A record the topic's schema accepts is produced, and the platform's own key is what reaches Kafka.
    let answered = produce(
        plane.address,
        &path,
        Some(CONSUMER),
        r#"{"orderId":"o-1","amount":12.5}"#,
    )
    .await;
    assert_eq!(answered.status, StatusCode::OK);
    assert_eq!(
        answered.json(),
        serde_json::from_str::<Value>(PROXY_ANSWER).unwrap()
    );
    let seen = backend.requests();
    assert_eq!(seen.len(), 1);
    assert!(
        seen[0]
            .header("x-api-key")
            .is_some_and(|key| key != CONSUMER)
    );

    // A record the schema refuses never leaves the first hop.
    assert_eq!(
        produce(plane.address, &path, Some(CONSUMER), r#"{"amount":-1}"#)
            .await
            .status,
        StatusCode::BAD_REQUEST
    );
    assert_eq!(backend.requests().len(), 1);

    // Without a key, nothing answers.
    assert_eq!(
        produce(plane.address, &path, None, r#"{"orderId":"o-2"}"#)
            .await
            .status,
        StatusCode::UNAUTHORIZED
    );
}
