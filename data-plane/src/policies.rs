use crate::{Body, Bytes, full, pattern::Pattern, response, rpc::Errors};
use base64::{
    Engine as _,
    engine::general_purpose::{STANDARD, STANDARD_NO_PAD},
};
use hyper::{
    HeaderMap, Method, Request, Response, StatusCode as Status,
    header::{self, HeaderName, HeaderValue},
};
use ipnet::IpNet;
use serde::Deserialize;
use serde_json::Value;
use std::{
    collections::HashMap,
    net::IpAddr,
    sync::{Arc, atomic::AtomicUsize},
};
use subtle::ConstantTimeEq;

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct References {
    #[serde(default)]
    secret_hashes: HashMap<String, String>,
    #[serde(default)]
    pub secrets: HashMap<String, String>,
    #[serde(default)]
    pub hmac_schemes: HashMap<String, crate::backend_auth::Scheme>,
    #[serde(default)]
    pub token_providers: HashMap<String, crate::backend_auth::Provider>,
    #[serde(default)]
    pub issuers: HashMap<String, crate::bearer::Issuer>,
}

#[derive(Default)]
pub(crate) struct Admission {
    pub cors: Option<Cors>,
    pub allow: Vec<IpNet>,
    pub preconditions: Vec<Precondition>,
    pub basic: Option<Basic>,
    pub mtls: Option<crate::client_mtls::ClientMtls>,
    pub jwt: Option<crate::bearer::Jwt>,
    pub introspection: Option<std::sync::Arc<crate::bearer::Introspection>>,
    pub backend_auth: Option<crate::backend_auth::BackendAuth>,
    pub concurrency: Option<Concurrency>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct WireConcurrency {
    max_in_flight: usize,
    per: String,
    retry_after_sec: Option<u64>,
}

pub(crate) struct Concurrency {
    pub limit: usize,
    pub retry_after: HeaderValue,
    pub counter: Arc<AtomicUsize>,
}

impl Concurrency {
    pub fn compile(raw: &Value) -> Result<Self, &'static str> {
        let wire: WireConcurrency = decode(raw, "unsupported concurrency policy")?;
        if wire.max_in_flight == 0 || wire.per != "instance" {
            return Err("unsupported concurrency policy");
        }
        Ok(Self {
            limit: wire.max_in_flight,
            retry_after: HeaderValue::from(wire.retry_after_sec.unwrap_or(1)),
            counter: Arc::default(),
        })
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct WireBasic {
    credential_ref: String,
    realm: Option<String>,
    #[serde(default)]
    forward_credentials: bool,
}

pub(crate) struct Basic {
    expected: Option<String>,
    /// The reference the policy names, for the 503 that says it is not configured (`verifyBasic`).
    credential_ref: String,
    challenge: HeaderValue,
    pub forward: bool,
}

impl Basic {
    pub fn compile(raw: &Value, references: &References) -> Result<Self, &'static str> {
        let wire: WireBasic = decode(raw, "unsupported Basic auth policy")?;
        let realm = wire
            .realm
            .as_deref()
            .unwrap_or("api")
            .replace(['"', '\\'], "");
        Ok(Self {
            expected: references.secret_hashes.get(&wire.credential_ref).cloned(),
            credential_ref: wire.credential_ref.clone(),
            challenge: header_value(&format!("Basic realm=\"{realm}\""))?,
            forward: wire.forward_credentials,
        })
    }

    pub fn authorize(&self, headers: &HeaderMap, errors: &Errors<'_>) -> Option<Response<Body>> {
        let mut values = headers.get_all(header::AUTHORIZATION).iter();
        let token = values
            .next()
            .and_then(|value| value.to_str().ok())
            .filter(|_| values.next().is_none())
            .and_then(|value| value.split_once(' '))
            .filter(|(scheme, _)| scheme.eq_ignore_ascii_case("Basic"))
            .map(|(_, token)| token.trim());
        let deny = |message| {
            let mut denied = errors.detail(Status::UNAUTHORIZED, message);
            denied
                .headers_mut()
                .insert(header::WWW_AUTHENTICATE, self.challenge.clone());
            Some(denied)
        };
        let Some(token) = token else {
            return deny("basic authentication is required");
        };
        let Some(expected) = &self.expected else {
            return Some(errors.detail(
                Status::SERVICE_UNAVAILABLE,
                &format!(
                    "the credential \"{}\" is not configured on this gateway",
                    self.credential_ref
                ),
            ));
        };
        let valid = STANDARD
            .decode(token)
            .or_else(|_| STANDARD_NO_PAD.decode(token))
            .is_ok_and(|bytes| hash_matches(String::from_utf8_lossy(&bytes).as_bytes(), expected));
        if valid {
            None
        } else {
            deny("invalid credentials")
        }
    }
}

fn hash_matches(presented: &[u8], expected: &str) -> bool {
    let hash = format!("{:x}", crate::digest::sha256(presented));
    bool::from(hash.as_bytes().ct_eq(expected.as_bytes()))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct WireCors {
    origins: Vec<String>,
    methods: Option<Vec<String>>,
    headers: Option<Vec<String>>,
    expose_headers: Option<Vec<String>>,
    #[serde(default)]
    credentials: bool,
    max_age_sec: Option<u64>,
}

pub(crate) struct Cors {
    origins: Vec<HeaderValue>,
    wildcard: bool,
    credentials: bool,
    methods: HeaderValue,
    headers: Option<HeaderValue>,
    expose: Option<HeaderValue>,
    max_age: HeaderValue,
}

impl Cors {
    pub fn compile(raw: &Value) -> Result<Self, &'static str> {
        let wire: WireCors = decode(raw, "unsupported CORS policy")?;
        let wildcard = wire.origins.iter().any(|origin| origin == "*");
        if wildcard && wire.credentials {
            return Err("CORS wildcard with credentials");
        }
        let list = |values: Option<Vec<String>>| {
            values
                .filter(|items| !items.is_empty())
                .map(|items| header_value(&items.join(", ")))
                .transpose()
        };
        Ok(Self {
            origins: wire
                .origins
                .iter()
                .map(|origin| header_value(origin))
                .collect::<Result<_, _>>()?,
            wildcard,
            credentials: wire.credentials,
            methods: list(wire.methods)?
                .unwrap_or(HeaderValue::from_static("GET, POST, PUT, PATCH, DELETE")),
            headers: list(wire.headers)?,
            expose: list(wire.expose_headers)?,
            max_age: HeaderValue::from(wire.max_age_sec.unwrap_or(600)),
        })
    }

    pub fn response_headers(&self, request: &HeaderMap, outgoing: &mut HeaderMap) {
        // On every answer, also one that allows nothing: it is the origin that decided, and a shared cache not
        // told so gives the answer without the headers to an origin that is allowed.
        outgoing.insert(header::VARY, HeaderValue::from_static("Origin"));
        let Some(origin) = request
            .get(header::ORIGIN)
            .filter(|origin| !origin.is_empty())
        else {
            return;
        };
        let allowed = if self.wildcard {
            HeaderValue::from_static("*")
        } else if self.origins.contains(origin) {
            origin.clone()
        } else {
            return;
        };
        outgoing.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, allowed);
        if self.credentials {
            outgoing.insert(
                header::ACCESS_CONTROL_ALLOW_CREDENTIALS,
                HeaderValue::from_static("true"),
            );
        }
        if let Some(expose) = &self.expose {
            outgoing.insert(header::ACCESS_CONTROL_EXPOSE_HEADERS, expose.clone());
        }
    }

    pub fn preflight(&self, request: &Request<()>) -> Option<Response<Body>> {
        if request.method() != Method::OPTIONS
            || !request
                .headers()
                .get(header::ACCESS_CONTROL_REQUEST_METHOD)
                .is_some_and(|value| !value.is_empty())
        {
            return None;
        }
        let mut reply = Response::new(full(Bytes::new()));
        *reply.status_mut() = Status::NO_CONTENT;
        let headers = reply.headers_mut();
        headers.insert(header::ACCESS_CONTROL_ALLOW_METHODS, self.methods.clone());
        headers.insert(header::ACCESS_CONTROL_MAX_AGE, self.max_age.clone());
        if let Some(allowed) = self.headers.as_ref().or_else(|| {
            request
                .headers()
                .get(header::ACCESS_CONTROL_REQUEST_HEADERS)
        }) {
            headers.insert(header::ACCESS_CONTROL_ALLOW_HEADERS, allowed.clone());
        }
        Some(reply)
    }
}

pub(crate) fn networks(raw: &Value) -> Result<Vec<IpNet>, &'static str> {
    let values: Vec<String> = decode(raw, "invalid IP allowlist")?;
    // An empty allowlist would admit every client, so it is refused rather than read as no
    // restriction (review finding: policies.rs).
    if values.is_empty() {
        return Err("empty IP allowlist");
    }
    values
        .iter()
        .map(|value| value.parse().map_err(|_| "invalid IP prefix"))
        .collect()
}

pub(crate) fn in_networks(ip: IpAddr, networks: &[IpNet]) -> bool {
    let canonical = ip.to_canonical();
    networks
        .iter()
        .any(|network| network.contains(&canonical) || network.contains(&ip))
}

pub(crate) fn forwarded_client_ip(peer: IpAddr, headers: &HeaderMap, trusted: &[IpNet]) -> IpAddr {
    let name = HeaderName::from_static("x-forwarded-for");
    let Some(forwarded) = crate::parameters::header_value(headers, &name) else {
        return peer;
    };
    // Walk right to left past trusted proxies. An entry that is not an address ends the walk
    // and the peer is used: a trusted proxy that appended something unparseable must not let the
    // client-supplied entry to its left be believed.
    for token in forwarded.rsplit(',') {
        let Some(addr) = forwarded_address(token) else {
            return peer;
        };
        if !in_networks(addr, trusted) {
            return addr;
        }
    }
    peer
}

// Accepts `ip`, `ip:port`, `[ip]` and `[ip]:port`. A bare IPv6 address has several colons and no
// port, so it is never split.
fn forwarded_address(token: &str) -> Option<IpAddr> {
    let token = token.trim();
    if let Some(rest) = token.strip_prefix('[') {
        let (inner, tail) = rest.split_once(']')?;
        if !tail.is_empty() {
            tail.strip_prefix(':')?.parse::<u16>().ok()?;
        }
        return inner.parse().ok();
    }
    if token.matches(':').count() == 1 {
        let (ip, port) = token.split_once(':')?;
        port.parse::<u16>().ok()?;
        return ip.parse().ok();
    }
    token.parse().ok()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct WirePrecondition {
    require_header: Option<WireValueCheck>,
    require_query: Option<WireValueCheck>,
    require_client_cert: Option<ClientCertificateCheck>,
    require_operation: Option<WireOperationCheck>,
    deny: WireDenial,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct WireValueCheck {
    name: String,
    equals: Option<String>,
    credential_ref: Option<String>,
    pattern: Option<String>,
    #[serde(default)]
    present: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct WireOperationCheck {
    methods: Vec<String>,
}

#[derive(Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
#[derive(Default)]
struct ClientCertificateCheck {
    issuers: Vec<String>,
    subject_cns: Vec<String>,
    sans: Vec<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct WireDenial {
    status: u16,
    reason: String,
    body: Option<Value>,
    #[serde(default)]
    headers: HashMap<String, String>,
}

enum ValueCheck {
    Present,
    Equals(String),
    Secret(Option<String>),
    Pattern(Pattern),
}

impl ValueCheck {
    fn compile(
        wire: WireValueCheck,
        references: Option<&References>,
    ) -> Result<(String, Self), &'static str> {
        let check = match (wire.present, wire.equals, wire.credential_ref, wire.pattern) {
            (true, None, None, None) => Self::Present,
            (false, Some(value), None, None) => Self::Equals(value),
            (false, None, Some(reference), None) => {
                let references = references.ok_or("invalid query precondition credential")?;
                Self::Secret(references.secret_hashes.get(&reference).cloned())
            }
            (false, None, None, Some(pattern)) => {
                if pattern.encode_utf16().count() > 200 {
                    return Err("precondition pattern exceeds the configured length limit");
                }
                Self::Pattern(Pattern::compile_check(&pattern)?)
            }
            _ => return Err("invalid precondition check"),
        };
        Ok((wire.name, check))
    }

    fn matches(&self, raw: &str) -> bool {
        match self {
            Self::Present => true,
            Self::Equals(expected) => bool::from(raw.as_bytes().ct_eq(expected.as_bytes())),
            Self::Secret(expected) => expected
                .as_ref()
                .is_some_and(|expected| hash_matches(raw.as_bytes(), expected)),
            Self::Pattern(pattern) => raw.len() <= 1024 && pattern.matches(raw),
        }
    }
}

enum Check {
    Header(HeaderName, ValueCheck),
    Query(String, ValueCheck),
    Certificate(ClientCertificateCheck),
    Operation(Vec<String>),
}

pub(crate) struct Precondition {
    check: Check,
    /// What the access line names as the reason for a refusal by this check (`header:<name>` and so on).
    label: String,
    status: Status,
    reason: String,
    body: Option<Value>,
    headers: Vec<(HeaderName, String)>,
}

impl Precondition {
    pub fn compile_all(raw: &Value, references: &References) -> Result<Vec<Self>, &'static str> {
        let wire: Vec<WirePrecondition> = decode(raw, "unsupported precondition")?;
        wire.into_iter()
            .map(|rule| {
                let status = Status::from_u16(rule.deny.status)
                    .ok()
                    .filter(|status| status.is_client_error() || status.is_server_error())
                    .ok_or("unsupported precondition status")?;
                // The name the access line gives a refusal by this check, as the rule writes it.
                let (check, label) = match (
                    rule.require_header,
                    rule.require_query,
                    rule.require_client_cert,
                    rule.require_operation,
                ) {
                    (Some(header), None, None, None) => {
                        let (name, check) = ValueCheck::compile(header, Some(references))?;
                        let header_name = HeaderName::from_bytes(name.as_bytes())
                            .map_err(|_| "invalid precondition header")?;
                        (Check::Header(header_name, check), format!("header:{name}"))
                    }
                    (None, Some(query), None, None) => {
                        let (name, check) = ValueCheck::compile(query, None)?;
                        (Check::Query(name.clone(), check), format!("query:{name}"))
                    }
                    (None, None, Some(cert), None) => {
                        (Check::Certificate(cert), "clientCert".to_owned())
                    }
                    (None, None, None, Some(operation)) if !operation.methods.is_empty() => {
                        (Check::Operation(operation.methods), "operation".to_owned())
                    }
                    _ => return Err("unsupported precondition check"),
                };
                let headers = rule
                    .deny
                    .headers
                    .into_iter()
                    .map(|(name, value)| {
                        HeaderValue::from_str(&value)
                            .map_err(|_| "invalid precondition header value")?;
                        Ok((crate::config::parse_header(&name)?, value))
                    })
                    .collect::<Result<_, &'static str>>()?;
                Ok(Self {
                    check,
                    label,
                    status,
                    reason: rule.deny.reason,
                    body: rule.deny.body,
                    headers,
                })
            })
            .collect()
    }

    /// The access line's name for a refusal by this rule's check.
    pub fn label(&self) -> &str {
        &self.label
    }

    pub fn rejection(
        &self,
        request: &Request<()>,
        certificate: Option<&crate::client_mtls::CertificateHeaders>,
        errors: &Errors<'_>,
        context: &crate::template::Context<'_>,
    ) -> Option<Response<Body>> {
        let matched = match &self.check {
            Check::Header(name, check) => crate::parameters::header_value(request.headers(), name)
                .is_some_and(|raw| check.matches(&raw)),
            // Every occurrence: all of them are forwarded, and which one an origin reads is its own
            // choice, so a check of the first alone is passed by adding a second.
            Check::Query(name, check) => request.uri().query().is_some_and(|query| {
                let mut values = url::form_urlencoded::parse(query.as_bytes())
                    .filter(|(key, _)| key == name.as_str())
                    .peekable();
                values.peek().is_some() && values.all(|(_, value)| check.matches(&value))
            }),
            Check::Certificate(check) => certificate.is_some_and(|certificate| {
                certificate.matches_verified(
                    request.headers(),
                    &check.issuers,
                    &check.subject_cns,
                    &check.sans,
                )
            }),
            Check::Operation(methods) => methods
                .iter()
                .any(|method| method.eq_ignore_ascii_case(request.method().as_str())),
        };
        if matched {
            return None;
        }
        let mut denied = match self.body.as_ref() {
            None => errors.detail(self.status, &crate::template::render(&self.reason, context)),
            Some(Value::String(body)) => response(
                self.status,
                "text/plain; charset=utf-8",
                crate::template::render(body, context).into_owned().into(),
            ),
            Some(body) => response(
                self.status,
                "application/json; charset=utf-8",
                crate::template::render_json(body, context)
                    .to_string()
                    .into(),
            ),
        };
        for (name, value) in &self.headers {
            if let Ok(value) = HeaderValue::from_str(&crate::template::render(value, context)) {
                denied.headers_mut().insert(name, value);
            }
        }
        Some(denied)
    }
}

pub(crate) fn decode<T: serde::de::DeserializeOwned>(
    raw: &Value,
    reason: &'static str,
) -> Result<T, &'static str> {
    serde_json::from_value(raw.clone()).map_err(|_| reason)
}

pub(crate) fn header_value(raw: &str) -> Result<HeaderValue, &'static str> {
    if raw.contains("${") {
        return Err("unsupported header value template");
    }
    HeaderValue::from_str(raw).map_err(|_| "invalid header value")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn trusted() -> Vec<IpNet> {
        vec!["10.0.0.0/8".parse().unwrap()]
    }

    fn forwarded(value: &'static str) -> HeaderMap {
        let mut headers = HeaderMap::new();
        headers.insert("x-forwarded-for", HeaderValue::from_static(value));
        headers
    }

    #[test]
    fn forwarded_scan_stops_at_an_unparseable_entry_and_accepts_ports() {
        let peer: IpAddr = "10.0.0.1".parse().unwrap();
        let client: IpAddr = "1.2.3.4".parse().unwrap();
        // A trusted proxy appended something that is not an address: the client entry to its
        // left must not be believed.
        assert_eq!(
            forwarded_client_ip(peer, &forwarded("6.6.6.6, not-an-ip, 10.0.0.2"), &trusted()),
            peer
        );
        // The same chain with ports on the trusted hop still resolves to the client.
        assert_eq!(
            forwarded_client_ip(peer, &forwarded("1.2.3.4:5555, 10.0.0.2:443"), &trusted()),
            client
        );
        assert_eq!(
            forwarded_client_ip(peer, &forwarded("[2001:db8::1]:443, 10.0.0.2"), &trusted()),
            "2001:db8::1".parse::<IpAddr>().unwrap()
        );
    }

    #[test]
    fn an_empty_ip_allowlist_is_refused() {
        assert!(networks(&serde_json::json!([])).is_err());
        assert_eq!(
            networks(&serde_json::json!(["10.0.0.0/8"])).unwrap().len(),
            1
        );
    }
}
