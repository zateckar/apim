//! The parity-sweep-3 family: the answers the gateway writes around a backend exchange, and the headers it
//! gives the backend. Each test cites the Bun file it holds the Rust gateway to (`data-plane/src`), and
//! `.data/parity-sweep-3.md` has the full table. Where the qualification spec records a difference as Rust's
//! own, the test asserts Rust's answer and says so in its comment.

use super::*;
use crate::backend_auth::{BackendAuth, TokenClients};
use crate::bearer::IdentityTransport;
use crate::policies::References;
use hyper::Method;

const BASELINE: &str = include_str!("../testdata/data_plane.json");

/// `pipeline/upstream.ts` (`x-forwarded-for`): behind a trusted proxy the chain the proxy sent is kept and the
/// socket peer is appended, so the backend reads `client, …, proxy`. The data-plane-gateway spec, "A caller
/// sends the forwarding and trace headers", now states this.
#[tokio::test]
async fn a_trusted_proxys_forwarded_chain_is_kept_and_its_peer_appended() {
    let backend = Backend::echo().await;
    let mut plane = Plane::start_configured(&[BASELINE], backend.addr, |gateway| {
        gateway.trusted_proxies = vec!["10.0.0.0/8".parse().unwrap()];
    })
    .await;
    assert!(plane.poll().await.unwrap());
    let proxy = listen_as(plane.gateway.clone(), "10.1.2.3".parse().unwrap()).await;
    let key = fixture_key("petstore");
    let answer = get(
        proxy,
        "/petstore/store/inventory",
        &[
            ("X-Api-Key", key.as_str()),
            ("x-forwarded-for", "203.0.113.9"),
        ],
    )
    .await;
    assert_eq!(answer.status, StatusCode::OK);
    let seen = backend.requests().remove(0);
    assert_eq!(
        seen.header("x-forwarded-for"),
        Some("203.0.113.9, 10.1.2.3")
    );
}

/// `respond.ts` (`gatewayError`): a problem the gateway writes carries the content type, the request id and
/// the five body fields, and no `Cache-Control`. The gateway used to stamp `no-store` on every one of them.
#[tokio::test]
async fn a_problem_the_gateway_writes_carries_no_cache_control() {
    let backend = Backend::echo().await;
    let mut plane = Plane::start(&[BASELINE], backend.addr).await;
    assert!(plane.poll().await.unwrap());
    let refused = plane.get("/petstore/store/inventory", &[]).await;
    assert_eq!(refused.status, StatusCode::UNAUTHORIZED);
    assert!(refused.header("cache-control").is_none());
    assert!(
        refused
            .header("x-request-id")
            .is_some_and(|value| !value.is_empty())
    );
    assert!(backend.requests().is_empty());
}

/// `backend-auth.ts` (`applyBackendAuth`): a registered credential, token provider or HMAC scheme that is not
/// configured is a 503 that names the reference, in the sentence Bun writes for it.
#[test]
fn a_missing_registered_credential_is_refused_by_name_in_bun_words() {
    let references: References = serde_json::from_value(json!({})).unwrap();
    let compile = |raw: Value| {
        BackendAuth::compile(&raw, &references, false, &mut TokenClients::new())
            .unwrap()
            .unwrap()
    };

    let basic = compile(json!({"type": "basic", "credentialRef": "absent"}));
    assert_eq!(
        basic
            .apply(&mut HeaderMap::new(), &Method::GET, "/")
            .unwrap_err(),
        "credential \"absent\" is not configured"
    );

    let header = compile(
        json!({"type": "api-key", "credentialRef": "absent", "in": "header", "name": "x-key"}),
    );
    assert_eq!(
        header
            .apply(&mut HeaderMap::new(), &Method::GET, "/")
            .unwrap_err(),
        "credential \"absent\" is not configured"
    );

    let query = compile(
        json!({"type": "api-key", "credentialRef": "absent", "in": "query", "name": "key"}),
    );
    assert_eq!(
        query.query(None).unwrap_err(),
        "credential \"absent\" is not configured"
    );

    let hmac =
        compile(json!({"type": "hmac-sa-key-lite", "schemeRef": "nope", "serviceShortcut": "svc"}));
    assert_eq!(
        hmac.apply(&mut HeaderMap::new(), &Method::GET, "/")
            .unwrap_err(),
        "HMAC scheme \"nope\" is not configured"
    );
}

/// `backend-auth.ts` (`applyBackendAuth`): a token the provider cannot issue is a 503 in Bun's sentence, and
/// a token provider the configuration does not hold is refused by name. The retry hold the gateway keeps
/// after a failed fetch repeats the same sentence, so a caller reads one answer whichever attempt it hit.
#[tokio::test]
async fn a_token_the_provider_cannot_issue_is_refused_in_bun_words() {
    let transport = IdentityTransport::new(None);
    let http = crate::client();

    // An endpoint that refuses the connection (127.0.0.1 port 2 is never listening).
    let references: References = serde_json::from_value(json!({
        "tokenProviders": {"idp": {
            "tokenUrl": "http://127.0.0.1:2/token",
            "grant": "client_credentials",
            "credential": "id:secret"
        }}
    }))
    .unwrap();
    let BackendAuth::OAuth(oauth) = BackendAuth::compile(
        &json!({"type": "oauth2-client-credentials", "tokenProviderRef": "idp"}),
        &references,
        false,
        &mut TokenClients::new(),
    )
    .unwrap()
    .unwrap() else {
        panic!("an oauth2 unit compiles to the OAuth variant");
    };
    let expected = "could not obtain a backend token: the token endpoint could not be reached";
    for _ in 0..2 {
        match oauth.token(&transport, &http).await {
            Err(reason) => assert_eq!(reason, expected),
            Ok(_) => panic!("an unreachable token endpoint issues no token"),
        }
    }

    // A provider the configuration does not hold.
    let empty: References = serde_json::from_value(json!({})).unwrap();
    let BackendAuth::OAuth(missing) = BackendAuth::compile(
        &json!({"type": "oauth2-client-credentials", "tokenProviderRef": "idp"}),
        &empty,
        false,
        &mut TokenClients::new(),
    )
    .unwrap()
    .unwrap() else {
        panic!("an oauth2 unit compiles to the OAuth variant");
    };
    match missing.token(&transport, &http).await {
        Err(reason) => assert_eq!(reason, "token provider \"idp\" is not configured"),
        Ok(_) => panic!("a provider the configuration does not hold issues no token"),
    }
}
