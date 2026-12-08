//! A generated MCP server (mcp-from-rest): the gateway is the MCP server, and each `tools/call` is one
//! REST request.
//!
//! The control plane derives the mapping once, from the REST operation (`shared/mcp-rest.ts`), and
//! writes it into the configuration document. This module reads that mapping and does three things
//! with it, none of which needs the OpenAPI document again:
//!
//!  - answers the protocol methods that have no backend (`initialize`, `ping`, `tools/list`, and the
//!    client's notifications), from the server identity and tool list the document carries;
//!  - turns a `tools/call`'s arguments into the HTTP request the operation describes, refusing an
//!    argument it cannot send faithfully as an invalid-params error before anything reaches the backend;
//!  - turns the backend's answer into the MCP result, where a non-2xx status is a tool error
//!    (`isError: true`) and not a protocol error.
//!
//! What stays a protocol error is what the gateway itself got wrong: an unknown method, invalid
//! arguments, or a backend that could not be reached. Those are answered by the ordinary JSON-RPC
//! error path in `main.rs`.

use bytes::Bytes;
use hyper::{
    Method, StatusCode,
    header::{HeaderName, HeaderValue},
};
use percent_encoding::{AsciiSet, NON_ALPHANUMERIC, utf8_percent_encode};
use serde::Deserialize;
use serde_json::{Map, Value, json};

/// The protocol versions `initialize` answers, newest first. A client asking for another gets the newest,
/// which is the server's own answer to negotiation: the client then decides whether it can proceed.
pub const SUPPORTED_PROTOCOLS: [&str; 2] = ["2025-06-18", "2025-03-26"];

/// The characters left as they are in a path segment or a query component: RFC 3986's unreserved set.
/// Everything else is percent-encoded, so an argument can never add a `/`, a `?` or a `#`.
const COMPONENT: &AsciiSet = &NON_ALPHANUMERIC
    .remove(b'-')
    .remove(b'.')
    .remove(b'_')
    .remove(b'~');

/// Header names a tool call may not set. The control plane refuses them when it derives a tool; the list
/// is repeated here because a document is not trusted to have been derived by it. Keep it in step with
/// `RESERVED_HEADERS` in `shared/mcp-rest.ts`.
const RESERVED_HEADERS: [&str; 18] = [
    "authorization",
    "proxy-authorization",
    "cookie",
    "host",
    "content-length",
    "content-type",
    "transfer-encoding",
    "connection",
    "keep-alive",
    "te",
    "trailer",
    "upgrade",
    "expect",
    "proxy-connection",
    "forwarded",
    "x-request-id",
    "traceparent",
    "tracestate",
];

pub fn reserved_header(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    RESERVED_HEADERS.contains(&lower.as_str()) || lower.starts_with("x-forwarded-")
}

// ------------------------------------------------------------------------------- the document

/// `route.mcp` as the document writes it. Absent on a passthrough server.
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WireMcp {
    pub generated: Option<WireGenerated>,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WireGenerated {
    server_info: Value,
    tools: Vec<Value>,
}

/// One tool operation's REST request, as the document writes it (`binding.rest`).
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WireRest {
    method: String,
    path: String,
    #[serde(default)]
    arguments: Vec<WireArgument>,
    #[serde(default)]
    body: bool,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WireArgument {
    argument: String,
    #[serde(rename = "in")]
    location: String,
    name: String,
    #[serde(default)]
    required: bool,
}

// ------------------------------------------------------------------------------- compiled

/// A generated server's identity and tool list, compiled once per activation. The tool list is kept as
/// text because `tools/list` is answered by splicing it into an envelope, not by re-serializing it.
pub struct Generated {
    server: Value,
    tools: String,
}

impl Generated {
    pub fn compile(wire: WireGenerated) -> Result<Self, &'static str> {
        let named = wire
            .server_info
            .get("name")
            .and_then(Value::as_str)
            .is_some_and(|name| !name.is_empty());
        if !named || !wire.server_info.is_object() {
            return Err("generated MCP server has no name");
        }
        if !wire
            .tools
            .iter()
            .all(|tool| tool.get("name").and_then(Value::as_str).is_some())
        {
            return Err("generated MCP tool has no name");
        }
        let tools =
            serde_json::to_string(&wire.tools).map_err(|_| "generated MCP tools are not JSON")?;
        Ok(Self {
            server: wire.server_info,
            tools,
        })
    }

    /// The answer to a protocol method this server answers itself, or `None` when the method is not one
    /// of them. `body` is the whole request, read only for `initialize`'s requested version.
    pub fn answer(&self, selector: &str, id: &Value, body: &[u8]) -> Option<Reply> {
        match selector {
            "initialize" => {
                let version = requested_protocol(body).unwrap_or(SUPPORTED_PROTOCOLS[0]);
                let result = json!({
                    "protocolVersion": version,
                    "capabilities": {"tools": {"listChanged": false}},
                    "serverInfo": self.server,
                });
                Some(Reply::Json(envelope(id, &result.to_string())))
            }
            "ping" => Some(Reply::Json(envelope(id, "{}"))),
            // A cursor is not offered, so a list is always whole; a cursor a client sends is ignored.
            "tools/list" => Some(Reply::Json(envelope(
                id,
                &format!("{{\"tools\":{}}}", self.tools),
            ))),
            // A notification has no answer: the gateway acknowledges it and the client moves on.
            selector if selector.starts_with("notifications/") => Some(Reply::Accepted),
            _ => None,
        }
    }
}

/// What the gateway answers a protocol method with, before the HTTP layer adds the envelope.
pub enum Reply {
    Json(Vec<u8>),
    /// `202 Accepted` with no body, for a notification.
    Accepted,
}

/// One tool's REST request, ready to build a call from. Its method, path template and argument locations
/// are fixed here; a call only supplies values.
pub struct RestCall {
    method: Method,
    segments: Vec<Segment>,
    arguments: Vec<Argument>,
    body: bool,
}

enum Segment {
    Literal(String),
    /// The argument whose value fills `{name}`.
    Parameter(String),
}

struct Argument {
    argument: String,
    location: Location,
    name: String,
    required: bool,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Location {
    Path,
    Query,
    Header,
}

impl RestCall {
    pub fn compile(wire: WireRest) -> Result<Self, &'static str> {
        let method = Method::from_bytes(wire.method.to_ascii_uppercase().as_bytes())
            .map_err(|_| "invalid REST method")?;
        if !wire.path.starts_with('/') || wire.path.contains(['?', '#']) {
            return Err("invalid REST path");
        }
        let segments = template(&wire.path)?;
        let mut arguments = Vec::with_capacity(wire.arguments.len());
        for argument in wire.arguments {
            let location = match argument.location.as_str() {
                "path" => Location::Path,
                "query" => Location::Query,
                "header" => Location::Header,
                _ => return Err("unsupported REST argument location"),
            };
            match location {
                Location::Path => {
                    let templated = segments
                        .iter()
                        .any(|segment| matches!(segment, Segment::Parameter(name) if *name == argument.argument));
                    if !templated {
                        return Err("path argument is not in the path template");
                    }
                }
                Location::Header => {
                    if reserved_header(&argument.name)
                        || crate::config::parse_header(&argument.name).is_err()
                    {
                        return Err("reserved header argument");
                    }
                }
                Location::Query => {}
            }
            arguments.push(Argument {
                argument: argument.argument,
                location,
                name: argument.name,
                required: argument.required,
            });
        }
        for segment in &segments {
            if let Segment::Parameter(name) = segment
                && !arguments.iter().any(|argument| {
                    argument.location == Location::Path && argument.argument == *name
                })
            {
                return Err("path parameter is not declared");
            }
        }
        Ok(Self {
            method,
            segments,
            arguments,
            body: wire.body,
        })
    }

    /// The HTTP request one `tools/call` body makes. `Err` names the argument that cannot be sent, and
    /// becomes an invalid-params error: the call is refused before the backend sees it.
    pub fn build(&self, call: &[u8]) -> Result<Mapped, String> {
        let arguments = arguments_of(call)?;
        let headers_in = match arguments.get("headers") {
            None | Some(Value::Null) => Map::new(),
            Some(Value::Object(map)) => map.clone(),
            Some(_) => return Err("headers must be an object".into()),
        };

        let mut path = String::new();
        for segment in &self.segments {
            match segment {
                Segment::Literal(text) => path.push_str(text),
                Segment::Parameter(name) => {
                    let text = scalar(arguments.get(name)).ok_or_else(|| {
                        format!(
                            "argument {name} is required, and must be a string, number or boolean"
                        )
                    })?;
                    // The one spelling a segment cannot carry: "." and ".." name the parent, so an
                    // argument of that value would send the call somewhere the operation does not reach.
                    if text == "." || text == ".." {
                        return Err(format!("argument {name} cannot be a path segment"));
                    }
                    path.push_str(&utf8_percent_encode(&text, COMPONENT).to_string());
                }
            }
        }

        let mut query: Vec<String> = Vec::new();
        let mut headers = Vec::new();
        for argument in &self.arguments {
            match argument.location {
                Location::Path => {}
                Location::Query => {
                    // A list is sent as the parameter repeated, which is the form-style default for query
                    // arrays; anything that is neither a scalar nor a list of scalars is refused.
                    let values: Vec<String> = match arguments.get(&argument.argument) {
                        None | Some(Value::Null) => Vec::new(),
                        Some(Value::Array(items)) => items
                            .iter()
                            .map(|item| scalar(Some(item)))
                            .collect::<Option<Vec<_>>>()
                            .ok_or_else(|| {
                                format!(
                                    "argument {} must hold only strings, numbers or booleans",
                                    argument.argument
                                )
                            })?,
                        Some(other) => vec![scalar(Some(other)).ok_or_else(|| {
                            format!(
                                "argument {} must be a string, number or boolean",
                                argument.argument
                            )
                        })?],
                    };
                    if values.is_empty() && argument.required {
                        return Err(format!("argument {} is required", argument.argument));
                    }
                    for text in values {
                        query.push(format!(
                            "{}={}",
                            utf8_percent_encode(&argument.name, COMPONENT),
                            utf8_percent_encode(&text, COMPONENT)
                        ));
                    }
                }
                Location::Header => {
                    let Some(text) = scalar(headers_in.get(&argument.argument)) else {
                        if argument.required {
                            return Err(format!("header {} is required", argument.argument));
                        }
                        continue;
                    };
                    let name = HeaderName::from_bytes(argument.name.as_bytes()).map_err(|_| {
                        format!("header {} is not a valid header name", argument.name)
                    })?;
                    let value = HeaderValue::from_str(&text)
                        .map_err(|_| format!("header {} has an invalid value", argument.name))?;
                    headers.push((name, value));
                }
            }
        }

        let body = if self.body {
            match arguments.get("body") {
                None | Some(Value::Null) => None,
                Some(value) => Some(Bytes::from(
                    serde_json::to_vec(value)
                        .map_err(|_| "argument body is not JSON".to_owned())?,
                )),
            }
        } else {
            None
        };

        Ok(Mapped {
            method: self.method.clone(),
            path,
            query: (!query.is_empty()).then(|| query.join("&")),
            headers,
            body,
        })
    }
}

/// One tool call, as the HTTP request it becomes. The gateway sends it through the route's ordinary
/// backend machinery, so pooling, timeouts, retries, the breaker and backend credentials all apply.
pub struct Mapped {
    pub method: Method,
    /// The operation's path with its arguments in place, relative to the backend URL.
    pub path: String,
    pub query: Option<String>,
    pub headers: Vec<(HeaderName, HeaderValue)>,
    pub body: Option<Bytes>,
}

/// The backend's answer as an MCP tool result: its body as text, its JSON object (if it is one) as
/// `structuredContent`, and `isError` for any non-2xx status. The status is in the result, not the
/// protocol: a 404 from the API is a tool that answered "no", which a model should read, not a failed call.
pub fn tool_result(
    id: &Value,
    status: StatusCode,
    media: Option<&str>,
    body: &[u8],
) -> Option<Vec<u8>> {
    let mut result = Map::new();
    result.insert(
        "content".into(),
        json!([{"type": "text", "text": String::from_utf8_lossy(body)}]),
    );
    result.insert("isError".into(), json!(!status.is_success()));
    if is_json(media)
        && !body.is_empty()
        && let Ok(Value::Object(object)) = serde_json::from_slice::<Value>(body)
    {
        result.insert("structuredContent".into(), Value::Object(object));
    }
    serde_json::to_vec(&json!({"jsonrpc": "2.0", "id": id, "result": result})).ok()
}

/// A JSON-RPC success envelope around an already-serialized result.
fn envelope(id: &Value, result: &str) -> Vec<u8> {
    let id = serde_json::to_string(id).unwrap_or_else(|_| "null".into());
    format!("{{\"jsonrpc\":\"2.0\",\"id\":{id},\"result\":{result}}}").into_bytes()
}

fn is_json(media: Option<&str>) -> bool {
    media.is_some_and(|media| {
        let base = media
            .split(';')
            .next()
            .unwrap_or_default()
            .trim()
            .to_ascii_lowercase();
        base == "application/json" || base.ends_with("+json")
    })
}

/// The version a client asked for, if it is one this server speaks. The answer is one of the static names,
/// so the caller can hand it straight back in the result.
fn requested_protocol(body: &[u8]) -> Option<&'static str> {
    #[derive(Deserialize)]
    struct Call {
        params: Option<Params>,
    }
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Params {
        protocol_version: Option<String>,
    }
    let parsed: Call = serde_json::from_slice(body).ok()?;
    let version = parsed.params?.protocol_version?;
    SUPPORTED_PROTOCOLS
        .iter()
        .copied()
        .find(|supported| *supported == version)
}

fn arguments_of(call: &[u8]) -> Result<Map<String, Value>, String> {
    #[derive(Deserialize)]
    struct Call {
        params: Option<Params>,
    }
    #[derive(Deserialize)]
    struct Params {
        arguments: Option<Map<String, Value>>,
    }
    let parsed: Call =
        serde_json::from_slice(call).map_err(|_| "params must be an object".to_owned())?;
    Ok(parsed
        .params
        .and_then(|params| params.arguments)
        .unwrap_or_default())
}

fn scalar(value: Option<&Value>) -> Option<String> {
    match value? {
        Value::String(text) => Some(text.clone()),
        Value::Number(number) => Some(number.to_string()),
        Value::Bool(flag) => Some(flag.to_string()),
        _ => None,
    }
}

/// Splits a path template into literal text and `{name}` parameters. An unbalanced brace is refused.
fn template(path: &str) -> Result<Vec<Segment>, &'static str> {
    let mut segments = Vec::new();
    let mut rest = path;
    while let Some(open) = rest.find('{') {
        let (literal, from_open) = rest.split_at(open);
        if literal.contains('}') {
            return Err("unbalanced path template");
        }
        if !literal.is_empty() {
            segments.push(Segment::Literal(literal.to_owned()));
        }
        let close = from_open.find('}').ok_or("unbalanced path template")?;
        let name = &from_open[1..close];
        if name.is_empty() || name.contains('{') {
            return Err("unbalanced path template");
        }
        segments.push(Segment::Parameter(name.to_owned()));
        rest = &from_open[close + 1..];
    }
    if rest.contains('}') {
        return Err("unbalanced path template");
    }
    if !rest.is_empty() {
        segments.push(Segment::Literal(rest.to_owned()));
    }
    Ok(segments)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn wire(method: &str, path: &str, arguments: Value, body: bool) -> WireRest {
        serde_json::from_value(json!({
            "method": method,
            "path": path,
            "arguments": arguments,
            "body": body,
        }))
        .unwrap()
    }

    #[test]
    fn a_path_query_and_header_argument_become_one_request() {
        let call = RestCall::compile(wire(
            "get",
            "/pet/{petId}",
            json!([
                {"argument": "petId", "in": "path", "name": "petId", "required": true},
                {"argument": "limit", "in": "query", "name": "limit", "required": false},
                {"argument": "X-Trace", "in": "header", "name": "X-Trace", "required": false},
            ]),
            false,
        ))
        .unwrap();
        let body = br#"{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"getPet","arguments":{"petId":"a/b c","limit":10,"headers":{"X-Trace":"t1"}}}}"#;
        let mapped = call.build(body).unwrap();
        assert_eq!(mapped.method, Method::GET);
        assert_eq!(mapped.path, "/pet/a%2Fb%20c");
        assert_eq!(mapped.query.as_deref(), Some("limit=10"));
        assert_eq!(mapped.headers.len(), 1);
        assert_eq!(mapped.headers[0].1, "t1");
        assert!(mapped.body.is_none());
    }

    #[test]
    fn a_json_body_is_sent_and_a_missing_path_argument_is_refused() {
        let call = RestCall::compile(wire("POST", "/pet", json!([]), true)).unwrap();
        let mapped = call
            .build(br#"{"params":{"name":"addPet","arguments":{"body":{"name":"Rex"}}}}"#)
            .unwrap();
        assert_eq!(mapped.method, Method::POST);
        assert_eq!(mapped.path, "/pet");
        assert_eq!(
            mapped.body.as_deref(),
            Some(br#"{"name":"Rex"}"#.as_slice())
        );

        let by_id = RestCall::compile(wire(
            "GET",
            "/pet/{petId}",
            json!([{"argument": "petId", "in": "path", "name": "petId", "required": true}]),
            false,
        ))
        .unwrap();
        assert!(
            by_id
                .build(br#"{"params":{"name":"getPet","arguments":{}}}"#)
                .is_err()
        );
        assert!(
            by_id
                .build(br#"{"params":{"name":"getPet","arguments":{"petId":".."}}}"#)
                .is_err()
        );
    }

    #[test]
    fn a_reserved_header_or_a_bad_template_is_refused_at_compile() {
        assert!(
            RestCall::compile(wire(
                "GET",
                "/x",
                json!([{"argument": "auth", "in": "header", "name": "Authorization", "required": false}]),
                false,
            ))
            .is_err()
        );
        assert!(RestCall::compile(wire("GET", "/pet/{petId", json!([]), false)).is_err());
        assert!(RestCall::compile(wire("GET", "/pet/{petId}", json!([]), false)).is_err());
    }

    #[test]
    fn initialize_negotiates_and_notifications_have_no_answer() {
        let generated = Generated::compile(WireGenerated {
            server_info: json!({"name": "petstore-mcp", "version": "v1"}),
            tools: vec![json!({"name": "getPet", "inputSchema": {"type": "object"}})],
        })
        .unwrap();
        let body = br#"{"jsonrpc":"2.0","id":7,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{}}}"#;
        let Some(Reply::Json(bytes)) = generated.answer("initialize", &json!(7), body) else {
            panic!("initialize is answered");
        };
        let reply: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(reply["id"], 7);
        assert_eq!(reply["result"]["protocolVersion"], "2025-03-26");
        assert_eq!(reply["result"]["serverInfo"]["name"], "petstore-mcp");

        let unknown = br#"{"jsonrpc":"2.0","id":8,"method":"initialize","params":{"protocolVersion":"1999-01-01","capabilities":{}}}"#;
        let Some(Reply::Json(bytes)) = generated.answer("initialize", &json!(8), unknown) else {
            panic!("initialize is answered");
        };
        let reply: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(reply["result"]["protocolVersion"], SUPPORTED_PROTOCOLS[0]);

        assert!(matches!(
            generated.answer("notifications/initialized", &Value::Null, b"{}"),
            Some(Reply::Accepted)
        ));
        let Some(Reply::Json(bytes)) = generated.answer("tools/list", &json!(9), b"{}") else {
            panic!("tools/list is answered");
        };
        let reply: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(reply["result"]["tools"][0]["name"], "getPet");
        assert!(
            generated
                .answer("resources/list", &json!(10), b"{}")
                .is_none()
        );
    }

    #[test]
    fn a_backend_status_is_a_tool_error_and_an_object_is_structured() {
        let ok = tool_result(
            &json!(3),
            StatusCode::OK,
            Some("application/json; charset=utf-8"),
            br#"{"id":1}"#,
        )
        .unwrap();
        let ok: Value = serde_json::from_slice(&ok).unwrap();
        assert_eq!(ok["result"]["isError"], false);
        assert_eq!(ok["result"]["structuredContent"]["id"], 1);
        assert_eq!(ok["result"]["content"][0]["text"], r#"{"id":1}"#);

        let missing = tool_result(
            &json!(4),
            StatusCode::NOT_FOUND,
            Some("text/plain"),
            b"no such pet",
        )
        .unwrap();
        let missing: Value = serde_json::from_slice(&missing).unwrap();
        assert_eq!(missing["result"]["isError"], true);
        assert!(missing["result"].get("structuredContent").is_none());
    }
}
