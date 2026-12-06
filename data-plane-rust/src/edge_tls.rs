use crate::BoxError;
use rustls::{RootCertStore, ServerConfig, server::WebPkiClientVerifier};
use std::{env, fs::File, io::BufReader, sync::Arc};
use tokio_rustls::TlsAcceptor;

#[derive(Clone, Copy)]
pub struct DirectTls;

pub fn from_env() -> Result<Option<TlsAcceptor>, BoxError> {
    let cert = env::var_os("DP_TLS_CERT_FILE");
    let key = env::var_os("DP_TLS_KEY_FILE");
    let client_ca = env::var_os("DP_TLS_CLIENT_CA_FILE");
    let (cert, key) = match (cert, key) {
        (None, None) if client_ca.is_none() => return Ok(None),
        (Some(cert), Some(key)) => (cert, key),
        _ => return Err("DP_TLS_CERT_FILE and DP_TLS_KEY_FILE must be set together".into()),
    };
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let builder = ServerConfig::builder_with_provider(provider.clone())
        .with_protocol_versions(&[&rustls::version::TLS13])?;
    let builder = if let Some(client_ca) = client_ca {
        let mut roots = RootCertStore::empty();
        for root in rustls_pemfile::certs(&mut BufReader::new(File::open(client_ca)?)) {
            roots.add(root?)?;
        }
        builder.with_client_cert_verifier(
            WebPkiClientVerifier::builder_with_provider(Arc::new(roots), provider).build()?,
        )
    } else {
        builder.with_no_client_auth()
    };
    let chain = rustls_pemfile::certs(&mut BufReader::new(File::open(cert)?))
        .collect::<Result<Vec<_>, _>>()?;
    let key = rustls_pemfile::private_key(&mut BufReader::new(File::open(key)?))?
        .ok_or("DP_TLS_KEY_FILE contains no private key")?;
    let mut tls = builder.with_single_cert(chain, key)?;
    tls.alpn_protocols = vec![b"h2".to_vec(), b"http/1.1".to_vec()];
    Ok(Some(TlsAcceptor::from(Arc::new(tls))))
}
