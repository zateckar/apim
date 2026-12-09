//! The TLS half of a backend's trust, through the gateway: an origin verified against the anchors a document
//! carries, the exceptions a document can state (skip-hostname, pin, insecure) and the instant each stops
//! applying on the gateway's own clock, and the client identity a route presents with its intermediate.
//! The document is `testdata/trust.json`, which `test/trust-anchors.test.ts` writes: an HTTPS route to the
//! placeholder origin, with no anchor and no exception. The rest is made here, per run: a certificate
//! authority's keys cannot be fixed in a fixture, so a test adds its anchor, exception or identity to the
//! document the way `fixture_tls` does. The control plane's half of each case stays on the control plane.

use super::*;
use rcgen::SanType;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};

pub(crate) const TRUST: &str = include_str!("../testdata/trust.json");
/// The consumer's subscription key, as the fixture names it, and the route's path through the gateway.
const HELD: &str = "sk_dev_fixture_trust";
const PATH: &str = "/trust/store/inventory";

pub(crate) fn loopback() -> Vec<SanType> {
    vec![SanType::IpAddress(IpAddr::V4(Ipv4Addr::LOCALHOST))]
}

fn other_name() -> Vec<SanType> {
    vec![SanType::DnsName(
        "some-other-name.internal".try_into().unwrap(),
    )]
}

/// A TLS origin of `names` that `authority` issued, answering 200, and the pin for its leaf.
pub(crate) async fn origin(
    authority: &TestAuthority,
    names: Vec<SanType>,
    client_roots: Option<rustls::RootCertStore>,
) -> (SocketAddr, String) {
    let (address, _server, pin) = tls_origin_for(authority, names, client_roots, |_, _| async {
        response(Status::OK, "application/json", r#"{"available":1}"#.into())
    })
    .await;
    (address, pin)
}

/// `trust.json` aimed at `origin`, carrying no anchor: the default verification, against nothing.
pub(crate) fn document_at(origin: SocketAddr) -> Value {
    let text = TRUST.replace(FIXTURE_TLS_ORIGIN, &format!("https://{origin}"));
    sealed(serde_json::from_str(&text).expect("a fixture is JSON"))
}

/// `document` with the route's backend TLS policy set. An exception carries its own instant, so the
/// tests state it rather than the fixture, whose instants would be wrong by the time it ran.
fn with_tls(mut document: Value, tls: Value) -> Value {
    document["routes"][0]["backend"]["tls"] = tls;
    sealed(document)
}

/// An instant `seconds` from now, as the document states one (`expiresAt`, `notAfter`).
pub(crate) fn in_seconds(seconds: i64) -> String {
    (time::OffsetDateTime::now_utc() + time::Duration::seconds(seconds))
        .format(&time::format_description::well_known::Rfc3339)
        .unwrap()
}

pub(crate) async fn status(plane: &Plane) -> Status {
    plane.get(PATH, &[("X-Api-Key", HELD)]).await.status
}

#[tokio::test]
async fn an_unknown_ca_fails_until_an_anchor_arrives_and_removing_it_fails_again() {
    let authority = TestAuthority::new("corp-root");
    let (address, _) = origin(&authority, loopback(), None).await;
    let unanchored = document_at(address);
    let anchored = fixture_tls(TRUST, address, &authority);
    let mut plane =
        Plane::start_documents(vec![unanchored.clone(), anchored, unanchored], |_| {}).await;

    // No exception, no anchor: the handshake fails, which is the state this whole goal exists to leave.
    assert!(plane.poll().await.unwrap());
    assert_eq!(status(&plane).await, Status::BAD_GATEWAY);

    // One poll, and the anchor is in force. Verified normally, with no exception anywhere.
    plane.fake.serve(1);
    assert!(plane.poll().await.unwrap());
    assert_eq!(status(&plane).await, Status::OK);

    // Removal takes effect at the next poll, the same as revoking a subscription.
    plane.fake.serve(2);
    assert!(plane.poll().await.unwrap());
    assert_eq!(status(&plane).await, Status::BAD_GATEWAY);
}

#[tokio::test]
async fn a_skip_hostname_exception_still_needs_the_chain() {
    let authority = TestAuthority::new("corp-root");
    let (named_elsewhere, _) = origin(&authority, other_name(), None).await;
    let (untrusted, _) = origin(&TestAuthority::new("elsewhere"), other_name(), None).await;
    let skip = json!({"mode": "skip-hostname", "expiresAt": in_seconds(3600)});

    let mut plane = Plane::start_documents(
        vec![
            // The name is forgiven, but nothing signed the chain, so the call still fails.
            with_tls(document_at(named_elsewhere), skip.clone()),
            with_tls(
                fixture_tls(TRUST, named_elsewhere, &authority),
                skip.clone(),
            ),
            with_tls(fixture_tls(TRUST, untrusted, &authority), skip),
        ],
        |_| {},
    )
    .await;

    assert!(plane.poll().await.unwrap());
    assert_eq!(status(&plane).await, Status::BAD_GATEWAY);

    plane.fake.serve(1);
    assert!(plane.poll().await.unwrap());
    assert_eq!(status(&plane).await, Status::OK);

    // A chain no anchor reaches is refused even with the name forgiven.
    plane.fake.serve(2);
    assert!(plane.poll().await.unwrap());
    assert_eq!(status(&plane).await, Status::BAD_GATEWAY);
}

#[tokio::test]
async fn a_skip_hostname_exception_stops_applying_on_the_gateways_clock() {
    let authority = TestAuthority::new("corp-root");
    let (named_elsewhere, _) = origin(&authority, other_name(), None).await;
    let document = with_tls(
        fixture_tls(TRUST, named_elsewhere, &authority),
        json!({"mode": "skip-hostname", "expiresAt": in_seconds(2)}),
    );
    let mut plane = Plane::start_documents(vec![document], |_| {}).await;
    assert!(plane.poll().await.unwrap());
    assert_eq!(status(&plane).await, Status::OK);

    // Past the instant the exception carries, the name is checked again, and the gateway does not need
    // the control plane to say so.
    eventually(async || status(&plane).await == Status::BAD_GATEWAY).await;
}

#[tokio::test]
async fn an_insecure_exception_stops_applying_on_the_gateways_clock() {
    let authority = TestAuthority::new("corp-root");
    let (address, _) = origin(&authority, loopback(), None).await;
    // No anchor: only the exception lets the self-issued chain through.
    let document = with_tls(
        document_at(address),
        json!({"mode": "insecure", "expiresAt": in_seconds(2)}),
    );
    let mut plane = Plane::start_documents(vec![document], |_| {}).await;
    assert!(plane.poll().await.unwrap());
    assert_eq!(status(&plane).await, Status::OK);

    eventually(async || status(&plane).await == Status::BAD_GATEWAY).await;
}

#[tokio::test]
async fn a_pin_is_the_leaf_it_names_and_a_different_leaf_is_refused() {
    let authority = TestAuthority::new("corp-root");
    let (first, pin) = origin(&authority, loopback(), None).await;
    let (second, _) = origin(&authority, loopback(), None).await;
    let pinned = json!({"mode": "pin", "pinThumbprint": pin, "expiresAt": in_seconds(3600)});

    let log = scratch_path("pin.log");
    let mut plane = Plane::start_documents(
        vec![
            // A pin needs a trusted chain as well as the leaf: without the anchor the call fails.
            with_tls(document_at(first), pinned.clone()),
            with_tls(fixture_tls(TRUST, first, &authority), pinned.clone()),
            with_tls(fixture_tls(TRUST, second, &authority), pinned),
        ],
        |gateway| access_log_to(gateway, &log),
    )
    .await;

    assert!(plane.poll().await.unwrap());
    assert_eq!(status(&plane).await, Status::BAD_GATEWAY);

    plane.fake.serve(1);
    assert!(plane.poll().await.unwrap());
    assert_eq!(status(&plane).await, Status::OK);

    // The same chain, a different leaf: the pin refuses it. The caller's 502 names the transport failure
    // and not the certificate's own sentence, which is the cause chain (data-plane-gateway spec, an
    // unreachable backend); the access line keeps the cause beneath it.
    plane.fake.serve(2);
    assert!(plane.poll().await.unwrap());
    let refused = plane.get(PATH, &[("X-Api-Key", HELD)]).await;
    assert_eq!(refused.status, Status::BAD_GATEWAY);
    let body = String::from_utf8_lossy(&refused.body);
    assert!(body.contains("could not reach the backend"), "{body}");
    assert!(!body.contains("pinned thumbprint"), "{body}");

    eventually(async || log_lines(&log).len() >= 3).await;
    let line = log_lines(&log).pop().unwrap();
    let error = line["error"].as_str().unwrap();
    assert!(
        error.contains("does not match the pinned thumbprint"),
        "{error}"
    );
}

#[tokio::test]
async fn a_pin_that_expires_stops_applying_on_the_gateways_clock() {
    let authority = TestAuthority::new("corp-root");
    let (address, _) = origin(&authority, loopback(), None).await;
    // A pin the leaf does not match: refused while it applies, accepted once it has lapsed, because the
    // chain itself verifies.
    let document = with_tls(
        fixture_tls(TRUST, address, &authority),
        json!({
            "mode": "pin",
            "pinThumbprint": "AA:".repeat(31) + "AA",
            "expiresAt": in_seconds(2),
        }),
    );
    let mut plane = Plane::start_documents(vec![document], |_| {}).await;
    assert!(plane.poll().await.unwrap());
    assert_eq!(status(&plane).await, Status::BAD_GATEWAY);

    eventually(async || status(&plane).await == Status::OK).await;
}

#[tokio::test]
async fn an_anchor_is_dropped_on_the_gateways_clock_when_its_not_after_passes() {
    let authority = TestAuthority::new("corp-root");
    let (address, _) = origin(&authority, loopback(), None).await;
    let mut document = document_at(address);
    document["trustAnchors"] = json!([
        authority.anchor_until(time::OffsetDateTime::now_utc() + time::Duration::seconds(2))
    ]);
    let mut plane = Plane::start_documents(vec![sealed(document)], |_| {}).await;
    assert!(plane.poll().await.unwrap());
    assert_eq!(status(&plane).await, Status::OK);

    eventually(async || status(&plane).await == Status::BAD_GATEWAY).await;
}

#[tokio::test]
async fn a_client_identity_is_presented_with_its_intermediate_and_the_origin_refuses_without_it() {
    let server = TestAuthority::new("corp-root");
    let client_root = TestAuthority::new("client-root");
    let intermediate = client_root.subordinate("client-intermediate");
    // The origin verifies a client chain against the client root; the gateway sends leaf and intermediate.
    let (mutual, _) = origin(&server, loopback(), Some(client_root.roots())).await;
    // A leaf the intermediate issued, from an origin the server anchor does not reach.
    let (wrong, _) = origin(&intermediate, loopback(), None).await;

    let identity = intermediate.client_identity("cert_gateway_client", "gateway-client");
    let mut bound = fixture_tls(TRUST, mutual, &server);
    bound["routes"][0]["backend"]["clientCertRef"] = json!("cert_gateway_client");
    bound["certificates"] = json!([{
        "id": "cert_gateway_client",
        "name": "gateway-client",
        "thumbprint": identity["thumbprint"],
        "notAfter": in_seconds(3600),
    }]);
    let mut rebound = bound.clone();
    rebound["routes"][0]["backend"]["pool"] = json!([{ "url": format!("https://{wrong}") }]);

    let mut plane = Plane::start_documents(
        vec![
            fixture_tls(TRUST, mutual, &server),
            sealed(bound.clone()),
            sealed(rebound),
        ],
        |_| {},
    )
    .await;
    plane
        .fake
        .serve_certificates(&json!({ "cert_gateway_client": identity }));

    // Without an identity the origin cannot verify the gateway, so the handshake fails from its side.
    assert!(plane.poll().await.unwrap());
    assert_eq!(status(&plane).await, Status::BAD_GATEWAY);

    plane.fake.serve(1);
    assert!(plane.poll().await.unwrap());
    assert_eq!(status(&plane).await, Status::OK);

    plane.fake.serve(2);
    assert!(plane.poll().await.unwrap());
    assert_eq!(status(&plane).await, Status::BAD_GATEWAY);
}
