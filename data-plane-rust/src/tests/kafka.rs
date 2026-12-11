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
//!
//! The shared proxy produces only for a topic's writers (kafka-rest-proxy, "The shared proxy produces
//! only for a topic's writers"): the fixture's topic has an mTLS writer — the topic's own certificate —
//! and an OAuth one, whose tokens the stage's issuer signs. This plane sits behind a trusted proxy at
//! loopback, so a test presents a verified certificate the way NGINX would, in headers.

use super::policies::Signer;
use super::*;
use std::{net::SocketAddr, time::Duration};

const KAFKA: &str = include_str!("../testdata/kafka.json");
const ARTIFACTS: &str = include_str!("../testdata/kafka_artifacts.json");
const CERTIFICATES: &str = include_str!("../testdata/kafka_certificates.json");

/// The consumer's subscription key, as the fixture names it.
const CONSUMER: &str = "sk_dev_fixture_kafka_consumer";
/// The generated topic API, and the shared proxy in front of Kafka, as the fixture publishes them.
/// The topic API's address is the platform's Kafka proxy space, `/kafka-proxy/<application>/v1/<id>`
/// (kafka-rest-proxy, "A topic's owner creates its API"); the id is hashed from the topic's name.
const TOPIC_API: &str = "/kafka-proxy/platform-apis/v1/154655";
const SHARED: &str = "/it/operation/kafka-rest-proxy/v1";
/// The platform's own key to the shared proxy, as the fixture names it.
const PLATFORM: &str = "sk_test_fixture_kafka_platform";
/// The topic's writers, as the fixture grants them.
const WRITER_DN: &str = "CN=orders-producer,O=apim-test";
const WRITER_CLIENT: &str = "orders-writer";

/// What the Confluent REST proxy answers for a produce.
const PROXY_ANSWER: &str = r#"{"error_code":200,"cluster_id":"local-cluster","topic_name":"orders.created","partition_id":0,"offset":0}"#;

/// A TLS origin answering as the REST Proxy does, the stage's identity provider publishing the
/// signer's key, and a plane behind a trusted proxy whose document trusts the origin.
async fn estate(authority: &TestAuthority) -> (Plane, Backend, Signer, Backend) {
    // A streamed produce — records one per line — is answered as the REST Proxy answers it: a line
    // per record, each its own JSON object.
    let backend = Backend::start_tls(authority, |seen| {
        let records = seen
            .body
            .split(|byte| *byte == b'\n')
            .filter(|line| !line.is_empty())
            .count();
        let body = if seen.body.contains(&b'\n') {
            (0..records)
                .map(|offset| {
                    PROXY_ANSWER.replace("\"offset\":0", &format!("\"offset\":{offset}")) + "\r\n"
                })
                .collect::<String>()
        } else {
            PROXY_ANSWER.to_owned()
        };
        (
            Duration::ZERO,
            StatusCode::OK,
            "application/json",
            body.into(),
        )
    })
    .await;
    let signer = Signer::new();
    let jwks = signer.jwks("kafka-key");
    let idp = Backend::start(move |_| {
        (
            Duration::ZERO,
            StatusCode::OK,
            "application/json",
            jwks.clone().into(),
        )
    })
    .await;
    let text = KAFKA.replace(
        "http://127.0.0.1:1/idp/jwks",
        &format!("http://{}/idp/jwks", idp.addr),
    );
    let mut plane = Plane::start_documents(
        vec![fixture_tls(&text, backend.addr, authority)],
        |gateway| {
            gateway.body_buffers = Some(Arc::new(body_buffer::Pool::default()));
            gateway.trusted_proxies = vec!["127.0.0.1/32".parse().unwrap()];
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
    (plane, backend, signer, idp)
}

/// A token the stage's issuer signed for `client`, as Kafka's OAuth listener would take it.
fn token_for(signer: &Signer, client: &str) -> String {
    let now = time::OffsetDateTime::now_utc().unix_timestamp();
    let token = signer.token(
        "kafka-key",
        "ES256",
        json!({"iss": "https://idp.test", "sub": client, "iat": now, "exp": now + 300}),
    );
    format!("Bearer {token}")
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
    let (plane, backend, _signer, _idp) = estate(&authority).await;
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
    let (plane, backend, _signer, _idp) = estate(&authority).await;
    let path = format!("{TOPIC_API}/topics/orders.created");

    // A record the topic's schema accepts is produced, and the platform's own key is what reaches Kafka.
    // The consumer's bearer token travels on, for the shared proxy to check: the topic's API forwards
    // the credentials its subscription key would otherwise strip.
    let answered = call(
        plane.address,
        "POST",
        &path,
        &[
            ("content-type", "application/json"),
            ("x-api-key", CONSUMER),
            ("authorization", "Bearer the-consumers-token"),
        ],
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
    assert_eq!(
        seen[0].header("authorization"),
        Some("Bearer the-consumers-token")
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

/// A batch (kafka-rest-proxy, "A batch is one record per element"): the topic's API checks every
/// element against the topic's schema and at most 500 of them; the shared proxy produces each element
/// as one record of one streamed produce, and answers the REST Proxy's line per record as one array.
#[tokio::test]
async fn a_batch_is_one_record_per_element_and_one_result_each() {
    let authority = TestAuthority::new("kafka");
    let (plane, backend, _signer, _idp) = estate(&authority).await;

    // The topic's API: every element is the topic's record, and there are 1 to 500 of them.
    let batch = format!("{TOPIC_API}/topics/orders.created/batch");
    for refused in [
        r#"[{"orderId":"o-1"},{"amount":-1}]"#.to_owned(),
        "[]".to_owned(),
        format!("[{}]", vec![r#"{"orderId":"o"}"#; 501].join(",")),
        r#"{"orderId":"o-1"}"#.to_owned(),
    ] {
        let answer = produce(plane.address, &batch, Some(CONSUMER), &refused).await;
        assert_eq!(answer.status, StatusCode::BAD_REQUEST, "{refused:.60}");
    }
    assert!(backend.requests().is_empty());
    let forwarded = produce(
        plane.address,
        &batch,
        Some(CONSUMER),
        r#"[{"orderId":"o-1"},{"orderId":"o-2"}]"#,
    )
    .await;
    assert_eq!(forwarded.status, StatusCode::OK);
    assert!(
        backend.requests()[0]
            .target
            .ends_with("/topics/orders.created/batch")
    );

    // The shared proxy: one streamed produce to the topic's records, an envelope per element in order.
    let shared = call(
        plane.address,
        "POST",
        &format!("{SHARED}/topics/orders.created/batch"),
        &[
            ("content-type", "application/json"),
            ("x-api-key", PLATFORM),
            ("x-client-cert-subject-dn", WRITER_DN),
            ("x-client-cert-verify", "SUCCESS"),
        ],
        r#"[{"orderId":"o-1"}, {"orderId":"o-2","amount":3}]"#,
    )
    .await;
    assert_eq!(shared.status, StatusCode::OK);
    let seen = &backend.requests()[1];
    assert_eq!(
        seen.target,
        "/v3/clusters/local-cluster/topics/orders.created/records"
    );
    assert_eq!(
        std::str::from_utf8(&seen.body).unwrap(),
        "{\"value\":{\"type\":\"JSON\",\"data\":{\"orderId\":\"o-1\"}}}\n\
         {\"value\":{\"type\":\"JSON\",\"data\":{\"orderId\":\"o-2\",\"amount\":3}}}\n"
    );
    let results = shared.json();
    let results = results.as_array().unwrap();
    assert_eq!(results.len(), 2);
    assert_eq!(results[1]["offset"], 1);
    assert_eq!(results[1]["error_code"], 200);

    // Something that is not an array is refused there too, before Kafka is asked.
    let scalar = call(
        plane.address,
        "POST",
        &format!("{SHARED}/topics/orders.created/batch"),
        &[
            ("content-type", "application/json"),
            ("x-api-key", PLATFORM),
            ("x-client-cert-subject-dn", WRITER_DN),
            ("x-client-cert-verify", "SUCCESS"),
        ],
        r#"{"orderId":"o-1"}"#,
    )
    .await;
    assert_eq!(scalar.status, StatusCode::BAD_REQUEST);
    assert_eq!(backend.requests().len(), 2);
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

/// The shared proxy's half of who may produce (kafka-rest-proxy, "The shared proxy produces only for
/// a topic's writers"): the topic's certificate when its DN holds WRITE, an OAuth client's token when
/// its subject does, and nobody else — whatever key the caller presents.
#[tokio::test]
async fn the_shared_proxy_produces_only_for_a_topics_writers() {
    let authority = TestAuthority::new("kafka");
    let (plane, backend, signer, _idp) = estate(&authority).await;
    let path = format!("{SHARED}/topics/orders.created");
    let send = |extra: Vec<(&'static str, String)>, path: String| {
        let address = plane.address;
        async move {
            let mut headers: Vec<(&str, &str)> = vec![
                ("content-type", "application/json"),
                ("x-api-key", PLATFORM),
            ];
            headers.extend(extra.iter().map(|(name, value)| (*name, value.as_str())));
            call(address, "POST", &path, &headers, r#"{"orderId":"o-9"}"#).await
        }
    };
    let verified = |dn: &str| {
        vec![
            ("x-client-cert-subject-dn", dn.to_owned()),
            ("x-client-cert-verify", "SUCCESS".to_owned()),
        ]
    };

    // Neither a certificate nor a token: the topic's writers include an OAuth client, so it asks for one.
    let bare = send(vec![], path.clone()).await;
    assert_eq!(bare.status, StatusCode::UNAUTHORIZED);
    assert!(backend.requests().is_empty());

    // The topic's certificate, its DN in another order and case: a writer, so it is produced.
    let by_certificate = send(verified("o=apim-test, cn=Orders-Producer"), path.clone()).await;
    assert_eq!(by_certificate.status, StatusCode::OK);
    assert_eq!(backend.requests().len(), 1);

    // A certificate the proxy did not verify is no certificate at all.
    let unverified = send(
        vec![("x-client-cert-subject-dn", WRITER_DN.to_owned())],
        path.clone(),
    )
    .await;
    assert_eq!(unverified.status, StatusCode::UNAUTHORIZED);

    // Another certificate and no token: refused, naming what it presented.
    let stranger = send(verified("CN=someone-else,O=apim-test"), path.clone()).await;
    assert_eq!(stranger.status, StatusCode::FORBIDDEN);
    assert!(
        stranger.json()["detail"]
            .as_str()
            .unwrap()
            .contains("certificate")
    );

    // A writer's token: produced, and the token goes no further than this gateway.
    let mut by_token = verified("CN=someone-else,O=apim-test");
    by_token.push(("authorization", token_for(&signer, WRITER_CLIENT)));
    assert_eq!(send(by_token, path.clone()).await.status, StatusCode::OK);
    let seen = backend.requests();
    assert_eq!(seen.len(), 2);
    assert!(seen[1].header("authorization").is_none());

    // Another client's token, however well signed: not a writer.
    let other = send(
        vec![("authorization", token_for(&signer, "orders-reader"))],
        path.clone(),
    )
    .await;
    assert_eq!(other.status, StatusCode::FORBIDDEN);

    // A topic nobody may write: refused before anything is sent, whoever asks.
    let unwritten = send(
        verified(WRITER_DN),
        format!("{SHARED}/topics/orders.cancelled"),
    )
    .await;
    assert_eq!(unwritten.status, StatusCode::FORBIDDEN);
    assert!(
        unwritten.json()["detail"]
            .as_str()
            .unwrap()
            .contains("orders.cancelled")
    );
    assert_eq!(backend.requests().len(), 2);
}
