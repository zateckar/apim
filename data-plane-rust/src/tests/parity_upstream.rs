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

/// Hardening (qualification spec, "Strip caller forwarding and certificate headers"): a `Forwarded` header and any
/// `X-Client-Cert-*` header a caller sends are removed before the origin sees the request, from a plain client
/// and from a trusted proxy alike. A trusted proxy's certificate assertion is read for `auth.mtls` and is not
/// passed on, so the origin never reads a certificate the gateway did not verify itself.
#[tokio::test]
async fn a_callers_forwarded_and_client_certificate_headers_never_reach_the_backend() {
    let backend = Backend::echo().await;
    let mut plane = Plane::start_configured(&[BASELINE], backend.addr, |gateway| {
        gateway.trusted_proxies = vec!["10.0.0.0/8".parse().unwrap()];
    })
    .await;
    assert!(plane.poll().await.unwrap());
    let key = fixture_key("petstore");
    let headers = [
        ("X-Api-Key", key.as_str()),
        ("Forwarded", "for=198.51.100.7;proto=https"),
        ("X-Client-Cert-Subject-Dn", "CN=Mallory"),
        ("X-Client-Cert-Verify", "SUCCESS"),
    ];
    assert_eq!(
        plane
            .get("/petstore/store/inventory", &headers)
            .await
            .status,
        StatusCode::OK
    );
    let proxy = listen_as(plane.gateway.clone(), "10.1.2.3".parse().unwrap()).await;
    assert_eq!(
        get(proxy, "/petstore/store/inventory", &headers)
            .await
            .status,
        StatusCode::OK
    );
    let seen = backend.requests();
    assert_eq!(seen.len(), 2);
    for request in &seen {
        assert!(request.header("forwarded").is_none());
        assert!(
            request
                .headers
                .keys()
                .all(|name| !name.as_str().starts_with("x-client-cert"))
        );
    }
}

/// Hardening (qualification spec, "Honour the forwarded scheme from a trusted proxy"): behind a trusted proxy the
/// `X-Forwarded-Proto` it sent is what the origin reads; from any other peer the gateway's own scheme is.
#[tokio::test]
async fn a_trusted_proxys_forwarded_proto_is_honoured_and_an_untrusted_callers_is_not() {
    let backend = Backend::echo().await;
    let mut plane = Plane::start_configured(&[BASELINE], backend.addr, |gateway| {
        gateway.trusted_proxies = vec!["10.0.0.0/8".parse().unwrap()];
    })
    .await;
    assert!(plane.poll().await.unwrap());
    let key = fixture_key("petstore");
    let headers = [("X-Api-Key", key.as_str()), ("X-Forwarded-Proto", "https")];
    let proxy = listen_as(plane.gateway.clone(), "10.1.2.3".parse().unwrap()).await;
    assert_eq!(
        get(proxy, "/petstore/store/inventory", &headers)
            .await
            .status,
        StatusCode::OK
    );
    assert_eq!(
        plane
            .get("/petstore/store/inventory", &headers)
            .await
            .status,
        StatusCode::OK
    );
    let seen = backend.requests();
    assert_eq!(seen[0].header("x-forwarded-proto"), Some("https"));
    assert_eq!(seen[1].header("x-forwarded-proto"), Some("http"));
}

/// The header is always written (data-plane-gateway spec). A request that carries no `Host` gives the
/// origin an empty `X-Forwarded-Host`, not a missing one. HTTP/1.0 sends no `Host`.
#[tokio::test]
async fn x_forwarded_host_is_written_empty_when_the_caller_sent_no_host() {
    let backend = Backend::echo().await;
    let mut plane = Plane::start(&[BASELINE], backend.addr).await;
    assert!(plane.poll().await.unwrap());
    let key = fixture_key("petstore");
    let reply = raw(
        plane.address,
        &[format!(
            "GET /it/solution/petstore/store/inventory HTTP/1.0\r\nX-Api-Key: {key}\r\n\r\n"
        )
        .as_bytes()],
    )
    .await;
    assert_eq!(status_of(&reply), 200);
    let seen = backend.requests().remove(0);
    assert_eq!(seen.header("x-forwarded-host"), Some(""));
}

/// A reply from the token endpoint that is not a success names its status
/// in the sentence Bun writes. A failed fetch is then held for one second: the endpoint is not asked again, and the
/// caller reads the same sentence (the hardening, qualification spec, "Hold a failed token fetch for one second").
#[tokio::test]
async fn a_token_endpoint_refusal_names_its_status_and_is_not_refetched_within_a_second() {
    let endpoint = Backend::start(|_| {
        (
            std::time::Duration::ZERO,
            StatusCode::BAD_GATEWAY,
            "text/plain",
            "no".into(),
        )
    })
    .await;
    let transport = IdentityTransport::new(None);
    let http = crate::client();
    let references: References = serde_json::from_value(json!({
        "tokenProviders": {"idp": {
            "tokenUrl": format!("http://{}/token", endpoint.addr),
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
    let expected = "could not obtain a backend token: the token endpoint returned HTTP 502";
    for _ in 0..2 {
        match oauth.token(&transport, &http).await {
            Err(reason) => assert_eq!(reason, expected),
            Ok(_) => panic!("a refusing token endpoint issues no token"),
        }
    }
    assert_eq!(endpoint.requests().len(), 1);
}

/// A token response that carries no `access_token` is refused in the sentence the spec gives, and so is a token
/// the gateway cannot carry as one header value (the hardening, "A backend token is capped and must be one header value").
#[tokio::test]
async fn a_token_response_without_a_usable_access_token_is_refused_in_bun_words() {
    let endpoint = Backend::start(|seen| {
        let body = if seen.target.ends_with("/none") {
            json!({"token_type": "Bearer"})
        } else {
            json!({"access_token": "two words"})
        };
        (
            std::time::Duration::ZERO,
            StatusCode::OK,
            "application/json",
            body.to_string().into(),
        )
    })
    .await;
    let transport = IdentityTransport::new(None);
    let http = crate::client();
    for path in ["/none", "/spaced"] {
        let references: References = serde_json::from_value(json!({
            "tokenProviders": {"idp": {
                "tokenUrl": format!("http://{}{path}", endpoint.addr),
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
        match oauth.token(&transport, &http).await {
            Err(reason) => assert_eq!(
                reason,
                "could not obtain a backend token: the token endpoint returned no access_token"
            ),
            Ok(_) => panic!("a token response with no usable access_token issues no token"),
        }
    }
}

/// A 205 with no `Content-Length` keeps the origin's headers and an empty body, and a
/// 304 keeps its validators. The gateway used to remove the 204's length and write `0` on a 205.
#[tokio::test]
async fn bodyless_answers_keep_the_origins_headers() {
    let key = fixture_key("petstore");
    let reset =
        raw_origin(b"HTTP/1.1 205 Reset Content\r\nX-Backend: kept\r\nConnection: close\r\n\r\n")
            .await;
    let mut plane = Plane::start(&[BASELINE], reset).await;
    assert!(plane.poll().await.unwrap());
    let answer = plane
        .get("/petstore/store/inventory", &[("X-Api-Key", key.as_str())])
        .await;
    assert_eq!(answer.status, StatusCode::RESET_CONTENT);
    assert_eq!(answer.header("x-backend"), Some("kept"));
    assert!(answer.body.is_empty());

    let not_modified =
        raw_origin(b"HTTP/1.1 304 Not Modified\r\nETag: \"v1\"\r\nConnection: close\r\n\r\n").await;
    let mut plane = Plane::start(&[BASELINE], not_modified).await;
    assert!(plane.poll().await.unwrap());
    let answer = plane
        .get("/petstore/store/inventory", &[("X-Api-Key", key.as_str())])
        .await;
    assert_eq!(answer.status, StatusCode::NOT_MODIFIED);
    assert_eq!(answer.header("etag"), Some("\"v1\""));
    assert!(answer.body.is_empty());
}
