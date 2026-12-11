//! The policy forms the predecessor estate's expressions became (api-policy-controls, "Carry a
//! migrated policy without code"), end to end through a gateway: `${header.<name>}`,
//! `auth.subscriptionKey.scheme`, `operations["<id>"].rewrite` and `transform.reshape`. The control
//! plane's half is test/migrated-policies.test.ts.

use super::*;
use sha2::{Digest, Sha256};

/// Compiles `routes` with `subscriptions` through a real control poll, as `compile` does without them.
async fn compile_with(routes: Vec<Value>, subscriptions: Value) -> Snapshot {
    let mut config = config_with(routes);
    config["subscriptions"] = subscriptions;
    let document = json!({"wireVersion":8,"config": sealed(config)}).to_string();
    let (control, server) = local_http(move |_, _| {
        let document = document.clone();
        async move { response(Status::OK, "application/json", document.into()) }
    })
    .await;
    let mut poll = Control::new(
        format!("http://{control}"),
        HeaderValue::from_static("Bearer local-test-token"),
        "test".into(),
        "test-run".into(),
        ControlClient::Http(client()),
    );
    let snapshot = poll.poll("", 0, None).await.unwrap().unwrap();
    server.abort();
    snapshot
}

fn no_schema(id: &str, method: &str, template: &str) -> Value {
    json!({"id":id,"method":method,"template":template,"schemaState":"no-schema"})
}

/// The token service: each operation calls its own backend path, and its query is built from the
/// caller's headers (`String.Format("/token?grant_type={0}…", Headers.GetValueOrDefault(…))`).
#[tokio::test]
async fn an_operation_rewrites_its_own_path_and_reads_the_callers_headers() {
    let backend = echo_backend().await;
    let snapshot = compile(vec![route_with_operations(
        backend,
        "/auth",
        "rest",
        json!({
            "rewrite":{"stripBasePath":true},
            "operations[\"token\"].rewrite":{"path":"/oauth/token","copyUnmatchedParams":false,
                "query":{"set":{"grant_type":"${header.grant_type}","scope":"${header.scope}"}}},
            "headers.request":{"set":{"X-Route":"${header.x-tenant}"}}
        }),
        json!([
            no_schema("token", "GET", "/accesstoken"),
            no_schema("keys", "GET", "/keys")
        ]),
    )])
    .await;
    assert!(snapshot.complete(), "{:?}", refusal(&snapshot, "/auth"));
    let address = gateway_at(snapshot).await;

    let (status, _, text) = exchange(
        "GET",
        format!("http://{address}/auth/accesstoken?dropped=1"),
        &[("grant_type", "client_credentials"), ("x-tenant", "t1")],
        "",
    )
    .await;
    assert_eq!(status, Status::OK, "{text}");
    // The operation's rewrite replaced the route's whole: its path, no unmatched parameters, and a
    // query built from headers — the absent `scope` header renders empty, as GetValueOrDefault did.
    assert!(
        text.starts_with("GET /backend/oauth/token?grant_type=client_credentials&scope= "),
        "{text}"
    );
    assert!(text.contains("route=t1"), "{text}");

    // An operation without its own rewrite keeps the route's.
    let (status, _, text) =
        exchange("GET", format!("http://{address}/auth/keys?kept=1"), &[], "").await;
    assert_eq!(status, Status::OK, "{text}");
    assert!(text.starts_with("GET /backend/keys?kept=1 "), "{text}");
}

#[tokio::test]
async fn a_template_may_not_read_a_stripped_credential_or_a_framing_header() {
    let backend = "127.0.0.1:9".parse().unwrap();
    let snapshot = compile(vec![
        route_with_policy(
            backend,
            "/copy-key",
            "rest",
            json!({"auth.subscriptionKey":{"in":"header","name":"X-Api-Key"},
                "headers.request":{"set":{"X-Copy":"${header.X-Api-Key}"}}}),
        ),
        route_with_policy(
            backend,
            "/forwarded",
            "rest",
            json!({"auth.subscriptionKey":{"in":"header","name":"X-Api-Key","forwardCredentials":true},
                "headers.request":{"set":{"X-Copy":"${header.x-api-key}"}}}),
        ),
        route_with_policy(
            backend,
            "/framing",
            "rest",
            json!({"rewrite":{"query":{"set":{"n":"${header.content-length}"}}}}),
        ),
    ])
    .await;
    assert_eq!(
        refusal(&snapshot, "/copy-key"),
        Some("request header template reads a credential")
    );
    assert_eq!(refusal(&snapshot, "/forwarded"), None);
    assert_eq!(
        refusal(&snapshot, "/framing"),
        Some("unsupported request header template")
    );
}

/// `Authorization: Bearer <key>` as the subscription key, which the predecessor moved into
/// `Ocp-Apim-Subscription-Key` with `Headers.GetValueOrDefault("Authorization").Remove(0,7)`.
#[tokio::test]
async fn a_subscription_key_is_read_from_a_bearer_authorization_header() {
    let backend = echo_backend().await;
    let hash = |key: &str| format!("sha256:{:x}", Sha256::digest(key.as_bytes()));
    let mut route = route_with_policy(
        backend,
        "/llm",
        "rest",
        json!({"auth.subscriptionKey":{"in":"header","name":"Authorization","scheme":"Bearer"}}),
    );
    route["productIds"] = json!(["p1"]);
    let snapshot = compile_with(
        vec![route],
        json!([{"id":"sub_1","productId":"p1","keyHashes":[hash("good-key")]}]),
    )
    .await;
    assert!(snapshot.complete(), "{:?}", refusal(&snapshot, "/llm"));
    let address = gateway_at(snapshot).await;
    let call = |authorization: Option<&'static str>| async move {
        let headers: Vec<(&str, &str)> = authorization
            .map(|value| ("authorization", value))
            .into_iter()
            .collect();
        exchange("GET", format!("http://{address}/llm/models"), &headers, "").await
    };

    let (status, _, text) = call(Some("Bearer good-key")).await;
    assert_eq!(status, Status::OK, "{text}");
    // The scheme is case-insensitive.
    assert_eq!(call(Some("bearer good-key")).await.0, Status::OK);
    // The bare key, or the key under another scheme, is no key at all.
    for refused in [
        Some("good-key"),
        Some("Basic good-key"),
        Some("Bearer "),
        None,
    ] {
        let (status, _, text) = call(refused).await;
        assert_eq!(status, Status::UNAUTHORIZED, "{refused:?}: {text}");
        assert!(text.contains("as \\\"Bearer <key>\\\""), "{text}");
    }
    assert_eq!(call(Some("Bearer wrong-key")).await.0, Status::UNAUTHORIZED);

    let other = compile(vec![route_with_policy(
        backend,
        "/q",
        "rest",
        json!({"auth.subscriptionKey":{"in":"query","name":"k","scheme":"Bearer"}}),
    )])
    .await;
    assert_eq!(
        refusal(&other, "/q"),
        Some("unsupported subscription key scheme")
    );
}

/// The vehicle lookup's `set-body` over `Body.As<JObject>()["data"][0]`, as a reshape.
#[tokio::test]
async fn a_json_answer_is_selected_stamped_shortened_and_renamed() {
    let (backend, _server) = local_http(|request, _| async move {
        let (status, body) = if request.uri().path().ends_with("/missing") {
            (Status::NOT_FOUND, r#"{"data":[{"country":"CZE"}]}"#)
        } else if request.uri().path().ends_with("/text") {
            (Status::OK, "not json")
        } else {
            (
                Status::OK,
                r#"{"data":[{"vin":"TMB1","country":"CZE","motorNumber":"M-1"},{"vin":"other"}]}"#,
            )
        };
        let mut reply = response(status, "application/json", body.into());
        reply
            .headers_mut()
            .insert("etag", HeaderValue::from_static("\"backend\""));
        reply
    })
    .await;
    let snapshot = compile(vec![route_with_policy(
        backend,
        "/vehicles",
        "rest",
        json!({"transform":{"reshape":{
            "select":"/data/0",
            "set":{"/brandId":"C","/brandName":"SKODA"},
            "truncate":{"/country":2},
            "rename":{"/motorNumber":"motorNr"}}}}),
    )])
    .await;
    assert!(snapshot.complete(), "{:?}", refusal(&snapshot, "/vehicles"));
    let address = gateway_at(snapshot).await;

    let (status, headers, text) =
        exchange("GET", format!("http://{address}/vehicles/TMB1"), &[], "").await;
    assert_eq!(status, Status::OK, "{text}");
    assert_eq!(
        serde_json::from_str::<Value>(&text).unwrap(),
        json!({"vin":"TMB1","country":"CZ","motorNr":"M-1","brandId":"C","brandName":"SKODA"})
    );
    assert_eq!(headers["content-length"], text.len().to_string());
    assert!(
        headers.get("etag").is_none(),
        "the backend's etag described another body"
    );

    // An error answer is the backend's account of a failure, and is not reshaped.
    let (status, _, text) =
        exchange("GET", format!("http://{address}/vehicles/missing"), &[], "").await;
    assert_eq!(status, Status::NOT_FOUND);
    assert_eq!(text, r#"{"data":[{"country":"CZE"}]}"#);
    // A body that is not JSON goes as it was read.
    let (_, _, text) = exchange("GET", format!("http://{address}/vehicles/text"), &[], "").await;
    assert_eq!(text, "not json");

    let refused = compile(vec![
        route_with_policy(
            "127.0.0.1:9".parse().unwrap(),
            "/rpc",
            "mcp",
            json!({"transform":{"reshape":{"select":""}}}),
        ),
        route_with_policy(
            "127.0.0.1:9".parse().unwrap(),
            "/sse",
            "rest",
            json!({"transform":{"reshape":{"select":""}},"passthrough":{"sse":true}}),
        ),
        route_with_policy(
            "127.0.0.1:9".parse().unwrap(),
            "/empty",
            "rest",
            json!({"transform":{"reshape":{}}}),
        ),
    ])
    .await;
    assert!(refusal(&refused, "/rpc").is_some());
    assert_eq!(
        refusal(&refused, "/sse"),
        Some("unsupported stream policy combination")
    );
    assert_eq!(refusal(&refused, "/empty"), Some("empty JSON reshape"));
}
