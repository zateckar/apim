# backend-integration-surface Specification

## Purpose

Define everything between a route and the system behind it: the backend pool and its selection
rule, the circuit breaker, the named backend-auth schemes, and the client identity the gateway
presents. Backends live in `binding`, per environment, **never in policy**.

## Requirements

### Requirement: Backends live in the binding, not in policy

The platform SHALL configure backends in bindings.

#### Scenario: A backend is configured

- GIVEN an API in an environment
- WHEN its backend is set
- THEN it SHALL be stored on the environment's `binding` row as a pool with a rule
- AND no policy unit SHALL name a URL the gateway will call
- AND the reason SHALL be that a URL an owner can write into policy is a URL the gateway can be
  made to fetch

#### Scenario: A backend URL is written

- GIVEN any pool member
- WHEN it is saved
- THEN it SHALL be checked at **write** time against the estate's egress governance — the denied
  network ranges and the administrator's deny rules — and each refusal SHALL name what matched
- AND a pool SHALL be exactly as safe as its least-checked member, so every member SHALL be checked
  rather than the first
- AND see `egress-governance`, which owns the rules themselves and their second enforcement point at
  configuration build

#### Scenario: A pool exceeds its bounds

- GIVEN more than `MAX_POOL_SIZE` (8) members, or a weight outside 1–`MAX_WEIGHT` (10)
- WHEN it is saved
- THEN it SHALL be refused, naming the bound

### Requirement: One reader for both shapes a binding may have

The platform SHALL read both binding formats through the same function.

#### Scenario: An older binding is read

- GIVEN a binding stored as a plain list of URLs
- WHEN it is read
- THEN it SHALL be read as an ordered **failover** pool, which changes no behaviour for the first
  entry
- AND the migration SHALL happen at read time rather than in SQL, so an unreleased environment does
  not need a data migration to keep serving
- AND the next write SHALL store the current shape

### Requirement: Select a backend by a stated rule

The platform SHALL select a backend by a stated rule.

#### Scenario: The rule is `failover`

- GIVEN a pool and the `failover` rule
- WHEN a request selects a backend
- THEN the pool SHALL be tried in the order written, first healthy first
- AND "primary first" SHALL be this rule with the primary first in the list

#### Scenario: The rule is `round-robin`

- GIVEN a pool and the `round-robin` rule
- WHEN requests select backends
- THEN a per-instance cursor SHALL rotate through the pool
- AND a weight SHALL be applied by expanding an entry into the rotation that many times

#### Scenario: Every backend is unhealthy

- GIVEN a pool whose members are all open at the breaker
- WHEN selection runs
- THEN unhealthy backends SHALL be moved to the **back** rather than removed
- AND the reason SHALL be that a pool whose every member is open still needs an order to report and
  one to probe with

### Requirement: Break a failing backend per instance, and report it

The platform SHALL break a failing backend per instance, and report it.

#### Scenario: A backend keeps failing

- GIVEN a `circuitBreaker` unit and a backend that exceeds its failure threshold
- WHEN the breaker opens
- THEN that backend SHALL stop being selected until the breaker's probe interval elapses
- AND the breaker SHALL be per instance per backend, with no coordination between instances

#### Scenario: A probe ends without a verdict on the backend

- GIVEN a half-open breaker that has admitted a probe
- WHEN that request leaves without the backend having answered for itself — the client went away,
  backend authentication could not be obtained, or anything else threw before a response
- THEN the probe's slot SHALL be released, and nothing SHALL be counted as a success or a failure
- AND the reason SHALL be that a slot nobody gives back leaves the breaker half-open and refusing
  every request for good, and that a backend the gateway never reached has earned neither verdict
  (`formal/Formal/Breaker.lean`, `abandon_releases_slot` and `abandoned_probe_does_not_wedge`)

#### Scenario: The breaker's state is read

- GIVEN an open breaker
- WHEN the estate's screens render
- THEN the open backend SHALL be visible with the reason and when it will next be probed

### Requirement: Retry and time out on stated terms

The platform SHALL retry and time out on stated terms.

#### Scenario: A request is retried

- GIVEN a `retries` unit
- WHEN a backend attempt fails
- THEN the retry SHALL be bounded by the unit's count, and SHALL move on to the next backend in the
  selection order rather than hammering the same one
- AND past the end of the order the last backend SHALL be tried once more, so a route with a single
  backend still gets one retry
- AND a request whose method is not safe to repeat SHALL not be retried after the backend has
  received it: the repeatable methods are GET, HEAD, OPTIONS, TRACE, PUT and DELETE
- AND a request SHALL be repeated with its body only when the gateway already holds that body in
  memory, such as a body a validation step buffered, which SHALL be sent again byte for byte
- AND a body that streams upstream SHALL NOT be repeated, and a body over the buffer ceiling SHALL be
  refused before any attempt is made
- AND an attempt the breaker refuses at admission SHALL still count as an attempt spent
- AND the reason SHALL be that repeating a write would apply it twice, and a streamed body is gone
  once it has been sent

#### Scenario: A retries unit asks for what the gateway will not do

- GIVEN a `retries` unit being written
- WHEN it sets `idempotentOnly: false`
- THEN the control plane SHALL refuse it, saying the gateway never retries a request that may have
  changed state, and the gateway SHALL refuse the same unit
- AND WHEN `on` names `timeout`, it SHALL be accepted with a warning that a timeout never causes a
  retry, because every attempt shares the route's deadline
- AND a timed-out attempt SHALL be repeated only while the route's deadline has room, which it never
  has once the attempt has timed out, so the condition never causes a second attempt
- AND the unit's default SHALL NOT name `timeout`

#### Scenario: A request times out

- GIVEN a `timeoutMs` unit, defaulting to `DEFAULT_TIMEOUT_MS` and capped at `MAX_TIMEOUT_MS`
- WHEN the backend does not answer in time
- THEN the request SHALL be failed with the timeout reported as such, distinguishable from an error
  the backend returned
- AND retries SHALL share the same deadline
- AND once the response headers have arrived, the deadline SHALL bound the upstream body on
  ordinary HTTP responses as an idle time: a body that produces nothing for `timeoutMs` SHALL be
  cut, and a body that keeps producing SHALL run for at most one hour
- AND the listener SHALL allow enough idle time for the configured deadline to take effect

#### Scenario: A backend streams tokens as an ordinary chunked response

- GIVEN a route without `passthrough.sse` and an upstream answering with a chunked body, such as an
  inference backend's `application/x-ndjson` token stream
- WHEN the backend answers before the deadline and keeps sending chunks past it
- THEN the gateway SHALL relay each chunk as it arrives, through a buffering front included
- AND SHALL NOT cut the stream while the gap between chunks stays under `timeoutMs`
  (api-lifecycle-qualification found the whole-exchange deadline cutting such a stream mid-answer)

#### Scenario: A backend establishes an event stream

- GIVEN `passthrough.sse` on the route and an upstream `text/event-stream` response with a body
- WHEN the backend answers before the deadline and the stream is admitted
- THEN the deadline and the HTTP transport's ordinary idle timeouts SHALL stop applying to it
- AND the stream SHALL be governed by the configured stream limits, revocation and disconnects

#### Scenario: An upstream WebSocket handshake stalls

- GIVEN an accepted WebSocket passthrough upgrade
- WHEN the gateway's handshake with the upstream exceeds the effective `timeoutMs`
- THEN the gateway SHALL first answer the client `101`, because the upstream is opened after the client's upgrade has been written
- AND SHALL then close the client connection with `1011` and record `backend-timeout`
- AND an upstream that refuses the upgrade, or cannot be reached, SHALL close the client `1000` with the reason `backend`, after the same `101`
- AND messages the client sends before the upstream opens SHALL be held in order, up to 32 messages and 1 MiB; a client that exceeds either SHALL be closed `1013` before the upstream opens, and a client whose messages are refused for a byte budget SHALL be closed `1000` with the reason `byte-budget`

#### Scenario: The bounds are questioned

- GIVEN `DEFAULT_TIMEOUT_MS` and `MAX_TIMEOUT_MS`
- WHEN either is changed
- THEN the default SHALL remain the timeout the predecessor APIM enforced, because an API migrated
  without restating its timeout SHALL behave as it did before
- AND the ceiling SHALL remain high enough for the legacy backends the estate has to carry —
  synchronous batch and mainframe-fronting services that cannot answer faster or asynchronously
- AND raising either SHALL be weighed against what a waiting request holds: a client socket, an
  upstream socket and a slot, for the whole timeout, on every instance
- AND a call that legitimately runs longer than the ceiling SHALL use the streaming lane, which
  `timeoutMs` does not bound, rather than a larger ceiling

### Requirement: Implement backend credentials as named schemes

Policy SHALL select a scheme by name; the gateway SHALL implement it; every reference SHALL resolve
through the administrator-registered integrations file.

#### Scenario: A backend needs a token

- GIVEN a `backendAuth` unit naming a `tokenProviderRef`
- WHEN a token is needed
- THEN the gateway SHALL fetch it from the registered token URL with the registered credential
- AND no owner SHALL write the URL the gateway calls or the secret it stores

#### Scenario: Many requests need a token at once

- GIVEN a cold or just-expired token cache
- WHEN concurrent requests arrive
- THEN they SHALL share **one** fetch
- AND the reason SHALL be that a per-request fetch bursts the identity provider on every expiry

#### Scenario: The token fetch fails

- GIVEN a failing token provider
- WHEN a request needs a token
- THEN the request SHALL be failed with `503`
- AND the gateway SHALL NOT forward with an empty credential, which turns an identity-provider blip
  into a backend `401` that looks like the consumer's fault

#### Scenario: A signature covers a timestamp

- GIVEN an HMAC scheme whose canonical string includes a second-resolution timestamp
- WHEN the signature is computed
- THEN it SHALL be computed per request and never cached

#### Scenario: A shared secret only has to be checked

- GIVEN a `credentialRef` the gateway compares rather than presents
- WHEN the configuration document is built
- THEN only the sha256 of the secret SHALL travel
- AND plaintext SHALL travel only for a secret the gateway must **present** to a backend

### Requirement: Strip the inbound credential before adding the outbound one

The platform SHALL strip the inbound credential before adding the outbound one.

#### Scenario: A route has both an inbound auth unit and a backend-auth unit

- GIVEN a request carrying a subscription key or a bearer token
- WHEN the backend request is composed
- THEN the inbound credential SHALL have been stripped by the request-header stage, which runs
  before backend auth
- AND a route SHALL therefore be unable to forward the inbound credential alongside the outbound one

### Requirement: Present a client certificate the owning application registered

The platform SHALL present a client certificate the owning application registered.

#### Scenario: A binding names a client certificate

- GIVEN a `clientCertRef`
- WHEN it is validated on write
- THEN the certificate SHALL exist, belong to the same environment, be unexpired, belong to the
  API's own application, and be one the caller may use
- AND each failure SHALL be named

#### Scenario: A client identity is never written over plain HTTP

- GIVEN a binding, or a route's effective backend, that names a client certificate
- WHEN any origin in its pool is not `https`
- THEN the write SHALL be refused, naming the origin, so the person who set the identity sees which
  origin to change
- AND the gateway SHALL refuse such a route if it is handed one anyway, presenting the identity
  nowhere (rust-gateway-qualification, "A client identity over an origin that is not HTTPS")

#### Scenario: The certificate is delivered to the gateway

- GIVEN a route whose backend names a client certificate
- WHEN the configuration document is built
- THEN the document SHALL carry the certificate's id, name, thumbprint and expiry
- AND the **material** SHALL be fetched separately over the instance channel, keyed
  `<id>-<thumbprint>`

### Requirement: Refuse an SA-Key-Lite key that is not base64 when the operator writes it

The platform SHALL refuse an SA-Key-Lite key that is not base64 when the operator writes it.

#### Scenario: The operator's scheme names a key that is not base64

- GIVEN an `hmacSchemes` entry whose `appKeyRef` resolves to a value that is not canonical base64
- WHEN the control plane starts
- THEN it SHALL refuse to start, naming the scheme and the reference, because the key is decoded
  before it signs anything and a value that is not base64 would sign with bytes nobody chose
- AND the same rule SHALL hold for an application's own `hmac` credential when it is saved
  (app-credentials)

### Requirement: Verify the backend's own certificate by default

The platform SHALL verify the backend's own certificate by default.

#### Scenario: No exception exists

- GIVEN a backend over HTTPS
- WHEN the connection is made
- THEN the chain SHALL be verified against the environment's trust anchors, and — unless the system
  roots are excluded — the system roots, and the hostname SHALL be checked

#### Scenario: An exception is in force

- GIVEN a dated, administrator-created TLS exception
- WHEN the configuration document is built
- THEN the route's TLS mode SHALL carry the exception's id, reason and expiry
- AND the exception SHALL expire on the gateway's own clock

### Requirement: Show the backend surface where somebody edits it

The platform SHALL show the backend surface where somebody edits it.

#### Scenario: The workspace shows the backend

- GIVEN an API in an environment
- WHEN the properties panel renders
- THEN one backend SHALL read as a single field labelled with the environment, and a second member
  SHALL appear only when asked for
- AND the load-balancing rule, the client certificate and any TLS exception SHALL be shown beside
  the pool, with the exception's expiry stated
