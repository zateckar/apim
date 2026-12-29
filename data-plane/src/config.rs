use crate::{
    Body, Client,
    backend_auth::{self, BackendAuth, TokenClients, http_date},
    backend_tls::{
        Material, SecureBackend, SecureClient, TlsPolicy, Trust, WireAnchor, WireIdentity,
        system_roots_enabled,
    },
    bearer::{IntrospectionCache, JwksCache, Jwt},
    cache::{Cache, CacheRule},
    client_mtls::ClientMtls,
    collect,
    exchange::RouteLog,
    full,
    json_reshape::Reshape,
    key_exchange,
    origin_pool::{Breaker, BreakerSettings, Origin, Retry, Rotation},
    parameters::{Parameters, WireParameter, WireResponseHeader, segments},
    policies::{self, Admission, Basic, Concurrency, Cors, Precondition, References},
    process_stats,
    rpc::ErrorFormat,
    snapshot_cache::{ARTIFACT_LIMIT, Assets, Saved, SnapshotCache},
    streaming::StreamRule,
    subscription_limits::{Counters, Limits as SubscriberLimits, QuotaReports, WireQuota},
    telemetry::Telemetry,
    transform::SoapTransform,
    validation::{SoapVersion, Validation, Xsd},
    warning::{Sampler, Sampling, Warnings},
};
use futures_util::{StreamExt, stream};
use hyper::{
    HeaderMap, Method, Request, StatusCode, Uri,
    header::{AUTHORIZATION, CONTENT_TYPE, HeaderName, HeaderValue},
};
use serde::Deserialize;
use serde_json::{Value, json, value::RawValue};
use sha2::{Digest, Sha256};
use std::{
    borrow::Cow,
    collections::{BTreeMap, HashMap, HashSet},
    sync::{
        Arc, Mutex, Weak,
        atomic::{AtomicBool, AtomicUsize, Ordering::Relaxed},
    },
    time::Duration,
};

#[derive(Deserialize)]
struct QuotaPatch<'a> {
    base: &'a str,
    checksum: &'a str,
    gzip: &'a str,
}

fn quota_bytes(data: &str, max: usize) -> Result<Vec<u8>, ControlError> {
    use base64::{Engine as _, engine::general_purpose::STANDARD};
    use std::io::Read;
    if data.len() > max * 2 {
        return Err(ControlError::retry("oversized encoded quota data"));
    }
    let gz = STANDARD.decode(data).map_err(ControlError::retry)?;
    let mut raw = Vec::new();
    let mut decoder = flate2::bufread::GzDecoder::new(gz.as_slice());
    decoder
        .by_ref()
        .take(max as u64 + 1)
        .read_to_end(&mut raw)
        .map_err(ControlError::retry)?;
    if raw.len() > max || !decoder.into_inner().is_empty() {
        return Err(ControlError::retry("invalid quota data length"));
    }
    Ok(raw)
}

// A receipt is held only by this Control and only after the in-memory counters
// accepted every window. Never persist it in the configuration cache.
fn quota_snapshot(
    held: Option<&str>,
    digest: Option<&str>,
    encoded: Option<&str>,
    patch: Option<&RawValue>,
    legacy: Vec<WireQuota>,
) -> Result<Vec<WireQuota>, ControlError> {
    match (digest, encoded, patch) {
        (None, None, None) => Ok(legacy),
        (Some(id), None, None) if legacy.is_empty() && held == Some(id) => Ok(Vec::new()),
        (Some(id), Some(data), None) if legacy.is_empty() => {
            let raw = quota_bytes(data, 64 << 20)?;
            if format!("{:x}", crate::digest::sha256(&raw)) != id {
                return Err(ControlError::retry("invalid quota snapshot"));
            }
            serde_json::from_slice(&raw).map_err(ControlError::retry)
        }
        (Some(id), None, Some(value)) if legacy.is_empty() => {
            let patch: QuotaPatch =
                serde_json::from_str(value.get()).map_err(ControlError::retry)?;
            if Some(patch.base) != held
                || id == patch.base
                || id.len() != 64
                || !id
                    .bytes()
                    .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
            {
                return Err(ControlError::retry("invalid quota patch base or receipt"));
            }
            let raw = quota_bytes(patch.gzip, 4 << 20)?;
            let checksum: crate::digest::Digest = Sha256::new()
                .chain_update(patch.base)
                .chain_update(b"\n")
                .chain_update(id)
                .chain_update(b"\n")
                .chain_update(&raw)
                .into();
            if format!("{checksum:x}") != patch.checksum {
                return Err(ControlError::retry("corrupt quota patch"));
            }
            // Absolute floors. A catch-up may contain the same key more than once.
            serde_json::from_slice(&raw).map_err(ControlError::retry)
        }
        _ => Err(ControlError::retry("missing or ambiguous quota baseline")),
    }
}

#[test]
fn quota_receipt_requires_complete_verified_baseline() {
    use base64::{Engine as _, engine::general_purpose::STANDARD};
    use std::io::Read;
    let bytes = b"[]";
    let id = format!("{:x}", crate::digest::sha256(bytes));
    let mut gzip = Vec::new();
    flate2::read::GzEncoder::new(&bytes[..], flate2::Compression::fast())
        .read_to_end(&mut gzip)
        .unwrap();
    let data = STANDARD.encode(gzip);
    assert!(quota_snapshot(None, Some(&id), Some(&data), None, vec![]).is_ok());
    assert!(quota_snapshot(None, Some("bad"), Some(&data), None, vec![]).is_err());
    assert!(quota_snapshot(None, Some(&id), None, None, vec![]).is_err());
    assert!(quota_snapshot(Some(&id), Some(&id), None, None, vec![]).is_ok());
    assert!(quota_snapshot(Some(&id), Some(&id), Some("!"), None, vec![]).is_err());
    let next = "a".repeat(64);
    let checksum = crate::digest::sha256(format!("{id}\n{next}\n[]"));
    let patch = serde_json::value::to_raw_value(&json!({
        "base":id, "checksum":format!("{checksum:x}"), "gzip": data
    }))
    .unwrap();
    let receive = |held: Option<&str>, target: &str, full: Option<&str>| {
        quota_snapshot(held, Some(target), full, Some(&patch), vec![])
    };
    assert!(receive(Some(&id), &next, None).is_ok());
    assert!(receive(None, &next, None).is_err());
    assert!(receive(Some("wrong"), &next, None).is_err());
    assert!(receive(Some(&id), &"b".repeat(64), None).is_err());
    assert!(receive(Some(&id), &next, Some(&data)).is_err());
    assert!(quota_bytes(&data, 1).is_err());
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Manifest {
    generation: String,
    bytes: usize,
    hashes: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Envelope<'a> {
    usage_ack: Option<u64>,
    usage_check: Option<u64>,
    manifest: Option<Manifest>,
    #[serde(default)]
    quota_incomplete: bool,
    quota_snapshot: Option<String>,
    quota_gzip: Option<String>,
    #[serde(borrow)]
    quota_patch: Option<&'a RawValue>,
    /// The wire version the control plane speaks. An answer that does not state this is refused
    /// build's version, so an answer that does not is not applied and no telemetry is taken back.
    #[serde(default)]
    wire_version: Option<u64>,
    digest: Option<String>,
    simulation: Option<crate::simulation::Simulation>,
    #[serde(default)]
    unchanged: bool,
    #[serde(borrow)]
    config: Option<&'a RawValue>,
    /// In place of `config`: the document as a difference from the held one (incremental-config).
    #[serde(borrow)]
    delta: Option<&'a RawValue>,
    #[serde(default)]
    quota_aggregates: Vec<WireQuota>,
    /// The sequence of the quota report this answer applied, or had applied before. Absent from a
    /// control plane that predates sequences, which counts every report it is sent.
    #[serde(default)]
    quota_ack: Option<u64>,
    #[serde(default)]
    accepted_windows: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Document {
    config_version: u32,
    digest: String,
    #[serde(default)]
    environment: String,
    routes: Vec<WireRoute>,
    settings: Settings,
    limits: Limits,
    #[serde(default)]
    trust_anchors: Vec<WireAnchor>,
    #[serde(default)]
    certificates: Vec<WireIdentity>,
    #[serde(default)]
    subscriptions: Vec<Subscription>,
    #[serde(default)]
    references: References,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
    pub max_body_bytes: usize,
    pub blocking_buffer_budget_bytes: usize,
    pub max_concurrent_requests: usize,
    #[serde(default = "default_stream_ceiling")]
    pub max_concurrent_upgrades: usize,
    #[serde(default = "default_validate_pool")]
    pub validate_pool_size: usize,
    #[serde(default = "default_cache_entries")]
    response_cache_max_entries: usize,
    #[serde(default = "default_cache_bytes")]
    response_cache_max_bytes: usize,
    #[serde(default = "default_jwks_refetch")]
    jwks_min_refetch_sec: u64,
    #[serde(default = "enabled")]
    pub telemetry: bool,
    #[serde(default = "default_telemetry_series")]
    pub telemetry_max_series: usize,
    #[serde(default = "default_telemetry_windows")]
    pub telemetry_max_windows_per_report: usize,
    #[serde(default = "enabled")]
    pub access_log: bool,
    #[serde(default = "default_log_size")]
    pub access_log_max_bytes: usize,
    #[serde(default = "default_log_keep")]
    pub access_log_keep: usize,
    #[serde(default)]
    pub server_timing: bool,
    /// The direct-TLS listener's and the origin connections' key exchange. Absent from a document
    /// built before the setting existed, which means the default, as it always has.
    #[serde(default)]
    pub tls_key_exchange: key_exchange::Policy,
}

impl Settings {
    /// Keeps the body budget to a fifth of the memory this process may have. 512 MiB held in a container of 2.5 GiB
    /// and got the gateway killed in one of 1.5 GiB, because connections and socket buffers grow with the bodies
    /// (reports/gateway-capacity.md, "Large bodies and slow backends"): a full budget is answered with a 503, a full
    /// container with nothing. It never goes below two bodies of the largest size, since one large upload may hold
    /// half of it.
    pub(crate) fn fit(&mut self, memory: Option<usize>) {
        if let Some(memory) = memory {
            let room = (memory / 5).max(self.max_body_bytes.saturating_mul(2));
            self.blocking_buffer_budget_bytes = self.blocking_buffer_budget_bytes.min(room);
        }
    }

    /// The settings this gateway enforces, under the names the fleet gives them
    /// (`shared/gateway-settings.ts`), for `/healthz`. Every key the document's `settings` block
    /// carries is in force here: the two settings with no counterpart in this runtime were removed from the
    /// table, so none is left out (openspec gateway-settings, "An instance reports what it is enforcing").
    pub fn in_force(&self) -> Value {
        json!({
            "maxConcurrentRequests": self.max_concurrent_requests,
            "maxConcurrentUpgrades": self.max_concurrent_upgrades,
            "maxBodyBytes": self.max_body_bytes,
            "blockingBufferBudgetBytes": self.blocking_buffer_budget_bytes,
            "validatePoolSize": self.validate_pool_size,
            "responseCacheMaxEntries": self.response_cache_max_entries,
            "responseCacheMaxBytes": self.response_cache_max_bytes,
            "jwksMinRefetchSec": self.jwks_min_refetch_sec,
            "telemetry": self.telemetry,
            "telemetryMaxSeries": self.telemetry_max_series,
            "telemetryMaxWindowsPerReport": self.telemetry_max_windows_per_report,
            "accessLog": self.access_log,
            "accessLogMaxBytes": self.access_log_max_bytes,
            "accessLogKeep": self.access_log_keep,
            "serverTiming": self.server_timing,
            "tlsKeyExchange": self.tls_key_exchange.name(),
        })
    }
}

fn default_telemetry_series() -> usize {
    2000
}
/// The report byte budget before any 413. A 413 halves it and an accepted poll restores it, as `clearAccepted` does
/// resets its window batch (`shared/telemetry.ts`).
pub(crate) const DEFAULT_REPORT_BYTES: usize = 768 << 10;

/// How long one poll may take before it is abandoned: ten seconds.
pub(crate) const POLL_TIMEOUT: Duration = Duration::from_secs(10);

/// How long the first poll may take when a saved document is there to serve instead: two seconds. A control
/// plane that is gone without refusing the connection otherwise costs a restart the whole [`POLL_TIMEOUT`]
/// with every request a 503. One that is only slow is asked again at once, with the ordinary limit.
pub(crate) const FIRST_POLL_TIMEOUT: Duration = Duration::from_secs(2);

/// How long one artifact or client-identity fetch may take: thirty seconds, which
/// is longer than the poll's, because a bundle is fetched whole and a slow link would
/// otherwise block the activation it belongs to.
pub(crate) const ASSET_TIMEOUT: Duration = Duration::from_secs(30);

/// What a 413 leaves: half the budget, never below 2 KiB (the telemetry batch halving keeps at least one window).
pub(crate) fn halved_report_bytes(bytes: usize) -> usize {
    (bytes / 2).max(2048)
}

fn default_telemetry_windows() -> usize {
    15
}
fn default_log_size() -> usize {
    128 << 20
}
fn default_log_keep() -> usize {
    5
}

fn default_validate_pool() -> usize {
    4
}

fn default_stream_ceiling() -> usize {
    1024
}

fn default_cache_entries() -> usize {
    10_000
}

fn default_cache_bytes() -> usize {
    64 << 20
}

fn default_jwks_refetch() -> u64 {
    30
}

#[derive(Deserialize)]
struct Limits {
    xml: XmlLimits,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct XmlLimits {
    max_bytes: usize,
    max_elements: usize,
    max_depth: usize,
    #[serde(default = "default_xml_prefix")]
    max_prefix_bytes: usize,
}

fn default_xml_prefix() -> usize {
    8192
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WireRoute {
    kind: String,
    host: String,
    base_path: String,
    #[serde(default)]
    resource_id: String,
    resource_name: Option<String>,
    api_version: Option<String>,
    revision_id: Option<String>,
    rev: Option<u64>,
    #[serde(default)]
    lifecycle: String,
    sunset_at: Option<String>,
    log_bodies_until: Option<String>,
    policy: BTreeMap<String, Value>,
    operations: Vec<Binding>,
    #[serde(default)]
    artifacts: Vec<ArtifactRef>,
    backend: Option<Backend>,
    soap: Option<Soap>,
    a2a: Option<crate::rpc::AgentCard>,
    /// A generated MCP server's identity and tools (mcp-from-rest). Absent on everything else.
    #[serde(default)]
    mcp: Option<crate::mcp_rest::WireMcp>,
    #[serde(default)]
    product_ids: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Subscription {
    #[serde(default)]
    id: String,
    key_hashes: Vec<String>,
    product_id: String,
    application_id: Option<String>,
    subscription_name: Option<String>,
    application_name: Option<String>,
    product_name: Option<String>,
}

pub struct ActiveSubscription {
    pub id: String,
    pub product_id: String,
    pub application_id: Option<String>,
    pub subscription_name: Option<String>,
    pub application_name: Option<String>,
    pub product_name: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct WireSubscriptionKey {
    #[serde(rename = "in")]
    location: String,
    name: String,
    #[serde(default)]
    scheme: Option<String>,
    #[serde(default)]
    forward_credentials: bool,
}

pub struct SubscriptionKey {
    source: KeySource,
    /// The header carries `Bearer <key>` rather than the key (shared/policy.ts `scheme`).
    bearer: bool,
    /// The parameter's name as the control plane wrote it. The header form is lowercased inside
    /// `HeaderName`, but the refusal names it the way the operator did
    /// (gateway-qualification, "a subscription key is required in the X-Api-Key header").
    name: String,
    pub forward: bool,
    products: Vec<String>,
}

enum KeySource {
    Header(HeaderName),
    Query(String),
}

/// Why a subscription key was refused: the status, the access-log outcome (`access_log`'s vocabulary)
/// and the sentence the problem body carries as its `detail`.
pub struct KeyRefusal {
    pub status: StatusCode,
    pub outcome: &'static str,
    pub detail: String,
}

impl SubscriptionKey {
    pub fn header_name(&self) -> Option<&str> {
        match &self.source {
            KeySource::Header(name) => Some(name.as_str()),
            KeySource::Query(_) => None,
        }
    }

    pub fn authorize<'a>(
        &self,
        headers: &HeaderMap,
        query: Option<&str>,
        config: &'a Snapshot,
    ) -> Result<&'a ActiveSubscription, KeyRefusal> {
        let key = match &self.source {
            KeySource::Header(header) => {
                let mut keys = headers.get_all(header).iter();
                keys.next()
                    .and_then(|key| key.to_str().ok())
                    .filter(|_| keys.next().is_none())
                    // `Bearer <key>`: the scheme is case-insensitive (RFC 9110 §11.1); a value without it
                    // carries no key, so it is refused as a missing one rather than hashed as one.
                    .and_then(|value| {
                        if !self.bearer {
                            return Some(value);
                        }
                        let (scheme, key) = value.split_once(' ')?;
                        scheme.eq_ignore_ascii_case("bearer").then(|| key.trim())
                    })
                    .map(Cow::Borrowed)
            }
            KeySource::Query(name) => form_urlencoded::parse(query.unwrap_or_default().as_bytes())
                .find_map(|(key, value)| (key == name.as_str()).then_some(value)),
        }
        .filter(|key| !key.is_empty())
        .ok_or_else(|| KeyRefusal {
            status: StatusCode::UNAUTHORIZED,
            outcome: "no-key",
            detail: format!(
                "a subscription key is required in the {} {}{}",
                self.name,
                match self.source {
                    KeySource::Header(_) => "header",
                    KeySource::Query(_) => "query",
                },
                if self.bearer {
                    ", as \"Bearer <key>\""
                } else {
                    ""
                }
            ),
        })?;
        let hash = format!("sha256:{:x}", crate::digest::sha256(key.as_bytes()));
        let subscription = config.subscriptions.get(&hash).ok_or_else(|| KeyRefusal {
            status: StatusCode::UNAUTHORIZED,
            outcome: "bad-key",
            detail: "unknown or revoked subscription key".into(),
        })?;
        if !self.products.contains(&subscription.product_id) {
            return Err(KeyRefusal {
                status: StatusCode::FORBIDDEN,
                outcome: "not-in-product",
                detail: "this subscription's product does not contain this API".into(),
            });
        }
        Ok(subscription)
    }

    pub fn upstream_query<'a>(&self, query: Option<&'a str>) -> Option<Cow<'a, str>> {
        let query = query?;
        if let KeySource::Query(name) = &self.source
            && !self.forward
        {
            let filtered =
                form_urlencoded::parse(query.as_bytes()).filter(|(key, _)| key != name.as_str());
            let output = form_urlencoded::Serializer::new(String::new())
                .extend_pairs(filtered)
                .finish();
            return (!output.is_empty()).then_some(Cow::Owned(output));
        }
        Some(Cow::Borrowed(query))
    }

    pub fn forwards_credentials(&self) -> bool {
        self.forward
    }

    pub fn scrub_headers(&self, headers: &mut HeaderMap) {
        if !self.forward
            && let KeySource::Header(header) = &self.source
        {
            headers.remove(header);
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Binding {
    id: String,
    method: String,
    template: String,
    soap_action: Option<String>,
    element: Option<String>,
    selector: Option<String>,
    schema_state: Option<String>,
    /// The REST request a generated tool's call becomes (mcp-from-rest). Absent on everything else.
    #[serde(default)]
    rest: Option<crate::mcp_rest::WireRest>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Backend {
    pool: Vec<Endpoint>,
    rule: Option<String>,
    client_cert_ref: Option<String>,
    tls: Tls,
}

#[derive(Deserialize)]
struct Endpoint {
    url: String,
    weight: Option<usize>,
    tls: Option<Tls>,
}

/// `ConfigBackendTls`. The exception fields are read only by `TlsPolicy::from_wire`, which refuses
/// what it cannot honour.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Tls {
    mode: String,
    pin_thumbprint: Option<String>,
    expires_at: Option<String>,
}

impl Tls {
    fn policy(&self) -> Result<TlsPolicy, &'static str> {
        TlsPolicy::from_wire(
            &self.mode,
            self.pin_thumbprint.as_deref(),
            self.expires_at.as_deref(),
        )
    }
}

#[derive(Deserialize)]
struct Soap {
    version: String,
}

#[derive(Deserialize)]
struct ArtifactRef {
    digest: String,
    kind: String,
}

#[derive(Deserialize)]
struct Artifact {
    kind: String,
    #[serde(default)]
    defs: Arc<Value>,
    xsd: Option<Xsd>,
    operations: HashMap<String, ArtifactOperation>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ArtifactOperation {
    state: String,
    input_element: Option<String>,
    output_element: Option<String>,
    #[serde(default)]
    parameters: Vec<WireParameter>,
    request: Option<RequestSchema>,
    #[serde(default)]
    responses: HashMap<String, ResponseSchema>,
}

#[derive(Deserialize)]
struct RequestSchema {
    required: bool,
    content: BTreeMap<String, String>,
}

#[derive(Deserialize)]
struct ResponseSchema {
    #[serde(default)]
    content: BTreeMap<String, String>,
    #[serde(default)]
    headers: Vec<WireResponseHeader>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Policy {
    request: String,
    response: String,
    body: bool,
    #[serde(default = "enabled")]
    headers: bool,
    sample: Option<Sampling>,
    always: Always,
}

fn enabled() -> bool {
    true
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct OperationValidation {
    request: Option<String>,
    response: Option<String>,
    body: Option<bool>,
    headers: Option<bool>,
    sample: Option<Sampling>,
    #[serde(default, rename = "downgradeReason")]
    _downgrade_reason: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Always {
    max_body_bytes: usize,
    max_depth: usize,
    content_type: Vec<String>,
    json: JsonPolicy,
    xml: XmlPolicy,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct JsonPolicy {
    duplicate_keys: String,
    max_array_length: usize,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct XmlPolicy {
    max_elements: usize,
}

#[derive(Default)]
pub struct Headers {
    set: Vec<(HeaderName, HeaderLiteral)>,
    append: Vec<(HeaderName, HeaderLiteral)>,
    skip: Vec<(HeaderName, HeaderLiteral)>,
    remove: Vec<HeaderName>,
}

enum HeaderLiteral {
    Fixed(HeaderValue),
    Template(String),
}

impl HeaderLiteral {
    fn compile(value: String) -> Result<Self, &'static str> {
        if !value.contains("${") {
            return policies::header_value(&value).map(Self::Fixed);
        }
        HeaderValue::from_str(&value).map_err(|_| "invalid header value template")?;
        Ok(Self::Template(value))
    }

    fn render(&self, context: &crate::template::Context<'_>) -> Option<HeaderValue> {
        match self {
            Self::Fixed(value) => Some(value.clone()),
            Self::Template(value) => {
                HeaderValue::from_str(&crate::template::render(value, context)).ok()
            }
        }
    }
}

#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
struct WireHeaders {
    set: HashMap<String, String>,
    append: HashMap<String, String>,
    skip: HashMap<String, String>,
    remove: Vec<String>,
}

impl Headers {
    fn compile(raw: &Value) -> Result<Self, &'static str> {
        let wire: WireHeaders =
            serde_json::from_value(raw.clone()).map_err(|_| "unsupported header rules")?;
        Ok(Self {
            set: Self::values(wire.set)?,
            append: Self::values(wire.append)?,
            skip: Self::values(wire.skip)?,
            remove: wire
                .remove
                .iter()
                .map(|key| parse_header(key))
                .collect::<Result<_, _>>()?,
        })
    }

    fn values(
        wire: HashMap<String, String>,
    ) -> Result<Vec<(HeaderName, HeaderLiteral)>, &'static str> {
        let mut seen = std::collections::HashSet::new();
        wire.into_iter()
            .map(|(key, value)| {
                let name = parse_header(&key)?;
                if !seen.insert(name.clone()) {
                    return Err("duplicate header in a policy action");
                }
                Ok((name, HeaderLiteral::compile(value)?))
            })
            .collect()
    }

    pub fn apply(&self, headers: &mut HeaderMap, context: &crate::template::Context<'_>) {
        for key in &self.remove {
            headers.remove(key);
        }
        for (key, value) in &self.set {
            if let Some(value) = value.render(context) {
                headers.insert(key, value);
            }
        }
        for (key, value) in &self.append {
            if let Some(value) = value.render(context) {
                headers.append(key, value);
            }
        }
        for (key, value) in &self.skip {
            if let hyper::header::Entry::Vacant(entry) = headers.entry(key)
                && let Some(value) = value.render(context)
            {
                entry.insert(value);
            }
        }
    }
}

/// The header names a policy may not write, read or name. These are the hop's own framing and the
/// body's encoding: a rule that set one would change how the next hop frames the message, or what
/// the backend believes the bytes are, away from what this gateway validated. The control plane
/// refuses the same names at write time (`FRAMING_HEADERS` in shared/policy.ts).
///
/// `content-type` and `x-request-id` are not here. The gateway forwards and reads both, so a rule on either
/// works like this: `x-request-id` is overwritten by the gateway's own id after the rules
/// run, on the way out and back (data-plane-gateway spec, "A caller sends the
/// forwarding and trace headers").
pub(crate) fn parse_header(name: &str) -> Result<HeaderName, &'static str> {
    let name = HeaderName::from_bytes(name.as_bytes()).map_err(|_| "invalid header name")?;
    if matches!(
        name.as_str(),
        "connection"
            | "content-length"
            | "content-encoding"
            | "host"
            | "keep-alive"
            | "proxy-authenticate"
            | "proxy-authorization"
            | "te"
            | "trailer"
            | "transfer-encoding"
            | "upgrade"
            | "proxy-connection"
    ) {
        return Err("unsupported framing or encoding header rule");
    }
    Ok(name)
}

pub struct Operation {
    pub id: String,
    pub method_template: String,
    pub method: String,
    segments: Vec<Segment>,
    literals: usize,
    pub action: Option<String>,
    element: Option<String>,
    pub topic_segment: Option<usize>,
    /// A Kafka produce operation whose template ends `{topic}/batch`: its body is a JSON array, one
    /// record per element (kafka-rest-proxy, "A batch is one record per element").
    pub kafka_batch: bool,
    pub timeout: Duration,
    /// `operations["<id>"].rewrite`, which replaces the route's `rewrite` whole for this operation.
    pub rewrite: Option<UpstreamRewrite>,
    pub rules: Result<OperationRules, &'static str>,
    /// The REST request a generated tool's call becomes. `None` on every other operation.
    pub rest: Option<crate::mcp_rest::RestCall>,
}

impl Operation {
    pub fn parameter<'a>(&self, path: &'a str, name: &str) -> Option<Cow<'a, str>> {
        self.segments
            .iter()
            .zip(segments(path))
            .find_map(|(segment, value)| {
                matches!(segment, Segment::Parameter(parameter) if parameter == name)
                    .then(|| crate::parameters::decode_segment(value))
            })
    }
}

pub struct OperationRules {
    pub subscriber_limits: SubscriberLimits,
    pub cache: Option<CacheRule>,
    pub parameters: Parameters,
    pub validate_request: Option<BodyValidators>,
    pub response: Option<ResponseRules>,
    pub warn_request: Option<BodyValidators>,
    pub request_sampling: Option<Sampling>,
    pub warn_parameters: bool,
    pub request_required: bool,
    pub stream_request: bool,
}

pub struct ResponseRules {
    pub warning: bool,
    selector: ResponseSelector,
}

enum ResponseSelector {
    Ok(ResponseContract),
    Statuses(Box<ResponseStatuses>),
}

#[derive(Default)]
struct ResponseStatuses {
    exact: HashMap<StatusCode, ResponseContract>,
    classes: [Option<ResponseContract>; 6],
    default: Option<ResponseContract>,
}

pub struct ResponseContract {
    pub headers: Parameters,
    pub body: Option<BodyValidators>,
}

pub enum BodyValidators {
    Soap(Arc<Validation>),
    Json {
        /// `None` is a declared type that is not JSON: its body is an upload or a download, and is forwarded unread.
        entries: Vec<(String, Option<Arc<Validation>>)>,
        structure: Arc<Validation>,
    },
}

/// Whether a declared media type is held to its schema as JSON. A range that covers JSON is: under `*/*` or
/// `application/*` the caller names the type, and one it chose must not be a way past the schema.
fn reads_as_json(declared: &str) -> bool {
    let declared = declared.to_ascii_lowercase();
    matches!(
        declared.as_str(),
        "application/json" | "text/json" | "*/*" | "application/*"
    ) || declared.ends_with("+json")
}

impl BodyValidators {
    fn json(
        content: &BTreeMap<String, String>,
        defs: &Arc<Value>,
        policy: &Always,
    ) -> Result<Self, &'static str> {
        let depth = policy.max_depth;
        let array = policy.json.max_array_length;
        let last_wins = policy.json.duplicate_keys == "last-wins";
        let entries = content
            .iter()
            .map(|(media, id)| {
                let media = media.split(';').next().unwrap_or_default().trim();
                let validator = reads_as_json(media)
                    .then(|| Validation::json(defs, id, depth, array))
                    .transpose()?
                    .map(|validator| Arc::new(validator.with_last_wins(last_wins)));
                Ok((media.to_owned(), validator))
            })
            .collect::<Result<_, &'static str>>()?;
        let structure =
            Arc::new(Validation::json_structure(depth, array)?.with_last_wins(last_wins));
        Ok(Self::Json { entries, structure })
    }

    /// What the body has to pass, or `None` for a declared type that is not JSON. A type the operation does not
    /// declare is still held to JSON structure, so relabelling a body is not a way around its schema.
    pub fn select(&self, headers: &HeaderMap) -> Option<&Arc<Validation>> {
        let (entries, structure) = match self {
            Self::Soap(validator) => return Some(validator),
            Self::Json { entries, structure } => (entries, structure),
        };
        let media = crate::media_type(headers).unwrap_or_default();
        let matches_suffix = |value: &str| {
            value
                .as_bytes()
                .last_chunk::<5>()
                .is_some_and(|tail| tail.eq_ignore_ascii_case(b"+json"))
        };
        let selected = entries
            .iter()
            .find(|(key, _)| !media.is_empty() && media.eq_ignore_ascii_case(key))
            .or_else(|| {
                entries.iter().find(|(key, _)| {
                    key == "*/*"
                        || key.strip_suffix("/*").is_some_and(|major| {
                            media
                                .split_once('/')
                                .is_some_and(|(actual, _)| actual.eq_ignore_ascii_case(major))
                        })
                        || (key.starts_with("application/")
                            && key.ends_with("+json")
                            && matches_suffix(media))
                })
            });
        if let Some((_, validator)) = selected {
            validator.as_ref()
        } else if let [(_, validator)] = entries.as_slice()
            && media.is_empty()
        {
            validator.as_ref()
        } else {
            Some(structure)
        }
    }
}

impl ResponseRules {
    pub fn contract(&self, status: StatusCode) -> Option<&ResponseContract> {
        match &self.selector {
            ResponseSelector::Ok(contract) => (status == StatusCode::OK).then_some(contract),
            ResponseSelector::Statuses(rules) => rules
                .exact
                .get(&status)
                .or_else(|| {
                    rules
                        .classes
                        .get(usize::from(status.as_u16() / 100))
                        .and_then(Option::as_ref)
                })
                .or(rules.default.as_ref()),
        }
    }

    fn rest(
        responses: &HashMap<String, ResponseSchema>,
        defs: &Arc<Value>,
        policy: &Always,
        warning: bool,
    ) -> Result<Self, &'static str> {
        let depth = policy.max_depth;
        let array = policy.json.max_array_length;
        let compile = |schema: &ResponseSchema| -> Result<ResponseContract, &'static str> {
            let body = if schema.content.is_empty() {
                None
            } else {
                Some(BodyValidators::json(&schema.content, defs, policy)?)
            };
            Ok(ResponseContract {
                headers: Parameters::response_headers(&schema.headers, defs, depth, array)?,
                body,
            })
        };
        if responses.len() == 1
            && let Some(schema) = responses.get("200")
        {
            return Ok(Self {
                warning,
                selector: ResponseSelector::Ok(compile(schema)?),
            });
        }
        let mut rules = ResponseStatuses::default();
        for (status, schema) in responses {
            let contract = compile(schema)?;
            match status.as_bytes() {
                b"default" => rules.default = Some(contract),
                [first @ b'1'..=b'5', b'X', b'X'] => {
                    rules.classes[usize::from(first - b'0')] = Some(contract);
                }
                [first @ b'1'..=b'5', b'x', b'x'] => {
                    rules.classes[usize::from(first - b'0')].get_or_insert(contract);
                }
                [b'1'..=b'5', b'0'..=b'9', b'0'..=b'9'] => {
                    let code = StatusCode::from_bytes(status.as_bytes())
                        .map_err(|_| "invalid response status")?;
                    rules.exact.insert(code, contract);
                }
                _ => return Err("unsupported response status selector"),
            }
        }
        Ok(Self {
            warning,
            selector: ResponseSelector::Statuses(Box::new(rules)),
        })
    }
}

fn validation_mode(
    mode: &str,
    validator: Option<BodyValidators>,
) -> (Option<BodyValidators>, Option<BodyValidators>) {
    if mode == "warning" {
        (None, validator)
    } else {
        (validator, None)
    }
}

enum Segment {
    Literal(String),
    Parameter(String),
}

pub struct Route {
    pub base: String,
    pub soap: Option<SoapVersion>,
    pub error_format: ErrorFormat,
    pub jsonrpc: bool,
    pub card: Option<crate::rpc::AgentCard>,
    pub deprecated: bool,
    pub sunset: Option<HeaderValue>,
    pub rules: Result<RouteRules, &'static str>,
    pub log: Arc<RouteLog>,
}

/// The two ceilings a body is refused under, worded as the inbound check words them (step 3).
pub const CAP_OWNER_GATEWAY: &str = "this gateway's ceiling";
pub const CAP_OWNER_ROUTE: &str = "this route's validate.always ceiling";
/// A SOAP route's cap is `limits.xml.maxBytes` when that is the smallest of the three ceilings (see the SOAP clamp
/// where the cap is built). Named, so a caller is not told that the gateway's own ceiling refused it.
pub const CAP_OWNER_XML: &str = "this API's limits.xml.maxBytes";

pub struct RouteRules {
    pub resource_id: String,
    pub subscriber_limits: SubscriberLimits,
    pub streams: Option<StreamRule>,
    pub stream_count: Arc<AtomicUsize>,
    pub admission: Admission,
    pub origins: Vec<Origin>,
    pub rotation: Option<Rotation>,
    pub retries: Option<Retry>,
    pub request: Headers,
    pub response: Headers,
    pub cap: usize,
    /// Which ceiling `cap` is, named as the inbound check names it when it refuses a declared body over it.
    pub cap_owner: &'static str,
    pub media: Vec<String>,
    pub rewrite: UpstreamRewrite,
    pub subscription_key: Option<SubscriptionKey>,
    /// The policy names a `${header.<name>}`, so the request's headers are copied for the templates.
    pub reads_headers: bool,
    pub json_scan: Option<Validation>,
    pub rpc: Option<crate::rpc::Kind>,
    /// A generated MCP server's identity and tool list (mcp-from-rest). `None` on a passthrough server.
    pub generated: Option<crate::mcp_rest::Generated>,
    pub rpc_session: Option<Operation>,
    pub soap_prefix: Option<(usize, usize, usize)>,
    pub cache: Option<CacheRule>,
    pub transform: Option<SoapTransform>,
    /// `transform.reshape`, run on the answer after `transform` (json_reshape.rs).
    pub reshape: Option<Arc<Reshape>>,
    pub kafka_cluster: Option<String>,
    pub kafka_writers: Option<Arc<crate::kafka_writers::KafkaWriters>>,
    operations: Vec<Operation>,
    operation_index: OperationIndex,
    /// The forward-everything operation of a REST route that declares none. `None` otherwise.
    open: Option<Operation>,
}

impl RouteRules {
    pub fn rpc_operation(&self, selector: &str) -> Option<&Operation> {
        self.operation_index
            .rpc
            .get(selector)
            .map(|&index| &self.operations[index])
    }

    pub fn soap_operation(&self, element: &str) -> Option<&Operation> {
        self.operation_index
            .soap
            .get(element)
            .map(|&index| &self.operations[index])
    }

    pub fn operation(&self, method: &Method, path: &str) -> Option<&Operation> {
        // `open` exists only when there are no operations, and then the index finds nothing.
        self.operation_index
            .lookup(&self.operations, method, path)
            .or(self.open.as_ref())
    }
}

#[derive(Default)]
struct OperationIndex {
    soap: HashMap<String, usize>,
    rpc: HashMap<String, usize>,
    rest: HashMap<String, MethodIndex>,
}

#[derive(Default)]
struct MethodIndex {
    literal: HashMap<String, usize>,
    parameterized: HashMap<usize, TemplateIndex>,
}

#[derive(Default)]
struct TemplateIndex {
    anchors: HashMap<usize, HashMap<String, Vec<usize>>>,
    wildcard: Option<usize>,
}

impl OperationIndex {
    fn compile(operations: &[Operation], bindings: &[Binding], soap: bool, rpc: bool) -> Self {
        let mut index = Self::default();
        for (i, (op, binding)) in operations.iter().zip(bindings).enumerate() {
            if rpc {
                if let Some(selector) = &binding.selector {
                    index.rpc.insert(selector.clone(), i);
                }
                continue;
            }
            if soap {
                if let Some(element) = &op.element {
                    index.soap.entry(element.clone()).or_insert(i);
                }
                continue;
            }
            let group = index.rest.entry(op.method.clone()).or_default();
            if op.literals == op.segments.len() {
                group
                    .literal
                    .entry(binding.template.trim_matches('/').to_owned())
                    .or_insert(i);
            } else {
                let templates = group.parameterized.entry(op.segments.len()).or_default();
                // One literal anchors each template. The last literal commonly names the
                // operation on large REST contracts, even when resource prefixes are shared.
                if let Some((position, Segment::Literal(value))) = op
                    .segments
                    .iter()
                    .enumerate()
                    .rfind(|(_, part)| matches!(part, Segment::Literal(_)))
                {
                    templates
                        .anchors
                        .entry(position)
                        .or_default()
                        .entry(value.clone())
                        .or_default()
                        .push(i);
                } else {
                    templates.wildcard.get_or_insert(i);
                }
            }
        }
        for group in index.rest.values_mut() {
            for templates in group.parameterized.values_mut() {
                for ids in templates.anchors.values_mut().flat_map(HashMap::values_mut) {
                    ids.sort_by_key(|&i| (std::cmp::Reverse(operations[i].literals), i));
                }
            }
        }
        index
    }

    fn lookup<'a>(
        &self,
        operations: &'a [Operation],
        method: &Method,
        path: &str,
    ) -> Option<&'a Operation> {
        let exact = self.rest.get(method.as_str());
        let fallback = (method == Method::HEAD)
            .then(|| self.rest.get("GET"))
            .flatten();
        let literal = path.trim_matches('/');
        if let Some(&i) = exact
            .and_then(|group| group.literal.get(literal))
            .or_else(|| fallback.and_then(|group| group.literal.get(literal)))
        {
            return Some(&operations[i]);
        }
        let arity = segments(path).count();
        let matching =
            |group: Option<&MethodIndex>| {
                let templates = group?.parameterized.get(&arity)?;
                let rank = |i: usize| (std::cmp::Reverse(operations[i].literals), i);
                let mut best = templates.wildcard;
                for (position, token) in segments(path).enumerate() {
                    let Some(ids) = templates
                        .anchors
                        .get(&position)
                        .and_then(|values| values.get(token))
                    else {
                        continue;
                    };
                    for &i in ids {
                        if best.is_some_and(|best| rank(best) <= rank(i)) {
                            break;
                        }
                        if operations[i].segments.iter().zip(segments(path)).all(
                            |(segment, part)| match segment {
                                Segment::Literal(literal) => literal == part,
                                Segment::Parameter(_) => true,
                            },
                        ) {
                            best = Some(i);
                            break;
                        }
                    }
                }
                best.map(|i| &operations[i])
            };
        match (matching(exact), matching(fallback)) {
            (Some(first), Some(second)) if second.literals > first.literals => Some(second),
            (Some(first), _) => Some(first),
            (None, second) => second,
        }
    }
}

struct Prerequisites {
    subscriber_limits: SubscriberLimits,
    streams: Option<StreamRule>,
    admission: Admission,
    origins: Vec<Origin>,
    rotation: Option<Rotation>,
    retries: Option<Retry>,
    request: Headers,
    response: Headers,
    timeout: Duration,
    cap: usize,
    policy: Policy,
    rewrite: UpstreamRewrite,
    subscription_key: Option<SubscriptionKey>,
    reads_headers: bool,
    cache: Option<CacheRule>,
    transform: Option<SoapTransform>,
    reshape: Option<Arc<Reshape>>,
    kafka_cluster: Option<String>,
    kafka_writers: Option<Arc<crate::kafka_writers::KafkaWriters>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Rewrite {
    strip_base_path: Option<bool>,
    path: Option<String>,
    copy_unmatched_params: Option<bool>,
    #[serde(default)]
    query: RewriteQuery,
}

/// How the upstream path and query are built: the route's `rewrite`, or an operation's own
/// `operations["<id>"].rewrite`, which replaces it whole as every per-operation unit does.
pub struct UpstreamRewrite {
    pub strip_base: bool,
    pub path: Option<String>,
    pub copy_query: bool,
    pub query: RewriteQuery,
}

impl Default for UpstreamRewrite {
    /// No `rewrite` unit at all: the base path still comes off, and the query travels unchanged.
    fn default() -> Self {
        Self {
            strip_base: true,
            path: None,
            copy_query: true,
            query: RewriteQuery::default(),
        }
    }
}

impl UpstreamRewrite {
    fn compile(raw: &Value) -> Result<Self, &'static str> {
        let rewrite: Rewrite =
            serde_json::from_value(raw.clone()).map_err(|_| "unsupported rewrite")?;
        let mut compiled = Self {
            strip_base: rewrite.strip_base_path.unwrap_or(true),
            query: rewrite.query,
            ..Self::default()
        };
        if let Some(path) = rewrite.path {
            crate::template::validate_path(&path)?;
            compiled.copy_query = rewrite.copy_unmatched_params.unwrap_or(true);
            compiled.path = Some(path);
        }
        Ok(compiled)
    }
}

#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct RewriteQuery {
    set: BTreeMap<String, String>,
    remove: Vec<String>,
}

impl RewriteQuery {
    pub fn render<'a>(
        &self,
        query: Option<&'a str>,
        context: &crate::template::Context<'_>,
    ) -> Option<Cow<'a, str>> {
        if self.set.is_empty() && self.remove.is_empty() {
            return query.map(Cow::Borrowed);
        }
        let mut pairs: Vec<_> = form_urlencoded::parse(query.unwrap_or_default().as_bytes())
            .filter(|(key, _)| !self.remove.iter().any(|name| name == key.as_ref()))
            .map(|(key, value)| (key.into_owned(), value.into_owned()))
            .collect();
        for (name, value) in &self.set {
            let value = crate::template::render(value, context);
            let mut first = true;
            pairs.retain_mut(|(key, current)| {
                if key != name {
                    return true;
                }
                if !std::mem::replace(&mut first, false) {
                    return false;
                }
                current.clear();
                current.push_str(&value);
                true
            });
            if first {
                pairs.push((name.clone(), value.into_owned()));
            }
        }
        (!pairs.is_empty()).then(|| {
            Cow::Owned(
                form_urlencoded::Serializer::new(String::new())
                    .extend_pairs(pairs)
                    .finish(),
            )
        })
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct KafkaProduce {
    cluster_id: String,
    /// Per topic, its active WRITE grants' principals. Written by the control plane's build, never by
    /// an owner; absent on a document from before the check, which then admits as it always did.
    writers: Option<HashMap<String, crate::kafka_writers::WritersWire>>,
    oauth: Option<crate::kafka_writers::OauthWire>,
}

pub fn kafka_name(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 249
        && !matches!(value, "." | "..")
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.'))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct WireTransform {
    request: Option<String>,
    response: Option<String>,
    reshape: Option<Value>,
}

/// The `transform` unit, as shared/policy.ts accepts it. `none` on either side is a no-op, and an
/// absent key is `none`, so `{}` and `{"request":"none","response":"none"}` change nothing. The
/// reader takes `transform?.response ?? "none"` and never the request
/// side. `soap-to-json` only a SOAP route can carry. `reshape` edits a JSON answer — a REST one, or a
/// SOAP one after `soap-to-json` made it JSON — and never an RPC one, whose body is the protocol.
fn transform_unit(
    raw: &Value,
    kind: &str,
    xml: &XmlLimits,
) -> Result<(Option<SoapTransform>, Option<Arc<Reshape>>), &'static str> {
    let wire: WireTransform =
        serde_json::from_value(raw.clone()).map_err(|_| "unsupported transform policy")?;
    let reshape = match wire.reshape {
        None => None,
        Some(raw) if matches!(kind, "rest" | "soap") => Some(Arc::new(Reshape::compile(&raw)?)),
        Some(_) => return Err("unsupported transform policy"),
    };
    let soap = match (
        wire.request.as_deref().unwrap_or("none"),
        wire.response.as_deref().unwrap_or("none"),
    ) {
        ("none", "none") => None,
        ("none", "soap-to-json") if kind == "soap" => Some(SoapTransform {
            depth: xml.max_depth,
            elements: xml.max_elements,
        }),
        _ => return Err("unsupported transform policy"),
    };
    Ok((soap, reshape))
}

fn timeout_ms(raw: &Value) -> Result<Duration, &'static str> {
    raw.as_u64()
        .filter(|n| (1..=240_000).contains(n))
        .map(Duration::from_millis)
        .ok_or("unsupported timeout")
}

impl WireRoute {
    fn soap_version(&self) -> Option<SoapVersion> {
        self.soap
            .as_ref()
            .and_then(|soap| SoapVersion::from_wire(&soap.version))
    }

    fn error_format(&self) -> Option<ErrorFormat> {
        let Some(raw) = self.policy.get("errorFormat") else {
            return Some(match self.kind.as_str() {
                "soap" => ErrorFormat::Soap(self.soap_version()?),
                "mcp" | "a2a" => ErrorFormat::JsonRpc,
                _ => ErrorFormat::Problem,
            });
        };
        let object = raw.as_object()?;
        match object.get("shape")?.as_str()? {
            "problem+json" if object.len() == 1 => Some(ErrorFormat::Problem),
            "jsonrpc" if object.len() == 1 && matches!(self.kind.as_str(), "mcp" | "a2a") => {
                Some(ErrorFormat::JsonRpc)
            }
            "soap-fault" if self.kind == "soap" => match object.get("soapVersion") {
                None if object.len() == 1 => Some(ErrorFormat::Soap(SoapVersion::V11)),
                Some(value) if object.len() == 2 => {
                    SoapVersion::from_wire(value.as_str()?).map(ErrorFormat::Soap)
                }
                _ => None,
            },
            _ => None,
        }
    }

    fn jsonrpc(&self) -> bool {
        crate::rpc::Kind::from_route(&self.kind).is_some()
            && self
                .policy
                .get("errorFormat")
                .is_none_or(|format| format["shape"] == "jsonrpc")
    }

    fn sunset_header(&self) -> Option<HeaderValue> {
        use time::{OffsetDateTime, format_description::well_known::Rfc3339};

        let raw = self.sunset_at.as_deref()?;
        let date = OffsetDateTime::parse(raw, &Rfc3339).ok()?;
        HeaderValue::from_str(&http_date(date)?).ok()
    }

    fn prerequisites(
        &self,
        doc: &Document,
        client_certificates_configured: bool,
        identities: &mut IdentityCaches,
    ) -> Result<Prerequisites, &'static str> {
        let rpc = crate::rpc::Kind::from_route(&self.kind);
        if (!matches!(self.kind.as_str(), "rest" | "soap") && rpc.is_none())
            || !matches!(
                self.lifecycle.as_str(),
                "" | "active" | "published" | "deprecated" | "retired"
            )
        {
            return Err("unsupported route lifecycle");
        }
        if rpc == Some(crate::rpc::Kind::A2a) && self.a2a.is_none() {
            return Err("missing A2A agent card");
        }
        let backend = self.backend.as_ref().ok_or("missing backend")?;
        if !(1..=8).contains(&backend.pool.len())
            || !matches!(
                backend.rule.as_deref(),
                None | Some("failover" | "round-robin")
            )
        {
            return Err("unsupported backend pool");
        }
        let rotation = (backend.pool.len() > 1 && backend.rule.as_deref() == Some("round-robin"))
            .then(|| Rotation::new(backend.pool.iter().map(|peer| peer.weight.unwrap_or(1))));
        let mut origins = Vec::with_capacity(backend.pool.len());
        let mut subscriber_limits = SubscriberLimits::default();
        let mut streams = None;
        for peer in &backend.pool {
            let uri: Uri = peer.url.parse().map_err(|_| "invalid upstream URL")?;
            if !matches!(uri.scheme_str(), Some("http" | "https"))
                || uri.authority().is_none_or(|a| a.as_str().contains('@'))
            {
                return Err("unsupported upstream URL");
            }
            if uri.scheme_str() != Some("https") && self.client_identity().is_some() {
                return Err("backend client identity requires HTTPS");
            }
            if origins.iter().any(|entry: &Origin| entry.uri == uri) {
                return Err("duplicate backend origin");
            }
            // Backend TLS is read only where a connection is made with TLS. An exception on an origin
            // without it changes nothing, and it is ignored there as well.
            let tls = (uri.scheme_str() == Some("https"))
                .then(|| peer.tls.as_ref().unwrap_or(&backend.tls).policy())
                .transpose()?;
            origins.push(Origin {
                uri,
                breaker: None,
                tls,
                secure: None,
            });
        }
        let mut validate = None;
        let mut request = Headers::default();
        let mut response = Headers::default();
        let mut timeout = Duration::from_secs(120);
        let mut rewrite = UpstreamRewrite::default();
        let mut subscription_key = None;
        let mut admission = Admission::default();
        let mut cache = None;
        let mut transform = None;
        let mut reshape = None;
        let mut kafka_cluster = None;
        let mut kafka_writers = None;
        let mut retries = None;
        let mut breaker = None;
        for (key, raw) in &self.policy {
            match key.as_str() {
                "rewrite" => rewrite = UpstreamRewrite::compile(raw)?,
                "errorFormat" if self.error_format().is_some() => {}
                "validate" => {
                    validate = Some(
                        serde_json::from_value(raw.clone())
                            .map_err(|_| "invalid validation policy")?,
                    )
                }
                "timeoutMs" => timeout = timeout_ms(raw)?,
                "auth.subscriptionKey" => {
                    let wire: WireSubscriptionKey = serde_json::from_value(raw.clone())
                        .map_err(|_| "invalid subscription policy")?;
                    let name = wire.name.clone();
                    let bearer = match wire.scheme.as_deref() {
                        None => false,
                        Some("Bearer") if wire.location == "header" => true,
                        Some(_) => return Err("unsupported subscription key scheme"),
                    };
                    let source = match wire.location.as_str() {
                        "header" => KeySource::Header(parse_header(&wire.name)?),
                        "query" if !wire.name.is_empty() => KeySource::Query(wire.name),
                        _ => return Err("unsupported subscription key location"),
                    };
                    subscription_key = Some(SubscriptionKey {
                        source,
                        bearer,
                        name,
                        forward: wire.forward_credentials,
                        products: self.product_ids.clone(),
                    });
                }
                "headers.request" => request = Headers::compile(raw)?,
                "headers.response" => response = Headers::compile(raw)?,
                "cors" => admission.cors = Some(Cors::compile(raw)?),
                "ipAllow" => admission.allow = policies::networks(raw)?,
                "preconditions" => {
                    admission.preconditions = Precondition::compile_all(raw, &doc.references)?
                }
                "auth.basic" => admission.basic = Some(Basic::compile(raw, &doc.references)?),
                "backendAuth" => {
                    admission.backend_auth = BackendAuth::compile(
                        raw,
                        &doc.references,
                        self.client_identity().is_some(),
                        &mut identities.tokens,
                    )?
                }
                "concurrency" => admission.concurrency = Some(Concurrency::compile(raw)?),
                key if key
                    .strip_prefix("operations[\"")
                    .and_then(|key| key.split_once("\"]."))
                    .is_some_and(|(id, unit)| {
                        matches!(
                            unit,
                            "timeoutMs" | "validate" | "rateLimit" | "quota" | "cache" | "rewrite"
                        ) && self.operations.iter().any(|op| op.id == id)
                    }) => {}
                "auth.jwt" => {
                    admission.jwt = Some(Jwt::compile(
                        raw,
                        &doc.references.issuers,
                        doc.settings.jwks_min_refetch_sec,
                        &mut identities.jwks,
                    )?)
                }
                "auth.introspection" => {
                    admission.introspection = Some(
                        identities
                            .introspections
                            .compile(raw, &doc.references.issuers)?,
                    )
                }
                "auth.mtls" => {
                    admission.mtls = Some(ClientMtls::compile(raw, client_certificates_configured)?)
                }
                "cache" => cache = Some(CacheRule::compile(raw)?),
                "passthrough" => streams = Some(StreamRule::compile(raw)?),
                "retries" => retries = Some(Retry::compile(raw)?),
                "circuitBreaker" => breaker = Some(BreakerSettings::compile(raw)?),
                "quota" => subscriber_limits.quota = SubscriberLimits::compile(raw, true)?,
                "rateLimit" => subscriber_limits.rate = SubscriberLimits::compile(raw, false)?,
                "transform" => {
                    (transform, reshape) = transform_unit(raw, &self.kind, &doc.limits.xml)?
                }
                "kafkaProduce"
                    if self.kind == "rest"
                        && !self.policy.keys().any(|key| {
                            key == "rewrite"
                                || (key.starts_with("operations[\"")
                                    && key.ends_with("\"].rewrite"))
                        }) =>
                {
                    let kafka: KafkaProduce = serde_json::from_value(raw.clone())
                        .map_err(|_| "invalid Kafka produce policy")?;
                    if !kafka_name(&kafka.cluster_id) {
                        return Err("invalid Kafka cluster identifier");
                    }
                    if kafka.oauth.is_some() && kafka.writers.is_none() {
                        return Err("invalid Kafka produce policy");
                    }
                    kafka_writers = kafka
                        .writers
                        .map(|writers| {
                            crate::kafka_writers::KafkaWriters::compile(
                                writers,
                                kafka.oauth,
                                &doc.references.issuers,
                                doc.settings.jwks_min_refetch_sec,
                                &mut identities.jwks,
                            )
                        })
                        .transpose()?
                        .map(Arc::new);
                    kafka_cluster = Some(kafka.cluster_id);
                }
                "kafkaProduce" => return Err("unsupported Kafka produce policy combination"),
                _ => return Err("unsupported policy unit"),
            }
        }
        let policy: Policy = validate.ok_or("validation policy required")?;
        // The passthrough combinations, as shared/policy.ts refuses them and the runtime still runs them. An upgrade is
        // a REST contract: on mcp, a2a and soap the GET that would upgrade is not a declared operation,
        // and after an upgrade no message is checked against the declared methods. An event stream is
        // streamed unvalidated and uncached (`streamEvents` never stores), so a cache unit on any
        // operation would replay a finished body in place of a live stream. A SOAP route may stream
        // its answer like a REST one: its request is still enveloped, matched and validated first.
        let scoped_cache = self
            .policy
            .keys()
            .any(|key| key.starts_with("operations[\"") && key.ends_with("\"].cache"));
        if streams.is_some_and(|stream| {
            (stream.websocket && self.kind != "rest")
                || cache.is_some()
                || scoped_cache
                || transform.is_some()
                || reshape.is_some()
                || (rpc.is_none() && stream.sse && policy.response != "disabled")
        }) {
            return Err("unsupported stream policy combination");
        }
        if subscription_key.is_none()
            && (!subscriber_limits.is_empty()
                || self.policy.keys().any(|key| {
                    key.starts_with("operations[\"")
                        && (key.ends_with("\"].rateLimit") || key.ends_with("\"].quota"))
                }))
        {
            return Err("subscriber limits require subscription authentication");
        }
        if !matches!(
            policy.always.json.duplicate_keys.as_str(),
            "reject" | "last-wins"
        ) {
            return Err("unsupported duplicate JSON key policy");
        }
        // The ceiling (inbound step 3): the route's `always` value under the gateway's. The control plane
        // already clamped `always` to `limits.validation` when it built the document (config-build.ts), and the runtime
        // reads that limit nowhere at request time, so it is not read here either.
        let mut cap = policy
            .always
            .max_body_bytes
            .min(doc.settings.max_body_bytes);
        if self.kind == "soap" {
            if self.soap_version().is_none() {
                return Err("unsupported SOAP version");
            }
            cap = cap.min(doc.limits.xml.max_bytes);
        }
        if cap == 0 {
            return Err("invalid validation body cap");
        }
        if admission
            .backend_auth
            .as_ref()
            .is_some_and(BackendAuth::has_query_credential)
        {
            for origin in &mut origins {
                if origin.uri.query().is_some() {
                    let mut parts = origin.uri.clone().into_parts();
                    parts.path_and_query = Some(
                        origin
                            .uri
                            .path()
                            .parse()
                            .map_err(|_| "invalid upstream path")?,
                    );
                    origin.uri = Uri::from_parts(parts).map_err(|_| "invalid upstream URL")?;
                }
            }
        }
        if let Some(settings) = breaker {
            for origin in &mut origins {
                origin.breaker = Some(Arc::new(Breaker::new(settings)));
            }
        }
        let reads_headers = self.template_headers(&admission, subscription_key.as_ref())?;
        Ok(Prerequisites {
            subscriber_limits,
            streams,
            admission,
            origins,
            rotation,
            retries,
            request,
            response,
            timeout,
            cap,
            policy,
            rewrite,
            subscription_key,
            reads_headers,
            cache,
            transform,
            reshape,
            kafka_cluster,
            kafka_writers,
        })
    }

    /// The request headers this route's templates read, refused where shared/policy.ts refuses them:
    /// a framing header, or one an authentication unit consumes and strips. Copying a stripped
    /// credential through a template would undo the strip that `forwardCredentials` decides.
    fn template_headers(
        &self,
        admission: &Admission,
        subscription_key: Option<&SubscriptionKey>,
    ) -> Result<bool, &'static str> {
        let mut names = Vec::new();
        for value in self.policy.values() {
            crate::template::referenced_headers(value, &mut names);
        }
        for name in &names {
            let name = parse_header(name).map_err(|_| "unsupported request header template")?;
            let consumed = subscription_key
                .is_some_and(|key| !key.forward && key.header_name() == Some(name.as_str()))
                || (name == AUTHORIZATION
                    && (admission.basic.as_ref().is_some_and(|auth| !auth.forward)
                        || admission
                            .introspection
                            .as_ref()
                            .is_some_and(|auth| !auth.forward)))
                || admission
                    .jwt
                    .as_ref()
                    .is_some_and(|jwt| !jwt.forward && jwt.header == name);
            if consumed {
                return Err("request header template reads a credential");
            }
        }
        Ok(!names.is_empty())
    }

    fn client_identity(&self) -> Option<&str> {
        self.backend
            .as_ref()?
            .client_cert_ref
            .as_deref()
            .filter(|id| !id.is_empty())
    }

    fn operations(
        &self,
        pre: Prerequisites,
        doc: &Document,
        artifact: &Artifact,
    ) -> Result<RouteRules, &'static str> {
        let rpc = crate::rpc::Kind::from_route(&self.kind);
        if rpc.is_some()
            && self.operations.iter().any(|binding| {
                binding
                    .selector
                    .as_ref()
                    .is_none_or(|selector| selector.is_empty())
                    || binding.method != "POST"
            })
        {
            return Err("invalid RPC operation binding");
        }
        let operations: Vec<_> = self
            .operations
            .iter()
            .map(|binding| {
                let mut literals = 0;
                let segments = segments(&binding.template)
                    .map(|part| {
                        if part.len() > 2 && part.starts_with('{') && part.ends_with('}') {
                            Segment::Parameter(part[1..part.len() - 1].to_owned())
                        } else {
                            literals += 1;
                            Segment::Literal(part.to_owned())
                        }
                    })
                    .collect();
                let timeout = self
                    .policy
                    .get(&format!("operations[\"{}\"].timeoutMs", binding.id))
                    .map_or(Ok(pre.timeout), timeout_ms);
                // An operation's own rewrite. One that cannot be compiled makes only its own operation
                // unavailable, as a bad per-operation timeout does.
                let rewrite = self
                    .policy
                    .get(&format!("operations[\"{}\"].rewrite", binding.id))
                    .map(UpstreamRewrite::compile)
                    .transpose();
                let rules = timeout.and_then(|_| {
                    rewrite.as_ref().map_err(|reason| *reason)?;
                    self.compile_operation(binding, &pre, &doc.limits, artifact)
                });
                let rewrite = rewrite.ok().flatten();
                // A produce takes the topic from `{topic}`, and is one record when nothing follows it or
                // a batch when `/batch` does. Any other tail is not a produce this route can make.
                let kafka_target = pre.kafka_cluster.as_ref().and_then(|_| {
                    let parts: Vec<&str> = crate::parameters::segments(&binding.template).collect();
                    let index = parts.iter().position(|part| *part == "{topic}")?;
                    let batch = match &parts[index + 1..] {
                        [] => false,
                        ["batch"] => true,
                        _ => return None,
                    };
                    binding
                        .method
                        .eq_ignore_ascii_case("POST")
                        .then_some((index, batch))
                });
                let topic_segment = kafka_target.map(|(index, _)| index);
                let kafka_batch = kafka_target.is_some_and(|(_, batch)| batch);
                let rules = if pre.kafka_cluster.is_some() && topic_segment.is_none() {
                    Err("Kafka produce operation requires a POST topic parameter")
                } else {
                    rules
                };
                // A generated tool's REST request. One that cannot be compiled makes only its own tool
                // unavailable: the other tools of the server keep answering.
                let (rest, rules) = match binding.rest.clone() {
                    None => (None, rules),
                    Some(wire) => match crate::mcp_rest::RestCall::compile(wire) {
                        Ok(call) => (Some(call), rules),
                        Err(reason) => (None, Err(reason)),
                    },
                };
                Operation {
                    id: binding.id.clone(),
                    method_template: format!(
                        "{} {}",
                        binding.method.to_ascii_uppercase(),
                        binding.template
                    ),
                    method: binding.method.to_ascii_uppercase(),
                    segments,
                    literals,
                    action: binding.soap_action.clone(),
                    element: binding.element.clone(),
                    topic_segment,
                    kafka_batch,
                    timeout: timeout.unwrap_or(pre.timeout),
                    rewrite,
                    rules,
                    rest,
                }
            })
            .collect();
        // A route that declares no operations is not an unsupported one. `all` over an empty list is
        // vacuously true, so the check needs the emptiness test; such a route is served, as does
        // `RouteRules::operation` through `open` below.
        if !operations.is_empty() && operations.iter().all(|op| op.rules.is_err()) {
            return Err("no supported operation");
        }
        let operation_index = OperationIndex::compile(
            &operations,
            &self.operations,
            self.kind == "soap",
            rpc.is_some(),
        );
        if rpc.is_some() && operation_index.rpc.len() != operations.len() {
            return Err("duplicate RPC operation selector");
        }
        // A generated server (mcp-from-rest) is an MCP route and nothing else; a generated block on any
        // other kind would be a contract this gateway does not know how to answer.
        let generated = match self.mcp.as_ref().and_then(|mcp| mcp.generated.clone()) {
            None => None,
            Some(wire) if rpc == Some(crate::rpc::Kind::Mcp) => {
                Some(crate::mcp_rest::Generated::compile(wire)?)
            }
            Some(_) => return Err("generated MCP server on a route that is not MCP"),
        };
        let rpc_session = (rpc == Some(crate::rpc::Kind::Mcp)
            && pre.streams.is_some_and(|stream| stream.sse))
        .then(|| Operation {
            id: String::new(),
            method_template: "GET /".into(),
            method: "GET".into(),
            segments: Vec::new(),
            literals: 0,
            action: None,
            element: None,
            topic_segment: None,
            kafka_batch: false,
            timeout: pre.timeout,
            rewrite: None,
            rest: None,
            rules: Ok(OperationRules {
                subscriber_limits: SubscriberLimits::default(),
                cache: None,
                parameters: Parameters::default(),
                validate_request: None,
                response: None,
                warn_request: None,
                request_sampling: None,
                warn_parameters: false,
                request_required: false,
                stream_request: false,
            }),
        });
        // A REST route with no operations forwards whatever arrives under its base path, with its
        // route-level policies and no per-operation contract, as the operation resolver does (the
        // definition declares no operations at all). Its body streams: there is nothing to validate it
        // against. The empty id and the request's own path are what the access line records for it.
        let open = (self.kind == "rest" && operations.is_empty()).then(|| Operation {
            id: String::new(),
            method_template: String::new(),
            method: String::new(),
            segments: Vec::new(),
            literals: 0,
            action: None,
            element: None,
            topic_segment: None,
            kafka_batch: false,
            timeout: pre.timeout,
            rewrite: None,
            rest: None,
            rules: Ok(OperationRules {
                subscriber_limits: SubscriberLimits::default(),
                cache: None,
                parameters: Parameters::default(),
                validate_request: None,
                response: None,
                warn_request: None,
                request_sampling: None,
                warn_parameters: false,
                request_required: false,
                stream_request: true,
            }),
        });
        Ok(RouteRules {
            resource_id: self.resource_id.clone(),
            open,
            subscriber_limits: pre.subscriber_limits,
            streams: pre.streams,
            stream_count: Arc::default(),
            admission: pre.admission,
            origins: pre.origins,
            rotation: pre.rotation,
            retries: pre.retries,
            request: pre.request,
            response: pre.response,
            cap: pre.cap,
            cap_owner: if self.kind == "soap"
                && doc.limits.xml.max_bytes
                    < pre
                        .policy
                        .always
                        .max_body_bytes
                        .min(doc.settings.max_body_bytes)
            {
                CAP_OWNER_XML
            } else if pre.policy.always.max_body_bytes < doc.settings.max_body_bytes {
                CAP_OWNER_ROUTE
            } else {
                CAP_OWNER_GATEWAY
            },
            json_scan: (self.kind == "rest" || rpc.is_some())
                .then(|| {
                    Validation::json_structure(
                        pre.policy.always.max_depth,
                        pre.policy.always.json.max_array_length,
                    )
                    .map(|rule| {
                        rule.with_last_wins(pre.policy.always.json.duplicate_keys == "last-wins")
                    })
                })
                .transpose()?,
            rpc,
            generated,
            rpc_session,
            media: pre.policy.always.content_type,
            cache: pre.cache,
            transform: pre.transform,
            reshape: pre.reshape,
            kafka_cluster: pre.kafka_cluster,
            kafka_writers: pre.kafka_writers,
            soap_prefix: (self.kind == "soap").then_some((
                doc.limits.xml.max_prefix_bytes,
                doc.limits.xml.max_depth,
                pre.policy
                    .always
                    .xml
                    .max_elements
                    .min(doc.limits.xml.max_elements),
            )),
            rewrite: pre.rewrite,
            subscription_key: pre.subscription_key,
            reads_headers: pre.reads_headers,
            operations,
            operation_index,
        })
    }

    fn compile_operation(
        &self,
        binding: &Binding,
        pre: &Prerequisites,
        limits: &Limits,
        artifact: &Artifact,
    ) -> Result<OperationRules, &'static str> {
        let policy = &pre.policy;
        let cache = self
            .policy
            .get(&format!("operations[\"{}\"].cache", binding.id))
            .map(CacheRule::compile)
            .transpose()?;
        let compile_limit = |unit: &str, quota| {
            self.policy
                .get(&format!("operations[\"{}\"].{unit}", binding.id))
                .map_or_else(
                    || Ok(Vec::new()),
                    |raw| SubscriberLimits::compile(raw, quota),
                )
        };
        let subscriber_limits = SubscriberLimits {
            rate: compile_limit("rateLimit", false)?,
            quota: compile_limit("quota", true)?,
        };
        let scoped: OperationValidation = self
            .policy
            .get(&format!("operations[\"{}\"].validate", binding.id))
            .map(|raw| serde_json::from_value(raw.clone()))
            .transpose()
            .map_err(|_| "unsupported operation validation policy")?
            .unwrap_or_default();
        // The route's own validation is held to its streams before this. An operation's costs only that
        // operation: its stream would run unchecked under a unit that says it is checked.
        let checks = |mode: &Option<String>| mode.as_deref().is_some_and(|mode| mode != "disabled");
        if pre.streams.is_some_and(|stream| {
            (stream.websocket && checks(&scoped.request))
                || (stream.sse
                    && crate::rpc::Kind::from_route(&self.kind).is_none()
                    && checks(&scoped.response))
        }) {
            return Err("unsupported stream policy combination");
        }
        let request = scoped.request.as_deref().unwrap_or(&policy.request);
        let response = scoped.response.as_deref().unwrap_or(&policy.response);
        let body = scoped.body.unwrap_or(policy.body);
        let headers = scoped.headers.unwrap_or(policy.headers);
        if !matches!(request, "blocking" | "disabled" | "warning")
            || !matches!(response, "blocking" | "disabled" | "warning")
        {
            return Err("unsupported validation mode");
        }
        let request_sampling = (request == "warning").then(|| {
            scoped
                .sample
                .as_ref()
                .or(policy.sample.as_ref())
                .cloned()
                .unwrap_or_default()
        });
        if request_sampling
            .as_ref()
            .is_some_and(|sample| !sample.valid())
        {
            return Err("invalid request warning sampling configuration");
        }
        let op = artifact
            .operations
            .get(&binding.id)
            .ok_or("unsupported operation metadata")?;
        // An operation the compiler could not validate — no schema, or a schema it refused, such as
        // a `$ref` that resolves nowhere — is served unvalidated, as the spec requires
        // (data-plane-gateway spec, "An operation has no schema"). Refusing it instead held back
        // the whole estate under APIM_RUST_REQUIRE_FULL_COVERAGE: one petstore operation with an
        // unresolvable error schema kept alpha's gateway from ever activating (2026-12-08).
        match op.state.as_str() {
            "ok" => {}
            "no-schema" | "unsupported-schema" => {
                return Ok(OperationRules {
                    subscriber_limits,
                    cache,
                    parameters: Parameters::default(),
                    validate_request: None,
                    response: None,
                    warn_request: None,
                    request_sampling: None,
                    warn_parameters: false,
                    request_required: false,
                    stream_request: true,
                });
            }
            _ => return Err("unsupported operation metadata"),
        }
        if self.kind == "soap" && artifact.kind == "xsd-set" {
            let xsd = artifact.xsd.as_ref().ok_or("missing XSD bundle")?;
            let input = op
                .input_element
                .as_deref()
                .filter(|s| binding.element.as_deref() == Some(*s))
                .ok_or("unsupported SOAP element")?;
            let depth = policy.always.max_depth.min(limits.xml.max_depth);
            let count = policy.always.xml.max_elements.min(limits.xml.max_elements);
            let version = self.soap_version().ok_or("unsupported SOAP version")?;
            let request_validator = (request != "disabled" && body)
                .then(|| {
                    Validation::soap(xsd, input, version, depth, count)
                        .map(|validator| BodyValidators::Soap(Arc::new(validator)))
                })
                .transpose()?;
            let response = if response != "disabled" {
                let element = op
                    .output_element
                    .as_deref()
                    .ok_or("missing SOAP response element")?;
                Some(ResponseRules {
                    warning: response == "warning",
                    selector: ResponseSelector::Ok(ResponseContract {
                        headers: Parameters::default(),
                        body: Some(BodyValidators::Soap(Arc::new(Validation::soap(
                            xsd, element, version, depth, count,
                        )?))),
                    }),
                })
            } else {
                None
            };
            let (validate_request, warn_request) = validation_mode(request, request_validator);
            return Ok(OperationRules {
                subscriber_limits,
                cache,
                parameters: Parameters::default(),
                validate_request,
                response,
                warn_request,
                request_sampling,
                warn_parameters: false,
                request_required: true,
                stream_request: request != "blocking" || !body,
            });
        }
        if self.kind == "soap" || artifact.kind != "json-schema" {
            return Err("artifact kind does not match route");
        }
        let parameters = if request != "disabled" && headers {
            Parameters::compile(
                &op.parameters,
                &artifact.defs,
                &binding.template,
                policy.always.max_depth,
                policy.always.json.max_array_length,
            )?
        } else {
            Parameters::default()
        };
        let request_schema = op
            .request
            .as_ref()
            .filter(|_| request != "disabled" && body);
        let request_validator = request_schema
            .map(|schema| BodyValidators::json(&schema.content, &artifact.defs, &policy.always))
            .transpose()?;
        let response = if response != "disabled" && !op.responses.is_empty() {
            Some(ResponseRules::rest(
                &op.responses,
                &artifact.defs,
                &policy.always,
                response == "warning",
            )?)
        } else {
            None
        };
        let (validate_request, warn_request) = validation_mode(request, request_validator);
        Ok(OperationRules {
            subscriber_limits,
            cache,
            parameters,
            validate_request,
            response,
            warn_request,
            request_sampling,
            warn_parameters: request == "warning",
            request_required: request_schema.is_some_and(|schema| schema.required),
            stream_request: request != "blocking" || !body,
        })
    }
}

pub struct Snapshot {
    pub digest: String,
    pub environment: String,
    pub settings: Settings,
    pub total: usize,
    pub supported: usize,
    pub fully_supported: usize,
    pub unsupported_operations: usize,
    pub cache: Cache,
    pub sampler: Arc<Sampler>,
    /// The `notAfter` of each trust anchor the document carries: `/healthz` counts the live ones.
    pub trust_anchors: Vec<time::OffsetDateTime>,
    subscriptions: HashMap<String, Arc<ActiveSubscription>>,
    routes: HashMap<String, HashMap<String, Route>>,
    longest: usize,
}

impl Snapshot {
    pub fn subscription_ids(&self) -> HashSet<String> {
        self.subscriptions
            .values()
            .filter(|subscription| !subscription.id.is_empty())
            .map(|subscription| subscription.id.clone())
            .collect()
    }

    pub fn complete(&self) -> bool {
        self.total == self.supported && self.unsupported_operations == 0
    }

    /// The number of subscriptions this document grants, for `/healthz`.
    pub fn subscription_count(&self) -> usize {
        self.subscription_ids().len()
    }

    /// The breakers of this document's origins that are not closed, for `/healthz`: the same list
    /// the shared breaker snapshot reports (`CircuitBreaker.snapshot` in `shared/backend.ts`). A breaker shared by
    /// several routes is listed once.
    pub fn open_breakers(&self) -> Vec<Value> {
        let mut seen = HashSet::new();
        let mut open = Vec::new();
        for route in self.routes.values().flat_map(HashMap::values) {
            let Ok(rules) = &route.rules else {
                continue;
            };
            for origin in &rules.origins {
                let Some(breaker) = &origin.breaker else {
                    continue;
                };
                if !seen.insert(Arc::as_ptr(breaker)) {
                    continue;
                }
                if let Some(state) = breaker.open_state() {
                    open.push(json!({"key": origin.uri.to_string(), "state": state}));
                }
            }
        }
        open
    }

    pub fn route(&self, host: &str, path: &str) -> Option<&Route> {
        let exact = self.routes.get(host);
        let wildcard = self.routes.get("*");
        let mut fallback = None;
        let mut end = path.len();
        if end > self.longest {
            end = path.as_bytes()[..=self.longest]
                .iter()
                .rposition(|b| *b == b'/')
                .unwrap_or(0);
        }
        while end > 1 {
            let prefix = &path[..end];
            if let Some(route) = exact.and_then(|m| m.get(prefix)) {
                return Some(route);
            }
            if fallback.is_none() {
                fallback = wildcard.and_then(|m| m.get(prefix));
                if fallback.is_some() && exact.is_none() {
                    return fallback;
                }
            }
            end = path.as_bytes()[..end]
                .iter()
                .rposition(|b| *b == b'/')
                .unwrap_or(0);
        }
        exact
            .and_then(|m| m.get("/"))
            .or(fallback)
            .or_else(|| wildcard.and_then(|m| m.get("/")))
    }
}

/// The wire version this build speaks, in the poll body. The control plane refuses any other with a
/// `400` naming the version it speaks (`wire_mismatch`). It is also the only `configVersion` a document
/// is activated under — shared/config-doc.ts `CONFIG_VERSION`, one number for both.
pub use crate::wire::WIRE_VERSION;

#[derive(Debug)]
pub enum ControlError {
    Revoked,
    Retry(String),
    /// A delta that did not reproduce its digest. Nothing serving changed; the next poll goes out
    /// at once and asks for the whole document (incremental-config).
    Resync(String),
    /// The control plane speaks another wire version. Nothing it answers can activate until this
    /// build is upgraded, so what is serving is kept and the reason is reported on every poll and on
    /// `/healthz`. The config client behaves the same way (plan §10, `[P1-07]`).
    Skew(String),
}

impl ControlError {
    fn retry(error: impl std::fmt::Display) -> Self {
        Self::Retry(error.to_string())
    }
}

/// The control plane's refusal of a poll whose `wireVersion` it does not speak: a `400` whose JSON
/// body names what it speaks as `expected`. Any other `400` is not a version skew and returns
/// `None`, so it stays an ordinary refusal.
fn wire_mismatch(content_type: &str, body: &[u8]) -> Option<String> {
    if !content_type.contains("json") {
        return None;
    }
    let problem: Value = serde_json::from_slice(body).ok()?;
    let expected = problem.get("expected")?.as_u64()?;
    // The reading requires both numbers too: a body that names only one is not this refusal.
    problem.get("received").and_then(Value::as_u64)?;
    Some(format!(
        "wire version {WIRE_VERSION} is not supported by the control plane, which speaks \
         {expected}. New traffic is suspended until a compatible poll succeeds"
    ))
}

/// A `401` or `403` on an artifact or certificate fetch refuses that asset, not the instance. Only the poll
/// revokes an instance (the config client, which reads 401/403 from the poll alone); mapping it to
/// `Revoked` here would decommission a gateway for one schema the control plane will not hand over.
fn asset_refusal(error: ControlError) -> ControlError {
    match error {
        ControlError::Revoked => {
            ControlError::retry("the control plane refused this asset (401 or 403)")
        }
        other => other,
    }
}

/// What the control loop has learned, read by `/healthz` on the request side. The gateway keeps
/// these facts on its config client (`lastPollAt`, `lastError`, `activationBlocked`,
/// `decommissioned`), and the split is the same one: a control plane that cannot be reached is an
/// error to report, and only a document this gateway refused is a block the poll carries.
#[derive(Default)]
pub struct PollStatus {
    pub persisted: Mutex<Option<String>>,
    pub persistence_failed: AtomicBool,
    pub admission: crate::admission::Admission,
    last_poll_at: Mutex<Option<time::OffsetDateTime>>,
    last_error: Mutex<Option<String>>,
    refusal: Mutex<Option<String>>,
    decommissioned: AtomicBool,
    stale_after: Mutex<Option<Duration>>,
}

/// The fields `/healthz` reads from a [`PollStatus`], taken together.
pub struct PollView {
    pub last_poll_at: Option<String>,
    pub stale: bool,
    pub decommissioned: bool,
    pub last_error: Option<String>,
    pub refusal: Option<String>,
}

impl PollStatus {
    /// The poll interval, from which "stale" is judged: three intervals, and at least ten seconds,
    /// as the gateway judges it (gateway-qualification, the `/healthz` requirements).
    pub fn set_interval(&self, interval: Duration) {
        if let Ok(mut stale_after) = self.stale_after.lock() {
            *stale_after = Some((interval * 3).max(Duration::from_secs(10)));
        }
    }

    /// The document this gateway refused, which the next poll reports as `activationBlocked`.
    pub fn refusal(&self) -> Option<String> {
        self.refusal.lock().ok()?.clone()
    }

    pub fn view(&self) -> PollView {
        let last = self.last_poll_at.lock().ok().and_then(|at| *at);
        let stale_after = self
            .stale_after
            .lock()
            .ok()
            .and_then(|after| *after)
            .unwrap_or(Duration::from_secs(10));
        let stale = last.is_none_or(|at| {
            time::OffsetDateTime::now_utc() - at
                > time::Duration::try_from(stale_after).unwrap_or(time::Duration::MAX)
        });
        PollView {
            last_poll_at: last.and_then(|at| {
                at.format(&time::format_description::well_known::Rfc3339)
                    .ok()
            }),
            stale,
            decommissioned: self.decommissioned.load(Relaxed),
            last_error: self.last_error.lock().ok().and_then(|error| error.clone()),
            refusal: self.refusal(),
        }
    }

    /// A poll the control plane answered with a document, or with nothing to change.
    fn settled(&self) {
        self.answered();
        self.decommissioned.store(false, Relaxed);
        self.set(&self.last_error, None);
        self.set(&self.refusal, None);
    }

    /// The control plane revoked this instance's token.
    fn revoked(&self) {
        self.answered();
        self.decommissioned.store(true, Relaxed);
        self.set(&self.last_error, Some("instance token rejected".to_owned()));
    }

    /// A delta this gateway could not reproduce: not a block, the whole document is asked for.
    fn delta_refused(&self, reason: &str) {
        self.answered();
        self.set(&self.last_error, Some(reason.to_owned()));
    }

    /// A document this gateway refused. It keeps serving what it had, and says why on every poll.
    fn refused(&self, reason: &str) {
        self.answered();
        self.set(&self.last_error, Some(reason.to_owned()));
        self.set(&self.refusal, Some(reason.to_owned()));
    }

    /// The control plane could not be reached, or answered with an HTTP error. An HTTP status is
    /// the control plane answering, so it counts as a poll; a transport failure does not.
    fn unreachable(&self, reason: &str) {
        let answered = reason
            .split(' ')
            .next()
            .and_then(|code| code.parse::<u16>().ok())
            .is_some_and(|code| (100..600).contains(&code));
        if answered {
            self.answered();
        }
        self.set(&self.last_error, Some(reason.to_owned()));
    }

    fn answered(&self) {
        self.set(&self.last_poll_at, Some(time::OffsetDateTime::now_utc()));
    }

    fn set<T>(&self, slot: &Mutex<T>, value: T) {
        if let Ok(mut slot) = slot.lock() {
            *slot = value;
        }
    }
}

/// What the gateway has learned from identity providers, kept from one document to the next.
#[derive(Default)]
struct IdentityCaches {
    tokens: TokenClients,
    jwks: JwksCache,
    introspections: IntrospectionCache,
}

impl IdentityCaches {
    fn carried(&self) -> Self {
        Self {
            tokens: backend_auth::carried(&self.tokens),
            jwks: self.jwks.carried(),
            introspections: self.introspections.carried(),
        }
    }
}

pub struct Control {
    simulation: Option<crate::simulation::Simulation>,
    simulation_result: Option<Value>,
    pub url: String,
    pub token: HeaderValue,
    pub name: String,
    pub run_id: String,
    client: ControlClient,
    started_at: String,
    /// Shared with the request side (`/healthz`); see [`PollStatus`].
    status: Arc<PollStatus>,
    /// Set once the control plane has answered a poll with a body, so a failure after that point is
    /// a document refused, and a failure before it is only the control plane being unreachable.
    answered: bool,
    /// The first poll's own limit, taken by that poll (see [`Control::hurry_first_poll`]).
    first_poll: Option<Duration>,
    artifacts: HashMap<String, Arc<ArtifactEntry>>,
    route_concurrency: HashMap<String, Arc<AtomicUsize>>,
    route_streams: HashMap<String, Weak<AtomicUsize>>,
    identities: IdentityCaches,
    breakers: HashMap<(String, Uri), Arc<Breaker>>,
    client_certificates_configured: bool,
    counters: Arc<Counters>,
    /// The quota report outstanding at the control plane, sent again until it is acknowledged.
    quota_reports: QuotaReports,
    quota_snapshot: Option<String>,
    cache: Option<SnapshotCache>,
    telemetry: Option<(Arc<Telemetry>, Arc<Warnings>)>,
    report_bytes: usize,
    report_windows: usize,
    series_limit: usize,
    /// The canonical text of the active document, verified — what a delta is applied to.
    held: Option<Held>,
    /// The last delta was refused: ask for the whole document until one activates.
    want_full: bool,
}

struct Held {
    digest: String,
    text: Box<RawValue>,
}

struct ArtifactEntry {
    parsed: Artifact,
    wire: Option<bytes::Bytes>,
}

pub enum ControlClient {
    Http(Client),
    Https(SecureClient),
}

impl Control {
    pub fn quota_backlog_ready(&self) -> bool {
        self.quota_reports.ready_for_next_batch()
    }

    pub fn new(
        url: String,
        token: HeaderValue,
        name: String,
        run_id: String,
        client: ControlClient,
    ) -> Self {
        Self {
            url,
            token,
            name,
            run_id,
            client,
            started_at: time::OffsetDateTime::now_utc()
                .format(&time::format_description::well_known::Rfc3339)
                .expect("UTC timestamp fits RFC 3339"),
            artifacts: HashMap::new(),
            route_concurrency: HashMap::new(),
            route_streams: HashMap::new(),
            identities: IdentityCaches::default(),
            breakers: HashMap::new(),
            client_certificates_configured: false,
            counters: Arc::default(),
            quota_reports: QuotaReports::default(),
            quota_snapshot: None,
            cache: None,
            telemetry: None,
            report_bytes: DEFAULT_REPORT_BYTES,
            report_windows: default_telemetry_windows(),
            series_limit: default_telemetry_series(),
            held: None,
            want_full: false,
            status: Arc::default(),
            simulation: None,
            simulation_result: None,
            answered: false,
            first_poll: None,
        }
    }

    pub fn simulate(&mut self, snapshot: &Snapshot) {
        if let Some(job) = self.simulation.take() {
            self.simulation_result = Some(json!({"id":job.id, "decision":job.evaluate(snapshot)}));
        }
    }

    /// Records this control loop's outcome in a status the request side already holds.
    pub fn with_status(mut self, status: Arc<PollStatus>) -> Self {
        self.status = status;
        self
    }

    /// Whether a trusted proxy or a direct-TLS client CA verifies client certificates here; the
    /// `auth.mtls` unit is refused without one.
    pub fn with_client_certificates(mut self, configured: bool) -> Self {
        self.client_certificates_configured = configured;
        self
    }

    pub fn with_counters(mut self, counters: Arc<Counters>) -> Self {
        self.counters = counters;
        self
    }

    pub fn with_cache(mut self, cache: Option<SnapshotCache>) -> Self {
        self.cache = cache;
        self
    }

    pub fn with_telemetry(mut self, telemetry: Arc<Telemetry>, warnings: Arc<Warnings>) -> Self {
        self.telemetry = Some((telemetry, warnings));
        self
    }

    /// Before the first poll: with a document saved, that poll has [`FIRST_POLL_TIMEOUT`]. Without one there is
    /// nothing to serve sooner, and abandoning a slow answer would only put the first activation off.
    pub fn hurry_first_poll(&mut self) -> bool {
        let saved = self.cache.as_ref().is_some_and(SnapshotCache::exists);
        self.first_poll = saved.then_some(FIRST_POLL_TIMEOUT);
        saved
    }

    pub async fn restore(&mut self) -> Result<Option<Snapshot>, ControlError> {
        let Some(cache) = &self.cache else {
            return Ok(None);
        };
        let Some(raw) = cache.read().await.map_err(ControlError::retry)? else {
            return Ok(None);
        };
        let saved = SnapshotCache::decode(&raw).map_err(ControlError::retry)?;
        // The saved file is authenticated, but it is a document like any other: what it says must
        // hash to what it states before it serves, or becomes the base a delta is applied to.
        let digest = crate::config_delta::verify(saved.config.get()).map_err(|reason| {
            ControlError::retry(format!("saved gateway configuration refused: {reason}"))
        })?;
        let (snapshot, _) = self.compile(saved.config, Some(&saved)).await?;
        if !snapshot.complete() {
            return Err(ControlError::retry(
                "saved gateway configuration lacks full coverage",
            ));
        }
        *self.status.persisted.lock().unwrap() = Some(digest.clone());
        self.held = Some(Held {
            digest,
            text: saved.config.to_owned(),
        });
        Ok(Some(snapshot))
    }

    pub async fn invalidate_cache(&mut self) {
        *self.status.persisted.lock().unwrap() = None;
        self.held = None;
        if let Some(cache) = &self.cache
            && let Err(error) = cache.invalidate().await
        {
            say!("could not invalidate the revoked gateway snapshot: {error}");
        }
    }

    /// One control-plane request, abandoned after `limit`. The poll and the asset fetches have
    /// different limits, each named below: [`POLL_TIMEOUT`] and [`ASSET_TIMEOUT`].
    async fn request(
        &self,
        method: Method,
        path: &str,
        body: Body,
        cap: usize,
        limit: Duration,
    ) -> Result<bytes::Bytes, ControlError> {
        let call = async {
            let mut request = Request::builder()
                .method(method)
                .uri(format!("{}{}", self.url, path))
                .header(AUTHORIZATION, self.token.clone());
            if !body.is_end_stream() {
                request = request.header(CONTENT_TYPE, "application/json");
            }
            let request = request.body(body).map_err(ControlError::retry)?;
            let response = match &self.client {
                ControlClient::Http(client) => client.request(request).await,
                ControlClient::Https(client) => client.request(request).await,
            }
            .map_err(|error| {
                let mut detail = error.to_string();
                let mut source = std::error::Error::source(&error);
                while let Some(cause) = source {
                    use std::fmt::Write as _;
                    let _ = write!(detail, ": {cause}");
                    source = cause.source();
                }
                ControlError::retry(detail)
            })?;
            match response.status() {
                StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => {
                    return Err(ControlError::Revoked);
                }
                StatusCode::OK => {}
                StatusCode::BAD_REQUEST => {
                    let content_type = response
                        .headers()
                        .get(CONTENT_TYPE)
                        .and_then(|value| value.to_str().ok())
                        .unwrap_or_default()
                        .to_owned();
                    let body = collect(&mut response.into_body(), 4096, true).await.ok();
                    return Err(
                        match body.and_then(|body| wire_mismatch(&content_type, &body)) {
                            Some(reason) => ControlError::Skew(reason),
                            None => ControlError::retry(StatusCode::BAD_REQUEST),
                        },
                    );
                }
                status => return Err(ControlError::retry(status)),
            }
            collect(&mut response.into_body(), cap, true)
                .await
                .map_err(|e| ControlError::retry(format!("{e:?}")))
        };
        tokio::time::timeout(limit, call)
            .await
            .map_err(ControlError::retry)?
    }

    async fn artifact(
        &self,
        reference: &ArtifactRef,
        saved: Option<&Saved<'_>>,
    ) -> Result<Arc<ArtifactEntry>, ControlError> {
        if let Some(artifact) = self
            .artifacts
            .get(&reference.digest)
            .filter(|a| a.parsed.kind == reference.kind)
        {
            return Ok(artifact.clone());
        }
        let hash = reference
            .digest
            .strip_prefix("sha256:")
            .filter(|hash| hash.len() == 64 && hash.bytes().all(|b| b.is_ascii_hexdigit()))
            .ok_or_else(|| ControlError::retry("invalid artifact digest"))?;
        let bytes = if let Some(saved) = saved {
            saved
                .asset(&reference.digest, ARTIFACT_LIMIT)
                .map_err(ControlError::retry)?
        } else {
            let path = format!("/api/gateway/artifacts/{}", reference.digest);
            self.request(
                Method::GET,
                &path,
                full(bytes::Bytes::new()),
                ARTIFACT_LIMIT,
                ASSET_TIMEOUT,
            )
            .await
            .map_err(asset_refusal)?
        };
        if format!("{:x}", crate::digest::sha256(&bytes)) != hash {
            return Err(ControlError::retry("artifact digest mismatch"));
        }
        let artifact: Artifact = serde_json::from_slice(&bytes).map_err(ControlError::retry)?;
        if artifact.kind != reference.kind {
            return Err(ControlError::retry("artifact kind mismatch"));
        }
        Ok(Arc::new(ArtifactEntry {
            parsed: artifact,
            wire: self.cache.is_some().then_some(bytes),
        }))
    }

    async fn client_identity(
        &self,
        reference: &WireIdentity,
        saved: Option<&Saved<'_>>,
        assets: &mut Assets,
    ) -> Result<Material, ControlError> {
        let id = reference.id.as_str();
        if matches!(id, "." | "..")
            || !id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.' | b'_'))
        {
            return Err(ControlError::retry("invalid backend client identity ID"));
        }
        let identity_key = format!("certificate:{id}:{}", reference.thumbprint);
        let bytes = if let Some(saved) = saved {
            saved
                .asset(&identity_key, 1 << 20)
                .map_err(ControlError::retry)?
        } else {
            self.request(
                Method::GET,
                &format!("/api/gateway/certificates/{id}"),
                full(bytes::Bytes::new()),
                1 << 20,
                ASSET_TIMEOUT,
            )
            .await
            .map_err(asset_refusal)?
        };
        // Checked on every read: the thumbprint is what the
        // cache is keyed by, so a response that names another one is refused rather than held under this one.
        let value: Value = serde_json::from_slice(&bytes)
            .map_err(|_| ControlError::retry("invalid client identity response"))?;
        let stated = value
            .get("thumbprint")
            .and_then(Value::as_str)
            .unwrap_or_default();
        if stated != reference.thumbprint {
            return Err(ControlError::retry(format!(
                "certificate {id} arrived with thumbprint {stated}, expected {}",
                reference.thumbprint
            )));
        }
        let material = serde_json::from_value(value)
            .map_err(|_| ControlError::retry("invalid client identity response"))?;
        if self.cache.is_some() && saved.is_none() {
            assets.insert(identity_key, bytes);
        }
        Ok(material)
    }

    /// One poll. The outcome is recorded on the [`PollStatus`] that `/healthz` reads. Only a
    /// document this gateway refused, or the coverage it lacks, is reported back as
    /// `activationBlocked`; an unreachable control plane is an error, not a block (`lastError`).
    pub async fn poll(
        &mut self,
        digest: &str,
        requests_total: usize,
        blocked: Option<&str>,
    ) -> Result<Option<Snapshot>, ControlError> {
        self.answered = false;
        let refusal = self.status.refusal();
        let blocked = blocked.map(str::to_owned).or(refusal);
        let outcome = self
            .poll_document(digest, requests_total, blocked.as_deref())
            .await;
        match &outcome {
            Ok(_) => self.status.settled(),
            Err(ControlError::Revoked) => self.status.revoked(),
            Err(ControlError::Resync(reason)) => self.status.delta_refused(reason),
            // Another wire version: nothing this build could activate, so a block carried on every
            // poll until a side is upgraded, naming both versions.
            Err(ControlError::Skew(reason)) => {
                self.status.admission.block();
                self.status.refused(reason);
            }
            Err(ControlError::Retry(reason)) if self.answered => self.status.refused(reason),
            Err(ControlError::Retry(reason)) => self.status.unreachable(reason),
        }
        outcome
    }

    async fn assemble(&self, manifest: Manifest) -> Result<Box<RawValue>, ControlError> {
        const PART: usize = 4 << 20;
        let Manifest {
            generation,
            bytes,
            hashes,
        } = manifest;
        if bytes == 0
            || bytes > crate::snapshot_cache::CONFIG_LIMIT
            || hashes.len() != bytes.div_ceil(PART)
            || generation.len() != 64
            || !generation.bytes().all(|b| b.is_ascii_hexdigit())
        {
            return Err(ControlError::retry("invalid configuration manifest"));
        }
        let mut document = Vec::with_capacity(bytes);
        let mut reads = stream::iter(hashes.into_iter().enumerate())
            .map(|(index, hash)| {
                let path = format!("/api/gateway/chunks/{generation}/{index}");
                async move {
                    let part = self
                        .request(
                            Method::GET,
                            &path,
                            full(bytes::Bytes::new()),
                            PART,
                            ASSET_TIMEOUT,
                        )
                        .await?;
                    if part.len() != PART.min(bytes - index * PART)
                        || format!("{:x}", crate::digest::sha256(&part)) != hash
                    {
                        return Err(ControlError::retry("configuration chunk mismatch"));
                    }
                    Ok(part)
                }
            })
            .buffered(4);
        while let Some(part) = reads.next().await {
            document.extend_from_slice(&part?);
        }
        if format!("{:x}", crate::digest::sha256(&document)) != generation {
            return Err(ControlError::retry("configuration generation mismatch"));
        }
        RawValue::from_string(String::from_utf8(document).map_err(ControlError::retry)?)
            .map_err(ControlError::retry)
    }

    async fn poll_document(
        &mut self,
        digest: &str,
        requests_total: usize,
        blocked: Option<&str>,
    ) -> Result<Option<Snapshot>, ControlError> {
        // A delta only while the document `activeDigest` names is the one held to apply it to.
        let accepts_delta =
            !self.want_full && self.held.as_ref().is_some_and(|held| held.digest == digest);
        let mut body = json!({"wireVersion":WIRE_VERSION,
            "acceptsQuotaGzip":true, "acceptsQuotaPatch":true,
            "acceptsChunks":true,"acceptsOrderReuse":true, "acceptsPollVersion":crate::wire::DIAGNOSTIC_POLL_VERSION, "instance":{
            "name":self.name, "runId":self.run_id, "activeDigest":digest, "process":process_stats(),
            "startedAt":self.started_at, "requestsTotal":requests_total, "activationBlocked":blocked,
            "acceptsDelta":accepts_delta
        }});
        if let Some(id) = &self.quota_snapshot {
            body["quotaSnapshot"] = json!(id);
        }
        if let Some(result) = &self.simulation_result {
            body["simulationResult"] = result.clone();
        }
        // The outstanding report goes again unchanged if the control plane has not acknowledged it;
        // otherwise a new one takes what the counters hold (`QuotaReports`, review 2026-12-11 §Q3).
        let sent_quota = self
            .quota_reports
            .outgoing(&self.counters)
            .map(|(seq, deltas)| {
                body["quota"] = json!({"deltas": deltas, "seq": seq});
                seq
            });
        body["instance"]["process"]["quotaReportQueued"] = json!(self.quota_reports.queued());
        body["instance"]["process"]["quotaReportAgeMs"] = json!(self.quota_reports.age_ms());
        body["instance"]["process"]["telemetrySeriesLimit"] = json!(self.series_limit);
        // The validation counters are reported as what was counted since the last accepted poll. They
        // are taken back only when this report is accepted, after the round trip (below), so a count
        // made during the poll is in the next report and none is lost or sent twice.
        if let Some((telemetry, _)) = &self.telemetry {
            body["usage"] = telemetry.usage.report();
            body["instance"]["process"]["usageQueued"] = json!(telemetry.usage.queued());
        }
        let mut validation_sent = None;
        let mut report = self.telemetry.as_ref().map(|(telemetry, warnings)| {
            let mut report = telemetry.report(
                time::OffsetDateTime::now_utc(),
                self.report_windows,
                self.report_bytes,
            );
            let counted = telemetry.validation(
                warnings.observed.load(std::sync::atomic::Ordering::Relaxed) as u64,
                warnings.dropped.load(std::sync::atomic::Ordering::Relaxed) as u64,
            );
            report.value["validation"] =
                serde_json::to_value(counted.since(telemetry.validation_acked()))
                    .expect("integer validation totals");
            validation_sent = Some(counted);
            report
        });
        if let Some(report) = &mut report {
            body["instance"]["process"]["telemetrySeriesHeld"] = json!(report.held_series);
            body["telemetry"] = std::mem::take(&mut report.value);
        }
        let limit = self.first_poll.take().unwrap_or(POLL_TIMEOUT);
        let fetched = self
            .request(
                Method::POST,
                "/api/gateway/poll",
                full(body.to_string().into()),
                128 << 20,
                limit,
            )
            .await;
        if matches!(&fetched, Err(ControlError::Retry(reason)) if reason.starts_with("413")) {
            self.report_bytes = halved_report_bytes(self.report_bytes);
            if let Some((telemetry, _)) = &self.telemetry {
                telemetry.usage.too_large();
            }
        }
        // No restore on a failed poll: a refused or unanswered report may already be counted by the
        // control plane, so it is kept and sent again under the same sequence until acknowledged.
        let bytes = fetched?;
        // The control plane answered with a body: from here on a failure is a document refused.
        self.answered = true;
        let envelope: Envelope<'_> = serde_json::from_slice(&bytes).map_err(ControlError::retry)?;
        // Refused before anything in the answer is applied, so the report's counts are sent again and
        // the fleet's counts are not taken in.
        let diagnostics = envelope.wire_version == Some(crate::wire::DIAGNOSTIC_POLL_VERSION);
        if !diagnostics && envelope.wire_version != Some(WIRE_VERSION) {
            return Err(ControlError::Skew(format!(
                "wire version {} is not supported (this build speaks {WIRE_VERSION})",
                envelope
                    .wire_version
                    .map_or_else(|| "absent".to_owned(), |version| version.to_string())
            )));
        }
        if diagnostics && envelope.unchanged && envelope.digest.as_deref() != Some(digest) {
            return Err(ControlError::retry(
                "poll did not confirm the active digest",
            ));
        }
        let aggregates = quota_snapshot(
            self.quota_snapshot.as_deref(),
            envelope.quota_snapshot.as_deref(),
            envelope.quota_gzip.as_deref(),
            envelope.quota_patch,
            envelope.quota_aggregates,
        )
        .inspect_err(|_| {
            self.quota_snapshot = None;
            self.counters
                .incomplete
                .store(true, std::sync::atomic::Ordering::Release);
        })?;
        self.simulation_result = None;
        self.simulation = if diagnostics && envelope.unchanged {
            envelope.simulation
        } else {
            None
        };
        // Accepted: what this report carried is taken back, and no more (
        // `acknowledge(sentValidation)`).
        if let (Some((telemetry, _)), Some(counted)) = (&self.telemetry, validation_sent) {
            telemetry
                .usage
                .acknowledge(envelope.usage_ack, envelope.usage_check);
            telemetry.acknowledge_validation(counted);
        }
        // An accepted report restores the budget a 413 halved (`clearAccepted`).
        self.report_bytes = DEFAULT_REPORT_BYTES;
        if let (Some((telemetry, _)), Some(report)) = (&self.telemetry, report) {
            telemetry.acknowledge(report, &envelope.accepted_windows);
        }
        if let Some(seq) = sent_quota {
            self.quota_reports.acknowledge(seq, envelope.quota_ack);
        }
        let complete = self.counters.apply_aggregates(aggregates);
        let incomplete = envelope.quota_incomplete || !complete;
        self.quota_snapshot = if incomplete {
            None
        } else {
            envelope.quota_snapshot
        };
        self.counters
            .incomplete
            .store(incomplete, std::sync::atomic::Ordering::Release);
        if envelope.unchanged && !digest.is_empty() {
            return Ok(None);
        }
        // A document rebuilt from a delta that fails any check below is refused as the delta is: asking for
        // the same delta again would answer the same bytes for ever (review 2026-12-23 §M15).
        let from_delta = envelope.delta.is_some();
        let rebuilt;
        let assembled;
        let config = match envelope.manifest {
            Some(manifest) if envelope.config.is_none() && envelope.delta.is_none() => {
                assembled = tokio::time::timeout(Duration::from_secs(120), self.assemble(manifest))
                    .await
                    .map_err(ControlError::retry)??;
                Some(&*assembled)
            }
            Some(_) => return Err(ControlError::retry("ambiguous configuration manifest")),
            None => envelope.config,
        };
        let raw = match (envelope.delta, config) {
            (Some(delta), _) => {
                // Rebuilt from the held text and digest-checked there; refused, it changes nothing
                // serving and the next poll asks for the whole document (incremental-config).
                let applied = match self.held.as_ref().filter(|held| held.digest == digest) {
                    Some(held) => crate::config_delta::apply(held.text.get(), &held.digest, delta),
                    None => Err("no document is held to apply it to".to_owned()),
                };
                let text = match applied {
                    Ok(text) => text,
                    Err(reason) => {
                        self.want_full = true;
                        return Err(ControlError::Resync(format!(
                            "config delta refused: {reason}; asking for the whole document"
                        )));
                    }
                };
                rebuilt = RawValue::from_string(text).map_err(ControlError::retry)?;
                &*rebuilt
            }
            (None, Some(config)) => config,
            (None, None) => return Err(ControlError::retry("missing gateway document")),
        };
        // Whichever way it arrived, the document activates only if it hashes to its own digest.
        let verified = crate::config_delta::verify(raw.get())
            .map_err(|reason| format!("gateway document refused: {reason}"))
            .and_then(|verified| {
                if raw.get().len() > crate::snapshot_cache::CONFIG_LIMIT
                    || envelope
                        .digest
                        .as_ref()
                        .is_some_and(|digest| digest != &verified)
                {
                    Err("configuration length or digest mismatch".to_owned())
                } else {
                    Ok(verified)
                }
            });
        let verified = match verified {
            Ok(verified) => verified,
            Err(reason) if from_delta => {
                self.want_full = true;
                return Err(ControlError::Resync(format!(
                    "config delta refused: {reason}; asking for the whole document"
                )));
            }
            Err(reason) => return Err(ControlError::retry(reason)),
        };
        let (snapshot, assets) = self.compile(raw, None).await?;
        if let Some(cache) = &self.cache
            && snapshot.complete()
        {
            match cache.write(raw.to_owned(), assets).await {
                Ok(()) => {
                    self.status.persistence_failed.store(false, Relaxed);
                    *self.status.persisted.lock().unwrap() = Some(verified.clone());
                }
                Err(error) => {
                    self.status.persistence_failed.store(true, Relaxed);
                    say!("could not persist the gateway snapshot: {error}");
                }
            }
        }
        self.held = Some(Held {
            digest: verified,
            text: raw.to_owned(),
        });
        self.want_full = false;
        Ok(Some(snapshot))
    }

    async fn compile(
        &mut self,
        raw: &RawValue,
        saved: Option<&Saved<'_>>,
    ) -> Result<(Snapshot, Assets), ControlError> {
        let mut doc: Document = serde_json::from_str(raw.get()).map_err(ControlError::retry)?;
        if doc.config_version != WIRE_VERSION as u32 {
            return Err(ControlError::Skew(format!(
                "unsupported configuration version {} (expected {WIRE_VERSION})",
                doc.config_version
            )));
        }
        if doc.digest.is_empty()
            || doc.settings.max_body_bytes == 0
            || doc.settings.blocking_buffer_budget_bytes == 0
            || doc.settings.max_concurrent_requests == 0
        {
            return Err(ControlError::retry("invalid gateway document"));
        }
        doc.settings.fit(crate::memory_limit());
        let mut assets = Assets::new();
        let mut routes = HashMap::<String, HashMap<String, Route>>::new();
        let mut used = HashMap::<String, Arc<ArtifactEntry>>::new();
        let mut tls_trust = None;
        let mut secure_clients = HashMap::<(&str, TlsPolicy), Arc<SecureBackend>>::new();
        let mut identities = self.identities.carried();
        let mut reasons = BTreeMap::<&'static str, usize>::new();
        let mut operation_reasons = BTreeMap::<&'static str, usize>::new();
        let mut route_concurrency = HashMap::new();
        let mut route_streams = self.route_streams.clone();
        route_streams.retain(|_, counter| counter.strong_count() > 0);
        let mut breakers = HashMap::new();
        let mut longest = 0;
        let mut supported = 0;
        let mut fully_supported = 0;
        let mut unsupported_operations = 0;
        let mut subscriptions = HashMap::new();
        for subscription in std::mem::take(&mut doc.subscriptions) {
            let active = Arc::new(ActiveSubscription {
                id: subscription.id,
                product_id: subscription.product_id,
                application_id: subscription.application_id,
                subscription_name: subscription.subscription_name,
                application_name: subscription.application_name,
                product_name: subscription.product_name,
            });
            for hash in subscription.key_hashes {
                if subscriptions.insert(hash, active.clone()).is_some() {
                    return Err(ControlError::retry("duplicate subscription key hash"));
                }
            }
        }
        // Only fetch assets for eligible routes, once per digest. Bound the outstanding
        // downloads so a large cold start cannot open a connection per route.
        let prepared: Vec<_> = doc
            .routes
            .iter()
            .map(|route| {
                route.prerequisites(&doc, self.client_certificates_configured, &mut identities)
            })
            .collect();
        {
            let mut seen = HashSet::new();
            let refs: Vec<_> = doc
                .routes
                .iter()
                .zip(&prepared)
                .filter_map(|(route, pre)| {
                    let [reference] = route.artifacts.as_slice() else {
                        return None;
                    };
                    (pre.is_ok() && seen.insert(&reference.digest)).then_some(reference)
                })
                .collect();
            for batch in refs.chunks(4) {
                let downloads = batch
                    .iter()
                    .map(|reference| self.artifact(reference, saved));
                for (reference, result) in batch
                    .iter()
                    .zip(futures_util::future::join_all(downloads).await)
                {
                    used.insert(reference.digest.clone(), result?);
                }
            }
        }
        for (route, pre) in doc.routes.iter().zip(prepared) {
            let mut rules = match (pre, route.artifacts.as_slice()) {
                (Ok(pre), [reference]) => {
                    let artifact = &used[&reference.digest].parsed;
                    if artifact.kind != reference.kind {
                        return Err(ControlError::retry("inconsistent artifact kind"));
                    }
                    route.operations(pre, &doc, artifact)
                }
                // No artifact at all is what the control plane sends when no operation of the route has a
                // schema (`artifactsFor` in config-build.ts). The gateway serves those operations unvalidated,
                // but still checks what the envelope or body says it is: a SOAP route still matches its body
                // element and SOAPAction (the operation resolver), and a REST or RPC route its declared paths.
                (Ok(pre), [])
                    if route
                        .operations
                        .iter()
                        .all(|op| op.schema_state.as_deref() == Some("no-schema")) =>
                {
                    let artifact = Artifact {
                        kind: if route.kind == "soap" {
                            "xsd-set".into()
                        } else {
                            "json-schema".into()
                        },
                        defs: Arc::new(Value::Null),
                        xsd: None,
                        operations: route
                            .operations
                            .iter()
                            .map(|binding| {
                                (
                                    binding.id.clone(),
                                    ArtifactOperation {
                                        state: "no-schema".into(),
                                        input_element: None,
                                        output_element: None,
                                        parameters: Vec::new(),
                                        request: None,
                                        responses: HashMap::new(),
                                    },
                                )
                            })
                            .collect(),
                    };
                    route.operations(pre, &doc, &artifact)
                }
                (Err(reason), _) => Err(reason),
                _ => Err("expected one validation artifact"),
            };
            if let Ok(rules) = &mut rules
                && rules.streams.is_some()
                && !route.resource_id.is_empty()
            {
                if let Some(counter) = route_streams
                    .get(&route.resource_id)
                    .and_then(Weak::upgrade)
                {
                    rules.stream_count = counter;
                }
                route_streams.insert(
                    route.resource_id.clone(),
                    Arc::downgrade(&rules.stream_count),
                );
            }
            if let Ok(rules) = &mut rules
                && let Some(gate) = &mut rules.admission.concurrency
                && !route.resource_id.is_empty()
            {
                if let Some(counter) = self.route_concurrency.get(&route.resource_id) {
                    gate.counter = counter.clone();
                }
                route_concurrency.insert(route.resource_id.clone(), gate.counter.clone());
            }
            if let Ok(rules) = &mut rules
                && !route.resource_id.is_empty()
            {
                for origin in &mut rules.origins {
                    if let Some(breaker) = &mut origin.breaker {
                        let key = (route.resource_id.clone(), origin.uri.clone());
                        if let Some(active) = self.breakers.get(&key)
                            && active.settings == breaker.settings
                        {
                            *breaker = active.clone();
                        }
                        breakers.insert(key, breaker.clone());
                    }
                }
            }
            for origin in rules.iter_mut().flat_map(|rules| &mut rules.origins) {
                let Some(policy) = &origin.tls else { continue };
                let id = route.client_identity().unwrap_or_default();
                // A pool is shared only by origins whose routes present the same identity and that relax
                // the same way until the same instant; each exception has its own expiry.
                let key = (id, policy.clone());
                if let Some(pool) = secure_clients.get(&key) {
                    origin.secure = Some(pool.clone());
                    continue;
                }
                if tls_trust.is_none() {
                    tls_trust = Some(
                        Trust::new(
                            &doc.trust_anchors,
                            system_roots_enabled(),
                            doc.settings.tls_key_exchange,
                        )
                        .map_err(ControlError::retry)?,
                    );
                }
                let identity = if id.is_empty() {
                    None
                } else {
                    let reference = doc
                        .certificates
                        .iter()
                        .find(|identity| identity.id == id)
                        .ok_or_else(|| {
                            ControlError::retry("missing configured backend client identity")
                        })?;
                    Some((
                        reference,
                        self.client_identity(reference, saved, &mut assets).await?,
                    ))
                };
                let pool = Arc::new(
                    tls_trust
                        .as_ref()
                        .unwrap()
                        .backend(policy, identity)
                        .map_err(ControlError::retry)?,
                );
                secure_clients.insert(key, pool.clone());
                origin.secure = Some(pool);
            }
            match &rules {
                Ok(rules) => {
                    supported += 1;
                    let mut complete = true;
                    for op in &rules.operations {
                        if let Err(reason) = op.rules {
                            complete = false;
                            unsupported_operations += 1;
                            *operation_reasons.entry(reason).or_default() += 1;
                        }
                    }
                    fully_supported += usize::from(complete);
                }
                Err(reason) => {
                    *reasons.entry(*reason).or_insert(0) += 1;
                    unsupported_operations += route.operations.len();
                }
            }
            let paths = routes.entry(route.host.to_ascii_lowercase()).or_default();
            longest = longest.max(route.base_path.len());
            if paths
                .insert(
                    route.base_path.clone(),
                    Route {
                        base: route.base_path.clone(),
                        soap: route.soap_version(),
                        error_format: route.error_format().unwrap_or(ErrorFormat::Problem),
                        jsonrpc: route.jsonrpc(),
                        card: route.a2a.clone().filter(|_| route.kind == "a2a"),
                        // A retired version keeps serving the subscriptions it already has (catalog.ts refuses only
                        // new ones), so it announces itself exactly as a deprecated one does.
                        deprecated: matches!(route.lifecycle.as_str(), "deprecated" | "retired"),
                        sunset: route.sunset_header(),
                        log: Arc::new(RouteLog {
                            id: route.resource_id.clone(),
                            name: route.resource_name.clone(),
                            version: route.api_version.clone(),
                            rev: route.rev,
                            revision_id: route.revision_id.clone(),
                            query_key: route
                                .policy
                                .get("auth.subscriptionKey")
                                .filter(|value| value["in"] == "query")
                                .and_then(|value| value["name"].as_str())
                                .map(str::to_owned),
                            capture_until: route.log_bodies_until.as_ref().and_then(|expiry| {
                                time::OffsetDateTime::parse(
                                    expiry,
                                    &time::format_description::well_known::Rfc3339,
                                )
                                .ok()
                            }),
                        }),
                        rules,
                    },
                )
                .is_some()
            {
                return Err(ControlError::retry("duplicate gateway route"));
            }
        }
        if self.cache.is_some() && saved.is_none() {
            assets.extend(
                used.iter()
                    .filter_map(|(id, entry)| Some((id.clone(), entry.wire.as_ref()?.clone()))),
            );
        }
        self.artifacts = used;
        self.route_concurrency = route_concurrency;
        self.route_streams = route_streams;
        self.identities = identities;
        self.breakers = breakers;
        self.report_windows = doc.settings.telemetry_max_windows_per_report.max(1);
        self.series_limit = doc.settings.telemetry_max_series;
        say!(
            "loaded {} routes, {fully_supported} fully supported, {supported} with at least one operation, {unsupported_operations} unsupported operations, unsupported route groups {reasons:?}, partial route operation groups {operation_reasons:?}",
            doc.routes.len()
        );
        let cache = Cache::new(
            doc.settings.response_cache_max_entries,
            doc.settings.response_cache_max_bytes,
        );
        Ok((
            Snapshot {
                digest: doc.digest,
                environment: doc.environment,
                settings: doc.settings,
                total: doc.routes.len(),
                supported,
                fully_supported,
                unsupported_operations,
                cache,
                trust_anchors: crate::backend_tls::anchor_expiries(&doc.trust_anchors),
                sampler: Arc::default(),
                subscriptions,
                routes,
                longest,
            },
            assets,
        ))
    }
}

use hyper::body::Body as _;

#[cfg(test)]
mod response_tests {
    use super::*;

    #[test]
    fn response_status_precedence_and_header_coercion() {
        let always = serde_json::from_value(json!({
            "maxBodyBytes":512,"maxDepth":8,"contentType":["application/json"],
            "json":{"duplicateKeys":"reject","maxArrayLength":16},"xml":{"maxElements":16}
        }))
        .unwrap();
        let defs = Arc::new(
            json!({"body":{"type":["object"]}, "amount":{"type":["integer"],"minimum":3}}),
        );
        let schemas = serde_json::from_value(json!({
            "204": {"headers":[{"name":"x-count","required":true,"ref":"amount"}]},
            "2XX": {"content":{"application/json":"body"}},
            "2xx": {},
            "default": {"headers":[{"name":"x-error","required":true}]},
        }))
        .unwrap();
        let rules = ResponseRules::rest(&schemas, &defs, &always, false).unwrap();
        let exact = rules.contract(StatusCode::NO_CONTENT).unwrap();
        let mut headers = HeaderMap::new();
        assert!(exact.body.is_none());
        assert!(!exact.headers.check_response(&headers, true));
        headers.insert("x-count", HeaderValue::from_static("2"));
        assert!(!exact.headers.check_response(&headers, true));
        headers.insert("x-count", HeaderValue::from_static("3"));
        assert!(exact.headers.check_response(&headers, true));
        let class = rules.contract(StatusCode::CREATED).unwrap();
        assert!(
            class
                .body
                .as_ref()
                .unwrap()
                .select(&HeaderMap::new())
                .unwrap()
                .check(b"{}", true)
                .is_ok()
        );
        let default = rules.contract(StatusCode::NOT_FOUND).unwrap();
        assert!(!default.headers.check_response(&headers, true));
        headers.insert("x-error", HeaderValue::from_static("missing"));
        assert!(default.headers.check_response(&headers, true));
    }
}

/// What `/healthz` reports about the poll: an unreachable control plane is `lastError` and never
/// an `activationBlocked`; only a document the gateway refused is a block the next poll carries.
#[cfg(test)]
mod poll_status {
    use super::*;

    #[test]
    fn an_outcome_is_recorded_as_the_access_line_records_it() {
        let status = PollStatus::default();
        status.set_interval(Duration::from_secs(5));
        let view = status.view();
        assert!(view.stale && view.last_poll_at.is_none());

        // No answer: the error is reported, the control plane is not "answered", nothing is blocked.
        status.unreachable("connection refused");
        let view = status.view();
        assert_eq!(view.last_error.as_deref(), Some("connection refused"));
        assert!(view.last_poll_at.is_none() && view.refusal.is_none());

        // An HTTP status is the control plane answering, so it stamps the poll but blocks nothing.
        status.unreachable("503 Service Unavailable");
        assert!(status.view().last_poll_at.is_some());
        assert!(status.refusal().is_none());

        // A document the gateway refused is reported as `activationBlocked` until a poll settles.
        status.refused("gateway document refused: digest mismatch");
        assert_eq!(
            status.refusal().as_deref(),
            Some("gateway document refused: digest mismatch")
        );
        status.settled();
        let view = status.view();
        assert!(view.refusal.is_none() && view.last_error.is_none() && !view.stale);

        // A revoked token is decommissioning, not a block.
        status.revoked();
        let view = status.view();
        assert!(view.decommissioned && view.refusal.is_none());
        assert_eq!(view.last_error.as_deref(), Some("instance token rejected"));
    }

    #[test]
    fn a_delta_refused_is_an_error_to_report_not_a_block() {
        let status = PollStatus::default();
        status.delta_refused("config delta refused: digest mismatch");
        assert!(status.refusal().is_none());
        assert_eq!(
            status.view().last_error.as_deref(),
            Some("config delta refused: digest mismatch")
        );
    }
}

/// Backend TLS at activation: the exceptions a route may carry, and which are refused. A refused
/// route is left uncovered (`prerequisites`), so these are the refusals the gateway still makes.
#[cfg(test)]
mod backend_tls_routes {
    use super::*;
    use crate::tests::sealed;

    /// Whether a one-origin route to `url`, carrying backend `tls`, compiles.
    fn compiles(url: &str, tls: Value) -> Result<(), &'static str> {
        let config = sealed(json!({"configVersion":8,
            "settings":{"maxBodyBytes":1024,"blockingBufferBudgetBytes":2048,"maxConcurrentRequests":16},
            "limits":{"xml":{"maxBytes":1024,"maxElements":16,"maxDepth":8},"validation":{"maxBodyBytes":1024}},
            "routes":[{"kind":"rest","host":"*","basePath":"/test","lifecycle":"active",
                "policy":{"validate":{"request":"disabled","response":"disabled","body":true,
                    "always":{"maxBodyBytes":512,"maxDepth":8,"contentType":["application/json"],
                        "json":{"duplicateKeys":"reject","maxArrayLength":16},"xml":{"maxElements":16}}}},
                "backend":{"pool":[{"url":url}],"tls":tls},
                "operations":[],"artifacts":[]}]}));
        let doc: Document = serde_json::from_value(config).unwrap();
        doc.routes[0]
            .prerequisites(&doc, false, &mut IdentityCaches::default())
            .map(|_| ())
    }

    #[test]
    fn an_https_origin_takes_each_mode_the_control_plane_writes() {
        let https = "https://127.0.0.1:9443";
        let until = "2099-01-01T00:00:00Z";
        let pin = "AB".repeat(32);
        assert_eq!(compiles(https, json!({"mode":"verify"})), Ok(()));
        assert!(
            compiles(
                https,
                json!({"mode":"pin","pinThumbprint":pin,"expiresAt":until})
            )
            .is_ok()
        );
        assert_eq!(
            compiles(https, json!({"mode":"skip-hostname","expiresAt":until})),
            Ok(())
        );
        assert_eq!(
            compiles(https, json!({"mode":"insecure","expiresAt":until})),
            Ok(())
        );
    }

    #[test]
    fn an_exception_for_one_backend_leaves_the_others_verified() {
        let until = "2099-01-01T00:00:00Z";
        let insecure = json!({"mode":"insecure","expiresAt":until});
        let config = sealed(json!({"configVersion":8,
            "settings":{"maxBodyBytes":1024,"blockingBufferBudgetBytes":2048,"maxConcurrentRequests":16},
            "limits":{"xml":{"maxBytes":1024,"maxElements":16,"maxDepth":8},"validation":{"maxBodyBytes":1024}},
            "routes":[{"kind":"rest","host":"*","basePath":"/test","lifecycle":"active",
                "policy":{"validate":{"request":"disabled","response":"disabled","body":true,
                    "always":{"maxBodyBytes":512,"maxDepth":8,"contentType":["application/json"],
                        "json":{"duplicateKeys":"reject","maxArrayLength":16},"xml":{"maxElements":16}}}},
                "backend":{"pool":[{"url":"https://127.0.0.1:9443","tls":insecure},
                    {"url":"https://127.0.0.1:9444"},{"url":"http://127.0.0.1:9080"}],"tls":{"mode":"verify"}},
                "operations":[],"artifacts":[]}]}));
        let doc: Document = serde_json::from_value(config).unwrap();
        let Ok(route) = doc.routes[0].prerequisites(&doc, false, &mut IdentityCaches::default())
        else {
            panic!("the route compiles");
        };
        let policies: Vec<_> = route
            .origins
            .iter()
            .map(|origin| origin.tls.clone())
            .collect();
        assert_eq!(
            policies,
            [
                Some(TlsPolicy::from_wire("insecure", None, Some(until)).unwrap()),
                Some(TlsPolicy::from_wire("verify", None, None).unwrap()),
                None
            ]
        );
    }

    #[test]
    fn an_https_origin_refuses_an_exception_that_is_undated_unpinned_or_unknown() {
        let https = "https://127.0.0.1:9443";
        let until = "2099-01-01T00:00:00Z";
        assert_eq!(
            compiles(https, json!({"mode":"insecure"})),
            Err("backend TLS exception has no expiry")
        );
        assert_eq!(
            compiles(https, json!({"mode":"pin","expiresAt":until})),
            Err("invalid backend TLS pin thumbprint")
        );
        assert_eq!(
            compiles(https, json!({"mode":"sometimes","expiresAt":until})),
            Err("unsupported backend TLS settings")
        );
    }

    #[test]
    fn an_exception_on_a_route_with_no_https_origin_changes_nothing_and_is_not_refused() {
        assert_eq!(
            compiles("http://127.0.0.1:9080", json!({"mode":"insecure"})),
            Ok(())
        );
    }
}
