mod a2a;
mod access_log;
mod artifacts;
mod backends;
mod concurrency;
mod control_loop;
mod credentials;
mod data_plane;
mod fleet;
mod gateway_settings;
mod harness;
mod incremental;
mod kafka;
mod mcp;
mod migrated;
mod migration;
mod observability;
mod policies;
mod quota;
mod routing;
mod shutdown;
mod soap;
mod stream_contract;
mod streaming;
mod telemetry;
mod trace_context;
mod trust;
mod upstream_contract;
mod validation;
mod versioning;
mod wire_contract;

pub(crate) use harness::*;

use super::*;

#[test]
fn worker_threads_follow_the_cpus_unless_they_are_named() {
    for (configured, cpus, workers) in [
        (None, 1, 2),
        (None, 3, 3),
        (Some(""), 4, 4),
        (None, 64, 4),
        (Some("1"), 4, 1),
        (Some("16"), 4, 16),
    ] {
        assert_eq!(worker_threads(configured, cpus), Ok(workers));
    }
    for refused in ["0", "65", "two", "-1"] {
        assert!(worker_threads(Some(refused), 4).is_err(), "{refused}");
    }
}
use flate2::{
    Compression,
    write::{GzEncoder, ZlibEncoder},
};
use hyper::{StatusCode, server::conn::http1};
use std::io::Write;

fn gzip(bytes: &[u8]) -> Vec<u8> {
    let mut writer = GzEncoder::new(Vec::new(), Compression::fast());
    writer.write_all(bytes).unwrap();
    writer.finish().unwrap()
}

#[tokio::test]
async fn soap_twelve_reads_media_action_and_returns_versioned_faults() {
    let mut headers = HeaderMap::new();
    headers.insert("soapaction", HeaderValue::from_static(r#""other""#));
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static(r#"application/soap+xml; charset=utf-8; ACTION="urn:test;a""#),
    );
    assert_eq!(
        declared_soap_action(SoapVersion::V12, &headers),
        "urn:test;a"
    );
    assert_eq!(declared_soap_action(SoapVersion::V11, &headers), "other");
    let fault = soap_fault(
        Status::BAD_REQUEST,
        SoapVersion::V12,
        "Invalid <body>",
        "abc",
    );
    assert_eq!(fault.status(), Status::BAD_REQUEST);
    assert_eq!(
        fault.headers()[header::CONTENT_TYPE],
        "application/soap+xml; charset=utf-8"
    );
    let body = fault.into_body().collect().await.unwrap().to_bytes();
    let text = std::str::from_utf8(&body).unwrap();
    assert!(text.contains("s:Sender"));
    assert!(text.contains("Invalid &lt;body&gt;"));
    assert!(text.contains("<apim:requestId>abc</apim:requestId>"));
}

#[tokio::test]
async fn soap_operation_preserves_fragmented_input_and_passes_through_a_single_frame() {
    use http_body_util::StreamBody;
    use std::convert::Infallible;

    let envelope = Bytes::from_static(
        br#"<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body><read xmlns="urn:test">value</read></s:Body></s:Envelope>"#,
    );
    for frame_size in [7, envelope.len()] {
        let frames = (0..envelope.len()).step_by(frame_size).map(|offset| {
            let end = (offset + frame_size).min(envelope.len());
            Ok::<_, Infallible>(Frame::data(envelope.slice(offset..end)))
        });
        let mut body = StreamBody::new(futures_util::stream::iter(frames));
        let (prefix, element) = read_soap_operation(&mut body, SoapVersion::V11, 256, 8, 8, 256)
            .await
            .expect("the operation is readable across transport frames");
        assert_eq!(element, "{urn:test}read");
        if frame_size == envelope.len() {
            assert_eq!(prefix.as_ptr(), envelope.as_ptr());
        }
        let collected = collect_prefixed(&mut body, 256, true, prefix, None)
            .await
            .expect("operation detection leaves the complete body available");
        assert_eq!(collected, envelope);
    }
}

#[test]
fn gzip_is_bounded_and_checks_the_last_member_and_crc() {
    let mut compound = gzip(b"one");
    compound.extend(gzip(b"two"));
    assert_eq!(
        ContentEncoding::Gzip
            .decompress(&compound, 6)
            .unwrap()
            .as_ref(),
        b"onetwo"
    );
    assert!(matches!(
        ContentEncoding::Gzip.decompress(&compound, 5),
        Err(Failure::Buffer)
    ));
    let crc = compound.len() - 8;
    compound[crc] ^= 0x80;
    assert!(matches!(
        ContentEncoding::Gzip.decompress(&compound, 6),
        Err(Failure::Encoding)
    ));
}

#[tokio::test]
async fn streaming_gzip_charges_retained_output_and_checks_every_member() {
    for direct_output in [false, true] {
        check_streaming_gzip(direct_output).await;
    }
}

async fn check_streaming_gzip(direct_output: bool) {
    use http_body_util::StreamBody;
    use std::convert::Infallible;

    let payload = vec![b'x'; 98_304];
    let first = gzip(&payload[..65_536]);
    let mut compressed = first;
    compressed.extend(gzip(&payload[65_536..]));
    let run = |wire: Vec<u8>, limit, budget, pool: Arc<body_admission::Budget>| async move {
        let chunks: Vec<_> = wire
            .chunks(7)
            .map(|chunk| Ok::<_, Infallible>(Frame::data(Bytes::copy_from_slice(chunk))))
            .collect();
        let mut body = StreamBody::new(futures_util::stream::iter(chunks));
        compressed_body::gzip(&mut body, limit, &pool, budget, direct_output).await
    };
    let pool = Arc::<body_admission::Budget>::default();
    let tight = (320 << 10) + payload.len() + 16;
    let (decoded, charge) = run(compressed.clone(), 32 << 20, tight, pool.clone())
        .await
        .unwrap();
    assert_eq!(decoded.as_ref(), payload);
    assert_eq!(pool.used(), charge.amount);
    assert_eq!(
        serde_json::to_value(pool.usage()).unwrap()["reservedBytes"],
        charge.amount
    );
    assert!(charge.amount < 128 << 10);
    drop((decoded, charge));
    assert_eq!(pool.used(), 0);

    let (decoded, charge) = run(compressed.clone(), payload.len(), tight, pool.clone())
        .await
        .unwrap();
    assert_eq!(decoded.as_ref(), payload);
    drop((decoded, charge));

    assert!(matches!(
        run(compressed.clone(), payload.len() - 1, 1 << 20, pool.clone()).await,
        Err(Failure::Buffer)
    ));
    assert!(matches!(
        run(compressed.clone(), 32 << 20, 350 << 10, pool.clone()).await,
        Err(Failure::Budget)
    ));
    let usage = serde_json::to_value(pool.usage()).unwrap();
    assert_eq!(usage["reservedBytes"], 0);
    assert_eq!(usage["gzipOutputRejections"], 1);
    assert_eq!(usage["gzipScratchRejections"], 0);
    assert_eq!(usage["gzipFrameRejections"], 0);
    let truncated = compressed[..compressed.len() - 1].to_vec();
    let mut trailing = compressed.clone();
    trailing.push(0);
    let checksum = compressed.len() - 8;
    compressed[checksum] ^= 0x80;
    for invalid in [compressed, truncated, trailing, Vec::new()] {
        assert!(matches!(
            run(invalid, 32 << 20, 1 << 20, pool.clone()).await,
            Err(Failure::Encoding)
        ));
    }
    assert_eq!(pool.used(), 0);
}

#[test]
fn unix_peer_uses_proxy_identity_without_trusting_tcp() {
    let mut headers = HeaderMap::new();
    headers.insert("x-forwarded-for", HeaderValue::from_static("192.0.2.10"));
    let loopback = IpAddr::V4(Ipv4Addr::LOCALHOST);
    let tcp = IngressPeer::Tcp(loopback);
    assert!(!tcp.trusted(&[]));
    assert_eq!(tcp.client_ip(&headers, &[]), loopback);
    assert!(IngressPeer::Unix.trusted(&[]));
    assert_eq!(
        IngressPeer::Unix.client_ip(&headers, &[]),
        "192.0.2.10".parse::<IpAddr>().unwrap()
    );
}

#[test]
fn a_proxy_protocol_connection_replaces_what_the_client_wrote() {
    let certificates = CertificateHeaders::default();
    let proxies: Vec<ipnet::IpNet> = vec!["127.0.0.1/32".parse().unwrap()];
    let peer = IngressPeer::Tcp(IpAddr::V4(Ipv4Addr::LOCALHOST));
    let spoofed = || {
        let mut headers = HeaderMap::new();
        for (name, value) in [
            ("x-forwarded-for", "192.0.2.66"),
            ("x-forwarded-proto", "https"),
            ("forwarded", "for=192.0.2.66"),
            ("x-client-cert-subject-dn", "CN=Mallory"),
            ("x-client-cert-verify", "SUCCESS"),
        ] {
            headers.insert(name, HeaderValue::from_static(value));
        }
        headers
    };

    // A connection without a header is the loopback peer's own, whatever the client claims.
    let mut headers = spoofed();
    Proxied(None).rewrite(&mut headers, &certificates);
    assert_eq!(headers.len(), 0);
    assert_eq!(
        peer.client_ip(&headers, &proxies),
        IpAddr::V4(Ipv4Addr::LOCALHOST)
    );
    assert!(certificates.template_certificate(&headers).is_none());

    // With one, only the front's assertions survive, under the configured header names.
    let mut headers = spoofed();
    let header = proxy_protocol::Header {
        source: Some("203.0.113.7".parse().unwrap()),
        tls: true,
        verified: true,
        certificate: [
            Some("CN=Alice,O=Lab".into()),
            Some("CN=CA".into()),
            Some("AB12".into()),
            None,
        ],
    };
    Proxied(Some(Arc::new(header))).rewrite(&mut headers, &certificates);
    assert_eq!(
        peer.client_ip(&headers, &proxies),
        "203.0.113.7".parse::<IpAddr>().unwrap()
    );
    assert_eq!(headers["x-forwarded-proto"], "https");
    assert!(!headers.contains_key("forwarded"));
    assert!(certificates.matches_verified(&headers, &["CN=CA".into()], &["Alice".into()], &[]));
    assert_eq!(
        certificates
            .template_certificate(&headers)
            .unwrap()
            .thumbprint,
        "AB12"
    );

    // A certificate the front could not verify is passed on, but not as verified.
    let mut headers = spoofed();
    let header = proxy_protocol::Header {
        source: None,
        tls: true,
        verified: false,
        certificate: [Some("CN=Alice".into()), None, None, None],
    };
    Proxied(Some(Arc::new(header))).rewrite(&mut headers, &certificates);
    assert!(!headers.contains_key("x-forwarded-for"));
    assert!(!certificates.matches_verified(&headers, &[], &[], &[]));
}

#[test]
fn deflate_validates_the_checksum_and_bounds_the_decoded_body() {
    let mut writer = ZlibEncoder::new(Vec::new(), Compression::fast());
    writer.write_all(b"payload").unwrap();
    let mut encoded = writer.finish().unwrap();
    let coding = ContentEncoding::Deflate;
    assert_eq!(coding.decompress(&encoded, 7).unwrap().as_ref(), b"payload");
    assert!(matches!(
        coding.decompress(&encoded, 6),
        Err(Failure::Buffer)
    ));
    let mut prefix = Vec::new();
    assert_eq!(coding.decode_prefix(&encoded, 3, &mut prefix).unwrap(), 3);
    assert_eq!(prefix, b"pay");
    *encoded.last_mut().unwrap() ^= 1;
    assert!(matches!(
        coding.decompress(&encoded, 7),
        Err(Failure::Encoding)
    ));
}

#[tokio::test]
async fn a_deflate_response_is_charged_as_it_decodes_and_waits_for_room() {
    let payload = (0..5_000_000u32)
        .map(|n| (n % 251) as u8)
        .collect::<Vec<_>>();
    let mut writer = ZlibEncoder::new(Vec::new(), Compression::fast());
    writer.write_all(&payload).unwrap();
    let wire = Bytes::from(writer.finish().unwrap());
    let coding = ContentEncoding::Deflate;

    let pool = Arc::<body_admission::Budget>::default();
    let (decoded, charge) = compressed_body::decode(coding, wire.clone(), 8 << 20, &pool, 64 << 20)
        .await
        .unwrap();
    assert_eq!(decoded.as_ref(), payload);
    assert_eq!(charge.amount, payload.len().next_multiple_of(4096));
    assert_eq!(pool.used(), charge.amount);
    drop((decoded, charge));
    assert_eq!(pool.used(), 0);
    assert!(matches!(
        compressed_body::decode(coding, wire.clone(), payload.len() - 1, &pool, 64 << 20).await,
        Err(Failure::Buffer)
    ));
    // Without a queue there is no wait, so a budget smaller than the body refuses it.
    assert!(matches!(
        compressed_body::decode(coding, wire.clone(), 8 << 20, &pool, 4 << 20).await,
        Err(Failure::Budget)
    ));
    assert_eq!(pool.used(), 0);

    // With requests refused at once, the response still waits for another exchange to finish.
    let pool = Arc::new(body_admission::Budget::new(Duration::ZERO));
    let held = pool.try_charge(60 << 20, 64 << 20).unwrap();
    let decoding = tokio::spawn({
        let pool = pool.clone();
        let wire = wire.clone();
        async move { compressed_body::decode(coding, wire, 8 << 20, &pool, 64 << 20).await }
    });
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert!(!decoding.is_finished());
    drop(held);
    let (decoded, charge) = decoding.await.unwrap().unwrap();
    assert_eq!(decoded.len(), payload.len());
    drop((decoded, charge));
    assert_eq!(pool.used(), 0);
}

#[test]
fn buffer_charge_lives_until_the_last_forwarded_clone_is_released() {
    let pool = Arc::<AtomicUsize>::default();
    let charge = Charge::new(&pool, 3, 5).unwrap();
    assert!(Charge::new(&pool, 3, 5).is_none());
    let forwarded = Bytes::from_owner(ChargedBytes {
        bytes: Bytes::from_static(b"abc"),
        _charge: charge,
    });
    let clone = forwarded.clone();
    drop(forwarded);
    assert_eq!(pool.load(Relaxed), 3);
    drop(clone);
    assert_eq!(pool.load(Relaxed), 0);
}

#[tokio::test]
async fn control_requires_verified_artifacts_and_reuses_them_after_activation() {
    use hyper::header::AUTHORIZATION;
    use std::{convert::Infallible, sync::atomic::AtomicU8};

    let artifact = json!({"kind":"json-schema","defs":{"schema":{"type":["string"]}},
        "operations":{"write":{"state":"ok","request":{"required":true,"content":{"application/json":"schema"}}}}}).to_string();
    let hash = format!("sha256:{:x}", crate::digest::sha256(artifact.as_bytes()));
    let config = sealed(json!({"configVersion":8,
        "settings":{"maxBodyBytes":1024,"blockingBufferBudgetBytes":2048,"maxConcurrentRequests":16},
        "limits":{"xml":{"maxBytes":1024,"maxElements":16,"maxDepth":8},"validation":{"maxBodyBytes":1024}},
        "routes":[{"kind":"rest","host":"*","basePath":"/test","lifecycle":"active",
            "policy":{"rewrite":{"stripBasePath":true},"validate":{"request":"blocking","response":"disabled","body":true,
                "always":{"maxBodyBytes":512,"maxDepth":8,"contentType":["application/json"],
                    "json":{"duplicateKeys":"reject","maxArrayLength":16},"xml":{"maxElements":16}}}},
            "backend":{"pool":[{"url":"http://127.0.0.1:1234"}],"tls":{"mode":"verify"}},
            "operations":[{"id":"write","method":"POST","template":"/write"}],
            "artifacts":[{"kind":"json-schema","digest":hash}]}]}));
    let sealed_digest = config["digest"].as_str().unwrap().to_owned();
    let document = json!({"wireVersion":8,"config": config}).to_string();
    let socket = TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], 0)))
        .await
        .unwrap();
    let address = socket.local_addr().unwrap();
    let scenario = Arc::new(AtomicU8::new(0));
    let downloads = Arc::new(AtomicUsize::new(0));
    let server = tokio::spawn({
        let scenario = scenario.clone();
        let downloads = downloads.clone();
        async move {
            loop {
                let (stream, _) = socket.accept().await.unwrap();
                let scenario = scenario.clone();
                let downloads = downloads.clone();
                let artifact = artifact.clone();
                let document = document.clone();
                let sealed_digest = sealed_digest.clone();
                tokio::spawn(async move {
                    let service = hyper::service::service_fn(|request: Request<Incoming>| {
                        let scenario = &scenario;
                        let downloads = &downloads;
                        let artifact = &artifact;
                        let document = &document;
                        let sealed_digest = &sealed_digest;
                        async move {
                            assert_eq!(request.headers()[AUTHORIZATION], "Bearer local-test-token");
                            let reply = if request.uri().path() == "/api/gateway/poll" {
                                let state = scenario.load(Relaxed);
                                let raw =
                                    collect(&mut request.into_body(), 4096, true).await.unwrap();
                                let poll: Value = serde_json::from_slice(&raw).unwrap();
                                assert_eq!(poll["wireVersion"], 8);
                                match state {
                                    3 => {
                                        response(Status::FORBIDDEN, "application/json", "{}".into())
                                    }
                                    2 => {
                                        assert_eq!(
                                            poll["instance"]["activeDigest"],
                                            sealed_digest.as_str()
                                        );
                                        response(
                                            Status::OK,
                                            "application/json",
                                            r#"{"wireVersion":8,"unchanged":true}"#.into(),
                                        )
                                    }
                                    _ => response(
                                        Status::OK,
                                        "application/json",
                                        document.clone().into(),
                                    ),
                                }
                            } else {
                                downloads.fetch_add(1, Relaxed);
                                let bytes = if scenario.load(Relaxed) == 0 {
                                    "{}"
                                } else {
                                    artifact
                                };
                                response(
                                    Status::OK,
                                    "application/json",
                                    Bytes::copy_from_slice(bytes.as_bytes()),
                                )
                            };
                            Ok::<_, Infallible>(reply)
                        }
                    });
                    let _ = http1::Builder::new()
                        .serve_connection(TokioIo::new(stream), service)
                        .await;
                });
            }
        }
    });
    let mut control = Control::new(
        format!("http://{address}"),
        HeaderValue::from_static("Bearer local-test-token"),
        "test".into(),
        "test-run".into(),
        ControlClient::Http(client()),
    );
    assert!(
        matches!(control.poll("", 0, None).await, Err(ControlError::Retry(reason)) if reason == "artifact digest mismatch")
    );
    scenario.store(1, Relaxed);
    let active = control.poll("", 0, None).await.unwrap().unwrap();
    assert_eq!(active.supported, 1);
    assert_eq!(
        control.poll("", 0, None).await.unwrap().unwrap().digest,
        active.digest
    );
    scenario.store(2, Relaxed);
    assert!(
        control
            .poll(&active.digest, 0, None)
            .await
            .unwrap()
            .is_none()
    );
    assert_eq!(downloads.load(Relaxed), 2);
    scenario.store(3, Relaxed);
    assert!(matches!(
        control.poll(&active.digest, 0, None).await,
        Err(ControlError::Revoked)
    ));
    server.abort();
    check_rejected_upload(active).await;
}

async fn check_rejected_upload(snapshot: Snapshot) {
    use std::convert::Infallible;
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::TcpStream,
        sync::Notify,
    };

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let started = Arc::new(Notify::new());
    let server = tokio::spawn({
        let started = started.clone();
        async move {
            let (socket, peer) = listener.accept().await.unwrap();
            let gateway = test_gateway("upload-regression").snapshot(snapshot).build();
            let service = hyper::service::service_fn(|request| async {
                started.notify_one();
                Ok::<_, Infallible>(gateway.handle(request, IngressPeer::Tcp(peer.ip())).await)
            });
            http1::Builder::new()
                .serve_connection(TokioIo::new(socket), service)
                .await
        }
    });
    let mut socket = TcpStream::connect(address).await.unwrap();
    socket.write_all(b"POST /test/write HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: 600\r\nX-Request-Id: upload-test\r\nConnection: close\r\n\r\n").await.unwrap();
    socket.write_all(&[b'x'; 300]).await.unwrap();
    timeout(Duration::from_secs(2), started.notified())
        .await
        .unwrap();
    let mut result = Vec::new();
    assert!(
        timeout(Duration::from_millis(50), socket.read_u8())
            .await
            .is_err()
    );
    socket.write_all(&[b'x'; 300]).await.unwrap();
    timeout(Duration::from_secs(2), socket.read_to_end(&mut result))
        .await
        .unwrap()
        .unwrap();
    let result = String::from_utf8(result).unwrap();
    assert!(result.starts_with("HTTP/1.1 413 "), "{result}");
    assert!(result.contains("x-request-id: upload-test"));
    server.await.unwrap().unwrap();
}

/// A document holding the given routes, sealed as a control plane would serve it.
fn config_with(routes: Vec<Value>) -> Value {
    sealed(json!({"configVersion":8,
        "settings":{"maxBodyBytes":1024,"blockingBufferBudgetBytes":4096,"maxConcurrentRequests":16},
        "limits":{"xml":{"maxBytes":1024,"maxElements":16,"maxDepth":8},"validation":{"maxBodyBytes":1024}},
        "routes":routes}))
}

/// The route's validation policy, which every route carries. Response validation is off, because an
/// event stream cannot be validated and the passthrough cases below need it off.
fn json_validation() -> Value {
    json!({"request":"blocking","response":"disabled","body":true,
        "always":{"maxBodyBytes":512,"maxDepth":8,"contentType":["application/json"],
            "json":{"duplicateKeys":"reject","maxArrayLength":2},"xml":{"maxElements":16}}})
}

/// A route of `kind` at `base`, with no operations, carrying the validation policy and `policy`.
fn route_with_policy(backend: SocketAddr, base: &str, kind: &str, policy: Value) -> Value {
    route_with_operations(backend, base, kind, policy, json!([]))
}

fn route_with_operations(
    backend: SocketAddr,
    base: &str,
    kind: &str,
    policy: Value,
    operations: Value,
) -> Value {
    let mut policy = policy;
    policy["validate"] = json_validation();
    let soap = if kind == "soap" {
        json!({"version":"1.1"})
    } else {
        Value::Null
    };
    json!({"kind":kind,"host":"*","basePath":base,"lifecycle":"active",
        "soap":soap,
        "policy":policy,
        "backend":{"pool":[{"url":format!("http://{backend}/backend")}],"tls":{"mode":"verify"}},
        "operations":operations,"artifacts":[]})
}

/// Compiles the routes through a real control poll, as a gateway does at activation.
async fn compile(routes: Vec<Value>) -> Snapshot {
    // The poll answers with an envelope whose `config` is the document, as the control plane does.
    let document = json!({"wireVersion":8,"config": config_with(routes)}).to_string();
    let (control, server) = local_http(move |_, _| {
        let document = document.clone();
        async move { response(Status::OK, "application/json", document.into()) }
    })
    .await;
    let mut poll = Control::new(
        format!("http://{control}"),
        HeaderValue::from_static("Bearer local-test-token"),
        "test".into(),
        "test-run".into(),
        ControlClient::Http(client()),
    );
    let snapshot = poll.poll("", 0, None).await.unwrap().unwrap();
    server.abort();
    snapshot
}

/// The reason a route is refused, or `None` when it is served.
fn refusal(snapshot: &Snapshot, base: &str) -> Option<&'static str> {
    snapshot
        .route("example.test", base)
        .unwrap()
        .rules
        .as_ref()
        .err()
        .copied()
}

/// Serves one snapshot on a socket the way `serve` does, and returns its address.
async fn gateway_at(snapshot: Snapshot) -> SocketAddr {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let gateway = test_gateway("parity").snapshot(snapshot).build_arc();
    tokio::spawn(async move {
        while let Ok((socket, peer)) = listener.accept().await {
            let gateway = gateway.clone();
            tokio::spawn(async move {
                let service = hyper::service::service_fn(move |request| {
                    let gateway = gateway.clone();
                    async move {
                        Ok::<_, std::convert::Infallible>(
                            gateway.handle(request, IngressPeer::Tcp(peer.ip())).await,
                        )
                    }
                });
                let _ = http1::Builder::new()
                    .serve_connection(TokioIo::new(socket), service)
                    .await;
            });
        }
    });
    address
}

/// One request through the gateway, read whole: its status, headers and body as text.
async fn exchange(
    method: &str,
    uri: String,
    headers: &[(&str, &str)],
    body: &str,
) -> (Status, HeaderMap, String) {
    let mut request = Request::builder().method(method).uri(uri);
    for (name, value) in headers {
        request = request.header(*name, *value);
    }
    let reply = client()
        .request(
            request
                .body(full(Bytes::copy_from_slice(body.as_bytes())))
                .unwrap(),
        )
        .await
        .unwrap();
    let (parts, mut body) = reply.into_parts();
    let bytes = collect(&mut body, 1 << 20, true).await.unwrap();
    (
        parts.status,
        parts.headers,
        String::from_utf8_lossy(&bytes).into_owned(),
    )
}

/// A backend that answers with what it was sent: the method, path and query, and the headers the
/// tests care about. An absent header reads as `-`.
async fn echo_backend() -> SocketAddr {
    local_http(|request, _| async move {
        let header = |name: &str| {
            request
                .headers()
                .get(name)
                .and_then(|value| value.to_str().ok())
                .unwrap_or("-")
                .to_owned()
        };
        let seen = format!(
            "{} {} route={} request-id={} soapaction={}",
            request.method(),
            request.uri(),
            header("x-route"),
            header("x-request-id"),
            header("soapaction"),
        );
        response(Status::OK, "text/plain", seen.into())
    })
    .await
    .0
}

#[tokio::test]
async fn a_rest_route_with_no_operations_forwards_everything_under_its_base_path() {
    let backend = echo_backend().await;
    let snapshot = compile(vec![
        json!({"kind":"rest","host":"*","basePath":"/open","lifecycle":"active",
        "policy":{
            "headers.request":{"set":{"X-Route":"open","X-Request-Id":"fixed"}},
            "headers.response":{"set":{"X-Policy":"open"}},
            "validate":json_validation()},
        "backend":{"pool":[{"url":format!("http://{backend}/backend")}],"tls":{"mode":"verify"}},
        "operations":[],"artifacts":[]}),
    ])
    .await;
    assert!(
        snapshot.complete(),
        "no operations is a route with no contract, not an unsupported one"
    );
    let address = gateway_at(snapshot).await;
    for (method, path, body) in [
        ("GET", "/open/pets/1?x=1", ""),
        ("DELETE", "/open", ""),
        ("POST", "/open/anything/at/all", "{\"a\":1}"),
    ] {
        let (status, headers, text) = exchange(
            method,
            format!("http://{address}{path}"),
            &[
                ("content-type", "application/json"),
                ("x-request-id", "abc"),
            ],
            body,
        )
        .await;
        assert_eq!(status, Status::OK, "{method} {path}: {text}");
        assert_eq!(
            headers["x-policy"], "open",
            "route-level response headers still apply"
        );
        assert!(
            text.contains("route=open"),
            "the route's request headers still apply: {text}"
        );
        // The caller's id survives a rule on x-request-id.
        assert!(text.contains("request-id=abc"), "{text}");
    }
}

#[tokio::test]
async fn a_soap_route_whose_operations_have_no_schema_still_matches_its_envelope() {
    let backend = echo_backend().await;
    let snapshot = compile(vec![
        json!({"kind":"soap","soap":{"version":"1.1"},"host":"*",
        "basePath":"/soap","lifecycle":"active",
        "policy":{"validate":{"request":"blocking","response":"disabled","body":true,
            "always":{"maxBodyBytes":512,"maxDepth":8,"contentType":["text/xml"],
                "json":{"duplicateKeys":"reject","maxArrayLength":2},"xml":{"maxElements":16}}}},
        "backend":{"pool":[{"url":format!("http://{backend}/backend")}],"tls":{"mode":"verify"}},
        "operations":[{"id":"ping","method":"POST","template":"/","element":"Ping",
            "soapAction":"urn:ping","schemaState":"no-schema"}],
        "artifacts":[]}),
    ])
    .await;
    assert!(
        snapshot.complete(),
        "a SOAP route with no schema is served, not refused"
    );
    let address = gateway_at(snapshot).await;
    // Unvalidated, but the body still names an operation and the SOAPAction still has to agree.
    let (status, _, text) = soap_post(address, "urn:ping", "Ping").await;
    assert_eq!(status, Status::OK, "{text}");
    assert!(text.contains("POST /backend"), "{text}");
    let (status, _, _) = soap_post(address, "urn:other", "Ping").await;
    assert_eq!(
        status,
        Status::BAD_REQUEST,
        "a declared action that disagrees is refused"
    );
    let (status, _, _) = soap_post(address, "urn:ping", "Pong").await;
    assert_eq!(
        status,
        Status::BAD_REQUEST,
        "a body element the API does not declare is refused"
    );
}

/// A SOAP 1.1 call to `/soap` whose body is one empty operation element.
async fn soap_post(
    address: SocketAddr,
    action: &str,
    element: &str,
) -> (Status, HeaderMap, String) {
    let envelope = format!(
        "<soap:Envelope xmlns:soap=\"http://schemas.xmlsoap.org/soap/envelope/\">\
         <soap:Body><{element}/></soap:Body></soap:Envelope>"
    );
    exchange(
        "POST",
        format!("http://{address}/soap"),
        &[
            ("content-type", "text/xml; charset=utf-8"),
            ("soapaction", action),
        ],
        &envelope,
    )
    .await
}

#[tokio::test]
async fn no_op_transforms_are_accepted_and_soap_to_json_needs_a_soap_route() {
    let backend = echo_backend().await;
    let snapshot = compile(vec![
        route_with_policy(backend, "/empty", "rest", json!({"transform":{}})),
        route_with_policy(
            backend,
            "/response-none",
            "rest",
            json!({"transform":{"response":"none"}}),
        ),
        route_with_policy(
            backend,
            "/both-none",
            "rest",
            json!({"transform":{"request":"none","response":"none"}}),
        ),
        route_with_policy(
            backend,
            "/soap-empty",
            "soap",
            json!({"transform":{"request":"none"}}),
        ),
        route_with_policy(
            backend,
            "/soap-json",
            "soap",
            json!({"transform":{"response":"soap-to-json"}}),
        ),
        route_with_policy(
            backend,
            "/rest-soap-json",
            "rest",
            json!({"transform":{"response":"soap-to-json"}}),
        ),
        route_with_policy(
            backend,
            "/request-json",
            "rest",
            json!({"transform":{"request":"soap-to-json"}}),
        ),
    ])
    .await;
    for base in [
        "/empty",
        "/response-none",
        "/both-none",
        "/soap-empty",
        "/soap-json",
    ] {
        assert_eq!(
            refusal(&snapshot, base),
            None,
            "{base} is a no-op or a SOAP transform"
        );
    }
    assert_eq!(
        refusal(&snapshot, "/rest-soap-json"),
        Some("unsupported transform policy")
    );
    assert_eq!(
        refusal(&snapshot, "/request-json"),
        Some("unsupported transform policy")
    );
}

#[tokio::test]
async fn passthrough_combinations_follow_what_the_gateway_runs() {
    let backend = echo_backend().await;
    let cache = json!({"ttlSec": 30, "maxBodyBytes": 1024});
    let snapshot = compile(vec![
        route_with_policy(
            backend,
            "/rest-sse",
            "rest",
            json!({"passthrough":{"sse":true}}),
        ),
        route_with_policy(
            backend,
            "/soap-sse",
            "soap",
            json!({"passthrough":{"sse":true}}),
        ),
        route_with_policy(
            backend,
            "/soap-ws",
            "soap",
            json!({"passthrough":{"websocket":true}}),
        ),
        route_with_policy(
            backend,
            "/mcp-ws",
            "mcp",
            json!({"passthrough":{"websocket":true,"sse":true}}),
        ),
        route_with_policy(
            backend,
            "/mcp-sse",
            "mcp",
            json!({"passthrough":{"sse":true}}),
        ),
        route_with_policy(
            backend,
            "/rest-sse-cache",
            "rest",
            json!({"passthrough":{"sse":true},"cache":cache}),
        ),
        route_with_operations(
            backend,
            "/rest-sse-scoped-cache",
            "rest",
            json!({"passthrough":{"sse":true},"operations[\"ping\"].cache":cache}),
            json!([{"id":"ping","method":"GET","template":"/ping","schemaState":"no-schema"}]),
        ),
        route_with_policy(
            backend,
            "/rest-ws-cache",
            "rest",
            json!({"passthrough":{"websocket":true},"cache":cache}),
        ),
    ])
    .await;
    for base in ["/rest-sse", "/soap-sse", "/mcp-sse"] {
        assert_eq!(refusal(&snapshot, base), None, "{base} streams its answer");
    }
    for base in ["/soap-ws", "/mcp-ws"] {
        assert_eq!(
            refusal(&snapshot, base),
            Some("unsupported stream policy combination"),
            "{base}: only a REST route can be upgraded"
        );
    }
    for base in [
        "/rest-sse-cache",
        "/rest-sse-scoped-cache",
        "/rest-ws-cache",
    ] {
        assert_eq!(
            refusal(&snapshot, base),
            Some("unsupported stream policy combination"),
            "{base}: a cache would replay a body in place of a stream"
        );
    }
}

#[tokio::test]
async fn a_stream_beside_an_operation_validation_nothing_would_read_refuses_that_operation_only() {
    let backend = echo_backend().await;
    let operations = json!([
        {"id":"read","method":"GET","template":"/x","schemaState":"no-schema"},
        {"id":"other","method":"GET","template":"/y","schemaState":"no-schema"}]);
    let route = |base: &str, passthrough: Value, validate: Value| {
        let mut policy = json!({"operations[\"read\"].validate":validate});
        if !passthrough.is_null() {
            policy["passthrough"] = passthrough;
        }
        route_with_operations(backend, base, "rest", policy, operations.clone())
    };
    let snapshot = compile(vec![
        route("/sse", json!({"sse":true}), json!({"response":"blocking"})),
        route("/warns", json!({"sse":true}), json!({"response":"warning"})),
        route(
            "/ws",
            json!({"websocket":true}),
            json!({"request":"blocking"}),
        ),
        route(
            "/sse-request",
            json!({"sse":true}),
            json!({"request":"blocking"}),
        ),
        route(
            "/ws-off",
            json!({"websocket":true}),
            json!({"request":"disabled"}),
        ),
        route("/plain", Value::Null, json!({"response":"blocking"})),
    ])
    .await;
    let refused = |base: &str, path: &str| {
        let rules = snapshot.route("example.test", base).unwrap().rules.as_ref();
        let Ok(rules) = rules else {
            panic!("{base}: the route itself is served")
        };
        let operation = rules.operation(&hyper::Method::GET, path).unwrap();
        operation.rules.as_ref().err().copied()
    };
    for base in ["/sse", "/warns", "/ws"] {
        assert_eq!(
            refused(base, "/x"),
            Some("unsupported stream policy combination"),
            "{base}: the stream would run under a check that never reads it"
        );
        assert_eq!(refused(base, "/y"), None, "{base}: its sibling is served");
    }
    for base in ["/sse-request", "/ws-off", "/plain"] {
        assert_eq!(refused(base, "/x"), None, "{base}: nothing is promised");
    }
}

#[tokio::test]
async fn operation_validate_with_a_removed_key_refuses_that_operation_only() {
    // maxConcurrent, onSaturated and logEvents were removed from the vocabulary: no gateway read
    // them, and the control plane no longer writes them, so one arriving is refused, not skipped.
    // The refusal is the operation's own: its sibling operation on the same API is still served.
    let backend = echo_backend().await;
    let snapshot = compile(vec![
        json!({"kind":"rest","host":"*","basePath":"/scoped","lifecycle":"active",
        "policy":{
            "validate":json_validation(),
            "operations[\"read\"].validate":{"maxConcurrent":4}},
        "backend":{"pool":[{"url":format!("http://{backend}/backend")}],"tls":{"mode":"verify"}},
        "operations":[
            {"id":"read","method":"GET","template":"/x","schemaState":"no-schema"},
            {"id":"other","method":"GET","template":"/y","schemaState":"no-schema"}],
        "artifacts":[]}),
    ])
    .await;
    let rules = snapshot
        .route("example.test", "/scoped")
        .unwrap()
        .rules
        .as_ref()
        .ok()
        .unwrap();
    let refused = rules
        .operation(&hyper::Method::GET, "/x")
        .expect("the declared operation");
    let reason = format!("{:?}", refused.rules.as_ref().err());
    assert!(
        reason.contains("unsupported operation validation policy"),
        "{reason}"
    );
    let served = rules
        .operation(&hyper::Method::GET, "/y")
        .expect("the sibling operation");
    assert!(served.rules.is_ok(), "the API's other operation is served");
}

#[test]
fn header_rules_may_name_end_to_end_headers_but_not_the_hops_framing() {
    use crate::config::parse_header;
    for name in [
        "content-type",
        "x-request-id",
        "accept-language",
        "x-tenant",
    ] {
        assert!(
            parse_header(name).is_ok(),
            "{name} is end-to-end, so a rule may name it"
        );
    }
    for name in [
        "connection",
        "keep-alive",
        "te",
        "trailer",
        "transfer-encoding",
        "upgrade",
        "content-length",
        "content-encoding",
        "host",
        "proxy-authorization",
        "proxy-connection",
    ] {
        assert!(
            parse_header(name).is_err(),
            "{name} belongs to the hop, so a rule may not name it"
        );
    }
}

#[tokio::test]
async fn jwt_algorithms_and_jwks_cache_are_bound_to_the_registered_issuer() {
    use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD as b64};
    use bearer::{JwksCache, Jwt};
    use ring::{
        rand::SystemRandom,
        signature::{ECDSA_P256_SHA256_FIXED_SIGNING, EcdsaKeyPair, KeyPair},
    };

    let random = SystemRandom::new();
    let algorithm = &ECDSA_P256_SHA256_FIXED_SIGNING;
    let key = EcdsaKeyPair::generate_pkcs8(algorithm, &random).unwrap();
    let key = EcdsaKeyPair::from_pkcs8(algorithm, key.as_ref(), &random).unwrap();
    let point = key.public_key().as_ref();
    let jwks = json!({"keys":[{"kid":"test-key","kty":"EC","crv":"P-256","alg":"ES256",
        "x":b64.encode(&point[1..33]),"y":b64.encode(&point[33..])}]})
    .to_string();
    let calls = Arc::new(AtomicUsize::new(0));
    let (endpoint, server) = local_http({
        let calls = calls.clone();
        move |request, _| {
            assert_eq!(request.uri().path(), "/keys");
            let body = jwks.clone();
            calls.fetch_add(1, Relaxed);
            async move { response(Status::OK, "application/json", body.into()) }
        }
    })
    .await;
    let issuers = serde_json::from_value(json!({"demo":{
        "issuer":"urn:test","jwksUrl":format!("http://{endpoint}/keys"),
        "algorithms":["ES256","RS256","RS384","RS512","PS256","ES384"],
        "audienceDefault":["test-api"]
    }}))
    .unwrap();
    let mut keys = JwksCache::default();
    let with_scope = Jwt::compile(
        &json!({"issuerRef":"demo","requiredScopes":["read"]}),
        &issuers,
        60,
        &mut keys,
    )
    .unwrap();
    let other = Jwt::compile(
        &json!({"issuerRef":"demo","requiredScopes":["write"]}),
        &issuers,
        60,
        &mut keys,
    )
    .unwrap();
    let authorize_header = |alg: &str| {
        let protected = json!({"alg":alg,"kid":"test-key"}).to_string();
        let exp = time::OffsetDateTime::now_utc().unix_timestamp() + 120;
        let claims =
            json!({"iss":"urn:test","aud":"test-api","exp":exp,"scope":"read"}).to_string();
        let message = format!("{}.{}", b64.encode(protected), b64.encode(claims));
        let signature = key.sign(&random, message.as_bytes()).unwrap();
        let mut headers = HeaderMap::new();
        headers.insert(
            header::AUTHORIZATION,
            HeaderValue::from_str(&format!(
                "Bearer {message}.{}",
                b64.encode(signature.as_ref())
            ))
            .unwrap(),
        );
        headers
    };
    let transport = IdentityTransport::new(None);
    let http = client();
    let valid = authorize_header("ES256");
    let (allowed, denied) = tokio::join!(
        with_scope.authorize(&valid, &transport, &http),
        other.authorize(&valid, &transport, &http),
    );
    assert_eq!(allowed.unwrap().scopes, ["read"]);
    assert_eq!(denied.unwrap_err().0, Status::FORBIDDEN);
    assert_eq!(calls.load(Relaxed), 1);
    for wrong in ["none", "RS256", "ES384"] {
        let mismatch = authorize_header(wrong);
        assert_eq!(
            with_scope
                .authorize(&mismatch, &transport, &http)
                .await
                .unwrap_err()
                .0,
            Status::UNAUTHORIZED
        );
    }
    assert_eq!(calls.load(Relaxed), 1);
    server.abort();

    // The next document keeps the set, with the provider gone, and only for the address it was read from.
    let mut next = keys.carried();
    let later = Jwt::compile(&json!({"issuerRef":"demo"}), &issuers, 60, &mut next).unwrap();
    assert!(later.authorize(&valid, &transport, &http).await.is_ok());
    let moved = serde_json::from_value(json!({"demo":{
        "issuer":"urn:test","jwksUrl":"http://127.0.0.1:1/keys",
        "algorithms":["ES256","RS256","RS384","RS512","PS256","ES384"],
        "audienceDefault":["test-api"]
    }}))
    .unwrap();
    let elsewhere = Jwt::compile(
        &json!({"issuerRef":"demo"}),
        &moved,
        60,
        &mut keys.carried(),
    )
    .unwrap();
    assert_eq!(
        elsewhere
            .authorize(&valid, &transport, &http)
            .await
            .unwrap_err()
            .0,
        Status::SERVICE_UNAVAILABLE
    );

    // A key set that cannot be read says nothing about the token, also for the ones that come within the
    // cooldown and do not ask again (review 2026-12-23, round 6).
    let gone = serde_json::from_value(json!({"demo":{
        "issuer":"urn:test","jwksUrl":"http://127.0.0.1:1/keys","algorithms":["ES256"],
        "audienceDefault":["test-api"]
    }}))
    .unwrap();
    let mut empty = JwksCache::default();
    let unreachable = Jwt::compile(&json!({"issuerRef":"demo"}), &gone, 60, &mut empty).unwrap();
    for _ in 0..2 {
        assert_eq!(
            unreachable
                .authorize(&valid, &transport, &http)
                .await
                .unwrap_err()
                .0,
            Status::SERVICE_UNAVAILABLE
        );
    }
}

/// Review 2026-12-23, slice 7: the fetch belongs to the issuer or the provider, not to the caller that
/// started it. Ended with its caller, a key set left every token refused for the cooldown, and a token
/// endpoint slower than its callers' patience never brought a token.
#[tokio::test]
async fn an_identity_fetch_outlives_the_caller_that_started_it() {
    use backend_auth::{BackendAuth, TokenClients};
    use bearer::{JwksCache, Jwt};

    let calls = Arc::new(AtomicUsize::new(0));
    let (endpoint, server) = local_http({
        let calls = calls.clone();
        move |request, _| {
            calls.fetch_add(1, Relaxed);
            let body = match request.uri().path() {
                "/token" => json!({"access_token":"slow"}),
                _ => json!({"keys":[{"kid":"other","kty":"EC","crv":"P-256","alg":"ES256",
                    "x":"A".repeat(43),"y":"A".repeat(43)}]}),
            };
            async move {
                tokio::time::sleep(Duration::from_millis(200)).await;
                response(Status::OK, "application/json", body.to_string().into())
            }
        }
    })
    .await;
    let transport = IdentityTransport::new(None);
    let http = client();
    let hurried = Duration::from_millis(50);

    let refs = serde_json::from_value(json!({"tokenProviders":{"demo":{
        "tokenUrl":format!("http://{endpoint}/token"),"grant":"client_credentials",
        "credential":"user:pass"
    }}}))
    .unwrap();
    let unit = json!({"type":"oauth2-client-credentials","tokenProviderRef":"demo"});
    let mut clients = TokenClients::new();
    let auth = BackendAuth::compile(&unit, &refs, false, &mut clients)
        .unwrap()
        .unwrap();
    let oauth = auth.oauth().unwrap();
    assert!(
        tokio::time::timeout(hurried, oauth.token(&transport, &http))
            .await
            .is_err()
    );
    // A document published while the token is being fetched waits for that fetch, too.
    let mut during = backend_auth::carried(&clients);
    let published = BackendAuth::compile(&unit, &refs, false, &mut during)
        .unwrap()
        .unwrap();
    let grant = oauth.token(&transport, &http).await.unwrap();
    let same = published.oauth().unwrap().token(&transport, &http).await;
    assert!(Arc::ptr_eq(&grant, &same.unwrap()));
    assert_eq!(
        (grant.header.to_str().unwrap(), calls.load(Relaxed)),
        ("Bearer slow", 1)
    );
    // The next document keeps the token, and one that changed the provider's credential does not.
    let mut next = backend_auth::carried(&clients);
    let later = BackendAuth::compile(&unit, &refs, false, &mut next)
        .unwrap()
        .unwrap();
    let kept = later.oauth().unwrap().token(&transport, &http).await;
    assert!(Arc::ptr_eq(&grant, &kept.unwrap()));
    let rotated = serde_json::from_value(json!({"tokenProviders":{"demo":{
        "tokenUrl":format!("http://{endpoint}/token"),"grant":"client_credentials",
        "credential":"user:new"
    }}}))
    .unwrap();
    let changed = BackendAuth::compile(&unit, &rotated, false, &mut next)
        .unwrap()
        .unwrap();
    let new = changed.oauth().unwrap().token(&transport, &http).await;
    assert!(!Arc::ptr_eq(&grant, &new.unwrap()));

    let issuers = serde_json::from_value(json!({"demo":{
        "issuer":"urn:test","jwksUrl":format!("http://{endpoint}/keys"),"algorithms":["ES256"]
    }}))
    .unwrap();
    let mut keys = JwksCache::default();
    let jwt = Jwt::compile(&json!({"issuerRef":"demo"}), &issuers, 60, &mut keys).unwrap();
    let mut headers = HeaderMap::new();
    let encode = |value: Value| {
        use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
        URL_SAFE_NO_PAD.encode(value.to_string())
    };
    let exp = time::OffsetDateTime::now_utc().unix_timestamp() + 120;
    let token = format!(
        "Bearer {}.{}.AAAA",
        encode(json!({"alg":"ES256","kid":"unknown"})),
        encode(json!({"iss":"urn:test","exp":exp}))
    );
    headers.insert(header::AUTHORIZATION, token.parse().unwrap());
    let before = calls.load(Relaxed);
    assert!(
        tokio::time::timeout(hurried, jwt.authorize(&headers, &transport, &http))
            .await
            .is_err()
    );
    // The set arrives although its caller has gone, also for a document published before it did.
    let mut next = keys.carried();
    let later = Jwt::compile(&json!({"issuerRef":"demo"}), &issuers, 60, &mut next).unwrap();
    assert_eq!(
        later
            .authorize(&headers, &transport, &http)
            .await
            .unwrap_err()
            .0,
        Status::UNAUTHORIZED
    );
    assert_eq!(calls.load(Relaxed), before + 1);
    server.abort();
}

#[tokio::test]
async fn backend_oauth_shares_cold_fetches_and_old_rejections_keep_new_grants() {
    use backend_auth::{BackendAuth, TokenClients};

    let calls = Arc::new(AtomicUsize::new(0));
    let (endpoint, server) = local_http({
        let calls = calls.clone();
        move |request, _| {
            let calls = calls.clone();
            async move {
                assert_eq!(request.method(), "POST");
                assert_eq!(
                    request.headers()[header::AUTHORIZATION],
                    "Basic dXNlcjpwYXNz"
                );
                let mut body = request.into_body();
                assert_eq!(
                    collect(&mut body, 1024, true).await.unwrap(),
                    "grant_type=client_credentials&scope=write+test"
                );
                tokio::time::sleep(Duration::from_millis(10)).await;
                let generation = calls.fetch_add(1, Relaxed) + 1;
                if generation == 3 {
                    return response(Status::SERVICE_UNAVAILABLE, "application/json", "{}".into());
                }
                response(
                    Status::OK,
                    "application/json",
                    json!({"access_token":format!("token-{generation}")})
                        .to_string()
                        .into(),
                )
            }
        }
    })
    .await;
    let refs = serde_json::from_value(json!({"tokenProviders":{"demo":{
        "tokenUrl":format!("http://{endpoint}/token"),"grant":"client_credentials",
        "scope":"write test","credential":"user:pass"
    }}}))
    .unwrap();
    let mut clients = TokenClients::new();
    let default_scope = BackendAuth::compile(
        &json!({
            "type":"oauth2-client-credentials","tokenProviderRef":"demo"
        }),
        &refs,
        false,
        &mut clients,
    )
    .unwrap()
    .unwrap();
    let explicit_scope = BackendAuth::compile(
        &json!({
            "type":"oauth2-client-credentials","tokenProviderRef":"demo","scope":"write test"
        }),
        &refs,
        false,
        &mut clients,
    )
    .unwrap()
    .unwrap();
    let a = default_scope.oauth().unwrap();
    let b = explicit_scope.oauth().unwrap();
    let transport = IdentityTransport::new(None);
    let http = client();
    let get_a = || a.token(&transport, &http);
    let get_b = || b.token(&transport, &http);
    let (first, shared, other) = tokio::join!(get_a(), get_b(), get_a());
    let first = first.unwrap();
    assert!(Arc::ptr_eq(&first, &shared.unwrap()));
    assert!(Arc::ptr_eq(&first, &other.unwrap()));
    assert_eq!(first.header, "Bearer token-1");
    a.reject(Status::UNAUTHORIZED, &first);
    let second = get_b().await.unwrap();
    assert_eq!(second.header, "Bearer token-2");
    a.reject(Status::FORBIDDEN, &first);
    assert!(Arc::ptr_eq(&second, &get_a().await.unwrap()));
    a.reject(Status::OK, &second);
    assert!(Arc::ptr_eq(&second, &get_b().await.unwrap()));
    a.reject(Status::FORBIDDEN, &second);
    let (failed, shared) = tokio::join!(get_a(), get_b());
    assert!(failed.is_err() && shared.is_err());
    assert_eq!(calls.load(Relaxed), 3);
    server.abort();
}

#[tokio::test]
async fn rest_policies_and_coverage_follow_live_snapshots() {
    use tokio::sync::Notify;

    let entered = Arc::new(Notify::new());
    let release = Arc::new(Notify::new());
    let calls = Arc::new(AtomicUsize::new(0));
    let (origin, origin_server) = local_http({
        let (entered, release, calls) = (entered.clone(), release.clone(), calls.clone());
        move |request, _| {
            let (entered, release, calls) = (entered.clone(), release.clone(), calls.clone());
            async move {
                calls.fetch_add(1, Relaxed);
                assert!(request.headers().get("authorization").is_none());
                assert!(request.headers().get("x-subscription-key").is_none());
                assert_eq!(
                    request
                        .headers()
                        .get_all("x-order")
                        .iter()
                        .collect::<Vec<_>>(),
                    ["set", "append"]
                );
                let uri = request.uri().to_string();
                if uri.ends_with("/paused?who=caller") {
                    entered.notify_one();
                    release.notified().await;
                }
                if uri.ends_with("/slow") {
                    tokio::time::sleep(Duration::from_millis(100)).await;
                }
                let body = if request.method() == "HEAD" {
                    Bytes::new()
                } else {
                    uri.into()
                };
                response(Status::OK, "text/plain", body)
            }
        }
    })
    .await;

    let artifact = json!({"kind":"json-schema","defs":{"text":{"type":["string"]}},
        "operations":{
            "template":{"state":"no-schema"},
            "literal":{"state":"ok","request":{"required":true,"content":{"application/json":"text"}}},
            "read":{"state":"no-schema"},
            "head":{"state":"no-schema"},
            "lenient":{"state":"unsupported-schema",
                "reason":"application/json: \"$ref\" is not supported — \"#/components/schemas/Error1\" does not resolve inside the document"}
        }
    }).to_string();
    let hash = format!("sha256:{:x}", crate::digest::sha256(artifact.as_bytes()));
    let json_key = |key: &str| format!("sha256:{:x}", crate::digest::sha256(key.as_bytes()));
    let document = json!({"configVersion":8,
        "settings":{"maxBodyBytes":1024,"blockingBufferBudgetBytes":4096,"maxConcurrentRequests":16},
        "limits":{"xml":{"maxBytes":1024,"maxElements":16,"maxDepth":8},"validation":{"maxBodyBytes":1024}},
        "subscriptions":[{"productId":"allowed","keyHashes":[json_key("good+key")]},
                        {"productId":"other","keyHashes":[json_key("other-key")]}],
        "routes":[{"kind":"rest","host":"*","basePath":"/rest","lifecycle":"published",
            "productIds":["allowed"],
            "policy":{
                "rewrite":{"stripBasePath":false},
                "auth.subscriptionKey":{"in":"header","name":"x-subscription-key"},
                "headers.request":{"remove":["x-order"],"set":{"X-Order":"set"},
                    "append":{"X-Order":"append"},"skip":{"X-Order":"skip"}},
                "headers.response":{"set":{"X-Policy":"original"}},
                "timeoutMs":1000,
                "operations[\"literal\"].validate":{"request":"blocking"},
                "operations[\"lenient\"].validate":{"request":"blocking","response":"blocking"},
                "operations[\"head\"].timeoutMs":10,
                "validate":{"request":"disabled","response":"disabled","body":true,
                    "always":{"maxBodyBytes":512,"maxDepth":8,"contentType":["application/json"],
                    "json":{"duplicateKeys":"reject","maxArrayLength":2},"xml":{"maxElements":16}}}},
            "backend":{"pool":[{"url":format!("http://{origin}/backend")}],"tls":{"mode":"verify"}},
            "operations":[{"id":"template","method":"POST","template":"/{value}"},
                {"id":"literal","method":"POST","template":"/literal"},
                {"id":"lenient","method":"POST","template":"/lenient"},
                {"id":"read","method":"GET","template":"/slow"},
                {"id":"head","method":"HEAD","template":"/slow"}],
            "artifacts":[{"kind":"json-schema","digest":hash}]}]});
    // One sealed document per phase, so each carries the digest its content hashes to.
    let phases: Arc<Vec<Value>> = Arc::new(
        (0..3)
            .map(|phase| {
                let mut document = document.clone();
                if phase > 0 {
                    document["routes"][0]["policy"]["headers.response"]["set"]["X-Policy"] =
                        json!("updated");
                    document["routes"][0]["policy"]["auth.subscriptionKey"] =
                        json!({"in":"query","name":"key"});
                }
                if phase == 1 {
                    document["routes"][0]["lifecycle"] = json!("deprecated");
                    document["routes"][0]["sunsetAt"] = json!("2027-01-03T02:03:04+01:00");
                    document["routes"][0]["backend"] = json!({
                        "rule":"round-robin",
                        "pool":[{"url":format!("http://{origin}/backend"),"weight":2},
                                {"url":format!("http://{origin}/secondary")}],
                        "tls":{"mode":"verify"}
                    });
                    document["routes"][0]["policy"]["operations[\"literal\"].validate"] =
                        json!({"request":"future-mode"});
                }
                if phase == 2 {
                    document["subscriptions"][0]["keyHashes"] = json!([]);
                }
                sealed(document)
            })
            .collect(),
    );
    let digests: Vec<String> = phases
        .iter()
        .map(|document| document["digest"].as_str().unwrap().to_owned())
        .collect();
    let versions = Arc::new(AtomicUsize::new(0));
    let reported_block = Arc::new(Notify::new());
    let (control, control_server) = local_http({
        let versions = versions.clone();
        let reported_block = reported_block.clone();
        let phases = phases.clone();
        move |request, _| {
            assert_eq!(request.headers()["authorization"], "Bearer test-control");
            let versions = versions.clone();
            let reported_block = reported_block.clone();
            let phases = phases.clone();
            let artifact = artifact.clone();
            async move {
                if request.uri().path() != "/api/gateway/poll" {
                    return response(Status::OK, "application/json", artifact.into());
                }
                let phase = versions.load(Relaxed);
                let document = phases[phase].clone();
                let digest = document["digest"].as_str().unwrap().to_owned();
                let raw = collect(&mut request.into_body(), 4096, true).await.unwrap();
                let poll: Value = serde_json::from_slice(&raw).unwrap();
                assert!(
                    poll["instance"]["startedAt"]
                        .as_str()
                        .is_some_and(|s| s.ends_with('Z'))
                );
                if phase == 1
                    && poll["instance"]["activationBlocked"]
                        == "this gateway version cannot serve all of it: 0 routes and 1 operation not supported"
                {
                    assert!(poll["instance"]["requestsTotal"].as_u64().unwrap() >= 8);
                    reported_block.notify_one();
                }
                if poll["instance"]["activeDigest"] == digest {
                    return response(
                        Status::OK,
                        "application/json",
                        r#"{"wireVersion":8,"unchanged":true}"#.into(),
                    );
                }
                response(
                    Status::OK,
                    "application/json",
                    json!({"wireVersion":8,"config":document})
                        .to_string()
                        .into(),
                )
            }
        }
    })
    .await;
    let gateway = test_gateway("live-policies").body_buffers().build_arc();
    let polls = tokio::spawn({
        let gateway = gateway.clone();
        async move {
            gateway
                .follow(
                    Control::new(
                        format!("http://{control}"),
                        HeaderValue::from_static("Bearer test-control"),
                        "test".into(),
                        gateway.run_id.clone(),
                        ControlClient::Http(client()),
                    )
                    .with_status(gateway.poll.clone()),
                    Duration::from_millis(10),
                )
                .await;
        }
    });
    let (address, gateway_server) = local_http({
        let gateway = gateway.clone();
        move |request, peer| {
            let gateway = gateway.clone();
            async move { gateway.handle(request, IngressPeer::Tcp(peer.ip())).await }
        }
    })
    .await;
    let requester = client();
    let wait = |phase: usize| {
        let requester = requester.clone();
        let expected = digests[phase].clone();
        async move {
            timeout(Duration::from_secs(3), async {
                loop {
                    let mut reply = send(&requester, address, "GET", "/readyz", None, "").await;
                    let status = reply.status();
                    let body = collect(reply.body_mut(), 4096, true).await.unwrap();
                    let health: Value = serde_json::from_slice(&body).unwrap();
                    if health["configDigest"] == expected.as_str() {
                        assert_eq!(health["runId"], "live-policies");
                        break (status, health);
                    }
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
            })
            .await
            .unwrap()
        }
    };
    assert_eq!(wait(0).await.0, Status::OK);
    for (key, status) in [
        (None, Status::UNAUTHORIZED),
        (Some("other-key"), Status::FORBIDDEN),
    ] {
        assert_eq!(
            send(&requester, address, "POST", "/rest/example", key, "[]")
                .await
                .status(),
            status
        );
    }
    for (path, body) in [
        ("/rest/literal", "[]"),
        ("/rest/example", r#"{"a":1,"\u0061":2}"#),
        ("/rest/example", "[1,2,3]"),
    ] {
        assert_eq!(
            send(&requester, address, "POST", path, Some("good+key"), body)
                .await
                .status(),
            Status::BAD_REQUEST
        );
    }
    assert_eq!(calls.load(Relaxed), 0);
    // An operation the control plane could not compile a schema for is served unvalidated, and
    // does not count against full coverage: phase 0 above was ready with it in the estate.
    let mut lenient = send(
        &requester,
        address,
        "POST",
        "/rest/lenient",
        Some("good+key"),
        r#"{"name":42}"#,
    )
    .await;
    assert_eq!(lenient.status(), Status::OK);
    assert_eq!(
        collect(lenient.body_mut(), 4096, true).await.unwrap(),
        "/backend/rest/lenient"
    );
    assert_eq!(
        send(
            &requester,
            address,
            "HEAD",
            "/rest/slow",
            Some("good+key"),
            ""
        )
        .await
        .status(),
        Status::GATEWAY_TIMEOUT
    );
    assert_eq!(
        send(
            &requester,
            address,
            "GET",
            "/rest/slow",
            Some("good+key"),
            ""
        )
        .await
        .status(),
        Status::OK
    );
    let in_flight = tokio::spawn({
        let requester = requester.clone();
        async move {
            send(
                &requester,
                address,
                "POST",
                "/rest/paused?who=caller",
                Some("good+key"),
                "[]",
            )
            .await
        }
    });
    timeout(Duration::from_secs(2), entered.notified())
        .await
        .unwrap();
    versions.store(1, Relaxed);
    let (status, health) = wait(1).await;
    assert_eq!(status, Status::SERVICE_UNAVAILABLE);
    assert_eq!(health["supportedRoutes"], 1);
    assert_eq!(health["unsupportedRoutes"], 0);
    assert_eq!(health["unsupportedOperations"], 1);
    timeout(Duration::from_secs(2), reported_block.notified())
        .await
        .unwrap();
    release.notify_one();
    let original = in_flight.await.unwrap();
    assert_eq!(original.headers()["x-policy"], "original");
    assert!(!original.headers().contains_key("deprecation"));
    let rejected = send(
        &requester,
        address,
        "POST",
        "/rest/literal?key=good%2Bkey",
        None,
        "[]",
    )
    .await;
    assert_eq!(rejected.status(), Status::SERVICE_UNAVAILABLE);
    assert_eq!(rejected.headers()["deprecation"], "true");
    assert_eq!(
        rejected.headers()["sunset"],
        "Sun, 03 Jan 2027 01:03:04 GMT"
    );
    let mut new_request = send(
        &requester,
        address,
        "POST",
        "/rest/example?%6bey=good%2Bkey&key=also-private&who=caller",
        None,
        "[]",
    )
    .await;
    assert_eq!(new_request.status(), Status::OK);
    assert_eq!(new_request.headers()["x-policy"], "updated");
    assert_eq!(new_request.headers()["deprecation"], "true");
    assert_eq!(
        collect(new_request.body_mut(), 4096, true).await.unwrap(),
        "/backend/rest/example?who=caller"
    );
    for selected in ["/secondary", "/backend"] {
        let mut reply = send(
            &requester,
            address,
            "POST",
            "/rest/example?key=good%2Bkey",
            None,
            "[]",
        )
        .await;
        assert_eq!(reply.status(), Status::OK);
        assert_eq!(
            collect(reply.body_mut(), 4096, true).await.unwrap(),
            format!("{selected}/rest/example")
        );
    }
    versions.store(2, Relaxed);
    assert_eq!(wait(2).await.0, Status::OK);
    assert_eq!(
        send(
            &requester,
            address,
            "POST",
            "/rest/example?key=good%2Bkey",
            None,
            "[]"
        )
        .await
        .status(),
        Status::UNAUTHORIZED
    );
    assert_eq!(calls.load(Relaxed), 7);
    polls.abort();
    gateway_server.abort();
    control_server.abort();
    origin_server.abort();
}

type Requests = Arc<std::sync::Mutex<Vec<(String, Bytes)>>>;

/// An origin that answers 503 to its first `failures` requests and 200 after, recording each request's
/// method and body.
async fn flaky_origin(failures: usize) -> (SocketAddr, Requests) {
    let seen: Requests = Arc::default();
    let (address, _) = local_http({
        let seen = seen.clone();
        move |request, _| {
            let seen = seen.clone();
            async move {
                let method = request.method().to_string();
                let body = collect(&mut request.into_body(), 4096, true).await.unwrap();
                let answer_503 = {
                    let mut calls = seen.lock().unwrap();
                    calls.push((method, body));
                    calls.len() <= failures
                };
                if answer_503 {
                    response(
                        Status::SERVICE_UNAVAILABLE,
                        "text/plain",
                        Bytes::from_static(b"busy"),
                    )
                } else {
                    response(Status::OK, "text/plain", Bytes::from_static(b"ok"))
                }
            }
        }
    })
    .await;
    (address, seen)
}

/// A REST route to `origin` with the given policy and operations. Every route carries a validation
/// policy, which a REST route must have to be served at all; a JSON body is buffered by it, and any
/// other body streams.
fn retry_route(origin: SocketAddr, mut policy: Value, operations: Value) -> Value {
    policy["validate"] = json!({"request":"disabled","response":"disabled","body":true,
        "always":{"maxBodyBytes":1024,"maxDepth":8,"contentType":["application/json","text/plain"],
            "json":{"duplicateKeys":"reject","maxArrayLength":16},"xml":{"maxElements":16}}});
    json!({"kind":"rest","host":"*","basePath":"/rest","lifecycle":"published","resourceId":"items",
        "policy":policy,
        "backend":{"pool":[{"url":format!("http://{origin}")}],"tls":{"mode":"verify"}},
        "operations":operations})
}

/// A gateway serving `route` from a sealed document, once it has activated that document.
async fn gateway_serving(settings: Value, mut route: Value) -> SocketAddr {
    // Every operation is served without a schema (`no-schema`), which is what a route of plain
    // operations has; the artifact that says so is fetched by digest like any other.
    let states: serde_json::Map<String, Value> = route["operations"]
        .as_array()
        .unwrap()
        .iter()
        .map(|op| {
            (
                op["id"].as_str().unwrap().to_owned(),
                json!({"state":"no-schema"}),
            )
        })
        .collect();
    let artifact = json!({"kind":"json-schema","defs":{},"operations":states}).to_string();
    let hash = format!("sha256:{:x}", crate::digest::sha256(artifact.as_bytes()));
    route["artifacts"] = json!([{"kind":"json-schema","digest":hash}]);
    let document = sealed(json!({"configVersion":8,"settings":settings,
        "limits":{"xml":{"maxBytes":1024,"maxElements":16,"maxDepth":8},"validation":{"maxBodyBytes":1024}},
        "subscriptions":[],"routes":[route]}));
    let digest = document["digest"].as_str().unwrap().to_owned();
    let (control, _control_server) = local_http({
        let (document, artifact) = (document.clone(), artifact.clone());
        move |request, _| {
            let (document, artifact) = (document.clone(), artifact.clone());
            async move {
                if request.uri().path() != "/api/gateway/poll" {
                    return response(Status::OK, "application/json", artifact.into());
                }
                let raw = collect(&mut request.into_body(), 4096, true).await.unwrap();
                let poll: Value = serde_json::from_slice(&raw).unwrap();
                if poll["instance"]["activeDigest"] == document["digest"] {
                    return response(
                        Status::OK,
                        "application/json",
                        r#"{"wireVersion":8,"unchanged":true}"#.into(),
                    );
                }
                response(
                    Status::OK,
                    "application/json",
                    json!({"wireVersion":8,"config":document})
                        .to_string()
                        .into(),
                )
            }
        }
    })
    .await;
    let gateway = Arc::new(Gateway {
        active: ArcSwapOption::empty(),
        bytes: Arc::default(),
        body_buffers: Some(Arc::default()),
        gzip_direct_output: false,
        write_stall: Duration::from_secs(30),
        in_flight: Arc::default(),
        peak_in_flight: AtomicUsize::new(0),
        poll: Arc::default(),
        requests_total: AtomicUsize::new(0),
        served: AtomicUsize::new(0),
        id: AtomicUsize::new(0),
        run_id: "retry-policy".into(),
        name: "retry-policy".into(),
        log: None,
        telemetry: Arc::default(),
        client: client(),
        optimized: true,
        require_full_coverage: true,
        trusted_proxies: Vec::new(),
        unix_ingress: false,
        cert_headers: CertificateHeaders::default(),
        identity: IdentityTransport::new(None),
        counters: Arc::default(),
        streams: Arc::default(),
        stream_access: watch::channel(crate::streaming::Access::default()).0,
        serving_from_cache: AtomicBool::new(false),
        failures: std::array::from_fn(|_| AtomicUsize::new(0)),
        warning: Arc::default(),
        key_exchange: Arc::new(crate::key_exchange::Handshakes::new()),
    });
    tokio::spawn({
        let gateway = gateway.clone();
        async move {
            gateway
                .follow(
                    Control::new(
                        format!("http://{control}"),
                        HeaderValue::from_static("Bearer test-control"),
                        "test".into(),
                        gateway.run_id.clone(),
                        ControlClient::Http(client()),
                    )
                    .with_status(gateway.poll.clone()),
                    Duration::from_millis(10),
                )
                .await;
        }
    });
    let (address, _gateway_server) = local_http({
        let gateway = gateway.clone();
        move |request, peer| {
            let gateway = gateway.clone();
            async move { gateway.handle(request, IngressPeer::Tcp(peer.ip())).await }
        }
    })
    .await;
    let requester = client();
    timeout(Duration::from_secs(3), async {
        loop {
            let mut reply = send(&requester, address, "GET", "/readyz", None, "").await;
            let body = collect(reply.body_mut(), 4096, true).await.unwrap();
            let health: Value = serde_json::from_slice(&body).unwrap();
            if health["configDigest"] == digest.as_str() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    address
}

#[test]
fn a_retired_setting_in_the_environment_refuses_to_start() {
    let refused = crate::assert_no_retired_settings(|name| {
        (name == "VALIDATE_POOL_SIZE").then(|| "4".to_owned())
    })
    .unwrap_err()
    .to_string();
    assert!(
        refused.contains("VALIDATE_POOL_SIZE is now the \"validatePoolSize\" gateway setting"),
        "{refused}"
    );
    assert!(crate::assert_no_retired_settings(|_| Some(String::new())).is_ok());
    assert!(crate::assert_no_retired_settings(|_| None).is_ok());
}

#[test]
fn the_retired_key_exchange_variable_names_the_setting_and_the_control_plane_variable() {
    // It chose every leg's groups; the listener's and origins' are a setting now, and the
    // control-plane connection's stayed a variable because the setting arrives over it.
    let refused = crate::assert_no_retired_settings(|name| {
        (name == "APIM_RUST_TLS_KEY_EXCHANGE").then(|| "hybrid-preferred".to_owned())
    })
    .unwrap_err()
    .to_string();
    assert!(
        refused.contains("\"tlsKeyExchange\" gateway setting"),
        "{refused}"
    );
    assert!(refused.contains("GATEWAY_CP_TLS_KEY_EXCHANGE"), "{refused}");
}

#[test]
fn a_removed_setting_in_the_environment_refuses_to_start() {
    // Removed outright rather than moved to the portal: nothing reads these any longer, so the
    // refusal says so instead of naming a replacement.
    for name in ["VALIDATE_QUEUE_DEPTH", "ARTIFACT_CACHE_MAX_BYTES"] {
        let refused =
            crate::assert_no_retired_settings(|set| (set == name).then(|| "1".to_owned()))
                .unwrap_err()
                .to_string();
        assert!(refused.contains(&format!("{name} is removed")), "{refused}");
    }
}

#[test]
fn the_process_block_reports_uptime_from_startup() {
    assert!(crate::process_stats()["uptimeSec"].is_u64());
}

#[tokio::test]
async fn healthz_reports_the_poll_and_the_process_fields() {
    let (origin, _seen) = flaky_origin(0).await;
    let address = gateway_serving(
        json_settings(1024),
        retry_route(
            origin,
            json!({"timeoutMs":1000}),
            json!([{"id":"get","method":"GET","template":"/item"}]),
        ),
    )
    .await;
    let mut reply = send(&client(), address, "GET", "/healthz", None, "").await;
    assert_eq!(reply.status(), Status::OK);
    let body = collect(reply.body_mut(), 65536, true).await.unwrap();
    let health: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(health["service"], "data-plane");
    assert!(health["lastPollAt"].is_string(), "{health}");
    assert_eq!(health["stale"], false);
    assert_eq!(health["decommissioned"], false);
    assert!(health["lastError"].is_null(), "{health}");
    assert_eq!(health["streams"]["open"], 0);
    assert!(health["breakers"].is_array());
    assert!(health["responseCache"]["maxEntries"].is_number());
    assert!(health["trustSystemRoots"].is_boolean());
    assert!(health["settings"]["maxConcurrentRequests"].is_number());
    // A document without the setting means the default, for the listener and the origins alike.
    assert_eq!(health["settings"]["tlsKeyExchange"], "hybrid-preferred");
    assert_eq!(health["tlsKeyExchange"]["policy"], "hybrid-preferred");
    assert_eq!(health["tlsKeyExchange"]["controlPlane"], "hybrid-preferred");
    let process = &health["process"];
    assert!(process["uptimeSec"].is_u64());
    assert!(process["inFlight"].is_u64());
    assert!(process["peakInFlight"].is_u64());
    assert!(process["served"].is_u64());
}

#[tokio::test]
async fn healthz_reports_the_key_exchange_the_document_chose() {
    let (origin, _seen) = flaky_origin(0).await;
    let mut settings = json_settings(1024);
    settings["tlsKeyExchange"] = json!("hybrid-only");
    let address = gateway_serving(
        settings,
        retry_route(
            origin,
            json!({"timeoutMs":1000}),
            json!([{"id":"get","method":"GET","template":"/item"}]),
        ),
    )
    .await;
    let mut reply = send(&client(), address, "GET", "/healthz", None, "").await;
    let body = collect(reply.body_mut(), 65536, true).await.unwrap();
    let health: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(
        health["settings"]["tlsKeyExchange"], "hybrid-only",
        "{health}"
    );
    assert_eq!(health["tlsKeyExchange"]["policy"], "hybrid-only");
    // The control-plane connection is the variable's, whatever the document says.
    assert_eq!(health["tlsKeyExchange"]["controlPlane"], "hybrid-preferred");
}

fn json_settings(max_body_bytes: usize) -> Value {
    json!({"maxBodyBytes":max_body_bytes,"blockingBufferBudgetBytes":4096,"maxConcurrentRequests":16})
}

#[test]
fn retries_repeat_only_the_methods_and_conditions_the_gateway_names() {
    use crate::origin_pool::Retry;
    use hyper::Method;

    let retry = Retry::compile(&json!({"attempts":2,"on":["503","timeout","connect"]})).unwrap();
    assert_eq!(retry.attempts, 2);
    assert!(retry.connect && retry.timeout);
    for method in [
        Method::GET,
        Method::HEAD,
        Method::OPTIONS,
        Method::TRACE,
        Method::PUT,
        Method::DELETE,
    ] {
        assert!(retry.allows(&method), "{method} is idempotent");
    }
    for method in [Method::POST, Method::PATCH] {
        assert!(!retry.allows(&method), "{method} is not repeated");
    }
    // The control plane refuses `idempotentOnly: false` at publish; the gateway refuses it too.
    assert!(Retry::compile(&json!({"attempts":1,"on":["503"],"idempotentOnly":false})).is_err());
    assert!(Retry::compile(&json!({"attempts":1,"on":["500"]})).is_err());
}

#[tokio::test]
async fn a_retried_put_sends_its_buffered_body_again_byte_for_byte() {
    let (origin, seen) = flaky_origin(1).await;
    let address = gateway_serving(
        json_settings(1024),
        retry_route(
            origin,
            json!({"timeoutMs":1000,"retries":{"attempts":1,"on":["503"]}}),
            json!([{"id":"put","method":"PUT","template":"/item"}]),
        ),
    )
    .await;
    let body = r#"{"name":"widget","sizes":[1,2,3]}"#;
    let reply = send(&client(), address, "PUT", "/rest/item", None, body).await;
    assert_eq!(reply.status(), Status::OK);
    let calls = seen.lock().unwrap().clone();
    assert_eq!(calls.len(), 2, "the 503 was retried once");
    for (method, sent) in &calls {
        assert_eq!(method, "PUT");
        assert_eq!(&sent[..], body.as_bytes());
    }
}

#[tokio::test]
async fn a_retried_delete_without_a_body_is_repeated() {
    let (origin, seen) = flaky_origin(1).await;
    let address = gateway_serving(
        json_settings(1024),
        retry_route(
            origin,
            json!({"timeoutMs":1000,"retries":{"attempts":1,"on":["503"]}}),
            json!([{"id":"delete","method":"DELETE","template":"/item"}]),
        ),
    )
    .await;
    let reply = send(&client(), address, "DELETE", "/rest/item", None, "").await;
    assert_eq!(reply.status(), Status::OK);
    let calls = seen.lock().unwrap().clone();
    assert_eq!(calls.len(), 2);
    assert!(
        calls
            .iter()
            .all(|(method, sent)| method == "DELETE" && sent.is_empty())
    );
}

#[tokio::test]
async fn a_post_is_not_repeated_under_the_default_idempotent_only() {
    let (origin, seen) = flaky_origin(usize::MAX).await;
    let address = gateway_serving(
        json_settings(1024),
        retry_route(
            origin,
            json!({"timeoutMs":1000,"retries":{"attempts":2,"on":["503"]}}),
            json!([{"id":"post","method":"POST","template":"/item"}]),
        ),
    )
    .await;
    let reply = send(&client(), address, "POST", "/rest/item", None, r#"{"a":1}"#).await;
    assert_eq!(reply.status(), Status::SERVICE_UNAVAILABLE);
    assert_eq!(
        seen.lock().unwrap().len(),
        1,
        "a write that reached the backend is not sent again"
    );
}

#[tokio::test]
async fn a_streamed_body_is_sent_once_even_for_an_idempotent_method() {
    let (origin, seen) = flaky_origin(usize::MAX).await;
    let address = gateway_serving(
        json_settings(1024),
        retry_route(
            origin,
            json!({"timeoutMs":1000,"retries":{"attempts":2,"on":["503"]}}),
            json!([{"id":"put","method":"PUT","template":"/item"}]),
        ),
    )
    .await;
    // Not JSON, so nothing buffers it for validation: it streams, and a streamed body is never replayed.
    let request = Request::builder()
        .method("PUT")
        .uri(format!("http://{address}/rest/item"))
        .header("content-type", "text/plain")
        .body(full(Bytes::from_static(b"streamed text")))
        .unwrap();
    let reply = client().request(request).await.unwrap();
    assert_eq!(reply.status(), Status::SERVICE_UNAVAILABLE);
    assert_eq!(seen.lock().unwrap().len(), 1);
}

/// Review 2026-12-23 §M19: an origin may answer before it has read the request. The upload went on with no
/// response to bound it, for as long as the caller liked and outside every ceiling.
#[tokio::test]
async fn an_upload_that_outlives_its_response_keeps_its_slot_and_is_cut() {
    early_answer(true).await;
}

/// The same when the origin also stops reading, so the gateway cannot write and never asks for more.
#[tokio::test]
async fn an_upload_whose_origin_stops_reading_releases_its_slot() {
    early_answer(false).await;
}

async fn early_answer(origin_reads_on: bool) {
    use tokio::{
        io::{AsyncReadExt as _, AsyncWriteExt as _},
        net::TcpStream,
    };
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = listener.local_addr().unwrap();
    tokio::spawn(async move {
        while let Ok((mut socket, _)) = listener.accept().await {
            tokio::spawn(async move {
                let mut buffer = [0u8; 1024];
                let _ = socket.read(&mut buffer).await;
                let _ = socket
                    .write_all(
                        b"HTTP/1.1 200 OK\r\ncontent-type: text/plain\r\ncontent-length: 2\r\n\r\nok",
                    )
                    .await;
                if origin_reads_on {
                    while socket.read(&mut buffer).await.is_ok_and(|read| read > 0) {}
                } else {
                    std::future::pending::<()>().await;
                }
            });
        }
    });
    let chunk = if origin_reads_on {
        b"1\r\na\r\n".to_vec()
    } else {
        let mut chunk = b"10000\r\n".to_vec();
        chunk.resize(chunk.len() + (64 << 10), b'a');
        chunk.extend(b"\r\n");
        chunk
    };
    let mut route = retry_route(
        origin,
        json!({"timeoutMs":1000,"concurrency":{"maxInFlight":1,"per":"instance"}}),
        json!([{"id":"put","method":"PUT","template":"/item"},
            {"id":"get","method":"GET","template":"/item"}]),
    );
    let cap = if origin_reads_on { 1024 } else { 64 << 20 };
    route["policy"]["validate"]["always"]["maxBodyBytes"] = json!(cap);
    let address = gateway_serving(json_settings(cap), route).await;

    let (mut read, mut write) = TcpStream::connect(address).await.unwrap().into_split();
    write
        .write_all(
            b"PUT /rest/item HTTP/1.1\r\nhost: gateway\r\ncontent-type: text/plain\r\ntransfer-encoding: chunked\r\n\r\n1\r\na\r\n",
        )
        .await
        .unwrap();
    let mut answer = Vec::new();
    while !answer.ends_with(b"ok") {
        assert_ne!(read.read_buf(&mut answer).await.unwrap(), 0);
    }
    let answered = Instant::now();
    // The caller has its whole answer and keeps sending.
    let sender = tokio::spawn(async move {
        while write.write_all(&chunk).await.is_ok() {
            if origin_reads_on {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        }
    });
    let get = async || {
        exchange("GET", format!("http://{address}/rest/item"), &[], "")
            .await
            .0
    };
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(get().await, Status::SERVICE_UNAVAILABLE);
    while get().await != Status::OK {
        assert!(
            answered.elapsed() < Duration::from_secs(20),
            "the upload was never cut"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert!(answered.elapsed() >= Duration::from_millis(800));
    sender.abort();
}

#[tokio::test]
async fn a_body_too_large_to_buffer_is_refused_before_any_attempt() {
    let (origin, seen) = flaky_origin(usize::MAX).await;
    let address = gateway_serving(
        json_settings(64),
        retry_route(
            origin,
            json!({"timeoutMs":1000,"retries":{"attempts":2,"on":["503"]}}),
            json!([{"id":"put","method":"PUT","template":"/item"}]),
        ),
    )
    .await;
    // Larger than the gateway's 1024-byte ceiling, so it is refused before it is buffered, let alone sent.
    let body = format!(r#"{{"padding":"{}"}}"#, "x".repeat(2048));
    let request = Request::builder()
        .method("PUT")
        .uri(format!("http://{address}/rest/item"))
        .header("content-type", "application/json")
        .body(full(Bytes::from(body)))
        .unwrap();
    let reply = client().request(request).await.unwrap();
    assert_eq!(reply.status(), Status::PAYLOAD_TOO_LARGE);
    assert!(seen.lock().unwrap().is_empty());
}

#[tokio::test]
async fn a_timed_out_attempt_is_not_repeated_once_the_deadline_has_passed() {
    let calls = Arc::new(AtomicUsize::new(0));
    let (origin, _origin_server) = local_http({
        let calls = calls.clone();
        move |_, _| {
            let calls = calls.clone();
            async move {
                calls.fetch_add(1, Relaxed);
                tokio::time::sleep(Duration::from_secs(5)).await;
                response(Status::OK, "text/plain", Bytes::new())
            }
        }
    })
    .await;
    let address = gateway_serving(
        json_settings(1024),
        retry_route(
            origin,
            json!({"timeoutMs":200,"retries":{"attempts":2,"on":["timeout"]}}),
            json!([{"id":"read","method":"GET","template":"/slow"}]),
        ),
    )
    .await;
    let started = Instant::now();
    let reply = send(&client(), address, "GET", "/rest/slow", None, "").await;
    assert_eq!(reply.status(), Status::GATEWAY_TIMEOUT);
    assert!(
        started.elapsed() < Duration::from_secs(2),
        "one deadline, not one per attempt"
    );
    assert_eq!(calls.load(Relaxed), 1);
}

#[tokio::test]
async fn a_timed_out_attempt_counts_against_the_breaker_and_opens_it() {
    let calls = Arc::new(AtomicUsize::new(0));
    let (origin, _origin_server) = local_http({
        let calls = calls.clone();
        move |_, _| {
            let calls = calls.clone();
            async move {
                calls.fetch_add(1, Relaxed);
                tokio::time::sleep(Duration::from_secs(5)).await;
                response(Status::OK, "text/plain", Bytes::new())
            }
        }
    })
    .await;
    let address = gateway_serving(
        json_settings(1024),
        retry_route(
            origin,
            json!({"timeoutMs":200,"retries":{"attempts":2,"on":["timeout"]},
                "circuitBreaker":{"failures":1,"windowSec":30,"openSec":30}}),
            json!([{"id":"read","method":"GET","template":"/slow"}]),
        ),
    )
    .await;
    // The timed-out attempt is one failure, which opens the breaker. Its own caller is told of the
    // time that ran out, as the specification has it, and the next one of the open breaker (review
    // 2026-12-23, round 7).
    let first = send(&client(), address, "GET", "/rest/slow", None, "").await;
    assert_eq!(first.status(), Status::GATEWAY_TIMEOUT);
    let second = send(&client(), address, "GET", "/rest/slow", None, "").await;
    assert_eq!(second.status(), Status::SERVICE_UNAVAILABLE);
    assert_eq!(
        calls.load(Relaxed),
        1,
        "an open breaker sends nothing to the backend"
    );
}

#[tokio::test]
async fn every_503_attempt_counts_against_the_breaker() {
    let (origin, seen) = flaky_origin(usize::MAX).await;
    let address = gateway_serving(
        json_settings(1024),
        retry_route(
            origin,
            json!({"timeoutMs":1000,"retries":{"attempts":2,"on":["503"]},
                "circuitBreaker":{"failures":2,"windowSec":30,"openSec":30}}),
            json!([{"id":"read","method":"GET","template":"/item"}]),
        ),
    )
    .await;
    // One origin, so the order is [origin, origin]: two attempts, both 503, which is the threshold.
    let first = send(&client(), address, "GET", "/rest/item", None, "").await;
    assert_eq!(first.status(), Status::SERVICE_UNAVAILABLE);
    assert_eq!(seen.lock().unwrap().len(), 2);
    let second = send(&client(), address, "GET", "/rest/item", None, "").await;
    assert_eq!(second.status(), Status::SERVICE_UNAVAILABLE);
    assert_eq!(
        seen.lock().unwrap().len(),
        2,
        "the open breaker refused the second request"
    );
}
