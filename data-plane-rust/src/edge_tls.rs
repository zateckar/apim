use crate::{
    BoxError,
    key_exchange::{self, Policy},
};
use rustls::{
    RootCertStore, ServerConfig,
    pki_types::{CertificateDer, PrivateKeyDer},
    server::WebPkiClientVerifier,
};
use std::{env, fs::File, io::BufReader, sync::Arc};
use tokio_rustls::TlsAcceptor;

/// Request extension set on every request that arrived over direct TLS. The string is the
/// key-exchange group the handshake used, as `key_exchange::label` names it.
#[derive(Clone, Copy)]
pub struct DirectTls(pub &'static str);

pub fn from_env() -> Result<Option<TlsAcceptor>, BoxError> {
    let cert = env::var_os("DP_TLS_CERT_FILE");
    let key = env::var_os("DP_TLS_KEY_FILE");
    let client_ca = env::var_os("DP_TLS_CLIENT_CA_FILE");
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
            Some(roots)
        }
        None => None,
    };
    let chain = rustls_pemfile::certs(&mut BufReader::new(File::open(cert)?))
        .collect::<Result<Vec<_>, _>>()?;
    let key = rustls_pemfile::private_key(&mut BufReader::new(File::open(key)?))?
        .ok_or("DP_TLS_KEY_FILE contains no private key")?;
    let tls = server_config(key_exchange::active(), chain, key, client_roots)?;
    Ok(Some(TlsAcceptor::from(Arc::new(tls))))
}

/// The ingress configuration: TLS 1.3 only, the policy's key-exchange groups, and an optional
/// client-certificate verifier that uses the same provider.
pub fn server_config(
    policy: Policy,
    chain: Vec<CertificateDer<'static>>,
    key: PrivateKeyDer<'static>,
    client_roots: Option<RootCertStore>,
) -> Result<ServerConfig, BoxError> {
    let provider = policy.provider();
    let builder = ServerConfig::builder_with_provider(provider.clone())
        .with_protocol_versions(&[&rustls::version::TLS13])?;
    let builder = if let Some(roots) = client_roots {
        builder.with_client_cert_verifier(
            WebPkiClientVerifier::builder_with_provider(Arc::new(roots), provider).build()?,
        )
    } else {
        builder.with_no_client_auth()
    };
    let mut tls = builder.with_single_cert(chain, key)?;
    tls.alpn_protocols = vec![b"h2".to_vec(), b"http/1.1".to_vec()];
    Ok(tls)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::backend_tls;
    use rustls::{
        NamedGroup,
        pki_types::{PrivatePkcs8KeyDer, ServerName},
    };
    use tokio::net::{TcpListener, TcpStream};
    use tokio_rustls::TlsConnector;

    /// A self-signed certificate for `localhost`, and a root store that trusts it.
    fn identity() -> (
        Vec<CertificateDer<'static>>,
        PrivateKeyDer<'static>,
        RootCertStore,
    ) {
        let rcgen::CertifiedKey { cert, key_pair } =
            rcgen::generate_simple_self_signed(vec!["localhost".into()]).unwrap();
        let key = PrivateKeyDer::from(PrivatePkcs8KeyDer::from(key_pair.serialize_der()));
        let mut roots = RootCertStore::empty();
        roots.add(cert.der().clone()).unwrap();
        (vec![cert.der().clone()], key, roots)
    }

    fn client_config(policy: Policy, roots: RootCertStore) -> rustls::ClientConfig {
        backend_tls::tls_builder(roots, policy)
            .unwrap()
            .with_no_client_auth()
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

    #[tokio::test]
    async fn default_policy_negotiates_the_hybrid_group() {
        let (chain, key, roots) = identity();
        let server = server_config(Policy::HybridPreferred, chain, key, None).unwrap();
        let client = client_config(Policy::HybridPreferred, roots);
        assert_eq!(
            handshake(server, client).await,
            Ok(Some(NamedGroup::X25519MLKEM768))
        );
    }

    #[tokio::test]
    async fn classical_server_negotiates_x25519_with_a_hybrid_capable_client() {
        let (chain, key, roots) = identity();
        let server = server_config(Policy::Classical, chain, key, None).unwrap();
        let client = client_config(Policy::HybridPreferred, roots);
        assert_eq!(
            handshake(server, client).await,
            Ok(Some(NamedGroup::X25519))
        );
    }

    #[tokio::test]
    async fn hybrid_only_server_refuses_a_classical_client() {
        let (chain, key, roots) = identity();
        let server = server_config(Policy::HybridOnly, chain, key, None).unwrap();
        let client = client_config(Policy::Classical, roots);
        assert!(handshake(server, client).await.is_err());
    }

    #[tokio::test]
    async fn hybrid_only_server_accepts_a_hybrid_client() {
        let (chain, key, roots) = identity();
        let server = server_config(Policy::HybridOnly, chain, key, None).unwrap();
        let client = client_config(Policy::HybridOnly, roots);
        assert_eq!(
            handshake(server, client).await,
            Ok(Some(NamedGroup::X25519MLKEM768))
        );
    }

    #[tokio::test]
    async fn backend_leg_offers_the_policy_group_against_a_hybrid_origin() {
        // One certificate for both origins, so the client's trust store is the same in each case.
        let (chain, key, roots) = identity();
        let origin = server_config(
            Policy::HybridPreferred,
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
        let classical_origin = server_config(Policy::Classical, chain, key, None).unwrap();
        assert!(
            handshake(classical_origin, client_config(Policy::HybridOnly, roots))
                .await
                .is_err()
        );
    }
}
