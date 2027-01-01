use crate::{BoxError, key_exchange::Policy, proxy_protocol};
use rustls::{
    RootCertStore, ServerConfig, ServerConnection,
    crypto::CryptoProvider,
    pki_types::{CertificateDer, PrivateKeyDer},
    server::WebPkiClientVerifier,
};
use std::{env, ffi::OsStr, fs::File, io::BufReader, net::IpAddr, sync::Arc};
use tokio::io::{AsyncRead, AsyncWrite};
use tokio_rustls::{TlsAcceptor, server::TlsStream};
use x509_parser::{
    certificate::X509Certificate,
    extensions::GeneralName,
    x509::{AttributeTypeAndValue, X509Name},
};

/// Request extension set on every request that arrived over direct TLS. The string is the
/// key-exchange group the handshake used, as `key_exchange::label` names it.
#[derive(Clone, Copy)]
pub struct DirectTls(pub &'static str);

/// What the listener asks of a client certificate at the handshake. `Required` refuses a
/// connection without one. `Optional` accepts it, and a certificate that is presented must still
/// chain to the configured CA: an untrusted one fails the handshake in either mode.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ClientCertMode {
    Required,
    Optional,
}

/// The direct-TLS listener's acceptors, one per key-exchange policy, all over the same certificate
/// and client-certificate verifier. Built together at startup so that a document changing
/// `tlsKeyExchange` changes which one the next handshake uses and nothing else: there is no
/// configuration to build at activation, so the setting can never be why a document is refused.
#[derive(Clone)]
pub struct Acceptors([TlsAcceptor; 3]);

impl Acceptors {
    pub fn new(
        chain: Vec<CertificateDer<'static>>,
        key: PrivateKeyDer<'static>,
        client: Option<(RootCertStore, ClientCertMode)>,
    ) -> Result<Self, BoxError> {
        let build = |policy: Policy| -> Result<TlsAcceptor, BoxError> {
            let config = server_config(
                policy.provider(),
                chain.clone(),
                key.clone_key(),
                client.clone(),
            )?;
            Ok(Arc::new(config).into())
        };
        let [first, second, third] = Policy::ALL;
        Ok(Self([build(first)?, build(second)?, build(third)?]))
    }

    /// The whole handshake of a connection starting now under `policy`. The caller bounds its time.
    pub async fn accept<IO>(&self, policy: Policy, io: IO) -> std::io::Result<TlsStream<IO>>
    where
        IO: AsyncRead + AsyncWrite + Unpin,
    {
        self.0[policy.index()].accept(io).await
    }
}

/// Whether this gateway terminates TLS itself, for the health check: the variable `from_env` reads, no file opened.
pub fn configured() -> bool {
    env::var_os("DP_TLS_CERT_FILE").is_some()
}

/// Whether the listener refuses a connection without a client certificate. As `configured`, it opens nothing.
pub fn requires_client_certificate() -> Result<bool, BoxError> {
    let client_ca = env::var_os("DP_TLS_CLIENT_CA_FILE").is_some();
    let mode = client_cert_mode(env::var_os("DP_TLS_CLIENT_CERT").as_deref(), client_ca)?;
    Ok(client_ca && mode == ClientCertMode::Required)
}

pub fn from_env() -> Result<Option<Acceptors>, BoxError> {
    let cert = env::var_os("DP_TLS_CERT_FILE");
    let key = env::var_os("DP_TLS_KEY_FILE");
    let client_ca = env::var_os("DP_TLS_CLIENT_CA_FILE");
    let mode = client_cert_mode(
        env::var_os("DP_TLS_CLIENT_CERT").as_deref(),
        client_ca.is_some(),
    )?;
    let (cert, key) = match (cert, key) {
        (None, None) if client_ca.is_none() => return Ok(None),
        (Some(cert), Some(key)) => (cert, key),
        _ => return Err("DP_TLS_CERT_FILE and DP_TLS_KEY_FILE must be set together".into()),
    };
    let client_roots = match client_ca {
        Some(client_ca) => {
            let mut roots = RootCertStore::empty();
            for root in rustls_pemfile::certs(&mut BufReader::new(File::open(client_ca)?)) {
                roots.add(root?)?;
            }
            Some((roots, mode))
        }
        None => None,
    };
    let chain = rustls_pemfile::certs(&mut BufReader::new(File::open(cert)?))
        .collect::<Result<Vec<_>, _>>()?;
    let key = rustls_pemfile::private_key(&mut BufReader::new(File::open(key)?))?
        .ok_or("DP_TLS_KEY_FILE contains no private key")?;
    Ok(Some(Acceptors::new(chain, key, client_roots)?))
}

/// Reads `DP_TLS_CLIENT_CERT`. Unset means `required`, the behaviour before the variable existed.
/// The variable only means something with a client CA, so setting it without one refuses startup
/// rather than being ignored.
fn client_cert_mode(value: Option<&OsStr>, client_ca: bool) -> Result<ClientCertMode, BoxError> {
    let mode = match value.map(OsStr::to_str) {
        None | Some(Some("required")) => ClientCertMode::Required,
        Some(Some("optional")) => ClientCertMode::Optional,
        Some(_) => return Err("DP_TLS_CLIENT_CERT must be required or optional".into()),
    };
    if value.is_some() && !client_ca {
        return Err("DP_TLS_CLIENT_CERT requires DP_TLS_CLIENT_CA_FILE".into());
    }
    Ok(mode)
}

/// The ingress configuration: TLS 1.3 only, the provider's key-exchange groups, and an optional
/// client-certificate verifier that uses the same provider.
fn server_config(
    provider: Arc<CryptoProvider>,
    chain: Vec<CertificateDer<'static>>,
    key: PrivateKeyDer<'static>,
    client: Option<(RootCertStore, ClientCertMode)>,
) -> Result<ServerConfig, BoxError> {
    let builder = ServerConfig::builder_with_provider(provider.clone())
        .with_protocol_versions(&[&rustls::version::TLS13])?;
    let builder = if let Some((roots, mode)) = client {
        let verifier = WebPkiClientVerifier::builder_with_provider(Arc::new(roots), provider);
        let verifier = match mode {
            ClientCertMode::Required => verifier,
            ClientCertMode::Optional => verifier.allow_unauthenticated(),
        };
        builder.with_client_cert_verifier(verifier.build()?)
    } else {
        builder.with_no_client_auth()
    };
    let mut tls = builder.with_single_cert(chain, key)?;
    tls.alpn_protocols = vec![b"h2".to_vec(), b"http/1.1".to_vec()];
    Ok(tls)
}

/// The certificate a completed direct-TLS handshake verified, in the shape a PROXY protocol
/// header carries it, so `Proxied::rewrite` asserts it exactly as it asserts a front's.
pub fn presented_certificate(connection: &ServerConnection) -> proxy_protocol::Header {
    certificate_header(
        connection
            .peer_certificates()
            .and_then(<[CertificateDer<'_>]>::first)
            .map(|leaf| leaf.as_ref()),
    )
}

/// The header for one end-entity certificate, or for none. A certificate whose subject cannot be
/// rendered is not asserted at all, so the `auth.mtls` check fails closed on it.
fn certificate_header(leaf: Option<&[u8]>) -> proxy_protocol::Header {
    match leaf.and_then(certificate_fields) {
        Some(certificate) => proxy_protocol::Header {
            tls: true,
            verified: true,
            certificate,
            ..Default::default()
        },
        None => proxy_protocol::Header {
            tls: true,
            ..Default::default()
        },
    }
}

/// Subject DN, issuer DN, fingerprint and SANs of one DER certificate, in the order
/// `proxy_protocol::Header::certificate` holds them. The fingerprint is the upper-case hex
/// SHA-256 the control plane uses for every thumbprint, so a template's `cert.thumbprint` reads
/// the same whichever front verified the certificate.
fn certificate_fields(der: &[u8]) -> Option<[Option<String>; 4]> {
    let (_, certificate) = x509_parser::parse_x509_certificate(der).ok()?;
    let subject = distinguished_name(certificate.subject());
    if subject.is_empty() {
        return None;
    }
    let issuer = distinguished_name(certificate.issuer());
    let fingerprint = format!("{:X}", crate::digest::sha256(der));
    Some([
        Some(subject),
        (!issuer.is_empty()).then_some(issuer),
        Some(fingerprint),
        subject_alternatives(&certificate),
    ])
}

/// Renders a name the way NGINX's `$ssl_client_s_dn` does: OpenSSL's RFC 2253 form. The most
/// specific RDN comes first, RDNs are joined with `,`, attributes within one RDN with `+`, and
/// each attribute is written with the short name OpenSSL prints for it. A value is escaped as
/// RFC 2253 section 2.4 asks, and every byte outside printable ASCII is written as `\XX`. A value
/// that is not a string type is written as `#` and the hex of its content octets; OpenSSL writes
/// the hex of the whole TLV there, but no certificate issued to a person carries such a value.
fn distinguished_name(name: &X509Name<'_>) -> String {
    let rdns: Vec<_> = name.iter_rdn().collect();
    rdns.iter()
        .rev()
        .map(|rdn| rdn.iter().map(attribute).collect::<Vec<_>>().join("+"))
        .collect::<Vec<_>>()
        .join(",")
}

fn attribute(attribute: &AttributeTypeAndValue<'_>) -> String {
    let oid = attribute.attr_type().to_id_string();
    let value = match attribute.as_str() {
        Ok(text) => escape(text),
        Err(_) => {
            let hex: String = attribute
                .attr_value()
                .data
                .iter()
                .map(|byte| format!("{byte:02X}"))
                .collect();
            format!("#{hex}")
        }
    };
    format!("{}={value}", short_name(&oid))
}

/// The short names OpenSSL prints for the attributes a directory usually holds. Any other
/// attribute keeps its dotted object identifier, as OpenSSL prints an unnamed one.
fn short_name(oid: &str) -> &str {
    match oid {
        "2.5.4.3" => "CN",
        "2.5.4.4" => "SN",
        "2.5.4.5" => "serialNumber",
        "2.5.4.6" => "C",
        "2.5.4.7" => "L",
        "2.5.4.8" => "ST",
        "2.5.4.9" => "street",
        "2.5.4.10" => "O",
        "2.5.4.11" => "OU",
        "2.5.4.12" => "title",
        "2.5.4.42" => "GN",
        "2.5.4.46" => "dnQualifier",
        "2.5.4.65" => "pseudonym",
        "0.9.2342.19200300.100.1.1" => "UID",
        "0.9.2342.19200300.100.1.25" => "DC",
        "1.2.840.113549.1.9.1" => "emailAddress",
        other => other,
    }
}

/// RFC 2253 section 2.4: `,` `+` `"` `\` `<` `>` `;` are backslash-escaped, as is a leading `#` or
/// space and a trailing space. Control characters and every non-ASCII byte are written as `\XX`,
/// as OpenSSL's RFC 2253 flags write them.
fn escape(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for (index, ch) in value.char_indices() {
        let leading = index == 0 && matches!(ch, '#' | ' ');
        let trailing = index + ch.len_utf8() == value.len() && ch == ' ';
        if leading || trailing || matches!(ch, ',' | '+' | '"' | '\\' | '<' | '>' | ';') {
            out.push('\\');
            out.push(ch);
        } else if ch.is_ascii() && !ch.is_ascii_control() {
            out.push(ch);
        } else {
            let mut buffer = [0; 4];
            for byte in ch.encode_utf8(&mut buffer).bytes() {
                out.push_str(&format!("\\{byte:02X}"));
            }
        }
    }
    out
}

/// The SANs as the comma-separated list `x-client-cert-san` carries: DNS names, rfc822 names,
/// URIs and IP addresses in certificate order. An entry containing a comma cannot be represented
/// in that list and is left out, so a constraint on it fails closed.
fn subject_alternatives(certificate: &X509Certificate<'_>) -> Option<String> {
    let extension = certificate.subject_alternative_name().ok().flatten()?;
    let names: Vec<String> = extension
        .value
        .general_names
        .iter()
        .filter_map(|name| match name {
            GeneralName::DNSName(name) | GeneralName::RFC822Name(name) | GeneralName::URI(name) => {
                Some((*name).to_owned())
            }
            GeneralName::IPAddress(bytes) => match bytes.len() {
                4 => <[u8; 4]>::try_from(*bytes)
                    .ok()
                    .map(|octets| IpAddr::from(octets).to_string()),
                16 => <[u8; 16]>::try_from(*bytes)
                    .ok()
                    .map(|octets| IpAddr::from(octets).to_string()),
                _ => None,
            },
            _ => None,
        })
        .filter(|name| !name.contains(','))
        .collect();
    (!names.is_empty()).then(|| names.join(","))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::{Control, ControlClient};
    use crate::{
        Gateway, Http2Windows, IngressPeer, IngressProtocol, Proxied, backend_tls, client,
        client_mtls::{CertificateHeaders, ClientMtls},
        serve_peer,
    };
    use hyper::{HeaderMap, header::HeaderValue};
    use rcgen::{BasicConstraints, CertificateParams, DistinguishedName, DnType, IsCa, KeyPair};
    use rustls::{
        NamedGroup,
        pki_types::{PrivatePkcs8KeyDer, ServerName},
    };
    use std::net::SocketAddr;
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::{TcpListener, TcpStream},
        sync::watch,
    };
    use tokio_rustls::{TlsAcceptor, TlsConnector};

    /// A self-signed certificate for `localhost`, and a root store that trusts it.
    fn identity() -> (
        Vec<CertificateDer<'static>>,
        PrivateKeyDer<'static>,
        RootCertStore,
    ) {
        let rcgen::CertifiedKey { cert, signing_key } =
            rcgen::generate_simple_self_signed(vec!["localhost".into()]).unwrap();
        let key = PrivateKeyDer::from(PrivatePkcs8KeyDer::from(signing_key.serialize_der()));
        let mut roots = RootCertStore::empty();
        roots.add(cert.der().clone()).unwrap();
        (vec![cert.der().clone()], key, roots)
    }

    fn client_config(policy: Policy, roots: RootCertStore) -> rustls::ClientConfig {
        backend_tls::tls_builder(roots, policy)
            .unwrap()
            .with_no_client_auth()
    }

    /// A client that presents `identity`, or none, and trusts the server's `roots`.
    fn client_with(
        roots: RootCertStore,
        identity: Option<(Vec<CertificateDer<'static>>, PrivateKeyDer<'static>)>,
    ) -> rustls::ClientConfig {
        let builder = backend_tls::tls_builder(roots, Policy::HybridPreferred).unwrap();
        match identity {
            Some((chain, key)) => builder.with_client_auth_cert(chain, key).unwrap(),
            None => builder.with_no_client_auth(),
        }
    }

    /// One TLS 1.3 handshake over loopback. Returns the group the client negotiated, or the
    /// handshake error the client saw.
    async fn handshake(
        server: ServerConfig,
        client: rustls::ClientConfig,
    ) -> Result<Option<NamedGroup>, String> {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let acceptor = TlsAcceptor::from(Arc::new(server));
        let server_task = tokio::spawn(async move {
            let (socket, _) = listener.accept().await.unwrap();
            // The client's outcome is what the caller asserts; the server's error is expected
            // when the client refuses the policy.
            let _ = acceptor.accept(socket).await;
        });
        let socket = TcpStream::connect(address).await.unwrap();
        let name = ServerName::try_from("localhost").unwrap();
        let result = TlsConnector::from(Arc::new(client))
            .connect(name, socket)
            .await;
        server_task.await.unwrap();
        result
            .map(|stream| {
                stream
                    .get_ref()
                    .1
                    .negotiated_key_exchange_group()
                    .map(|group| group.name())
            })
            .map_err(|error| error.to_string())
    }

    /// A certificate authority that issues client certificates.
    struct Authority {
        cert: rcgen::Certificate,
        key: KeyPair,
        roots: RootCertStore,
    }

    fn authority(name: &str) -> Authority {
        let key = KeyPair::generate().unwrap();
        let mut params = CertificateParams::new(Vec::new()).unwrap();
        params.distinguished_name.push(DnType::CommonName, name);
        params.is_ca = IsCa::Ca(BasicConstraints::Unconstrained);
        let cert = params.self_signed(&key).unwrap();
        let mut roots = RootCertStore::empty();
        roots.add(cert.der().clone()).unwrap();
        Authority { cert, key, roots }
    }

    /// A client certificate the authority signs for `alice.example`. The subject is pushed in
    /// the order given, which is the order the DER encodes it.
    fn client_identity(
        authority: &Authority,
        subject: &[(DnType, &str)],
    ) -> (Vec<CertificateDer<'static>>, PrivateKeyDer<'static>) {
        let key = KeyPair::generate().unwrap();
        let mut params = CertificateParams::new(vec!["alice.example".into()]).unwrap();
        params.distinguished_name = DistinguishedName::new();
        for (kind, value) in subject {
            params.distinguished_name.push(kind.clone(), *value);
        }
        let cert = params
            .signed_by(
                &key,
                &rcgen::Issuer::from_ca_cert_der(authority.cert.der(), &authority.key).unwrap(),
            )
            .unwrap();
        (
            vec![cert.der().clone()],
            PrivateKeyDer::from(PrivatePkcs8KeyDer::from(key.serialize_der())),
        )
    }

    fn sha256_upper(der: &[u8]) -> String {
        format!("{:X}", crate::digest::sha256(der))
    }

    /// A listener that asks for client certificates from `authority`, and the roots a client
    /// needs to trust that listener's own certificate.
    fn server_with_ca(
        authority: &Authority,
        mode: ClientCertMode,
    ) -> (ServerConfig, RootCertStore) {
        let (chain, key, roots) = identity();
        let server = server_config(
            Policy::HybridPreferred.provider(),
            chain,
            key,
            Some((authority.roots.clone(), mode)),
        )
        .unwrap();
        (server, roots)
    }

    /// One TLS handshake over loopback, accepted the way `serve` accepts one. The server side
    /// returns the certificate `presented_certificate` reads from the completed connection, or
    /// the error that refused it. A refusal the client only learns of afterwards (the TLS 1.3
    /// client-certificate alert) is reached by writing a byte and reading back, so both sides
    /// have settled before the outcome is returned.
    async fn direct(
        server: ServerConfig,
        client: rustls::ClientConfig,
    ) -> Result<proxy_protocol::Header, String> {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let acceptor = TlsAcceptor::from(Arc::new(server));
        let server_task = tokio::spawn(async move {
            let (socket, _) = listener.accept().await.unwrap();
            let stream = acceptor
                .accept(socket)
                .await
                .map_err(|error| error.to_string())?;
            Ok::<_, String>(presented_certificate(stream.get_ref().1))
        });
        let socket = TcpStream::connect(address).await.unwrap();
        let name = ServerName::try_from("localhost").unwrap();
        let client_result = match TlsConnector::from(Arc::new(client))
            .connect(name, socket)
            .await
        {
            Ok(mut stream) => {
                let _ = stream.write_all(b"x").await;
                let _ = stream.read(&mut [0; 1]).await;
                Ok(())
            }
            Err(error) => Err(error.to_string()),
        };
        match (client_result, server_task.await.unwrap()) {
            (Err(error), _) | (_, Err(error)) => Err(error),
            (Ok(()), Ok(header)) => Ok(header),
        }
    }

    #[tokio::test]
    async fn default_policy_negotiates_the_hybrid_group() {
        let (chain, key, roots) = identity();
        let server = server_config(Policy::HybridPreferred.provider(), chain, key, None).unwrap();
        let client = client_config(Policy::HybridPreferred, roots);
        assert_eq!(
            handshake(server, client).await,
            Ok(Some(NamedGroup::X25519MLKEM768))
        );
    }

    #[tokio::test]
    async fn classical_server_negotiates_p384_with_a_hybrid_capable_client() {
        let (chain, key, roots) = identity();
        let server = server_config(Policy::Classical.provider(), chain, key, None).unwrap();
        let client = client_config(Policy::HybridPreferred, roots);
        assert_eq!(
            handshake(server, client).await,
            Ok(Some(NamedGroup::secp384r1))
        );
    }

    #[tokio::test]
    async fn hybrid_only_server_refuses_a_classical_client() {
        let (chain, key, roots) = identity();
        let server = server_config(Policy::HybridOnly.provider(), chain, key, None).unwrap();
        let client = client_config(Policy::Classical, roots);
        assert!(handshake(server, client).await.is_err());
    }

    #[tokio::test]
    async fn hybrid_only_server_accepts_a_hybrid_client() {
        let (chain, key, roots) = identity();
        let server = server_config(Policy::HybridOnly.provider(), chain, key, None).unwrap();
        let client = client_config(Policy::HybridOnly, roots);
        assert_eq!(
            handshake(server, client).await,
            Ok(Some(NamedGroup::X25519MLKEM768))
        );
    }

    /// One handshake as the listener runs it; the client's group or error.
    async fn handshake_with(
        acceptors: &Acceptors,
        policy: Policy,
        client: rustls::ClientConfig,
    ) -> Result<Option<NamedGroup>, String> {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let acceptors = acceptors.clone();
        let server_task = tokio::spawn(async move {
            let (socket, _) = listener.accept().await.unwrap();
            let _ = acceptors.accept(policy, socket).await;
        });
        let socket = TcpStream::connect(address).await.unwrap();
        let result = TlsConnector::from(Arc::new(client))
            .connect(ServerName::try_from("localhost").unwrap(), socket)
            .await;
        server_task.await.unwrap();
        result
            .map(|stream| {
                stream
                    .get_ref()
                    .1
                    .negotiated_key_exchange_group()
                    .map(|group| group.name())
            })
            .map_err(|error| error.to_string())
    }

    #[tokio::test]
    async fn the_listener_holds_an_acceptor_for_every_policy_over_one_certificate() {
        // What a `tlsKeyExchange` change does at activation: the next handshake takes another of
        // these, and nothing is built (gateway-qualification, "The ingress policy changes
        // without a restart").
        let (chain, key, roots) = identity();
        let acceptors = Acceptors::new(chain, key, None).unwrap();
        let classical = || client_config(Policy::Classical, roots.clone());
        let hybrid = || client_config(Policy::HybridPreferred, roots.clone());
        assert_eq!(
            handshake_with(&acceptors, Policy::HybridPreferred, hybrid()).await,
            Ok(Some(NamedGroup::X25519MLKEM768))
        );
        assert_eq!(
            handshake_with(&acceptors, Policy::HybridPreferred, classical()).await,
            Ok(Some(NamedGroup::secp384r1))
        );
        assert!(
            handshake_with(&acceptors, Policy::HybridOnly, classical())
                .await
                .is_err()
        );
        assert_eq!(
            handshake_with(&acceptors, Policy::HybridOnly, hybrid()).await,
            Ok(Some(NamedGroup::X25519MLKEM768))
        );
        assert_eq!(
            handshake_with(&acceptors, Policy::Classical, hybrid()).await,
            Ok(Some(NamedGroup::secp384r1))
        );
    }

    #[tokio::test]
    async fn the_hybrid_comes_before_p384_and_nothing_else_is_taken() {
        let (chain, key, roots) = identity();
        let acceptors = Acceptors::new(chain, key, None).unwrap();
        let offering = |groups: Vec<&'static dyn rustls::crypto::SupportedKxGroup>| {
            let mut provider = rustls::crypto::aws_lc_rs::default_provider();
            provider.kx_groups = groups;
            rustls::ClientConfig::builder_with_provider(Arc::new(provider))
                .with_protocol_versions(&[&rustls::version::TLS13])
                .unwrap()
                .with_root_certificates(roots.clone())
                .with_no_client_auth()
        };
        use rustls::crypto::aws_lc_rs::kx_group::{SECP256R1, SECP384R1, X25519, X25519MLKEM768};
        for (policy, groups, expected) in [
            // What OpenSSL 3.0 and Java offer: P-384, after a retry.
            (
                Policy::HybridPreferred,
                vec![X25519, SECP256R1, SECP384R1],
                NamedGroup::secp384r1,
            ),
            // Whatever the client puts first.
            (
                Policy::HybridPreferred,
                vec![SECP384R1, X25519MLKEM768],
                NamedGroup::X25519MLKEM768,
            ),
            (
                Policy::Classical,
                vec![X25519MLKEM768, SECP384R1],
                NamedGroup::secp384r1,
            ),
        ] {
            assert_eq!(
                handshake_with(&acceptors, policy, offering(groups)).await,
                Ok(Some(expected)),
                "{policy:?}"
            );
        }
        for (policy, groups) in [
            (Policy::HybridOnly, vec![SECP384R1]),
            (Policy::HybridPreferred, vec![X25519, SECP256R1]),
            (Policy::Classical, vec![X25519, SECP256R1]),
        ] {
            let refused = handshake_with(&acceptors, policy, offering(groups));
            assert!(refused.await.is_err(), "{policy:?}");
        }
    }

    #[tokio::test]
    async fn backend_leg_offers_the_policy_group_against_a_hybrid_origin() {
        // One certificate for both origins, so the client's trust store is the same in each case.
        let (chain, key, roots) = identity();
        let origin = server_config(
            Policy::HybridPreferred.provider(),
            chain.clone(),
            key.clone_key(),
            None,
        )
        .unwrap();
        assert_eq!(
            handshake(
                origin,
                client_config(Policy::HybridPreferred, roots.clone())
            )
            .await,
            Ok(Some(NamedGroup::X25519MLKEM768))
        );
        let classical_origin =
            server_config(Policy::Classical.provider(), chain, key, None).unwrap();
        assert!(
            handshake(classical_origin, client_config(Policy::HybridOnly, roots))
                .await
                .is_err()
        );
    }

    #[tokio::test]
    async fn optional_listener_accepts_a_connection_without_a_certificate() {
        let ca = authority("Test CA");
        let (server, roots) = server_with_ca(&ca, ClientCertMode::Optional);
        let header = direct(server, client_with(roots, None)).await.unwrap();
        assert_eq!(
            header,
            proxy_protocol::Header {
                tls: true,
                ..Default::default()
            }
        );
    }

    #[tokio::test]
    async fn optional_listener_verifies_a_presented_certificate_against_the_ca() {
        let ca = authority("Test CA");
        let (server, roots) = server_with_ca(&ca, ClientCertMode::Optional);
        let alice = client_identity(
            &ca,
            &[
                (DnType::OrganizationName, "Lab"),
                (DnType::CommonName, "Alice, QA"),
            ],
        );
        let expected = sha256_upper(alice.0[0].as_ref());
        let header = direct(server, client_with(roots, Some(alice)))
            .await
            .unwrap();
        assert!(header.tls && header.verified);
        assert_eq!(
            header.certificate,
            [
                Some(r"CN=Alice\, QA,O=Lab".into()),
                Some("CN=Test CA".into()),
                Some(expected),
                Some("alice.example".into()),
            ]
        );

        // A certificate from a different authority fails the handshake itself.
        let stranger = authority("Stranger CA");
        let mallory = client_identity(&stranger, &[(DnType::CommonName, "Mallory")]);
        let (server, roots) = server_with_ca(&ca, ClientCertMode::Optional);
        assert!(
            direct(server, client_with(roots, Some(mallory)))
                .await
                .is_err()
        );
    }

    #[tokio::test]
    async fn required_listener_still_refuses_a_connection_without_a_certificate() {
        let ca = authority("Test CA");
        let (server, roots) = server_with_ca(&ca, ClientCertMode::Required);
        assert!(direct(server, client_with(roots, None)).await.is_err());
        let alice = client_identity(&ca, &[(DnType::CommonName, "Alice")]);
        let (server, roots) = server_with_ca(&ca, ClientCertMode::Required);
        assert!(
            direct(server, client_with(roots, Some(alice)))
                .await
                .is_ok()
        );
    }

    #[test]
    fn client_cert_mode_defaults_to_required_and_refuses_what_it_cannot_honour() {
        assert_eq!(
            client_cert_mode(None, true).unwrap(),
            ClientCertMode::Required
        );
        assert_eq!(
            client_cert_mode(Some(OsStr::new("optional")), true).unwrap(),
            ClientCertMode::Optional
        );
        assert_eq!(
            client_cert_mode(Some(OsStr::new("required")), true).unwrap(),
            ClientCertMode::Required
        );
        for value in ["", "Optional", "maybe"] {
            let error = client_cert_mode(Some(OsStr::new(value)), true).unwrap_err();
            assert!(error.to_string().contains("DP_TLS_CLIENT_CERT"), "{error}");
        }
        let error = client_cert_mode(Some(OsStr::new("optional")), false).unwrap_err();
        assert!(
            error
                .to_string()
                .contains("DP_TLS_CLIENT_CERT requires DP_TLS_CLIENT_CA_FILE")
        );
    }

    #[test]
    fn distinguished_names_render_as_nginx_does() {
        // Pushed in DER order, so the rendering must reverse them: most specific first.
        let ca = authority("Test CA");
        let (chain, _) = client_identity(
            &ca,
            &[
                (DnType::CountryName, "GB"),
                (DnType::OrganizationName, "Acme; Labs"),
                (DnType::OrganizationalUnitName, " padded "),
                (DnType::CommonName, "#Alice+QA"),
            ],
        );
        let fields = certificate_fields(chain[0].as_ref()).unwrap();
        assert_eq!(
            fields[0].as_deref(),
            Some(r"CN=\#Alice\+QA,OU=\ padded\ ,O=Acme\; Labs,C=GB")
        );
        assert_eq!(fields[1].as_deref(), Some("CN=Test CA"));
        assert_eq!(escape("Zoë"), r"Zo\C3\AB");
        assert_eq!(escape("a\tb"), r"a\09b");
    }

    #[test]
    fn a_certificate_without_a_usable_subject_is_not_asserted() {
        let ca = authority("Test CA");
        let (chain, _) = client_identity(&ca, &[]);
        assert_eq!(
            certificate_header(Some(chain[0].as_ref())),
            proxy_protocol::Header {
                tls: true,
                ..Default::default()
            }
        );
        assert_eq!(
            certificate_header(Some(b"not a certificate")),
            proxy_protocol::Header {
                tls: true,
                ..Default::default()
            }
        );
    }

    #[test]
    fn a_client_cannot_inject_certificate_headers_on_direct_tls() {
        let certificates = CertificateHeaders::default();
        let spoofed = || {
            let mut headers = HeaderMap::new();
            for (name, value) in [
                ("x-forwarded-for", "192.0.2.66"),
                ("forwarded", "for=192.0.2.66"),
                ("x-client-cert-subject-dn", "CN=Mallory"),
                ("x-client-cert-issuer-dn", "CN=Test CA"),
                ("x-client-cert-verify", "SUCCESS"),
                ("x-client-cert-fingerprint", "AB12"),
                ("x-client-cert-san", "spiffe://lab/mallory"),
            ] {
                headers.insert(name, HeaderValue::from_static(value));
            }
            headers
        };

        // No certificate presented: every assertion is removed and none is written.
        let mut headers = spoofed();
        Proxied(Some(Arc::new(certificate_header(None)))).rewrite(&mut headers, &certificates);
        assert!(certificates.template_certificate(&headers).is_none());
        assert!(!certificates.matches_verified(&headers, &[], &[], &[]));
        assert!(!headers.contains_key("x-client-cert-subject-dn"));
        assert!(!headers.contains_key("x-client-cert-san"));
        assert!(!headers.contains_key("x-forwarded-for"));

        // A verified certificate replaces the spoofed values with its own.
        let mut headers = spoofed();
        let ca = authority("Test CA");
        let (chain, _) = client_identity(&ca, &[(DnType::CommonName, "Alice")]);
        Proxied(Some(Arc::new(certificate_header(Some(chain[0].as_ref())))))
            .rewrite(&mut headers, &certificates);
        assert_eq!(headers["x-client-cert-subject-dn"], "CN=Alice");
        assert_eq!(headers["x-client-cert-issuer-dn"], "CN=Test CA");
        assert_eq!(headers["x-client-cert-verify"], "SUCCESS");
        assert_eq!(headers["x-client-cert-san"], "alice.example");
        assert_eq!(
            headers["x-client-cert-fingerprint"],
            sha256_upper(chain[0].as_ref()).as_str()
        );
        assert!(!headers.contains_key("x-forwarded-for"));
    }

    #[tokio::test]
    async fn auth_mtls_on_direct_tls_is_decided_by_the_verified_certificate() {
        let ca = authority("Test CA");
        let policy = ClientMtls::compile(
            &serde_json::json!({"allowedIssuers": ["CN=Test CA"], "allowedSubjectCns": ["Alice"]}),
            true,
        )
        .unwrap();
        let names = CertificateHeaders::default();
        let outcome = |header: proxy_protocol::Header| {
            let mut headers = HeaderMap::new();
            Proxied(Some(Arc::new(header))).rewrite(&mut headers, &names);
            policy
                .authorize(&headers, &names, true)
                .map_err(|(status, _)| status.as_u16())
        };

        let alice = client_identity(&ca, &[(DnType::CommonName, "Alice")]);
        let (server, roots) = server_with_ca(&ca, ClientCertMode::Optional);
        let header = direct(server, client_with(roots, Some(alice)))
            .await
            .unwrap();
        assert_eq!(outcome(header), Ok(()));

        let bob = client_identity(&ca, &[(DnType::CommonName, "Bob")]);
        let (server, roots) = server_with_ca(&ca, ClientCertMode::Optional);
        let header = direct(server, client_with(roots, Some(bob))).await.unwrap();
        assert_eq!(outcome(header), Err(403));

        let (server, roots) = server_with_ca(&ca, ClientCertMode::Optional);
        let header = direct(server, client_with(roots, None)).await.unwrap();
        assert_eq!(outcome(header), Err(401));
    }

    #[test]
    fn direct_tls_compiles_auth_mtls_only_with_a_client_ca() {
        let value = serde_json::json!({"allowedIssuers": ["CN=Test CA"]});
        assert!(ClientMtls::compile(&value, false).is_err());
        assert!(ClientMtls::compile(&value, true).is_ok());
    }

    /// A loopback listener running the production connection path for direct TLS: the
    /// handshake, `presented_certificate`, and `serve_peer` with the arguments `serve` passes.
    async fn direct_listener(gateway: Arc<Gateway>, server: ServerConfig) -> SocketAddr {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let acceptor = TlsAcceptor::from(Arc::new(server));
        let (shutdown, _) = watch::channel(false);
        tokio::spawn(async move {
            while let Ok((socket, peer)) = listener.accept().await {
                let (gateway, acceptor, shutdown) =
                    (gateway.clone(), acceptor.clone(), shutdown.subscribe());
                tokio::spawn(async move {
                    let accepted = tokio::time::timeout(
                        std::time::Duration::from_secs(5),
                        acceptor.accept(socket),
                    )
                    .await;
                    let Ok(Ok(stream)) = accepted else {
                        return;
                    };
                    let proxied =
                        Proxied(Some(Arc::new(presented_certificate(stream.get_ref().1))));
                    let windows = Http2Windows {
                        connection: 16 << 20,
                        stream: 512 << 10,
                    };
                    serve_peer(
                        gateway,
                        stream,
                        IngressPeer::Tcp(peer.ip()),
                        shutdown,
                        IngressProtocol::Tls(windows, "X25519MLKEM768"),
                        Some(proxied),
                    )
                    .await;
                });
            }
        });
        address
    }

    /// Sends one HTTP/1.1 request over a direct-TLS connection and returns the status code, or
    /// `None` when the handshake or the response was refused.
    async fn fetch(
        address: SocketAddr,
        client: rustls::ClientConfig,
        path: &str,
        extra: &str,
    ) -> Option<u16> {
        let socket = TcpStream::connect(address).await.ok()?;
        let mut stream = TlsConnector::from(Arc::new(client))
            .connect(ServerName::try_from("localhost").unwrap(), socket)
            .await
            .ok()?;
        let request =
            format!("GET {path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n{extra}\r\n");
        stream.write_all(request.as_bytes()).await.ok()?;
        let mut response = Vec::new();
        let _ = stream.read_to_end(&mut response).await;
        let text = String::from_utf8_lossy(&response);
        text.strip_prefix("HTTP/1.1 ")?.get(..3)?.parse().ok()
    }

    /// A gateway whose snapshot holds one `auth.mtls` route and one route without a policy,
    /// both proxying to a local origin that answers 200.
    async fn gateway_with_mtls_routes() -> Arc<Gateway> {
        let (origin, _origin) = crate::tests::local_http(|_, _| async {
            crate::response(hyper::StatusCode::OK, "text/plain", "origin".into())
        })
        .await;
        let backend = format!("http://{origin}/backend");
        let document = serde_json::json!({"wireVersion":8,"config": crate::tests::sealed(serde_json::json!({"configVersion": 8,
            "settings": {"maxBodyBytes": 1024, "blockingBufferBudgetBytes": 4096, "maxConcurrentRequests": 16},
            "limits": {"xml": {"maxBytes": 1024, "maxElements": 16, "maxDepth": 8}, "validation": {"maxBodyBytes": 1024}},
            "routes": [
                {"kind": "rest", "host": "*", "basePath": "/mtls", "lifecycle": "active",
                 "policy": {"validate": {"request": "disabled", "response": "disabled", "body": true,
                                         "always": {"maxBodyBytes": 512, "maxDepth": 8, "contentType": ["application/json"],
                                                    "json": {"duplicateKeys": "reject", "maxArrayLength": 16}, "xml": {"maxElements": 16}}},
                            "auth.mtls": {"allowedIssuers": ["CN=Test CA"], "allowedSubjectCns": ["Alice"]}},
                 "backend": {"pool": [{"url": backend}], "tls": {"mode": "verify"}},
                 "operations": [{"id": "read", "method": "GET", "template": "/item", "schemaState": "no-schema"}]},
                {"kind": "rest", "host": "*", "basePath": "/open", "lifecycle": "active",
                 "policy": {"validate": {"request": "disabled", "response": "disabled", "body": true,
                                         "always": {"maxBodyBytes": 512, "maxDepth": 8, "contentType": ["application/json"],
                                                    "json": {"duplicateKeys": "reject", "maxArrayLength": 16}, "xml": {"maxElements": 16}}}},
                 "backend": {"pool": [{"url": backend}], "tls": {"mode": "verify"}},
                 "operations": [{"id": "read", "method": "GET", "template": "/item", "schemaState": "no-schema"}]}
            ]}))})
        .to_string();
        let (control, _control) =
            crate::tests::local_http(move |_, _| {
                let document = document.clone();
                async move {
                    crate::response(hyper::StatusCode::OK, "application/json", document.into())
                }
            })
            .await;
        let mut control = Control::new(
            format!("http://{control}"),
            HeaderValue::from_static("Bearer test-control"),
            "mtls".into(),
            "mtls".into(),
            ControlClient::Http(client()),
        )
        .with_client_certificates(true);
        let snapshot = control.poll("", 0, None).await.unwrap().unwrap();
        crate::tests::test_gateway("mtls")
            .snapshot(snapshot)
            .build_arc()
    }

    #[tokio::test]
    async fn direct_tls_routes_decide_auth_mtls_per_request() {
        let ca = authority("Test CA");
        let gateway = gateway_with_mtls_routes().await;
        let (server, roots) = server_with_ca(&ca, ClientCertMode::Optional);
        let address = direct_listener(gateway, server).await;
        let spoof = "x-client-cert-subject-dn: CN=Alice\r\nx-client-cert-verify: SUCCESS\r\n";
        let alice = || client_identity(&ca, &[(DnType::CommonName, "Alice")]);
        let bob = client_identity(&ca, &[(DnType::CommonName, "Bob")]);

        // A route without auth.mtls serves with or without a certificate.
        assert_eq!(
            fetch(address, client_with(roots.clone(), None), "/open/item", "").await,
            Some(200)
        );
        assert_eq!(
            fetch(
                address,
                client_with(roots.clone(), Some(alice())),
                "/open/item",
                ""
            )
            .await,
            Some(200)
        );
        // An allowed, verified certificate is served on the auth.mtls route.
        assert_eq!(
            fetch(
                address,
                client_with(roots.clone(), Some(alice())),
                "/mtls/item",
                ""
            )
            .await,
            Some(200)
        );
        // A verified certificate with a disallowed subject is forbidden.
        assert_eq!(
            fetch(
                address,
                client_with(roots.clone(), Some(bob)),
                "/mtls/item",
                ""
            )
            .await,
            Some(403)
        );
        // No certificate is unauthenticated, and certificate headers the client writes do not
        // stand in for one.
        assert_eq!(
            fetch(address, client_with(roots.clone(), None), "/mtls/item", "").await,
            Some(401)
        );
        assert_eq!(
            fetch(
                address,
                client_with(roots.clone(), None),
                "/mtls/item",
                spoof
            )
            .await,
            Some(401)
        );
        // A certificate from another authority never completes the handshake.
        let stranger = authority("Stranger CA");
        let mallory = client_identity(&stranger, &[(DnType::CommonName, "Alice")]);
        assert_eq!(
            fetch(address, client_with(roots, Some(mallory)), "/mtls/item", "").await,
            None
        );
    }

    async fn probed(address: SocketAddr, tls: bool) -> Result<(), String> {
        tokio::task::spawn_blocking(move || crate::healthcheck::probe(address, tls))
            .await
            .unwrap()
            .map_err(|error| error.to_string())
    }

    #[tokio::test]
    async fn the_health_check_asks_a_direct_tls_listener_under_every_policy() {
        let ready = gateway_with_mtls_routes().await;
        for policy in Policy::ALL {
            let (chain, key, _) = identity();
            let server = server_config(policy.provider(), chain, key, None).unwrap();
            let address = direct_listener(ready.clone(), server).await;
            assert_eq!(probed(address, true).await, Ok(()), "{policy:?}");
            // What every such container did before the probe spoke TLS.
            assert!(probed(address, false).await.is_err(), "{policy:?}");
        }

        let ca = authority("Test CA");
        let (server, _) = server_with_ca(&ca, ClientCertMode::Optional);
        let address = direct_listener(ready.clone(), server).await;
        assert_eq!(probed(address, true).await, Ok(()));
        let (server, _) = server_with_ca(&ca, ClientCertMode::Required);
        let address = direct_listener(ready, server).await;
        assert!(probed(address, true).await.is_err());

        // A gateway with no document yet serves TLS and is not ready.
        let (chain, key, _) = identity();
        let server = server_config(Policy::default().provider(), chain, key, None).unwrap();
        let empty = crate::tests::test_gateway("empty").build_arc();
        let address = direct_listener(empty, server).await;
        assert_eq!(
            probed(address, true).await,
            Err("gateway is not ready".into())
        );
    }
}
