//! The versioning family: two versions of one API as two routes, and a deprecated version's headers, on
//! the document `test/versioning.test.ts` writes (`testdata/versioning.json`). The control-plane half
//! (the two routes' base paths and versions; the deprecated route's lifecycle and sunset date) stays in
//! bun, read through `poll()`.

use super::*;

const VERSIONING: &str = include_str!("../testdata/versioning.json");

#[tokio::test]
async fn two_versions_of_one_api_are_live_at_once_on_their_own_routes() {
    let backend = Backend::echo().await;
    let mut plane = Plane::start(&[VERSIONING], backend.addr).await;
    assert!(plane.poll().await.unwrap());

    assert_eq!(
        plane.get("/petstore/v1/store/inventory", &[]).await.status,
        StatusCode::OK
    );
    assert_eq!(
        plane.get("/petstore/v2/store/inventory", &[]).await.status,
        StatusCode::OK
    );
    // Both reached the origin with the base path stripped, each through its own route.
    let seen = backend.requests();
    assert_eq!(seen.len(), 2);
    assert!(
        seen.iter()
            .all(|request| request.target == "/store/inventory")
    );
}

#[tokio::test]
async fn a_deprecated_version_says_so_on_a_success_and_on_a_rejection() {
    let backend = Backend::echo().await;
    let mut plane = Plane::start(&[VERSIONING], backend.addr).await;
    assert!(plane.poll().await.unwrap());

    let ok = plane
        .get(
            "/sunsetting/pet",
            &[("x-api-key", "sk_dev_fixture_sunsetting")],
        )
        .await;
    assert_eq!(ok.status, StatusCode::OK);
    assert_eq!(ok.header("deprecation"), Some("true"));
    assert_eq!(ok.header("sunset"), Some("Fri, 01 Jan 2027 00:00:00 GMT"));

    // A consumer being rejected still needs to know the version is going away.
    let denied = plane.get("/sunsetting/pet", &[]).await;
    assert_eq!(denied.status, StatusCode::UNAUTHORIZED);
    assert_eq!(denied.header("deprecation"), Some("true"));
    assert_eq!(
        denied.header("sunset"),
        Some("Fri, 01 Jan 2027 00:00:00 GMT")
    );
}
