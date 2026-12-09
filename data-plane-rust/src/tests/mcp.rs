//! The MCP family: a publisher's MCP server served through the gateway. The document is the control
//! plane's own answer, written by `test/mcp.test.ts` (`testdata/mcp.json`). Three routes: `/mcp` is
//! plain, `/mcp-sse` has `passthrough.sse`, and `/mcp-limited` rate-limits `tools/call:getPet` once a
//! minute. The origin is a fake of the demo server (`tools/mcp/server.ts`): the handshake mints a
//! session, every later call must carry it, and three tools answer.

use super::*;
use futures_util::StreamExt;
use http_body_util::{BodyExt, StreamBody};
use hyper::{body::Frame, header};
use time::{Duration as TimeDuration, OffsetDateTime};

const MCP: &str = include_str!("../testdata/mcp.json");
/// The compiled schema the routes reference, served by digest (`test/mcp.test.ts`).
const MCP_ARTIFACT: &str = include_str!("../testdata/mcp_artifact.json");

const SESSION: &str = "fixture-session";

const INITIALIZE: &str = r#"{"jsonrpc":"2.0","id":0,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{}}}"#;

const GET_PET: &str = r#"{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"getPet","arguments":{"petId":1}}}"#;

fn rpc_ok(id: Value, result: Value) -> Response<Body> {
    response(
        Status::OK,
        "application/json; charset=utf-8",
        json!({"jsonrpc": "2.0", "id": id, "result": result})
            .to_string()
            .into(),
    )
}

fn rpc_error(status: Status, id: Value, code: i32, message: &str) -> Response<Body> {
    response(
        status,
        "application/json; charset=utf-8",
        json!({"jsonrpc": "2.0", "id": id, "error": {"code": code, "message": message}})
            .to_string()
            .into(),
    )
}

/// The demo server, as the gateway can see it.
fn fake_mcp(request: &Seen) -> Response<Body> {
    match request.method.as_str() {
        "GET" => {
            if !request
                .header("accept")
                .is_some_and(|accept| accept.contains("text/event-stream"))
            {
                return response(Status::METHOD_NOT_ALLOWED, "text/plain", Bytes::new());
            }
            // The stream opens and stays open until the gateway lets go of it.
            let frames = futures_util::stream::iter([Ok::<_, BoxError>(Frame::data(
                Bytes::from_static(b": open\n\n"),
            ))])
            .chain(futures_util::stream::pending());
            let mut reply = Response::new(StreamBody::new(frames).boxed_unsync());
            reply.headers_mut().insert(
                header::CONTENT_TYPE,
                HeaderValue::from_static("text/event-stream"),
            );
            reply
        }
        "DELETE" => response(Status::NO_CONTENT, "text/plain", Bytes::new()),
        _ => post(request),
    }
}

fn post(request: &Seen) -> Response<Body> {
    let frame: Value = serde_json::from_slice(&request.body).unwrap_or(Value::Null);
    let method = frame["method"].as_str().unwrap_or_default();
    let id = frame["id"].clone();
    if method == "initialize" {
        let mut reply = rpc_ok(
            id,
            json!({
                "protocolVersion": "2025-06-18",
                "serverInfo": {"name": "petstore-mcp", "version": "1.0.0"},
                "capabilities": {"tools": {"listChanged": false}, "resources": {}, "prompts": {}},
            }),
        );
        reply
            .headers_mut()
            .insert("mcp-session-id", HeaderValue::from_static(SESSION));
        return reply;
    }
    if method.starts_with("notifications/") {
        return response(Status::ACCEPTED, "text/plain", Bytes::new());
    }
    if request.header("mcp-session-id") != Some(SESSION) {
        return rpc_error(
            Status::NOT_FOUND,
            id,
            -32001,
            "mcp-session-id is missing or unknown; call initialize first",
        );
    }
    match method {
        "tools/list" => rpc_ok(
            id,
            json!({"tools": [
                {"name": "getPet", "inputSchema": {"type": "object", "required": ["petId"], "additionalProperties": false,
                    "properties": {"petId": {"type": "integer", "minimum": 1}}}},
                {"name": "addPet", "inputSchema": {"type": "object", "required": ["name"], "additionalProperties": false,
                    "properties": {"name": {"type": "string"}}}},
                {"name": "listInventory", "inputSchema": {"type": "object", "additionalProperties": false, "properties": {}}},
            ]}),
        ),
        "tools/call" => {
            let name = frame["params"]["name"].as_str().unwrap_or_default();
            match name {
                "getPet" => rpc_ok(
                    id,
                    json!({"content": [{"type": "text", "text": json!({"id": 1, "name": "doggie", "status": "available"}).to_string()}], "isError": false}),
                ),
                "listInventory" => rpc_ok(
                    id,
                    json!({"content": [{"type": "text", "text": json!({"available": 1, "pending": 1, "sold": 1}).to_string()}], "isError": false}),
                ),
                _ => rpc_error(Status::OK, id, -32602, &format!("no tool named {name}")),
            }
        }
        "resources/read" => rpc_error(Status::OK, id, -32602, "no resource pet://nope"),
        _ => rpc_error(Status::OK, id, -32601, &format!("no method {method}")),
    }
}

/// The gateway serving the MCP fixture, polled once, against `origin`.
async fn served(origin: SocketAddr) -> Plane {
    let mut plane = Plane::start_with_artifacts(&[MCP], origin, &[MCP_ARTIFACT]).await;
    assert!(plane.poll().await.unwrap());
    plane
}

/// One POST as `api`'s subscriber, with `body` as the JSON-RPC document.
async fn rpc(plane: &Plane, api: &str, body: &str, headers: &[(&str, &str)]) -> Answer {
    let key = fixture_key(api);
    let mut all = vec![
        ("x-api-key", key.as_str()),
        ("content-type", "application/json"),
    ];
    all.extend_from_slice(headers);
    call(plane.address, "POST", &at(&format!("/{api}")), &all, body).await
}

/// The session a handshake minted, as the next calls must carry it.
async fn session(plane: &Plane, api: &str) -> String {
    let answer = rpc(plane, api, INITIALIZE, &[]).await;
    assert_eq!(answer.status, StatusCode::OK);
    answer
        .header("mcp-session-id")
        .expect("initialize mints a session")
        .to_owned()
}

/// The `tools/call` series the gateway counted, as its telemetry reports them a minute from now.
fn outcomes(plane: &Plane) -> Vec<(String, u64)> {
    let report = plane.gateway.telemetry.report(
        OffsetDateTime::now_utc() + TimeDuration::seconds(120),
        100,
        1 << 20,
    );
    report.value["windows"]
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
        .collect()
}

#[tokio::test]
async fn initialize_tools_list_and_tools_call_work_through_the_gateway() {
    let origin = Backend::respond(fake_mcp).await;
    let plane = served(origin.addr).await;

    let init = rpc(&plane, "mcp", INITIALIZE, &[]).await;
    assert_eq!(init.status, StatusCode::OK);
    let session = init
        .header("mcp-session-id")
        .expect("the session header comes back")
        .to_owned();
    assert_eq!(
        init.json()["result"]["serverInfo"],
        json!({"name": "petstore-mcp", "version": "1.0.0"})
    );

    let headers = [("mcp-session-id", session.as_str())];
    let listed = rpc(
        &plane,
        "mcp",
        r#"{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}"#,
        &headers,
    )
    .await;
    assert_eq!(listed.status, StatusCode::OK);
    let mut names: Vec<String> = listed.json()["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|tool| tool["name"].as_str().unwrap().to_owned())
        .collect();
    names.sort();
    assert_eq!(names, vec!["addPet", "getPet", "listInventory"]);

    let called = rpc(&plane, "mcp", GET_PET, &headers).await;
    assert_eq!(called.status, StatusCode::OK);
    let text = called.json()["result"]["content"][0]["text"]
        .as_str()
        .unwrap()
        .to_owned();
    assert_eq!(
        serde_json::from_str::<Value>(&text).unwrap(),
        json!({"id": 1, "name": "doggie", "status": "available"})
    );

    // The session was carried to the server on every call after the handshake, untouched.
    let carried = origin.requests();
    assert!(
        carried
            .iter()
            .skip(1)
            .all(|seen| seen.header("mcp-session-id") == Some(session.as_str()))
    );
}

#[tokio::test]
async fn a_rejection_is_a_json_rpc_error_not_problem_json() {
    let origin = Backend::respond(fake_mcp).await;
    let plane = served(origin.addr).await;

    let answer = call(
        plane.address,
        "POST",
        &at("/mcp"),
        &[("content-type", "application/json")],
        r#"{"jsonrpc":"2.0","id":7,"method":"tools/list","params":{}}"#,
    )
    .await;
    assert_eq!(answer.status, StatusCode::UNAUTHORIZED);
    assert!(
        answer
            .header("content-type")
            .is_some_and(|value| value.contains("application/json"))
    );
    let body = answer.json();
    assert_eq!(body["jsonrpc"], "2.0");
    assert_eq!(body["error"]["code"], -32001);
    assert!(body.get("type").is_none());
    // Authentication is decided before the body is parsed, so there is no id to answer with.
    assert!(body["id"].is_null());
    assert!(origin.requests().is_empty());
}

#[tokio::test]
async fn each_tools_input_schema_is_enforced_before_the_server_is_reached() {
    let origin = Backend::respond(fake_mcp).await;
    let plane = served(origin.addr).await;

    let answer = rpc(
        &plane,
        "mcp",
        r#"{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"getPet","arguments":{"petId":"one"}}}"#,
        &[],
    )
    .await;
    assert_eq!(answer.status, StatusCode::BAD_REQUEST);
    let error = &answer.json()["error"];
    assert_eq!(error["code"], -32602);
    assert!(error["message"].as_str().unwrap().contains("petId"));
    // Rejected at the gateway, so the server never saw it, and the id is the request's.
    assert!(origin.requests().is_empty());
    assert_eq!(answer.json()["id"], 4);
}

#[tokio::test]
async fn an_unknown_tool_and_an_unknown_method_are_32601_and_never_reach_the_server() {
    let origin = Backend::respond(fake_mcp).await;
    let plane = served(origin.addr).await;

    let unknown_tool = rpc(
        &plane,
        "mcp",
        r#"{"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"deletePet","arguments":{}}}"#,
        &[],
    )
    .await;
    assert_eq!(unknown_tool.status, StatusCode::NOT_FOUND);
    assert_eq!(unknown_tool.json()["error"]["code"], -32601);

    let unknown_method = rpc(
        &plane,
        "mcp",
        r#"{"jsonrpc":"2.0","id":6,"method":"sampling/createMessage"}"#,
        &[],
    )
    .await;
    assert_eq!(unknown_method.status, StatusCode::NOT_FOUND);
    assert_eq!(unknown_method.json()["error"]["code"], -32601);
    assert!(origin.requests().is_empty());
}

#[tokio::test]
#[ignore = "parity: an unknown RPC selector is answered 'Operation not found' (data-plane-rust main.rs:1500); bun names it: '\"tools/call:deletePet\" is not an operation this API declares' (data-plane/src/pipeline/operation.ts:140)"]
async fn an_unknown_tool_names_the_selector_it_did_not_find() {
    let origin = Backend::respond(fake_mcp).await;
    let plane = served(origin.addr).await;
    let answer = rpc(
        &plane,
        "mcp",
        r#"{"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"deletePet","arguments":{}}}"#,
        &[],
    )
    .await;
    assert!(
        answer.json()["error"]["message"]
            .as_str()
            .unwrap()
            .contains("tools/call:deletePet")
    );
}

#[tokio::test]
async fn a_batch_is_refused_rather_than_partly_applied() {
    let origin = Backend::respond(fake_mcp).await;
    let plane = served(origin.addr).await;
    let answer = rpc(
        &plane,
        "mcp",
        r#"[{"jsonrpc":"2.0","id":1,"method":"ping"},{"jsonrpc":"2.0","id":2,"method":"ping"}]"#,
        &[],
    )
    .await;
    assert_eq!(answer.status, StatusCode::BAD_REQUEST);
    assert_eq!(answer.json()["error"]["code"], -32600);
    assert!(origin.requests().is_empty());
}

#[tokio::test]
#[ignore = "parity: a batch is refused as 'Expected a single JSON-RPC 2.0 request' (data-plane-rust rpc.rs:88-92); bun says 'batched JSON-RPC' (data-plane parseRpc)"]
async fn a_batch_says_that_it_is_a_batch() {
    let origin = Backend::respond(fake_mcp).await;
    let plane = served(origin.addr).await;
    let answer = rpc(
        &plane,
        "mcp",
        r#"[{"jsonrpc":"2.0","id":1,"method":"ping"},{"jsonrpc":"2.0","id":2,"method":"ping"}]"#,
        &[],
    )
    .await;
    assert!(
        answer.json()["error"]["message"]
            .as_str()
            .unwrap()
            .contains("batched JSON-RPC")
    );
}

#[tokio::test]
async fn a_body_that_is_not_json_is_32700_and_json_that_is_not_a_request_is_32600() {
    let origin = Backend::respond(fake_mcp).await;
    let plane = served(origin.addr).await;

    let garbled = rpc(
        &plane,
        "mcp",
        r#"{"jsonrpc": "2.0", "id": 1, "method": "#,
        &[],
    )
    .await;
    assert_eq!(garbled.status, StatusCode::BAD_REQUEST);
    assert_eq!(garbled.json()["error"]["code"], -32700);
    // Nothing was parsed, so there is no id to answer with.
    assert!(garbled.json()["id"].is_null());

    let not_a_request = rpc(&plane, "mcp", r#"{"id":2,"method":"tools/list"}"#, &[]).await;
    assert_eq!(not_a_request.status, StatusCode::BAD_REQUEST);
    assert_eq!(not_a_request.json()["error"]["code"], -32600);
    assert!(origin.requests().is_empty());
}

#[tokio::test]
#[ignore = "parity: a non-request names no field (data-plane-rust rpc.rs:88-92 says 'Expected a single JSON-RPC 2.0 request'); bun names the '\"jsonrpc\": \"2.0\"' member (data-plane parseRpc)"]
async fn a_non_request_says_what_a_request_must_carry() {
    let origin = Backend::respond(fake_mcp).await;
    let plane = served(origin.addr).await;
    let answer = rpc(&plane, "mcp", r#"{"id":2,"method":"tools/list"}"#, &[]).await;
    assert!(
        answer.json()["error"]["message"]
            .as_str()
            .unwrap()
            .contains("\"jsonrpc\": \"2.0\"")
    );
}

#[tokio::test]
async fn a_json_rpc_error_from_the_server_is_200_and_counted_as_rpc_error() {
    let origin = Backend::respond(fake_mcp).await;
    let plane = served(origin.addr).await;
    let headers = session(&plane, "mcp").await;
    let answer = rpc(
        &plane,
        "mcp",
        r#"{"jsonrpc":"2.0","id":8,"method":"resources/read","params":{"uri":"pet://nope"}}"#,
        &[("mcp-session-id", headers.as_str())],
    )
    .await;
    // The server is working; the answer is "no". Both facts survive the proxy.
    assert_eq!(answer.status, StatusCode::OK);
    assert_eq!(answer.json()["error"]["code"], -32602);

    let seen = outcomes(&plane);
    assert!(seen.contains(&("rpc-error".to_owned(), 200)), "{seen:?}");
    assert!(!seen.iter().any(|(outcome, _)| outcome == "upstream-error"));
}

#[tokio::test]
async fn per_operation_policy_is_per_tool() {
    let origin = Backend::respond(fake_mcp).await;
    let plane = served(origin.addr).await;
    let headers = session(&plane, "mcp-limited").await;
    let headers = [("mcp-session-id", headers.as_str())];

    assert_eq!(
        rpc(&plane, "mcp-limited", GET_PET, &headers).await.status,
        StatusCode::OK
    );
    let limited = rpc(&plane, "mcp-limited", GET_PET, &headers).await;
    assert_eq!(limited.status, StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(limited.json()["error"]["code"], -32003);

    // A different tool on the same route is unaffected: the limit is the operation's.
    let other = rpc(
        &plane,
        "mcp-limited",
        r#"{"jsonrpc":"2.0","id":10,"method":"tools/call","params":{"name":"listInventory","arguments":{}}}"#,
        &headers,
    )
    .await;
    assert_eq!(other.status, StatusCode::OK);
}

#[tokio::test]
async fn get_without_passthrough_sse_is_405() {
    let origin = Backend::respond(fake_mcp).await;
    let plane = served(origin.addr).await;
    let key = fixture_key("mcp");
    let answer = call(
        plane.address,
        "GET",
        &at("/mcp"),
        &[("x-api-key", key.as_str()), ("accept", "text/event-stream")],
        "",
    )
    .await;
    assert_eq!(answer.status, StatusCode::METHOD_NOT_ALLOWED);
    assert_eq!(answer.json()["error"]["code"], -32600);
}

#[tokio::test]
#[ignore = "parity: GET on an mcp route without passthrough.sse answers 'This RPC route accepts POST' (data-plane-rust main.rs:1439); bun names passthrough.sse (data-plane/src/pipeline/operation.ts:152-154)"]
async fn get_without_passthrough_sse_says_what_would_enable_it() {
    let origin = Backend::respond(fake_mcp).await;
    let plane = served(origin.addr).await;
    let key = fixture_key("mcp");
    let answer = call(
        plane.address,
        "GET",
        &at("/mcp"),
        &[("x-api-key", key.as_str()), ("accept", "text/event-stream")],
        "",
    )
    .await;
    assert!(
        answer.json()["error"]["message"]
            .as_str()
            .unwrap()
            .contains("passthrough.sse")
    );
}

#[tokio::test]
async fn with_passthrough_sse_the_server_stream_is_proxied_and_delete_ends_the_session() {
    let origin = Backend::respond(fake_mcp).await;
    let plane = served(origin.addr).await;
    let key = fixture_key("mcp-sse");

    let request = Request::builder()
        .method("GET")
        .uri(format!("http://{}{}", plane.address, at("/mcp-sse")))
        .header("x-api-key", key.as_str())
        .header("accept", "text/event-stream")
        .body(full(Bytes::new()))
        .unwrap();
    let mut stream = client().request(request).await.unwrap();
    assert_eq!(stream.status(), StatusCode::OK);
    assert!(
        stream.headers()["content-type"]
            .to_str()
            .unwrap()
            .contains("text/event-stream")
    );
    let first = stream
        .body_mut()
        .frame()
        .await
        .expect("the stream opens")
        .unwrap()
        .into_data()
        .unwrap();
    assert_eq!(first, Bytes::from_static(b": open\n\n"));
    assert_eq!(
        plane
            .gateway
            .streams
            .load(std::sync::atomic::Ordering::Relaxed),
        1
    );
    drop(stream);

    let ended = call(
        plane.address,
        "DELETE",
        &at("/mcp-sse"),
        &[("x-api-key", key.as_str()), ("mcp-session-id", "whatever")],
        "",
    )
    .await;
    assert_eq!(ended.status, StatusCode::NO_CONTENT);
}
