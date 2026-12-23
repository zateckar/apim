//! Backend TLS: the transports the gateway opens to HTTPS origins, and the trust set and client
//! identity each one is built from.
//!
//! The reading the gateway holds to (rust-gateway-qualification, backend TLS requirements):
//! a route's backend `tls` is `verify` unless a dated, administrator-created exception says otherwise,
//! and an exception stops applying on this instance's own clock at `expiresAt`. The trust set is the
//! environment's anchors, each dropped on its own `notAfter`, plus the platform roots unless
//! `TRUST_SYSTEM_ROOTS=0`. A client identity is presented in every mode.

use crate::{
    Body, Failure, backend_connector,
    buffered_io::BufferedConnector,
    client_builder,
    exchange::Transport,
    key_exchange::{self, Policy},
};
use arc_swap::ArcSwap;
use hyper::{Request, Response, body::Incoming};
use hyper_rustls::{HttpsConnector, HttpsConnectorBuilder};
use hyper_util::client::legacy::Client;
use rustls::{
    CertificateError, ClientConfig, DigitallySignedStruct, RootCertStore, SignatureScheme,
    client::{
        WantsClientCert, WebPkiServerVerifier,
        danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier},
    },
    pki_types::{CertificateDer, PrivateKeyDer, ServerName, UnixTime},
};
use serde::Deserialize;
use std::{env, ffi::OsStr, fmt, sync::Arc};
use time::{OffsetDateTime, format_description::well_known::Rfc3339};

pub(crate) type SecureClient = Client<HttpsConnector<BufferedConnector>, Body>;

/// The client half of an origin or control-plane leg: TLS 1.2 and 1.3, the policy's key-exchange
/// groups, and the given roots. Callers choose the client authentication.
pub(crate) fn tls_builder(
    roots: RootCertStore,
    policy: Policy,
) -> Result<rustls::ConfigBuilder<ClientConfig, WantsClientCert>, rustls::Error> {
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
    let config = tls_builder(roots, key_exchange::control_plane())
        .map_err(|_| "invalid control plane TLS protocol configuration")?
        .with_no_client_auth();
    Ok(secure_client(config))
}

/// `TRUST_SYSTEM_ROOTS`: the platform's roots join the environment's anchors unless the variable is
/// `0`. Read as the qualification contract states it, so one setting means one thing on every gateway
/// gateways. `/healthz` reports it through this accessor.
pub(crate) fn system_roots_enabled() -> bool {
    system_roots_from(env::var_os("TRUST_SYSTEM_ROOTS").as_deref())
}

fn system_roots_from(value: Option<&OsStr>) -> bool {
    value != Some(OsStr::new("0"))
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

/// A route's backend TLS policy, as the document states it (`ConfigBackendTls`). Parsed once per
/// activation. `until` is the instant an exception stops applying (`expiresAt`); a `verify` policy
/// has none.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub(crate) struct TlsPolicy {
    mode: Mode,
    until: Option<OffsetDateTime>,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
enum Mode {
    Verify,
    /// The chain is verified and the leaf must be this SHA-256 fingerprint (upper-case hex). There is
    /// no name check, because `pin` replaces the identity check entirely.
    Pin(String),
    /// The chain is verified; the name is not checked.
    SkipHostname,
    /// Nothing is verified except the handshake's own signature.
    Insecure,
}

impl TlsPolicy {
    /// The policy a route's `tls` object states. An exception with no expiry, or a pin without a valid
    /// thumbprint, is refused: the control plane never writes one, and an unbounded or unpinned
    /// exception would be a relaxation nobody dated. `expiresAt` is ignored for `verify`.
    pub fn from_wire(
        mode: &str,
        pin_thumbprint: Option<&str>,
        expires_at: Option<&str>,
    ) -> Result<Self, &'static str> {
        if mode == "verify" {
            return Ok(Self {
                mode: Mode::Verify,
                until: None,
            });
        }
        let mode = match mode {
            "pin" => Mode::Pin(
                pin_thumbprint
                    .and_then(normalised_thumbprint)
                    .ok_or("invalid backend TLS pin thumbprint")?,
            ),
            "skip-hostname" => Mode::SkipHostname,
            "insecure" => Mode::Insecure,
            _ => return Err("unsupported backend TLS settings"),
        };
        let expires_at = expires_at.ok_or("backend TLS exception has no expiry")?;
        let until = OffsetDateTime::parse(expires_at, &Rfc3339)
            .map_err(|_| "invalid backend TLS exception expiry")?;
        Ok(Self {
            mode,
            until: Some(until),
        })
    }
}

/// A thumbprint as the control plane writes it and as the trust check compares it: colons removed, upper-cased,
/// 64 hex digits.
fn normalised_thumbprint(value: &str) -> Option<String> {
    let hex = value.replace(':', "").to_ascii_uppercase();
    (hex.len() == 64 && hex.bytes().all(|byte| byte.is_ascii_hexdigit())).then_some(hex)
}

fn certificates(pem: &str) -> Result<Vec<CertificateDer<'static>>, &'static str> {
    rustls_pemfile::certs(&mut pem.as_bytes())
        .collect::<Result<Vec<_>, _>>()
        .map_err(|_| "invalid backend certificate PEM")
}

fn fingerprint(cert: &CertificateDer<'_>) -> String {
    format!("{:X}", crate::digest::sha256(cert.as_ref()))
}

fn parse_expiry(value: &str) -> Result<OffsetDateTime, &'static str> {
    OffsetDateTime::parse(value, &Rfc3339).map_err(|_| "invalid certificate expiry")
}

/// The `notAfter` of every anchor a document carries, for `/healthz` (`trust.liveCount`). An anchor
/// whose expiry does not parse is left out: `Trust::new` refuses such a document when a backend needs it.
pub(crate) fn anchor_expiries(anchors: &[WireAnchor]) -> Vec<OffsetDateTime> {
    anchors
        .iter()
        .filter_map(|anchor| parse_expiry(&anchor.not_after).ok())
        .collect()
}

/// What every trust set of one activation is composed from. The pools an activation builds share it,
/// so the platform roots are read from the operating system once.
struct Inputs {
    native: Vec<CertificateDer<'static>>,
    system_roots: bool,
    /// Every anchor with its `notAfter`. An anchor leaves the trust set on its own expiry, on this
    /// instance's clock; nothing else about the set changes when it does.
    anchors: Vec<(OffsetDateTime, CertificateDer<'static>)>,
    /// The document's `tlsKeyExchange`. Every pool of one activation offers the same groups, and a
    /// document that changes it is a new activation with new pools.
    key_exchange: Policy,
}

pub(crate) struct Trust {
    inputs: Arc<Inputs>,
}

impl Trust {
    /// Every anchor is checked here, expired ones included: exactly one certificate, whose SHA-256 is
    /// the thumbprint the document states. The control plane refuses any other anchor at write time
    /// (`control-plane/src/trust-store.ts`), so a document that fails this is a bug, and it is refused
    /// whole.
    pub fn new(
        anchors: &[WireAnchor],
        system_roots: bool,
        key_exchange: Policy,
    ) -> Result<Self, &'static str> {
        let mut checked = RootCertStore::empty();
        let mut parsed = Vec::with_capacity(anchors.len());
        for anchor in anchors {
            let mut certs = certificates(&anchor.pem)?;
            if certs.len() != 1 || fingerprint(&certs[0]) != anchor.thumbprint {
                return Err("backend CA fingerprint mismatch");
            }
            let cert = certs.remove(0);
            checked
                .add(cert.clone())
                .map_err(|_| "invalid backend CA")?;
            parsed.push((parse_expiry(&anchor.not_after)?, cert));
        }
        Ok(Self {
            inputs: Arc::new(Inputs {
                native: rustls_native_certs::load_native_certs().certs,
                system_roots,
                anchors: parsed,
                key_exchange,
            }),
        })
    }

    pub fn backend(
        &self,
        policy: &TlsPolicy,
        identity: Option<(&WireIdentity, Material)>,
    ) -> Result<SecureBackend, &'static str> {
        let mut identity_expires = None;
        let identity = match identity {
            None => None,
            Some((reference, material)) => {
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
                identity_expires = Some(parse_expiry(&reference.not_after)?);
                Some(Identity { chain, key })
            }
        };
        // Composed now, so a trust set that cannot be built fails the activation rather than the first
        // request through it.
        let epoch = compose(
            &self.inputs,
            policy,
            identity.as_ref(),
            OffsetDateTime::now_utc(),
        )?;
        Ok(SecureBackend {
            inputs: self.inputs.clone(),
            policy: policy.clone(),
            identity,
            identity_expires,
            current: ArcSwap::from_pointee(epoch),
        })
    }
}

struct Identity {
    chain: Vec<CertificateDer<'static>>,
    key: PrivateKeyDer<'static>,
}

/// One composition of the trust set, valid until `until`. The exception and each anchor change the
/// composition at a known instant, so it is rebuilt at that instant and not otherwise.
struct Epoch {
    until: Option<OffsetDateTime>,
    client: SecureClient,
}

/// The relaxation an exception applies once the chain has been checked.
enum Relax {
    /// Skip the name check (`skip-hostname`).
    Chain,
    /// Skip the name check and compare the leaf with this fingerprint (`pin`).
    Pin(String),
    /// Verify nothing (`insecure`).
    Nothing,
}

/// The verifier an exception installs. `verify` never reaches it: it uses rustls' own verifier. For
/// the relaxed modes the inner verifier runs first, over the environment's trust set, and only a name
/// mismatch is forgiven, so a chain that does not verify is refused in every mode but `insecure`.
struct Relaxed {
    inner: Arc<WebPkiServerVerifier>,
    relax: Relax,
}

impl fmt::Debug for Relaxed {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("Relaxed")
    }
}

impl ServerCertVerifier for Relaxed {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        intermediates: &[CertificateDer<'_>],
        server_name: &ServerName<'_>,
        ocsp_response: &[u8],
        now: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        if matches!(self.relax, Relax::Nothing) {
            return Ok(ServerCertVerified::assertion());
        }
        match self.inner.verify_server_cert(
            end_entity,
            intermediates,
            server_name,
            ocsp_response,
            now,
        ) {
            Ok(_) => {}
            // The chain verified; only the name failed to match, and that is what is being relaxed.
            Err(rustls::Error::InvalidCertificate(
                CertificateError::NotValidForName | CertificateError::NotValidForNameContext { .. },
            )) => {}
            Err(error) => return Err(error),
        }
        if let Relax::Pin(expected) = &self.relax
            && fingerprint(end_entity) != *expected
        {
            return Err(rustls::Error::General(
                "the backend certificate does not match the pinned thumbprint".into(),
            ));
        }
        Ok(ServerCertVerified::assertion())
    }

    // The handshake's own signature is checked in every mode, as OpenSSL checks it even with
    // verification off: a peer must hold the key of the certificate it presents.
    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        self.inner.verify_tls12_signature(message, cert, dss)
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        self.inner.verify_tls13_signature(message, cert, dss)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.inner.supported_verify_schemes()
    }
}

/// The client as of `now`. The exception applies only strictly before its `expiresAt`, as the trust store reads
/// `expiresAt <= now` as expired. Anchors that have expired are left out, and insecure connections
/// take none (trust-store spec). With no live anchor the platform roots apply whatever the flag says,
/// which is what an unset `ca` falls back to.
fn compose(
    inputs: &Inputs,
    policy: &TlsPolicy,
    identity: Option<&Identity>,
    now: OffsetDateTime,
) -> Result<Epoch, &'static str> {
    let exception = policy.until.filter(|until| now < *until);
    let verify = Mode::Verify;
    let mode = if exception.is_some() {
        &policy.mode
    } else {
        &verify
    };
    let anchors_apply = *mode != Mode::Insecure;
    let live: Vec<&(OffsetDateTime, CertificateDer<'static>)> = if anchors_apply {
        inputs
            .anchors
            .iter()
            .filter(|(expires, _)| now < *expires)
            .collect()
    } else {
        Vec::new()
    };

    // The composition holds until the exception ends or the first live anchor expires, whichever is
    // sooner.
    let mut until = exception;
    for (expires, _) in &live {
        until = Some(until.map_or(*expires, |current| current.min(*expires)));
    }

    let mut roots = RootCertStore::empty();
    if !anchors_apply || inputs.system_roots || live.is_empty() {
        roots.add_parsable_certificates(inputs.native.iter().cloned());
    }
    for (_, cert) in &live {
        roots
            .add((*cert).clone())
            .map_err(|_| "invalid backend CA")?;
    }
    if roots.is_empty() {
        return Err("no usable backend CA");
    }

    let relax = match mode {
        Mode::Verify => None,
        Mode::SkipHostname => Some(Relax::Chain),
        Mode::Pin(pin) => Some(Relax::Pin(pin.clone())),
        Mode::Insecure => Some(Relax::Nothing),
    };
    let provider = inputs.key_exchange;
    let builder = ClientConfig::builder_with_provider(provider.provider())
        .with_safe_default_protocol_versions()
        .map_err(|_| "invalid TLS protocol configuration")?;
    let builder = match relax {
        None => builder.with_root_certificates(roots),
        Some(relax) => {
            let inner =
                WebPkiServerVerifier::builder_with_provider(Arc::new(roots), provider.provider())
                    .build()
                    .map_err(|_| "invalid backend trust")?;
            builder
                .dangerous()
                .with_custom_certificate_verifier(Arc::new(Relaxed { inner, relax }))
        }
    };
    let config = match identity {
        Some(identity) => builder
            .with_client_auth_cert(identity.chain.clone(), identity.key.clone_key())
            .map_err(|_| "invalid backend client identity")?,
        None => builder.with_no_client_auth(),
    };
    Ok(Epoch {
        until,
        client: secure_client(config),
    })
}

pub(crate) struct SecureBackend {
    inputs: Arc<Inputs>,
    policy: TlsPolicy,
    identity: Option<Identity>,
    /// A client identity past its `notAfter` is not presented: it refuses the pools that present it.
    /// The rule is in rust-gateway-qualification, and it applies per identity.
    identity_expires: Option<OffsetDateTime>,
    /// Read on every request without a lock; replaced only when the composition's instant has passed.
    current: ArcSwap<Epoch>,
}

impl SecureBackend {
    /// `detail` receives what the failure says, in the two words `exchange::Transport` gives: the TLS or
    /// connection error and the cause beneath it. The caller adds the origin for the access line.
    pub async fn request(
        &self,
        req: Request<Body>,
        detail: &mut Option<Transport>,
    ) -> Result<Response<Incoming>, Failure> {
        self.send(req, OffsetDateTime::now_utc(), detail).await
    }

    /// The request as of `now`. The policy is re-read on every request, so a backend stops being
    /// relaxed when its `expiresAt` passes, whether or not a configuration poll has happened since.
    async fn send(
        &self,
        req: Request<Body>,
        now: OffsetDateTime,
        detail: &mut Option<Transport>,
    ) -> Result<Response<Incoming>, Failure> {
        let client = match self.client_at(now) {
            Ok(client) => client,
            Err(reason) => {
                *detail = Some(Transport::words(reason.into()));
                return Err(Failure::Transport);
            }
        };
        client.request(req).await.map_err(|error| {
            *detail = Some(Transport::of(&error));
            Failure::Transport
        })
    }

    fn client_at(&self, now: OffsetDateTime) -> Result<SecureClient, &'static str> {
        if self.identity_expires.is_some_and(|expiry| now >= expiry) {
            return Err("the backend client certificate has expired");
        }
        let current = self.current.load();
        if current.until.is_none_or(|until| now < until) {
            return Ok(current.client.clone());
        }
        let epoch = compose(&self.inputs, &self.policy, self.identity.as_ref(), now)
            .map_err(|_| "the backend TLS configuration could not be composed")?;
        let client = epoch.client.clone();
        self.current.store(Arc::new(epoch));
        Ok(client)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::full;
    use bytes::Bytes;
    use rcgen::{BasicConstraints, CertificateParams, DnType, IsCa, KeyPair, SanType};
    use rustls::{ServerConfig, pki_types::PrivatePkcs8KeyDer};
    use std::net::{IpAddr, Ipv4Addr, SocketAddr};
    use time::Duration;
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::TcpListener,
    };
    use tokio_rustls::TlsAcceptor;

    struct Authority {
        cert: rcgen::Certificate,
        key: KeyPair,
    }

    fn authority(name: &str) -> Authority {
        let key = KeyPair::generate().unwrap();
        let mut params = CertificateParams::new(Vec::new()).unwrap();
        params.distinguished_name.push(DnType::CommonName, name);
        params.is_ca = IsCa::Ca(BasicConstraints::Unconstrained);
        let cert = params.self_signed(&key).unwrap();
        Authority { cert, key }
    }

    /// A leaf issued for `names`, with the key a listener presents and the PEM an identity carries.
    struct Issued {
        chain: Vec<CertificateDer<'static>>,
        key: PrivateKeyDer<'static>,
        fingerprint: String,
        cert_pem: String,
        key_pem: String,
    }

    fn issue(issuer: &Authority, names: Vec<SanType>) -> Issued {
        let key = KeyPair::generate().unwrap();
        let mut params = CertificateParams::new(Vec::new()).unwrap();
        params.subject_alt_names = names;
        let cert = params
            .signed_by(
                &key,
                &rcgen::Issuer::from_ca_cert_der(issuer.cert.der(), &issuer.key).unwrap(),
            )
            .unwrap();
        Issued {
            chain: vec![cert.der().clone()],
            key: PrivateKeyDer::from(PrivatePkcs8KeyDer::from(key.serialize_der())),
            fingerprint: fingerprint(cert.der()),
            cert_pem: cert.pem(),
            key_pem: key.serialize_pem(),
        }
    }

    fn loopback() -> Vec<SanType> {
        vec![SanType::IpAddress(IpAddr::V4(Ipv4Addr::LOCALHOST))]
    }

    /// A name no listener here is ever addressed by, so only a relaxed name check lets it through.
    fn other_name() -> Vec<SanType> {
        vec![SanType::DnsName("other.example".try_into().unwrap())]
    }

    fn anchor(authority: &Authority, expires: OffsetDateTime) -> WireAnchor {
        WireAnchor {
            thumbprint: fingerprint(authority.cert.der()),
            not_after: expires.format(&Rfc3339).unwrap(),
            pem: authority.cert.pem(),
        }
    }

    fn in_hours(hours: i64) -> OffsetDateTime {
        OffsetDateTime::now_utc() + Duration::hours(hours)
    }

    fn policy(mode: &str, pin: Option<&str>, until: Option<OffsetDateTime>) -> TlsPolicy {
        let until = until.map(|at| at.format(&Rfc3339).unwrap());
        TlsPolicy::from_wire(mode, pin, until.as_deref()).unwrap()
    }

    /// A TLS listener on loopback that answers every connection with `200 OK`.
    async fn serve(issued: &Issued) -> SocketAddr {
        serve_with(issued, Policy::HybridPreferred).await
    }

    /// The same, accepting only the groups of `groups`.
    async fn serve_with(issued: &Issued, groups: Policy) -> SocketAddr {
        let config = ServerConfig::builder_with_provider(groups.provider())
            .with_safe_default_protocol_versions()
            .unwrap()
            .with_no_client_auth()
            .with_single_cert(issued.chain.clone(), issued.key.clone_key())
            .unwrap();
        let acceptor = TlsAcceptor::from(Arc::new(config));
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        tokio::spawn(async move {
            while let Ok((socket, _)) = listener.accept().await {
                let acceptor = acceptor.clone();
                tokio::spawn(async move {
                    if let Ok(mut stream) = acceptor.accept(socket).await {
                        let mut buffer = [0u8; 1024];
                        let _ = stream.read(&mut buffer).await;
                        let _ = stream
                            .write_all(b"HTTP/1.1 200 OK\r\ncontent-length: 0\r\nconnection: close\r\n\r\n")
                            .await;
                        let _ = stream.shutdown().await;
                    }
                });
            }
        });
        address
    }

    /// One request to the listener as of `now`. `Some(status)` when the connection was made and
    /// answered; `None` when the gateway refused to make it.
    async fn get_at(
        backend: &SecureBackend,
        address: SocketAddr,
        now: OffsetDateTime,
    ) -> Option<u16> {
        let request = Request::builder()
            .uri(format!("https://127.0.0.1:{}/", address.port()))
            .body(full(Bytes::new()))
            .unwrap();
        backend
            .send(request, now, &mut None)
            .await
            .ok()
            .map(|response| response.status().as_u16())
    }

    #[tokio::test]
    async fn verify_accepts_a_chain_to_an_anchor_and_refuses_any_other() {
        let ca = authority("trusted");
        let other = authority("untrusted");
        let trust =
            Trust::new(&[anchor(&ca, in_hours(24))], false, Policy::HybridPreferred).unwrap();
        let backend = trust.backend(&policy("verify", None, None), None).unwrap();
        let now = OffsetDateTime::now_utc();

        let trusted = serve(&issue(&ca, loopback())).await;
        assert_eq!(get_at(&backend, trusted, now).await, Some(200));

        let untrusted = serve(&issue(&other, loopback())).await;
        assert_eq!(get_at(&backend, untrusted, now).await, None);
    }

    #[tokio::test]
    async fn origin_pools_offer_the_groups_of_the_document_they_were_compiled_from() {
        // The document's `tlsKeyExchange` reaches every pool of its activation through `Trust`; the
        // next document compiles new pools (rust-gateway-qualification, "Origin and control-plane
        // connections use the key-exchange policy").
        let ca = authority("trusted");
        let classical_origin = serve_with(&issue(&ca, loopback()), Policy::Classical).await;
        let now = OffsetDateTime::now_utc();
        let pool = |groups: Policy| {
            Trust::new(&[anchor(&ca, in_hours(24))], false, groups)
                .unwrap()
                .backend(&policy("verify", None, None), None)
                .unwrap()
        };
        assert_eq!(
            get_at(&pool(Policy::HybridPreferred), classical_origin, now).await,
            Some(200)
        );
        assert_eq!(
            get_at(&pool(Policy::Classical), classical_origin, now).await,
            Some(200)
        );
        // No downgrade: an origin without ML-KEM is not reached under hybrid-only.
        assert_eq!(
            get_at(&pool(Policy::HybridOnly), classical_origin, now).await,
            None
        );
    }

    #[tokio::test]
    async fn verify_checks_the_name() {
        let ca = authority("trusted");
        let trust =
            Trust::new(&[anchor(&ca, in_hours(24))], false, Policy::HybridPreferred).unwrap();
        let backend = trust.backend(&policy("verify", None, None), None).unwrap();
        let address = serve(&issue(&ca, other_name())).await;
        assert_eq!(
            get_at(&backend, address, OffsetDateTime::now_utc()).await,
            None
        );
    }

    #[tokio::test]
    async fn skip_hostname_forgives_the_name_but_not_the_chain() {
        let ca = authority("trusted");
        let other = authority("untrusted");
        let trust =
            Trust::new(&[anchor(&ca, in_hours(24))], false, Policy::HybridPreferred).unwrap();
        let backend = trust
            .backend(&policy("skip-hostname", None, Some(in_hours(1))), None)
            .unwrap();
        let now = OffsetDateTime::now_utc();

        assert_eq!(
            get_at(&backend, serve(&issue(&ca, other_name())).await, now).await,
            Some(200)
        );
        assert_eq!(
            get_at(&backend, serve(&issue(&other, other_name())).await, now).await,
            None
        );
    }

    #[tokio::test]
    async fn pin_accepts_exactly_the_pinned_leaf_once_the_chain_verifies() {
        let ca = authority("trusted");
        let other = authority("untrusted");
        let trust =
            Trust::new(&[anchor(&ca, in_hours(24))], false, Policy::HybridPreferred).unwrap();
        let now = OffsetDateTime::now_utc();
        let issued = issue(&ca, other_name());
        let address = serve(&issued).await;

        // The form: colons between the byte pairs, in lower case.
        let colons = issued
            .fingerprint
            .as_bytes()
            .chunks(2)
            .map(|pair| std::str::from_utf8(pair).unwrap())
            .collect::<Vec<_>>()
            .join(":")
            .to_ascii_lowercase();
        let pinned = trust
            .backend(
                &policy("pin", Some(colons.as_str()), Some(in_hours(1))),
                None,
            )
            .unwrap();
        assert_eq!(get_at(&pinned, address, now).await, Some(200));

        let wrong_pin = "AB".repeat(32);
        let wrong = trust
            .backend(
                &policy("pin", Some(wrong_pin.as_str()), Some(in_hours(1))),
                None,
            )
            .unwrap();
        assert_eq!(get_at(&wrong, address, now).await, None);

        // A pin is not a way round the chain: a leaf from an untrusted issuer is refused even when
        // its fingerprint is the pinned one.
        let untrusted = issue(&other, loopback());
        let address = serve(&untrusted).await;
        let pinned_untrusted = trust
            .backend(
                &policy(
                    "pin",
                    Some(untrusted.fingerprint.as_str()),
                    Some(in_hours(1)),
                ),
                None,
            )
            .unwrap();
        assert_eq!(get_at(&pinned_untrusted, address, now).await, None);
    }

    #[tokio::test]
    async fn insecure_accepts_any_chain_and_name_while_the_exception_lasts() {
        let ca = authority("trusted");
        let other = authority("untrusted");
        let trust =
            Trust::new(&[anchor(&ca, in_hours(24))], false, Policy::HybridPreferred).unwrap();
        let until = in_hours(1);
        let backend = trust
            .backend(&policy("insecure", None, Some(until)), None)
            .unwrap();
        let address = serve(&issue(&other, other_name())).await;

        assert_eq!(
            get_at(&backend, address, OffsetDateTime::now_utc()).await,
            Some(200)
        );
        // Past expiresAt the same backend verifies again, and this chain is refused.
        assert_eq!(
            get_at(&backend, address, until + Duration::seconds(1)).await,
            None
        );
    }

    #[tokio::test]
    async fn an_exception_stops_at_expires_at_without_a_new_document() {
        let ca = authority("trusted");
        let trust =
            Trust::new(&[anchor(&ca, in_hours(24))], false, Policy::HybridPreferred).unwrap();
        let until = in_hours(2);
        // Trusted chain, wrong name: only the exception lets it through.
        let issued = issue(&ca, other_name());
        let address = serve(&issued).await;
        let backend = trust
            .backend(&policy("skip-hostname", None, Some(until)), None)
            .unwrap();

        assert_eq!(
            get_at(&backend, address, until - Duration::seconds(1)).await,
            Some(200)
        );
        assert_eq!(get_at(&backend, address, until).await, None);
    }

    #[tokio::test]
    async fn an_expired_anchor_leaves_the_trust_set_and_the_others_stay() {
        let early = authority("expires-first");
        let late = authority("expires-last");
        let trust = Trust::new(
            &[anchor(&early, in_hours(1)), anchor(&late, in_hours(3))],
            false,
            Policy::HybridPreferred,
        )
        .unwrap();
        let backend = trust.backend(&policy("verify", None, None), None).unwrap();
        let late_address = serve(&issue(&late, loopback())).await;
        let early_address = serve(&issue(&early, loopback())).await;

        let now = OffsetDateTime::now_utc();
        assert_eq!(get_at(&backend, late_address, now).await, Some(200));
        assert_eq!(get_at(&backend, early_address, now).await, Some(200));

        // Past the first anchor's notAfter: the chain it issued is refused, and the chain of the
        // anchor still live keeps verifying. Before this fix every request failed here.
        let after = in_hours(1) + Duration::seconds(1);
        assert_eq!(get_at(&backend, late_address, after).await, Some(200));
        assert_eq!(get_at(&backend, early_address, after).await, None);
    }

    #[tokio::test]
    async fn a_client_identity_is_presented_in_every_mode_and_refuses_only_its_own_pool() {
        let ca = authority("trusted");
        let trust =
            Trust::new(&[anchor(&ca, in_hours(24))], false, Policy::HybridPreferred).unwrap();
        let address = serve(&issue(&ca, loopback())).await;
        let client = authority("client");
        let identity = issue(&client, other_name());
        let now = OffsetDateTime::now_utc();

        let material = |issued: &Issued| Material {
            id: "cert-1".into(),
            thumbprint: issued.fingerprint.clone(),
            cert_pem: issued.cert_pem.clone(),
            key_pem: issued.key_pem.clone(),
            chain_pem: None,
        };
        let reference = |expires: OffsetDateTime| WireIdentity {
            id: "cert-1".into(),
            thumbprint: identity.fingerprint.clone(),
            not_after: expires.format(&Rfc3339).unwrap(),
        };

        for (mode, until) in [
            ("verify", None),
            ("skip-hostname", Some(in_hours(1))),
            ("insecure", Some(in_hours(1))),
        ] {
            let backend = trust
                .backend(
                    &policy(mode, None, until),
                    Some((&reference(in_hours(24)), material(&identity))),
                )
                .unwrap();
            let answer = get_at(&backend, address, now).await;
            assert!(answer.is_some(), "{mode} with an identity should connect");
        }

        // An identity past its own notAfter refuses the pool that presents it, and only that pool.
        let presenting = trust
            .backend(
                &policy("verify", None, None),
                Some((&reference(in_hours(-1)), material(&identity))),
            )
            .unwrap();
        assert_eq!(get_at(&presenting, address, now).await, None);
        let plain = trust.backend(&policy("verify", None, None), None).unwrap();
        assert_eq!(get_at(&plain, address, now).await, Some(200));
    }

    #[test]
    fn an_anchor_must_be_exactly_one_certificate_with_its_thumbprint() {
        let ca = authority("trusted");
        let other = authority("other");
        let mut two = anchor(&ca, in_hours(24));
        two.pem = format!("{}{}", ca.cert.pem(), other.cert.pem());
        assert!(matches!(
            Trust::new(&[two], true, Policy::HybridPreferred),
            Err("backend CA fingerprint mismatch")
        ));

        let mut wrong = anchor(&ca, in_hours(24));
        wrong.thumbprint = fingerprint(other.cert.der());
        assert!(matches!(
            Trust::new(&[wrong], true, Policy::HybridPreferred),
            Err("backend CA fingerprint mismatch")
        ));
    }

    #[test]
    fn a_tls_policy_is_refused_unless_it_states_what_it_relaxes_and_until_when() {
        let until = Some("2099-01-01T00:00:00Z");
        assert!(TlsPolicy::from_wire("verify", None, None).is_ok());
        // An expiry is ignored on a policy that verifies anything.
        assert_eq!(
            TlsPolicy::from_wire("verify", None, until).unwrap(),
            TlsPolicy::from_wire("verify", None, None).unwrap()
        );
        assert!(TlsPolicy::from_wire("skip-hostname", None, until).is_ok());
        assert!(TlsPolicy::from_wire("insecure", None, until).is_ok());
        assert!(TlsPolicy::from_wire("skip-hostname", None, None).is_err());
        assert!(TlsPolicy::from_wire("insecure", None, Some("not a date")).is_err());
        assert!(TlsPolicy::from_wire("unknown", None, until).is_err());
        assert!(TlsPolicy::from_wire("pin", None, until).is_err());
        assert!(TlsPolicy::from_wire("pin", Some("AA:BB"), until).is_err());
        let pin = "aa:".repeat(31) + "aa";
        assert!(TlsPolicy::from_wire("pin", Some(pin.as_str()), until).is_ok());
    }

    #[test]
    fn the_platform_roots_are_on_unless_the_setting_is_zero() {
        assert!(system_roots_from(None));
        assert!(system_roots_from(Some(OsStr::new("1"))));
        assert!(system_roots_from(Some(OsStr::new(""))));
        assert!(!system_roots_from(Some(OsStr::new("0"))));
    }
}
