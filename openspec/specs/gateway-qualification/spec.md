# Gateway qualification

## Purpose

Define the supported behavior of the data plane, the production gateway. It is deployed behind
NGINX `http`; its measured capacity is in `reports/gateway-capacity.md`.

## Requirements

### Requirement: Terminate TLS directly when configured on the listener

The gateway SHALL offer direct TLS when supplied local server credentials and retain clear HTTP/1.1 for same-host ingress deployments.

#### Scenario: The gateway owns the public TLS connection

- **GIVEN** the operator supplies a local certificate chain and its private key
- **WHEN** a client connects to that listener
- **THEN** the gateway SHALL negotiate TLS 1.3 and serve HTTP/2 or HTTP/1.1
- **AND** a client that offers no TLS 1.3 SHALL be refused at the handshake with a `protocol_version` alert: the listener offers TLS 1.3 alone, so no TLS 1.2 suite, CBC or otherwise, is ever negotiated (`edge_tls.rs`; measured by `realworld/tls-check.sh`). Origin and control-plane legs still offer TLS 1.2 and 1.3
- **AND** if the operator supplies a client CA bundle the gateway SHALL verify a presented certificate against that bundle at the handshake and SHALL refuse a connection without one, unless `DP_TLS_CLIENT_CERT` is `optional`
- **AND** verified socket provenance SHALL determine the HTTPS scheme and client address without trusting forwarded assertions

#### Scenario: TLS is terminated by NGINX

- **GIVEN** the operator runs the gateway on the VM-local loopback behind NGINX
- **WHEN** NGINX forwards a request on the trusted connection
- **THEN** the clear listener SHALL retain HTTP/1.1 support and delegate certificate assertions to the configured trusted proxy boundary

#### Scenario: NGINX uses a clear HTTP/2 upstream on the same VM

- **GIVEN** `APIM_RUST_PROXY_HTTP2=1` on a clear loopback TCP listener with a configured trusted proxy
- **WHEN** a trusted proxy connects using the HTTP/2 connection preface
- **THEN** the gateway SHALL serve HTTP/2 on that connection and use the same policy and certificate assertion checks as for trusted HTTP/1.1
- **AND** the listener SHALL retain HTTP/1.1 support for health checks and connections that upgrade to WebSockets

#### Scenario: A TLS-only front proxy sends the PROXY protocol

- **GIVEN** `APIM_RUST_PROXY_PROTOCOL=1` on a clear loopback TCP listener with a configured trusted proxy
- **WHEN** a trusted peer's connection begins with a PROXY protocol v1 or v2 header
- **THEN** the gateway SHALL take the client address from it, and the scheme as `https` unless a v2 SSL TLV reports a client that did not use TLS
- **AND** it SHALL take the client certificate's subject DN, issuer DN, fingerprint and SANs from the v2 TLVs `0xE0`, `0xE1`, `0xE2` and `0xE3`, and count the certificate verified only when the SSL TLV reports one presented on that connection with a verify result of 0
- **AND** every forwarded and certificate header the client wrote SHALL be removed and replaced with those values, so the same trusted-proxy policy and certificate checks apply as behind an HTTP-mode proxy
- **AND** a connection without a header SHALL be served as the loopback peer's own, with every forwarded and certificate header removed and none asserted
- **AND** a v2 LOCAL command SHALL be treated as no header, and a malformed or truncated header, a v2 header longer than 8 KiB plus its 16-byte prefix, or none decided within 10 s SHALL close the connection
- **AND** `APIM_RUST_PROXY_PROTOCOL=1` SHALL fail at startup for a non-loopback or direct TLS listener, or when no proxy is configured

#### Scenario: An instance sets the HTTP/2 receive windows

- **GIVEN** direct TLS or clear HTTP/2 from a configured loopback proxy is enabled
- **WHEN** a new HTTP/2 connection is negotiated
- **THEN** the gateway SHALL advertise the `APIM_RUST_HTTP2_CONN_WINDOW_MIB` connection window, bounded from 1 to 64 MiB and defaulting to 16 MiB
- **AND** it SHALL advertise the `APIM_RUST_HTTP2_STREAM_WINDOW_KIB` stream window, bounded from 64 to 16384 KiB, defaulting to 512 KiB, and no larger than the connection window
- **AND** a value outside either bound, or a stream window larger than the connection window, SHALL fail at startup
- **AND** the policy validation limits, shared byte budget and HTTP/1.1 behavior SHALL still apply
- **AND** `APIM_RUST_PROXY_HTTP2=1` SHALL fail at startup for a non-loopback, direct TLS or Unix listener, or when no proxy is configured

#### Scenario: Several streams on one connection wait for blocking-validation memory

- **GIVEN** a client multiplexes many large uploads on one HTTP/2 connection and some of them wait for the shared byte budget
- **WHEN** the waiting streams' bodies keep arriving
- **THEN** each waiting stream SHALL hold at most its stream window of unread data
- **AND** with the default windows, an admitted stream on that connection SHALL NOT stall behind waiting streams until more than 31 of them are waiting at once

#### Scenario: A TLS connection is read in blocks

- **GIVEN** the gateway terminates TLS from a client or opens TLS to an origin
- **WHEN** records arrive on the socket
- **THEN** the gateway SHALL read the socket in blocks of 64 KiB and serve the TLS layer from that buffer rather than issuing one read per 4 KiB the TLS layer requests
- **AND** writes SHALL pass to the socket unbuffered, so no response byte waits on a flush

#### Scenario: The key-exchange policy selects the groups every TLS leg uses

- **GIVEN** a key-exchange policy of `hybrid-preferred`, `classical` or `hybrid-only`
- **WHEN** a TLS leg is built with it
- **THEN** it SHALL be built on the aws-lc-rs provider offering the groups of that policy in this order: `hybrid-preferred` X25519MLKEM768, secp384r1; `classical` secp384r1; `hybrid-only` X25519MLKEM768 alone
- **AND** it SHALL offer no cipher suite but those with AES-GCM and, in TLS 1.2, an ephemeral elliptic-curve exchange
- **AND** the reason SHALL be that only what NIST accepts through 2028 is offered (SP 800-131A Rev. 3, `crypto-status.csv`), and first what it accepts after 2032: X25519 and P-256 alone and ChaCha20-Poly1305 are not accepted, and ML-KEM makes the hybrid acceptable
- **AND** a listener SHALL choose the first group of that order the client offers, whatever order the client has
- **AND** the direct TLS listener and every origin connection SHALL take the policy from the active document's `tlsKeyExchange` setting (`gateway-settings`), and `hybrid-preferred` while no document is active
- **AND** the control-plane connection SHALL take it from `GATEWAY_CP_TLS_KEY_EXCHANGE`, `hybrid-preferred` when unset, because the poll that delivers the setting cannot depend on it
- **AND** a `GATEWAY_CP_TLS_KEY_EXCHANGE` of any other value, including an empty or non-UTF-8 one, SHALL fail startup with a message that names the variable and its three legal values
- **AND** no TLS configuration SHALL rely on a process-default crypto provider

#### Scenario: The ingress policy changes without a restart

- **GIVEN** a direct TLS listener serving under one policy
- **WHEN** a document whose `tlsKeyExchange` differs is activated
- **THEN** every handshake that starts after the activation SHALL use the new policy, from an acceptor built for each policy when the listener started, so activation cannot fail on it
- **AND** a connection already established SHALL keep the group it negotiated and SHALL NOT be closed

#### Scenario: A direct TLS handshake reports the group it used

- **GIVEN** the gateway terminates TLS
- **WHEN** a handshake completes and its request is logged
- **THEN** the terminal access line SHALL carry `tls.kxGroup` naming the negotiated group, one of `X25519MLKEM768`, `X25519`, `secp256r1`, `secp384r1`, or `other`
- **AND** a line for a request that did not arrive over direct TLS SHALL omit `tls`
- **AND** `/healthz` SHALL report `tlsKeyExchange.policy` (the active document's), `tlsKeyExchange.controlPlane`, the completed handshakes per group under the same five keys, of which `X25519` and `secp256r1` stay at zero because no policy offers them, and the handshakes that did not complete, so the key set stays fixed whatever clients send
- **AND** with direct TLS on, every poll SHALL carry the same handshake counts in `instance.process.tlsHandshakes`, cumulative since the process started, so the fleet view can show which groups a replica's clients use before an administrator chooses `hybrid-only`

#### Scenario: A hybrid-only listener refuses a classical client

- **GIVEN** the active document's `tlsKeyExchange` is `hybrid-only`
- **WHEN** a client offers no X25519MLKEM768 key share and no hybrid group
- **THEN** the handshake SHALL fail, the connection SHALL NOT be served, and the failure SHALL count in `tlsKeyExchange.handshakes.failed`

#### Scenario: NGINX connects through a private Unix socket

- **GIVEN** the operator enables the Unix listener in a gateway-owned directory that denies write access to the proxy group and any access to other users
- **WHEN** NGINX forwards HTTP/1.1 through the socket
- **THEN** the gateway SHALL trust forwarded address, scheme and certificate assertions on the socket
- **AND** the socket SHALL be readable and writable only by its owner and group
- **AND** the gateway's loopback TCP listener SHALL serve health and readiness probes only
- **AND** startup SHALL reject direct TLS in this mode
- **AND** a replacement process SHALL recover a stale owned socket path after exclusive locking and SHALL leave a live socket or any non-socket path intact

### Requirement: Charge gzip response inspection for retained bytes

The platform SHALL charge gzip response inspection for retained bytes.

#### Scenario: A blocking response carries gzip

- **GIVEN** the gzip wire body and decoded body both fit the route's inspection limit
- **WHEN** the gateway reads the response for blocking validation
- **THEN** it SHALL charge the compressed frame while it is retained, charge the decoder's working memory and grow the decoded output's charge with its allocated capacity
- **AND** it SHALL verify all gzip members and the response contract before sending the decoded body
- **AND** it SHALL keep the decoded allocation charged until the last downstream reference is released

#### Scenario: An instance enables direct gzip output

- **GIVEN** `APIM_RUST_GZIP_DIRECT_OUTPUT=1`
- **WHEN** the gateway decompresses a blocking gzip body in frames
- **THEN** the gateway MAY decode into the final validation buffer without staging decoded blocks
- **AND** the wire limit, decoded limit, shared byte budget, gzip member checks and validation behavior SHALL still apply

### Requirement: Observe exchanges through the existing gateway contracts

The gateway SHALL report bounded per-resource telemetry through its normal poll and send unsampled access lines to the configured sink. It SHALL observe dispatched body frames without making streaming wait for a complete body.

#### Scenario: The access-log sink stalls

- **WHEN** the access-log queue stays full for 100 ms because its sink is not draining
- **THEN** the gateway SHALL serve the exchange without its access line and count the dropped line in `accessLog.errors`
- **AND** a stalled sink SHALL NOT hold requests outside the instance concurrency limit

#### Scenario: An operator enables temporary body capture

- **GIVEN** an active capture expiry on a route with access logging enabled
- **WHEN** an exchange arrives before the expiry on the instance clock
- **THEN** the gateway SHALL record redacted previews of readable bodies up to the shared 8 KiB limit
- **AND** redaction SHALL cover credential-shaped JSON members, form fields, XML elements and XML attributes alike, a form field up to its `&` or line end even when it holds spaces
- **AND** it SHALL request an identity-coded response and SHALL stop taking new previews when the window expires or is removed
- **AND** when an origin still sends gzip, deflate, Brotli or Zstandard, the gateway SHALL decode only a bounded prefix for its preview and forward the original encoded body

#### Scenario: An operation uses the last occurrence of a repeated JSON member

- **GIVEN** a JSON policy explicitly selects `last-wins`
- **WHEN** an inspected body contains a repeated object member
- **THEN** the gateway SHALL check the syntax and structural limits of all occurrences and apply the schema to the final value
- **AND** an accepted exchange SHALL retain the original wire body

#### Scenario: An inspected body uses a composed JSON schema

- **WHEN** a schema combines a reference, a literal choice, conjunction, union, exclusive union, negation or conditional with supported schema constraints
- **THEN** the gateway SHALL apply every assertion and match literal objects and arrays by value
- **AND** it SHALL accept an exclusive union only when precisely one branch matches

#### Scenario: An operation uses the richer compiled JSON contract

- **GIVEN** a compiled schema uses recursive references, string patterns and formats, property names and patterns, tuple prefixes, unique items or bounded `contains`
- **WHEN** a gateway validates the representation
- **THEN** it SHALL apply the constraints from the artifact and retain the JSON structural limits in every validation mode
- **AND** reference evaluation and assertion evaluation SHALL remain bounded
- **AND** a JSON body SHALL be checked as it is read, and only the parts of it that a keyword without a streaming rule applies to SHALL be built as values in memory
- **AND** a part longer than 64 KiB SHALL be read where it lies and never be built as one value, whether the body is accepted, refused or its errors are named, with the same verdict and the same errors as for a short one- **AND** a schema or XSD whose references would expand past 16,384 rules SHALL be evaluated from its definitions instead of being written out, with the same verdicts (review 2026-12-23 §H3)
- **AND** a JSON body whose alternatives re-read more than 64 times its size plus 1 MiB SHALL be refused, whatever encloses the alternatives, a `not` included
- **AND** a property name longer than 4096 bytes SHALL match no pattern property, as an over-long string fails a `pattern`, and a schema without length keywords SHALL NOT measure string length

#### Scenario: A large body is refused

- **GIVEN** a JSON body of 20 MB whose last line breaks the contract
- **WHEN** the gateway names what is wrong with it
- **THEN** the errors SHALL name that line, and naming them SHALL take less than 4 MiB of memory beside the body
- **AND** as many evaluations SHALL be allowed for naming the errors as for finding them, so a body refused for one value is not said to have run out of evaluations
- **AND** the reason SHALL be that a tree of small values takes 45 times its text, which no budget counted: one such call ended a gateway of 480 MB (operator report 2026-12-29)

#### Scenario: An upgraded WebSocket session closes
- **GIVEN** a WebSocket session was opened through a published route
- **WHEN** the tunnel closes
- **THEN** the gateway SHALL record one terminal access line with the route, handshake status and closure reason
- **AND** the route telemetry SHALL count forwarded WebSocket payload bytes in each direction without recording those payloads
- **AND** the terminal line SHALL carry the closure reason as `closeReason`, the key the stream line carries, and as `note`; the gateway writes one terminal exchange line with the handshake status where a stream line with `kind` `websocket` and no status would be written (recorded difference: one line per session)


#### Scenario: An SSE response ends

- **GIVEN** a published route streams an SSE response
- **WHEN** the stream ends or a policy closes it
- **THEN** the gateway SHALL record one terminal access line with the reason and session duration
- **AND** route telemetry SHALL count forwarded response bytes for the session

#### Scenario: Blocking validation runs out of its shared buffering budget

- **GIVEN** a request or response needs blocking body validation
- **WHEN** the instance cannot reserve its initial or additional bytes within its shared budget and any applicable admission wait
- **THEN** the gateway SHALL return HTTP 503 with the `validate-budget` telemetry outcome
- **AND** the instance validation counters sent on the poll SHALL keep budget shedding distinct from validation rejection and warning observations

#### Scenario: The control plane acknowledges telemetry

- **WHEN** a poll returns accepted telemetry windows
- **THEN** the gateway SHALL clear only the series it sent for acknowledged windows that had closed before the request was formed
- **AND** it SHALL retain unacknowledged snapshots within the configured storage and report limits

### Requirement: Activate configuration and artifacts as one snapshot

The gateway SHALL activate a v6 configuration and the corresponding verified schema artifacts as one snapshot. It SHALL retain the active snapshot across transient poll or artifact failures and clear it when credentials are rejected. Unchanged polls SHALL preserve the active snapshot.

#### Scenario: An active policy changes without restarts

- **WHEN** the control plane publishes a supported policy update during traffic
- **THEN** each gateway applies the updated configuration under the same process identity
- **AND** requests already admitted keep using their original snapshot
- **AND** reading, parsing and compiling the document SHALL happen off the request runtime, so a
  change on a large estate does not hold requests in flight behind it

#### Scenario: An instance has just activated a new document

- **WHEN** a poll activates a new configuration
- **THEN** the next poll SHALL be sent after a quarter of a second, or `POLL_INTERVAL_SEC` if that
  is shorter, rather than a full interval later
- **AND** the reason SHALL be that the control plane learns of an activation only from the digest
  the next poll reports, and every operation and subscription waiting on the fleet waits for it

#### Scenario: An instance restarts while the control plane is unreachable

- **GIVEN** this instance has saved a fully supported snapshot in its private cache
- **WHEN** its first poll cannot reach or obtain a usable configuration from the control plane
- **THEN** it SHALL authenticate the saved snapshot against its gateway name, control-plane origin and current token
- **AND** it SHALL verify all required artifacts and backend TLS material before activating it
- **AND** a saved snapshot this build does not speak the wire version of SHALL be left unused without ending the poll loop
- **AND** it SHALL remove the saved snapshot when a poll rejects its gateway credential and serve no routes
- **AND** it SHALL report when its current configuration was restored from disk

### Requirement: Bounded REST and SOAP body validation

The gateway SHALL bound blocking request and response buffers and validate supported documents before forwarding their bytes. It SHALL bound both wire and decoded sizes when it validates gzip, deflate, Brotli or Zstandard responses.

#### Scenario: Blocking validation in both directions

- **WHEN** the gateway receives valid REST JSON or SOAP matching the configured OpenAPI or WSDL-derived XSD artifact
- **THEN** the gateway preserves the request ID and each validated representation's bytes
- **AND** schema errors and read failures return a deliberate HTTP failure

#### Scenario: An operator checks blocking body memory pressure

- **WHEN** instance health is queried
- **THEN** it SHALL expose the current reserved byte count and cumulative blocking body budget rejections
- **AND** the counters SHALL distinguish request reservations, initial response wire reservations, gzip decoder scratch, gzip input frames, gzip decoded output and other response decoding reservations
- **AND** the counters SHALL count a rejected reservation once and exclude temporary pressure resolved by waiting

#### Scenario: A body of unknown length has been read

- **GIVEN** a request or a response without a declared length, reserved for the most it may be
- **WHEN** the gateway has read it whole
- **THEN** the gateway SHALL return what the body does not need to the budget before it validates or forwards the body

#### Scenario: An operator enables blocking validation residency diagnostics

- **GIVEN** `APIM_RUST_VALIDATION_RESIDENCY=1`
- **WHEN** instance health is queried
- **THEN** it SHALL expose the active validation reservations and bytes and the completed reservation counts and cumulative hold durations, by request inspection, request forwarding, response inspection and response forwarding
- **AND** request collection and request validation SHALL be measured separately, with known request bodies of at least 8 MiB reported in separate large-body collection and validation phases
- **AND** the forwarding phase SHALL keep the allocation charged through its final body reference
- **AND** the diagnostics SHALL leave the shared budget and admission behavior in effect

#### Scenario: An instance reuses blocking body allocations

- **GIVEN** body buffer reuse is enabled, which is the default, and a known-length identity-coded body requires coalescing for blocking validation
- **WHEN** the allocation fits the reuse range
- **THEN** the gateway MAY reuse empty capacity without waiting for the pool
- **AND** it SHALL keep the active body charged against the normal budget and keep its bytes immutable until the last reference is released
- **AND** the reusable idle capacity SHALL be bounded at 16 MiB per process
- **AND** the instance health response SHALL expose counts of eligible allocations and reused allocations

#### Scenario: Blocking validation memory is momentarily full

- **GIVEN** `APIM_RUST_VALIDATION_WAIT_MS`, 2000 by default and at most 120000
- **WHEN** a new blocking request reservation, or the growth of a request body still arriving, does not fit the shared budget but could fit it
- **THEN** the gateway SHALL wait for bytes to be released, for at most that interval and within the request's existing deadlines, and SHALL refuse with the normal budget outcome when the wait ends unserved
- **AND** such a refusal SHALL happen before any byte of the request reaches the origin
- **AND** waiters SHALL be served first in, first out within three priorities: growth of a body that already holds budget bytes, then a response, then a new request
- **AND** a new reservation SHALL NOT overtake a waiter of the same or a more urgent priority, so a large body cannot be starved by smaller ones
- **AND** a release SHALL wake only the waiter whose turn it is
- **AND** at most 4096 requests SHALL wait per instance, and a reservation larger than the budget SHALL be refused at once
- **AND** optional observations and secondary allocations with a fallback SHALL continue to use immediate admission
- **AND** instance health SHALL expose the current number waiting and counts of admissions after waiting, timeouts and full-queue rejections
- **AND** a value of 0 SHALL refuse a request reservation that does not fit at once, and SHALL also refuse one that would overtake a waiting response

#### Scenario: Blocking validation memory is full when the origin answers

- **GIVEN** the origin has answered an exchange whose response body is buffered for blocking validation
- **WHEN** the response's reservation, its decoder's working memory, its claim on the large-body share or the growth of its wire or decoded bytes does not fit the shared budget
- **THEN** the gateway SHALL wait for bytes to be released until the exchange deadline, whatever `APIM_RUST_VALIDATION_WAIT_MS` says, rather than refuse the response for momentary fullness after the origin has acted
- **AND** when the exchange deadline passes after such a wait the client SHALL receive HTTP 503 with the `validate-budget` outcome, naming the gateway's buffer ceiling, and not a 504 that blames the backend
- **AND** that 503 SHALL carry `Retry-After: 1` when the request's method is safe, and otherwise SHALL carry none and say that the backend has already answered
- **AND** a response larger than the route's inspection limit or the whole budget SHALL still be refused at once

#### Scenario: A request is refused while its body is still arriving

- **WHEN** the gateway refuses a request before it has read the body, whichever ceiling or check refused it
- **THEN** it SHALL read and discard the rest of the body, for up to 30 seconds and up to the instance's body limit, so the refusal reaches a client or proxy that is still writing
- **AND** that reading SHALL NOT need a request slot, so it also happens at the instance's concurrent-request ceiling

#### Scenario: The ingress has no gateway to answer with

- **WHEN** the shipped NGINX ingress cannot reach a gateway, or a gateway ends the exchange without an answer
- **THEN** NGINX SHALL answer in `application/problem+json`: 503 when the request never reached a gateway, and 502 when it may have been processed
- **AND** `Retry-After: 1` SHALL be sent with every 503 of this kind, and with the 502 only when the method is GET, HEAD or OPTIONS
- **AND** a body or request target larger than the ingress accepts SHALL be refused with 413 or 414 in the same format

#### Scenario: The ingress takes only what NIST accepts through 2028

- **WHEN** a client opens a TLS connection to the shipped NGINX ingress
- **THEN** NGINX SHALL accept TLS 1.2 and 1.3 with AES-GCM suites alone, and the groups X25519MLKEM768, SecP384r1MLKEM1024, SecP256r1MLKEM768, secp384r1 and secp521r1, the hybrids first
- **AND** a client that offers only other groups or suites, such as X25519, P-256 or ChaCha20-Poly1305, SHALL be refused at the handshake
- **AND** a client SHALL be able to resume its session in both versions

#### Scenario: The ingress is asked for an address no API can have

- **GIVEN** every API's address begins with its domain, and a topic's with `/kafka-proxy`
- **WHEN** a request to the gateway's name has any other first segment
- **THEN** the shipped NGINX ingress SHALL answer 404 in `application/problem+json` itself and SHALL NOT contact the gateway
- **AND** the list SHALL hold every domain of `shared/domains.ts`, and a test SHALL compare the two
- **AND** an operator SHALL be able to add first segments with `INGRESS_EXTRA_PATHS`, for an API published before domains existed
- **AND** the portal's name SHALL answer every path as before

#### Scenario: The ingress does not say what it runs on

- **WHEN** the shipped NGINX ingress sends any HTTP answer, whether the portal's, the gateway's or a refusal of its own, a request it could not parse included
- **THEN** the `Server` header SHALL be `APIM`, once
- **AND** no header or body that NGINX writes SHALL contain NGINX's name or version

#### Scenario: The ingress writes about a request

- **GIVEN** a request whose query may carry a subscription key or a token
- **WHEN** the shipped NGINX ingress refuses it, or has no answer from the gateway or the portal
- **THEN** it SHALL write one JSON line to standard output with the time, the `requestId` the caller was sent, the method, the host, the path, the status and what the upstream did
- **AND** neither that line nor any error NGINX writes SHALL contain the query string
- **AND** a request the gateway or the portal answered SHALL have no line here, because the gateway writes its own
- **AND** errors about NGINX itself, such as its configuration, SHALL still reach standard error
#### Scenario: A large or unknown-length body is buffered for blocking validation

- **GIVEN** a blocking request or identity-coded response body of unknown length, or of a declared length of at least 4 MiB
- **WHEN** the gateway buffers it for validation
- **THEN** it SHALL receive the body into memory that is resident only once written and SHALL charge the shared budget for the bytes received, ahead of each write, in steps of at most 2 MiB
- **AND** a body of known length SHALL first claim its declared length from a share of half the budget, held only while the body is received, so partially received bodies can never hold the whole budget
- **AND** the charge SHALL be reduced to the bytes retained before validation, and the wire and decoded limits SHALL still apply
- **AND** a gzip response SHALL keep up to 1 MiB of decoded-output headroom charged ahead of the decoder, SHALL wait for more when a slice inflates beyond it, and SHALL return any spare capacity before forwarding
- **AND** a body of at least 1 MiB SHALL be validated without holding up the other tasks of the worker thread that runs it

#### Scenario: A blocking response carries deflate, brotli or zstd

- **GIVEN** the wire body fits the route's inspection limit
- **WHEN** the gateway decodes it for blocking validation
- **THEN** it SHALL charge the decoder's working memory and charge the decoded bytes as they are produced, ahead of each write in steps of at most 2 MiB, into memory that is resident only once written
- **AND** the decoded body SHALL be refused as too large as soon as it passes the route's inspection limit
- **AND** the charge SHALL be reduced to the decoded bytes retained before validation and SHALL remain until the last downstream reference is released
- **AND** any other decoding of a buffered body SHALL hold no more resident memory than its decoded length
- **AND** a brotli or zstd body that ends inside its coding SHALL fail the read as a gzip or deflate body does, so the response is refused rather than completed with a partial body

#### Scenario: A blocking response ends inside its coding or is larger than its cap

- **GIVEN** a blocking response whose wire body ends before its coding does, or whose decoded or wire body exceeds the route's cap
- **WHEN** the gateway reads it for validation
- **THEN** a body that ends inside its coding SHALL be a `502` whose detail is "the backend's response body ended before it was complete", with outcome `upstream-error`
- **AND** a response larger than the cap SHALL be a `502` whose detail is "the backend's response is larger than N bytes, so it could not be validated", with N the cap in bytes, and outcome `response-too-large`
- **AND** the validation counters SHALL count it as `responseTooLarge` and not as `budgetShed`, because a larger buffering budget would not admit it
- **AND** a body whose read exceeds the route's deadline SHALL be a `504` whose detail is "the backend response body exceeded the deadline"

#### Scenario: A client stops reading a response

- **GIVEN** `APIM_RUST_WRITE_STALL_MS`, 30000 by default, from 1000 to 600000
- **WHEN** an ingress connection accepts no written byte for that long while the gateway has bytes to send on it
- **THEN** the gateway SHALL close the connection and release every blocking-budget byte its responses held
- **AND** an idle connection, or one whose peer keeps accepting bytes however slowly, SHALL NOT be closed by this limit
- **AND** on an HTTP/2 connection a validated response SHALL be handed to the stream in chunks of at most 64 KiB, and a stream that takes no chunk for that long SHALL be reset and its buffer released while the connection's other streams continue
- **AND** a write-stall limit is a deliberate hardening: the idle socket limit is 120 seconds (`idleTimeout`), and this one releases a stalled client's budget sooner

#### Scenario: A buffering proxy fronts the gateway

- **WHEN** the gateway sends a response it did not buffer for blocking validation
- **THEN** it SHALL mark it `X-Accel-Buffering: no`, so a buffering proxy relays it as it arrives
- **AND** a complete, validated response SHALL carry no such mark, so the proxy may take all of it at once and the gateway release its budget bytes
- **AND** no such mark is set on any other response, so the mark is hardening

#### Scenario: A buffered body carries trailers

- **WHEN** a request or response body buffered for blocking validation ends with a trailer section
- **THEN** the gateway SHALL validate and forward its data without the trailers, as it does for every forwarded body

#### Scenario: An ingress is still forwarding a body rejected by route policy

- **GIVEN** a streaming HTTP/1 ingress forwards a request within the fleet's body limit
- **WHEN** a stricter route policy rejects the request before reading the complete body
- **THEN** the gateway SHALL try to discard the remaining frames within its fleet limits and a bounded deadline
- **AND** the request SHALL never reach the origin

### Requirement: Serve only supported routes and policies

The gateway SHALL activate supported REST, SOAP 1.1 and 1.2 document/literal, MCP and A2A operations and reject unsupported routes, policies or schema features. It SHALL apply supported header rules, rewriting and operation or route deadlines.

#### Scenario: A REST contract declares operations without schemas

- **GIVEN** a REST route whose signed operation index marks every operation as `no-schema`
- **WHEN** the control plane supplies no schema artifact for that route
- **THEN** the gateway SHALL admit the declared operations and apply their configured policies and structural limits
- **AND** an absent artifact for an operation requiring a schema SHALL remain a coverage failure

#### Scenario: The control plane could not compile an operation's schema

- **GIVEN** a schema artifact that marks an operation `unsupported-schema` or `no-schema`, for example
  because a `$ref` in its contract resolves nowhere
- **WHEN** a `validate` unit applies to that operation, at route or operation scope
- **THEN** the gateway SHALL serve the operation without schema validation, as the data-plane
  gateway's "An operation has no schema" requires, and with its other policies applied
- **AND** the operation SHALL NOT count as unsupported, so it never holds back activation of an
  estate under full coverage
- **AND** an operation state the gateway does not recognise SHALL remain a coverage failure

#### Scenario: An operation uses a supported contract

- **GIVEN** a REST operation with open or closed JSON objects, typed additional properties, nullable typed values, arrays with item count bounds, or numeric bounds and multiples
- **OR** a SOAP 1.1 document/literal operation with a supported XSD sequence of required elements and string leaves
- **WHEN** the control plane assigns the operation to the gateway with supported policies
- **THEN** the gateway SHALL activate the operation with the assigned validation rules

#### Scenario: An MCP tool or A2A method is assigned to the gateway

- **GIVEN** an MCP or A2A route using supported contracts and policies
- **WHEN** a caller sends a JSON-RPC POST to its endpoint
- **THEN** the gateway SHALL authenticate and authorize before reading the bounded JSON-RPC body, match a declared method or MCP tool selector and apply the operation's policies before proxying the original bytes
- **AND** JSON-RPC error format SHALL preserve the HTTP status, describe the protocol failure and include the parsed request ID when known
- **AND** the built-in contracts SHALL support string literals, string enums and JSON-RPC's scalar ID type union

#### Scenario: A client requests RPC discovery or a supervised stream

- **GIVEN** an assigned A2A route with an agent card or an MCP route with session access
- **WHEN** the client requests the A2A card or eligible MCP session operation
- **THEN** the gateway SHALL rewrite the card to its own route with gateway credentials and enforce private access for unlisted cards
- **AND** the card SHALL honor a single HTTP or HTTPS scheme header from a configured trusted ingress peer
- **AND** the card SHALL be JSON with a charset, and SHALL carry `cache-control: public, max-age=60` only when the card is public; a card that needs a subscription key SHALL NOT be marked public, because a shared cache could otherwise serve a keyed card to a caller without the key (recorded hardening)
- **AND** MCP session GET and DELETE and A2A streaming methods SHALL require explicit SSE passthrough before proxying

#### Scenario: An operation requires a feature outside the qualification

- **GIVEN** this candidate is deployed on its HTTP/1.1 qualification transport
- **WHEN** a route requires an unsupported authentication mechanism, warning sampling configuration, schema feature, TLS verification exception, backend pool or upgrade protocol
- **THEN** the gateway SHALL reject the route or operation before it reaches the origin
- **AND** an operation whose compiled rules this gateway cannot serve SHALL be answered with HTTP 503 `Operation requires a different gateway`, before the origin; a route it cannot serve SHALL be answered with HTTP 503 `Route requires a different gateway` (the sentence for a generated MCP route). Every operation is served elsewhere, so the operation sentence is this gateway's own

#### Scenario: An operation template competes with a literal path

- **WHEN** more than one declaration matches a REST request
- **THEN** the gateway SHALL choose the greatest number of literal segments, prefer an exact HEAD declaration over an equally specific GET fallback and preserve declaration order for remaining ties
- **AND** the chosen declaration's supported validation override and origin deadline SHALL apply

#### Scenario: An operation declares request parameters

- **GIVEN** blocking parameter validation is enabled for a REST operation
- **WHEN** a required path, query or header parameter is missing or fails a supported schema
- **THEN** the gateway SHALL return HTTP 400 before proxying
- **AND** a present header whose value is not visible text SHALL fail its declared schema rather than count as absent
- **AND** every occurrence of a repeated query parameter SHALL be held to its schema, because the origin receives every one
- **AND** the occurrences of a query parameter declared as an array SHALL be read as one list, so `ids=1&ids=2` is the array `[1, 2]`
- **AND** it SHALL accept undeclared parameters

#### Scenario: An OpenAPI number declares bounds or a multiple

- **GIVEN** a blocking JSON body schema or coerced request parameter declares numeric constraints
- **WHEN** a number falls outside an inclusive or exclusive bound, is not a multiple within the numeric tolerance, or is fractional for an integer type
- **THEN** the gateway SHALL return HTTP 400 before proxying

#### Scenario: An OpenAPI operation declares several response statuses

- **GIVEN** response validation is enabled for a REST operation with supported JSON body schemas and response header rules
- **WHEN** an origin returns an HTTP response
- **THEN** the gateway SHALL select the exact status contract before its status-class contract and its default contract
- **AND** SHALL validate required and typed headers on HEAD and bodyless statuses as well as ordinary responses
- **AND** SHALL validate a declared body schema for responses that carry bodies and apply the configured blocking or warning mode

#### Scenario: An operation declares several representations

- **GIVEN** a REST request body or response status declares several media-specific JSON schemas
- **WHEN** the gateway checks a body with an exact or matching wildcard media type
- **THEN** it SHALL use the exact media contract first, ignoring media-type parameters and case, then use the first matching declaration in artifact order
- **AND** it SHALL use a sole media declaration for a missing content type and keep structural validation when there is no matching media schema
- **AND** status and header validation and the route's allowed media types SHALL still apply independently

#### Scenario: A declared body is not JSON

- **GIVEN** an operation that declares a media type other than JSON for its request or an answer, with a schema or without one
- **WHEN** a body of that type arrives while validation is on
- **THEN** the gateway SHALL forward it as it was sent, under the body ceiling and without buffering it, because it holds only JSON to a schema
- **AND** JSON SHALL be `application/json`, `text/json`, every `+json` type, and the ranges `*/*` and `application/*`, under which the caller names the type and its choice must not be a way past the schema
- **AND** a type the operation does not declare SHALL still be held to JSON structure
- **AND** a required body SHALL be refused with HTTP 400 when the request has neither a body nor a Content-Type; an empty body that names its type is a body
- **AND** such a type SHALL still have to be among the route's accepted types (`validate.always.contentType`), which are JSON alone unless its owner names others
- **AND** the control plane SHALL carry the declaration into the artifact also when it has no schema or is written as Swagger 2.0 form fields, since a body left out of the contract is refused as undeclared, and SHALL say on import that such a body is not checked
- **AND** an operation of which nothing is checked SHALL be `no-schema`

### Requirement: Apply supported REST admission and shaping policies

The gateway SHALL apply supported CORS, network allowlists, preconditions, Basic client
authentication, per-route concurrency and static header API keys for backends.

#### Scenario: An anonymous CORS preflight reaches an authenticated API

- **WHEN** an OPTIONS request names a requested method and the API has CORS configured
- **THEN** the gateway SHALL answer the preflight without proxying or requiring credentials
- **AND** ordinary responses and gateway refusals SHALL carry the configured CORS response headers for allowed origins

#### Scenario: A request fails an admission policy

- **WHEN** the effective client network is disallowed, authentication fails or a precondition fails
- **THEN** the gateway SHALL return the policy's failure response before proxying

#### Scenario: An API declares an empty network allowlist

- **WHEN** a route's `ipAllow` list is empty
- **THEN** the gateway SHALL refuse to activate the route rather than admit every client

#### Scenario: A client address arrives through trusted proxies

- **GIVEN** the immediate peer is in a configured trusted proxy network and sends `X-Forwarded-For`
- **WHEN** the gateway determines the client address
- **THEN** it SHALL take the right-most entry outside the trusted networks, accepting `ip:port` and `[v6]:port` forms
- **AND** an entry that is not an address SHALL end the walk, and the immediate peer SHALL be the client address

#### Scenario: An API applies request preconditions

- **GIVEN** ordered header, query, method or client-certificate preconditions
- **WHEN** a request reaches those preconditions
- **THEN** the gateway SHALL use the first failed rule's denial before any origin exchange
- **AND** pattern checks SHALL apply the bounded input limit and a query check SHALL hold every decoded occurrence of its key, because the origin receives every one
- **AND** client-certificate checks SHALL accept verified evidence only from a configured trusted proxy

#### Scenario: An API rewrites its outgoing request and headers

- **GIVEN** a rewrite path referring to matched operation parameters or a policy using published template variables
- **WHEN** the gateway prepares the origin request, returns the configured precondition denial or shapes the response
- **THEN** it SHALL render the variables available at that phase and substitute an empty value for absent variables
- **AND** rewritten path parameters SHALL be encoded as components and query edits SHALL be applied after stripping subscription credentials
- **AND** validation and templates SHALL use decoded parameter values from matched segments without changing the route boundaries
- **AND** a template reading a repeated query key SHALL use its first occurrence; validation and preconditions check every one
- **AND** `${header.<name>}` SHALL read the caller's header as it arrived, before credentials are stripped, and a route naming a framing header or a credential its authentication strips SHALL be refused at activation (`unsupported request header template`, `request header template reads a credential`)
- **AND** a matched operation carrying its own rewrite SHALL use it in place of the route's, and the pinning tests are `migrated::an_operation_rewrites_its_own_path_and_reads_the_callers_headers` and `migrated::a_template_may_not_read_a_stripped_credential_or_a_framing_header`

#### Scenario: A slow backend fills its route budget

- **WHEN** the route's concurrent origin exchanges reach its limit
- **THEN** the gateway SHALL return HTTP 503 with Retry-After
- **AND** completed bodies and disconnected clients SHALL release admission

#### Scenario: The instance's concurrent-request ceiling is full

- **WHEN** the instance holds its maximum of concurrent requests and a request arrives
- **THEN** the gateway SHALL return HTTP 503, shed rather than queued, with the detail "this gateway instance is at its concurrent-request ceiling" and `scope` `instance`
- **AND** its `Retry-After` SHALL be the route's concurrency unit's, or one second when the route has no unit
- **AND** a route whose own ceiling is also full SHALL be named as the route, because that is the statement about its backend, not about the gateway
- **AND** the instance's ceiling SHALL be checked before the operation is resolved, the credential is read or the body is inspected, so a request at saturation is 503 even where an inbound check would answer 404 or 401 first (recorded hardening: the proxy gate runs after the inbound checks)

#### Scenario: A route with a CORS policy answers a request without an Origin

- WHEN any response of a route with a CORS policy is sent
- THEN it SHALL carry `Vary: Origin`, so a shared cache does not give one origin another's answer

### Requirement: Enforce subscription keys

The gateway SHALL check header and query subscription keys against the current snapshot before sending an
exchange upstream.

#### Scenario: A subscription key authorizes access to its product

- **WHEN** a route requires a subscription key
- **THEN** an absent or unknown key SHALL return 401 and a key for another product SHALL return 403
- **AND** each refusal's `detail` SHALL carry the sentence the gateway writes: the 401 names the header or query parameter the key goes in, and the 403 says the product does not contain this API
- **AND** a valid key's header or all occurrences of its query parameter, and the Authorization header,
  SHALL be removed before proxying unless
  the policy explicitly allows forwarding credentials
- **AND** an activated revocation SHALL affect subsequent requests

### Requirement: Enforce subscriber rate limits and fleet quotas

The gateway SHALL enforce epoch-aligned subscription rate limits per instance and exchange subscription
quota counts in the v6 poll. Applicable operation limits SHALL apply in addition to route limits.

#### Scenario: Another gateway consumes a subscription quota

- **WHEN** a poll returns the updated aggregate, including an unchanged-config response
- **THEN** the gateway SHALL enforce that aggregate plus admissions made since its last report
- **AND** shall return HTTP 403 at exhaustion without incrementing quota for refused calls
- **AND** transfers of a local delta SHALL be sent once even when the outcome of a poll is unknown
- **AND** the gateway SHALL retry an unacknowledged sequenced quota report unchanged until a compatible acknowledgement arrives

#### Scenario: A fleet count for a window that starts after this gateway's clock is kept

- **GIVEN** a poll reports an aggregate for a window whose start is later than this gateway's clock, which a control plane whose clock is ahead produces at a window boundary
- **WHEN** the aggregate is applied
- **THEN** the gateway SHALL keep the count for that window, stored at once, rather than dropping it until the clock reaches the window

#### Scenario: A subscriber exhausts its per-instance fixed window

- **WHEN** the number of requests reaching the configured limit exceeds its allowance in the current window
- **THEN** the gateway SHALL return HTTP 429 with Retry-After
- **AND** SHALL attach the route rate or quota headers when the corresponding policy enables them

#### Scenario: The quota store is full of live windows

- **WHEN** a new subscriber quota key arrives and every stored window still holds unreported admissions or a live fleet count
- **THEN** the gateway SHALL refuse the exchange with HTTP 503 rather than reset a live window
- **AND** it SHALL evict only a window that holds no unreported admissions and either has expired or has no fleet count

### Requirement: Verify HTTPS backend identity and isolate client credentials

The candidate SHALL build a dedicated verified backend transport for each client identity.

#### Scenario: TLS or mTLS is configured by the control plane

- **GIVEN** a route requires backend verification and names an HTTPS URL
- **WHEN** the instance activates the route
- **THEN** it SHALL validate the server name and chain using system roots and current environment anchors
- **AND** wait for the configured client certificate material and matching leaf fingerprint before activating a changed snapshot
- **AND** isolate connections by snapshot trust and client identity
- **AND** drop each environment anchor when its own `notAfter` passes, on the instance clock, and keep every other anchor in the trust set
- **AND** refuse to use a pool whose client identity has expired, for the routes presenting that identity only

#### Scenario: A backend TLS exception relaxes verification

- **GIVEN** a route whose backend `tls` mode is `pin`, `skip-hostname` or `insecure` with an `expiresAt`
- **WHEN** a request is sent to that backend
- **THEN** the chain SHALL be verified against the trust set before a pin is compared or a name check relaxed
- **AND** `pin` SHALL accept only a leaf whose SHA-256 fingerprint is the pinned thumbprint, with no name check
- **AND** `skip-hostname` SHALL check the chain and no name
- **AND** `insecure` SHALL verify no chain and no name, and SHALL still check the handshake's own signature
- **AND** the exception SHALL be read on every request, so the route verifies again from the first request at or after `expiresAt`, without waiting for a configuration poll
- **AND** the client identity SHALL be presented in every mode
- **AND** a `pin`, `skip-hostname` or `insecure` mode without `expiresAt`, a `pin` without a valid thumbprint, or an unknown mode SHALL refuse the route
- **AND** a backend `tls` on a route with no HTTPS origin SHALL change nothing

#### Scenario: The trust set without the platform roots

- **GIVEN** `TRUST_SYSTEM_ROOTS=0`
- **WHEN** the trust set is composed at activation
- **THEN** only the live anchors SHALL be trusted, and with no live anchor the platform roots SHALL still apply, which is the platform default for an unset `ca`
- **AND** a document holding an anchor that is not exactly one certificate matching its thumbprint SHALL be refused whole

#### Scenario: Origin and control-plane connections use the key-exchange policy

- **GIVEN** a document's `tlsKeyExchange` setting, and `GATEWAY_CP_TLS_KEY_EXCHANGE`
- **WHEN** the instance opens a verified connection to an origin, or to the HTTPS control plane
- **THEN** the origin connection SHALL offer the groups of the setting of the document it was compiled from, and the control-plane connection the groups of the variable, with TLS 1.2 and 1.3 as before
- **AND** a document whose setting differs SHALL compile its origin clients afresh, so the next connection to an origin uses the new groups
- **AND** `hybrid-only` SHALL fail a connection to an origin that does not accept X25519MLKEM768, and the failure SHALL surface as a transport failure
- **AND** the gateway SHALL NOT downgrade a `hybrid-only` connection to a classical group
- **AND** an origin that accepts none of the groups or suites of the policy SHALL fail as a transport failure, and so SHALL one with TLS 1.2 alone and an ECDSA certificate on P-256, because in TLS 1.2 the offered groups are also the certificate curves a server may use

### Requirement: Forward explicitly unvalidated REST streams

The gateway SHALL stream REST operations with explicitly disabled request and response validation.

#### Scenario: Both validation directions are explicitly disabled

- **WHEN** a supported REST operation forwards a request or response body
- **THEN** the gateway SHALL forward data incrementally while enforcing the configured request byte cap and exchange deadline
- **AND** a compressed response decoded for the caller SHALL be decoded in bounded steps and refused at the byte that passes the cap, so what one frame inflates to is never held whole (review 2026-12-23 §M14)
- **AND** reject upgrades outside a configured WebSocket route, and a WebSocket upgrade that carries a body, with HTTP 400 `Unsupported protocol upgrade` (hardening: such a request is otherwise forwarded as an ordinary one, `upgradeFor`)

### Requirement: Supervise event streams and WebSockets

The gateway SHALL apply stream ceilings to configured SSE and WebSocket exchanges. It SHALL retain the
admitting stream limits through a snapshot change and enforce subscription revocation on existing streams.

#### Scenario: An admitted stream delivers messages

- **WHEN** the backend produces SSE body frames or accepts an HTTP/1.1 WebSocket handshake
- **THEN** the gateway SHALL forward SSE frames incrementally or relay WebSocket text and binary messages in order
- **AND** the client SHALL receive its `101` before the backend handshake is awaited, and messages the client sends before the backend opens SHALL be held, in order, up to the pending limits of `backend-integration-surface`, and delivered once it opens
- **AND** the handshake deadline SHALL give way to the configured stream lifetime, idle and byte limits
- **AND** new connections above the instance or route limit SHALL receive HTTP 503

#### Scenario: A stream or upgrade is refused at a ceiling

- **WHEN** an SSE or WebSocket exchange would exceed the instance's stream ceiling or its route's connection ceiling
- **THEN** the gateway SHALL refuse it with HTTP 503 and `Retry-After: 5`, naming the ceiling that fired: "this gateway instance is at its concurrent-stream ceiling" or "this route is at its concurrent-connection ceiling"
- **AND** the instance's ceiling SHALL be checked before the route's

#### Scenario: An active stream loses its subscription

- **WHEN** an activated snapshot omits the subscription that admitted the stream
- **THEN** SSE SHALL end and the gateway SHALL send WebSocket close code 1008

#### Scenario: A WebSocket session closes with the code and reason the gateway writes

- **WHEN** a WebSocket tunnel ends
- **THEN** the client SHALL be closed with `1000 idle` at the idle limit, `1000 max-connection` at the lifetime, `1000 shutdown` as soon as the gateway is told to stop, `1000 byte-budget` at the byte budget, `1000 backend` when the backend closes after the upgrade, `1011 backend-timeout` when the backend handshake outlives its deadline, `1013 backpressure` when the client's pending messages overflow, and `1008` on revocation
- **AND** the gateway SHALL close the backend without a status code, and SHALL send nothing to a client that has already closed
- **AND** the terminal access line SHALL record the side that ended the stream in its `note`, `backend` or `client`
- **AND** the idle and lifetime timers SHALL run from the `101`, through the backend handshake, and client ping and pong frames SHALL NOT count as activity

#### Scenario: A WebSocket client that cannot keep up is closed 1013 after ten seconds

- **WHEN** a client's send buffer does not take the next message of the tunnel
- **THEN** the gateway SHALL wait up to ten seconds for the buffer before it closes the client with `1013 backpressure`, and the terminal access line SHALL record the reason `backpressure`
- **AND** a client that takes the message within that wait SHALL NOT be closed for being slow
- **AND** `streaming::a_client_that_stops_reading_is_closed_1013_after_the_send_wait` SHALL pin the wait and the end of the tunnel after it; the client sees the `1013` frame or a connection reset, since the reset can discard the frame while the client still has input unread

### Requirement: Refuse declared bodies, media types and envelopes before authentication

The gateway SHALL refuse a request whose declared length exceeds its ceiling, or whose media type the route does not declare, before it authenticates the caller, and SHALL word each refusal with the inbound step 3 sentence.

#### Scenario: A declared body over the ceiling names the ceiling that owns the cap

- **WHEN** a request declares a body larger than the smaller of the route's `validate.always.maxBodyBytes` and the gateway's `maxBodyBytes`
- **THEN** the gateway SHALL answer HTTP 413 `body larger than <cap> bytes (this route's validate.always ceiling)` when the route's value is the smaller, and `(this gateway's ceiling)` otherwise
- **AND** the gateway SHALL NOT read `limits.validation.maxBodyBytes`, because the control plane has already clamped `always` to it when it built the document (`control-plane/src/config-build.ts`)

#### Scenario: A streamed body over the ceiling names the ceiling that owns the cap

- **WHEN** a request body without a declared length grows past the cap in force
- **THEN** the gateway SHALL answer HTTP 413 `body larger than <cap> bytes (enforced while streaming; <owner>)`, where `<owner>` is the owner the declared refusal names
- **AND** the sentence `(enforced while streaming)` carries no owner; the owner is named so a caller learns which ceiling to raise (recorded difference)

#### Scenario: A SOAP body over limits.xml.maxBytes

- **GIVEN** a SOAP route whose `limits.xml.maxBytes` is the smallest of the route's `validate.always.maxBodyBytes`, the gateway's `maxBodyBytes` and that limit
- **WHEN** a request body, declared or streamed, is larger than `limits.xml.maxBytes`
- **THEN** the gateway SHALL answer HTTP 413 `body larger than <N> bytes (this API's limits.xml.maxBytes)`, whether or not the route's schema is enabled
- **AND** `xml.maxBytes` applies to the prefix that is scanned and, when the body validates, to the whole document, and a body whose schema is disabled is not capped by it (recorded hardening: the gateway bounds every SOAP body by the XML limit)

#### Scenario: A media type the route does not declare

- **WHEN** a request with a body carries a Content-Type that the route's declared media types do not match
- **THEN** the gateway SHALL answer HTTP 415 `this route accepts only <types joined by " or "> (got "<media type>")`, with `got "nothing"` when the request has no Content-Type
- **AND** media matching SHALL follow the media-type rules (`mediaTypeOf` and `matchesMedia`): the type and subtype lowercased with parameters ignored, matched exactly, by `*/*`, by `type/*`, or by `type/*+suffix`

#### Scenario: A panic while answering is the generic 500

- **WHEN** handling a request panics
- **THEN** the gateway SHALL answer HTTP 500 with the problem detail `the gateway failed while handling this request`, carrying a generated problem id, and SHALL NOT disclose the panic message

#### Scenario: A CORS preflight is answered without the origin

- **WHEN** a CORS preflight is answered
- **THEN** the gateway SHALL answer HTTP 204 without contacting the backend
- **AND** it SHALL NOT send a `Content-Length` header on the 204, which RFC 9110 section 8.6 forbids and which the runtime removes; a `content-length: 0` on the same answer is therefore not sent

#### Scenario: A WebSocket tunnel ends

- **GIVEN** an admitted WebSocket tunnel
- **WHEN** the backend closes the tunnel
- **THEN** the client SHALL receive close code 1000 with reason `backend`, and the backend's own code and reason SHALL NOT be relayed
- **WHEN** the client closes the tunnel
- **THEN** the client SHALL receive no close frame, and the backend SHALL receive a close with no status (the close carries no arguments, which a live probe measured as code 1005 at the receiving side)
- **WHEN** the gateway ends the tunnel for `shutdown`, `idle`, `max-connection` or `byte-budget`
- **THEN** the client SHALL receive close code 1000 with that reason, and the backend SHALL receive a close with no status
- **AND** a ping or pong frame from either side SHALL NOT count as activity for the idle limit, because the runtime answers those frames without calling the bridge

#### Scenario: A schema-disabled REST request has JSON media

- **WHEN** a client sends a JSON body with schema checks disabled
- **THEN** the gateway SHALL still check JSON syntax, duplicate keys, depth and array size before
  sending bytes to the backend under the blocking buffer budget

### Requirement: Select SOAP operations before streaming

The gateway SHALL select a SOAP 1.1 or 1.2 operation by the qualified name of the first Body child
in the configured envelope prefix limit before sending bytes to the backend. The envelope
namespace SHALL agree with the published binding version.

#### Scenario: An envelope matches an operation with validation disabled

- **WHEN** the declared action agrees with the operation selected from the envelope using the SOAPAction header for 1.1 or the media type action parameter for 1.2
- **THEN** the gateway SHALL forward the inspected prefix and remaining body in order, enforcing the byte cap
- **AND** a missing, mismatched or unsupported operation SHALL be rejected before proxying
- **AND** a repeated SOAPAction header SHALL be read as its values joined with ", ", so a declared action that disagrees with the body is refused with a `400` whose detail is `the declared action "<declared>" disagrees with the body, which is <operation> (action "<bound>")`
- **AND** a SOAP 1.2 declared action SHALL be the media type's `action` parameter, read as quoted up to the next quote, or unquoted up to the next `;`, trimmed)

#### Scenario: A SOAP prefix holds no envelope root or no body child

- **WHEN** the prefix ends before the envelope's root start tag
- **THEN** the gateway SHALL answer HTTP 400 `the SOAP envelope was rejected: no SOAP Envelope found in the scanned prefix`
- **AND** when the prefix has a root but no body child, it SHALL answer HTTP 400 `no operation element was found in the first <N> bytes of the envelope`, the two sentences the scanner and operation step give
- **AND** the operation SHALL be the first child of the envelope's first `Body`; an element anywhere else, in a second `Body` included, SHALL NOT be taken for it

#### Scenario: A WebSocket backend authenticated with OAuth

- **GIVEN** a WebSocket route whose backend authentication is OAuth
- **WHEN** the gateway opens the backend connection before answering `101`
- **THEN** it SHALL obtain the token before the `101` and send it on the backend handshake
- **AND** a token that cannot be obtained SHALL be answered with a `503` whose detail is the token reason, before any `101` is written

#### Scenario: An operation is rejected with a SOAP fault

- **WHEN** the gateway rejects an operation on a published route configured for SOAP faults
- **THEN** it SHALL return the configured fault envelope and media type, with the original error status and gateway request identity

#### Scenario: An XSD sequence declares optional or repeated elements

- **WHEN** a SOAP body is validated against a supported XSD sequence
- **THEN** the gateway SHALL enforce each direct child's expanded name, order, minimum and maximum occurrence count
- **AND** unbounded declarations SHALL remain subject to the XML depth and element limits
- **AND** a validated body in which one element carries more than 1,000 attributes, namespace declarations included, SHALL be refused, and so SHALL one the full check reads with more than four attributes for each element `xml.maxElements` allows, because reading an element compares each attribute with all of its others
- **AND** a required group every member of which may be absent SHALL accept a parent with no children, however deeply groups are nested

#### Scenario: A compiled WSDL contract uses a complex content model

- **GIVEN** a WSDL artifact declares choices, unordered groups, wildcard children, complex attributes or simple-type facets
- **WHEN** the gateway checks a SOAP request or response body
- **THEN** it SHALL apply the XSD model to the namespace-resolved payload while maintaining the envelope, depth, element and byte limits
- **AND** it SHALL check mandatory and fixed complex-type attributes and reject an `xsi:nil` payload with content
- **AND** a `fixed` value SHALL be compared as a value of its type, with that type's whitespace, and an empty element that has one SHALL stand for it
- **AND** the facets of a union SHALL be checked on the value as the member it matched reads it, and a `Name`, `NCName` or `NMTOKEN` SHALL allow the letters of XML 1.0 in any script
- **AND** XML whitespace, including that between the items of a list, SHALL be space, tab, carriage return and line feed only, and an `INF`, `+INF` or `-INF` numeric value SHALL compare as an infinity against its bounds while a NaN SHALL fail any present bound

#### Scenario: An envelope has something after its Body

- WHEN the Body is empty and an element that follows it has a child
- THEN the child SHALL NOT be taken as the operation, and the envelope SHALL be refused as one without one

### Requirement: Observe supported warning-mode schemas

The gateway SHALL observe supported request and successful response schemas without using schema
failures to reject an exchange. Request sampling SHALL honor configured size, cold-start and failure
escalation policies, use the SHA-256 decision for its configured rate and key, and bound the
tracked keys per active snapshot.

#### Scenario: An observation fails or exceeds the shared budget

- **WHEN** a warning-mode observation finds a schema mismatch or cannot be scheduled within the worker and byte budgets
- **THEN** the gateway SHALL count the mismatch or dropped sample
- **AND** forward the original exchange subject to the normal request safety limits
- **AND** optional streaming observations SHALL acquire a worker slot before copying and leave one quarter of the byte budget available for mandatory work

### Requirement: Return actionable contract validation failures

The gateway SHALL include the applicable contract diagnostics when it blocks invalid input or output.

#### Scenario: Blocking input or output validation fails

- **WHEN** a gateway rejects an input or upstream output under blocking validation
- **THEN** the gateway SHALL return HTTP 400 for input and HTTP 502 for output
- **AND** problem JSON and JSON-RPC SHALL include validation issues with a path, rule and message
- **AND** SOAP faults SHALL carry the first issue in the fault reason

### Requirement: Apply the SOAP response transform to bounded complete bodies

The gateway SHALL apply SOAP-to-JSON to a configured response independently of content-length framing.

#### Scenario: An origin sends a chunked SOAP envelope

- **WHEN** the complete envelope fits the configured route and available fleet bounds
- **THEN** the gateway SHALL decode any supported content coding and apply SOAP-to-JSON
- **AND** if the inspection or transform exceeds the available bounds, the gateway SHALL forward the original response bytes in order

### Requirement: Classify complete JSON-RPC responses within the configured observation budget

The gateway SHALL classify JSON-RPC outcomes independently of access-log body capture.

#### Scenario: An RPC backend returns JSON carrying an error

- **WHEN** a complete non-streaming JSON response below HTTP 400 fits the route and fleet inspection limits
- **THEN** a top-level error member SHALL record an `rpc-error` outcome even when it follows the access-log excerpt or has a null value
- **AND** the response SHALL retain its original status, headers and body

#### Scenario: RPC response inspection is incomplete

- **WHEN** an RPC response is incomplete, invalid JSON, or exceeds the available inspection budget
- **THEN** the gateway SHALL use the normal HTTP and delivery outcome
- **AND** optional inspection SHALL neither change delivery nor hold more than the fleet byte budget

### Requirement: Cache bounded REST responses within one snapshot

The gateway SHALL cache eligible GET and HEAD responses within the configured body limit under the
configured entry, byte and TTL limits. Cache keys SHALL distinguish route, host, method, path,
query and configured request headers. Every activated snapshot SHALL own a separate cache.

#### Scenario: An anonymous client repeats a cacheable request

- **WHEN** a successful response fits the configured limits and its declared variation is covered by the cache key
- **THEN** a repeat within the TTL SHALL be served from the cache with Age and X-Cache
- **AND** private credentials, range requests, conditional requests and responses with cookies or no-store SHALL bypass the cache

#### Scenario: A cached answer was already old when it came

- **GIVEN** an origin's answer with an `Age`, kept under a policy whose `downstream` is unset or `none`
- **WHEN** it is served from the cache
- **THEN** its `Age` SHALL be the origin's plus the seconds it was kept, because the caller reads it against the origin's own `Cache-Control`
- **AND** under a `downstream` profile the `Age` SHALL count from when the gateway stored the answer, because the `max-age` the caller reads is then the policy's own
- **AND** how long the gateway keeps the answer SHALL be the policy's TTL in both cases, whatever the origin's freshness

#### Scenario: An authenticated subscriber uses a response cache

- **GIVEN** a cache policy varies by subscription and the request has an authorized subscription
- **WHEN** an eligible GET or HEAD response satisfies its configured blocking validation and fits the cache budget
- **THEN** a cache entry SHALL be scoped by the authorized subscription identity, including after either of its keys rotates
- **AND** admission, subscriber limits and request parameter validation SHALL run before a cache hit is delivered

#### Scenario: An operation caches a chunked response

- **GIVEN** an operation cache policy overriding the API policy
- **WHEN** a successful response has no declared length
- **THEN** the gateway SHALL cache it only if the complete body fits that operation's limits
- **AND** when optional inspection exceeds the limit, the gateway SHALL forward all original bytes in order without caching them

#### Scenario: A response is kept in the cache

- **WHEN** a response has been stored and the answer that filled the entry has been delivered
- **THEN** the entry SHALL count toward the cache's own byte limit and SHALL hold none of the blocking body budget
- **AND** the pinning test is `policies::a_stored_answer_holds_none_of_the_body_budget`

### Requirement: Transform bounded SOAP responses to JSON

The gateway SHALL support the response-only SOAP-to-JSON policy for eligible SOAP responses
when the body fits the inspection budget.

#### Scenario: An origin sends an inspectable SOAP response

- **WHEN** the SOAP envelope is valid and any blocking response validation has passed
- **THEN** the gateway SHALL return the first Body child as JSON, preserving XML text as strings
- **AND** malformed or ineligible responses SHALL keep their original representation when no blocking check rejects them

#### Scenario: A body the transform cannot read is passed through unconverted

- **WHEN** the origin's response is not a SOAP envelope the transform can read
- **THEN** the gateway SHALL send the body as the origin wrote it, under the origin's content type, and SHALL NOT answer a failure
- **AND** a coded body that was decoded for the transform SHALL go out decoded, with its `Content-Encoding` and `Content-Length` corrected, as `data-plane-gateway` describes for a decoded body (`reference: transform.ts, converted.ok`)
- **AND** the pinning test is `policies::a_response_the_transform_cannot_read_is_passed_through_unconverted`

### Requirement: Reshape bounded JSON responses

The gateway SHALL apply `transform.reshape` to a complete JSON answer that fits the inspection
budget, after any SOAP-to-JSON conversion, as `api-policy-controls` ("Reshape a JSON response")
describes.

#### Scenario: An origin answers JSON on a reshaped route

- **WHEN** the status is one the reshape applies to and the decoded body is JSON whose `select` names a value
- **THEN** the gateway SHALL send the reshaped body with its `Content-Length` corrected and the backend's `Content-Encoding`, `ETag`, `Content-MD5` and `Content-Digest` removed
- **AND** a body that is not JSON, exceeds the budget, or whose `select` names nothing SHALL be sent as it was read
- **AND** a reshape on a streamed route SHALL be refused as `unsupported stream policy combination`, and an empty one as `empty JSON reshape`
- **AND** the pinning test is `migrated::a_json_answer_is_selected_stamped_shortened_and_renamed`

#### Scenario: A reshape's literals are held against the budget before the document is built

- **GIVEN** a reshape whose `set` literals are large, applied to a body the budget can hold but not with those literals
- **WHEN** the body is parsed and edited
- **THEN** the gateway SHALL charge the parsed tree and the policy's literals to the blocking-buffer budget before it clones them into the document, and SHALL send the body as it was read when that charge is refused (review 2026-12-11 §G4)
- **AND** the edited document SHALL be written under the body cap and stop at the first byte past it, so an edited body over the cap is never built in full
- **AND** the reshaped body SHALL hold a charge for its own length, released with the body

#### Scenario: A subscription key arrives as a Bearer token

- **GIVEN** a header subscription key with `scheme: "Bearer"`
- **WHEN** `Authorization: Bearer <key>` arrives, the scheme in any case
- **THEN** the gateway SHALL check the text after the scheme as the key, and SHALL answer 401 for a header without that scheme
- **AND** a query key carrying a scheme SHALL be refused as `unsupported subscription key scheme`
- **AND** the pinning test is `migrated::a_subscription_key_is_read_from_a_bearer_authorization_header`

### Requirement: Produce validated Kafka REST Proxy records

The gateway SHALL support the JSON produce policy on POST operations with a declared topic path
parameter and a configured Kafka REST Proxy origin.

#### Scenario: An operation produces one JSON value

- **WHEN** a caller supplies a supported topic name and a JSON body that passes its required checks
- **THEN** the gateway SHALL wrap the validated value in a typed JSON record and send it to the configured cluster and topic
- **AND** the request SHALL remain subject to the gateway's buffer budget and SHALL be sent once

### Requirement: Authenticate proxy-verified client certificates

The gateway SHALL activate forwarded client-certificate policies only when a trusted proxy network
is configured or a direct TLS client CA is configured. It SHALL accept the configured certificate
headers only from the immediate proxy peer, or from the gateway's own direct-TLS handshake, require
an explicit successful verification result and enforce each configured issuer, common name and SAN
constraint before reaching the origin.

#### Scenario: An untrusted client sends certificate headers

- **WHEN** an immediate peer outside the configured proxy networks sends a certificate assertion
- **THEN** the gateway SHALL reject it before proxying

### Requirement: Assert the verified direct-TLS client certificate to auth.mtls

The gateway SHALL take the client certificate that its own direct-TLS handshake verified as the
certificate assertion for `auth.mtls` and any certificate precondition, and SHALL NOT let a client
supply one. The gateway SHALL NOT treat the direct-TLS peer as a trusted proxy for forwarded
addresses or schemes.

#### Scenario: A verified certificate reaches auth.mtls

- **GIVEN** `DP_TLS_CLIENT_CA_FILE` names the CA and `DP_TLS_CLIENT_CERT` is `optional` or unset
- **WHEN** a client presents a certificate that chains to that CA and the route's `auth.mtls` policy allows its issuer, subject common name and SANs
- **THEN** the gateway SHALL assert the subject DN, issuer DN, upper-case hex SHA-256 fingerprint and SANs, with verify `SUCCESS`, through the same rewrite as a PROXY-protocol front
- **AND** it SHALL serve the request
- **AND** the subject and issuer DNs SHALL be rendered as OpenSSL's RFC 2253 output, most specific RDN first and comma-separated, so an `allowedIssuers` string written for an NGINX front matches

#### Scenario: A verified certificate the policy does not allow is refused

- **GIVEN** a route whose `auth.mtls` policy names issuers, subject common names or SANs
- **WHEN** a certificate chains to the CA but its issuer, subject common name or SANs are not allowed
- **THEN** the gateway SHALL respond 403 before proxying

#### Scenario: A connection without a certificate reaches an auth.mtls route

- **GIVEN** `DP_TLS_CLIENT_CERT` is `optional`
- **WHEN** a client connects without a certificate and calls an `auth.mtls` route
- **THEN** the gateway SHALL respond 401 before proxying
- **AND** a route without `auth.mtls` SHALL serve the request whether or not a certificate was presented

#### Scenario: A certificate that does not chain to the CA is refused at the handshake

- **WHEN** a client presents a certificate that does not chain to `DP_TLS_CLIENT_CA_FILE`, in either mode
- **THEN** the handshake SHALL fail and the connection SHALL NOT be served

#### Scenario: A direct-TLS client writes certificate or forwarded headers

- **WHEN** a client on a direct-TLS connection sends `X-Client-Cert-*`, `Forwarded` or `X-Forwarded-*` headers, with or without a certificate
- **THEN** the gateway SHALL remove them and assert only what the handshake verified
- **AND** the client address SHALL be the TCP peer

#### Scenario: A certificate without a usable subject is not asserted

- **WHEN** the verified certificate has an empty subject DN
- **THEN** the gateway SHALL assert no certificate fields, so an `auth.mtls` route SHALL refuse it with 401

#### Scenario: The client-certificate settings are inconsistent

- **GIVEN** `DP_TLS_CLIENT_CERT` is set without `DP_TLS_CLIENT_CA_FILE`, or to a value other than `required` or `optional`
- **WHEN** the gateway starts
- **THEN** startup SHALL fail with a message that names `DP_TLS_CLIENT_CERT`
- **GIVEN** neither a trusted proxy nor a direct-TLS client CA is configured
- **WHEN** a route carries `auth.mtls`
- **THEN** the gateway SHALL refuse that unit, and under full coverage the replica SHALL report not ready

### Requirement: Fail over eligible idempotent backend requests

The gateway SHALL support ordered failover and weighted round-robin origin pools with per-origin
circuit breakers and configured retryable connection failures and statuses. The exchange deadline
SHALL bound all attempts.

#### Scenario: An instance has several eligible origins in a round-robin pool

- **WHEN** a request reaches origin selection
- **THEN** the gateway SHALL use a replica-local cursor through the configured weighted rotation
- **AND** an origin SHALL appear at most once in the request's attempt order

#### Scenario: An origin fails before an idempotent response is delivered

- **WHEN** an eligible request reaches an origin that fails in a configured retryable way
- **THEN** the gateway SHALL try an eligible peer within the configured attempt count
- **AND** an eligible request is one whose method is idempotent (GET, HEAD, OPTIONS, TRACE, PUT or
  DELETE) and whose body is absent or already held in memory, which is sent again byte for byte
- **AND** once every origin in the order has been tried, the last one SHALL be tried once more if
  attempts remain, so a single-origin route clears a transient failure exactly as the reference
  gateway does
- **AND** a write SHALL NOT be replayed, nor a body that streamed upstream
- **AND** an abandoned half-open probe SHALL release its slot

#### Scenario: Every origin of a pool is behind an open circuit breaker

- **WHEN** a request finds no origin whose breaker admits an attempt
- **THEN** the gateway SHALL return HTTP 503 with the detail "the circuit breaker is open for <origin>", naming the last refusing origin as `backend`
- **AND** `Retry-After` SHALL be the seconds, at least one, until the soonest refusing breaker admits a probe

#### Scenario: A pooled origin accepts the request and never answers

- **GIVEN** an origin in a pool or behind a circuit breaker
- **WHEN** the exchange deadline passes before the origin returns response headers
- **THEN** the gateway SHALL count the attempt as a failure of that origin's circuit breaker
- **AND** it SHALL NOT start another attempt and SHALL answer `504` whose detail names the time budget in milliseconds
- **AND** a WebSocket upgrade is not answered `504`: the gateway SHALL answer the client `101` first and then close it `1011` with the reason `backend-timeout`, as `backend-integration-surface` describes, and the breaker SHALL NOT record that stalled handshake as an attempt it settled

### Requirement: Announce a deprecated route on each response

The gateway SHALL attach lifecycle notices to responses after matching a deprecated route.

#### Scenario: A request matches a deprecated route

- **WHEN** the request succeeds or the gateway rejects it after route matching
- **THEN** the response SHALL include `deprecation: true`
- **AND** when a valid `sunsetAt` is set the response SHALL include `sunset` as a GMT HTTP date

#### Scenario: A request matches a retired route

- **GIVEN** a version whose lifecycle is `retired`, which refuses new subscriptions but keeps the
  ones it has (`api-subscription-management`)
- **WHEN** an existing subscriber calls it
- **THEN** the gateway SHALL serve the route as it serves a deprecated one, with the same notices
- **AND** the route SHALL count as supported, so readiness is unaffected

### Requirement: Apply registered credentials to backend attempts

The gateway SHALL apply outbound authentication using credentials registered in the active configuration.

#### Scenario: An operation names an outbound credential

- **WHEN** inbound credentials and configured request headers have been processed
- **THEN** the gateway SHALL apply the registered Basic or API key credential, compute a fresh timestamped SaKeyLite HMAC signature, or present the registered mTLS identity as configured
- **AND** a query API key SHALL replace all caller values for its parameter and the gateway SHALL return `503` before calling the backend when a required credential is missing

#### Scenario: An operation requests a registered OAuth client-credentials token

- **WHEN** a request needs a backend token
- **THEN** the gateway SHALL fetch it only from the registered provider and share the fetch and cached grant across routes with the same provider and scope in the current snapshot
- **AND** a failed fetch SHALL return `503` without calling the backend
- **AND** a configured rejection SHALL invalidate only the grant used on the failed attempt

### Requirement: Enforce registered bearer-token issuers

The gateway SHALL authenticate supported signed JWTs and introspected tokens against the route's
registered issuer. The gateway SHALL bound identity-provider time, response size, and cache lifetime.
Routes in one active snapshot SHALL share a JWKS cache by registered issuer.

#### Scenario: Callers of one introspected token share one provider lookup

- GIVEN an introspected token whose verdict is not yet stored and whose lookup is in flight
- WHEN further callers present the same token
- THEN they SHALL wait for that lookup and SHALL NOT ask the identity provider again (review 2026-12-11 §G3)
- AND no caller SHALL hold a shared cache lock while the provider is asked, so a slow provider SHALL NOT delay other tokens
- AND a provider that cannot be asked or does not answer SHALL refuse with `503` and `the token could not be introspected`, which is not the refusal an invalid token gets: nothing is known about the token, so the client SHALL NOT be told to discard it

#### Scenario: Unknown tokens flood an introspected route

- GIVEN more lookups of tokens never seen before than the gateway asks the provider about at once
- WHEN a signed-token route or a backend credential needs a request of its own to an identity provider
- THEN the lookups SHALL NOT take that request's slot, because anyone can send an unknown token (review 2026-12-23 §M13)
- AND a token there is no slot to ask about SHALL be refused with `503` as one that could not be introspected

#### Scenario: An identity provider verifies an eligible token

- **WHEN** a signed token meets its algorithm, issuer, audience and time constraints or the configured introspection endpoint returns an active, unexpired token
- **THEN** the gateway SHALL enforce required scopes and remove the incoming credential before proxying unless forwarding is enabled
- **AND** unverifiable, inactive or unauthorized credentials SHALL be refused before reaching the origin

#### Scenario: The identity provider's key set is partly unusable or temporarily unreachable

- **GIVEN** an issuer's signing keys are cached for a signed-token route
- **WHEN** a refresh returns an entry with unusable key material or a duplicated key identifier, or the refresh fails
- **THEN** the gateway SHALL skip the unusable or ambiguous entries and verify with the remaining keys
- **AND** it SHALL fail the refresh only when no usable key remains, and keep answering from the last good set for a bounded grace period after its expiry
- **AND** a token whose key is not held while the key set cannot be read SHALL be refused with `503` and `the token could not be verified`, for the reason an unanswered introspection is
- **AND** a token whose key is already cached SHALL NOT wait for an identity-provider request that another token started

#### Scenario: An issuer allows multiple signing algorithms

- **WHEN** a gateway verifies a signed JWT
- **THEN** it SHALL accept RS256, RS384, RS512, PS256, PS384, PS512, ES256, ES384 and ES512 only when included in the issuer allowlist and consistent with the key type, curve and declared algorithm
- **AND** RSA-PSS signatures SHALL use MGF1 with the message digest and a salt of the digest's output length

#### Scenario: A signed token omits unconfigured claims

- **WHEN** the effective signed-token policy selects no audiences
- **THEN** the gateway SHALL allow an absent audience claim
- **AND** it SHALL reject a token whose `exp` is absent, malformed or past, because a signed token without one would stay good until its key is withdrawn
- **AND** it SHALL reject a malformed or future not-before claim when that claim is present
- **AND** an introspected token MAY omit `exp` (RFC 7662 makes it optional), because the provider is asked about it again

#### Scenario: A signed token names its key, and the key set is read strictly

- **WHEN** a signed JWT header carries no `kid`, or an empty one, or one longer than 256 bytes
- **THEN** the gateway SHALL refuse the token, because the key is selected by `kid` and by no other means
- **AND** a key in the issuer's set that carries no `kid` SHALL be skipped rather than matched by position or by algorithm alone
- **AND** a key whose `use` is not `sig`, or whose `key_ops` does not include `verify`, SHALL be skipped
- **AND** a JWT header carrying `crit`, `jwk`, `jku`, `x5u` or `b64` SHALL be refused, because each one names key material or a rule for reading the payload that this gateway does not take from the token

#### Scenario: A route with no operations, and an operation with no schema, are served

- **GIVEN** a SOAP, REST, MCP or A2A route whose operations all carry the state `no-schema`, or a REST route that declares no operations at all
- **WHEN** the control plane supplies no validation artifact for it
- **THEN** the gateway SHALL serve the route and not refuse it as unsupported
- **AND** a SOAP route SHALL still match the envelope's body element and agree the declared SOAPAction with its operation, as an operation with a schema does
- **AND** a REST route with no operations SHALL forward any method and path under its base path, applying its route-level policies and no operation contract, as the data-plane gateway's "The definition declares no operations at all" requires

#### Scenario: A passthrough combination the gateway refuses

- **GIVEN** a route whose `passthrough` unit enables `websocket` on a `soap`, `mcp` or `a2a` route, or enables `sse` or `websocket` together with a route-level or per-operation `cache`
- **WHEN** the route is activated
- **THEN** the route SHALL be refused as an unsupported stream policy combination and SHALL be reported on readiness
- **AND** the same combinations SHALL be refused at write time by the control plane, so a publish cannot succeed and then be uncovered at the gateway

#### Scenario: One operation's validation that its stream would never read

- **GIVEN** a route with `passthrough.sse` where `operations["<id>"].validate` turns on `response` validation (an `mcp` or `a2a` route excepted), or with `passthrough.websocket` where it turns on `request` validation
- **WHEN** the route is activated
- **THEN** that operation alone SHALL be refused as an unsupported stream policy combination, and the route's other operations SHALL be served
- **AND** response validation in the route's own `validate` beside `passthrough.sse` SHALL refuse the route as a whole

#### Scenario: A request path the gateway refuses to route

- **WHEN** a request path contains an empty segment (`//`), a dot segment (`.` or `..`), an encoded dot segment (`%2e`, `.%2e`, `%2e.`, `%2e%2e`, in any case), a dot segment carrying `;parameters` (`..;`) or set off by an encoded separator (`..%2f`, `%5c..`), or a raw backslash
- **THEN** the gateway SHALL answer `400` with the detail "Unsupported path encoding" and call no backend
- **AND** the gateway SHALL do so before it matches a route, so no route's policy is applied to a path it would have to normalise
- **AND** an encoded separator that sets off no dot segment, as in `a%2Fb`, SHALL be forwarded as the data it is

#### Scenario: A compressed request body reaches a single-endpoint route

- **WHEN** a `POST` with a non-identity `Content-Encoding` reaches a SOAP, MCP or A2A route
- **THEN** the gateway SHALL answer `400` with "Unsupported request content encoding", because the envelope or JSON-RPC document must be read as the backend will read it, and it cannot read a compressed one without a second decoder on the path

#### Scenario: A publish changes nothing about an identity provider

- GIVEN cached signing keys, introspection verdicts and backend access tokens
- WHEN a new configuration is activated in which their issuer or provider is unchanged
- THEN those a route of the serving configuration uses SHALL be kept, so a publish does not send every token
  back to the identity provider, and so SHALL a request for one that is still in flight
- AND one whose issuer or provider changed, or that no route used, SHALL be dropped

#### Scenario: The caller that started an identity-provider request goes away

- WHEN a key-set or backend-token request is in flight and the client it was made for disconnects
- THEN the request SHALL finish and its answer SHALL serve the callers waiting for it

### Requirement: Refuse at load the shapes the control plane refuses at write

The control plane refuses these shapes when they are written (`backend-integration-surface`,
`app-credentials`, `api-policy-controls`, `kafka-rest-proxy`). A document that reaches the gateway
anyway, from an older build or a hand-edited file, SHALL be refused on the route it affects rather
than served, so the two planes never disagree about what is allowed.

#### Scenario: A client identity over an origin that is not HTTPS

- **GIVEN** a route whose effective backend names a client certificate and has an origin that is not `https`
- **WHEN** the configuration document is loaded
- **THEN** the gateway SHALL refuse the route, answering `503` and calling no backend
- **AND** it SHALL present the identity to no origin, because a client certificate written over plain HTTP is visible to whatever is on the path

#### Scenario: A backend signing key that is not base64

- **GIVEN** an `hmac` scheme whose application key is not canonical base64
- **WHEN** a request selects a route that signs with it
- **THEN** the gateway SHALL refuse the route with `503` and call no backend
- **AND** it SHALL NOT sign with bytes nobody chose, which is what decoding a non-base64 key would produce

#### Scenario: A Kafka produce operation without a topic

- **GIVEN** a `kafkaProduce` route whose operation is not `POST`, or whose path has no `{topic}` parameter
- **WHEN** a request selects it
- **THEN** the gateway SHALL refuse the route with `503` and call no backend, including the shared Kafka proxy
- **AND** the control plane SHALL refuse the same operation at publish, configure, policy write, promotion and render, so the gateway's refusal is a second check rather than the first

#### Scenario: A topic name Kafka would refuse

- **GIVEN** a `kafkaProduce` request whose topic segment is not a name Kafka allows (1 to 249 characters of letters, digits, `.`, `_` and `-`, and not `.` or `..`)
- **WHEN** it is received
- **THEN** the gateway SHALL refuse the request before it forwards it, answering `400` and calling no backend
- **AND** the gateway SHALL forward a topic name Kafka allows even when it is outside the platform's own naming pattern, because the pattern is a publishing rule and not a Kafka rule

#### Scenario: A JSON number the gateway cannot represent

- **GIVEN** a request body containing a JSON number whose value is outside the range a 64-bit float holds, such as `1e400`
- **WHEN** a validated JSON body is read
- **THEN** the gateway SHALL refuse it as an invalid JSON number, naming the path, before any schema rule is applied
- **AND** the reason SHALL be that a value that overflows to infinity would pass a `number` rule and reach the backend as something the caller never sent


### Requirement: Keep the gateway's stricter forwarding, token and cache rules

Qualification SHALL check the stricter forwarding, token and cache rules.

Each rule below is stricter than `data-plane-gateway` on purpose and is a contract: a change to it is a
change to this requirement and to its pinning test.

#### Scenario: A caller's Forwarded and client-certificate headers are removed

- **WHEN** a caller on plain HTTP sends `Forwarded` or `X-Client-Cert-*`, from any peer
- **THEN** the gateway SHALL remove them before the origin is called, so the origin never reads an address or
  certificate the gateway did not establish itself
- **AND** a trusted proxy's certificate assertion SHALL be read for `auth.mtls` and SHALL NOT be passed to the
  origin
- **AND** the pinning test is `upstream_contract::a_callers_forwarded_and_client_certificate_headers_never_reach_the_backend`

#### Scenario: A trusted proxy's forwarded scheme is honoured

- **GIVEN** a peer inside `TRUSTED_PROXY_CIDRS`
- **WHEN** it sends a single `X-Forwarded-Proto` of `http` or `https`
- **THEN** the origin SHALL read that scheme, and from any other peer the origin SHALL read the gateway's own
- **AND** the pinning test is `upstream_contract::a_trusted_proxys_forwarded_proto_is_honoured_and_an_untrusted_callers_is_not`

#### Scenario: A failed backend-token fetch is held for one second

- **WHEN** a backend token fetch fails
- **THEN** the gateway SHALL NOT ask the token endpoint again for one second, and each request in that second SHALL
  read the same sentence as the failed fetch
- **AND** the pinning test is `upstream_contract::a_token_endpoint_refusal_names_its_status_and_is_not_refetched_within_a_second`

#### Scenario: A backend token is capped and must be one header value

- **WHEN** a token endpoint's `expires_in` is larger than 86400 seconds
- **THEN** the gateway SHALL cap the token's life at 86400 seconds
- **AND** a token that is empty, contains whitespace, or is longer than 16 KiB SHALL be refused with the
  `no access_token` sentence, because it cannot be carried as one header value
- **AND** the pinning test is `backend_auth::grant_shape_tests::a_token_lives_at_most_a_day_and_must_be_one_header_value`

#### Scenario: An event stream is never stored, and a body-carrying request is never answered from the cache

- **WHEN** an answer has `Content-Type: text/event-stream`
- **THEN** the gateway SHALL NOT store it in the response cache
- **AND** a request that carries a body SHALL NOT be looked up in the cache, so the origin sees it
- **AND** the pinning tests are `cache::event_stream_tests::an_event_stream_is_never_stored` and
  `policies::a_get_that_carries_a_body_is_never_answered_from_the_cache`

#### Scenario: A route's own JWT header is stripped when the unit does not forward it

- **GIVEN** an `auth.jwt` unit that reads its token from a custom header and does not forward credentials
- **WHEN** the request is forwarded
- **THEN** the gateway SHALL remove that header, because it is the route's own credential
- **AND** `Authorization` itself SHALL follow the rule in `data-plane-gateway`

### Requirement: The access line, the poll report and the asset channel keep their observable contract

The gateway SHALL write the access line, poll report and asset requests with the shape the control plane reads,
field for field, with the hardening this requirement names.

#### Scenario: A stream is attributed by the telemetry rules

- **GIVEN** a WebSocket or SSE exchange that closes with outcome `stream-closed`
- **WHEN** route telemetry counts it
- **THEN** it SHALL count toward requests, bytes and total-latency buckets
- **AND** it SHALL be absent from `gatewayBuckets`, `backendMsSum` and `backendCount`, as a stream's open duration is neither the gateway's cost nor the backend's

#### Scenario: The series ceiling holds across every window still held

- **GIVEN** `telemetryMaxSeries` series already held across the windows the instance has not yet had acknowledged
- **WHEN** a new series arrives in any window
- **THEN** it SHALL fold into the overflow series and count toward `droppedSeries`, as the `seriesCount` bound does
- **AND** the ceiling SHALL NOT be applied per minute, which would let `telemetryMaxWindowsPerReport` times `telemetryMaxSeries` series reach one report

#### Scenario: A validation line names the revision

- **GIVEN** a blocking rejection that writes a `validation.failed` line
- **WHEN** the line is written
- **THEN** it SHALL carry `revisionId` as the route's document names it, not `null`

#### Scenario: An artifact or certificate refusal is not a revocation

- **GIVEN** the control plane answers an artifact or client-certificate fetch with `401` or `403`
- **WHEN** the gateway is fetching the document's assets
- **THEN** the document SHALL be blocked with the reason, and the instance SHALL NOT be decommissioned, because only the poll revokes an instance
- **AND** a client certificate whose thumbprint is not the one the document names SHALL be refused rather than held under the name it was requested by

#### Scenario: Startup refuses settings it cannot read

- **GIVEN** `GATEWAY_CP_URL` unset, `DP_PORT` not a port number, `POLL_INTERVAL_SEC` not a positive integer, a `TRUSTED_PROXY_CIDRS` entry that is not an IP prefix, or a `TRUSTED_PROXY_CLIENT_CERT_HEADERS` pair with no `=`, no value, or a header name another pair already uses (each is refused rather than skipped or silently accepted)
- **WHEN** the gateway starts
- **THEN** it SHALL exit with a message naming the variable, rather than polling a default such as `http://localhost:8080`, listening on a value it could not parse, or trusting a proxy network it cannot read
- **AND** the defaults `8081` and `2` for `DP_PORT` and `POLL_INTERVAL_SEC` SHALL NOT be applied by the gateway; its Compose file sets `POLL_INTERVAL_SEC` to `5`, as `openspec/project.md` records

#### Scenario: The control plane is reached under a path prefix

- **GIVEN** `GATEWAY_CP_URL` names an HTTP or HTTPS origin with a path, such as `https://host/prefix`
- **WHEN** the gateway polls the control plane or fetches an artifact or certificate
- **THEN** every request SHALL go under that path
- **AND** a trailing slash SHALL be dropped, so the prefix and each request path join with one `/`; a naive join would send `//api/...`, which a control plane does not route. A query, a fragment or user information SHALL still refuse startup

#### Scenario: An empty token file is refused rather than read as unset

- **GIVEN** `GATEWAY_TOKEN_FILE` is set to an empty value
- **WHEN** the gateway starts
- **THEN** it SHALL exit with a message naming `GATEWAY_TOKEN_FILE`, and SHALL NOT fall back to `GATEWAY_TOKEN`
- **AND** an empty file variable is not read as unset and does not fall back to `GATEWAY_TOKEN`; this is a deliberate difference, because a deployment that set the file variable has a credential it meant to supply, and a silent fallback would poll with a different one

#### Scenario: The access-log file is private to the process

- **GIVEN** `DP_ACCESS_LOG_PATH` names a file the gateway creates
- **WHEN** it creates or rotates it
- **THEN** the file SHALL be created with mode `0600`, because its lines name every caller; the mode is not left to the umask

#### Scenario: A failed rotation does not drop the lines that follow it

- **GIVEN** the live access-log file has reached `accessLogMaxBytes` and a rename in the rotation fails
- **WHEN** the next line is written
- **THEN** the file SHALL be reopened and the line SHALL be written; the failure SHALL be reported as a sink error and SHALL NOT stop the lines being written

#### Scenario: A sink failure is reported on powers of two only

- **GIVEN** the access-log sink fails on every line, as a full disk does
- **WHEN** its errors are reported on stderr
- **THEN** the first, second, fourth, eighth ... error SHALL be printed, and the others SHALL only be counted into `accessLog.errors` on `/healthz`
- **AND** this is hardening against a log flood; failures are reported on powers of two only, and the difference is deliberate

#### Scenario: A 413 on the poll report sends less, and an accepted report restores the size

- **GIVEN** the control plane answers a poll report with `413`
- **WHEN** the next report is built
- **THEN** the gateway SHALL halve its report byte budget, never below 2 KiB, where the window count is halved elsewhere; both send less, and the byte budget is the mechanism this runtime has
- **AND** an accepted report SHALL restore the full budget, as `clearAccepted` resets its window batch

#### Scenario: A retried success carries no error

- **GIVEN** a backend attempt that fails and a retry that succeeds
- **WHEN** the access line is written for the `2xx` answer
- **THEN** `error` SHALL be absent or `null`, because the request did not fail
- **AND** the first attempt's transport message is not kept in `error` on that line; this is a deliberate difference

#### Scenario: Gateway-only fields are additive

- **GIVEN** a TLS-terminating listener on the gateway
- **WHEN** an access line is written
- **THEN** it MAY carry `tls.kxGroup`, which no other gateway writes; no control-plane reader depends on it
