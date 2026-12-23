//! The incremental-config family: a gateway that holds a document applies the delta it is sent, and after a
//! refused one it asks for the whole document. The three documents are the control plane's own, written
//! by `test/incremental-config.test.ts` (`testdata/incremental_{base,expected,delta}.json`): the base, the
//! document after a change to one API, and the delta between them, checked there by `applyConfigDelta`.
//! The synthetic delta fixture `config_delta.rs` covers is the unit half; this file is the poll loop's.

use super::*;

const BASE: &str = include_str!("../testdata/incremental_base.json");
const EXPECTED: &str = include_str!("../testdata/incremental_expected.json");
const DELTA: &str = include_str!("../testdata/incremental_delta.json");

fn document(text: &str) -> Value {
    serde_json::from_str(text).expect("a fixture is JSON")
}

#[tokio::test]
async fn a_gateway_applies_the_delta_it_is_sent() {
    let base = document(BASE);
    let expected = document(EXPECTED);
    let mut plane = Plane::start_sealed(vec![base.clone(), expected.clone()]).await;
    assert!(plane.poll().await.unwrap());
    assert_eq!(plane.health().await["configDigest"], base["digest"]);

    // The control plane answers the instance that holds the base with the delta, not the document.
    plane.fake.serve_delta(Some(document(DELTA)));
    plane.fake.serve(1);
    assert!(plane.poll().await.unwrap());
    assert_eq!(plane.health().await["configDigest"], expected["digest"]);

    // The gateway said it held the base and would take a delta.
    let asked = plane.fake.polls().last().unwrap().clone();
    assert_eq!(asked["instance"]["activeDigest"], base["digest"]);
    assert_eq!(asked["instance"]["acceptsDelta"], true);
}

#[tokio::test]
async fn after_a_refused_delta_the_gateway_asks_for_the_whole_document() {
    let base = document(BASE);
    let expected = document(EXPECTED);
    let mut plane = Plane::start_sealed(vec![base.clone(), expected.clone()]).await;
    assert!(plane.poll().await.unwrap());

    // A delta whose digest does not name the document it produces: refused, so the gateway keeps serving
    // the base and changes nothing.
    let mut tampered = document(DELTA);
    tampered["digest"] = json!("sha256:tampered");
    plane.fake.serve_delta(Some(tampered));
    plane.fake.serve(1);
    assert!(plane.poll().await.is_err());
    assert_eq!(plane.health().await["configDigest"], base["digest"]);

    // The next poll does not offer to take a delta again, and the control plane answers the whole document.
    assert!(plane.poll().await.unwrap());
    let next = plane.fake.polls().last().unwrap().clone();
    assert_eq!(next["instance"]["acceptsDelta"], false);
    assert_eq!(plane.health().await["configDigest"], expected["digest"]);
}

/// Review 2026-12-23 §M15: the delta verifies, and the answer names another digest for the document. Asking for
/// the same delta again would be answered with the same bytes, so the gateway never converged.
#[tokio::test]
async fn a_rebuilt_document_that_fails_a_later_check_is_asked_for_whole() {
    let base = document(BASE);
    let expected = document(EXPECTED);
    let mut plane = Plane::start_sealed(vec![base.clone(), expected.clone()]).await;
    assert!(plane.poll().await.unwrap());

    plane.fake.serve_delta(Some(document(DELTA)));
    plane.fake.serve(1);
    let answer = json!({"wireVersion": 8, "digest": "sha256:other", "delta": document(DELTA)});
    plane
        .fake
        .refuse(200, "application/json", &answer.to_string());
    assert!(matches!(plane.poll().await, Err(ControlError::Resync(_))));
    assert_eq!(plane.health().await["configDigest"], base["digest"]);

    plane.fake.resume();
    assert!(plane.poll().await.unwrap());
    let next = plane.fake.polls().last().unwrap().clone();
    assert_eq!(next["instance"]["acceptsDelta"], false);
    assert_eq!(plane.health().await["configDigest"], expected["digest"]);
}
