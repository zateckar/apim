//! `apim-gateway healthcheck`: whether the gateway in this container is ready, asked of its own listener
//! (runtime-configuration, "Docker checks the HTTP gateway behind ingress" and "Docker checks a gateway that
//! terminates TLS itself"). The image holds nothing else that could ask.
//!
//! It loads no token, private key or client certificate, and no server certificate to compare with either: the
//! listener reads its files at startup, so a certificate renewed on disk would differ from the one still served and
//! a gateway that serves would be called unhealthy until its restart.

use crate::{BoxError, edge_tls, key_exchange::Policy, listener_port};
use rustls::{
    ClientConfig, ClientConnection, DigitallySignedStruct, SignatureScheme, StreamOwned,
    client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier},
    crypto::{WebPkiSupportedAlgorithms, verify_tls13_signature},
    pki_types::{CertificateDer, ServerName, UnixTime},
};
use std::{
    env,
    io::{BufRead, BufReader, Read, Write},
    net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, TcpStream},
    sync::Arc,
    time::Duration,
};

/// How long the connection, and each read and write on it, may take.
const LIMIT: Duration = Duration::from_secs(1);

pub fn run() -> Result<(), BoxError> {
    let bind: IpAddr = env::var("DP_BIND_IP")
        .unwrap_or_else(|_| "127.0.0.1".into())
        .parse()?;
    let host = match bind {
        IpAddr::V4(ip) if ip.is_unspecified() => IpAddr::V4(Ipv4Addr::LOCALHOST),
        IpAddr::V6(ip) if ip.is_unspecified() => IpAddr::V6(Ipv6Addr::LOCALHOST),
        ip => ip,
    };
    let tls = edge_tls::configured();
    if tls && edge_tls::requires_client_certificate()? {
        // Said here, because what the refused handshake says depends on who closes the connection first.
        return Err("the listener refuses every caller without a client certificate and the health check has none: set DP_TLS_CLIENT_CERT=optional, or check this gateway from outside".into());
    }
    probe((host, listener_port()?).into(), tls)
}

/// Succeeds only when the listener at `address` answers `HEAD /readyz` with 200.
pub fn probe(address: SocketAddr, tls: bool) -> Result<(), BoxError> {
    let socket = TcpStream::connect_timeout(&address, LIMIT)?;
    socket.set_write_timeout(Some(LIMIT))?;
    socket.set_read_timeout(Some(LIMIT))?;
    if !tls {
        return ask(socket);
    }
    // The default policy's groups: every `tlsKeyExchange` the listener can be under takes one of them.
    let provider = Policy::default().provider();
    let listener = OwnListener(provider.signature_verification_algorithms);
    let mut config = ClientConfig::builder_with_provider(provider)
        .with_protocol_versions(&[&rustls::version::TLS13])?
        .dangerous()
        .with_custom_certificate_verifier(Arc::new(listener))
        .with_no_client_auth();
    config.alpn_protocols = vec![b"http/1.1".to_vec()];
    let connection = ClientConnection::new(Arc::new(config), ServerName::from(address.ip()))?;
    ask(StreamOwned::new(connection, socket))
}

fn ask(mut connection: impl Read + Write) -> Result<(), BoxError> {
    connection
        .write_all(b"HEAD /readyz HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")?;
    connection.flush()?;
    let mut status = String::new();
    BufReader::new(connection.take(256)).read_line(&mut status)?;
    if status.starts_with("HTTP/1.1 200 ") && status.ends_with("\r\n") {
        return Ok(());
    }
    Err("gateway is not ready".into())
}

/// Takes the certificate of whoever listens at the gateway's own address, whatever its name, issuer or dates: the
/// question is whether this gateway is ready, nothing secret is sent, and the clear probe knows no more about who
/// answers it. The peer still has to hold the key of the certificate it shows. Only `probe` uses this.
#[derive(Debug)]
struct OwnListener(WebPkiSupportedAlgorithms);

impl ServerCertVerifier for OwnListener {
    fn verify_server_cert(
        &self,
        _end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        _ocsp_response: &[u8],
        _now: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        Ok(ServerCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        _message: &[u8],
        _cert: &CertificateDer<'_>,
        _dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        Err(rustls::Error::General(
            "the listener serves TLS 1.3 alone".into(),
        ))
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        verify_tls13_signature(message, cert, dss, &self.0)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.0.supported_schemes()
    }
}
