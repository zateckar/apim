use hyper::{HeaderMap, StatusCode as Status, header::HeaderName};
use serde::Deserialize;
use serde_json::Value;

pub struct CertificateHeaders([HeaderName; 5]);

pub(crate) struct TemplateCertificate {
    pub cn: String,
    pub issuer: String,
    pub thumbprint: String,
}

impl Default for CertificateHeaders {
    fn default() -> Self {
        Self(
            [
                "x-client-cert-subject-dn",
                "x-client-cert-issuer-dn",
                "x-client-cert-verify",
                "x-client-cert-fingerprint",
                "x-client-cert-san",
            ]
            .map(HeaderName::from_static),
        )
    }
}

impl CertificateHeaders {
    pub fn from_env(raw: &str) -> Result<Self, &'static str> {
        let mut headers = Self::default();
        for pair in raw
            .split(',')
            .map(str::trim)
            .filter(|pair| !pair.is_empty())
        {
            let (name, value) = pair
                .split_once('=')
                .ok_or("invalid TRUSTED_PROXY_CLIENT_CERT_HEADERS")?;
            let slot = match name.trim().to_ascii_lowercase().as_str() {
                "dn" => 0,
                "issuer" => 1,
                "verify" => 2,
                "fingerprint" => 3,
                "san" => 4,
                _ => return Err("invalid TRUSTED_PROXY_CLIENT_CERT_HEADERS field"),
            };
            headers.0[slot] = crate::config::parse_header(value.trim())?;
        }
        for (index, name) in headers.0.iter().enumerate() {
            if headers.0[..index].contains(name) {
                return Err("duplicate TRUSTED_PROXY_CLIENT_CERT_HEADERS value");
            }
        }
        Ok(headers)
    }

    fn get<'a>(&self, map: &'a HeaderMap, field: usize) -> Option<&'a str> {
        let mut values = map.get_all(&self.0[field]).iter();
        let value = values.next()?.to_str().ok()?;
        values.next().is_none().then_some(value)
    }

    pub fn strip(&self, headers: &mut HeaderMap) {
        for name in &self.0 {
            headers.remove(name);
        }
    }

    /// Writes the certificate a PROXY protocol header carried under the configured names, so a
    /// TLS-only front is read by the same checks as an HTTP one. Fields: 0 subject DN, 1 issuer
    /// DN, 2 verify result, 3 fingerprint, 4 SANs.
    pub fn assert(&self, headers: &mut HeaderMap, field: usize, value: hyper::header::HeaderValue) {
        headers.insert(self.0[field].clone(), value);
    }

    pub fn template_certificate(&self, request: &HeaderMap) -> Option<TemplateCertificate> {
        let subject = self.get(request, 0).filter(|subject| !subject.is_empty())?;
        Some(TemplateCertificate {
            cn: common_name(subject)
                .map(|name| name.trim().to_owned())
                .unwrap_or_default(),
            issuer: self.get(request, 1).unwrap_or_default().into(),
            thumbprint: self.get(request, 3).unwrap_or_default().into(),
        })
    }

    /// The subject DN of a certificate the proxy (or the gateway's own handshake) verified, for a
    /// check that compares it rather than constrains it: the shared Kafka proxy's writers.
    pub fn verified_subject_dn<'a>(&self, request: &'a HeaderMap) -> Option<&'a str> {
        self.verified_subject(request).ok()
    }
    fn verified_subject<'a>(&self, request: &'a HeaderMap) -> Result<&'a str, &'static str> {
        let subject = self
            .get(request, 0)
            .filter(|subject| !subject.is_empty())
            .ok_or("a verified client certificate is required")?;
        if !self.get(request, 2).is_some_and(|result| {
            ["SUCCESS", "OK", "TRUE"]
                .iter()
                .any(|success| result.eq_ignore_ascii_case(success))
        }) {
            return Err("the client certificate was not verified by the proxy");
        }
        Ok(subject)
    }

    pub fn matches_verified(
        &self,
        request: &HeaderMap,
        issuers: &[String],
        subject_cns: &[String],
        sans: &[String],
    ) -> bool {
        self.verified_subject(request).is_ok_and(|subject| {
            self.check_constraints(request, subject, issuers, subject_cns, sans)
                .is_ok()
        })
    }

    fn check_constraints(
        &self,
        request: &HeaderMap,
        subject: &str,
        issuers: &[String],
        subject_cns: &[String],
        sans: &[String],
    ) -> Result<(), &'static str> {
        if !issuers.is_empty()
            && !self
                .get(request, 1)
                .is_some_and(|issuer| issuers.iter().any(|allowed| allowed == issuer))
        {
            return Err("the client certificate's issuer is not allowed here");
        }
        if !subject_cns.is_empty()
            && !common_name(subject)
                .is_some_and(|cn| subject_cns.iter().any(|allowed| allowed == cn.trim()))
        {
            return Err("the client certificate's subject is not allowed here");
        }
        if !sans.is_empty()
            && !self.get(request, 4).is_some_and(|names| {
                names
                    .split(',')
                    .any(|name| sans.iter().any(|allowed| allowed == name.trim()))
            })
        {
            return Err("the client certificate's SANs are not allowed here");
        }
        Ok(())
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ClientMtls {
    #[serde(default)]
    allowed_issuers: Vec<String>,
    #[serde(default)]
    allowed_subject_cns: Vec<String>,
    #[serde(default)]
    allowed_sans: Vec<String>,
    #[serde(default)]
    acknowledge_cn_only: bool,
}

impl ClientMtls {
    /// `certificate_source` is true when something verifies the client certificate for this
    /// gateway: a trusted proxy that asserts it, or direct TLS with a client CA, where the
    /// gateway's own handshake did the verifying (see `edge_tls`).
    pub fn compile(value: &Value, certificate_source: bool) -> Result<Self, &'static str> {
        if !certificate_source {
            return Err("client mTLS requires a trusted proxy or a direct TLS client CA");
        }
        let policy: Self =
            serde_json::from_value(value.clone()).map_err(|_| "invalid client mTLS policy")?;
        if policy.allowed_issuers.is_empty()
            && if policy.allowed_subject_cns.is_empty() {
                policy.allowed_sans.is_empty()
            } else {
                !policy.acknowledge_cn_only
            }
        {
            return Err("invalid client mTLS constraints");
        }
        Ok(policy)
    }

    pub fn authorize(
        &self,
        request: &HeaderMap,
        names: &CertificateHeaders,
        trusted_peer: bool,
    ) -> Result<(), (Status, &'static str)> {
        if !trusted_peer {
            return Err((
                Status::UNAUTHORIZED,
                "a verified client certificate is required",
            ));
        }
        let subject = names
            .verified_subject(request)
            .map_err(|detail| (Status::UNAUTHORIZED, detail))?;
        names
            .check_constraints(
                request,
                subject,
                &self.allowed_issuers,
                &self.allowed_subject_cns,
                &self.allowed_sans,
            )
            .map_err(|detail| (Status::FORBIDDEN, detail))
    }
}

fn common_name(subject: &str) -> Option<String> {
    // Keep an escaped comma within its RDN while splitting the subject into attributes.
    let mut field = String::new();
    let mut escaped = false;
    for ch in subject.chars().chain(std::iter::once(',')) {
        if escaped {
            field.push(ch);
            escaped = false;
        } else if ch == '\\' {
            escaped = true;
        } else if ch == ',' {
            if let Some((name, value)) = field.trim_start().split_once('=')
                && name.eq_ignore_ascii_case("cn")
            {
                return Some(value.to_owned());
            }
            field.clear();
        } else {
            field.push(ch);
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use hyper::header::HeaderValue;

    #[test]
    fn certificate_headers_require_the_trusted_peer_and_every_constraint() {
        let value = serde_json::json!({"allowedSubjectCns":["Alice, QA"], "allowedIssuers":["CN=CA"], "allowedSans":["spiffe://lab/client"]});
        assert!(ClientMtls::compile(&value, false).is_err());
        let policy = ClientMtls::compile(&value, true).unwrap();
        let names = CertificateHeaders::from_env("verify=x-proxy-verdict").unwrap();
        let mut headers = HeaderMap::new();
        headers.insert("x-proxy-verdict", HeaderValue::from_static("SUCCESS"));
        headers.insert(
            "x-client-cert-subject-dn",
            HeaderValue::from_static(r"O=Lab,CN=Alice\, QA"),
        );
        headers.insert("x-client-cert-issuer-dn", HeaderValue::from_static("CN=CA"));
        headers.insert(
            "x-client-cert-san",
            HeaderValue::from_static("localhost, spiffe://lab/client"),
        );
        assert_eq!(
            policy.authorize(&headers, &names, false).unwrap_err().0,
            Status::UNAUTHORIZED
        );
        assert!(policy.authorize(&headers, &names, true).is_ok());
        headers.append("x-proxy-verdict", HeaderValue::from_static("SUCCESS"));
        assert_eq!(
            policy.authorize(&headers, &names, true).unwrap_err().0,
            Status::UNAUTHORIZED
        );
        names.strip(&mut headers);
        assert!(headers.is_empty());
    }
}
