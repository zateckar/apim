use crate::{
    Body, Client,
    bearer::{IdentityTransport, endpoint},
    config::parse_header,
    full,
    policies::References,
};
use base64::{
    Engine as _,
    engine::general_purpose::{STANDARD, STANDARD_NO_PAD},
};
use hyper::{
    HeaderMap, Method, Request, StatusCode as Status, Uri,
    header::{AUTHORIZATION, CONTENT_TYPE, HeaderName, HeaderValue},
};
use ring::hmac;
use serde::Deserialize;
use serde_json::Value;
use std::{
    borrow::Cow,
    collections::HashMap,
    sync::{Arc, Mutex, OnceLock},
    time::Duration,
};
use time::{
    OffsetDateTime, UtcOffset,
    format_description::{self, BorrowedFormatItem},
};
use tokio::time::Instant;

/// The sentences for a backend credential that did not produce a credential (`applyBackendAuth`). A reply that is not
/// a success names its status (`the token endpoint returned HTTP <status>`); a fetch that never got a reply is worded
/// as below, since the runtime's own transport text is not the gateway's to repeat.
const UNAVAILABLE: &str =
    "could not obtain a backend token: the token endpoint could not be reached";
const NO_ACCESS_TOKEN: &str =
    "could not obtain a backend token: the token endpoint returned no access_token";

#[derive(Deserialize)]
#[serde(
    tag = "type",
    rename_all = "kebab-case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum WireAuth {
    None,
    Mtls,
    Basic {
        credential_ref: String,
    },
    ApiKey {
        credential_ref: String,
        #[serde(rename = "in")]
        location: String,
        name: String,
    },
    HmacSaKeyLite {
        scheme_ref: String,
        date_header: Option<String>,
        service_shortcut: String,
    },
    Oauth2ClientCredentials {
        token_provider_ref: String,
        scope: Option<String>,
        invalidate_on_status: Option<Vec<u16>>,
    },
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Scheme {
    app_id: String,
    app_key: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Provider {
    token_url: String,
    grant: String,
    scope: Option<String>,
    skew_sec: Option<u64>,
    credential: String,
}

pub type TokenClients = HashMap<(String, String), Arc<TokenClient>>;

/// What the next document starts from: the clients a serving document uses and that hold a token or are
/// fetching one. A publish used to drop every token, and during an outage of the token endpoint the backends
/// with them (review 2026-12-23, slice 7; formal/Formal/RustBackendTokens.lean, `carried`).
pub fn carried(clients: &TokenClients) -> TokenClients {
    clients
        .iter()
        .filter(|(_, client)| {
            Arc::strong_count(client) > 1
                && (client.refresh.try_lock().is_err()
                    || client.state.lock().expect("token cache").grant.is_some())
        })
        .map(|(key, client)| (key.clone(), client.clone()))
        .collect()
}

pub struct OAuth {
    client: Option<Arc<TokenClient>>,
    invalidate_on: Vec<Status>,
    /// The sentence for a provider the configuration does not hold (`applyBackendAuth`).
    refusal: String,
}

pub struct TokenClient {
    endpoint: Uri,
    post: String,
    credential: HeaderValue,
    skew: Duration,
    state: Mutex<TokenState>,
    refresh: Arc<tokio::sync::Mutex<()>>,
}

#[derive(Default)]
struct TokenState {
    grant: Option<Arc<Grant>>,
    retry_at: Option<Instant>,
    /// The sentence the last failed fetch gave, repeated while its retry is held back.
    failure: String,
}

pub struct Grant {
    pub header: HeaderValue,
    expires: Instant,
}

impl TokenClient {
    fn new(provider: &Provider, scope: &str) -> Result<Self, &'static str> {
        if provider.grant != "client_credentials" {
            return Err("unsupported backend token grant");
        }
        let endpoint = endpoint(Some(&provider.token_url))?;
        let mut post = form_urlencoded::Serializer::new(String::new());
        post.append_pair("grant_type", "client_credentials");
        if !scope.is_empty() {
            post.append_pair("scope", scope);
        }
        Ok(Self {
            endpoint,
            post: post.finish(),
            credential: credential(&format!("Basic {}", STANDARD.encode(&provider.credential)))?,
            skew: Duration::from_secs(provider.skew_sec.unwrap_or(30)),
            state: Mutex::default(),
            refresh: Arc::default(),
        })
    }

    /// Whether the provider is still the one this client was made for.
    fn serves(&self, other: &Self) -> bool {
        (&self.endpoint, &self.post, &self.credential, self.skew)
            == (&other.endpoint, &other.post, &other.credential, other.skew)
    }

    async fn fetch(
        &self,
        transport: &IdentityTransport,
        http: &Client,
    ) -> Result<Arc<Grant>, String> {
        let grant = match self.request() {
            Ok(request) => match transport.exchange(http, request).await {
                Ok(response) => self.grant(&response).map_err(str::to_owned),
                Err(Some(status)) => Err(format!(
                    "could not obtain a backend token: the token endpoint returned HTTP {}",
                    status.as_u16()
                )),
                Err(None) => Err(UNAVAILABLE.to_owned()),
            },
            Err(reason) => Err(reason.to_owned()),
        };
        let mut state = self.state.lock().expect("token cache");
        match grant {
            Ok(grant) => {
                state.grant = Some(grant.clone());
                state.retry_at = None;
                Ok(grant)
            }
            Err(reason) => {
                state.grant = None;
                state.retry_at = Some(Instant::now() + Duration::from_secs(1));
                state.failure = reason.clone();
                Err(reason)
            }
        }
    }

    fn request(&self) -> Result<Request<Body>, &'static str> {
        Request::post(self.endpoint.clone())
            .header(CONTENT_TYPE, "application/x-www-form-urlencoded")
            .header(AUTHORIZATION, self.credential.clone())
            .body(full(self.post.clone().into()))
            .map_err(
                |_| "could not obtain a backend token: the token request could not be constructed",
            )
    }

    fn grant(&self, response: &Value) -> Result<Arc<Grant>, &'static str> {
        let access = response["access_token"]
            .as_str()
            .filter(|value| {
                !value.is_empty()
                    && value.len() <= 16_384
                    && !value.bytes().any(|b| b.is_ascii_whitespace())
            })
            .ok_or(NO_ACCESS_TOKEN)?;
        let ttl = response["expires_in"].as_u64().unwrap_or(300).min(86_400);
        let lifetime = Duration::from_secs(ttl)
            .saturating_sub(self.skew)
            .max(Duration::from_secs(1));
        Ok(Arc::new(Grant {
            header: credential(&format!("Bearer {access}"))?,
            expires: Instant::now() + lifetime,
        }))
    }

    fn cached(&self) -> Result<Option<Arc<Grant>>, String> {
        let state = self.state.lock().expect("token cache");
        let now = Instant::now();
        if state.retry_at.is_some_and(|until| now < until) {
            return Err(state.failure.clone());
        }
        Ok(state
            .grant
            .as_ref()
            .filter(|grant| now < grant.expires)
            .cloned())
    }
}

impl OAuth {
    pub async fn token(
        &self,
        transport: &Arc<IdentityTransport>,
        http: &Client,
    ) -> Result<Arc<Grant>, String> {
        let client = self.client.as_ref().ok_or_else(|| self.refusal.clone())?;
        if let Some(grant) = client.cached()? {
            return Ok(grant);
        }
        let refresh = client.refresh.clone().lock_owned().await;
        if let Some(grant) = client.cached()? {
            return Ok(grant);
        }
        // On its own task: when every caller gives up sooner than the token endpoint answers, a fetch that
        // ended with its caller never brought a token (review 2026-12-23, slice 7).
        let (client, transport, http) = (client.clone(), transport.clone(), http.clone());
        tokio::spawn(async move {
            let _refresh = refresh;
            client.fetch(&transport, &http).await
        })
        .await
        .unwrap_or_else(|_| Err(UNAVAILABLE.to_owned()))
    }

    pub fn reject(&self, status: Status, used: &Arc<Grant>) {
        if self.invalidate_on.contains(&status)
            && let Some(client) = &self.client
        {
            let mut state = client.state.lock().expect("token cache");
            if state
                .grant
                .as_ref()
                .is_some_and(|cached| Arc::ptr_eq(used, cached))
            {
                state.grant = None;
            }
        }
    }
}

pub enum BackendAuth {
    Header {
        name: HeaderName,
        value: Option<HeaderValue>,
        /// The sentence when the registered credential is absent.
        refusal: String,
    },
    Query {
        name: String,
        value: Option<String>,
        refusal: String,
    },
    Signature {
        date: HeaderName,
        service: String,
        signer: Option<(String, hmac::Key)>,
        refusal: String,
    },
    OAuth(OAuth),
}

impl BackendAuth {
    pub fn compile(
        raw: &Value,
        references: &References,
        has_identity: bool,
        tokens: &mut TokenClients,
    ) -> Result<Option<Self>, &'static str> {
        let wire: WireAuth = serde_json::from_value(raw.clone())
            .map_err(|_| "unsupported backend authentication")?;
        let auth = match wire {
            WireAuth::None => return Ok(None),
            WireAuth::Mtls if has_identity => return Ok(None),
            WireAuth::Mtls => return Err("backend authentication requires a client identity"),
            WireAuth::Basic { credential_ref } => Self::Header {
                name: AUTHORIZATION,
                value: references
                    .secrets
                    .get(&credential_ref)
                    .map(|secret| credential(&format!("Basic {}", STANDARD.encode(secret))))
                    .transpose()?,
                refusal: format!("credential \"{credential_ref}\" is not configured"),
            },
            WireAuth::ApiKey {
                credential_ref,
                location,
                name,
            } => {
                let secret = references.secrets.get(&credential_ref);
                let refusal = format!("credential \"{credential_ref}\" is not configured");
                match location.as_str() {
                    "header" => Self::Header {
                        name: parse_header(&name)?,
                        value: secret.map(|secret| credential(secret)).transpose()?,
                        refusal,
                    },
                    "query" if !name.is_empty() => Self::Query {
                        name,
                        value: secret.cloned(),
                        refusal,
                    },
                    _ => return Err("unsupported backend API key location"),
                }
            }
            WireAuth::HmacSaKeyLite {
                scheme_ref,
                date_header,
                service_shortcut,
            } => {
                let signer = references
                    .hmac_schemes
                    .get(&scheme_ref)
                    .map(|scheme| -> Result<_, &'static str> {
                        credential(&format!("SaKeyLite {}:x", scheme.app_id))?;
                        let key = STANDARD
                            .decode(&scheme.app_key)
                            .or_else(|_| STANDARD_NO_PAD.decode(&scheme.app_key))
                            .ok()
                            .filter(|key| !key.is_empty())
                            .ok_or("invalid backend signing key")?;
                        Ok((
                            scheme.app_id.clone(),
                            hmac::Key::new(hmac::HMAC_SHA256, &key),
                        ))
                    })
                    .transpose()?;
                Self::Signature {
                    date: parse_header(date_header.as_deref().unwrap_or("x-sa-date"))?,
                    service: service_shortcut,
                    signer,
                    refusal: format!("HMAC scheme \"{scheme_ref}\" is not configured"),
                }
            }
            WireAuth::Oauth2ClientCredentials {
                token_provider_ref,
                scope,
                invalidate_on_status,
            } => {
                let refusal = format!("token provider \"{token_provider_ref}\" is not configured");
                let client = if let Some(provider) =
                    references.token_providers.get(&token_provider_ref)
                {
                    use std::collections::hash_map::Entry;
                    let scope = scope.or_else(|| provider.scope.clone()).unwrap_or_default();
                    let fresh = TokenClient::new(provider, &scope)?;
                    Some(match tokens.entry((token_provider_ref, scope)) {
                        Entry::Occupied(entry) if entry.get().serves(&fresh) => entry.get().clone(),
                        entry => entry.insert_entry(Arc::new(fresh)).get().clone(),
                    })
                } else {
                    None
                };
                let invalidate_on = invalidate_on_status
                    .unwrap_or_else(|| vec![401, 403])
                    .into_iter()
                    .map(|code| {
                        Status::from_u16(code)
                            .ok()
                            .filter(|status| status.is_client_error() || status.is_server_error())
                            .ok_or("invalid backend token invalidation status")
                    })
                    .collect::<Result<_, _>>()?;
                Self::OAuth(OAuth {
                    client,
                    invalidate_on,
                    refusal,
                })
            }
        };
        Ok(Some(auth))
    }

    pub fn query<'a>(&self, query: Option<&'a str>) -> Result<Option<Cow<'a, str>>, String> {
        let Self::Query {
            name,
            value,
            refusal,
        } = self
        else {
            return Ok(query.map(Cow::Borrowed));
        };
        let value = value.as_deref().ok_or_else(|| refusal.clone())?;
        let mut output = form_urlencoded::Serializer::new(String::new());
        output.extend_pairs(
            form_urlencoded::parse(query.unwrap_or_default().as_bytes())
                .filter(|(candidate, _)| candidate != name),
        );
        output.append_pair(name, value);
        Ok(Some(Cow::Owned(output.finish())))
    }

    pub fn has_query_credential(&self) -> bool {
        matches!(self, Self::Query { .. })
    }

    pub fn apply(
        &self,
        headers: &mut HeaderMap,
        method: &Method,
        template: &str,
    ) -> Result<(), String> {
        match self {
            Self::Header {
                name,
                value,
                refusal,
            } => {
                headers.insert(name, value.as_ref().ok_or_else(|| refusal.clone())?.clone());
            }
            Self::Signature {
                date,
                service,
                signer,
                refusal,
            } => {
                let (app, key) = signer.as_ref().ok_or_else(|| refusal.clone())?;
                let now = http_date(OffsetDateTime::now_utc())
                    .ok_or("Backend signature date is unavailable")?;
                let canonical =
                    format!("{method}\n\n\n\nx-sa-date:{now}\n/{app}/{service}{template}");
                let signature = STANDARD.encode(hmac::sign(key, canonical.as_bytes()).as_ref());
                headers.insert(
                    date,
                    HeaderValue::from_str(&now)
                        .map_err(|_| "Backend signature date is not a header value")?,
                );
                headers.insert(
                    AUTHORIZATION,
                    credential(&format!("SaKeyLite {app}:{signature}"))?,
                );
            }
            Self::Query { .. } | Self::OAuth(_) => {}
        }
        Ok(())
    }

    pub fn oauth(&self) -> Option<&OAuth> {
        match self {
            Self::OAuth(oauth) => Some(oauth),
            _ => None,
        }
    }
}

fn credential(value: &str) -> Result<HeaderValue, &'static str> {
    let mut value = HeaderValue::from_str(value).map_err(|_| "invalid backend credential")?;
    value.set_sensitive(true);
    Ok(value)
}

pub fn http_date(date: OffsetDateTime) -> Option<String> {
    static IMF_FIXDATE: OnceLock<Vec<BorrowedFormatItem<'static>>> = OnceLock::new();
    let format = IMF_FIXDATE.get_or_init(|| {
        format_description::parse_borrowed::<2>(
            "[weekday repr:short], [day] [month repr:short] [year] [hour]:[minute]:[second] GMT",
        )
        .expect("static HTTP date format")
    });
    date.to_offset(UtcOffset::UTC).format(format).ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn static_backend_credentials_are_replaced_and_missing_credentials_fail_closed() {
        let mut tokens = TokenClients::new();
        let refs: References = serde_json::from_value(json!({
            "secrets": {"demo":"user:p ass"}
        }))
        .unwrap();
        let basic = BackendAuth::compile(
            &json!({"type":"basic","credentialRef":"demo"}),
            &refs,
            false,
            &mut tokens,
        )
        .unwrap()
        .unwrap();
        let mut headers = HeaderMap::new();
        headers.insert(AUTHORIZATION, HeaderValue::from_static("Bearer caller"));
        basic.apply(&mut headers, &Method::GET, "/").unwrap();
        assert_eq!(headers[AUTHORIZATION], "Basic dXNlcjpwIGFzcw==");
        assert!(headers[AUTHORIZATION].is_sensitive());
        let query = BackendAuth::compile(
            &json!({"type":"api-key","credentialRef":"demo","in":"query","name":"key"}),
            &refs,
            false,
            &mut tokens,
        )
        .unwrap()
        .unwrap();
        assert_eq!(
            query
                .query(Some("key=caller&user=keep&k%65y=second"))
                .unwrap()
                .unwrap(),
            "user=keep&key=user%3Ap+ass"
        );
        assert!(query.query(None).unwrap().is_some());

        let missing = BackendAuth::compile(
            &json!({"type":"basic","credentialRef":"missing"}),
            &refs,
            false,
            &mut tokens,
        )
        .unwrap()
        .unwrap();
        assert!(missing.apply(&mut headers, &Method::GET, "/").is_err());
        assert!(BackendAuth::compile(&json!({"type":"mtls"}), &refs, false, &mut tokens).is_err());
        assert!(
            BackendAuth::compile(&json!({"type":"mtls"}), &refs, true, &mut tokens)
                .unwrap()
                .is_none()
        );
    }

    #[test]
    fn signature_sets_the_configured_date_header_and_authenticates_the_template() {
        let mut tokens = TokenClients::new();
        let refs: References = serde_json::from_value(json!({
            "hmacSchemes": {"demo":{"appId":"app","appKey":"dGVzdA=="}}
        }))
        .unwrap();
        let rule = BackendAuth::compile(
            &json!({"type":"hmac-sa-key-lite","schemeRef":"demo","serviceShortcut":"api","dateHeader":"x-custom-date"}),
            &refs, false, &mut tokens,
        ).unwrap().unwrap();
        let mut headers = HeaderMap::new();
        rule.apply(&mut headers, &Method::POST, "/widgets/{id}")
            .unwrap();
        let date = headers["x-custom-date"].to_str().unwrap();
        assert!(date.ends_with(" GMT"));
        let expected = [
            "POST",
            "",
            "",
            "",
            &format!("x-sa-date:{date}"),
            "/app/api/widgets/{id}",
        ]
        .join("\n");
        let signed = headers[AUTHORIZATION]
            .to_str()
            .unwrap()
            .strip_prefix("SaKeyLite app:")
            .unwrap();
        let decoded = STANDARD.decode(signed).unwrap();
        let key = hmac::Key::new(hmac::HMAC_SHA256, b"test");
        hmac::verify(&key, expected.as_bytes(), &decoded).unwrap();
    }
}

#[cfg(test)]
mod grant_shape_tests {
    use super::*;
    use serde_json::json;

    /// Hardening (qualification spec, "Apply registered credentials to backend attempts"): a token lives at most a
    /// day however long the provider says, and a token that cannot be one header value is refused with the
    /// `no access_token` sentence (the gateway's shape check is a recorded difference: such a token is refused, not sent).
    #[test]
    fn a_token_lives_at_most_a_day_and_must_be_one_header_value() {
        let provider: Provider = serde_json::from_value(json!({
            "tokenUrl": "http://127.0.0.1:1/token",
            "grant": "client_credentials",
            "credential": "id:secret"
        }))
        .unwrap();
        let client = TokenClient::new(&provider, "").unwrap();
        let grant = client
            .grant(&json!({"access_token": "t", "expires_in": 10_000_000}))
            .unwrap();
        let lifetime = grant.expires.duration_since(Instant::now());
        assert!(lifetime <= Duration::from_secs(86_400));
        assert!(lifetime > Duration::from_secs(86_300));
        assert_eq!(
            client.grant(&json!({"access_token": "two words"})).err(),
            Some(NO_ACCESS_TOKEN)
        );
        assert_eq!(
            client
                .grant(&json!({"access_token": "a".repeat(16_385)}))
                .err(),
            Some(NO_ACCESS_TOKEN)
        );
        assert!(
            client
                .grant(&json!({"access_token": "a".repeat(16_384)}))
                .is_ok()
        );
    }
}
