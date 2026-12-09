//! The credentials family: a route that names an application's own credential, on the document
//! `test/credentials.test.ts` writes (`testdata/credentials.json`). The control-plane half of the same
//! case (the document carries the reference and not the password; a credential a route names cannot
//! be deleted) stays on the control plane, where the store is.

use super::*;
use base64::{Engine as _, engine::general_purpose::STANDARD};

const CREDENTIALS: &str = include_str!("../testdata/credentials.json");

#[tokio::test]
async fn a_route_checks_its_applications_own_credential() {
    let backend = Backend::echo().await;
    let mut plane = Plane::start(&[CREDENTIALS], backend.addr).await;
    assert!(plane.poll().await.unwrap());

    assert_eq!(
        plane.get("/cred/pet", &[]).await.status,
        StatusCode::UNAUTHORIZED
    );
    let wrong = format!("Basic {}", STANDARD.encode("alice:wrong"));
    assert_eq!(
        plane
            .get("/cred/pet", &[("authorization", wrong.as_str())])
            .await
            .status,
        StatusCode::UNAUTHORIZED
    );
    let right = format!("Basic {}", STANDARD.encode("alice:s3cret"));
    let answer = plane
        .get("/cred/pet", &[("authorization", right.as_str())])
        .await;
    assert_eq!(
        answer.status,
        StatusCode::OK,
        "{}",
        String::from_utf8_lossy(&answer.body)
    );
    // The credential does not reach the backend unless the policy opts in to forwarding it.
    let seen = backend.requests();
    assert!(
        seen.iter()
            .all(|request| request.header("authorization").is_none())
    );
}
