//! The Kafka REST proxy family: a topic's generated API and the shared proxy in front of Kafka, on the
//! document `test/kafka-rest-proxy.test.ts` writes (`testdata/kafka.json`). The control-plane half of
//! that test (the shared proxy's placement, the generated API's ownership and listing, the key rotation,
//! and the identity a topic's API is bound with) stays on the control plane. The gateway half of the two-hop chain is
//! here: this plane has one origin, so the topic API's hop lands on it directly, and that origin answers
//! as the REST Proxy does.
//!
//! The topic's API presents the topic's client certificate, which the gateway presents only over HTTPS
//! (rust-gateway-qualification, "A client identity over an origin that is not HTTPS"). So the
//! origin is a TLS origin this test makes, and the document trusts it through an anchor it carries.

use super::*;
use std::{net::SocketAddr, time::Duration};

const KAFKA: &str = include_str!("../testdata/kafka.json");
const ARTIFACTS: &str = include_str!("../testdata/kafka_artifacts.json");
const CERTIFICATES: &str = include_str!("../testdata/kafka_certificates.json");

/// The consumer's subscription key, as the fixture names it.
const CONSUMER: &str = "sk_dev_fixture_kafka_consumer";
/// The generated topic API, and the shared proxy in front of Kafka, as the fixture publishes them.
const TOPIC_API: &str = "/sales/orders/kafka-orders-created/v1";
const SHARED: &str = "/it/operation/kafka-rest-proxy/v1";

/// What the Confluent REST proxy answers for a produce.
const PROXY_ANSWER: &str = r#"{"error_code":200,"cluster_id":"local-cluster","topic_name":"orders.created","partition_id":0,"offset":0}"#;

/// A TLS origin answering as the REST Proxy does, and a plane whose document trusts it.
async fn estate(authority: &TestAuthority) -> (Plane, Backend) {
    let backend = Backend::start_tls(authority, |_| {
        (
            Duration::ZERO,
            StatusCode::OK,
            "application/json",
            PROXY_ANSWER.into(),
        )
    })
    .await;
    let mut plane = Plane::start_documents(
        vec![fixture_tls(KAFKA, backend.addr, authority)],
        |gateway| {
            gateway.body_buffers = Some(Arc::new(body_buffer::Pool::default()));
        },
    )
    .await;
    plane
        .fake
        .serve_artifacts(&serde_json::from_str(ARTIFACTS).unwrap());
    plane
        .fake
        .serve_certificates(&serde_json::from_str(CERTIFICATES).unwrap());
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
    let authority = TestAuthority::new("kafka");
    let (plane, backend) = estate(&authority).await;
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

/// The gateway half of the two-hop chain (`test/kafka-rest-proxy.test.ts`, "a record through two hops"):
/// a record the topic's schema accepts is produced with the platform's own key, one it refuses never
/// leaves the first hop, and a call without a key is answered by nothing.
#[tokio::test]
async fn a_record_is_checked_against_its_schema_then_produced() {
    let authority = TestAuthority::new("kafka");
    let (plane, backend) = estate(&authority).await;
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

/// Rust's half of the identity rule. The control plane never writes a client identity over plain HTTP
/// (`assertIdentityOverHttps`), so this document is the control plane's own, with its HTTPS origin
/// replaced by HTTP to show what the gateway does with the shape anyway: the identity would be presented
/// over a connection it must not travel on, so the route is refused, every call answers 503, and the
/// origin is never reached (data-plane-rust config.rs, "backend client identity requires HTTPS").
#[tokio::test]
async fn a_client_identity_on_an_http_origin_is_refused_and_the_origin_is_never_called() {
    let backend = Backend::start(|_| {
        (
            Duration::ZERO,
            StatusCode::OK,
            "application/json",
            PROXY_ANSWER.into(),
        )
    })
    .await;
    let mut plane = Plane::start_documents(
        vec![fixture_over_plain_http(KAFKA, backend.addr)],
        |gateway| {
            gateway.body_buffers = Some(Arc::new(body_buffer::Pool::default()));
        },
    )
    .await;
    plane
        .fake
        .serve_artifacts(&serde_json::from_str(ARTIFACTS).unwrap());
    assert!(plane.poll().await.unwrap());

    let answered = produce(
        plane.address,
        &format!("{TOPIC_API}/topics/orders.created"),
        Some(CONSUMER),
        r#"{"orderId":"o-1","amount":12.5}"#,
    )
    .await;
    assert_eq!(answered.status, StatusCode::SERVICE_UNAVAILABLE);
    assert!(backend.requests().is_empty());
}
