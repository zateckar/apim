//! Who may produce to a topic through the shared Kafka proxy (kafka-rest-proxy, "The shared proxy
//! produces only for a topic's writers"). The control plane writes, per topic, the principals of its
//! active WRITE grants into the route's `kafkaProduce` unit; the gateway admits a record when the
//! caller is one of them, and the REST Proxy behind it — which reaches Kafka as a super user — never
//! decides.
//!
//! Two ways to be a writer, as Kafka has two listeners:
//! - mTLS: the verified client certificate's subject DN is a grant's DN. On this route the caller is
//!   a topic's API, which presents the topic's certificate, so this asks whether the identity the
//!   topic produces with holds WRITE.
//! - OAuth: the request carries a bearer token the stage's issuer signed, whose principal claim
//!   (`sub` by default, as Kafka's `sasl.oauthbearer.sub.claim.name`) is a grant's client id. The
//!   consumer sends it to the topic's API, which forwards it.

use std::{borrow::Cow, collections::HashMap};

use hyper::{HeaderMap, StatusCode as Status, header};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::{
    bearer::{IdentityTransport, Issuer, JwksCache, Jwt},
    client_mtls::CertificateHeaders,
};

type Refusal = (Status, Cow<'static, str>);

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WritersWire {
    #[serde(default)]
    subjects: Vec<String>,
    #[serde(default)]
    clients: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OauthWire {
    issuer_ref: String,
    audience: Option<Vec<String>>,
    principal_claim: Option<String>,
}

struct Writers {
    /// Each DN as its attributes, lowercased type and value, sorted: compared part by part, in any
    /// order and case, as the control plane's `dnMatches` compares a certificate to a grant.
    subjects: Vec<Vec<(String, String)>>,
    clients: Vec<String>,
}

pub struct KafkaWriters {
    topics: HashMap<String, Writers>,
    oauth: Option<(Jwt, String)>,
}

/// A DN's attributes, an escaped comma kept inside its value. `None` for one that does not parse.
pub fn dn_parts(dn: &str) -> Option<Vec<(String, String)>> {
    let mut parts = Vec::new();
    let mut field = String::new();
    let mut escaped = false;
    for ch in dn.chars().chain(std::iter::once(',')) {
        if escaped {
            field.push(ch);
            escaped = false;
        } else if ch == '\\' {
            escaped = true;
        } else if ch == ',' || ch == '+' {
            let (name, value) = field.split_once('=')?;
            let (name, value) = (name.trim(), value.trim());
            if name.is_empty() {
                return None;
            }
            parts.push((name.to_ascii_lowercase(), value.to_lowercase()));
            field.clear();
        } else {
            field.push(ch);
        }
    }
    parts.sort();
    (!parts.is_empty()).then_some(parts)
}

impl KafkaWriters {
    pub fn compile(
        writers: HashMap<String, WritersWire>,
        oauth: Option<OauthWire>,
        issuers: &HashMap<String, Issuer>,
        min_refetch: u64,
        cache: &mut JwksCache,
    ) -> Result<Self, &'static str> {
        let mut topics = HashMap::with_capacity(writers.len());
        for (topic, wire) in writers {
            if !crate::config::kafka_name(&topic) {
                return Err("invalid Kafka writer topic");
            }
            let subjects = wire
                .subjects
                .iter()
                .map(|dn| dn_parts(dn))
                .collect::<Option<Vec<_>>>()
                .ok_or("invalid Kafka writer subject")?;
            if wire.clients.iter().any(|client| client.is_empty()) {
                return Err("invalid Kafka writer client");
            }
            topics.insert(
                topic,
                Writers {
                    subjects,
                    clients: wire.clients,
                },
            );
        }
        let oauth = oauth
            .map(|wire| {
                let claim = wire.principal_claim.unwrap_or_else(|| "sub".to_owned());
                if claim.is_empty() {
                    return Err("invalid Kafka OAuth principal claim");
                }
                // The same validator `auth.jwt` compiles, from the same issuer registry: a token is
                // checked here exactly as it would be on any API.
                let jwt = Jwt::compile(
                    &json!({ "issuerRef": wire.issuer_ref, "audience": wire.audience }),
                    issuers,
                    min_refetch,
                    cache,
                )?;
                Ok((jwt, claim))
            })
            .transpose()?;
        Ok(Self { topics, oauth })
    }

    /// Admits a produce to `topic`, or says why not. The certificate is read only when the gateway
    /// trusts where its headers came from; the token only when the certificate did not answer.
    pub async fn authorize(
        &self,
        topic: &str,
        headers: &HeaderMap,
        names: &CertificateHeaders,
        certificate_trusted: bool,
        transport: &std::sync::Arc<IdentityTransport>,
        http: &crate::Client,
    ) -> Result<(), Refusal> {
        let Some(writers) = self.topics.get(topic) else {
            return Err((
                Status::FORBIDDEN,
                Cow::Owned(format!("nobody holds an active WRITE grant on {topic}")),
            ));
        };
        let subject = certificate_trusted
            .then(|| names.verified_subject_dn(headers))
            .flatten();
        if let Some(parts) = subject.and_then(dn_parts)
            && writers.subjects.contains(&parts)
        {
            return Ok(());
        }
        let bearer = headers.contains_key(header::AUTHORIZATION);
        match (&self.oauth, writers.clients.is_empty(), bearer) {
            (Some((jwt, claim)), false, true) => {
                let identity = jwt.authorize(headers, transport, http).await?;
                let principal = identity.claims.get(claim.as_str()).and_then(Value::as_str);
                if principal.is_some_and(|p| writers.clients.iter().any(|c| c == p)) {
                    Ok(())
                } else {
                    Err((
                        Status::FORBIDDEN,
                        Cow::Owned(format!(
                            "the token's client holds no active WRITE grant on {topic}"
                        )),
                    ))
                }
            }
            (Some(_), false, false) if subject.is_none() => Err((
                Status::UNAUTHORIZED,
                Cow::Owned(format!(
                    "{topic}'s writers authenticate with OAuth: send the client's bearer token"
                )),
            )),
            _ => Err((
                Status::FORBIDDEN,
                Cow::Owned(match subject {
                    Some(_) => format!(
                        "the client certificate presented holds no active WRITE grant on {topic}"
                    ),
                    None => format!(
                        "a verified client certificate or a bearer token of one of {topic}'s writers is required"
                    ),
                }),
            )),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::dn_parts;

    #[test]
    fn a_dn_is_compared_part_by_part_in_any_order_and_case() {
        assert_eq!(
            dn_parts("CN=ABC123X,O=SKODA AUTO a.s."),
            dn_parts("o=skoda auto A.S., cn=abc123x")
        );
        assert_ne!(dn_parts("CN=ABC123X"), dn_parts("CN=ABC123X,O=Other"));
        assert_eq!(
            dn_parts(r"CN=Doe\, John,O=X").unwrap(),
            vec![("cn".into(), "doe, john".into()), ("o".into(), "x".into())]
        );
        assert!(dn_parts("not a dn").is_none());
    }
}
