use crate::{
    Body, Failure, backend_connector,
    buffered_io::BufferedConnector,
    client_builder,
    key_exchange::{self, Policy},
};
use hyper::{Request, Response, body::Incoming};
use hyper_rustls::{HttpsConnector, HttpsConnectorBuilder};
use hyper_util::client::legacy::Client;
use rustls::{
    ClientConfig, ConfigBuilder, RootCertStore, client::WantsClientCert, pki_types::CertificateDer,
};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use time::{OffsetDateTime, format_description::well_known::Rfc3339};

pub(crate) type SecureClient = Client<HttpsConnector<BufferedConnector>, Body>;

/// The client half of an origin or control-plane leg: TLS 1.2 and 1.3, the policy's key-exchange
/// groups, and the given roots. Callers choose the client authentication.
pub(crate) fn tls_builder(
    roots: RootCertStore,
    policy: Policy,
) -> Result<ConfigBuilder<ClientConfig, WantsClientCert>, rustls::Error> {
    Ok(ClientConfig::builder_with_provider(policy.provider())
        .with_safe_default_protocol_versions()?
        .with_root_certificates(roots))
}

pub(crate) fn control_client() -> Result<SecureClient, &'static str> {
    let mut roots = RootCertStore::empty();
    roots.add_parsable_certificates(rustls_native_certs::load_native_certs().certs);
    if roots.is_empty() {
        return Err("GATEWAY_CP_URL uses HTTPS but the system has no usable CA certificates");
    }
    let config = tls_builder(roots, key_exchange::active())
        .map_err(|_| "invalid control plane TLS protocol configuration")?
        .with_no_client_auth();
    Ok(secure_client(config))
}

fn secure_client(config: ClientConfig) -> SecureClient {
    let mut tcp = backend_connector();
    tcp.enforce_http(false);
    let connector = HttpsConnectorBuilder::new()
        .with_tls_config(config)
        .https_only()
        .enable_http1()
        .wrap_connector(BufferedConnector(tcp));
    client_builder().build(connector)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WireIdentity {
    pub id: String,
    pub thumbprint: String,
    not_after: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WireAnchor {
    thumbprint: String,
    not_after: String,
    pem: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Material {
    id: String,
    thumbprint: String,
    cert_pem: String,
    key_pem: String,
    chain_pem: Option<String>,
}

fn certificates(pem: &str) -> Result<Vec<CertificateDer<'static>>, &'static str> {
    rustls_pemfile::certs(&mut pem.as_bytes())
        .collect::<Result<Vec<_>, _>>()
        .map_err(|_| "invalid backend certificate PEM")
}

fn fingerprint(cert: &CertificateDer<'_>) -> String {
    format!("{:X}", Sha256::digest(cert.as_ref()))
}

fn limit_expiry(
    current: Option<OffsetDateTime>,
    expiry: &str,
) -> Result<Option<OffsetDateTime>, &'static str> {
    let expiry =
        OffsetDateTime::parse(expiry, &Rfc3339).map_err(|_| "invalid certificate expiry")?;
    Ok(Some(current.map_or(expiry, |current| current.min(expiry))))
}

pub(crate) struct Trust {
    roots: RootCertStore,
    expires: Option<OffsetDateTime>,
}

impl Trust {
    pub fn new(anchors: &[WireAnchor]) -> Result<Self, &'static str> {
        let mut roots = RootCertStore::empty();
        roots.add_parsable_certificates(rustls_native_certs::load_native_certs().certs);
        let mut expires = None;
        for anchor in anchors {
            let mut certs = certificates(&anchor.pem)?;
            if certs.len() != 1 || fingerprint(&certs[0]) != anchor.thumbprint {
                return Err("backend CA fingerprint mismatch");
            }
            roots
                .add(certs.remove(0))
                .map_err(|_| "invalid backend CA")?;
            expires = limit_expiry(expires, &anchor.not_after)?;
        }
        if roots.is_empty() {
            return Err("no usable backend CA");
        }
        Ok(Self { roots, expires })
    }

    pub fn backend(
        &self,
        identity: Option<(&WireIdentity, Material)>,
    ) -> Result<SecureBackend, &'static str> {
        let config = tls_builder(self.roots.clone(), key_exchange::active())
            .map_err(|_| "invalid TLS protocol configuration")?;
        let mut expires = self.expires;
        let config = if let Some((reference, material)) = identity {
            let mut chain = certificates(&material.cert_pem)?;
            if material.id != reference.id
                || material.thumbprint != reference.thumbprint
                || chain
                    .first()
                    .is_none_or(|cert| fingerprint(cert) != reference.thumbprint)
            {
                return Err("backend client identity verification failed");
            }
            if let Some(intermediates) = material.chain_pem {
                chain.extend(certificates(&intermediates)?);
            }
            let key = rustls_pemfile::private_key(&mut material.key_pem.as_bytes())
                .map_err(|_| "invalid backend client key")?
                .ok_or("missing backend client key")?;
            expires = limit_expiry(expires, &reference.not_after)?;
            config
                .with_client_auth_cert(chain, key)
                .map_err(|_| "invalid backend client identity")?
        } else {
            config.with_no_client_auth()
        };
        Ok(SecureBackend {
            client: secure_client(config),
            expires,
        })
    }
}

pub(crate) struct SecureBackend {
    client: SecureClient,
    expires: Option<OffsetDateTime>,
}

impl SecureBackend {
    /// `detail` receives what the failure says, in words, for the access log: the TLS or
    /// connection error and its causes (`exchange::error_text`). The caller adds the origin.
    pub async fn request(
        &self,
        req: Request<Body>,
        detail: &mut Option<String>,
    ) -> Result<Response<Incoming>, Failure> {
        if self
            .expires
            .is_some_and(|expiry| OffsetDateTime::now_utc() >= expiry)
        {
            *detail = Some("the backend client certificate has expired".into());
            return Err(Failure::Transport);
        }
        self.client.request(req).await.map_err(|error| {
            *detail = Some(crate::exchange::error_text(&error));
            Failure::Transport
        })
    }
}
