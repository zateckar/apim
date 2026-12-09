//! The SOAP gateway: the bounded envelope scan, SOAPAction agreement, and the faults a SOAP route answers,
//! through the gateway. The documents are the control plane's own answers, written by `test/soap.test.ts`:
//! `soap.json` (the petstore WSDL as two APIs: `petstore-soap`, which validates and rate-limits, and
//! `soap-stream`, which turns validation off) and `soap_bundle.json`, the WSDL's compiled schema set.

use super::*;

const DOCUMENT: &str = include_str!("../testdata/soap.json");
const BUNDLE: &[u8] = include_bytes!("../testdata/soap_bundle.json");

const SOAP11: &str = "http://schemas.xmlsoap.org/soap/envelope/";
const SOAP12: &str = "http://www.w3.org/2003/05/soap-envelope";
const GET_PET_REQUEST: &str = r#"<tns:GetPetRequest xmlns:tns="urn:apim:petstore"><tns:petId>1</tns:petId></tns:GetPetRequest>"#;
const GET_PET_RESPONSE: &str = r#"<tns:GetPetResponse xmlns:tns="urn:apim:petstore"><tns:petId>1</tns:petId><tns:name>doggie</tns:name><tns:status>available</tns:status></tns:GetPetResponse>"#;

fn envelope(inner: &str, namespace: &str) -> String {
    format!(
        r#"<?xml version="1.0"?><s:Envelope xmlns:s="{namespace}"><s:Body>{inner}</s:Body></s:Envelope>"#
    )
}

fn get_pet() -> String {
    envelope(GET_PET_REQUEST, SOAP11)
}

/// The operation element a scan finds in `bytes`, if it finds one: a body child inside the prefix the
/// gateway reads, with the same bounds the gateway uses for a request.
async fn operation(bytes: &[u8], version: SoapVersion, elements: usize) -> Option<String> {
    let mut body = full(Bytes::copy_from_slice(bytes));
    read_soap_operation(&mut body, version, 256, 8, elements, 1 << 20)
        .await
        .ok()
        .map(|(_, element)| element)
}

async fn origin() -> Backend {
    Backend::start(|_| {
        (
            Duration::ZERO,
            Status::OK,
            "text/xml; charset=utf-8",
            envelope(GET_PET_RESPONSE, SOAP11).into(),
        )
    })
    .await
}

/// A plane serving the petstore document, activated.
async fn start(backend: &Backend) -> Plane {
    let mut plane = plane_with_artifacts(&[DOCUMENT], &[BUNDLE], backend.addr).await;
    assert!(plane.poll().await.unwrap());
    plane
}

/// A SOAP call to `api`. `action` is sent as the SOAPAction header, quoted as a client sends it.
async fn soap_call(
    plane: &Plane,
    api: &str,
    key: Option<&str>,
    action: Option<&str>,
    content_type: &str,
    body: &str,
) -> Answer {
    let key = key.map(str::to_owned);
    let action = action.map(|action| format!("\"{action}\""));
    let mut headers = vec![("content-type", content_type)];
    if let Some(key) = &key {
        headers.push(("x-api-key", key.as_str()));
    }
    if let Some(action) = &action {
        headers.push(("soapaction", action.as_str()));
    }
    call(
        plane.address,
        "POST",
        &at(&format!("/{api}")),
        &headers,
        body,
    )
    .await
}

fn header_map(pairs: &[(&'static str, &'static str)]) -> HeaderMap {
    let mut headers = HeaderMap::new();
    for (name, value) in pairs {
        headers.append(
            HeaderName::from_static(name),
            HeaderValue::from_static(value),
        );
    }
    headers
}

#[tokio::test]
async fn soap_envelope_scan_finds_the_body_child_in_1_1_and_1_2() {
    assert_eq!(
        operation(get_pet().as_bytes(), SoapVersion::V11, 8)
            .await
            .as_deref(),
        Some("{urn:apim:petstore}GetPetRequest")
    );
    let twelve = envelope(
        r#"<tns:AddPetRequest xmlns:tns="urn:apim:petstore"/>"#,
        SOAP12,
    );
    assert_eq!(
        operation(twelve.as_bytes(), SoapVersion::V12, 8)
            .await
            .as_deref(),
        Some("{urn:apim:petstore}AddPetRequest")
    );
}

#[tokio::test]
async fn a_truncated_prefix_identifies_no_operation() {
    let envelope = get_pet();
    let cut = &envelope.as_bytes()[..envelope.find("GetPetRequest").unwrap()];
    assert_eq!(operation(cut, SoapVersion::V11, 8).await, None);
}

#[tokio::test]
async fn a_document_that_is_not_a_soap_envelope_is_not_read_as_one() {
    assert_eq!(
        operation(b"<html><body/></html>", SoapVersion::V11, 8).await,
        None
    );
}

#[tokio::test]
async fn the_scan_stops_at_the_first_body_child_so_a_huge_envelope_costs_the_same_as_a_small_one() {
    let padded = envelope(
        &format!(
            r#"<tns:GetPetRequest xmlns:tns="urn:apim:petstore">{}</tns:GetPetRequest>"#,
            "<tns:pad>x</tns:pad>".repeat(5000)
        ),
        SOAP11,
    );
    assert_eq!(
        operation(padded.as_bytes(), SoapVersion::V11, 3)
            .await
            .as_deref(),
        Some("{urn:apim:petstore}GetPetRequest")
    );
}

#[test]
fn soapaction_is_read_from_the_header_quoted_or_not_in_1_1_and_from_the_media_type_in_1_2() {
    assert_eq!(
        declared_soap_action(
            SoapVersion::V11,
            &header_map(&[("soapaction", r#""urn:a""#)])
        ),
        "urn:a"
    );
    assert_eq!(
        declared_soap_action(SoapVersion::V11, &header_map(&[("soapaction", "urn:a")])),
        "urn:a"
    );
    assert_eq!(
        declared_soap_action(SoapVersion::V11, &HeaderMap::new()),
        ""
    );
    assert_eq!(
        declared_soap_action(
            SoapVersion::V12,
            &header_map(&[("content-type", r#"application/soap+xml; action="urn:a""#)])
        ),
        "urn:a"
    );
    assert_eq!(
        declared_soap_action(
            SoapVersion::V12,
            &header_map(&[("content-type", "application/soap+xml")])
        ),
        ""
    );
}

#[test]
fn absent_and_empty_soapaction_are_the_same_thing_which_wsdl_1_1_allows() {
    assert_eq!(
        declared_soap_action(SoapVersion::V11, &HeaderMap::new()),
        declared_soap_action(SoapVersion::V11, &header_map(&[("soapaction", "\"\"")]))
    );
}

#[tokio::test]
async fn a_fault_carries_the_real_status_in_its_detail_and_the_right_code_by_class() {
    let text = |response: Response<Body>| async move {
        String::from_utf8(
            response
                .into_body()
                .collect()
                .await
                .unwrap()
                .to_bytes()
                .to_vec(),
        )
        .unwrap()
    };
    let client = soap_fault(
        Status::TOO_MANY_REQUESTS,
        SoapVersion::V11,
        "slow down",
        "r1",
    );
    let client = text(client).await;
    assert!(client.contains("Client"), "{client}");
    assert!(
        client.contains("<apim:status>429</apim:status>"),
        "{client}"
    );
    let server = soap_fault(Status::BAD_GATEWAY, SoapVersion::V12, "backend", "r2");
    let server = text(server).await;
    assert!(server.contains("Receiver"), "{server}");
    assert!(
        server.contains("<apim:status>502</apim:status>"),
        "{server}"
    );
}

#[tokio::test]
async fn a_valid_call_proxies_and_the_backend_sees_the_envelope_untouched() {
    let backend = origin().await;
    let plane = start(&backend).await;
    let key = fixture_key("petstore-soap");
    let answer = soap_call(
        &plane,
        "petstore-soap",
        Some(&key),
        Some("urn:apim:petstore:GetPet"),
        "text/xml; charset=utf-8",
        &get_pet(),
    )
    .await;
    assert_eq!(answer.status, Status::OK);
    let text = String::from_utf8_lossy(&answer.body);
    assert!(
        text.contains("GetPetResponse") && text.contains("doggie"),
        "{text}"
    );
    let requests = backend.requests();
    assert_eq!(requests.len(), 1);
    assert_eq!(requests[0].body.as_ref(), get_pet().as_bytes());
}

#[tokio::test]
async fn an_action_that_disagrees_with_the_body_is_400_before_the_backend_is_reached() {
    let backend = origin().await;
    let plane = start(&backend).await;
    let key = fixture_key("petstore-soap");
    let answer = soap_call(
        &plane,
        "petstore-soap",
        Some(&key),
        Some("urn:apim:petstore:AddPet"),
        "text/xml; charset=utf-8",
        &get_pet(),
    )
    .await;
    assert_eq!(answer.status, Status::BAD_REQUEST);
    // The fault escapes its reason as XML, so the quotes in Bun's sentence arrive as entities.
    let text = String::from_utf8_lossy(&answer.body).replace("&quot;", "\"");
    assert!(
        text.contains("Fault")
            && text.contains(
                r#"the declared action "urn:apim:petstore:AddPet" disagrees with the body, which is GetPet (action "urn:apim:petstore:GetPet")"#
            ),
        "{text}"
    );
    assert!(backend.requests().is_empty());
}

#[tokio::test]
async fn a_body_element_that_is_not_an_operation_of_this_api_is_refused() {
    let backend = origin().await;
    let plane = start(&backend).await;
    let key = fixture_key("petstore-soap");
    let body = envelope(
        r#"<tns:DeleteEverything xmlns:tns="urn:apim:petstore"/>"#,
        SOAP11,
    );
    let answer = soap_call(
        &plane,
        "petstore-soap",
        Some(&key),
        Some("urn:apim:petstore:GetPet"),
        "text/xml; charset=utf-8",
        &body,
    )
    .await;
    assert_eq!(answer.status, Status::BAD_REQUEST);
    assert!(backend.requests().is_empty());
}

#[tokio::test]
async fn a_non_xml_content_type_is_415_as_a_fault() {
    let backend = origin().await;
    let plane = start(&backend).await;
    let key = fixture_key("petstore-soap");
    let answer = soap_call(
        &plane,
        "petstore-soap",
        Some(&key),
        None,
        "application/json",
        "{}",
    )
    .await;
    assert_eq!(answer.status, Status::UNSUPPORTED_MEDIA_TYPE);
    assert!(
        answer
            .header("content-type")
            .unwrap_or_default()
            .contains("text/xml")
    );
    assert!(String::from_utf8_lossy(&answer.body).contains("Client"));
    assert!(backend.requests().is_empty());
}

#[tokio::test]
async fn every_gateway_rejection_on_a_soap_route_is_a_fault_with_the_real_status() {
    let backend = origin().await;
    let plane = start(&backend).await;
    let key = fixture_key("petstore-soap");
    let action = Some("urn:apim:petstore:GetPet");

    let no_key = soap_call(
        &plane,
        "petstore-soap",
        None,
        action,
        "text/xml; charset=utf-8",
        &get_pet(),
    )
    .await;
    assert_eq!(no_key.status, Status::UNAUTHORIZED);
    assert!(String::from_utf8_lossy(&no_key.body).contains("Fault"));

    // Two calls are allowed, the third is not, and it is still a fault, with Retry-After.
    for _ in 0..2 {
        let allowed = soap_call(
            &plane,
            "petstore-soap",
            Some(&key),
            action,
            "text/xml; charset=utf-8",
            &get_pet(),
        )
        .await;
        assert_eq!(allowed.status, Status::OK);
    }
    let limited = soap_call(
        &plane,
        "petstore-soap",
        Some(&key),
        action,
        "text/xml; charset=utf-8",
        &get_pet(),
    )
    .await;
    assert_eq!(limited.status, Status::TOO_MANY_REQUESTS);
    assert!(limited.header("retry-after").is_some());
    assert!(
        limited
            .header("content-type")
            .unwrap_or_default()
            .contains("text/xml")
    );
    let text = String::from_utf8_lossy(&limited.body);
    assert!(text.contains("<apim:status>429</apim:status>"), "{text}");
}

#[tokio::test]
async fn a_rate_limit_fault_states_the_allowance() {
    let backend = origin().await;
    let plane = start(&backend).await;
    let key = fixture_key("petstore-soap");
    let action = Some("urn:apim:petstore:GetPet");
    for _ in 0..2 {
        soap_call(
            &plane,
            "petstore-soap",
            Some(&key),
            action,
            "text/xml; charset=utf-8",
            &get_pet(),
        )
        .await;
    }
    let limited = soap_call(
        &plane,
        "petstore-soap",
        Some(&key),
        action,
        "text/xml; charset=utf-8",
        &get_pet(),
    )
    .await;
    assert!(String::from_utf8_lossy(&limited.body).contains("rate limit of 2 calls"));
}

#[tokio::test]
async fn an_envelope_larger_than_the_scan_prefix_still_streams_to_the_backend() {
    // Validation is off on this API, so nothing buffers: the body is the streaming path's alone.
    let backend = origin().await;
    let plane = start(&backend).await;
    let key = fixture_key("soap-stream");
    let padding = format!("<tns:pad>{}</tns:pad>", "x".repeat(40_000));
    let big = envelope(
        &format!(
            r#"<tns:GetPetRequest xmlns:tns="urn:apim:petstore"><tns:petId>1</tns:petId>{padding}</tns:GetPetRequest>"#
        ),
        SOAP11,
    );
    assert!(big.len() > 8192);
    let answer = soap_call(
        &plane,
        "soap-stream",
        Some(&key),
        Some("urn:apim:petstore:GetPet"),
        "text/xml; charset=utf-8",
        &big,
    )
    .await;
    assert_eq!(answer.status, Status::OK);
    let requests = backend.requests();
    assert_eq!(requests.len(), 1);
    assert!(requests[0].body.len() > 40_000);
}

#[tokio::test]
async fn past_the_scan_prefix_blocking_validation_still_sees_the_whole_body() {
    // The scan prefix decided which operation this is; the XSD decides whether the body is that
    // operation, and `<pad>` is not in `GetPetRequest`'s sequence however far past the prefix it is.
    let backend = origin().await;
    let plane = start(&backend).await;
    let key = fixture_key("petstore-soap");
    let padding = format!("<tns:pad>{}</tns:pad>", "x".repeat(40_000));
    let big = envelope(
        &format!(
            r#"<tns:GetPetRequest xmlns:tns="urn:apim:petstore"><tns:petId>1</tns:petId>{padding}</tns:GetPetRequest>"#
        ),
        SOAP11,
    );
    let answer = soap_call(
        &plane,
        "petstore-soap",
        Some(&key),
        Some("urn:apim:petstore:GetPet"),
        "text/xml; charset=utf-8",
        &big,
    )
    .await;
    assert_eq!(answer.status, Status::BAD_REQUEST);
    assert!(String::from_utf8_lossy(&answer.body).contains("Fault"));
    assert!(backend.requests().is_empty());
}
