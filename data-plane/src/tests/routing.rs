//! The routing family: which published route a request reaches, and what the backend is sent. These are
//! the rules the routing half of `test/shared.test.ts` asserted against the
//! route table and helpers, which are being deleted: host precedence, root fallback and segment
//! boundaries; base-path stripping; the backend join; the template variables; and the client address a
//! trusted proxy chain resolves to.

use super::*;
use hyper::Uri;
use std::net::IpAddr;
use time::{Duration as TimeDuration, OffsetDateTime};

/// A route declared under `host` at `base`, identified by `"host|base"` in its `resourceId` so a test can
/// tell which declaration the table returned.
fn route_at(backend: SocketAddr, host: &str, base: &str, policy: Value) -> Value {
    let mut route = route_with_policy(backend, base, "rest", policy);
    route["host"] = json!(host);
    route["resourceId"] = json!(format!("{host}|{base}"));
    route
}

/// The request-side host rule of the route table: the `Host` header lowercased with its port removed.
fn host_key(host: &str) -> String {
    let host = host.to_ascii_lowercase();
    match host.rsplit_once(':') {
        Some((name, _)) if !host.starts_with('[') => name.to_owned(),
        _ => host,
    }
}

/// A path is under a base path only at a segment boundary; the root base path matches everything.
fn matches_base(path: &str, base: &str) -> bool {
    base == "/" || path == base || path.starts_with(&format!("{base}/"))
}

/// The declaration the route table answers with: the longest matching base path whose host is exact, else the
/// longest matching base path under the wildcard host.
fn expected<'a>(
    declared: &[(&'a str, &'a str)],
    host: &str,
    path: &str,
) -> Option<(&'a str, &'a str)> {
    let mut hits: Vec<(&str, &str)> = declared
        .iter()
        .copied()
        .filter(|(_, base)| matches_base(path, base))
        .collect();
    hits.sort_by_key(|(_, base)| std::cmp::Reverse(base.len()));
    hits.iter()
        .copied()
        .find(|(declared, _)| *declared == host)
        .or_else(|| hits.iter().copied().find(|(declared, _)| *declared == "*"))
}

#[tokio::test]
async fn the_route_table_keeps_host_precedence_root_fallback_and_segment_boundaries() {
    let backend = echo_backend().await;
    let mut declarations: Vec<(&str, &str)> = vec![
        ("*", "/"),
        ("*", "/store"),
        ("*", "/store/admin/roles"),
        ("store.lab", "/store"),
        ("store.lab", "/store/admin"),
        ("root.lab", "/"),
        ("isolated.lab", "/reserved"),
    ];
    let team: Vec<String> = (0..1_000)
        .map(|i| format!("/it/team/api{i}/exchanges"))
        .collect();
    declarations.extend(team.iter().map(|base| ("*", base.as_str())));

    let routes: Vec<Value> = declarations
        .iter()
        .map(|(host, base)| route_at(backend, host, base, json!({})))
        .collect();
    let snapshot = compile(routes).await;

    let hosts = ["store.lab", "root.lab", "unrelated.lab", "isolated.lab", ""];
    let mut paths: Vec<String> = [
        "/",
        "/store",
        "/store/",
        "/storeX",
        "/Store",
        "/store/admin/roles/1",
        "/reserved",
    ]
    .iter()
    .map(|path| (*path).to_owned())
    .collect();
    paths.push(format!("/reserved/{}", "deep/".repeat(500)));
    paths.extend((0..1_000).map(|i| format!("/it/team/api{i}/exchanges/123")));

    for host in hosts {
        for path in &paths {
            let want = expected(&declarations, host, path).map(|(h, b)| format!("{h}|{b}"));
            let got = snapshot
                .route(&host_key(host), path)
                .map(|route| route.log.id.clone());
            assert_eq!(got, want, "host {host:?} path {path:?}");
        }
    }
    // The mixed-case, ported host with a port reaches the lowercase declaration, as the gateway keys it.
    let mixed = snapshot
        .route(&host_key("STORE.lab:8080"), "/store/x")
        .unwrap();
    assert_eq!(mixed.log.id, "store.lab|/store");
}

#[tokio::test]
async fn a_host_with_a_port_reaches_its_exact_route_over_the_wildcard() {
    let exact = echo_backend().await;
    let wildcard = echo_backend().await;
    let snapshot = compile(vec![
        route_at(
            wildcard,
            "*",
            "/store",
            json!({"headers.request": {"set": {"X-Route": "wildcard"}}}),
        ),
        route_at(
            exact,
            "store.lab",
            "/store",
            json!({"headers.request": {"set": {"X-Route": "exact"}}}),
        ),
    ])
    .await;
    let address = gateway_at(snapshot).await;

    // The backend is `…/backend`, so what it sees is that prefix plus the whole path (no strip here).
    let (_, _, reached) = exchange(
        "GET",
        format!("http://{address}/store/x"),
        &[("host", "STORE.lab:8080")],
        "",
    )
    .await;
    // The base path is stripped by default, so the backend sees `/backend` plus the rest of the path.
    assert!(
        reached.starts_with("GET /backend/x route=exact "),
        "{reached}"
    );

    let (_, _, other) = exchange(
        "GET",
        format!("http://{address}/store/x"),
        &[("host", "unrelated.lab")],
        "",
    )
    .await;
    assert!(
        other.starts_with("GET /backend/x route=wildcard "),
        "{other}"
    );
}

#[tokio::test]
async fn stripping_the_base_path_leaves_an_absolute_path_and_keeps_the_query() {
    let backend = echo_backend().await;
    let snapshot = compile(vec![
        route_at(
            backend,
            "*",
            "/petstore",
            json!({"rewrite": {"stripBasePath": true}}),
        ),
        route_at(
            backend,
            "*",
            "/",
            json!({"rewrite": {"stripBasePath": true}}),
        ),
    ])
    .await;
    let address = gateway_at(snapshot).await;

    // What the backend saw, as `method target`: the target is the path and query after the base path.
    let sent = |path: &'static str| async move {
        let (status, _, body) = exchange("GET", format!("http://{address}{path}"), &[], "").await;
        assert_eq!(status, StatusCode::OK);
        body.split(' ').take(2).collect::<Vec<_>>().join(" ")
    };
    assert_eq!(sent("/petstore/pet/1?x=1").await, "GET /backend/pet/1?x=1");
    assert_eq!(sent("/petstore").await, "GET /backend/");
    // A segment boundary, not a prefix: `/petstoreXYZ` is the root route's, so nothing is stripped.
    assert_eq!(
        sent("/petstoreXYZ/pet").await,
        "GET /backend/petstoreXYZ/pet"
    );
}

#[test]
fn the_backend_path_segment_survives_the_join() {
    let join = |base: &str, path: &str, query: Option<&str>| {
        upstream(&base.parse::<Uri>().unwrap(), path, query)
            .unwrap()
            .to_string()
    };
    assert_eq!(
        join("https://petstore.swagger.io/v2", "/pet/1", Some("x=1")),
        "https://petstore.swagger.io/v2/pet/1?x=1"
    );
    assert_eq!(
        join("https://host/v2/", "/pet", None),
        "https://host/v2/pet"
    );
    assert_eq!(join("http://host:8080", "/", None), "http://host:8080/");
}

#[tokio::test]
async fn a_template_substitutes_the_closed_set_of_variables() {
    let snapshot = compile(vec![route_with_policy(
        "127.0.0.1:9".parse().unwrap(),
        "/x",
        "rest",
        json!({}),
    )])
    .await;
    let route = snapshot.route("example.test", "/x/y").unwrap();
    let mut headers = HeaderMap::new();
    headers.insert("grant_type", HeaderValue::from_static("client_credentials"));
    headers.append("x-many", HeaderValue::from_static("a"));
    headers.append("x-many", HeaderValue::from_static("b"));
    let context = template::Context {
        route,
        environment: "dev",
        subscription: None,
        operation: None,
        request_id: "req-1",
        trace_id: None,
        client_ip: "10.0.0.1".parse().unwrap(),
        query: Some("a=1&a=2"),
        headers: Some(&headers),
        claims: None,
        jwt: false,
        certificate: None,
        now: OffsetDateTime::UNIX_EPOCH + TimeDuration::seconds(0),
    };
    assert_eq!(
        template::render(
            "hi ${environment} at ${route.basePath} for ${request.id} ${query.a}",
            &context
        ),
        "hi dev at /x for req-1 1"
    );
    // A header is read case-insensitively, repeated values joined as the preconditions join them, and
    // an absent one is empty.
    assert_eq!(
        template::render(
            "${header.Grant_Type}|${header.x-many}|${header.absent}",
            &context
        ),
        "client_credentials|a, b|"
    );
}

#[test]
fn the_headers_a_policy_reads_are_found_in_every_string() {
    let mut found = Vec::new();
    template::referenced_headers(
        &json!({"set": {"a": "${header.X-One} and ${ header.two }"}, "list": ["${header.}", "${query.x}"]}),
        &mut found,
    );
    found.sort();
    assert_eq!(found, ["two", "x-one"]);
}

/// The client address a socket peer and its `X-Forwarded-For` resolve to, behind the trusted proxies.
fn resolved(peer: &str, forwarded: Option<&str>) -> IpAddr {
    let proxies: Vec<ipnet::IpNet> = ["10.89.1.0/24", "127.0.0.1/32"]
        .iter()
        .map(|cidr| cidr.parse().unwrap())
        .collect();
    let mut headers = HeaderMap::new();
    if let Some(forwarded) = forwarded {
        headers.insert("x-forwarded-for", HeaderValue::from_str(forwarded).unwrap());
    }
    IngressPeer::Tcp(peer.parse().unwrap()).client_ip(&headers, &proxies)
}

#[test]
fn a_mapped_trusted_peer_is_still_a_trusted_proxy_so_the_forwarded_chain_is_read() {
    let client_ip: IpAddr = "203.0.113.9".parse().unwrap();
    assert_eq!(resolved("::ffff:10.89.1.1", Some("203.0.113.9")), client_ip);
    assert_eq!(resolved("10.89.1.1", Some("203.0.113.9")), client_ip);
}

#[test]
fn an_untrusted_peer_is_the_client_whatever_the_header_says() {
    let peer: IpAddr = "8.8.8.8".parse().unwrap();
    assert_eq!(
        resolved("::ffff:8.8.8.8", Some("203.0.113.9")).to_canonical(),
        peer
    );
    assert_eq!(resolved("::ffff:8.8.8.8", None).to_canonical(), peer);
}

#[test]
fn an_untrusted_mapped_peer_is_recorded_in_its_canonical_ipv4_form() {
    assert_eq!(
        resolved("::ffff:8.8.8.8", None),
        "8.8.8.8".parse::<IpAddr>().unwrap()
    );
    assert_eq!(
        resolved("::ffff:8.8.8.8", Some("203.0.113.9")),
        "8.8.8.8".parse::<IpAddr>().unwrap()
    );
}

#[test]
fn the_chain_is_read_from_the_right_past_trusted_hops_in_either_spelling() {
    let client_ip: IpAddr = "203.0.113.9".parse().unwrap();
    assert_eq!(
        resolved("::ffff:10.89.1.1", Some("203.0.113.9, ::ffff:10.89.1.7")),
        client_ip
    );
    // A spoofed leftmost entry does not win.
    assert_eq!(
        resolved("::ffff:10.89.1.1", Some("10.0.0.1, 203.0.113.9")),
        client_ip
    );
}

#[test]
fn every_hop_trusted_or_an_unusable_header_falls_back_to_the_peer() {
    let peer: IpAddr = "10.89.1.1".parse().unwrap();
    assert_eq!(
        resolved("::ffff:10.89.1.1", Some("::ffff:10.89.1.7")).to_canonical(),
        peer
    );
    assert_eq!(
        resolved("::ffff:10.89.1.1", Some("not-an-address")).to_canonical(),
        peer
    );
}

#[tokio::test]
async fn the_rate_window_is_aligned_to_the_epoch() {
    // Fixed windows aligned to the UTC epoch: the reset the gateway reports is the next boundary of the
    // period, so it is a multiple of the period and within one period of now.
    let backend = Backend::echo().await;
    let mut plane =
        Plane::start(&[include_str!("../testdata/data_plane.json")], backend.addr).await;
    assert!(plane.poll().await.unwrap());
    let key = fixture_key("metered");
    let answer = plane
        .get("/metered/a", &[("X-Api-Key", key.as_str())])
        .await;
    assert_eq!(answer.status, StatusCode::OK);
    let reset: i64 = answer.header("x-ratelimit-reset").unwrap().parse().unwrap();
    let now = OffsetDateTime::now_utc().unix_timestamp();
    assert_eq!(reset % 60, 0);
    assert!(reset > now && reset - now <= 60, "reset {reset} now {now}");
}

/// A backend that answers after a pause, with the method, target and `x-pet` header it was sent. The pause is
/// what makes a per-operation `timeoutMs` observable: a short one on the matched operation answers 504, and a
/// long one or none answers 200.
async fn slow_backend() -> SocketAddr {
    local_http(|request, _| async move {
        tokio::time::sleep(std::time::Duration::from_millis(300)).await;
        let pet = request
            .headers()
            .get("x-pet")
            .and_then(|value| value.to_str().ok())
            .unwrap_or("-")
            .to_owned();
        let seen = format!("{} {} pet={pet}", request.method(), request.uri());
        response(Status::OK, "text/plain", seen.into())
    })
    .await
    .0
}

/// The Petstore contract the bun operation-matching cases declare. `listPets` and `getPetMine` carry a short
/// timeout, so a request that matches either of them is the one that answers 504.
fn pets_route(backend: SocketAddr) -> Value {
    route_with_operations(
        backend,
        "/rest",
        "rest",
        json!({"timeoutMs": 5000,
            "operations[\"listPets\"].timeoutMs": 50,
            "operations[\"getPetMine\"].timeoutMs": 50}),
        json!([
            {"id": "listPets", "method": "GET", "template": "/pets", "schemaState": "no-schema"},
            {"id": "getPet", "method": "GET", "template": "/pets/{petId}", "schemaState": "no-schema"},
            {"id": "getPetOwner", "method": "GET", "template": "/pets/{petId}/owner", "schemaState": "no-schema"},
            {"id": "getPetMine", "method": "GET", "template": "/pets/mine", "schemaState": "no-schema"},
            {"id": "addPet", "method": "POST", "template": "/pets", "schemaState": "no-schema"}
        ]),
    )
}

/// The status the pets route answers `method path` with: 504 when the matched operation has the short timeout,
/// 200 when it matched one without, and 404 when no operation matches.
async fn answered(address: SocketAddr, method: &str, path: &str) -> StatusCode {
    exchange(method, format!("http://{address}/rest{path}"), &[], "")
        .await
        .0
}

#[tokio::test]
async fn a_static_segment_beats_a_parameter_and_literals_are_compared_before_decoding() {
    let address = gateway_at(compile(vec![pets_route(slow_backend().await)]).await).await;
    // The literal operation wins over `/pets/{petId}`, so it is the short timeout that answers.
    assert_eq!(
        answered(address, "GET", "/pets/mine").await,
        StatusCode::GATEWAY_TIMEOUT
    );
    // Any other value is the parameter, which has no timeout of its own.
    assert_eq!(answered(address, "GET", "/pets/7").await, StatusCode::OK);
    // `mi%6Ee` is `mine` once decoded, but a literal is compared on the raw segment, so it is the parameter.
    assert_eq!(
        answered(address, "GET", "/pets/mi%6Ee").await,
        StatusCode::OK
    );
}

#[tokio::test]
async fn the_path_arity_is_part_of_the_operation_match() {
    let address = gateway_at(compile(vec![pets_route(slow_backend().await)]).await).await;
    assert_eq!(
        answered(address, "GET", "/pets/7/owner").await,
        StatusCode::OK
    );
    // Three segments past the base path under no declared template is not a match at all.
    assert_eq!(
        answered(address, "GET", "/pets/7/owner/extra").await,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        answered(address, "GET", "/pets/7/owner/extra/more").await,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        answered(address, "GET", "/pets").await,
        StatusCode::GATEWAY_TIMEOUT
    );
}

#[tokio::test]
async fn a_head_falls_back_to_the_get_operation_of_the_same_arity() {
    let address = gateway_at(compile(vec![pets_route(slow_backend().await)]).await).await;
    // The method is part of the match: no declared DELETE, and POST reaches only `addPet`.
    assert_eq!(
        answered(address, "DELETE", "/pets").await,
        StatusCode::NOT_FOUND
    );
    assert_eq!(answered(address, "POST", "/pets").await, StatusCode::OK);
    // A HEAD is a GET whose body is discarded: it takes the GET operation of its arity, literal first.
    assert_eq!(
        answered(address, "HEAD", "/pets").await,
        StatusCode::GATEWAY_TIMEOUT
    );
    assert_eq!(
        answered(address, "HEAD", "/pets/mine").await,
        StatusCode::GATEWAY_TIMEOUT
    );
    assert_eq!(answered(address, "HEAD", "/pets/7").await, StatusCode::OK);
}

#[tokio::test]
async fn a_path_parameter_is_decoded_while_the_path_is_split_before_decoding() {
    let route = route_with_operations(
        slow_backend().await,
        "/rest",
        "rest",
        json!({"timeoutMs": 5000, "headers.request": {"set": {"X-Pet": "${path.petId}"}}}),
        json!([{"id": "getPet", "method": "GET", "template": "/pets/{petId}", "schemaState": "no-schema"}]),
    );
    let address = gateway_at(compile(vec![route]).await).await;
    let (status, _, body) =
        exchange("GET", format!("http://{address}/rest/pets/a%2Fb"), &[], "").await;
    assert_eq!(status, StatusCode::OK, "{body}");
    // The backend is sent the escaped segment as one segment, and the template sees its decoded value. The
    // match was on the raw path: `/pets/a/b` decoded first would be three segments and match nothing.
    assert_eq!(body, "GET /backend/pets/a%2Fb pet=a/b", "{body}");
}

/// RFC 9112 §3.2: the gateway's own listener is met without an NGINX in front to refuse these.
#[tokio::test]
async fn a_request_names_exactly_one_host() {
    use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
    let route = route_with_operations(
        slow_backend().await,
        "/rest",
        "rest",
        json!({"timeoutMs": 5000}),
        json!([{"id": "getPet", "method": "GET", "template": "/pets/{petId}", "schemaState": "no-schema"}]),
    );
    let address = gateway_at(compile(vec![route]).await).await;
    for (head, wanted) in [
        ("HTTP/1.1\r\nHost: a.test\r\n", "200"),
        ("HTTP/1.1\r\n", "400"),
        ("HTTP/1.1\r\nHost: a.test\r\nHost: b.test\r\n", "400"),
        ("HTTP/1.0\r\nHost: a.test\r\nHost: a.test\r\n", "400"),
        ("HTTP/1.0\r\n", "200"),
    ] {
        let mut socket = tokio::net::TcpStream::connect(address).await.unwrap();
        socket
            .write_all(format!("GET /rest/pets/1 {head}Connection: close\r\n\r\n").as_bytes())
            .await
            .unwrap();
        let mut answer = String::new();
        socket.read_to_string(&mut answer).await.unwrap();
        assert_eq!(answer.split(' ').nth(1), Some(wanted), "{head:?}: {answer}");
    }
}

/// Review 2026-12-23 §M16: a servlet container drops `;parameters` before it resolves dot segments, and other
/// servers decode `%2f` or read `\` as a separator. Any of them would have left the published base path.
#[tokio::test]
async fn a_dot_segment_a_backend_could_read_is_refused_however_it_is_written() {
    let route = route_with_operations(
        slow_backend().await,
        "/rest",
        "rest",
        json!({"timeoutMs": 5000}),
        json!([{"id": "getPet", "method": "GET", "template": "/pets/{petId}", "schemaState": "no-schema"}]),
    );
    let address = gateway_at(compile(vec![route]).await).await;
    for segment in [
        "..;",
        "..;a=b",
        ".;x",
        "%2e%2E;x",
        "..%2fadmin",
        "a%2F..",
        "a%5c..%5Cb",
        "a\\b",
        "..%3bx",
    ] {
        let (status, _, body) = exchange(
            "GET",
            format!("http://{address}/rest/pets/{segment}"),
            &[],
            "",
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{segment}: {body}");
        assert!(
            body.contains("Unsupported path encoding"),
            "{segment}: {body}"
        );
    }
    // Dots and parameters that name no parent are data.
    for segment in ["a..b", "...", "v1.2;x=1", "a%2Fb", "a%5Cb"] {
        let (status, _, body) = exchange(
            "GET",
            format!("http://{address}/rest/pets/{segment}"),
            &[],
            "",
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{segment}: {body}");
    }
}
