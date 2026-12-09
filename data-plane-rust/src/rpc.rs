use crate::{
    Body,
    exchange::{ValidationDetail, mark_gateway_error},
    problem, problem_with, response, soap_fault, status_title,
    validation::{Issues, SoapVersion},
};
use hyper::{
    Request, Response, StatusCode as Status,
    header::{self, HeaderValue},
};
use serde::Deserialize;
use serde::de::{IgnoredAny, MapAccess, Visitor};
use serde_json::{Value, json, value::RawValue};
use std::borrow::Cow;

pub fn has_reply_error(bytes: &[u8]) -> bool {
    struct ErrorMember;

    impl<'de> Visitor<'de> for ErrorMember {
        type Value = bool;

        fn expecting(&self, out: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            out.write_str("a JSON object")
        }

        fn visit_map<A: MapAccess<'de>>(self, mut fields: A) -> Result<bool, A::Error> {
            let mut found = false;
            while let Some(key) = fields.next_key::<String>()? {
                found |= key == "error";
                fields.next_value::<IgnoredAny>()?;
            }
            Ok(found)
        }
    }

    use serde::Deserializer as _;
    let mut json = serde_json::Deserializer::from_slice(bytes);
    json.deserialize_map(ErrorMember)
        .is_ok_and(|found| found && json.end().is_ok())
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    Mcp,
    A2a,
}

impl Kind {
    pub fn from_route(kind: &str) -> Option<Self> {
        match kind {
            "mcp" => Some(Self::Mcp),
            "a2a" => Some(Self::A2a),
            _ => None,
        }
    }

    pub fn is_stream_method(self, method: &str) -> bool {
        self == Self::A2a && matches!(method, "message/stream" | "tasks/resubscribe")
    }

    /// The protocol's name as the route's kind spells it, for the refusals that name it.
    pub fn name(self) -> &'static str {
        match self {
            Self::Mcp => "mcp",
            Self::A2a => "a2a",
        }
    }
}

/// Why a body is not one JSON-RPC request. The words are Bun's (`shared/jsonrpc.ts`, `parseRpc`), so
/// an operator sees the same sentence from either gateway.
const BATCH: &str = "batched JSON-RPC requests are not accepted: policy, counting and validation apply per \
     call, and a batch would be authorized and counted as one";
const NOT_AN_OBJECT: &str = "expected a JSON-RPC request object";
const VERSION: &str = r#"expected "jsonrpc": "2.0""#;
const METHOD: &str = "expected a method name";

pub struct Call {
    pub selector: String,
    pub id: Value,
}

#[derive(Deserialize)]
struct Envelope<'a> {
    #[serde(borrow)]
    jsonrpc: Cow<'a, str>,
    #[serde(borrow)]
    method: Cow<'a, str>,
    #[serde(borrow)]
    params: Option<&'a RawValue>,
    #[serde(borrow)]
    id: Option<&'a RawValue>,
}

#[derive(Deserialize)]
struct Tool<'a> {
    #[serde(borrow)]
    name: Cow<'a, str>,
}

/// The reason a JSON object is not an envelope: the version member is checked before the method, as
/// Bun's `parseRpc` checks them, and a member the envelope cannot read at all is one of the two.
fn missing_member(body: &[u8]) -> &'static str {
    match serde_json::from_slice::<Value>(body) {
        Ok(Value::Object(fields)) if matches!(fields.get("jsonrpc"), Some(Value::String(version)) if version == "2.0") => {
            METHOD
        }
        _ => VERSION,
    }
}

impl Call {
    pub fn parse(kind: Kind, body: &[u8]) -> Result<Self, &'static str> {
        match body.trim_ascii_start().first() {
            Some(b'{') => {}
            Some(b'[') => return Err(BATCH),
            _ => return Err(NOT_AN_OBJECT),
        }
        let Ok(frame) = serde_json::from_slice::<Envelope<'_>>(body) else {
            return Err(missing_member(body));
        };
        if frame.jsonrpc != "2.0" {
            return Err(VERSION);
        }
        if frame.method.is_empty() {
            return Err(METHOD);
        }
        let selector = if kind == Kind::Mcp && frame.method == "tools/call" {
            frame
                .params
                .map(RawValue::get)
                .filter(|params| params.starts_with('{'))
                .and_then(|params| serde_json::from_str::<Tool<'_>>(params).ok())
                .map_or_else(
                    || frame.method.into_owned(),
                    |tool| format!("tools/call:{}", tool.name),
                )
        } else {
            frame.method.into_owned()
        };
        let id = frame
            .id
            .map(RawValue::get)
            .filter(|id| matches!(id.as_bytes().first(), Some(b'"' | b'-' | b'0'..=b'9')))
            .and_then(|id| serde_json::from_str(id).ok())
            .unwrap_or(Value::Null);
        Ok(Self { selector, id })
    }
}

#[derive(Clone, Copy)]
pub enum ErrorFormat {
    Problem,
    JsonRpc,
    Soap(SoapVersion),
}

pub struct Errors<'a> {
    pub format: ErrorFormat,
    pub id: Value,
    pub request_id: &'a str,
}

impl Errors<'_> {
    pub fn validation(&self, status: Status, issues: Issues) -> Response<Body> {
        let detail = issues.detail();
        let detail = if status == Status::BAD_GATEWAY {
            format!("the backend's response does not match this API's contract: {detail}")
        } else {
            detail
        };
        // The findings for the access line's `validation.failed` record (exchange.rs). A 502 is the
        // backend's response being checked; anything else is the caller's request.
        let finding = ValidationDetail {
            schema: if status == Status::BAD_GATEWAY {
                "response"
            } else {
                "request"
            },
            issues: issues
                .items
                .iter()
                .take(5)
                .filter_map(|item| serde_json::to_value(item).ok())
                .collect(),
            truncated: issues.truncated,
        };
        let extra = json!({"errors": issues.items});
        let reply = match self.format {
            ErrorFormat::JsonRpc => self.rpc_reply(status, code(status), &detail, extra),
            ErrorFormat::Soap(soap) => soap_fault(status, soap, &detail, self.request_id),
            ErrorFormat::Problem => problem_with(status, &detail, self.request_id, extra),
        };
        let mut reply = mark_gateway_error(reply, status, &detail);
        reply.extensions_mut().insert(finding);
        reply
    }

    /// A problem in this route's error format, with `message` as its `detail` (Bun's `gatewayError`).
    pub fn problem(&self, status: Status, message: &str) -> Response<Body> {
        self.detail(status, message)
    }

    pub fn detail(&self, status: Status, message: &str) -> Response<Body> {
        self.detail_with(status, message, Value::Null)
    }

    /// `detail`, with the fields a refusal adds (Bun's `extra`). In the JSON-RPC shape the extras go
    /// under `error.data`, beside `status`, `requestId` and `title`, as Bun's `rpcErrorBody` puts them.
    pub fn detail_with(&self, status: Status, message: &str, extra: Value) -> Response<Body> {
        let response = match self.format {
            ErrorFormat::JsonRpc => self.rpc_reply(status, code(status), message, extra),
            ErrorFormat::Soap(soap) => soap_fault(status, soap, message, self.request_id),
            ErrorFormat::Problem => problem_with(status, message, self.request_id, extra),
        };
        mark_gateway_error(response, status, message)
    }

    pub fn rpc(&self, status: Status, code: i32, message: &str) -> Response<Body> {
        if !matches!(self.format, ErrorFormat::JsonRpc) {
            return self.detail(status, message);
        }
        mark_gateway_error(
            self.rpc_reply(status, code, message, Value::Null),
            status,
            message,
        )
    }

    fn rpc_reply(&self, status: Status, code: i32, message: &str, extra: Value) -> Response<Body> {
        let mut data = json!({
            "status": status.as_u16(), "requestId": self.request_id,
            "title": status_title(status)
        });
        if let (Value::Object(data), Value::Object(extra)) = (&mut data, extra) {
            data.extend(extra);
        }
        response(
            status,
            "application/json; charset=utf-8",
            json!({
                "jsonrpc":"2.0", "id": self.id, "error": {"code":code,"message":message,"data":data}
            })
            .to_string()
            .into(),
        )
    }
}

fn code(status: Status) -> i32 {
    match status {
        Status::UNAUTHORIZED => -32001,
        Status::FORBIDDEN => -32002,
        Status::TOO_MANY_REQUESTS => -32003,
        Status::SERVICE_UNAVAILABLE => -32004,
        Status::BAD_REQUEST => -32602,
        Status::NOT_FOUND => -32601,
        _ if status.is_server_error() => -32000,
        _ => -32600,
    }
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentCard {
    card_path: String,
    pub card_public: bool,
    card: Value,
}

impl AgentCard {
    pub fn matches(&self, request: &Request<()>) -> bool {
        request.method() == hyper::Method::GET && request.uri().path() == self.card_path
    }

    pub fn reply(
        &self,
        request: &Request<()>,
        base: &str,
        credential: Option<&str>,
        trusted_peer: bool,
        request_id: &str,
    ) -> Response<Body> {
        let authority = request
            .headers()
            .get(header::HOST)
            .and_then(|host| host.to_str().ok())
            .filter(|host| {
                host.parse::<hyper::http::uri::Authority>().is_ok() && !host.contains('@')
            })
            .or_else(|| request.uri().authority().map(|host| host.as_str()));
        let Some(authority) = authority else {
            return problem(
                Status::BAD_REQUEST,
                "Invalid host for agent card",
                request_id,
            );
        };
        let mut card = serde_json::Map::new();
        for field in [
            "protocolVersion",
            "name",
            "description",
            "version",
            "preferredTransport",
            "capabilities",
            "defaultInputModes",
            "defaultOutputModes",
            "skills",
            "provider",
            "documentationUrl",
        ] {
            if let Some(value) = self.card.get(field) {
                card.insert(field.to_owned(), value.clone());
            }
        }
        card.entry("preferredTransport")
            .or_insert_with(|| json!("JSONRPC"));
        let protocol = public_scheme(request, trusted_peer);
        let suffix = if base == "/" { "" } else { base };
        card.insert(
            "url".into(),
            json!(format!("{protocol}://{authority}{suffix}")),
        );
        if let Some(name) = credential {
            card.insert("securitySchemes".into(), json!({"subscriptionKey": {
                "type":"apiKey", "in":"header", "name": name,
                "description":"A subscription key issued by the Integration Portal for this product."
            }}));
            card.insert("security".into(), json!([{"subscriptionKey": []}]));
        }
        let mut reply = response(
            Status::OK,
            "application/json; charset=utf-8",
            Value::Object(card).to_string().into(),
        );
        if self.card_public {
            reply.headers_mut().insert(
                header::CACHE_CONTROL,
                HeaderValue::from_static("public, max-age=60"),
            );
        }
        reply
    }
}

pub(crate) fn public_scheme(request: &Request<()>, trusted_peer: bool) -> &'static str {
    if request
        .extensions()
        .get::<crate::edge_tls::DirectTls>()
        .is_some()
    {
        return "https";
    }
    if trusted_peer {
        let mut values = request.headers().get_all("x-forwarded-proto").iter();
        if let Some(value) = values.next().and_then(|value| value.to_str().ok())
            && values.next().is_none()
            && matches!(value, "http" | "https")
        {
            return if value == "https" { "https" } else { "http" };
        }
    }
    if request.uri().scheme_str() == Some("https") {
        "https"
    } else {
        "http"
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn call_selects_a_tool_without_decoding_its_arguments() {
        let body = br#"{"params":{"arguments":{"records":[1,2,3]},"name":"get\u0050et"},"id":9,"jsonrpc":"2.0","method":"tools/call"}"#;
        let call = Call::parse(Kind::Mcp, body).unwrap();
        assert_eq!(call.selector, "tools/call:getPet");
        assert_eq!(call.id, json!(9));
        assert!(Call::parse(Kind::Mcp, br#"["2.0","tools/call",null,9]"#).is_err());
    }

    #[test]
    fn a_body_that_is_not_one_request_says_which_part_is_wrong_in_bun_words() {
        let refusal = |body: &[u8]| Call::parse(Kind::Mcp, body).err();
        assert!(
            refusal(br#"[{"jsonrpc":"2.0","id":1,"method":"ping"}]"#)
                .is_some_and(|message| message.contains("batched JSON-RPC"))
        );
        assert_eq!(
            refusal(br#""just a string""#),
            Some("expected a JSON-RPC request object")
        );
        assert_eq!(
            refusal(br#"{"id":2,"method":"tools/list"}"#),
            Some(r#"expected "jsonrpc": "2.0""#)
        );
        assert_eq!(
            refusal(br#"{"jsonrpc":"1.0","id":2,"method":"tools/list"}"#),
            Some(r#"expected "jsonrpc": "2.0""#)
        );
        assert_eq!(
            refusal(br#"{"jsonrpc":"2.0","id":2}"#),
            Some("expected a method name")
        );
    }

    #[test]
    fn card_respects_only_a_single_scheme_from_a_trusted_proxy() {
        let mut request = Request::builder()
            .uri("/agent/.well-known/agent-card.json")
            .header("x-forwarded-proto", "https")
            .body(())
            .unwrap();
        assert_eq!(public_scheme(&request, false), "http");
        assert_eq!(public_scheme(&request, true), "https");
        request
            .headers_mut()
            .append("x-forwarded-proto", HeaderValue::from_static("http"));
        assert_eq!(public_scheme(&request, true), "http");
    }
}
