//! `apim-gateway healthcheck` as the image runs it: a process that knows its environment and nothing else. Every
//! credential these tests name is a file that does not exist, so a probe that loaded one would fail.

use rustls::{
    ServerConfig, ServerConnection, StreamOwned,
    pki_types::{PrivateKeyDer, PrivatePkcs8KeyDer},
};
use std::{
    io::{Read, Write},
    net::TcpListener,
    process::{Command, Output},
    sync::Arc,
    time::{Duration, Instant},
};

const TLS: [(&str, &str); 2] = [
    ("DP_TLS_CERT_FILE", "/nowhere/tls.crt"),
    ("DP_TLS_KEY_FILE", "/nowhere/tls.key"),
];

fn healthcheck(port: u16, variables: &[(&str, &str)]) -> Output {
    Command::new(env!("CARGO_BIN_EXE_apim-gateway"))
        .arg("healthcheck")
        .env_clear()
        .env("DP_BIND_IP", "0.0.0.0")
        .env("DP_PORT", port.to_string())
        .env("GATEWAY_TOKEN_FILE", "/nowhere/token")
        .envs(variables.iter().copied())
        .output()
        .unwrap()
}

/// Answers every request with `status`, over TLS when there is a configuration for it.
fn listener(status: &'static str, tls: Option<Arc<ServerConfig>>) -> u16 {
    fn answer(mut stream: impl Read + Write, status: &str) {
        let mut request = [0; 1024];
        let Ok(length) = stream.read(&mut request) else {
            return;
        };
        if request[..length].starts_with(b"HEAD /readyz HTTP/1.1\r\n") {
            let _ = write!(stream, "HTTP/1.1 {status}\r\nconnection: close\r\n\r\n");
            let _ = stream.flush();
        }
    }
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    std::thread::spawn(move || {
        for socket in listener.incoming().map_while(Result::ok) {
            match &tls {
                Some(config) => {
                    let connection = ServerConnection::new(config.clone()).unwrap();
                    answer(StreamOwned::new(connection, socket), status);
                }
                None => answer(socket, status),
            }
        }
    });
    port
}

/// A certificate nobody could verify: self-signed, for another name, and expired.
fn unverifiable() -> Arc<ServerConfig> {
    let key = rcgen::KeyPair::generate().unwrap();
    let mut params = rcgen::CertificateParams::new(vec!["gateway.example".into()]).unwrap();
    params.not_before = rcgen::date_time_ymd(2020, 1, 1);
    params.not_after = rcgen::date_time_ymd(2021, 1, 1);
    let certificate = params.self_signed(&key).unwrap();
    let key = PrivateKeyDer::from(PrivatePkcs8KeyDer::from(key.serialize_der()));
    let provider = Arc::new(rustls::crypto::aws_lc_rs::default_provider());
    let config = ServerConfig::builder_with_provider(provider)
        .with_protocol_versions(&[&rustls::version::TLS13])
        .unwrap()
        .with_no_client_auth()
        .with_single_cert(vec![certificate.der().clone()], key)
        .unwrap();
    Arc::new(config)
}

#[test]
fn only_a_200_from_the_configured_listener_is_healthy() {
    for (tls, variables) in [(None, &[][..]), (Some(unverifiable()), &TLS[..])] {
        for (status, healthy) in [
            ("200 OK", true),
            ("503 Service Unavailable", false),
            ("204 No Content", false),
        ] {
            let output = healthcheck(listener(status, tls.clone()), variables);
            assert_eq!(
                output.status.code(),
                Some(if healthy { 0 } else { 1 }),
                "{status} with {variables:?}: {output:?}"
            );
        }
    }
}

#[test]
fn a_listener_that_wants_a_client_certificate_is_named_as_the_reason() {
    let port = listener("200 OK", Some(unverifiable()));
    let ca = ("DP_TLS_CLIENT_CA_FILE", "/nowhere/ca.pem");
    let required = healthcheck(port, &[TLS[0], TLS[1], ca]);
    assert_eq!(required.status.code(), Some(1));
    let said = String::from_utf8_lossy(&required.stderr);
    assert!(said.contains("DP_TLS_CLIENT_CERT=optional"), "{said}");

    let optional = ("DP_TLS_CLIENT_CERT", "optional");
    let optional = healthcheck(port, &[TLS[0], TLS[1], ca, optional]);
    assert!(optional.status.success(), "{optional:?}");
}

#[test]
fn a_listener_that_never_answers_is_given_up_on() {
    let silent = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = silent.local_addr().unwrap().port();
    for variables in [&[][..], &TLS[..]] {
        let started = Instant::now();
        assert_eq!(healthcheck(port, variables).status.code(), Some(1));
        // The image gives the whole check three seconds.
        assert!(started.elapsed() < Duration::from_secs(3), "{variables:?}");
    }
}
