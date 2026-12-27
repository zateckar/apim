//! The policies family: what each unit does to a request on its way through the gateway. Every route
//! here is one API of one estate the control plane published (`test/policies.test.ts`, which writes
//! `testdata/policies.json` and `policies_phase1.json`). A route is named for its case, its origin is
//! `<origin>/<name>`, and its subscription key is `sk_dev_fixture_<name>`.
//!
//! The origin is [`Backend::full`] answering through [`origin_answer`]: by the first path segment the
//! gateway forwarded, and by the identity endpoints the fixtures point at under `/idp/` (the JWKS, the
//! introspection endpoint and the token endpoint of the issuers and token providers).

use super::*;
use base64::{
    Engine as _,
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
};
use futures_util::{Stream, StreamExt, future::join_all, stream};
use http_body_util::{BodyExt, StreamBody};
use ring::{
    rand::SystemRandom,
    signature::{ECDSA_P256_SHA256_FIXED_SIGNING, EcdsaKeyPair, KeyPair},
};
use std::{
    collections::HashMap,
    net::SocketAddr,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering::Relaxed},
    },
    time::Duration,
};

const POLICIES: &str = include_str!("../testdata/policies.json");
const PHASE1: &str = include_str!("../testdata/policies_phase1.json");
const ARTIFACTS: &str = include_str!("../testdata/policies_artifacts.json");

const ISSUER: &str = "https://idp.test";

/// What the origin counts, and what a test tells it to do.
#[derive(Default)]
struct Hooks {
    /// Calls per path (no query): an identity endpoint's count, and a route's `n`, both come from it.
    calls: Mutex<HashMap<String, usize>>,
    /// The JWKS served at `/idp/jwks`, and the one served at `/idp/jwks-rot`.
    jwks: Mutex<String>,
    rotated: Mutex<String>,
    /// Makes `ba-oauth`'s origin refuse, as an origin does when the token it was given has expired.
    reject_oauth: AtomicBool,
    /// Makes the introspection endpoint answer after a delay, so that callers of one token overlap its lookup.
    slow_introspection: AtomicBool,
}

impl Hooks {
    /// Counts one call to `path` and returns how many there have been, this one included.
    fn bump(&self, path: &str) -> usize {
        let mut calls = self.calls.lock().unwrap();
        let count = calls.entry(path.to_owned()).or_insert(0);
        *count += 1;
        *count
    }

    fn calls(&self, path: &str) -> usize {
        self.calls.lock().unwrap().get(path).copied().unwrap_or(0)
    }
}

/// The origin the estate's routes and identity endpoints all point at.
async fn origin(hooks: &Arc<Hooks>) -> Backend {
    let hooks = hooks.clone();
    Backend::full(move |seen: &Seen| origin_answer(&hooks, seen)).await
}

/// A gateway for `texts` on a real listener, its origin, and the hooks the origin consults.
async fn estate(texts: &[&str]) -> (Plane, Backend, Arc<Hooks>) {
    let hooks = Arc::new(Hooks::default());
    let backend = origin(&hooks).await;
    let mut plane = plane_for(texts, backend.addr).await;
    assert!(plane.poll().await.unwrap());
    (plane, backend, hooks)
}

/// The plane for an estate: the gateway with the body-buffer pool production uses by default, and the
/// compiled schemas its routes reference, served as stored.
async fn plane_for(texts: &[&str], origin: SocketAddr) -> Plane {
    plane_configured(texts, origin, |_| {}).await
}

/// [`plane_for`], with the gateway configured further first: a trusted proxy list, say.
async fn plane_configured(
    texts: &[&str],
    origin: SocketAddr,
    configure: impl FnOnce(&mut Gateway),
) -> Plane {
    let plane = Plane::start_configured(texts, origin, |gateway| {
        gateway.body_buffers = Some(Arc::new(body_buffer::Pool::default()));
        configure(gateway);
    })
    .await;
    plane
        .fake
        .serve_artifacts(&serde_json::from_str(ARTIFACTS).unwrap());
    plane
}

/// A plane over one fixture, with `mutate` applied to its document first and the document re-sealed. For
/// the shapes the control plane will not write any more: the gateway must refuse them itself, so a test
/// of that refusal has to hand it the shape directly.
async fn mutated_plane(text: &str, origin: SocketAddr, mutate: impl FnOnce(&mut Value)) -> Plane {
    let mut document = fixture(text, origin);
    mutate(&mut document);
    let plane = Plane::start_documents(vec![sealed(document)], |gateway| {
        gateway.body_buffers = Some(Arc::new(body_buffer::Pool::default()));
    })
    .await;
    plane
        .fake
        .serve_artifacts(&serde_json::from_str(ARTIFACTS).unwrap());
    plane
}

/// A reply from the origin, carrying only the headers the origin wrote: a reply the origin gave must stay
/// storable by any cache that would have stored it without the gateway in front.
fn origin_reply(status: Status, media: &'static str, body: Bytes) -> Response<Body> {
    let mut reply = Response::new(full(body));
    *reply.status_mut() = status;
    reply
        .headers_mut()
        .insert(header::CONTENT_TYPE, HeaderValue::from_static(media));
    reply
}

/// What the origin answers for each route and identity endpoint.
fn origin_answer(hooks: &Hooks, seen: &Seen) -> Response<Body> {
    let path = path_of(seen).to_owned();
    let count = hooks.bump(&path);
    let first = first_segment(&path);
    if first == "idp" {
        return match path.as_str() {
            "/idp/jwks" => json_reply(hooks.jwks.lock().unwrap().clone()),
            "/idp/jwks-rot" => json_reply(hooks.rotated.lock().unwrap().clone()),
            "/idp/introspect" => {
                let active = String::from_utf8_lossy(&seen.body)
                    .split('&')
                    .any(|pair| pair == "token=good");
                let text = if active {
                    json!({"active": true, "sub": "u1", "scope": "orders.read"})
                } else {
                    json!({"active": false})
                }
                .to_string();
                if hooks.slow_introspection.load(Relaxed) {
                    // Answers after a while, so the callers of one token are in flight together (review 2026-12-11 §G3).
                    streamed(stream::once(async move {
                        tokio::time::sleep(Duration::from_millis(200)).await;
                        Ok::<_, BoxError>(Frame::data(Bytes::from(text)))
                    }))
                } else {
                    json_reply(text)
                }
            }
            "/idp/token" => json_reply(
                json!({"access_token": format!("t-{count}"), "expires_in": 3600, "token_type": "Bearer"})
                    .to_string(),
            ),
            _ => origin_reply(Status::NOT_FOUND, "application/json", Bytes::from_static(b"{}")),
        };
    }
    match first {
        "cache204" => origin_reply(Status::NO_CONTENT, "text/plain", Bytes::new()),
        "cache205" => origin_reply(Status::RESET_CONTENT, "text/plain", Bytes::new()),
        "cache304" => origin_reply(Status::NOT_MODIFIED, "text/plain", Bytes::new()),
        "cache-capped" => origin_reply(
            Status::OK,
            "text/plain",
            Bytes::from("0123456789abcdef".repeat(96 * 1024)),
        ),
        "cache-cut" => streamed(stream::iter(vec![
            Ok::<_, BoxError>(Frame::data(Bytes::from_static(b"partial"))),
            Err(BoxError::from("upstream transfer aborted")),
        ])),
        "cache-stall" => streamed(
            stream::iter(vec![Ok::<_, BoxError>(Frame::data(Bytes::from_static(
                b"partial",
            )))])
            .chain(stream::pending()),
        ),
        "cache-hits" if query_of(seen) == "chunked" => streamed(stream::iter(vec![
            Ok::<_, BoxError>(Frame::data(Bytes::from_static(b"in two "))),
            Ok(Frame::data(Bytes::from_static(b"pieces"))),
        ])),
        "cache-hits" | "cache-vary" | "cache-reset" => json_reply(json!({"n": count}).to_string()),
        "gzip" | "gzip-cache" => {
            let accepts_gzip = seen
                .header("accept-encoding")
                .is_some_and(|value| value.contains("gzip"));
            if accepts_gzip {
                let mut reply = origin_reply(
                    Status::OK,
                    "application/json",
                    Bytes::from(gzip(payload().as_bytes())),
                );
                reply
                    .headers_mut()
                    .insert("content-encoding", HeaderValue::from_static("gzip"));
                reply
            } else {
                json_reply(payload())
            }
        }
        "ba-oauth" if hooks.reject_oauth.load(Relaxed) => origin_reply(
            Status::UNAUTHORIZED,
            "text/plain",
            Bytes::from_static(b"no"),
        ),
        "resp-headers" => {
            let mut reply = json_reply(json!({"ok": true}).to_string());
            reply
                .headers_mut()
                .insert("x-internal", HeaderValue::from_static("leaky"));
            reply
        }
        "soap-broken" => origin_reply(
            Status::OK,
            "text/xml; charset=utf-8",
            Bytes::from_static(b"<plain>not an envelope</plain>"),
        ),
        "soap" => origin_reply(
            Status::OK,
            "text/xml; charset=utf-8",
            Bytes::from_static(PETSTORE_ENVELOPE.as_bytes()),
        ),
        "kafka" => {
            let mut reply = json_reply(PROXY_ANSWER.to_owned());
            reply
                .headers_mut()
                .insert("x-proxy", HeaderValue::from_static("confluent"));
            reply
        }
        _ => json_reply(json!({"ok": true}).to_string()),
    }
}

fn json_reply(text: String) -> Response<Body> {
    origin_reply(Status::OK, "application/json", Bytes::from(text))
}

/// A response whose body is produced as it is read: a stream that can fail, or never end.
fn streamed(
    frames: impl Stream<Item = Result<Frame<Bytes>, BoxError>> + Send + 'static,
) -> Response<Body> {
    let mut reply = Response::new(StreamBody::new(frames).boxed_unsync());
    reply
        .headers_mut()
        .insert(header::CONTENT_TYPE, HeaderValue::from_static("text/plain"));
    reply
}

/// The first path segment: the route a forwarded path belongs to.
fn first_segment(target: &str) -> &str {
    target
        .trim_start_matches('/')
        .split(['/', '?'])
        .next()
        .unwrap_or("")
}

/// The requests a route's origin saw, leaving out identity-endpoint calls.
fn to(backend: &Backend, name: &str) -> Vec<Seen> {
    backend
        .requests()
        .into_iter()
        .filter(|seen| first_segment(&seen.target) == name)
        .collect()
}

/// The path a forwarded request reached the origin with, without its query.
fn path_of(seen: &Seen) -> &str {
    seen.target.split('?').next().unwrap_or("")
}

fn query_of(seen: &Seen) -> &str {
    seen.target.split_once('?').map_or("", |(_, query)| query)
}

fn payload() -> String {
    json!({"orders": (0..200).map(|id| json!({"id": id})).collect::<Vec<_>>()}).to_string()
}

fn text(answer: &Answer) -> String {
    String::from_utf8_lossy(&answer.body).into_owned()
}

fn gunzip(bytes: &[u8]) -> Vec<u8> {
    use std::io::Read;
    let mut decoded = Vec::new();
    flate2::read::GzDecoder::new(bytes)
        .read_to_end(&mut decoded)
        .unwrap();
    decoded
}

fn bearer(token: &str) -> String {
    format!("Bearer {token}")
}

fn now() -> i64 {
    time::OffsetDateTime::now_utc().unix_timestamp()
}

/// An ES256 signer, and the JWKS that publishes its public half under a key id. Shared with the Kafka
/// tests, whose shared proxy checks a writer's token the same way.
pub(super) struct Signer {
    key: EcdsaKeyPair,
    random: SystemRandom,
}

impl Signer {
    pub(super) fn new() -> Self {
        let random = SystemRandom::new();
        let pkcs8 =
            EcdsaKeyPair::generate_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, &random).unwrap();
        let key =
            EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, pkcs8.as_ref(), &random)
                .unwrap();
        Self { key, random }
    }

    pub(super) fn jwks(&self, kid: &str) -> String {
        let point = self.key.public_key().as_ref();
        json!({"keys": [{"kid": kid, "kty": "EC", "crv": "P-256", "alg": "ES256", "use": "sig",
            "x": URL_SAFE_NO_PAD.encode(&point[1..33]), "y": URL_SAFE_NO_PAD.encode(&point[33..])}]})
        .to_string()
    }

    /// A compact JWT. `alg: none` carries no signature, as the attack it tests does.
    pub(super) fn token(&self, kid: &str, alg: &str, claims: Value) -> String {
        let protected = json!({"alg": alg, "kid": kid, "typ": "JWT"}).to_string();
        let input = format!(
            "{}.{}",
            URL_SAFE_NO_PAD.encode(protected),
            URL_SAFE_NO_PAD.encode(claims.to_string())
        );
        if alg == "none" {
            return format!("{input}.");
        }
        let signature = self.key.sign(&self.random, input.as_bytes()).unwrap();
        format!("{input}.{}", URL_SAFE_NO_PAD.encode(signature.as_ref()))
    }
}

/// The envelope the petstore origin answers `GetPet` with.
const PETSTORE_ENVELOPE: &str = concat!(
    r#"<?xml version="1.0"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body>"#,
    r#"<tns:GetPetResponse xmlns:tns="urn:apim:petstore"><tns:petId>1</tns:petId>"#,
    r#"<tns:name>doggie</tns:name><tns:status>available</tns:status></tns:GetPetResponse>"#,
    r#"</s:Body></s:Envelope>"#,
);

/// What the Confluent REST Proxy answers a produce with.
const PROXY_ANSWER: &str =
    r#"{"error_code":200,"cluster_id":"c1","topic_name":"orders","partition_id":0,"offset":42}"#;

/// A request from `peer`, through a listener that reports that address to the gateway.
async fn from_peer(peer: SocketAddr, path: &str, headers: &[(&str, &str)]) -> Answer {
    call(peer, "GET", &at(path), headers, "").await
}

/// A produce to a kafka route: the body is the caller's record, the path the proxy's own.
async fn produce(plane: &Plane, route: &str, path: &str, content_type: &str, body: &str) -> Answer {
    call(
        plane.address,
        "POST",
        &at(&format!("/{route}{path}")),
        &[("content-type", content_type)],
        body,
    )
    .await
}

#[tokio::test]
async fn basic_challenges_refuses_a_wrong_secret_and_admits_the_right_one_without_forwarding_it() {
    let (plane, backend, _) = estate(&[POLICIES]).await;

    let anonymous = plane.get("/basic/orders", &[]).await;
    assert_eq!(anonymous.status, StatusCode::UNAUTHORIZED);
    assert!(
        anonymous
            .header("www-authenticate")
            .is_some_and(|value| value.contains("realm=\"orders\""))
    );

    let wrong = format!("Basic {}", STANDARD.encode("alice:wrong"));
    assert_eq!(
        plane
            .get("/basic/orders", &[("authorization", wrong.as_str())])
            .await
            .status,
        StatusCode::UNAUTHORIZED
    );

    let right = format!("Basic {}", STANDARD.encode("alice:s3cret"));
    assert_eq!(
        plane
            .get("/basic/orders", &[("authorization", right.as_str())])
            .await
            .status,
        StatusCode::OK
    );
    // The credential is the gateway's to check, not the origin's to see.
    let seen = to(&backend, "basic");
    assert_eq!(seen.len(), 1);
    assert!(seen[0].header("authorization").is_none());
}

#[tokio::test]
async fn basic_forward_credentials_passes_the_header_on_when_the_route_opts_in() {
    let (plane, backend, _) = estate(&[POLICIES]).await;
    let header = format!("Basic {}", STANDARD.encode("alice:s3cret"));
    assert_eq!(
        plane
            .get("/basic-fwd/orders", &[("authorization", header.as_str())])
            .await
            .status,
        StatusCode::OK
    );
    assert_eq!(
        to(&backend, "basic-fwd")[0].header("authorization"),
        Some(header.as_str())
    );
}

/// Sets `unit` on `route`'s policy in a fixture document, for [`mutated_plane`]: a route the fixture does
/// not declare with the one unit a test needs, served the way any other route is.
fn with_unit(document: &mut Value, route: &str, unit: &str, policy: Value) {
    let api = document["routes"]
        .as_array_mut()
        .expect("routes are an array")
        .iter_mut()
        .find(|api| api["resourceName"] == route)
        .expect("the fixture declares the route");
    api["policy"][unit] = policy;
}

/// Two credential units on one route: Authorization reaches the backend when a unit that owns it forwards
/// it, and is removed when none does (gateway-qualification, "Strip the route's own credential").
#[tokio::test]
async fn a_forwarding_unit_keeps_authorization_and_no_forwarding_unit_removes_it() {
    let hooks = Arc::new(Hooks::default());
    let backend = origin(&hooks).await;
    let basic = format!("Basic {}", STANDARD.encode("alice:s3cret"));
    let key_unit = json!({"in": "header", "name": "X-Api-Key", "forwardCredentials": false});

    // basic-fwd's basic unit forwards, so the subscription key beside it, which does not, keeps Authorization.
    let mut plane = mutated_plane(POLICIES, backend.addr, |document| {
        with_unit(
            document,
            "basic-fwd",
            "auth.subscriptionKey",
            key_unit.clone(),
        )
    })
    .await;
    assert!(plane.poll().await.unwrap());
    let key = fixture_key("basic-fwd");
    let answer = plane
        .get(
            "/basic-fwd/orders",
            &[
                ("authorization", basic.as_str()),
                ("x-api-key", key.as_str()),
            ],
        )
        .await;
    assert_eq!(answer.status, StatusCode::OK);
    assert_eq!(
        to(&backend, "basic-fwd")[0].header("authorization"),
        Some(basic.as_str())
    );

    // basic's unit does not forward and neither does the key beside it, so the backend never sees Authorization.
    let mut plane = mutated_plane(POLICIES, backend.addr, |document| {
        with_unit(document, "basic", "auth.subscriptionKey", key_unit)
    })
    .await;
    assert!(plane.poll().await.unwrap());
    let key = fixture_key("basic");
    let answer = plane
        .get(
            "/basic/orders",
            &[
                ("authorization", basic.as_str()),
                ("x-api-key", key.as_str()),
            ],
        )
        .await;
    assert_eq!(answer.status, StatusCode::OK);
    assert!(to(&backend, "basic")[0].header("authorization").is_none());

    // A key passed on in a header of its own says nothing about Authorization, which basic reads and keeps.
    let forwarded = json!({"in": "header", "name": "X-Api-Key", "forwardCredentials": true});
    let mut plane = mutated_plane(POLICIES, backend.addr, |document| {
        with_unit(document, "basic", "auth.subscriptionKey", forwarded)
    })
    .await;
    assert!(plane.poll().await.unwrap());
    let answer = plane
        .get(
            "/basic/orders",
            &[
                ("authorization", basic.as_str()),
                ("x-api-key", key.as_str()),
            ],
        )
        .await;
    assert_eq!(answer.status, StatusCode::OK);
    let seen = &to(&backend, "basic")[1];
    assert_eq!(seen.header("x-api-key"), Some(key.as_str()));
    assert!(seen.header("authorization").is_none());
}

/// A JWT read from a custom header is the route's credential too, so it is stripped before the backend
/// when the unit does not forward it (gateway-qualification, "Strip the route's own credential").
#[tokio::test]
async fn a_custom_jwt_header_is_stripped_before_the_backend() {
    let hooks = Arc::new(Hooks::default());
    let backend = origin(&hooks).await;
    let signer = Signer::new();
    *hooks.jwks.lock().unwrap() = signer.jwks("k1");
    let jwt_unit = json!({"issuerRef": "vwidp", "headerName": "x-token"});
    let mut plane = mutated_plane(POLICIES, backend.addr, |document| {
        with_unit(document, "jwt", "auth.jwt", jwt_unit)
    })
    .await;
    assert!(plane.poll().await.unwrap());

    let claims = json!({"iss": ISSUER, "sub": "u1", "exp": now() + 600});
    let token = bearer(&signer.token("k1", "ES256", claims));
    let answer = plane
        .get("/jwt/orders", &[("x-token", token.as_str())])
        .await;
    assert_eq!(answer.status, StatusCode::OK);
    let seen = to(&backend, "jwt");
    assert_eq!(seen.len(), 1);
    assert!(seen[0].header("x-token").is_none());
}

#[tokio::test]
async fn jwt_accepts_a_valid_token_and_refuses_alg_none_and_a_header_naming_another_algorithm() {
    let (plane, backend, hooks) = estate(&[POLICIES]).await;
    let signer = Signer::new();
    *hooks.jwks.lock().unwrap() = signer.jwks("k1");
    let claims = json!({"iss": ISSUER, "sub": "u1", "exp": now() + 600});

    let valid = bearer(&signer.token("k1", "ES256", claims.clone()));
    assert_eq!(
        plane
            .get("/jwt/orders", &[("authorization", valid.as_str())])
            .await
            .status,
        StatusCode::OK
    );
    assert_eq!(hooks.calls("/idp/jwks"), 1);

    // The header's `alg` is checked against the issuer's allowlist before any key is looked up.
    for alg in ["none", "HS256"] {
        let token = bearer(&signer.token("k1", alg, claims.clone()));
        assert_eq!(
            plane
                .get("/jwt/orders", &[("authorization", token.as_str())])
                .await
                .status,
            StatusCode::UNAUTHORIZED,
            "{alg} is refused"
        );
    }
    assert_eq!(to(&backend, "jwt").len(), 1);
}

#[tokio::test]
async fn jwt_checks_iss_aud_exp_and_nbf_and_every_failure_answers_the_same() {
    let (plane, backend, hooks) = estate(&[POLICIES]).await;
    let signer = Signer::new();
    *hooks.jwks.lock().unwrap() = signer.jwks("k1");
    let now = now();

    let mut answers = Vec::new();
    for claims in [
        json!({"iss": ISSUER, "aud": "orders-api", "sub": "u1", "exp": now + 600}),
        json!({"iss": "https://evil.test", "aud": "orders-api", "sub": "u1", "exp": now + 600}),
        json!({"iss": ISSUER, "aud": "another-api", "sub": "u1", "exp": now + 600}),
        json!({"iss": ISSUER, "aud": "orders-api", "sub": "u1", "exp": now - 3600}),
        json!({"iss": ISSUER, "aud": "orders-api", "sub": "u1", "exp": now + 600, "nbf": now + 3600}),
        // No expiry at all, and one that is not a number.
        json!({"iss": ISSUER, "aud": "orders-api", "sub": "u1"}),
        json!({"iss": ISSUER, "aud": "orders-api", "sub": "u1", "exp": "never"}),
    ] {
        let token = bearer(&signer.token("k1", "ES256", claims));
        answers.push(
            plane
                .get("/jwt-aud/orders", &[("authorization", token.as_str())])
                .await,
        );
    }
    assert_eq!(answers[0].status, StatusCode::OK);
    let rejected = &answers[1..];
    assert!(
        rejected
            .iter()
            .all(|answer| answer.status == StatusCode::UNAUTHORIZED)
    );
    // One answer for every rejection: a caller learning *why* a token failed learns the shape of the
    // check, and can probe it.
    // Compared by `detail`: each problem also carries its own request id.
    let details: Vec<Value> = rejected
        .iter()
        .map(|answer| answer.json()["detail"].clone())
        .collect();
    assert!(details.windows(2).all(|pair| pair[0] == pair[1]));
    assert_eq!(to(&backend, "jwt-aud").len(), 1);
}

#[tokio::test]
async fn a_rotated_key_is_picked_up_without_a_restart_and_an_unknown_kid_refetches_once_per_cooldown()
 {
    let (plane, _backend, hooks) = estate(&[POLICIES]).await;
    let first = Signer::new();
    let second = Signer::new();
    *hooks.rotated.lock().unwrap() = first.jwks("k1");
    let claims = json!({"iss": ISSUER, "sub": "u1", "exp": now() + 600});

    let before = bearer(&first.token("k1", "ES256", claims.clone()));
    assert_eq!(
        plane
            .get("/jwt-rot/orders", &[("authorization", before.as_str())])
            .await
            .status,
        StatusCode::OK
    );
    let fetched = hooks.calls("/idp/jwks-rot");

    // The origin rotates its key. The fleet's cooldown is one second, and the test waits past it: a
    // shorter wait would be the hammering the cooldown exists to prevent.
    *hooks.rotated.lock().unwrap() = second.jwks("k2");
    tokio::time::sleep(Duration::from_millis(1100)).await;
    let rotated = bearer(&second.token("k2", "ES256", claims.clone()));
    assert_eq!(
        plane
            .get("/jwt-rot/orders", &[("authorization", rotated.as_str())])
            .await
            .status,
        StatusCode::OK
    );
    assert_eq!(hooks.calls("/idp/jwks-rot"), fetched + 1);

    // A burst of unknown kids inside one cooldown is one fetch, not one per request.
    let before_burst = hooks.calls("/idp/jwks-rot");
    let burst = (0..5).map(|index| {
        let token = bearer(&first.token(&format!("ghost-{index}"), "ES256", claims.clone()));
        let plane = &plane;
        async move {
            plane
                .get("/jwt-rot/orders", &[("authorization", token.as_str())])
                .await
        }
    });
    join_all(burst).await;
    assert!(hooks.calls("/idp/jwks-rot") <= before_burst + 1);
}

/// A `POST` to the scoped route with the given bearer header.
async fn scoped_post(plane: &Plane, authorization: &str) -> Answer {
    call(
        plane.address,
        "POST",
        &at("/jwt-scope/orders"),
        &[
            ("authorization", authorization),
            ("content-type", "application/json"),
        ],
        "{}",
    )
    .await
}

#[tokio::test]
async fn required_scopes_are_403_and_scope_map_is_checked_per_operation() {
    let (plane, backend, hooks) = estate(&[POLICIES]).await;
    let signer = Signer::new();
    *hooks.jwks.lock().unwrap() = signer.jwks("k1");
    let now = now();
    let token = |scope: &str| {
        bearer(&signer.token(
            "k1",
            "ES256",
            json!({"iss": ISSUER, "sub": "u1", "exp": now + 600, "scope": scope}),
        ))
    };
    let profile = token("profile");
    let read = token("orders.read");
    let both = token("orders.read orders.write");

    // Authenticated but not authorized: 403, not 401, because the credential was fine.
    assert_eq!(
        plane
            .get("/jwt-scope/orders", &[("authorization", profile.as_str())])
            .await
            .status,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        plane
            .get("/jwt-scope/orders", &[("authorization", read.as_str())])
            .await
            .status,
        StatusCode::OK
    );

    // The per-operation requirement binds on its operation only.
    assert_eq!(
        scoped_post(&plane, &read).await.status,
        StatusCode::FORBIDDEN
    );
    assert_eq!(scoped_post(&plane, &both).await.status, StatusCode::OK);
    assert_eq!(to(&backend, "jwt-scope").len(), 2);
}

#[tokio::test]
async fn an_introspected_token_is_admitted_and_its_answer_is_cached() {
    let (plane, _backend, hooks) = estate(&[POLICIES]).await;

    assert_eq!(
        plane
            .get("/introspect/orders", &[("authorization", "Bearer good")])
            .await
            .status,
        StatusCode::OK
    );
    assert_eq!(hooks.calls("/idp/introspect"), 1);

    // Cached: the TTL is what bounds revocation lag, and it is stated beside the field in the UI.
    for _ in 0..3 {
        assert_eq!(
            plane
                .get("/introspect/orders", &[("authorization", "Bearer good")])
                .await
                .status,
            StatusCode::OK
        );
    }
    assert_eq!(hooks.calls("/idp/introspect"), 1);

    assert_eq!(
        plane
            .get("/introspect/orders", &[("authorization", "Bearer bad")])
            .await
            .status,
        StatusCode::UNAUTHORIZED
    );
}

/// Review 2026-12-23 §M13: tokens nobody has seen cost their sender nothing, and each asks the provider. They
/// shared 32 slots with the signing keys, so a flood of them refused every caller whose keys were not cached.
#[tokio::test]
async fn a_flood_of_unknown_tokens_leaves_signing_keys_within_reach() {
    let (plane, _backend, hooks) = estate(&[POLICIES]).await;
    let signer = Signer::new();
    *hooks.jwks.lock().unwrap() = signer.jwks("k1");
    hooks.slow_introspection.store(true, Relaxed);
    let address = plane.address;
    let flood: Vec<_> = (0..64)
        .map(|n| {
            tokio::spawn(async move {
                let token = format!("Bearer unknown-{n}");
                call(
                    address,
                    "GET",
                    &at("/introspect/orders"),
                    &[("authorization", token.as_str())],
                    "",
                )
                .await
                .status
            })
        })
        .collect();
    // Every slot is taken: the endpoint has the first 32 and has answered none of them.
    eventually(async || hooks.calls("/idp/introspect") >= 32).await;

    let claims = json!({"iss": ISSUER, "sub": "u1", "exp": now() + 600});
    let valid = bearer(&signer.token("k1", "ES256", claims));
    assert_eq!(
        plane
            .get("/jwt/orders", &[("authorization", valid.as_str())])
            .await
            .status,
        StatusCode::OK
    );
    // Refused as unknown, or as not asked about when no slot was free.
    for answer in flood {
        let status = answer.await.unwrap();
        assert!([StatusCode::UNAUTHORIZED, StatusCode::SERVICE_UNAVAILABLE].contains(&status));
    }
}

#[tokio::test]
async fn an_unreachable_identity_provider_denies_rather_than_admits() {
    let (plane, backend, _) = estate(&[POLICIES]).await;
    let answer = plane
        .get(
            "/introspect-dead/orders",
            &[("authorization", "Bearer anything")],
        )
        .await;
    // Fail closed: an IdP being down is not a reason to admit a token nobody verified.
    assert!([StatusCode::UNAUTHORIZED, StatusCode::SERVICE_UNAVAILABLE].contains(&answer.status));
    assert!(to(&backend, "introspect-dead").is_empty());
}

#[tokio::test]
async fn the_certificate_is_read_from_a_trusted_proxy_and_only_from_a_trusted_peer() {
    let hooks = Arc::new(Hooks::default());
    let backend = origin(&hooks).await;
    let mut plane = plane_configured(&[POLICIES], backend.addr, |gateway| {
        gateway.trusted_proxies = vec!["10.0.0.0/8".parse().unwrap()];
    })
    .await;
    assert!(plane.poll().await.unwrap());
    let proxy = listen_as(plane.gateway.clone(), "10.1.2.3".parse().unwrap()).await;
    let elsewhere = listen_as(plane.gateway.clone(), "203.0.113.9".parse().unwrap()).await;

    let proxied = |dn: &'static str, issuer: &'static str, verify: &'static str| {
        [
            ("x-client-cert-subject-dn", dn),
            ("x-client-cert-issuer-dn", issuer),
            ("x-client-cert-verify", verify),
        ]
    };
    let good = proxied("CN=SAFMEC9, O=Skoda", "CN=VW Internal CA", "SUCCESS");
    assert_eq!(
        from_peer(proxy, "/mtls/orders", &good).await.status,
        StatusCode::OK
    );
    // The same headers from an untrusted peer are a claim, not evidence.
    assert_eq!(
        from_peer(elsewhere, "/mtls/orders", &good).await.status,
        StatusCode::UNAUTHORIZED
    );
    // The proxy's own verdict has to say it verified the certificate.
    let unverified = proxied("CN=SAFMEC9, O=Skoda", "CN=VW Internal CA", "FAILED");
    assert_eq!(
        from_peer(proxy, "/mtls/orders", &unverified).await.status,
        StatusCode::UNAUTHORIZED
    );
    // A subject and an issuer outside the allowlist: 403, because a verified certificate was presented.
    let stranger = proxied("CN=SOMEONE", "CN=VW Internal CA", "SUCCESS");
    assert_eq!(
        from_peer(proxy, "/mtls/orders", &stranger).await.status,
        StatusCode::FORBIDDEN
    );
    let other_ca = proxied("CN=SAFMEC9, O=Skoda", "CN=Other CA", "SUCCESS");
    assert_eq!(
        from_peer(proxy, "/mtls/orders", &other_ca).await.status,
        StatusCode::FORBIDDEN
    );
}

#[tokio::test]
async fn an_mtls_route_is_refused_without_a_trust_boundary() {
    // A DN header accepted from anywhere is an authorization bypass, so the route does not compile
    // unless a proxy or a direct TLS client CA stands in front of it.
    let snapshot = compile(vec![route_with_policy(
        echo_backend().await,
        "/mtls",
        "rest",
        json!({"auth.mtls": {"allowedSubjectCns": ["SAFMEC9"], "acknowledgeCnOnly": true}}),
    )])
    .await;
    assert_eq!(
        refusal(&snapshot, "/mtls"),
        Some("client mTLS requires a trusted proxy or a direct TLS client CA")
    );
}

#[tokio::test]
async fn ip_allow_reads_the_effective_client_address_not_the_proxys() {
    let hooks = Arc::new(Hooks::default());
    let backend = origin(&hooks).await;
    let mut plane = plane_configured(&[POLICIES], backend.addr, |gateway| {
        gateway.trusted_proxies = vec!["10.9.0.0/16".parse().unwrap()];
    })
    .await;
    assert!(plane.poll().await.unwrap());
    let direct = listen_as(plane.gateway.clone(), "10.1.2.3".parse().unwrap()).await;
    let outside = listen_as(plane.gateway.clone(), "203.0.113.9".parse().unwrap()).await;
    let proxy = listen_as(plane.gateway.clone(), "10.9.0.1".parse().unwrap()).await;

    assert_eq!(
        from_peer(direct, "/allow/orders", &[]).await.status,
        StatusCode::OK
    );
    assert_eq!(
        from_peer(outside, "/allow/orders", &[]).await.status,
        StatusCode::FORBIDDEN
    );
    // Behind a proxy every request would otherwise appear to come from the proxy, and the allowlist
    // would admit everyone or nobody.
    assert_eq!(
        from_peer(proxy, "/allow/orders", &[("x-forwarded-for", "10.1.2.3")])
            .await
            .status,
        StatusCode::OK
    );
    assert_eq!(
        from_peer(
            proxy,
            "/allow/orders",
            &[("x-forwarded-for", "203.0.113.9")]
        )
        .await
        .status,
        StatusCode::FORBIDDEN
    );
}

#[tokio::test]
async fn a_preflight_is_answered_by_the_gateway_and_never_reaches_the_backend() {
    let (plane, backend, _) = estate(&[POLICIES]).await;
    let preflight = call(
        plane.address,
        "OPTIONS",
        &at("/cors/orders"),
        &[
            ("origin", "https://app.test"),
            ("access-control-request-method", "GET"),
            ("access-control-request-headers", "x-api-key"),
        ],
        "",
    )
    .await;
    assert_eq!(preflight.status, StatusCode::NO_CONTENT);
    assert_eq!(
        preflight.header("access-control-allow-origin"),
        Some("https://app.test")
    );
    assert_eq!(preflight.header("access-control-max-age"), Some("600"));
    assert!(to(&backend, "cors").is_empty());

    let foreign = call(
        plane.address,
        "OPTIONS",
        &at("/cors/orders"),
        &[
            ("origin", "https://evil.test"),
            ("access-control-request-method", "GET"),
        ],
        "",
    )
    .await;
    assert!(foreign.header("access-control-allow-origin").is_none());
}

#[tokio::test]
async fn cors_headers_ride_on_a_rejection_and_on_the_real_response() {
    let (plane, _backend, _) = estate(&[POLICIES]).await;
    let rejected = plane
        .get("/cors-auth/orders", &[("origin", "https://app.test")])
        .await;
    assert_eq!(rejected.status, StatusCode::UNAUTHORIZED);
    // Without this a browser sees a network error instead of the 401, and the developer spends an
    // afternoon on the wrong problem.
    assert_eq!(
        rejected.header("access-control-allow-origin"),
        Some("https://app.test")
    );

    let basic = format!("Basic {}", STANDARD.encode("a:x"));
    let ok = plane
        .get(
            "/cors-auth/orders",
            &[
                ("origin", "https://app.test"),
                ("authorization", basic.as_str()),
            ],
        )
        .await;
    assert_eq!(ok.status, StatusCode::OK);
    assert_eq!(
        ok.header("access-control-allow-origin"),
        Some("https://app.test")
    );
    assert!(
        ok.header("access-control-expose-headers")
            .is_some_and(|value| value.contains("x-request-id"))
    );
}

#[tokio::test]
async fn bodyless_204_205_and_304_are_preserved_even_with_caching_on() {
    let (plane, _backend, _) = estate(&[POLICIES]).await;
    for (name, status) in [
        ("cache204", StatusCode::NO_CONTENT),
        ("cache205", StatusCode::RESET_CONTENT),
        ("cache304", StatusCode::NOT_MODIFIED),
    ] {
        for attempt in 0..2 {
            let answer = plane.get(&format!("/{name}/orders"), &[]).await;
            assert_eq!(answer.status, status, "{name} attempt {attempt}");
            assert!(answer.body.is_empty());
            if attempt == 1 && status.as_u16() < 300 {
                assert_eq!(answer.header("x-cache"), Some("hit"));
            }
        }
    }
}

#[tokio::test]
async fn a_miss_too_large_to_inspect_streams_whole_and_is_not_stored() {
    let (plane, backend, _) = estate(&[POLICIES]).await;
    let payload = "0123456789abcdef".repeat(96 * 1024);
    for _ in 0..2 {
        let answer = plane.get("/cache-capped/orders", &[]).await;
        assert_eq!(answer.status, StatusCode::OK);
        assert_eq!(answer.body.as_ref(), payload.as_bytes());
    }
    // Nothing was stored: the second request went to the origin too.
    assert_eq!(to(&backend, "cache-capped").len(), 2);
}

#[tokio::test]
async fn a_miss_too_large_to_inspect_is_counted_as_a_sample_drop() {
    let (plane, _backend, _) = estate(&[POLICIES]).await;
    let payload = "0123456789abcdef".repeat(96 * 1024);
    assert_eq!(
        plane.get("/cache-capped/orders", &[]).await.body.as_ref(),
        payload.as_bytes()
    );
    assert_eq!(plane.gateway.warning.dropped.load(Relaxed), 1);
}

#[tokio::test]
async fn an_incomplete_body_under_inspection_is_502_when_cut_and_504_when_stalled_and_never_cached()
{
    let (plane, backend, _) = estate(&[POLICIES]).await;
    assert_eq!(
        plane.get("/cache-cut/orders", &[]).await.status,
        StatusCode::BAD_GATEWAY
    );
    assert_eq!(
        plane.get("/cache-stall/orders", &[]).await.status,
        StatusCode::GATEWAY_TIMEOUT
    );
    // Neither was stored: a repeat reaches the origin again.
    plane.get("/cache-cut/orders", &[]).await;
    assert_eq!(to(&backend, "cache-cut").len(), 2);
    assert_eq!(to(&backend, "cache-stall").len(), 1);
}

#[tokio::test]
async fn a_hit_is_served_without_the_backend_and_only_safe_methods_are_stored() {
    let (plane, backend, _) = estate(&[POLICIES]).await;
    assert_eq!(
        plane.get("/cache-hits/orders", &[]).await.json(),
        json!({"n": 1})
    );
    let ledger = &plane.gateway.telemetry.usage;
    let first = ledger.report();
    ledger.acknowledge(Some(1), None);
    assert_eq!(
        plane.get("/cache-hits/orders", &[]).await.json(),
        json!({"n": 1})
    );
    assert_eq!(to(&backend, "cache-hits").len(), 1);
    assert_eq!(ledger.report()["calls"], first["calls"]);
    assert_eq!(first["calls"].as_array().unwrap().len(), 1);

    // A POST is neither served from the cache nor stored in it.
    let post = call(
        plane.address,
        "POST",
        &at("/cache-hits/orders"),
        &[("content-type", "application/json")],
        "{}",
    )
    .await;
    assert_eq!(post.status, StatusCode::OK);
    assert_eq!(to(&backend, "cache-hits").len(), 2);
}

/// The body budget is for bodies on their way through. A stored answer that kept its share held it for as
/// long as the entry lived, and one without a declared length kept the whole inspection cap: 512 of them
/// were the default budget, and every blocking validation after that was refused (soak, 2026-12-27).
#[tokio::test]
async fn a_stored_answer_holds_none_of_the_body_budget() {
    let (plane, backend, _) = estate(&[POLICIES]).await;
    for path in ["/cache-hits/orders", "/cache-hits/orders?chunked"] {
        let first = plane.get(path, &[]).await;
        assert_eq!(first.header("x-cache"), Some("miss"), "{path}");
        let again = plane.get(path, &[]).await;
        assert_eq!(again.header("x-cache"), Some("hit"), "{path}");
        assert_eq!(again.body, first.body, "{path}");
    }
    assert_eq!(to(&backend, "cache-hits").len(), 2);
    // The last body's share goes when the connection has written it, a moment after the caller has it.
    for _ in 0..100 {
        if plane.gateway.bytes.used() == 0 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert_eq!(plane.gateway.bytes.used(), 0);
}

/// An answer without a declared length is admitted for the most it may be, and keeps what it turned out to be.
#[tokio::test]
async fn an_inspected_answer_of_unknown_length_keeps_only_its_own_size() {
    let (plane, _backend, _) = estate(&[POLICIES]).await;
    let cache = cache::Cache::new(10, 1 << 20);
    let rule = cache::CacheRule::compile(&json!({"ttlSec": 60})).unwrap();
    let request = Request::builder().uri("http://gateway/x").body(()).unwrap();
    let key = rule.key("x", &request, None, None).unwrap();
    let answer = streamed(stream::iter(vec![Ok::<_, BoxError>(Frame::data(
        Bytes::from_static(b"thirteen here"),
    ))]));
    let answer = plane
        .gateway
        .cache_response(answer, &cache, &rule, key, 1 << 20, 2 << 20)
        .await
        .unwrap_or_else(|_| panic!("the answer fits"));
    assert!((13..=64).contains(&plane.gateway.bytes.used()));
    drop(answer);
    assert_eq!(plane.gateway.bytes.used(), 0);
    assert_eq!(cache.stats()["entries"], 1);
}

#[tokio::test]
async fn vary_splits_the_key_and_downstream_shaping_is_what_the_client_is_told() {
    let (plane, _backend, _) = estate(&[POLICIES]).await;
    let en = plane
        .get("/cache-vary/orders", &[("accept-language", "en")])
        .await;
    assert_eq!(en.json(), json!({"n": 1}));
    assert_eq!(
        en.header("cache-control"),
        Some("private, max-age=60, must-revalidate")
    );

    let de = plane
        .get("/cache-vary/orders", &[("accept-language", "de")])
        .await;
    assert_eq!(de.json(), json!({"n": 2}));
    let en_again = plane
        .get("/cache-vary/orders", &[("accept-language", "en")])
        .await;
    assert_eq!(en_again.json(), json!({"n": 1}));
}

#[tokio::test]
async fn a_policy_change_empties_the_response_cache() {
    let hooks = Arc::new(Hooks::default());
    let backend = origin(&hooks).await;
    let mut plane = plane_for(&[POLICIES, PHASE1], backend.addr).await;
    assert!(plane.poll().await.unwrap());
    assert_eq!(
        plane.get("/cache-reset/orders", &[]).await.json(),
        json!({"n": 1})
    );
    assert_eq!(
        plane.get("/cache-reset/orders", &[]).await.json(),
        json!({"n": 1})
    );

    // The next document changes the route's headers, so its digest is new and the cache is empty.
    plane.fake.serve(1);
    assert!(plane.poll().await.unwrap());
    let after = plane.get("/cache-reset/orders", &[]).await;
    assert_eq!(after.json(), json!({"n": 2}));
    assert_eq!(after.header("x-rev"), Some("2"));
}

#[tokio::test]
async fn a_compressed_body_is_forwarded_in_the_encoding_the_origin_chose_with_its_vary() {
    let (plane, backend, _) = estate(&[POLICIES]).await;
    let answer = plane
        .get("/gzip/orders", &[("accept-encoding", "gzip")])
        .await;
    assert_eq!(answer.status, StatusCode::OK);

    // The caller's own negotiation reached the origin.
    assert!(
        to(&backend, "gzip")
            .last()
            .and_then(|seen| seen.header("accept-encoding"))
            .is_some_and(|value| value.contains("gzip"))
    );
    // The caller receives the bytes the origin produced, still compressed, with framing that
    // describes them, and a `Vary` so no intermediary hands the body to a caller that never asked.
    assert_eq!(answer.header("content-encoding"), Some("gzip"));
    assert!(answer.body.len() < payload().len());
    assert_eq!(
        answer
            .header("content-length")
            .and_then(|value| value.parse::<usize>().ok()),
        Some(answer.body.len())
    );
    assert_eq!(gunzip(&answer.body), payload().as_bytes());
}

/// The `Vary` half of a carried-through encoding (openspec data-plane-gateway, "Carry a compressed
/// response through untouched"; the backend headers rule adds it).
#[tokio::test]
async fn a_compressed_body_carries_accept_encoding_in_vary() {
    let (plane, _backend, _) = estate(&[POLICIES]).await;
    let answer = plane
        .get("/gzip/orders", &[("accept-encoding", "gzip")])
        .await;
    assert!(
        answer
            .header("vary")
            .is_some_and(|value| value.to_ascii_lowercase().contains("accept-encoding"))
    );
}

#[tokio::test]
async fn a_caller_that_negotiated_nothing_is_answered_decoded() {
    let (plane, _backend, _) = estate(&[POLICIES]).await;
    let answer = plane.get("/gzip/orders", &[]).await;
    assert_eq!(answer.status, StatusCode::OK);
    assert!(answer.header("content-encoding").is_none());
    assert_eq!(text(&answer), payload());
}

#[tokio::test]
async fn a_route_whose_response_the_gateway_reads_asks_the_origin_for_identity() {
    let (plane, backend, _) = estate(&[POLICIES]).await;
    let answer = plane
        .get("/gzip-cache/orders", &[("accept-encoding", "gzip")])
        .await;
    assert_eq!(answer.status, StatusCode::OK);
    // `identity`, not absent: deleting the header lets the runtime supply one of its own, and the
    // origin would compress a body the gateway then has to expand in order to store it.
    assert_eq!(
        to(&backend, "gzip-cache")[0].header("accept-encoding"),
        Some("identity")
    );
    assert!(answer.header("content-encoding").is_none());
    assert_eq!(text(&answer), payload());
}

#[tokio::test]
async fn request_headers_are_removed_set_appended_and_skipped_in_that_order() {
    let (plane, backend, _) = estate(&[POLICIES]).await;
    let key = fixture_key("headers");
    let answer = plane
        .get(
            "/headers/orders",
            &[
                ("X-Api-Key", key.as_str()),
                ("x-noisy", "drop-me"),
                ("x-default", "already-here"),
            ],
        )
        .await;
    assert_eq!(answer.status, StatusCode::OK);
    let seen = &to(&backend, "headers")[0];
    assert!(seen.header("x-noisy").is_none());
    assert!(
        seen.header("x-subscription")
            .is_some_and(|value| value.contains("->"))
    );
    assert_eq!(seen.header("x-trace"), Some("gw"));
    // `skip` means "only if absent", which is what makes it different from `set`.
    assert_eq!(seen.header("x-default"), Some("already-here"));
}

#[tokio::test]
async fn response_headers_are_shaped_on_the_way_out() {
    let (plane, _backend, _) = estate(&[POLICIES]).await;
    let answer = plane.get("/resp-headers/orders", &[]).await;
    assert_eq!(answer.header("x-served-by"), Some("gw"));
    assert!(answer.header("x-internal").is_none());
}

#[tokio::test]
async fn rewrite_strips_the_base_path_templates_the_path_and_shapes_the_query() {
    let (plane, backend, _) = estate(&[POLICIES]).await;
    let answer = plane
        .get("/rewrite/orders/ord_7?debug=1&keep=yes", &[])
        .await;
    assert_eq!(answer.status, StatusCode::OK);
    let seen = &to(&backend, "rewrite")[0];
    assert_eq!(path_of(seen), "/rewrite/v2/orders/ord_7");
    assert!(query_of(seen).contains("source=gateway"));
    assert!(query_of(seen).contains("keep=yes"));
    assert!(!query_of(seen).contains("debug"));
}

#[tokio::test]
async fn with_no_rewrite_unit_at_all_the_base_path_still_comes_off() {
    let (plane, backend, _) = estate(&[POLICIES]).await;
    assert_eq!(
        plane.get("/no-rewrite/orders", &[]).await.status,
        StatusCode::OK
    );
    assert_eq!(
        path_of(&to(&backend, "no-rewrite")[0]),
        "/no-rewrite/orders"
    );
}

#[tokio::test]
async fn a_path_the_definition_does_not_declare_is_refused_not_proxied() {
    let (plane, backend, _) = estate(&[POLICIES]).await;
    // `/orders` is declared; `/order` and `/orders/x/y` are not, and neither is DELETE on it.
    let undeclared = plane.get("/declared/order", &[]).await;
    assert_eq!(undeclared.status, StatusCode::NOT_FOUND);
    assert_eq!(
        plane
            .get("/declared/orders/ord_1/history", &[])
            .await
            .status,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        call(plane.address, "DELETE", &at("/declared/orders"), &[], "")
            .await
            .status,
        StatusCode::NOT_FOUND
    );
    // Nothing reached the origin: the refusal is the gateway's, before the proxy step.
    assert!(to(&backend, "declared").is_empty());
}

/// The refusal's wording, as the qualification contract words it: the method and the
/// path the caller sent, "is not an operation this API declares". Every protocol says it, with its own
/// subject: a path, a JSON-RPC selector, a SOAP body element.
#[tokio::test]
async fn a_path_the_definition_does_not_declare_is_refused_with_its_sentence() {
    let (plane, _backend, _) = estate(&[POLICIES]).await;
    let undeclared = plane.get("/declared/order", &[]).await;
    assert!(text(&undeclared).contains("is not an operation this API declares"));
}

#[tokio::test]
async fn strip_base_path_false_forwards_the_published_path() {
    let (plane, backend, _) = estate(&[POLICIES]).await;
    assert_eq!(
        plane.get("/nostrip/orders", &[]).await.status,
        StatusCode::OK
    );
    assert_eq!(
        path_of(&to(&backend, "nostrip")[0]),
        "/nostrip/it/solution/nostrip/orders"
    );
}

#[tokio::test]
async fn each_precondition_has_one_meaning_and_its_deny_is_the_owners() {
    let (plane, backend, _) = estate(&[POLICIES]).await;
    let gate = "open-sesame";
    assert_eq!(
        plane
            .get(
                "/checks/orders?mode=live",
                &[("x-tenant", "skoda"), ("x-gate", gate)]
            )
            .await
            .status,
        StatusCode::OK
    );

    let no_tenant = plane
        .get("/checks/orders?mode=live", &[("x-gate", gate)])
        .await;
    assert_eq!(no_tenant.status, StatusCode::PRECONDITION_REQUIRED);
    assert!(text(&no_tenant).contains("tenant slug"));

    assert_eq!(
        plane
            .get(
                "/checks/orders?mode=test",
                &[("x-tenant", "skoda"), ("x-gate", gate)]
            )
            .await
            .status,
        StatusCode::CONFLICT
    );
    // Every occurrence is held to the check: the origin is sent all of them and may read any.
    for query in [
        "mode=live&mode=test",
        "mode=test&mode=live",
        "mode=live&m%6Fde=test",
    ] {
        assert_eq!(
            plane
                .get(
                    &format!("/checks/orders?{query}"),
                    &[("x-tenant", "skoda"), ("x-gate", gate)]
                )
                .await
                .status,
            StatusCode::CONFLICT,
            "{query}"
        );
    }
    assert_eq!(
        plane
            .get(
                "/checks/orders?mode=live",
                &[("x-tenant", "skoda"), ("x-gate", "guess")]
            )
            .await
            .status,
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(to(&backend, "checks").len(), 1);
}

#[tokio::test]
async fn require_operation_restricts_which_methods_the_route_serves_at_all() {
    let (plane, backend, _) = estate(&[POLICIES]).await;
    assert_eq!(
        plane.get("/readonly/orders", &[]).await.status,
        StatusCode::OK
    );
    let post = call(
        plane.address,
        "POST",
        &at("/readonly/orders"),
        &[("content-type", "application/json")],
        "{}",
    )
    .await;
    assert_eq!(post.status, StatusCode::METHOD_NOT_ALLOWED);
    assert_eq!(to(&backend, "readonly").len(), 1);
}

#[tokio::test]
async fn basic_and_api_key_are_applied_to_the_outbound_request_only() {
    let (plane, backend, _) = estate(&[POLICIES]).await;
    assert_eq!(
        plane.get("/ba-basic/orders", &[]).await.status,
        StatusCode::OK
    );
    let basic = format!("Basic {}", STANDARD.encode("svc:hunter2"));
    assert_eq!(
        to(&backend, "ba-basic")[0].header("authorization"),
        Some(basic.as_str())
    );

    assert_eq!(
        plane.get("/ba-key/orders", &[]).await.status,
        StatusCode::OK
    );
    assert_eq!(
        to(&backend, "ba-key")[0].header("x-backend-key"),
        Some("k-123")
    );
}

#[tokio::test]
async fn oauth2_fetches_once_for_many_concurrent_requests_and_refetches_after_a_401() {
    let (plane, backend, hooks) = estate(&[POLICIES]).await;

    // A popular API restarting would otherwise stampede the token endpoint.
    let burst = (0..6).map(|_| plane.get("/ba-oauth/orders", &[]));
    for answer in join_all(burst).await {
        assert_eq!(answer.status, StatusCode::OK);
    }
    assert_eq!(hooks.calls("/idp/token"), 1);
    assert_eq!(
        to(&backend, "ba-oauth")
            .last()
            .unwrap()
            .header("authorization"),
        Some("Bearer t-1")
    );

    // A 401 from the origin means the token this gateway holds is stale, so it is dropped: otherwise
    // every request until expiry would fail with a token nobody can refresh.
    hooks.reject_oauth.store(true, Relaxed);
    assert_eq!(
        plane.get("/ba-oauth/orders", &[]).await.status,
        StatusCode::UNAUTHORIZED
    );
    hooks.reject_oauth.store(false, Relaxed);
    assert_eq!(
        plane.get("/ba-oauth/orders", &[]).await.status,
        StatusCode::OK
    );
    assert_eq!(hooks.calls("/idp/token"), 2);
    assert_eq!(
        to(&backend, "ba-oauth")
            .last()
            .unwrap()
            .header("authorization"),
        Some("Bearer t-2")
    );
}

#[tokio::test]
async fn a_token_endpoint_that_is_down_fails_the_request_closed() {
    let (plane, backend, _) = estate(&[POLICIES]).await;
    let answer = plane.get("/ba-dead/orders", &[]).await;
    // Never "send it without the credential and see": the origin would reject it anyway, and a 5xx
    // that says the gateway could not authenticate is a better diagnosis.
    assert!(answer.status.as_u16() >= 500);
    assert!(to(&backend, "ba-dead").is_empty());
}

/// The fixture's application key is base64 of "s3cr3t-key" (`czNjcjN0LWtleQ==`), the form the control
/// plane writes (validateIntegrations, shared/base64.ts), and the gateway decodes it before it signs. The
/// key itself, in either spelling, never travels.
#[tokio::test]
async fn hmac_sa_key_lite_signs_the_outbound_request() {
    let (plane, backend, _) = estate(&[POLICIES]).await;
    assert_eq!(
        plane.get("/ba-hmac/orders", &[]).await.status,
        StatusCode::OK
    );
    let seen = &to(&backend, "ba-hmac")[0];
    // The signature is over the request, so the date and the authorization both travel.
    assert!(
        seen.header("authorization")
            .or_else(|| seen.header("x-sa-signature"))
            .is_some_and(|value| !value.is_empty())
    );
    let everything = format!("{:?}", seen.headers);
    assert!(everything.contains("APP123"));
    assert!(!everything.contains("s3cr3t-key"));
    assert!(!everything.contains("czNjcjN0LWtleQ"));
}

/// Rust's refusal of a signing key that is not base64. The control plane will not write one: the
/// operator's `sharedSecrets` value is checked at startup, and an application's HMAC key at write
/// (validateIntegrations, credentials). A document that carries the plain text anyway is refused at
/// compile (data-plane backend_auth.rs, "invalid backend signing key"), so the route answers 503
/// and its origin is never reached. The gateway never signs a lenient decode.
#[tokio::test]
async fn a_backend_signing_key_that_is_not_base64_is_refused_and_the_origin_is_never_called() {
    let hooks = Arc::new(Hooks::default());
    let backend = origin(&hooks).await;
    let mut plane = mutated_plane(POLICIES, backend.addr, |document| {
        document["references"]["hmacSchemes"]["safmec"]["appKey"] = json!("s3cr3t-key");
    })
    .await;
    assert!(plane.poll().await.unwrap());
    assert_eq!(
        plane.get("/ba-hmac/orders", &[]).await.status,
        StatusCode::SERVICE_UNAVAILABLE
    );
    assert!(to(&backend, "ba-hmac").is_empty());
}

#[tokio::test]
async fn an_operation_override_binds_only_its_own_operation_and_only_overridable_units() {
    let (plane, _backend, _) = estate(&[POLICIES]).await;
    let key = fixture_key("ops");
    let headers = [("X-Api-Key", key.as_str())];
    assert_eq!(
        plane.get("/ops/orders", &headers).await.status,
        StatusCode::OK
    );
    // The operation's own limit is one call a minute; the route's is fifty.
    assert_eq!(
        plane.get("/ops/orders", &headers).await.status,
        StatusCode::TOO_MANY_REQUESTS
    );
    let post = call(
        plane.address,
        "POST",
        &at("/ops/orders"),
        &[
            ("X-Api-Key", key.as_str()),
            ("content-type", "application/json"),
        ],
        "{}",
    )
    .await;
    assert_eq!(post.status, StatusCode::OK);
    assert_eq!(
        plane.get("/ops/orders/ord_1", &headers).await.status,
        StatusCode::OK
    );
}

#[tokio::test]
async fn soap_to_json_turns_the_body_into_json_and_the_envelope_does_not_travel() {
    let (plane, _backend, _) = estate(&[POLICIES]).await;
    let key = fixture_key("soap");
    let answer = call(
        plane.address,
        "POST",
        &at("/soap"),
        &[
            ("content-type", "text/xml; charset=utf-8"),
            ("x-api-key", key.as_str()),
            ("soapaction", r#""urn:apim:petstore:GetPet""#),
        ],
        r#"<?xml version="1.0"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body><tns:GetPetRequest xmlns:tns="urn:apim:petstore"><tns:petId>1</tns:petId></tns:GetPetRequest></s:Body></s:Envelope>"#,
    )
    .await;
    assert_eq!(answer.status, StatusCode::OK);
    assert!(
        answer
            .header("content-type")
            .is_some_and(|value| value.contains("application/json"))
    );
    // Every value is a string: `007` survives a round trip, a guess does not.
    assert_eq!(
        answer.json(),
        json!({"petId": "1", "name": "doggie", "status": "available"})
    );
}

#[tokio::test]
async fn a_produce_is_a_v3_produce_and_the_proxys_answer_comes_back_unchanged() {
    let (plane, backend, _) = estate(&[POLICIES]).await;
    let answer = produce(
        &plane,
        "kafka",
        "/topics/orders?trace=1",
        "application/json",
        r#"{"id":"ord_1","total":3}"#,
    )
    .await;
    assert_eq!(answer.status, StatusCode::OK);
    assert_eq!(answer.header("x-proxy"), Some("confluent"));
    assert_eq!(
        answer.json(),
        serde_json::from_str::<Value>(PROXY_ANSWER).unwrap()
    );

    let seen = &to(&backend, "kafka")[0];
    assert_eq!(seen.method, "POST");
    // The origin's own `/kafka` stays; the base path and `/topics/orders` do not.
    assert_eq!(path_of(seen), "/kafka/v3/clusters/c1/topics/orders/records");
    assert_eq!(seen.header("content-type"), Some("application/json"));
    assert_eq!(
        String::from_utf8_lossy(&seen.body),
        r#"{"value":{"type":"JSON","data":{"id":"ord_1","total":3}}}"#
    );
}

#[tokio::test]
async fn a_json_subtype_is_sent_to_the_proxy_as_plain_json() {
    let (plane, backend, _) = estate(&[POLICIES]).await;
    let answer = produce(
        &plane,
        "kafka",
        "/topics/orders",
        "application/vnd.orders+json",
        r#"{"id":"x"}"#,
    )
    .await;
    assert_eq!(answer.status, StatusCode::OK);
    let seen = &to(&backend, "kafka")[0];
    assert_eq!(path_of(seen), "/kafka/v3/clusters/c1/topics/orders/records");
    // The caller's subtype described the caller's document, not the envelope.
    assert_eq!(seen.header("content-type"), Some("application/json"));
}

#[tokio::test]
async fn a_topic_outside_the_kafka_name_pattern_is_refused_before_the_proxy() {
    // `a b` is not a Kafka topic name: Kafka's own rule (config.rs `kafka_name`) refuses the space, so the
    // gateway refuses it before the proxy is called. The platform's pattern refuses it too.
    let (plane, backend, _) = estate(&[POLICIES]).await;
    let answer = produce(
        &plane,
        "kafka",
        "/topics/a%20b",
        "application/json",
        r#"{"id":"x"}"#,
    )
    .await;
    assert_eq!(answer.status, StatusCode::BAD_REQUEST);
    assert!(to(&backend, "kafka").is_empty());
}

/// The gateway's rule is Kafka's own (config.rs `kafka_name`: 1 to 249 characters of letters, digits,
/// `.`, `_` and `-`, and not `.` or `..`), which is wider than the platform's topic pattern
/// (shared/kafka.ts `TOPIC_NAME_PATTERN`, which must start with a letter or digit). Every name the
/// platform can create is therefore one the gateway forwards; a name Kafka allows that the platform
/// would not create is forwarded too, and the proxy decides it.
#[tokio::test]
async fn a_topic_name_kafka_allows_is_forwarded_even_outside_the_platforms_pattern() {
    let (plane, backend, _) = estate(&[POLICIES]).await;
    let answer = produce(
        &plane,
        "kafka",
        "/topics/_ops",
        "application/json",
        r#"{"id":"x"}"#,
    )
    .await;
    assert_eq!(answer.status, StatusCode::OK);
    let seen = &to(&backend, "kafka")[0];
    assert_eq!(path_of(seen), "/kafka/v3/clusters/c1/topics/_ops/records");
}

#[tokio::test]
async fn request_validation_still_judges_the_callers_body_before_it_is_wrapped() {
    let (plane, backend, _) = estate(&[POLICIES]).await;
    let answer = produce(
        &plane,
        "kafka",
        "/topics/orders",
        "application/json",
        r#"{"total":3}"#,
    )
    .await;
    assert_eq!(answer.status, StatusCode::BAD_REQUEST);
    assert!(to(&backend, "kafka").is_empty());
}

#[tokio::test]
async fn a_body_that_is_not_json_is_415_and_one_that_does_not_parse_is_400() {
    // The route's content-type allowlist is widened and schema validation is off in this estate, so
    // the refusal is the unit's own rather than the definition's (which declares only JSON).
    let (plane, backend, _) = estate(&[POLICIES]).await;
    let text_body = produce(
        &plane,
        "kafka-text",
        "/topics/orders",
        "text/plain",
        "hello",
    )
    .await;
    assert_eq!(text_body.status, StatusCode::UNSUPPORTED_MEDIA_TYPE);
    assert!(
        text_body
            .header("content-type")
            .is_some_and(|value| value.contains("application/problem+json"))
    );
    let malformed = produce(
        &plane,
        "kafka-text",
        "/topics/orders",
        "application/json",
        r#"{"id":"#,
    )
    .await;
    assert_eq!(malformed.status, StatusCode::BAD_REQUEST);

    let empty = produce(
        &plane,
        "kafka-text",
        "/topics/orders",
        "application/json",
        "",
    )
    .await;
    assert_eq!(empty.status, StatusCode::BAD_REQUEST);

    assert!(to(&backend, "kafka-text").is_empty());
}

/// The 415's detail names what the route accepts. The sentence says "accepts application/json"
/// (the qualification contract); Rust answers a bare title (data-plane/src/main.rs:1558-1561).
#[tokio::test]
async fn a_kafka_refusal_names_what_it_wants() {
    let (plane, _backend, _) = estate(&[POLICIES]).await;
    let text_body = produce(
        &plane,
        "kafka-text",
        "/topics/orders",
        "text/plain",
        "hello",
    )
    .await;
    assert_eq!(text_body.status, StatusCode::UNSUPPORTED_MEDIA_TYPE);
    assert!(text(&text_body).contains("accepts application/json"));
    let empty = produce(
        &plane,
        "kafka-text",
        "/topics/orders",
        "application/json",
        "",
    )
    .await;
    assert!(text(&empty).contains("not acceptable JSON"));
}

/// An operation with no `{topic}` has nowhere to write its record. The control plane refuses that shape at
/// write (api-policy-controls, "The route's contract has no topic"), so this is the gateway's own refusal
/// of a document that carries it anyway: the operation is not served (data-plane config.rs, a
/// `kafkaProduce` operation must be a POST with a topic parameter), the route answers 503 rather than
/// blaming the caller, and nothing reaches the proxy. The gateway answers 500 route-misconfigured for the same
/// document; the control plane now never writes it, so that answer is no longer a state a gateway reaches.
#[tokio::test]
async fn an_operation_with_no_topic_is_refused_by_the_gateway_and_never_reaches_the_proxy() {
    let hooks = Arc::new(Hooks::default());
    let backend = origin(&hooks).await;
    // The contract the control plane would refuse at write: a second operation with nowhere to take its
    // topic from, added to the kafka route beside its produce.
    let mut plane = mutated_plane(POLICIES, backend.addr, |document| {
        for route in document["routes"].as_array_mut().unwrap() {
            if !route["basePath"]
                .as_str()
                .is_some_and(|base| base.ends_with("/kafka"))
            {
                continue;
            }
            route["operations"].as_array_mut().unwrap().push(json!({
                "id": "produceSomewhere",
                "method": "POST",
                "schemaState": "ok",
                "template": "/events",
            }));
        }
    })
    .await;
    assert!(plane.poll().await.unwrap());
    let answer = produce(
        &plane,
        "kafka",
        "/events",
        "application/json",
        r#"{"id":"x"}"#,
    )
    .await;
    assert_eq!(answer.status, StatusCode::SERVICE_UNAVAILABLE);
    assert!(to(&backend, "kafka").is_empty());
}
// ------------------------------------------------ parity: refusal wording (inbound path)

/// The `detail` of a problem answer. The sentences are the operator-facing contract, so the tests read
/// the field rather than match a JSON-escaped substring.
fn detail_of(answer: &Answer) -> String {
    serde_json::from_str::<Value>(&text(answer))
        .ok()
        .and_then(|body| body["detail"].as_str().map(str::to_owned))
        .unwrap_or_default()
}

/// `verifyBasic`: a missing Basic header and a wrong secret are two sentences, and both carry
/// the challenge.
#[tokio::test]
async fn basic_refusals_have_the_gateway_sentences() {
    let (plane, _backend, _) = estate(&[POLICIES]).await;
    let anonymous = plane.get("/basic/orders", &[]).await;
    assert_eq!(anonymous.status, StatusCode::UNAUTHORIZED);
    assert_eq!(detail_of(&anonymous), "basic authentication is required");
    let wrong = format!("Basic {}", STANDARD.encode("alice:wrong"));
    let refused = plane
        .get("/basic/orders", &[("authorization", wrong.as_str())])
        .await;
    assert_eq!(refused.status, StatusCode::UNAUTHORIZED);
    assert_eq!(detail_of(&refused), "invalid credentials");
}

/// `!token` and `GENERIC`: no bearer token is a different refusal from a token the
/// verifier does not accept, and neither names the check that failed.
#[tokio::test]
async fn a_missing_bearer_token_is_required_and_a_malformed_one_is_not_accepted() {
    let (plane, backend, _) = estate(&[POLICIES]).await;
    let missing = plane.get("/jwt-scope/orders", &[]).await;
    assert_eq!(missing.status, StatusCode::UNAUTHORIZED);
    assert_eq!(detail_of(&missing), "a bearer token is required");
    let malformed = plane
        .get(
            "/jwt-scope/orders",
            &[("authorization", "Bearer not-a-jwt")],
        )
        .await;
    assert_eq!(malformed.status, StatusCode::UNAUTHORIZED);
    assert_eq!(detail_of(&malformed), "the token was not accepted");
    assert!(to(&backend, "jwt-scope").is_empty());
}

/// `verifyJwt` names the first required scope the token lacks; the operation names the
/// operation's own scope in its own sentence.
#[tokio::test]
async fn a_missing_scope_is_named_and_an_operation_scope_names_its_scope() {
    let (plane, _backend, hooks) = estate(&[POLICIES]).await;
    let signer = Signer::new();
    *hooks.jwks.lock().unwrap() = signer.jwks("k1");
    let now = now();
    let token = |scope: &str| {
        bearer(&signer.token(
            "k1",
            "ES256",
            json!({"iss": ISSUER, "sub": "u1", "exp": now + 600, "scope": scope}),
        ))
    };
    let profile = token("profile");
    let read = token("orders.read");
    let refused = plane
        .get("/jwt-scope/orders", &[("authorization", profile.as_str())])
        .await;
    assert_eq!(refused.status, StatusCode::FORBIDDEN);
    assert_eq!(
        detail_of(&refused),
        r#"the token is missing the scope "orders.read""#
    );
    let per_operation = scoped_post(&plane, &read).await;
    assert_eq!(per_operation.status, StatusCode::FORBIDDEN);
    assert_eq!(
        detail_of(&per_operation),
        r#"this operation requires the scope "orders.write""#
    );
}

/// `IntrospectionCache.check`: an inactive token and a provider that could not be asked are
/// different refusals: the first is 401, the second 503 — nothing is known about the token, so the
/// client is not told to discard it (review 2026-12-11 §G3).
#[tokio::test]
async fn an_inactive_token_is_not_active_and_an_unreachable_provider_is_not_introspected() {
    let (plane, backend, _) = estate(&[POLICIES]).await;
    let inactive = plane
        .get("/introspect/orders", &[("authorization", "Bearer bad")])
        .await;
    assert_eq!(inactive.status, StatusCode::UNAUTHORIZED);
    assert_eq!(detail_of(&inactive), "the token is not active");
    let dead = plane
        .get(
            "/introspect-dead/orders",
            &[("authorization", "Bearer anything")],
        )
        .await;
    assert_eq!(dead.status, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(detail_of(&dead), "the token could not be introspected");
    assert!(to(&backend, "introspect-dead").is_empty());
}

/// Review 2026-12-11 §G3: callers of one token that arrive while its lookup is in flight wait for that one lookup,
/// and none of them asks the provider again.
#[tokio::test]
async fn callers_of_one_token_share_one_provider_lookup() {
    let (plane, backend, hooks) = estate(&[POLICIES]).await;
    hooks.slow_introspection.store(true, Relaxed);
    let answers = join_all(
        (0..8).map(|_| plane.get("/introspect/orders", &[("authorization", "Bearer good")])),
    )
    .await;
    assert!(answers.iter().all(|answer| answer.status == StatusCode::OK));
    assert_eq!(hooks.calls("/idp/introspect"), 1);
    assert_eq!(to(&backend, "introspect").len(), 8);
}

/// Review 2026-12-11 §G1: a verified caller's claims reach the backend request through a template, so such an
/// exchange is never looked up in or stored to the shared cache. One caller's answer never serves another.
#[tokio::test]
async fn a_caller_with_verified_claims_never_shares_a_cached_answer() {
    let hooks = Arc::new(Hooks::default());
    let backend = origin(&hooks).await;
    let mut plane = mutated_plane(POLICIES, backend.addr, |document| {
        for route in document["routes"].as_array_mut().unwrap() {
            if route["resourceName"] == "cache-hits" {
                route["policy"]["auth.jwt"] = json!({"issuerRef": "vwidp", "headerName": "x-jwt"});
                route["policy"]["headers.request"] = json!({"set": {"X-Who": "${jwt.sub}"}});
            }
        }
    })
    .await;
    assert!(plane.poll().await.unwrap());
    let signer = Signer::new();
    *hooks.jwks.lock().unwrap() = signer.jwks("k1");
    let mut answers = Vec::new();
    for subject in ["u1", "u2", "u1"] {
        let token = bearer(&signer.token(
            "k1",
            "ES256",
            json!({"iss": ISSUER, "sub": subject, "exp": now() + 600, "scope": "orders.read"}),
        ));
        answers.push(
            plane
                .get("/cache-hits/orders", &[("x-jwt", token.as_str())])
                .await,
        );
    }
    assert!(answers.iter().all(|answer| answer.status == StatusCode::OK));
    let seen: Vec<Option<String>> = to(&backend, "cache-hits")
        .iter()
        .map(|seen| seen.header("x-who").map(str::to_owned))
        .collect();
    assert_eq!(
        seen,
        [
            Some("u1".to_owned()),
            Some("u2".to_owned()),
            Some("u1".to_owned())
        ]
    );
}

/// Review 2026-12-11 follow-up (the G1 gap): a route whose templates read a caller's `${header.<name>}` answers each
/// caller from that header, which the key does not hold, so such an exchange is never answered from the shared cache.
#[tokio::test]
async fn a_caller_header_a_template_reads_is_never_shared_from_the_cache() {
    let hooks = Arc::new(Hooks::default());
    let backend = origin(&hooks).await;
    let mut plane = mutated_plane(POLICIES, backend.addr, |document| {
        for route in document["routes"].as_array_mut().unwrap() {
            if route["resourceName"] == "cache-hits" {
                route["policy"]["headers.request"] =
                    json!({"set": {"X-Who": "${header.x-tenant}"}});
            }
        }
    })
    .await;
    assert!(plane.poll().await.unwrap());
    for tenant in ["acme", "globex", "acme"] {
        let answer = plane
            .get("/cache-hits/orders", &[("x-tenant", tenant)])
            .await;
        assert_eq!(answer.status, StatusCode::OK);
    }
    let seen: Vec<Option<String>> = to(&backend, "cache-hits")
        .iter()
        .map(|seen| seen.header("x-who").map(str::to_owned))
        .collect();
    assert_eq!(
        seen,
        [
            Some("acme".to_owned()),
            Some("globex".to_owned()),
            Some("acme".to_owned())
        ]
    );
}

/// Review 2026-12-11 §G2: a template reads the query the gateway forwards. The subscription credential that the
/// gateway strips from the query (`forwardCredentials` off) is not a value a template can copy into the backend's query.
#[tokio::test]
async fn a_template_cannot_copy_a_subscription_key_the_gateway_strips() {
    let hooks = Arc::new(Hooks::default());
    let backend = origin(&hooks).await;
    let mut plane = mutated_plane(POLICIES, backend.addr, |document| {
        for route in document["routes"].as_array_mut().unwrap() {
            if route["resourceName"] == "headers" {
                route["policy"]["auth.subscriptionKey"] = json!({"in": "query", "name": "api_key"});
                route["policy"]["rewrite"]["query"] = json!({"set": {"leak": "${query.api_key}"}});
            }
        }
    })
    .await;
    assert!(plane.poll().await.unwrap());
    let answer = plane
        .get("/headers/orders?api_key=sk_dev_fixture_headers", &[])
        .await;
    assert_eq!(answer.status, StatusCode::OK);
    let seen = to(&backend, "headers");
    assert_eq!(seen.len(), 1);
    assert!(!query_of(&seen[0]).contains("sk_dev_fixture_headers"));
    assert!(!query_of(&seen[0]).contains("api_key"));
}

/// `verifyMtls`: each refusal names what it refused, in the gateway's words, and an untrusted peer's
/// certificate headers are not evidence at all.
#[tokio::test]
async fn client_certificate_refusals_have_the_gateway_sentences() {
    let hooks = Arc::new(Hooks::default());
    let backend = origin(&hooks).await;
    let mut plane = plane_configured(&[POLICIES], backend.addr, |gateway| {
        gateway.trusted_proxies = vec!["10.0.0.0/8".parse().unwrap()];
    })
    .await;
    assert!(plane.poll().await.unwrap());
    let proxy = listen_as(plane.gateway.clone(), "10.1.2.3".parse().unwrap()).await;
    let elsewhere = listen_as(plane.gateway.clone(), "203.0.113.9".parse().unwrap()).await;
    let proxied = |dn: &'static str, issuer: &'static str, verify: &'static str| {
        [
            ("x-client-cert-subject-dn", dn),
            ("x-client-cert-issuer-dn", issuer),
            ("x-client-cert-verify", verify),
        ]
    };

    let untrusted = from_peer(
        elsewhere,
        "/mtls/orders",
        &proxied("CN=SAFMEC9, O=Skoda", "CN=VW Internal CA", "SUCCESS"),
    )
    .await;
    assert_eq!(
        detail_of(&untrusted),
        "a verified client certificate is required"
    );
    let unverified = from_peer(
        proxy,
        "/mtls/orders",
        &proxied("CN=SAFMEC9, O=Skoda", "CN=VW Internal CA", "FAILED"),
    )
    .await;
    assert_eq!(
        detail_of(&unverified),
        "the client certificate was not verified by the proxy"
    );
    let stranger = from_peer(
        proxy,
        "/mtls/orders",
        &proxied("CN=SOMEONE", "CN=VW Internal CA", "SUCCESS"),
    )
    .await;
    assert_eq!(
        detail_of(&stranger),
        "the client certificate's subject is not allowed here"
    );
    let other_ca = from_peer(
        proxy,
        "/mtls/orders",
        &proxied("CN=SAFMEC9, O=Skoda", "CN=Other CA", "SUCCESS"),
    )
    .await;
    assert_eq!(
        detail_of(&other_ca),
        "the client certificate's issuer is not allowed here"
    );
}

/// A zero TTL writes an entry that is expired from the start, and the answer
/// still says `x-cache: miss`. Nothing is kept, so the origin is asked every time.
#[tokio::test]
async fn a_zero_ttl_answers_miss_and_keeps_nothing() {
    let hooks = Arc::new(Hooks::default());
    let backend = origin(&hooks).await;
    let mut plane = mutated_plane(POLICIES, backend.addr, |document| {
        for route in document["routes"].as_array_mut().unwrap() {
            if route["resourceName"] == "cache-hits" {
                route["policy"]["cache"]["ttlSec"] = json!(0);
            }
        }
    })
    .await;
    assert!(plane.poll().await.unwrap());
    for _ in 0..2 {
        let answer = plane.get("/cache-hits/orders", &[]).await;
        assert_eq!(answer.status, StatusCode::OK);
        assert_eq!(answer.header("x-cache"), Some("miss"));
    }
    assert_eq!(to(&backend, "cache-hits").len(), 2);
}

/// Hardening (qualification spec, "Cache bounded REST responses within one snapshot"): a request that carries a
/// body is never answered from the cache, so the origin sees each one. A GET with a body is never looked up.
#[tokio::test]
async fn a_get_that_carries_a_body_is_never_answered_from_the_cache() {
    let (plane, backend, _) = estate(&[POLICIES]).await;
    for _ in 0..2 {
        let answer = call(
            plane.address,
            "GET",
            &at("/cache-hits/orders"),
            &[("content-type", "application/json")],
            "{}",
        )
        .await;
        assert_eq!(answer.status, StatusCode::OK);
    }
    assert_eq!(to(&backend, "cache-hits").len(), 2);
}

/// The gateway's policy headers are written before a route's
/// `headers.response` rules, so a rule's `set` wins over the deprecation the gateway announces.
#[tokio::test]
async fn a_response_rule_sets_over_the_gateways_own_policy_header() {
    let hooks = Arc::new(Hooks::default());
    let backend = origin(&hooks).await;
    let mut plane = mutated_plane(POLICIES, backend.addr, |document| {
        for route in document["routes"].as_array_mut().unwrap() {
            if route["resourceName"] == "resp-headers" {
                route["lifecycle"] = json!("deprecated");
                route["policy"]["headers.response"]["set"]["Deprecation"] = json!("rule");
            }
        }
    })
    .await;
    assert!(plane.poll().await.unwrap());
    let answer = plane.get("/resp-headers/orders", &[]).await;
    assert_eq!(answer.header("deprecation"), Some("rule"));
    assert_eq!(answer.header("x-served-by"), Some("gw"));
}

/// A body the transform cannot read is not converted; the caller gets
/// the origin's bytes under the origin's content type, and the failure is not a 5xx.
#[tokio::test]
async fn a_response_the_transform_cannot_read_is_passed_through_unconverted() {
    let hooks = Arc::new(Hooks::default());
    let backend = origin(&hooks).await;
    let mut plane = mutated_plane(POLICIES, backend.addr, |document| {
        for route in document["routes"].as_array_mut().unwrap() {
            if route["resourceName"] == "soap" {
                let url = route["backend"]["pool"][0]["url"]
                    .as_str()
                    .unwrap()
                    .replace("/soap", "/soap-broken");
                route["backend"]["pool"][0]["url"] = json!(url);
            }
        }
    })
    .await;
    assert!(plane.poll().await.unwrap());
    let key = fixture_key("soap");
    let answer = call(
        plane.address,
        "POST",
        &at("/soap"),
        &[
            ("content-type", "text/xml; charset=utf-8"),
            ("x-api-key", key.as_str()),
            ("soapaction", r#""urn:apim:petstore:GetPet""#),
        ],
        r#"<?xml version="1.0"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body><tns:GetPetRequest xmlns:tns="urn:apim:petstore"><tns:petId>1</tns:petId></tns:GetPetRequest></s:Body></s:Envelope>"#,
    )
    .await;
    assert_eq!(answer.status, StatusCode::OK);
    assert_eq!(answer.body.as_ref(), &b"<plain>not an envelope</plain>"[..]);
    assert!(
        answer
            .header("content-type")
            .is_some_and(|value| value.contains("text/xml"))
    );
}

/// Policies put together from global rules and an API's own (api-policy-controls), as the control plane
/// builds them: every one has to be a policy this gateway serves, because one it cannot compile takes its
/// API down.
#[tokio::test]
async fn every_policy_resolved_from_several_levels_compiles() {
    let backend = Backend::echo().await;
    let levels = include_str!("../testdata/policy_levels.json");
    // Behind a trusted proxy, which is what `auth.mtls` needs to be configured at all.
    let mut plane = Plane::start_configured(&[levels], backend.addr, |gateway| {
        gateway.trusted_proxies = vec!["127.0.0.1/32".parse().unwrap()];
    })
    .await;
    assert!(plane.poll().await.unwrap());
    let snapshot = plane.gateway.active.load_full().unwrap();
    assert!(
        snapshot.complete(),
        "{} of {} routes compiled",
        snapshot.supported,
        snapshot.total
    );
}
