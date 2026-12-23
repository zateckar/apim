use crate::{Body, Client, backend_tls::SecureClient, collect, full};
use base64::{
    Engine as _,
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
};
use hyper::{
    HeaderMap, Method, Request, StatusCode as Status, Uri,
    header::{self, HeaderName, HeaderValue},
};
use p521::ecdsa::{Signature as P521Signature, VerifyingKey as P521Key, signature::Verifier as _};
use ring::signature::{self, RsaPublicKeyComponents};
use serde::Deserialize;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    borrow::Cow,
    collections::{HashMap, HashSet},
    net::IpAddr,
    sync::{Arc, atomic::AtomicUsize},
    time::Duration,
};
use tokio::{
    sync::{Mutex, OnceCell, Semaphore},
    time::{Instant, timeout},
};

const MAX_TOKEN: usize = 16 * 1024;
const MAX_REPLY: usize = 256 * 1024;
const MAX_CACHED_INTROSPECTION_CLAIMS: usize = 16 << 20;
/// A refusal and the detail it carries, worded as the identity check words it. The detail is owned
/// where a scope or an operation's name is in it.
type Reject = (Status, Cow<'static, str>);
/// `GENERIC`: every verification failure answers this one sentence, so a caller learns nothing
/// about which check refused.
const INVALID: Reject = (
    Status::UNAUTHORIZED,
    Cow::Borrowed("the token was not accepted"),
);
/// JWT and introspection: no bearer token presented, or not under the configured scheme.
const REQUIRED: Reject = (
    Status::UNAUTHORIZED,
    Cow::Borrowed("a bearer token is required"),
);
/// `introspect`: the identity provider could not be asked, or did not answer usefully. A 503, not a
/// 401: nothing is known about the token, and a 401 tells a client to discard a credential that may
/// be perfectly valid once the provider answers again (review 2026-12-11 §G3, decided 2026-12-11).
const UNINTROSPECTED: Reject = (
    Status::SERVICE_UNAVAILABLE,
    Cow::Borrowed("the token could not be introspected"),
);
/// `key`: the same for a signed token whose key set could not be read (review 2026-12-23, round 6).
const UNVERIFIED: Reject = (
    Status::SERVICE_UNAVAILABLE,
    Cow::Borrowed("the token could not be verified"),
);
/// `IntrospectionCache.check`: the provider answered that the token is not active, or its own
/// `exp`/`nbf` no longer hold.
const INACTIVE: Reject = (
    Status::UNAUTHORIZED,
    Cow::Borrowed("the token is not active"),
);

/// `verifyJwt` and `check`: the first required scope the token lacks, named in the detail.
fn missing_scope(scope: &str) -> Reject {
    (
        Status::FORBIDDEN,
        Cow::Owned(format!("the token is missing the scope \"{scope}\"")),
    )
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Issuer {
    issuer: String,
    jwks_url: Option<String>,
    algorithms: Vec<String>,
    audience_default: Option<Vec<String>>,
    introspection_url: Option<String>,
    introspection_credential: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct JwtWire {
    issuer_ref: String,
    header_name: Option<String>,
    scheme: Option<String>,
    audience: Option<Vec<String>>,
    #[serde(default)]
    required_scopes: Vec<String>,
    #[serde(default)]
    scope_map: HashMap<String, Vec<String>>,
    clock_skew_sec: Option<u64>,
    #[serde(default)]
    forward_credentials: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct IntrospectionWire {
    issuer_ref: String,
    cache_ttl_sec: Option<u64>,
    #[serde(default)]
    required_scopes: Vec<String>,
    #[serde(default)]
    forward_credentials: bool,
}

pub struct IdentityTransport {
    https: Option<SecureClient>,
    pending: Semaphore,
    /// Introspection has its own slots. Anyone can send tokens that have never been seen, each of which asks
    /// the provider, and that must not stop signing keys and backend tokens from being fetched
    /// (review 2026-12-23 §M13).
    introspections: Semaphore,
    claims_cache_bytes: Arc<AtomicUsize>,
}

impl IdentityTransport {
    pub fn new(https: Option<SecureClient>) -> Arc<Self> {
        Arc::new(Self {
            https,
            pending: Semaphore::new(32),
            introspections: Semaphore::new(32),
            claims_cache_bytes: Arc::default(),
        })
    }

    pub(crate) async fn request(
        &self,
        http: &Client,
        request: Request<Body>,
    ) -> Result<Value, Reject> {
        self.exchange(http, request).await.map_err(|_| UNVERIFIED)
    }

    /// `request`, but a reply that is not a success carries its status out (`Err(Some(status))`), so the backend
    /// token path can say `the token endpoint returned HTTP <status>`. `Err(None)` is
    /// every other failure, which `request` reports as it always has.
    pub(crate) async fn exchange(
        &self,
        http: &Client,
        request: Request<Body>,
    ) -> Result<Value, Option<Status>> {
        self.exchange_within(&self.pending, http, request).await
    }

    async fn exchange_within(
        &self,
        slots: &Semaphore,
        http: &Client,
        request: Request<Body>,
    ) -> Result<Value, Option<Status>> {
        let _slot = slots.try_acquire().map_err(|_| None)?;
        timeout(Duration::from_secs(5), async {
            let response = if request.uri().scheme_str() == Some("https") {
                self.https
                    .as_ref()
                    .ok_or(None)?
                    .request(request)
                    .await
                    .map_err(|_| None)?
            } else {
                http.request(request).await.map_err(|_| None)?
            };
            if !response.status().is_success() {
                return Err(Some(response.status()));
            }
            let bytes = collect(&mut response.into_body(), MAX_REPLY, true)
                .await
                .map_err(|_| None)?;
            serde_json::from_slice(&bytes).map_err(|_| None)
        })
        .await
        .map_err(|_| None)?
    }
}

pub(crate) fn endpoint(raw: Option<&str>) -> Result<Uri, &'static str> {
    let uri: Uri = raw
        .ok_or("missing identity-provider endpoint")?
        .parse()
        .map_err(|_| "invalid identity-provider endpoint")?;
    let is_loopback = uri
        .host()
        .and_then(|host| host.trim_matches(['[', ']']).parse::<IpAddr>().ok())
        .is_some_and(|ip| ip.is_loopback());
    if uri
        .authority()
        .is_none_or(|authority| authority.as_str().contains('@'))
        || !(uri.scheme_str() == Some("https") || (is_loopback && uri.scheme_str() == Some("http")))
    {
        return Err("identity-provider endpoint requires HTTPS");
    }
    Ok(uri)
}

/// `bearerToken` and the `!token` checks in the inbound path: a missing header, a scheme that is not
/// the configured one, and an empty token all answer "a bearer token is required". A token that is present
/// but malformed is the verifier's to refuse, so it answers the generic sentence.
fn token<'a>(headers: &'a HeaderMap, name: &HeaderName, scheme: &str) -> Result<&'a str, Reject> {
    let mut values = headers.get_all(name).iter();
    let Some(first) = values.next() else {
        return Err(REQUIRED);
    };
    // A repeated header is read joined with ", ", which is never one token.
    if values.next().is_some() {
        return Err(INVALID);
    }
    let raw = first.to_str().map_err(|_| INVALID)?;
    let raw = if scheme.is_empty() {
        raw
    } else {
        match raw.split_once(' ') {
            Some((prefix, token)) if prefix.eq_ignore_ascii_case(scheme) => token,
            _ => return Err(REQUIRED),
        }
    }
    .trim();
    if raw.is_empty() {
        return Err(REQUIRED);
    }
    if raw.len() > MAX_TOKEN || raw.bytes().any(|b| b.is_ascii_whitespace()) {
        return Err(INVALID);
    }
    Ok(raw)
}

const JWKS_TTL: Duration = Duration::from_secs(300);
// The last good set keeps verifying for this long past its expiry, so an identity-provider
// outage does not fail every token at the instant the set expires (review finding: bearer.rs).
const JWKS_GRACE: Duration = Duration::from_secs(300);

#[derive(Default)]
struct Keys {
    last_request: Option<Instant>,
    expires: Option<Instant>,
    grace: Option<Instant>,
    keys: HashMap<String, Arc<SigningKey>>,
    /// The last request brought no set, so a key that is not here may still be the provider's.
    failed: bool,
}

impl Keys {
    fn unknown(&self) -> Reject {
        if self.failed { UNVERIFIED } else { INVALID }
    }

    // Fresh keys answer until `expires`; the previous set answers until `grace` while a
    // refetch is failing or in flight.
    fn lookup(&self, kid: &str, now: Instant, stale_ok: bool) -> Option<Arc<SigningKey>> {
        let deadline = if stale_ok { self.grace } else { self.expires };
        deadline
            .filter(|deadline| *deadline > now)
            .and_then(|_| self.keys.get(kid).cloned())
    }
}

// The key set is guarded by `state`, which is never held across the identity-provider fetch.
// `fetch` is the single-flight gate: one request refreshes at a time and the others answer from
// the last good set, or wait for the in-flight result when there is none.
#[derive(Default)]
pub struct Jwks {
    state: Mutex<Keys>,
    fetch: Arc<Mutex<()>>,
}

/// The key set of each registered issuer, with the address and algorithms it was read for.
#[derive(Default)]
pub struct JwksCache {
    issuers: HashMap<String, (Uri, Vec<Algorithm>, Arc<Jwks>)>,
}

impl JwksCache {
    /// What the next document starts from: the sets a serving document uses and that hold keys or are being
    /// fetched (formal/Formal/RustBackendTokens.lean, `carried`). Each
    /// document used to start empty, so a publish during an identity-provider outage ended the grace the
    /// last good set has (review 2026-12-23, slice 7). A set that was never read is left behind, so a
    /// corrected registration is tried at once.
    pub fn carried(&self) -> Self {
        let issuers = self
            .issuers
            .iter()
            .filter(|(_, (_, _, keys))| {
                Arc::strong_count(keys) > 1
                    && (keys.fetch.try_lock().is_err()
                        || keys
                            .state
                            .try_lock()
                            .map_or(true, |state| state.expires.is_some()))
            })
            .map(|(issuer, held)| (issuer.clone(), held.clone()))
            .collect();
        Self { issuers }
    }

    fn of(&mut self, issuer: String, endpoint: &Uri, algorithms: &[Algorithm]) -> Arc<Jwks> {
        let held = self
            .issuers
            .entry(issuer)
            .or_insert_with(|| (endpoint.clone(), algorithms.to_vec(), Arc::default()));
        if (&held.0, held.1.as_slice()) != (endpoint, algorithms) {
            *held = (endpoint.clone(), algorithms.to_vec(), Arc::default());
        }
        held.2.clone()
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Algorithm {
    Rs256,
    Rs384,
    Rs512,
    Ps256,
    Ps384,
    Ps512,
    Es256,
    Es384,
    Es512,
}

impl Algorithm {
    fn parse(name: &str) -> Option<Self> {
        Some(match name {
            "RS256" => Self::Rs256,
            "RS384" => Self::Rs384,
            "RS512" => Self::Rs512,
            "PS256" => Self::Ps256,
            "PS384" => Self::Ps384,
            "PS512" => Self::Ps512,
            "ES256" => Self::Es256,
            "ES384" => Self::Es384,
            "ES512" => Self::Es512,
            _ => return None,
        })
    }

    fn rsa(self) -> Option<&'static signature::RsaParameters> {
        Some(match self {
            Self::Rs256 => &signature::RSA_PKCS1_2048_8192_SHA256,
            Self::Rs384 => &signature::RSA_PKCS1_2048_8192_SHA384,
            Self::Rs512 => &signature::RSA_PKCS1_2048_8192_SHA512,
            Self::Ps256 => &signature::RSA_PSS_2048_8192_SHA256,
            Self::Ps384 => &signature::RSA_PSS_2048_8192_SHA384,
            Self::Ps512 => &signature::RSA_PSS_2048_8192_SHA512,
            _ => return None,
        })
    }

    fn curve(self) -> Option<(&'static str, usize)> {
        Some(match self {
            Self::Es256 => ("P-256", 32),
            Self::Es384 => ("P-384", 48),
            Self::Es512 => ("P-521", 66),
            _ => return None,
        })
    }

    fn ring_ec(self) -> Option<&'static signature::EcdsaVerificationAlgorithm> {
        Some(match self {
            Self::Es256 => &signature::ECDSA_P256_SHA256_FIXED,
            Self::Es384 => &signature::ECDSA_P384_SHA384_FIXED,
            _ => return None,
        })
    }
}

enum KeyMaterial {
    Rsa(RsaPublicKeyComponents<Vec<u8>>),
    Ec(Algorithm, Vec<u8>),
    P521(Box<P521Key>),
}

struct SigningKey {
    declared: Option<Algorithm>,
    material: KeyMaterial,
}

impl SigningKey {
    fn parse(value: &Value, allowed: &[Algorithm]) -> Result<Option<Self>, Reject> {
        let declared = match value.get("alg") {
            Some(value) => {
                let Some(algorithm) = value
                    .as_str()
                    .and_then(Algorithm::parse)
                    .filter(|alg| allowed.contains(alg))
                else {
                    return Ok(None);
                };
                Some(algorithm)
            }
            None => None,
        };
        let field = |key: &str| decode(value[key].as_str().ok_or(INVALID)?);
        let material = match value["kty"].as_str() {
            Some("RSA") if allowed.iter().any(|alg| alg.rsa().is_some()) => {
                let n = field("n")?;
                let e = field("e")?;
                if !(256..=1024).contains(&n.len())
                    || !(1..=8).contains(&e.len())
                    || n.first() == Some(&0)
                    || e.first() == Some(&0)
                {
                    return Err(INVALID);
                }
                KeyMaterial::Rsa(RsaPublicKeyComponents { n, e })
            }
            Some("EC") => {
                let Some((algorithm, size)) = allowed.iter().copied().find_map(|algorithm| {
                    let (curve, size) = algorithm.curve()?;
                    (value["crv"] == curve).then_some((algorithm, size))
                }) else {
                    return Ok(None);
                };
                let x = field("x")?;
                let y = field("y")?;
                if x.len() != size || y.len() != size {
                    return Err(INVALID);
                }
                let mut point = Vec::with_capacity(2 * size + 1);
                point.push(4);
                point.extend(x);
                point.extend(y);
                if algorithm == Algorithm::Es512 {
                    KeyMaterial::P521(Box::new(
                        P521Key::from_sec1_bytes(&point).map_err(|_| INVALID)?,
                    ))
                } else {
                    KeyMaterial::Ec(algorithm, point)
                }
            }
            _ => return Ok(None),
        };
        Ok(Some(Self { declared, material }))
    }

    fn verify(&self, algorithm: Algorithm, message: &[u8], signature: &[u8]) -> Result<(), Reject> {
        if self.declared.is_some_and(|declared| declared != algorithm) {
            return Err(INVALID);
        }
        match &self.material {
            KeyMaterial::Rsa(key) => key
                .verify(algorithm.rsa().ok_or(INVALID)?, message, signature)
                .map_err(|_| INVALID),
            KeyMaterial::Ec(curve, bytes) if *curve == algorithm => {
                let verify = algorithm.ring_ec().ok_or(INVALID)?;
                signature::UnparsedPublicKey::new(verify, bytes)
                    .verify(message, signature)
                    .map_err(|_| INVALID)
            }
            KeyMaterial::P521(key) if algorithm == Algorithm::Es512 => {
                let signature = P521Signature::from_slice(signature).map_err(|_| INVALID)?;
                key.verify(message, &signature).map_err(|_| INVALID)
            }
            _ => Err(INVALID),
        }
    }
}

pub struct Jwt {
    endpoint: Uri,
    issuer: String,
    algorithms: Vec<Algorithm>,
    pub header: HeaderName,
    scheme: String,
    audience: Vec<String>,
    scopes: Vec<String>,
    scope_map: HashMap<String, Vec<String>>,
    skew: f64,
    min_refetch: Duration,
    pub forward: bool,
    keys: Arc<Jwks>,
}

// Keeps every usable key from a JWKS document. One malformed entry must not stop the rest of the
// set from being used, so unusable entries are skipped; a kid that appears twice among usable
// keys is ambiguous and is dropped rather than resolved by position.
fn parse_key_set(
    reply: &Value,
    allowed: &[Algorithm],
) -> Result<HashMap<String, Arc<SigningKey>>, Reject> {
    let presented = reply["keys"]
        .as_array()
        .filter(|keys| keys.len() <= 128)
        .ok_or(INVALID)?;
    let mut new = HashMap::new();
    let mut ambiguous = HashSet::new();
    for key in presented {
        if key.get("use").is_some_and(|use_| use_ != "sig")
            || key.get("key_ops").is_some_and(|ops| {
                !ops.as_array()
                    .is_some_and(|ops| ops.iter().any(|op| op == "verify"))
            })
        {
            continue;
        }
        let Some(name) = key["kid"]
            .as_str()
            .filter(|value| !value.is_empty() && value.len() <= 256)
        else {
            continue;
        };
        let Ok(Some(parsed)) = SigningKey::parse(key, allowed) else {
            continue;
        };
        if ambiguous.contains(name) {
            continue;
        }
        if new.insert(name.to_owned(), Arc::new(parsed)).is_some() {
            new.remove(name);
            ambiguous.insert(name.to_owned());
        }
    }
    if new.is_empty() {
        return Err(INVALID);
    }
    Ok(new)
}

#[derive(Debug)]
pub struct JwtIdentity {
    pub scopes: Vec<String>,
    pub claims: Value,
}

async fn fetch_keys(
    endpoint: Uri,
    algorithms: &[Algorithm],
    transport: &IdentityTransport,
    http: &Client,
) -> Result<HashMap<String, Arc<SigningKey>>, Reject> {
    let request = Request::get(endpoint)
        .body(full(Default::default()))
        .map_err(|_| INVALID)?;
    let reply = transport.request(http, request).await?;
    parse_key_set(&reply, algorithms)
}

impl Jwt {
    pub fn compile(
        value: &Value,
        issuers: &HashMap<String, Issuer>,
        min_refetch: u64,
        cache: &mut JwksCache,
    ) -> Result<Self, &'static str> {
        let wire: JwtWire =
            serde_json::from_value(value.clone()).map_err(|_| "invalid JWT policy")?;
        let issuer = issuers.get(&wire.issuer_ref).ok_or("missing JWT issuer")?;
        let algorithms = issuer
            .algorithms
            .iter()
            .map(|name| Algorithm::parse(name))
            .collect::<Option<Vec<_>>>()
            .ok_or("unsupported JWT algorithm allowlist")?;
        if algorithms.is_empty() || issuer.issuer.is_empty() {
            return Err("unsupported JWT algorithm allowlist");
        }
        let header =
            crate::config::parse_header(wire.header_name.as_deref().unwrap_or("authorization"))?;
        let audience = wire
            .audience
            .or_else(|| issuer.audience_default.clone())
            .unwrap_or_default();
        let endpoint = endpoint(issuer.jwks_url.as_deref())?;
        let keys = cache.of(wire.issuer_ref, &endpoint, &algorithms);
        Ok(Self {
            endpoint,
            issuer: issuer.issuer.clone(),
            algorithms,
            header,
            scheme: wire.scheme.unwrap_or_else(|| "Bearer".to_owned()),
            audience,
            scopes: wire.required_scopes,
            scope_map: wire.scope_map,
            skew: wire.clock_skew_sec.unwrap_or(60) as f64,
            min_refetch: Duration::from_secs(min_refetch.max(1)),
            forward: wire.forward_credentials,
            keys,
        })
    }

    async fn key(
        &self,
        kid: &str,
        transport: &Arc<IdentityTransport>,
        http: &Client,
    ) -> Result<Arc<SigningKey>, Reject> {
        let now = Instant::now();
        if let Some(key) = self.keys.state.lock().await.lookup(kid, now, false) {
            return Ok(key);
        }
        let gate = match self.keys.fetch.clone().try_lock_owned() {
            Ok(gate) => gate,
            Err(_) => {
                // A refresh is already in flight: answer from the last good set instead of
                // queueing every token behind the fetch. Only a cold cache waits for it.
                if let Some(key) = self
                    .keys
                    .state
                    .lock()
                    .await
                    .lookup(kid, Instant::now(), true)
                {
                    return Ok(key);
                }
                self.keys.fetch.clone().lock_owned().await
            }
        };
        let now = Instant::now();
        {
            let mut state = self.keys.state.lock().await;
            if let Some(key) = state.lookup(kid, now, false) {
                return Ok(key);
            }
            if state
                .last_request
                .is_some_and(|last| now.duration_since(last) < self.min_refetch)
            {
                return state.lookup(kid, now, true).ok_or(state.unknown());
            }
            state.last_request = Some(now);
        }
        // On its own task: a caller that hangs up ends its request and not the fetch. The cooldown is already
        // running, so a fetch that ended with its caller left every other token of the issuer refused until
        // the cooldown was over (review 2026-12-23, slice 7).
        let fetch = {
            let (keys, transport, http) = (self.keys.clone(), transport.clone(), http.clone());
            let (endpoint, algorithms) = (self.endpoint.clone(), self.algorithms.clone());
            tokio::spawn(async move {
                let _gate = gate;
                let fetched = fetch_keys(endpoint, &algorithms, &transport, &http).await;
                let mut state = keys.state.lock().await;
                state.failed = fetched.is_err();
                if let Ok(set) = fetched {
                    let refreshed = Instant::now();
                    state.keys = set;
                    state.expires = Some(refreshed + JWKS_TTL);
                    state.grace = Some(refreshed + JWKS_TTL + JWKS_GRACE);
                }
            })
        };
        fetch.await.map_err(|_| UNVERIFIED)?;
        // A failed refetch leaves the previous set in place until its grace period ends.
        let state = self.keys.state.lock().await;
        state
            .lookup(kid, Instant::now(), true)
            .ok_or(state.unknown())
    }

    pub async fn authorize(
        &self,
        headers: &HeaderMap,
        transport: &Arc<IdentityTransport>,
        http: &Client,
    ) -> Result<JwtIdentity, Reject> {
        let token = token(headers, &self.header, &self.scheme)?;
        let (message, signature) = token.rsplit_once('.').ok_or(INVALID)?;
        let (header, claims) = message.split_once('.').ok_or(INVALID)?;
        let header: Value = serde_json::from_slice(&decode(header)?).map_err(|_| INVALID)?;
        if ["crit", "jwk", "jku", "x5u", "b64"]
            .iter()
            .any(|name| header.get(name).is_some())
        {
            return Err(INVALID);
        }
        let algorithm = header["alg"]
            .as_str()
            .and_then(Algorithm::parse)
            .filter(|algorithm| self.algorithms.contains(algorithm))
            .ok_or(INVALID)?;
        let kid = header["kid"]
            .as_str()
            .filter(|name| !name.is_empty() && name.len() <= 256)
            .ok_or(INVALID)?;
        let signature = decode(signature)?;
        let claims: Value = serde_json::from_slice(&decode(claims)?).map_err(|_| INVALID)?;
        if claims["iss"].as_str() != Some(self.issuer.as_str())
            || !current(&claims, self.skew)
            || (!self.audience.is_empty()
                && !strings(&claims["aud"], false)
                    .iter()
                    .any(|aud| self.audience.iter().any(|allowed| allowed == aud)))
        {
            return Err(INVALID);
        }
        self.key(kid, transport, http)
            .await?
            .verify(algorithm, message.as_bytes(), &signature)?;
        let scopes = scopes(&claims);
        required(&scopes, &self.scopes)?;
        Ok(JwtIdentity { scopes, claims })
    }

    pub fn authorize_operation(
        &self,
        scopes: &[String],
        id: &str,
        method_template: &str,
    ) -> Result<(), Reject> {
        // `operationLimits`: the per-operation scope names the operation, not the token.
        match self
            .scope_map
            .get(id)
            .or_else(|| self.scope_map.get(method_template))
            .and_then(|needed| needed.iter().find(|scope| !scopes.contains(scope)))
        {
            Some(missing) => Err((
                Status::FORBIDDEN,
                Cow::Owned(format!("this operation requires the scope \"{missing}\"")),
            )),
            None => Ok(()),
        }
    }
}

#[derive(Clone)]
struct TokenAnswer {
    active: bool,
    expires: Instant,
    validity: Option<(Option<f64>, Option<f64>)>,
    /// The first required scope the token lacks, which is what the 403 names.
    missing: Option<String>,
    claims: Option<Arc<IntrospectionClaims>>,
}

pub struct IntrospectionClaims {
    pub values: Value,
    reservation: Option<crate::Charge>,
}

impl IntrospectionClaims {
    fn new(mut values: Value, transport: &IdentityTransport) -> Self {
        // Policy templates expose only scalar top-level claims. Drop everything else before caching.
        let size = values.as_object_mut().map_or(0, |claims| {
            claims.retain(|_, value| value.is_string() || value.is_boolean() || value.is_number());
            claims.iter().fold(0usize, |size, (name, value)| {
                size.saturating_add(128 + name.len() + value.as_str().map_or(0, str::len))
            })
        });
        let reservation = crate::Charge::new(
            &transport.claims_cache_bytes,
            size,
            MAX_CACHED_INTROSPECTION_CLAIMS,
        );
        Self {
            values,
            reservation,
        }
    }
}

type TokenKey = [u8; 32];
/// What one lookup at the provider came to, shared by every caller that waited for it.
type Lookup = Result<TokenAnswer, Reject>;

/// One shard of the introspection cache: the stored verdicts, and the lookup in flight for each token. A std
/// mutex, held only to read or record an entry. No provider request is made under it, so a slow provider
/// holds up no other token of the shard (review 2026-12-11 §G3).
#[derive(Default)]
struct Shard {
    answers: HashMap<TokenKey, TokenAnswer>,
    pending: HashMap<TokenKey, Arc<OnceCell<Lookup>>>,
}

type Answers = std::sync::Mutex<Shard>;

/// A shard's lock. Its critical sections never await or panic, so a poisoned lock still holds a consistent map.
fn lock(shard: &Answers) -> std::sync::MutexGuard<'_, Shard> {
    shard
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

/// A token's lookup, taken out of its shard when the lookup ends: answered, refused, or cancelled with the
/// task that was asking. Taking it out lets a later caller ask again instead of waiting on a lookup nobody
/// is running (review 2026-12-11 §G3).
struct Pending<'a> {
    shard: &'a Answers,
    key: TokenKey,
    cell: &'a Arc<OnceCell<Lookup>>,
}

impl Drop for Pending<'_> {
    fn drop(&mut self) {
        let mut shard = lock(self.shard);
        if shard
            .pending
            .get(&self.key)
            .is_some_and(|cell| Arc::ptr_eq(cell, self.cell))
        {
            shard.pending.remove(&self.key);
        }
    }
}

/// Records a verdict where a later caller reads it: the shard keeps at most 156 verdicts and drops the oldest
/// to make room, and a usable token's claims are kept only while the claims budget holds them.
fn record(shard: &mut Shard, key: TokenKey, entry: &TokenAnswer) {
    if shard.answers.len() >= 156
        && !shard.answers.contains_key(&key)
        && let Some(oldest) = shard
            .answers
            .iter()
            .min_by_key(|(_, entry)| entry.expires)
            .map(|(key, _)| *key)
    {
        shard.answers.remove(&oldest);
    }
    if entry
        .claims
        .as_ref()
        .is_none_or(|claims| claims.reservation.is_some())
    {
        shard.answers.insert(key, entry.clone());
    }
}

pub struct Introspection {
    endpoint: Uri,
    credential: Option<HeaderValue>,
    ttl: Duration,
    required: Vec<String>,
    pub forward: bool,
    answers: [Answers; 64],
}

/// The compiled introspection policies with their verdicts, by the policy as written. Routes that ask the same
/// question share its answers, and a publish keeps them, so it does not send every live token to the
/// provider again (review 2026-12-23, slice 7).
#[derive(Default)]
pub struct IntrospectionCache {
    policies: HashMap<String, Arc<Introspection>>,
}

impl IntrospectionCache {
    /// Those a serving document uses.
    pub fn carried(&self) -> Self {
        let policies = self
            .policies
            .iter()
            .filter(|(_, held)| Arc::strong_count(held) > 1)
            .map(|(policy, held)| (policy.clone(), held.clone()))
            .collect();
        Self { policies }
    }

    pub fn compile(
        &mut self,
        value: &Value,
        issuers: &HashMap<String, Issuer>,
    ) -> Result<Arc<Introspection>, &'static str> {
        let fresh = Introspection::compile(value, issuers)?;
        // The policy as written says everything but where the issuer is and what it is asked with.
        if let Some(held) = self.policies.get(&value.to_string())
            && held.endpoint == fresh.endpoint
            && held.credential == fresh.credential
        {
            return Ok(held.clone());
        }
        let fresh = Arc::new(fresh);
        self.policies.insert(value.to_string(), fresh.clone());
        Ok(fresh)
    }
}

impl Introspection {
    fn compile(value: &Value, issuers: &HashMap<String, Issuer>) -> Result<Self, &'static str> {
        let wire: IntrospectionWire =
            serde_json::from_value(value.clone()).map_err(|_| "invalid introspection policy")?;
        let issuer = issuers
            .get(&wire.issuer_ref)
            .ok_or("missing introspection issuer")?;
        let credential = issuer
            .introspection_credential
            .as_ref()
            .map(|value| -> Result<_, &'static str> {
                let mut credential =
                    HeaderValue::from_str(&format!("Basic {}", STANDARD.encode(value)))
                        .map_err(|_| "invalid introspection credential")?;
                credential.set_sensitive(true);
                Ok(credential)
            })
            .transpose()?;
        Ok(Self {
            endpoint: endpoint(issuer.introspection_url.as_deref())?,
            credential,
            ttl: Duration::from_secs(wire.cache_ttl_sec.unwrap_or(60).min(3600)),
            required: wire.required_scopes,
            forward: wire.forward_credentials,
            answers: std::array::from_fn(|_| Answers::default()),
        })
    }

    pub async fn authorize(
        &self,
        headers: &HeaderMap,
        transport: &IdentityTransport,
        http: &Client,
    ) -> Result<Arc<IntrospectionClaims>, Reject> {
        let token = token(headers, &header::AUTHORIZATION, "Bearer")?;
        let key: TokenKey = Sha256::digest(token.as_bytes()).into();
        let shard = &self.answers[usize::from(key[0]) % self.answers.len()];
        // The shard is locked to read the map or record a verdict, never across the provider's reply. A caller
        // with no stored verdict starts the one lookup for its token, or waits on the lookup already in flight,
        // so the provider is asked once per token and a slow lookup delays no other token. A provider failure
        // reaches every waiter as the refusal the lookup gave, which is not the token's own (review
        // 2026-12-11 §G3; formal/Formal/RustIdentity.lean, `Slot`).
        let cached = lock(shard)
            .answers
            .get(&key)
            .filter(|entry| entry.expires > Instant::now())
            .cloned();
        let entry = match cached {
            Some(entry) => entry,
            None => {
                let cell = lock(shard).pending.entry(key).or_default().clone();
                cell.get_or_init(|| async {
                    let _pending = Pending {
                        shard,
                        key,
                        cell: &cell,
                    };
                    let answer = self.lookup(token, transport, http).await;
                    if let Ok(entry) = &answer {
                        record(&mut lock(shard), key, entry);
                    }
                    answer
                })
                .await
                .clone()?
            }
        };
        if !entry.active || !entry.validity.is_some_and(|dates| in_window(dates, 0.0)) {
            return Err(INACTIVE);
        }
        match entry.missing {
            Some(scope) => Err(missing_scope(&scope)),
            None => entry.claims.ok_or(INVALID),
        }
    }

    /// One lookup at the identity provider: the token's verdict, or the refusal that says the provider could not
    /// be asked or did not answer. Holds no lock.
    async fn lookup(
        &self,
        token: &str,
        transport: &IdentityTransport,
        http: &Client,
    ) -> Result<TokenAnswer, Reject> {
        let encoded = form_urlencoded::Serializer::new(String::new())
            .append_pair("token", token)
            .append_pair("token_type_hint", "access_token")
            .finish();
        let mut request = Request::builder()
            .method(Method::POST)
            .uri(self.endpoint.clone())
            .header(header::CONTENT_TYPE, "application/x-www-form-urlencoded");
        if let Some(credential) = &self.credential {
            request = request.header(header::AUTHORIZATION, credential.clone());
        }
        let claims = transport
            .exchange_within(
                &transport.introspections,
                http,
                request
                    .body(full(encoded.into()))
                    .map_err(|_| UNINTROSPECTED)?,
            )
            .await
            .map_err(|_| UNINTROSPECTED)?;
        let active = claims["active"] == true;
        let validity = validity(&claims);
        let presented = scopes(&claims);
        let missing = self
            .required
            .iter()
            .find(|scope| !presented.contains(scope))
            .cloned();
        let usable = active && missing.is_none() && validity.is_some();
        Ok(TokenAnswer {
            active,
            validity,
            missing,
            expires: Instant::now() + self.ttl,
            claims: usable.then(|| Arc::new(IntrospectionClaims::new(claims, transport))),
        })
    }
}

fn decode(value: &str) -> Result<Vec<u8>, Reject> {
    URL_SAFE_NO_PAD.decode(value).map_err(|_| INVALID)
}

fn validity(claims: &Value) -> Option<(Option<f64>, Option<f64>)> {
    let optional = |name| match claims.get(name) {
        Some(value) => value.as_f64().map(Some),
        None => Some(None),
    };
    Some((optional("nbf")?, optional("exp")?))
}

fn in_window((nbf, exp): (Option<f64>, Option<f64>), skew: f64) -> bool {
    let now = time::OffsetDateTime::now_utc().unix_timestamp() as f64;
    nbf.is_none_or(|start| start <= now + skew) && exp.is_none_or(|end| end >= now - skew)
}

/// Whether a signed token is inside its own dates. One without `exp` never is: nobody is asked about a
/// signed token again, so without an expiry a leaked one works for as long as the issuer's key does
/// (gateway-qualification, "A signed token omits unconfigured claims"). An introspected token is
/// asked about every cache lifetime, so its `exp` stays optional, as RFC 7662 has it.
fn current(claims: &Value, skew: f64) -> bool {
    validity(claims).is_some_and(|dates| dates.1.is_some() && in_window(dates, skew))
}

fn strings(value: &Value, split: bool) -> Vec<&str> {
    match value {
        Value::Array(values) => values.iter().filter_map(Value::as_str).collect(),
        Value::String(value) if split => value.split_whitespace().collect(),
        Value::String(value) => vec![value],
        _ => Vec::new(),
    }
}

fn scopes(claims: &Value) -> Vec<String> {
    strings(
        claims
            .get("scope")
            .or_else(|| claims.get("scp"))
            .or_else(|| claims.get("scopes"))
            .unwrap_or(&Value::Null),
        true,
    )
    .into_iter()
    .map(str::to_owned)
    .collect()
}

/// The first required scope the token lacks, in the order the policy lists them (the identity checks in that
/// order and names the first it misses).
fn required(presented: &[String], required: &[String]) -> Result<(), Reject> {
    match required.iter().find(|scope| !presented.contains(scope)) {
        Some(scope) => Err(missing_scope(scope)),
        None => Ok(()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const ES256: &[Algorithm] = &[Algorithm::Es256];

    fn ec(kid: &str) -> Value {
        json!({
            "kty": "EC", "crv": "P-256", "kid": kid, "alg": "ES256",
            "x": "A".repeat(43), "y": "A".repeat(43),
        })
    }

    #[test]
    fn one_malformed_entry_does_not_hide_the_rest_of_the_set() {
        let reply = json!({"keys": [
            {"kty": "RSA", "kid": "short", "n": "AQ", "e": "AQAB"},
            ec("good"),
        ]});
        let set = parse_key_set(&reply, &[Algorithm::Rs256, Algorithm::Es256])
            .expect("the usable key must survive the malformed RSA entry");
        assert!(set.contains_key("good"));
        assert!(!set.contains_key("short"));
    }

    #[test]
    fn duplicate_kid_is_dropped_and_a_set_without_usable_keys_fails() {
        let reply = json!({"keys": [ec("dup"), ec("dup"), ec("ok")]});
        let set = parse_key_set(&reply, ES256).expect("ok is usable");
        assert!(set.contains_key("ok"));
        assert!(!set.contains_key("dup"));

        let unusable = json!({"keys": [{"kty": "RSA", "kid": "s", "n": "AQ", "e": "AQAB"}]});
        assert!(parse_key_set(&unusable, &[Algorithm::Rs256]).is_err());
    }

    #[test]
    fn previous_set_answers_only_until_its_grace_deadline() {
        let now = Instant::now();
        let mut keys = Keys::default();
        let key = SigningKey::parse(&ec("k"), ES256).unwrap().unwrap();
        keys.keys.insert("k".to_owned(), Arc::new(key));
        keys.expires = Some(now - Duration::from_secs(1));
        keys.grace = Some(now + Duration::from_secs(60));
        assert!(keys.lookup("k", now, false).is_none());
        assert!(keys.lookup("k", now, true).is_some());
        keys.grace = Some(now - Duration::from_secs(1));
        assert!(keys.lookup("k", now, true).is_none());
    }
}
