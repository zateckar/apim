//! The qualification sweep: the answers the gateway writes that it must keep writing in
//! the same status, title, detail and headers. Each test names the contract the gateway is held
//! to. Where the qualification spec records a difference as Rust's own, the test asserts Rust's answer and says
//! so in its comment.

use super::*;
use bytes::Bytes;
use http_body_util::BodyExt;
use hyper::Request;
use std::net::SocketAddr;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
};

const SOAP: &str = include_str!("../testdata/soap.json");
const SOAP_BUNDLE: &[u8] = include_bytes!("../testdata/soap_bundle.json");
const BUDGET: &str = include_str!("../testdata/validation_budget.json");
const BUDGET_BUNDLE: &[u8] = include_bytes!("../testdata/validation_bundle.json");
const ACCESSLOG: &str = include_str!("../testdata/accesslog.json");
const KAFKA: &str = include_str!("../testdata/kafka.json");
const KAFKA_ARTIFACTS: &str = include_str!("../testdata/kafka_artifacts.json");
const KAFKA_CERTIFICATES: &str = include_str!("../testdata/kafka_certificates.json");

/// The blocking-validation budget the validation fixture sets (`blockingBufferBudgetBytes`).
const BUDGET_BYTES: usize = 1_048_576;
/// A budget large enough for a brotli decoder's working memory (`ContentEncoding::scratch`, 20 MiB). The 1 MiB
/// budget refuses every brotli response at once, which is the recorded refusal for a decoder that cannot fit
/// (`gateway-qualification`, "Blocking validation memory is full"), not the body-ended answer under test.
const WIDE_BUDGET_BYTES: usize = 64 << 20;
/// The compiled schemas the access-log fixture's routes name.
const ACCESSLOG_ARTIFACTS: &str = include_str!("../testdata/accesslog_artifacts.json");
/// The shared Kafka proxy's platform key, as the fixture names it (`test/kafka-rest-proxy.test.ts`).
const PLATFORM_KEY: &str = "sk_test_fixture_kafka_platform";
/// The shared proxy's base path (`kafka.rs`).
const SHARED: &str = "/it/operation/kafka-rest-proxy/v1";

const VALID: &str = r#"{"sku":"ABC-1234","qty":2}"#;
const GET_PET: &str = r#"<?xml version="1.0"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body><tns:GetPetRequest xmlns:tns="urn:apim:petstore"><tns:petId>1</tns:petId></tns:GetPetRequest></s:Body></s:Envelope>"#;

/// The brotli and zstd streams a reference zlib wrote for `plain_text()`, as hex.
const BROTLI: &str = "1bef0fa004626b98ead1ad45984130f861e8e480fdff77c9f302c2c021708e754b183611e17c4f393826a289b958e80570b4fe874d0a1b43cab7d14afb0bd092b9f403f9131d004000";
const ZSTD: &str = "28b52ffd60f00ee502009285121890292d06c07fb2ddc72d49db6f8a5d22d8dd65c4c5d8750e00b5dd7329d13e4c6454a69b5cdb51e8dc8bc11a8dbaba5c9a158b42b6b3ab1df2a48012e1440e46446ae0436024c376360400834fc30325082d50c359870205";

fn plain_text() -> String {
    "the quick brown fox jumps over the lazy dog, again and again, to make a stream long enough to matter. "
        .repeat(40)
}

fn unhex(text: &str) -> Vec<u8> {
    (0..text.len())
        .step_by(2)
        .map(|at| u8::from_str_radix(&text[at..at + 2], 16).unwrap())
        .collect()
}

/// A `200` answer written by hand, so the test chooses the framing and the coding a stock origin would not let
/// it set. The declared length is the body's full length.
fn answer_with(content_type: &str, coding: Option<&str>, body: &[u8]) -> Vec<u8> {
    let encoding = coding
        .map(|coding| format!("Content-Encoding: {coding}\r\n"))
        .unwrap_or_default();
    let mut answer = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: {content_type}\r\n{encoding}Content-Length: {}\r\nConnection: close\r\n\r\n",
        body.len()
    )
    .into_bytes();
    answer.extend_from_slice(body);
    answer
}

/// An origin that answers every request with `answer`, then closes the connection.
async fn raw_origin(answer: Vec<u8>) -> SocketAddr {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let answer = Arc::new(answer);
    tokio::spawn(async move {
        while let Ok((mut socket, _)) = listener.accept().await {
            let answer = answer.clone();
            tokio::spawn(async move {
                let mut head = Vec::new();
                let mut byte = [0u8; 1];
                while !head.ends_with(b"\r\n\r\n") {
                    if socket.read(&mut byte).await.unwrap_or(0) == 0 {
                        return;
                    }
                    head.push(byte[0]);
                }
                let _ = socket.write_all(&answer).await;
                let _ = socket.shutdown().await;
            });
        }
    });
    address
}

/// The budget fixture with its blocking buffer budget set to `bytes`. The fixture names the budget exactly once.
fn with_budget(text: &str, bytes: usize) -> String {
    let old = format!("\"blockingBufferBudgetBytes\":{BUDGET_BYTES}");
    assert!(text.contains(&old), "the fixture does not set {old}");
    text.replace(&old, &format!("\"blockingBufferBudgetBytes\":{bytes}"))
}

/// A POST through the real listener, answered with the status and the body's bytes. A gateway that fails a
/// response may drop the connection before it sends headers, or inside the body; both come back as `Err`, so a
/// caller that expects a cut body to fail does not have to panic on the first.
async fn streamed(
    address: SocketAddr,
    path: &str,
    headers: &[(&str, &str)],
    body: &str,
) -> Result<(Status, Bytes), String> {
    let mut request = Request::builder()
        .method("POST")
        .uri(format!("http://{address}{path}"));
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
        .map_err(|error| error.to_string())?;
    let status = reply.status();
    let received = reply
        .into_body()
        .collect()
        .await
        .map(|collected| collected.to_bytes())
        .map_err(|error| error.to_string())?;
    Ok((status, received))
}

// ------------------------------------------------------------------------------------------- SOAP

/// A repeated SOAPAction is read the way `Headers.get` joins it, and compares the joined text with the
/// operation's action (the SOAP contract). Two declarations that agree
/// with each other still disagree with the body, and the refusal names the joined text.
#[tokio::test]
async fn a_repeated_soapaction_is_read_joined_and_refused_as_a_disagreement_with_the_body() {
    let origin = Backend::echo().await;
    let mut plane = plane_with_artifacts(&[SOAP], &[SOAP_BUNDLE], origin.addr).await;
    assert!(plane.poll().await.unwrap());
    let key = fixture_key("petstore-soap");
    let answer = call(
        plane.address,
        "POST",
        &at("/petstore-soap"),
        &[
            ("x-api-key", key.as_str()),
            ("content-type", "text/xml; charset=utf-8"),
            ("soapaction", "urn:apim:petstore:GetPet"),
            ("soapaction", "urn:apim:petstore:GetPet"),
        ],
        GET_PET,
    )
    .await;
    assert_eq!(answer.status, Status::BAD_REQUEST);
    // The fault escapes its reason as XML, so the quotes arrive as entities.
    let text = String::from_utf8_lossy(&answer.body).replace("&quot;", "\"");
    assert!(
        text.contains(
            r#"the declared action "urn:apim:petstore:GetPet, urn:apim:petstore:GetPet" disagrees with the body, which is GetPet (action "urn:apim:petstore:GetPet")"#
        ),
        "{text}"
    );
    assert!(origin.requests().is_empty());
}

// ---------------------------------------------------------------- response-side validation buffer

/// The response stage, both blocks. A blocking response larger than its cap is refused with a 502
/// in the gateway's words, and the cap is the route's: the always block's 1 MiB on this fixture, which is the lower of
/// the two limits the gateway applies. The response is never validated, so its body is not read as JSON.
#[tokio::test]
async fn a_blocking_response_larger_than_its_cap_is_a_502() {
    let origin = raw_origin(answer_with(
        "application/json",
        None,
        &vec![b'x'; 1_500_000],
    ))
    .await;
    let mut plane = plane_with_artifacts(&[BUDGET], &[BUDGET_BUNDLE], origin).await;
    assert!(plane.poll().await.unwrap());
    let key = fixture_key("budget-charge");
    let answer = call(
        plane.address,
        "POST",
        &at("/budget-charge/orders?channel=web"),
        &[
            ("x-api-key", key.as_str()),
            ("x-tenant", "acme"),
            ("content-type", "application/json"),
        ],
        VALID,
    )
    .await;
    assert_eq!(answer.status, Status::BAD_GATEWAY);
    assert_eq!(
        answer.json()["detail"],
        format!(
            "the backend's response is larger than {BUDGET_BYTES} bytes, so it could not be validated"
        )
    );
    assert_eq!(answer.json()["title"], "Bad Gateway");
    assert_eq!(answer.json()["type"], "about:blank");
    // Counted as what it is: nothing was wrong with the buffer budget.
    eventually(async || plane.gateway.telemetry.validation(0, 0).response_too_large == 1).await;
    assert_eq!(plane.gateway.telemetry.validation(0, 0).budget_shed, 0);
}

/// The response stage: the blocking response the budget cannot hold, worded as the gateway words it. The
/// status is 503, where the other runtime answers 502: `openspec/specs/gateway-qualification` ("Blocking validation runs out of
/// its shared buffering budget") records 503 for a request or a response, so the test asserts Rust's status.
/// The budget is queue-less here, so a reservation that does not fit is refused at once; the production
/// response queue would wait for the exchange deadline instead (`gateway-qualification`, "Blocking
/// validation memory is full when the origin answers").
#[tokio::test]
async fn a_blocking_response_the_budget_cannot_hold_is_a_503() {
    let body = format!(r#"{{"orderId":"{}"}}"#, "x".repeat(1_900));
    let origin = raw_origin(answer_with("application/json", None, body.as_bytes())).await;
    let mut plane = Plane::start_configured(&[BUDGET], origin, |gateway| {
        gateway.bytes = Arc::new(body_admission::Budget::default());
    })
    .await;
    plane.fake.serve_artifact(BUDGET_BUNDLE);
    assert!(plane.poll().await.unwrap());
    // All of the budget but a thousand bytes is held elsewhere: the request's own bytes still fit, the
    // response's 1,900 do not.
    let _held = plane
        .gateway
        .bytes
        .try_charge(BUDGET_BYTES - 1_000, BUDGET_BYTES)
        .unwrap();
    let key = fixture_key("budget-charge");
    let answer = call(
        plane.address,
        "POST",
        &at("/budget-charge/orders?channel=web"),
        &[
            ("x-api-key", key.as_str()),
            ("x-tenant", "acme"),
            ("content-type", "application/json"),
        ],
        VALID,
    )
    .await;
    assert_eq!(answer.status, Status::SERVICE_UNAVAILABLE);
    assert_eq!(
        answer.json()["detail"],
        "this gateway is at its blocking-validation buffer ceiling, so the response could not be validated and is refused rather than passed through unchecked; the backend has already answered this request, so sending it again may repeat its effect"
    );
    // The order may have been placed, so nothing invites the caller to send it again.
    assert_eq!(answer.header("retry-after"), None);
    eventually(async || plane.gateway.telemetry.validation(0, 0).budget_shed == 1).await;
    assert_eq!(
        plane.gateway.telemetry.validation(0, 0).response_too_large,
        0
    );
}

// --------------------------------------------------------------------------------- transport

/// The proxy stage: the 502's detail is `could not reach the backend: <message>`, where the message is
/// the error's own; the cause beneath it belongs to the access line, not to the caller. The `backend` field names
/// the origin.
#[tokio::test]
async fn an_unreachable_backend_names_the_transport_message_and_not_its_cause() {
    let backend = Backend::echo().await;
    let mut plane = Plane::start(&[ACCESSLOG], backend.addr).await;
    plane.fake.serve_artifacts(&artifacts(ACCESSLOG_ARTIFACTS));
    assert!(plane.poll().await.unwrap());
    let answer = plane.get("/dead/pet", &[]).await;
    assert_eq!(answer.status, Status::BAD_GATEWAY);
    let body = answer.json();
    let detail = body["detail"].as_str().unwrap();
    let message = detail
        .strip_prefix("could not reach the backend: ")
        .unwrap_or_else(|| panic!("{detail}"));
    assert!(!message.is_empty(), "{detail}");
    assert!(!message.contains("Connection refused"), "{detail}");
    assert!(!message.contains("tcp connect error"), "{detail}");
    assert_eq!(body["backend"], FIXTURE_DEAD);
}

// ------------------------------------------------------------------------------------- Kafka

/// The validation stage reads a non-empty JSON body before anything else, so a malformed record is
/// refused with that reader's words, `path: message`. Only an empty body reaches the upstream stage
/// and gets "the request body is not acceptable JSON". `test/policies.test.ts:500-505` pins the same split.
/// The caller is one of the topic's writers — its certificate, verified by a trusted proxy — because
/// the shared proxy refuses anybody else before it reads a body (kafka-rest-proxy).
#[tokio::test]
async fn a_malformed_produce_body_is_refused_by_the_reader_and_an_empty_one_as_not_acceptable_json()
{
    let backend = Backend::echo().await;
    let mut plane = Plane::start_configured(&[KAFKA], backend.addr, |gateway| {
        gateway.body_buffers = Some(Arc::new(body_buffer::Pool::default()));
        gateway.trusted_proxies = vec!["127.0.0.1/32".parse().unwrap()];
    })
    .await;
    plane.fake.serve_artifacts(&artifacts(KAFKA_ARTIFACTS));
    plane
        .fake
        .serve_certificates(&serde_json::from_str(KAFKA_CERTIFICATES).unwrap());
    assert!(plane.poll().await.unwrap());
    let path = format!("{SHARED}/topics/orders.created");
    let headers = [
        ("content-type", "application/json"),
        ("x-api-key", PLATFORM_KEY),
        ("x-client-cert-subject-dn", "CN=orders-producer,O=apim-test"),
        ("x-client-cert-verify", "SUCCESS"),
    ];

    let malformed = call(plane.address, "POST", &path, &headers, r#"{"id":"#).await;
    assert_eq!(malformed.status, Status::BAD_REQUEST);
    assert_eq!(malformed.json()["detail"], "/id: unexpected end of input");

    let empty = call(plane.address, "POST", &path, &headers, "").await;
    assert_eq!(empty.status, Status::BAD_REQUEST);
    assert_eq!(
        empty.json()["detail"],
        "the request body is not acceptable JSON: unexpected end of input"
    );
    assert!(backend.requests().is_empty());
}

// --------------------------------------------------------------------- compressed bodies cut short

/// The response stage's `deliverStream` decodes a body the caller did not negotiate as it streams. A body that
/// ends inside its coding fails the response, for every coding the gateway decodes: gzip always did, and brotli
/// and zstd did not until this sweep. The runtime rejects the same body read (`fetch` resolves with the
/// headers and the body read rejects), so a cut stream is never delivered as complete.
#[tokio::test]
async fn a_compressed_body_cut_short_fails_the_response_in_every_coding() {
    let text = plain_text();
    let codings: [(&str, Vec<u8>); 3] = [
        ("gzip", gzip(text.as_bytes())),
        ("br", unhex(BROTLI)),
        ("zstd", unhex(ZSTD)),
    ];
    let wide = with_budget(BUDGET, WIDE_BUDGET_BYTES);
    for (coding, whole) in codings {
        let cut = whole[..whole.len() / 2].to_vec();
        for (wire, complete) in [(whole, true), (cut, false)] {
            let origin =
                raw_origin(answer_with("application/octet-stream", Some(coding), &wire)).await;
            let mut plane = plane_with_artifacts(&[wide.as_str()], &[BUDGET_BUNDLE], origin).await;
            assert!(plane.poll().await.unwrap());
            let key = fixture_key("budget-shed");
            let answer = streamed(
                plane.address,
                &at("/budget-shed/orders?channel=web"),
                &[
                    ("x-api-key", key.as_str()),
                    ("x-tenant", "acme"),
                    ("content-type", "application/json"),
                ],
                VALID,
            )
            .await;
            if complete {
                let (status, received) = answer.unwrap_or_else(|error| panic!("{coding}: {error}"));
                assert_eq!(status, Status::OK, "{coding}");
                assert_eq!(received.as_ref(), text.as_bytes(), "{coding}");
            } else {
                // Either the connection failed before the headers, or the body failed inside them: a cut
                // body is never delivered as a whole one.
                if let Ok((status, received)) = answer {
                    assert!(
                        status != Status::OK || received.as_ref() != text.as_bytes(),
                        "{coding}: a body cut short arrived as complete"
                    );
                }
            }
        }
    }
}

/// The response stage, both blocks. A blocking response that ends inside its coding is read by the
/// gateway before it is validated, and the read fails: the answer is 502 with the body sentence (`failedBody`).
#[tokio::test]
async fn a_blocking_response_cut_inside_its_coding_is_a_502_saying_the_body_ended() {
    let text = plain_text();
    let codings: [(&str, Vec<u8>); 3] = [
        ("gzip", gzip(text.as_bytes())),
        ("br", unhex(BROTLI)),
        ("zstd", unhex(ZSTD)),
    ];
    let wide = with_budget(BUDGET, WIDE_BUDGET_BYTES);
    for (coding, whole) in codings {
        let cut = whole[..whole.len() / 2].to_vec();
        let origin = raw_origin(answer_with("application/json", Some(coding), &cut)).await;
        let mut plane = plane_with_artifacts(&[wide.as_str()], &[BUDGET_BUNDLE], origin).await;
        assert!(plane.poll().await.unwrap());
        let key = fixture_key("budget-charge");
        let answer = call(
            plane.address,
            "POST",
            &at("/budget-charge/orders?channel=web"),
            &[
                ("x-api-key", key.as_str()),
                ("x-tenant", "acme"),
                ("content-type", "application/json"),
            ],
            VALID,
        )
        .await;
        assert_eq!(answer.status, Status::BAD_GATEWAY, "{coding}");
        assert_eq!(
            answer.json()["detail"],
            "the backend's response body ended before it was complete",
            "{coding}"
        );
    }
}

/// Review 2026-12-23 §M14: a streamed answer is decoded without a budget, so a small frame that inflates a
/// thousandfold must not be written out before the cap is looked at. The caller never receives more than the
/// route's cap, and the body ends in an error rather than as a shortened answer.
#[tokio::test]
async fn a_streamed_body_that_inflates_past_the_cap_ends_at_it() {
    /// `budget-shed`'s own body cap.
    const CAP: usize = 4 << 20;
    let bomb = vec![0u8; 64 << 20];
    let codings: [(&str, Vec<u8>); 2] = [
        ("gzip", gzip(&bomb)),
        ("zstd", zstd::encode_all(bomb.as_slice(), 1).unwrap()),
    ];
    let wide = with_budget(BUDGET, WIDE_BUDGET_BYTES);
    for (coding, wire) in codings {
        let origin = raw_origin(answer_with("application/octet-stream", Some(coding), &wire)).await;
        let mut plane = plane_with_artifacts(&[wide.as_str()], &[BUDGET_BUNDLE], origin).await;
        assert!(plane.poll().await.unwrap());
        let request = Request::builder()
            .method("POST")
            .uri(format!(
                "http://{}{}",
                plane.address,
                at("/budget-shed/orders?channel=web")
            ))
            .header("x-api-key", fixture_key("budget-shed"))
            .header("x-tenant", "acme")
            .header("content-type", "application/json")
            .body(full(Bytes::from_static(VALID.as_bytes())))
            .unwrap();
        let mut received = 0;
        let mut failed = false;
        // A gateway that has not sent its headers yet may drop the connection instead.
        match client().request(request).await {
            Err(_) => failed = true,
            Ok(mut reply) => {
                assert_eq!(reply.status(), Status::OK, "{coding}");
                while let Some(frame) = reply.body_mut().frame().await {
                    match frame {
                        Ok(frame) => received += frame.into_data().map_or(0, |data| data.len()),
                        Err(_) => {
                            failed = true;
                            break;
                        }
                    }
                }
            }
        }
        assert!(failed, "{coding}: the body ended as if it were complete");
        assert!(received <= CAP, "{coding}: {received} bytes");
    }
}
