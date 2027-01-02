# data-plane-gateway Specification

## Purpose

Define the gateway: a process that **decides nothing**. It polls the control plane, applies one
complete configuration document, serves traffic from it in a fixed pipeline order, and reports back
what it did. See *The Configuration Document*, *The Gateway Poll Contract* and *Base Path Matching*
in `openspec/project.md`.

## Requirements

### Requirement: Generate shared wire limits

The gateway SHALL consume its wire version and access-log capture ceiling from the module generated from `shared/config-doc.ts`.

#### Scenario: A wire constant changes

- WHEN the TypeScript contract changes
- THEN the generated module SHALL change in the same commit

### Requirement: Take every decision from one configuration document

The gateway SHALL hold no configuration of its own beyond how to reach the control plane and the
few facts that are about this container rather than about the fleet — see `gateway-settings` for
where that line is drawn and why. Its own bounds arrive in the document like everything else.

#### Scenario: A behaviour is needed that the document does not describe

- GIVEN any routing, policy, subscription, certificate or trust decision
- WHEN a request needs it
- THEN it SHALL come from the active configuration document
- AND the gateway SHALL NOT read it from its own environment, a local file, or a request header

#### Scenario: A bound is needed

- GIVEN any concurrency ceiling, body cap, cache size, telemetry bound, access-log switch or
  timing disclosure
- WHEN the gateway enforces it
- THEN the value SHALL be the document's `settings` block, resolved for this gateway by the control
  plane
- AND the gateway SHALL NOT read it from its own environment, which is a startup failure naming the
  variable — see `gateway-settings`
- AND the block SHALL be complete, so the gateway holds no default of its own to fall back to

### Requirement: Poll bidirectionally, in a single round trip

The platform SHALL poll bidirectionally, in a single round trip.

#### Scenario: An instance polls

- GIVEN an instance with a minted token
- WHEN it polls `POST /api/gateway/poll` every `POLL_INTERVAL_SEC`
- THEN the request SHALL carry its name, a per-process `runId`, `startedAt`, the digest it has
  **activated**, its process stats, its total request count, its telemetry report and any quota
  deltas
- AND the response SHALL carry either `unchanged: true` or a configuration document — whole, or as a
  delta against the one the instance holds when it asked for one (`incremental-config`) — plus the
  telemetry windows the control plane accepted and the fleet's quota aggregates or a negotiated receipt confirming the current complete snapshot
- AND the instance SHALL activate a document only if its members hash to its stated digest

#### Scenario: A counter report is malformed

- GIVEN a poll carrying an invalid quota sequence, a malformed quota delta or a malformed telemetry window
- WHEN the poll is read
- THEN the control plane SHALL reject it with `400` before accepting either set of counters or
  advancing the sequence, so a corrected report can reuse that sequence
- AND quota deltas SHALL carry non-empty subscription and scope identifiers, a supported scope,
  a whole period in the quota policy range, a period-aligned UTC window start in canonical millisecond ISO format and a positive safe integer count

#### Scenario: An instance polls without a configuration change

- GIVEN the control plane has already built the target's configuration
- WHEN another poll arrives and the configuration inputs are still current
- THEN the control plane SHALL reuse that document
- AND SHALL authenticate the instance, record its liveness and process telemetry and quota on that
  poll
- AND SHALL rebuild after a committed configuration write, a referenced secret file change or an
  expiry that changes what the target serves

#### Scenario: A poll outlasts the interval

- GIVEN a poll still waiting on its answer, or still fetching the artifacts its answer named
- WHEN the next interval comes round
- THEN the instance SHALL skip that tick rather than send a second poll
- AND the reason SHALL be that two polls in flight are applied in the order they finish, not the
  order they were sent: an answer sent earlier could land last, activating a superseded document
  over the current one, or putting the routes back after a later poll's `401` took them down
- AND with one poll at a time, the table SHALL always be the newest document answered and a
  processed `401` SHALL never be undone by an answer sent before it
  (`formal/Formal/ConfigClient.lean`)

#### Scenario: Roll out diagnostics across neighbouring protocol versions

- GIVEN a gateway that supports the v8 configuration document and v8 and v9 poll envelopes
- WHEN it sends the v8 baseline with `acceptsPollVersion: 9`
- THEN a new control plane SHALL reply with a v9 envelope and an old one MAY continue answering v8
- AND a v8-only gateway SHALL receive only v8. The document remains v8 on both paths
- AND a v9 unchanged reply SHALL echo the activated digest before the gateway accepts the confirmation
- AND a simulation SHALL use only the confirmed snapshot and never change counters, quotas, logs, caches or backend state
- AND a poll carrying an activation block SHALL still exchange configuration but SHALL NOT exchange simulations

#### Scenario: A poll answer must state this build's wire version

- GIVEN a `200` whose body omits `wireVersion` or names an unsupported envelope version
- WHEN the instance reads it
- THEN it SHALL activate nothing, take back no telemetry window and no validation count, and suspend
  readiness and new traffic until a compatible poll confirms the active configuration
- AND it SHALL report the reason as `activationBlocked` on the next poll
- AND the reason SHALL be that such an answer may carry a document this build cannot read, and a
  report it did not accept is sent again rather than counted as delivered

#### Scenario: A control plane's calls are bounded

- GIVEN a poll, or an artifact or certificate fetch, that does not complete
- WHEN the instance waits for it
- THEN the poll SHALL be abandoned after ten seconds and an asset fetch after thirty, so a stalled
  control plane cannot hold the poll loop or an activation indefinitely

#### Scenario: A process restarts

- GIVEN an instance that restarts
- WHEN it polls again
- THEN it SHALL present a fresh `runId`, so the restart writes new rows instead of replacing the
  previous run's

#### Scenario: Telemetry windows are acknowledged

- GIVEN a poll that reported closed telemetry windows
- WHEN the response names `acceptedWindows`
- THEN the instance SHALL clear those windows and no others — and of those, only the ones that had
  already closed on its **own** clock when the report was read
- AND a window still open then, or closed and not yet named, SHALL be kept and sent again, whole, until
  it is cleared
- AND the reason SHALL be that the control plane accepts a window by its clock while the instance
  files requests by its own: a window still open here went on counting through the round trip, and
  clearing it lost that tail — or, on a clock running behind, let the next request re-create it from
  zero, a report that *replaces* the full count (`formal/Formal/Counters.lean`)
- AND the control plane SHALL name a closed window only when every series reported for it is stored, so
  a report cut down to its size limit is not acknowledged for series that arrive later

#### Scenario: Validation counters are acknowledged

- GIVEN a poll that reported the instance's validation counters
- WHEN its response arrives
- THEN the instance SHALL subtract the counts that report carried, not reset the counters
- AND the reason SHALL be that the report was read before the round trip, and a count made during it
  was in no report at all

### Requirement: Fail static on a control-plane outage

Control-plane downtime SHALL never be a traffic outage.

#### Scenario: The control plane is unreachable

- GIVEN an instance with an activated configuration, no wire block and no live confirmation age limit
- WHEN a transport failure prevents polling, for any duration
- THEN the instance SHALL keep serving the configuration it last activated
- AND the last good configuration SHALL be persisted to `GATEWAY_CONFIG_CACHE` and reloaded across
  restarts
- AND a cache file written before a setting existed SHALL have that setting filled from the build's
  default on reload, so an upgraded binary starting into an outage does not read a key that is not
  there and get `undefined` where the block is supposed to be complete
- AND a cache file whose document speaks another wire version SHALL be reported and left unused, and
  the instance SHALL keep polling, so the document this build can read still reaches it
  (review 2026-12-23 §H1)

#### Scenario: The control loop fails unexpectedly

- GIVEN a serving instance
- WHEN its control loop panics
- THEN the instance SHALL go on serving, and SHALL start the loop again one poll interval later
- AND the failure SHALL be written to standard error
- AND a configuration dropped by a revocation SHALL NOT be restored from disk by the new loop

#### Scenario: A replica refused for its wire version is treated as cut off

- GIVEN an instance whose polls are answered with a refusal for its wire version
- WHEN the refusal persists
- THEN the instance SHALL retain its snapshot for recovery, fail readiness and refuse new traffic with 503
- AND neither a failed retry nor a disk restore SHALL clear the block. Only a compatible activation
  or confirmation of the current digest SHALL resume admission.

#### Scenario: An operator bounds the age of a sensitive fleet

- GIVEN a replica with a positive `GATEWAY_MAX_UNCONFIRMED_SEC` in seconds
- WHEN its last successful live configuration confirmation reaches that age on a monotonic clock,
  or it has only a disk snapshot
- THEN readiness and new admissions SHALL fail with 503 until a successful confirmation or activation
- AND a replica without this setting SHALL retain the existing disconnected operation during ordinary outages

#### Scenario: A time-bounded permission would outlive the outage

- GIVEN an active TLS exception or trust anchor carrying `expiresAt` / `notAfter`
- WHEN that time passes while the control plane is unreachable
- THEN the instance SHALL stop honouring it on **its own clock**
- AND the reason SHALL be that fail-static configuration must not hold an exception open, or keep a
  dead CA alive, through a control-plane outage

### Requirement: Fail closed on revocation

The platform SHALL fail closed on revocation.

#### Scenario: This instance's token is revoked

- GIVEN a poll that answers `401` or `403`
- WHEN the instance receives it
- THEN it SHALL stop serving
- AND every request SHALL be answered `503` with a problem whose `detail` says the instance's token
  was revoked by the control plane and that it is not serving traffic
- AND this SHALL be distinguished from a revoked **subscription**, which simply leaves the
  configuration document

#### Scenario: An instance has no configuration to serve

- GIVEN no configuration has been applied and no cached configuration is held
- WHEN a request arrives
- THEN the gateway SHALL answer `503` with a problem whose `detail` says there is no gateway
  configuration yet, because the control plane has not been reached and there is no cached config
- AND the request SHALL NOT reach any backend

### Requirement: Gate activation on availability

A configuration SHALL NOT be activated unless everything it needs is already held.

#### Scenario: A referenced artifact is missing

- GIVEN a configuration whose routes reference compiled validators this instance does not hold
- WHEN it is received
- THEN the instance SHALL fetch them from `GET /api/gateway/artifacts/:digest`
- AND until they are all present the configuration SHALL NOT be activated, and
  `activationBlocked` SHALL be reported on the next poll
- AND the reason SHALL be that activating it would mean either serving unvalidated traffic or
  failing every route that needs one

#### Scenario: A referenced client certificate is missing

- GIVEN a route whose backend names a `clientCertRef`
- WHEN the certificate material is not held
- THEN it SHALL be fetched from `GET /api/gateway/certificates/:id`, keyed `<id>-<thumbprint>`
- AND a new thumbprint under the same id SHALL be the designed rotation path, fetched as a new key
- AND the control plane SHALL serve a certificate only to an instance whose own gateway's document
  names it — the configuration's `certificates` list, narrowed to the routes rendered for that
  gateway — and SHALL answer `404` otherwise, as the artifact channel does
- AND the reason SHALL be that the response carries the decrypted private key: scoped by
  environment alone, any instance token there could fetch every client identity uploaded to it

#### Scenario: Initialize the client-certificate cache on a POSIX filesystem

- GIVEN a gateway initializing its certificate cache
- WHEN the directory does not yet exist
- THEN it SHALL create the directory with owner-only permissions
- AND if an existing directory grants access to the group or other users, the gateway SHALL
  report it in the startup log and preserve the operator's permissions

#### Scenario: A client-certificate policy has no trust boundary

- GIVEN a configuration containing a policy that reads a client identity out of a header
- WHEN `TRUSTED_PROXY_CIDRS` names no network
- THEN the configuration SHALL be refused rather than activated
- AND the reason SHALL be that reading an identity from a header with no trust boundary in front is
  an authorization bypass

#### Scenario: The settings block cannot be honoured on this container

- GIVEN a document whose `settings` name a bound this container's runtime will not honour
- WHEN it is received
- THEN it SHALL be refused before any artifact is fetched, reported as `activationBlocked`, and
  whatever is already serving SHALL keep serving
- AND unlike a missing trust boundary this SHALL NOT be fatal without a configuration, because
  correcting the setting centrally makes the next poll succeed — see `gateway-settings`

#### Scenario: The wire version is not understood

- GIVEN a configuration whose `configVersion` this instance does not speak
- WHEN it is received
- THEN the instance SHALL refuse it, suspend admission and report the refusal as `activationBlocked`
- AND compatible replicas in a mixed-version fleet SHALL keep serving
- AND an adjacent version SHALL be refused like any other: a version is raised when an older gateway
  would serve the newer document form as a wrong answer, so no older gateway may be admitted on the
  strength of being close (review 2026-12-11 §R3)
- AND the refused replica SHALL appear on the portal's attention list as a replica that refused the
  current configuration, so an operator finds it there rather than by the absence of traffic
- AND such a replica SHALL NOT receive revocations or further configuration until it is upgraded or
  taken out of rotation, which is why the release procedure in the README drains it

#### Scenario: A route this instance cannot answer is refused, not forwarded

- GIVEN a route carrying `mcp.generated` (`mcp-from-rest`) on an instance that does not answer
  generated servers itself
- WHEN a request arrives for it
- THEN the instance SHALL refuse it `503` as a route that requires a different gateway
- AND it SHALL NOT forward the JSON-RPC call to the backend, because the backend would answer a
  different question from the one the client asked

#### Scenario: The blocked document is no longer the one offered

- GIVEN an instance reporting `activationBlocked` for a document it could not activate
- WHEN a later poll answers `unchanged: true` — the document offered is the one already serving,
  because the blocked change was rolled back or the refusing side upgraded
- THEN `activationBlocked` SHALL be cleared, unless the served document is itself held back: a
  cached `settings` block this container refused at restart stays reported
- AND the reason SHALL be that a blocker recorded against a digest nobody is offering any more
  would otherwise be reported on every poll and `/healthz` until the next change

### Requirement: Serve exactly two paths of its own

The platform SHALL serve exactly two paths of its own.

#### Scenario: Liveness and readiness are probed

- GIVEN `GET /healthz`
- WHEN it is called
- THEN it SHALL always answer `200` with the health body
- AND `GET /readyz` SHALL answer `200` only when a configuration has been activated, and `503`
  otherwise
- AND `HEAD /readyz` SHALL return the same readiness status without collecting diagnostics or sending a body
- AND none of these probes SHALL be counted as traffic or appear in telemetry

#### Scenario: The health body says what the poll and this process are doing

- GIVEN `GET /healthz` on a gateway that has polled
- WHEN it is answered
- THEN the body SHALL carry `service` (`data-plane`), `name`, `runId`, `environment`,
  `configDigest`, `routes`, `subscriptions`, `trustSystemRoots`, `lastPollAt` (the last poll the
  control plane answered, `null` before the first), `stale` (true when no poll has been answered
  within three poll intervals and at least ten seconds), `decommissioned`, `lastError`, and
  `activationBlocked`
- AND `lastError` SHALL carry an unreachable control plane, a refused delta and a revoked token, while
  `activationBlocked` SHALL carry only the coverage this gateway lacks and a document it refused, so
  an outage of the control plane is never reported as a block
- AND the body SHALL carry `settings` (what this instance enforces), `streams`, `quotaKeys`,
  `breakers` (the backends that are not closed, and no others), `responseCache`, and `process` with
  `pid`, `rssBytes`, `cpuUserMs`, `cpuSystemMs`, `uptimeSec` (from startup), `inFlight`,
  `peakInFlight`, `served` and `memoryLimitBytes` (its container's limit, `null` without one)
- AND `served` SHALL count every request the gateway answered, whatever telemetry is set to, while
  `requestsTotal` SHALL count only the requests telemetry records, so it is zero with telemetry
  switched off
- AND the body SHALL carry `trustAnchors` (the anchors the document carries whose `notAfter` is still ahead)
  and `validation` with `rejected`, `observed`, `sampleDropped`, `unavailable`, `budgetShed` and `responseTooLarge` (the counts
  the next poll would carry, not yet accepted), `blockingBytesInUse` and `blockingBudgetBytes`
- AND a field with no counterpart in this runtime (the heap and DNS cache, the concurrency gauge,
  the artifact cache, and the validation `queueDepth` and `poolDropped`, which the gateway has no
  sampling pool to report) SHALL be absent rather than reported as zero

#### Scenario: An HTTP/1.0 probe omits Host

- GIVEN a request whose origin-form target lacks an HTTP authority
- WHEN it addresses `/healthz` or `/readyz`
- THEN the gateway SHALL return the normal health or readiness result
- AND an HTTP/1.1 or HTTP/2 request without an authority to any other path SHALL return `400` before route
  matching, and so SHALL a request that carries more than one `Host` header
- AND an HTTP/1.0 request without `Host`, or one a trusted proxy forwards without it, SHALL be routed as
  one that names no host, so only a wildcard-host route answers it

#### Scenario: A published route would shadow a reserved path

- GIVEN a base path of `/healthz` or `/readyz`
- WHEN it is written on the control plane
- THEN it SHALL be rejected at route-write time

### Requirement: Apply the pipeline in a fixed order

The order SHALL be part of the contract, because several orderings are constraints rather than
conveniences.

#### Scenario: A request is served

- GIVEN an inbound request
- WHEN it is processed
- THEN the stages SHALL run in this order:
  1. route match · 2. trusted-proxy context · 3. always-on limits · 4. `ipAllow` ·
  5. CORS preflight · 6. authenticate · 7. authorize · 8. rate limit · 9. quota ·
  10. preconditions · 11. operation resolution · 12. request validation · 13. `rewrite` (or
  `kafkaProduce`, which writes the upstream path, method and body here) ·
  14. request headers · 15. request transform · 16. cache lookup · 17. backend select ·
  18. backend auth · 19. proxy (timeout, retries, breaker) · 20. response validation, then
  response transform · 21. response headers + CORS · 22. backend-auth invalidation ·
  23. cache store · 24. telemetry and access log

#### Scenario: An orderings constraint is questioned

- GIVEN the pipeline order
- WHEN it is changed
- THEN these four SHALL be preserved:
  - validation and preconditions SHALL sit **after** authenticate and authorize, so unauthenticated
    traffic cannot consume validation CPU or trigger a precondition
  - operation resolution SHALL sit after authorization for the same reason: parsing a body is work,
    and work an unauthenticated caller can cause is a lever
  - credential stripping (request headers) SHALL precede backend auth, so a route cannot forward the
    inbound credential alongside the outbound one
  - response validation SHALL precede the response transform, because the declared schema describes
    what the backend sends, not what is handed on

### Requirement: Resolve the caller's address through the trusted-proxy boundary

Stage 2 SHALL decide one address, and `ipAllow`, `rateLimit` and `quota` keyed by IP, the access
log and telemetry SHALL all name that one. `X-Forwarded-For` SHALL be evidence only when the peer
that sent it is trusted.

#### Scenario: A request arrives from a trusted proxy

- GIVEN a peer inside `TRUSTED_PROXY_CIDRS` and an `X-Forwarded-For` header
- WHEN the caller's address is resolved
- THEN the chain SHALL be walked from the **right**, skipping entries that are themselves trusted
  proxies, and the first entry that is not SHALL be the caller
- AND the direction SHALL be right-to-left because a conforming proxy *appends* the address it
  received from, so the rightmost entry is the one our own proxy observed and the only one nobody
  downstream could have written
- AND when every hop is a trusted proxy, or the header is absent or unparseable, the peer SHALL be
  used, because it is all that is known

#### Scenario: A request arrives from an untrusted peer

- GIVEN a peer outside every `TRUSTED_PROXY_CIDRS` entry, or no entry configured at all
- WHEN `X-Forwarded-For` is present
- THEN it SHALL be treated as a claim rather than evidence, and the socket address SHALL be used
- AND the client-certificate headers SHALL NOT be read, for the same reason

#### Scenario: A dual-stack listener reports an IPv4 peer

- GIVEN a socket peer presented as an IPv4-mapped IPv6 address (`::ffff:a.b.c.d`)
- WHEN it is matched against `TRUSTED_PROXY_CIDRS`, `ipAllow`, or the control plane's egress deny
  list
- THEN it SHALL be treated as the IPv4 address it maps, because a dual-stack listener reports
  **every** IPv4 peer in that form and the alternative is a trust boundary that is configured,
  matches nothing, and says nothing
- AND the resolved address SHALL be recorded and keyed in its canonical IPv4 form, so one caller is
  never counted as two spellings of itself
- AND a real IPv6 literal SHALL still match no IPv4 rule

### Requirement: Match routes by host and base path at a segment boundary

The platform SHALL match routes by host and base path at a segment boundary.

#### Scenario: A path is matched

- GIVEN a base path `/petstore`
- WHEN `/petstoreXYZ` arrives
- THEN it SHALL NOT match
- AND `/petstore` and `/petstore/pet/1` SHALL match
- AND the root base path `/` SHALL match everything

#### Scenario: A host is compared

- GIVEN a route host
- WHEN a request's `Host` header is compared
- THEN the comparison SHALL be case-insensitive with any port stripped, and `*` SHALL match any
  host
- AND paths SHALL be compared case-sensitively, because HTTP paths are

#### Scenario: Several routes match the request

- GIVEN a request matching both an exact host and the wildcard host
- WHEN the gateway selects its route
- THEN an exact-host match SHALL take precedence over a wildcard-host match
- AND within each host the gateway SHALL use the longest matching base path

#### Scenario: Nothing matches

- GIVEN a request that matches no route
- WHEN it is answered
- THEN it SHALL be a `404` in RFC-7807 shape

### Requirement: Serve only the operations the definition declares

The gateway SHALL reject undeclared operations.

A route publishes a contract, not a backend. Matching the base path decides *which* API a request is
for; it does not decide that the request is one the API offers. Forwarding an unmatched path would
make every published API a blanket proxy for its backend's whole surface, and would forward it
unvalidated as well, since validation has no schema without an operation.

#### Scenario: A path under the base path is not declared

- GIVEN a REST route whose definition declares `GET /pets/{petId}`
- WHEN `GET /pet/1` arrives under the same base path
- THEN it SHALL be refused with `404` in RFC-7807 shape, naming the method and the relative path
- AND the outcome SHALL be `no-operation`, distinct from `no-route`, which means no route matched
  the host and path at all
- AND no backend SHALL be called

#### Scenario: A declared path is called with a method it does not declare

- GIVEN the same route
- WHEN `DELETE /pets/1` arrives and only `GET` is declared for it
- THEN it SHALL be refused the same way, because an operation is a method and a path together

#### Scenario: The definition declares no operations at all

- GIVEN a route whose definition yields no operations
- WHEN any path under its base path arrives
- THEN it SHALL be forwarded, because there is no contract to enforce
- AND its route-level policies SHALL apply as they do to any request: its header rules, its JSON
  structure limits on a JSON body, its subscription and its rate limits
- AND its body SHALL stream to the backend without schema validation, since there is no schema
- AND this SHALL be the only way to publish a pass-through route

#### Scenario: The variants agree

- GIVEN a SOAP route refusing an undeclared body element, and an MCP or A2A route refusing an
  undeclared method
- WHEN a REST route meets an undeclared path
- THEN it SHALL refuse too, so that "this API declares what it serves" holds for every variant
  rather than three of the four
- AND each refusal SHALL say what was not declared, in its variant's terms: `"<METHOD> <path>" is not
  an operation this API declares` (`404`) for REST, `"<selector>" is not an operation this API
  declares` (`404`) for MCP and A2A, and `the envelope body element <name> is not an operation of this
  API` (`400`) for SOAP
- AND a method other than `POST` on an A2A route SHALL be refused `405` "this a2a route accepts POST",
  unless it is the agent card's `GET`

### Requirement: Forward to the backend by concatenation

The platform SHALL forward to the backend by concatenation.

#### Scenario: A backend carries a path segment

- GIVEN a backend URL `https://petstore.example/v2` and an inbound path `/pet/1`
- WHEN the target is composed
- THEN it SHALL be `https://petstore.example/v2/pet/1`
- AND URL resolution SHALL NOT be used, which would discard the backend's own path segment

### Requirement: Forward the caller's headers, and override only the ones the gateway owns

The gateway SHALL forward eligible headers and replace gateway-owned fields.

#### Scenario: Selecting forwarded headers

- WHEN a caller supplies headers
- THEN the gateway SHALL forward eligible headers and replace gateway-owned fields

A published API is a proxy for its backend, and a header the caller sent is part of the request the
backend is entitled to read: an `Accept-Language`, an `If-None-Match`, a `Prefer`, a correlation
header the consumer's own estate carries. The gateway SHALL therefore forward **every** inbound
header by default, and an API owner SHALL name the exceptions in `headers.request` rather than
naming the inclusions. An allowlist would make a published API silently lossy — a backend feature
would stop working for no reason the consumer can see, and every owner would have to rediscover by
experiment which of their own headers the gateway ate.

The exceptions are what belongs to the hop rather than to the caller, and each one is a header the
gateway itself decides: the hop-by-hop headers, which describe one connection and not the request;
`Host` and `Content-Length`, which describe the target and the body this gateway is about to send;
the credential this route authenticated with, stripped before backend auth runs; and the forwarding
and trace headers the gateway sets about the hop it is making. Those are **overridden**, not merged
— a caller that sends its own `X-Forwarded-For` or `traceparent` is making a claim, and the value
the backend reads is the gateway's.

#### Scenario: A caller sends a header no policy mentions

- GIVEN a route whose `headers.request` unit does not name `X-Tenant-Hint`
- WHEN a request arrives carrying `X-Tenant-Hint: nordics`
- THEN it SHALL reach the backend unchanged
- AND this SHALL hold whether or not the route carries a `headers.request` unit at all

#### Scenario: A caller sends a header the policy also sets

- GIVEN a `headers.request` unit with `set` naming `X-Tenant` and `skip` naming `X-Region`
- WHEN a request arrives carrying both
- THEN the backend SHALL read the policy's value for `X-Tenant`, because `set` is the gateway
  speaking and the caller may not forge it
- AND the backend SHALL read the **caller's** value for `X-Region`, because `skip` supplies a
  default and a default only applies where there is nothing to default

#### Scenario: A caller sends the forwarding and trace headers

- GIVEN an inbound request carrying `X-Forwarded-For`, `X-Forwarded-Proto`, `X-Forwarded-Host` and
  `traceparent` of its own
- WHEN it is forwarded
- THEN the backend SHALL read this gateway's values for all four
- AND `traceparent` SHALL name this hop as the backend's parent while continuing the caller's trace,
  so the caller's trace id survives and its span id does not
- AND behind a trusted proxy, `X-Forwarded-For` SHALL carry the chain the proxy sent, as received,
  with the socket peer appended, so the backend reads `client, …, proxy`; from an untrusted peer it
  SHALL carry the socket address alone
- AND `X-Request-Id` SHALL be the caller's when it sent one, because that is the identifier it will
  quote back, and a minted one otherwise
- AND a caller's `X-Request-Id` SHALL be kept only when it is at most 128 bytes of visible ASCII;
  a longer or unprintable one SHALL be replaced by a minted one, so an identifier that is written
  into the access log and echoed on every response is bounded

#### Scenario: A caller sends no Host header

- GIVEN an inbound HTTP/1.0 request that carries no `Host` header
- WHEN it is forwarded
- THEN the backend SHALL read `X-Forwarded-Host` as present and empty

#### Scenario: The inbound Authorization is removed only when no owning unit forwards it

- GIVEN a route whose credential units include one that forwards `Authorization` and one that does not
- WHEN a request carries `Authorization`
- THEN the backend SHALL read it, because one owning unit forwards it
- AND WHEN every owning unit refuses to forward it, the backend SHALL NOT read it
- AND a unit that reads its credential from another header or from the query SHALL NOT forward an
  `Authorization` that a unit beside it reads: a subscription key passed on in a header of its own
  leaves the bearer token or the password to the unit that checks it
- AND where no unit reads `Authorization`, the backend SHALL read it only when the subscription key's
  or the token's unit forwards its own credential

#### Scenario: A route's response rule sets over the gateway's own policy header

- GIVEN a route whose lifecycle makes the gateway announce `Deprecation`, and a `headers.response` unit that sets `Deprecation`
- WHEN the answer is written
- THEN the caller SHALL read the rule's value, because the gateway writes its policy headers first and the rules after them

#### Scenario: A backend token endpoint that refuses names its status

- GIVEN an `oauth2-client-credentials` unit whose token endpoint answers a status that is not a success
- WHEN a request needs a token
- THEN the gateway SHALL answer `503` with the detail `could not obtain a backend token: the token endpoint returned HTTP <status>`

#### Scenario: A bodyless answer keeps the origin's headers

- GIVEN an origin that answers `204`, `205` or `304`
- WHEN the answer is passed through
- THEN the caller SHALL read the origin's headers and an empty body, and a `205` with no `Content-Length` SHALL NOT be given a length of `0`

#### Scenario: A zero cache TTL answers a miss and keeps nothing

- GIVEN a cache unit whose `ttlSec` is `0`
- WHEN a cacheable request is answered
- THEN the answer SHALL carry `x-cache: miss` and the next identical request SHALL reach the origin

#### Scenario: A header rule names the request identifier

- GIVEN a `headers.request` or `headers.response` unit that sets, appends, skips or removes
  `X-Request-Id`
- WHEN the request is forwarded and answered
- THEN the identifier the backend reads and the one the caller reads SHALL still be the gateway's,
  written after the rules run, exactly as the gateway writes it when no rule names the header
- AND the rule SHALL be accepted when the route is published, because `X-Request-Id` is
  end-to-end and not framing

#### Scenario: A hop-by-hop header arrives

- GIVEN an inbound `Connection`, `Keep-Alive`, `TE`, `Trailer`, `Transfer-Encoding`, `Upgrade`,
  `Proxy-Authenticate` or `Proxy-Authorization`
- WHEN the request is forwarded
- THEN it SHALL NOT be forwarded, because it describes the caller's connection to this gateway and
  not the connection this gateway is opening
- AND `Host` and `Content-Length` SHALL be dropped for the same reason, the runtime setting both
  from the target and the body actually sent

### Requirement: Rate limit per instance, and say so

The platform SHALL rate limit per instance, and say so.

#### Scenario: A limit is enforced

- GIVEN a `rateLimit` unit of `calls` per `periodSec`
- WHEN requests arrive
- THEN windows SHALL be **fixed**, aligned to `periodSec` from the UTC epoch, so "when does my
  limit reset" is answerable without explaining a sliding window
- AND the `calls + 1`-th request in a window SHALL be rejected with the limit, the remaining count,
  the reset time and a `Retry-After` of at least one second, and its detail SHALL state the allowance
  ("rate limit of N calls per Ps exceeded for this subscription", or "for this operation" for an
  operation's own limit)
- AND the counter SHALL be per instance, uncoordinated, unpersisted and unreported, so an instance
  enforces correctly on its first request after boot
- AND a clock set back across one window boundary SHALL keep the window already reached, so it hands
  out no second allowance, while a larger correction SHALL start a new window
- AND the fleet ceiling SHALL therefore be `calls × instances`, which the portal states rather than
  hides

#### Scenario: Windows accumulate

- GIVEN windows keyed per `(subscription, route)`
- WHEN a window has **closed** — `periodSec` has elapsed since its aligned start — and has then
  aged past an hour
- THEN it SHALL be swept, so the map is bounded
- AND a window still open SHALL never be swept, however long its `periodSec` is: sweeping on a flat
  hour deleted the counter of any limit longer than an hour mid-window, so a daily limit handed the
  subscription a fresh allowance every hour and was enforced at roughly 24× what it said

### Requirement: Apply several limits at once

A route or an operation SHALL accept one `rateLimit` and one `quota`, or a list of either.

#### Scenario: A route carries two limits

- GIVEN a list of limits, no two of them with the same scope and period
- WHEN a request arrives
- THEN every limit SHALL be counted on its own, and the request SHALL be refused by the first that is
  spent, asked from the shortest period to the longest
- AND every quota SHALL be asked before any is counted, so a request refused by one spends none
- AND the limit headers SHALL describe the limit closest to being spent

#### Scenario: A list cannot be applied

- GIVEN an empty list, or two limits with the same scope and period
- WHEN the document is applied
- THEN the route SHALL be refused like any other policy that does not compile

### Requirement: Meter quota across the fleet, drifting permissive

The platform SHALL meter quota across the fleet, drifting permissive.

#### Scenario: Quota is enforced

- GIVEN a `quota` unit
- WHEN a request arrives
- THEN enforcement SHALL be `aggregate_at_last_poll + own_delta_since >= calls`
- AND overshoot estimates SHALL include queue depth and failed polls in the reporting delay

#### Scenario: A report the control plane has not acknowledged is sent again

- GIVEN a poll that carried a quota report, whose answer was lost or refused (a 4xx or 5xx, a
  timeout, a dropped connection)
- WHEN the next poll goes out
- THEN the same report SHALL be sent again unchanged, under the same `seq`, and no new report SHALL
  be taken from the counters until it is acknowledged
- AND the counts SHALL NOT be put back into the counters, because the control plane may already have
  counted them
- AND the report SHALL be cleared only up to the `quotaAck` of an answer; an answer without
  `quotaAck` to a report that carried a `seq` SHALL clear it, as an older control plane counts every
  report it receives

#### Scenario: Sending a report preserves enforcement

- GIVEN a window with local admissions
- WHEN its delta moves into an outstanding report
- THEN the gateway SHALL add those admissions to its minimum known fleet count under the same lock
- AND a lost answer, retransmission or missing aggregate SHALL NOT return any spent admissions
- AND the gateway SHALL reconcile a reply by taking the larger count, without adding the report again

#### Scenario: The control plane counts a report once

- GIVEN a poll whose quota report carries `seq`
- WHEN the control plane has already applied that `(runId, seq)`, or a later one
- THEN it SHALL NOT add the deltas again
- AND it SHALL answer with `quotaAck` set to that `seq`
- AND interleaved runs of one instance SHALL retain separate durable sequence watermarks for at least 367 days from the last accepted report
- AND a `seq` that is not a positive integer SHALL be refused with `400` before anything is counted

#### Scenario: A report without a sequence

- GIVEN an instance that predates report sequences
- WHEN it reports deltas
- THEN the control plane SHALL count them as it did before, and answer without `quotaAck`

#### Scenario: A usage flush rolls back

- GIVEN the control plane has acknowledged a quota report
- WHEN the SQLite flush transaction fails
- THEN the bounded pending map SHALL retain its counts for the next flush, including any subsequent
  deltas, and a retransmission SHALL still be counted only once

#### Scenario: Recover acknowledged usage after a restart

- WHEN a sequenced report is accepted
- THEN its payload and watermark SHALL commit together before acknowledgement
- AND the control plane SHALL restore outstanding deltas after restart and remove them atomically with the counter update
- AND only unsequenced pending counts and unsent instance counts MAY be lost during restart
- AND a restarted instance SHALL number its reports from a new `runId`, so its first report is counted

#### Scenario: The control plane is unreachable

- GIVEN a quota unit and a failing poll
- WHEN requests continue
- THEN enforcement SHALL continue against the frozen aggregate and SHALL drift permissive

#### Scenario: More live windows exist than the bound

- GIVEN more than `MAX_QUOTA_ENTRIES` live counters
- WHEN the control plane builds an instance's aggregates
- THEN windows this instance has counted SHALL be reported first, each as its stored count plus the
  pending delta
- AND closed windows SHALL be excluded at millisecond precision before limiting the result
- AND the remaining places SHALL go to the most recently written live windows
- AND above the negotiated counter or byte ceiling the control plane SHALL signal incomplete totals and current replicas SHALL refuse quota-dependent admissions until complete totals fit
- AND a replica SHALL drain its backlog in batches of at most 1,000 deltas with a 256 KiB serialized target before collecting new deltas

#### Scenario: A fleet count is never lowered within its window

- GIVEN a fleet count reply for a window the instance already holds
- WHEN it is lower than the count held
- THEN the held count SHALL be kept, because a fleet count only grows while its window is open

### Requirement: Cache responses under the active configuration digest

The platform SHALL cache responses under the active configuration digest.

#### Scenario: A configuration is activated

- GIVEN a populated response cache
- WHEN a new configuration is activated
- THEN the cache SHALL be empty by construction, because entries are keyed under the digest
- AND there SHALL be no invalidation logic

#### Scenario: A cache unit does not vary by subscription

- GIVEN a `cache` unit with `varyBySubscription` off
- WHEN the configuration is validated
- THEN it SHALL be linted loudly, because caching without it serves one consumer's response to
  another
- AND it SHALL still be permitted, because it is right for public reference data and the control
  plane cannot make that judgement

#### Scenario: A cache key is built

- GIVEN a cacheable request
- WHEN the key is composed
- THEN it SHALL contain the configuration digest, the route id, the method and the inbound path and
  query **before** any rewrite, and the request authority
- AND a query subscription credential that the gateway strips SHALL be excluded from the key
- AND the subscription SHALL be included only when `varyBySubscription` is on, plus each declared
  `vary` header
- AND a cache hit SHALL apply response-header policies using the current exchange

#### Scenario: An exchange requires private handling or end-to-end HTTP cache semantics

- GIVEN a request carrying raw authorization or cookies, a verified client certificate or client-certificate authentication policy, a subscription credential configured for forwarding, a range, a conditional, or a request cache directive
- WHEN the gateway evaluates a local cache policy
- THEN the exchange SHALL bypass the local cache
- AND a partial response, a response carrying Set-Cookie, no-store, no-cache or private, or one varying on an uncovered header SHALL NOT be stored

#### Scenario: A caller's verified claims bypass the local cache

- GIVEN a request whose caller passed `auth.jwt` or `auth.introspection`, so that its verified claims are available to templates
- WHEN the gateway evaluates a local cache policy
- THEN the exchange SHALL bypass the local cache, because a template may copy those claims into the backend request or the response, and the key holds no identity to tell callers apart (review 2026-12-11 §G1)
- AND the cache SHALL neither look up nor store an answer for it, whatever `varyBySubscription` and `vary` declare

#### Scenario: A route whose templates read a caller's header bypasses the local cache

- GIVEN a route whose policy renders `${header.<name>}` from the caller's headers
- WHEN the gateway evaluates a local cache policy
- THEN the exchange SHALL bypass the local cache, because the key holds only the declared `vary` headers and another caller's value for the header the template reads would be served (review 2026-12-11 follow-up)

#### Scenario: The cache exceeds its bounds

- GIVEN the `responseCacheMaxEntries` or `responseCacheMaxBytes` setting
- WHEN either is reached
- THEN entries SHALL be evicted rather than the bound exceeded
- AND caching SHALL be **off** by default
- AND a bound lowered by a settings change SHALL evict down to it rather than be exceeded until the
  next restart

### Requirement: Send a safe request again when its pooled connection was dead

The gateway keeps connections to a backend open between requests. A backend that closes one just as a request is
written, or whose host went away without closing it, SHALL NOT cost a caller a request that is safe to send again.

#### Scenario: The backend closed a connection it had answered on before

- GIVEN a `GET`, `HEAD` or `OPTIONS` request without a body and without `Upgrade`
- WHEN it is sent on a connection that had answered an earlier request, and that connection is closed or reset
  before an answer
- THEN the gateway SHALL send it once more, on a new connection, within the same deadline
- AND the resend SHALL be part of the same attempt: it SHALL NOT use up a retry of the route's retry policy, and
  the breaker SHALL count the attempt's final outcome only

#### Scenario: Sending again could repeat an effect, or hide a failure

- GIVEN any other method, a request with a body, or a connection that had answered nothing yet
- WHEN the connection closes before an answer
- THEN the gateway SHALL NOT send the request again of its own accord

### Requirement: Reach a backend by its last known address while DNS does not answer

The gateway SHALL use what DNS answered for a name for five seconds, and SHALL look the name up again for the first new
connection after that, so a backend that moves is followed within seconds and one that closes its connections does not
cost a lookup for each. A DNS service that is slow or failing SHALL NOT cost a caller a request to a backend whose address was known within the last hour.
Connections that need the same name at the same time SHALL share one lookup.

#### Scenario: A name was resolved a moment ago

- GIVEN a name that DNS resolved less than five seconds ago
- WHEN a new connection needs it
- THEN the gateway SHALL connect to those addresses without asking DNS

#### Scenario: DNS is silent or fails

- GIVEN a name that DNS resolved within the last hour, and not within the last five seconds
- WHEN a new connection needs it and the lookup fails, or has not answered 500 ms after it began
- THEN the gateway SHALL connect to the addresses DNS last gave
- AND the lookup SHALL go on, and its answer SHALL be used from then on
- AND the gateway SHALL say so in its log once when this begins and once when DNS resolves the name again

#### Scenario: DNS says the name is gone

- GIVEN a name that DNS resolved more than five seconds ago
- WHEN DNS answers that the name does not exist or has no address
- THEN the connection SHALL fail, and the old addresses SHALL be forgotten, because they may be somebody else's by now

#### Scenario: No earlier address is at hand

- GIVEN a name that was never resolved, or not within the last hour
- WHEN the lookup fails
- THEN the attempt SHALL fail as any other that cannot reach its backend

### Requirement: Verify backend TLS by default
The platform SHALL verify backend TLS by default.

#### Scenario: No exception exists

- GIVEN a route with no TLS exception
- WHEN it connects to its backend
- THEN the certificate chain SHALL be verified, and the hostname checked

#### Scenario: An HTTPS backend requires a client identity

- GIVEN a route bound to an HTTPS backend with a client certificate reference
- WHEN the gateway connects for an HTTP request, an SSE stream, or a WebSocket upgrade
- THEN the client leaf and its supplied intermediates SHALL be presented as the gateway's identity
- AND the client's intermediate certificates SHALL NOT extend the environment's trust in server certificates

#### Scenario: An exception relaxes verification

- GIVEN a `pin`, `skip-hostname` or `insecure` mode carried in the document
- WHEN it is applied
- THEN it SHALL have come from an administrator-created, dated `tls_exception` and SHALL carry
  `expiresAt`
- AND the environment's trust anchors SHALL apply to `verify`, `pin` and `skip-hostname` — the chain
  is still checked before the pin is compared or the name check relaxed
- AND they SHALL NOT apply to `insecure`, where nothing is verified and adding a CA would be theatre

#### Scenario: System roots are excluded

- GIVEN `TRUST_SYSTEM_ROOTS=0`
- WHEN the trust set is composed at activation
- THEN only the environment's registered anchors SHALL be trusted
- AND with no live anchor the platform roots SHALL still apply

#### Scenario: An exception stops on the request that follows its expiry

- GIVEN a route with an active `pin`, `skip-hostname` or `insecure` exception
- WHEN a request reaches its backend at or after `expiresAt` on the instance clock
- THEN that request SHALL verify the backend as `verify` does
- AND the reason SHALL be that an exception must end at its date whether or not a configuration poll
  has happened since

### Requirement: Announce deprecation and CORS on every response, including refusals

The platform SHALL announce deprecation and CORS on every response, including refusals.

#### Scenario: A deprecated route refuses a request

- GIVEN a route whose lifecycle is `deprecated`
- WHEN any response is written, including a rate-limit rejection
- THEN the deprecation headers SHALL be present
- AND the reason SHALL be that a consumer being rate limited still needs to know the version is
  going away

#### Scenario: A CORS-enabled route refuses a request

- GIVEN a `cors` unit and a `401`
- WHEN the response is written
- THEN the CORS headers SHALL be present
- AND the reason SHALL be that a `401` without them reaches a browser as an opaque CORS failure, so
  the consumer sees "CORS error" instead of "your key is wrong"

### Requirement: Carry a compressed response through untouched when nothing has to read it

The gateway SHALL account for this before forwarding the request.

#### Scenario: Negotiating compression

- WHEN a response must be inspected
- THEN the gateway SHALL account for this before forwarding the request

The gateway SHALL decide this on the **request**, by whether it forwards the caller's
`Accept-Encoding`: a body the backend never compressed cannot be forwarded compressed, and a body
the gateway asked for compressed and then had to expand costs twice and buys nothing.

Whether anything has to read the body is known before the backend is called — response validation,
the response transform, the cache unit and the route's `kind` are all resolved by step 14. The one
input that is not is the response's status, so the test SHALL be whether this operation *could*
validate any response rather than whether it will validate this one.

#### Scenario: Nothing on the response side needs the body

- GIVEN a caller that sent a non-empty `Accept-Encoding`
- AND a route with response validation disabled, no response transform, no cache unit applying to
  this request, a `kind` that is neither `mcp` nor `a2a`, no `passthrough.sse`, and no access-log
  body capture window open for the route (a captured body has to be read, so it is treated as one
  that needs the body)
- WHEN the request is forwarded
- THEN the caller's `Accept-Encoding` SHALL be forwarded unchanged
- AND the response body SHALL NOT be decoded, so the bytes the backend produced are the bytes the
  caller receives
- AND `Content-Encoding` and `Content-Length` SHALL be forwarded as received, because they now
  describe the body actually being sent
- AND `Accept-Encoding` SHALL be added to `Vary` whenever an encoding was carried through, so no
  intermediary serves one caller's encoding to another

#### Scenario: The caller negotiated no encoding

- GIVEN a request with no `Accept-Encoding`, or an empty one
- WHEN it is forwarded, whatever the route's response side needs
- THEN its `Accept-Encoding` SHALL be set to `identity` on the backend request
- AND the response SHALL be delivered decoded, exactly as it was before this requirement existed,
  with `Content-Encoding` and `Content-Length` removed because they no longer describe the body
- AND the reason SHALL be that the runtime supplies an `Accept-Encoding` of its own when a request
  carries none, so a caller that asked for nothing could otherwise be handed an encoding it never
  agreed to — and by the time that is visible, the chance to decode it has gone
- AND a compressed body SHALL be decoded as it streams, so a body that inflates past the route's
  body cap ends with an error rather than a shortened answer

#### Scenario: Something on the response side needs the body

- GIVEN response validation that could apply, a response transform, a cache unit, an `mcp` or `a2a`
  route, or `passthrough.sse`
- WHEN the request is forwarded
- THEN its `Accept-Encoding` SHALL be set to `identity`, so the backend answers in bytes the gateway
  can read
- AND it SHALL be **set** rather than removed, because the runtime supplies an `Accept-Encoding` of
  its own when a request carries none — a removed header means the backend compresses and the
  gateway expands it again, which is both machines paying for an encoding nobody asked for
- AND for `passthrough.sse` the reason SHALL be that compressing an event stream makes the encoder
  buffer, which is the latency the stream exists to avoid

### Requirement: Answer an unexpected failure as the gateway, never as the runtime

The listener SHALL NOT run in the runtime's development mode. That mode answers an uncaught error
with the exception's message, its stack, the source around each frame and the file paths — to
whoever sent the request — and it is the default unless the process says otherwise.

#### Scenario: Something throws where nothing should

- GIVEN a failure the pipeline does not shape into a response of its own
- WHEN it reaches the listener
- THEN the caller SHALL receive `problem+json` with `500` and a generic detail, carrying a request
  id that also appears in the instance's log
- AND the exception's message, stack and source SHALL NOT appear in the response
- AND the failure SHALL NOT be counted as traffic, because it has no route and no subscription to
  attribute

### Requirement: Bound every allocation

The platform SHALL bound every allocation.

#### Scenario: A request body exceeds the cap

- GIVEN a body larger than the `maxBodyBytes` setting or the route's `always` limit
- WHEN it is read
- THEN the request SHALL be refused with `413`, and the body SHALL be cancelled rather than buffered
- AND on the **response** side an over-cap body SHALL still be delivered by replaying the prefix
  followed by the remainder when inspection is optional
- AND a body required for blocking response validation SHALL be refused with `502` if it exceeds
  the inspection cap

#### Scenario: An operation needs a buffered request body

- GIVEN a route that reads its request body for structure checks, validation or operation selection
- WHEN the request body cannot fit in the shared body-buffer budget
- THEN the gateway SHALL refuse it with `503` before forwarding, saying the body-buffer ceiling was
  reached so the request was shed before it could be inspected, with `Retry-After: 1`
- AND a request that fits SHALL keep its retained bytes charged through retries, and SHALL release them
  once they are sent when no retry can need them, so a slow backend does not hold them
- AND new requests SHALL leave a quarter of the budget to responses, except that one request larger than
  the rest of it may have the budget to itself
- AND a queued warning sample SHALL remain charged until validated or dropped
- AND a body interrupted while being read SHALL be distinguished from a body that exceeds its cap

#### Scenario: An inspected body fits the available buffer budget

- GIVEN a request or backend response that must be buffered for inspection
- WHEN chunks are retained before the body is complete
- THEN the gateway SHALL charge the bytes retained against the shared budget
- AND SHALL enforce the body-size limit independently of the shared budget
- AND SHALL admit the body if its bytes fit even when the remaining budget is below the route's
  per-body size limit
- AND if a response exceeds the budget during optional inspection, the gateway SHALL replay the
  prefix and stream the rest without losing bytes

#### Scenario: A JSON body carries a property with a JavaScript accessor name

- GIVEN a route inspecting a JSON body for structural bounds or validating it against its contract
- WHEN an object carries a property named `__proto__`
- THEN the gateway SHALL read and validate it as an ordinary JSON property
- AND equivalent spellings of that name using JSON escapes SHALL follow the route's duplicate-key rule

#### Scenario: Only the structural limits apply to a JSON request

- GIVEN a REST JSON request on which no inline schema check needs a parsed value
- WHEN the gateway enforces the route's structural bounds before forwarding
- THEN it SHALL check the same syntax, duplicate-key policy, nesting depth and collection limits
  as the materializing reader
- AND SHALL forward accepted bytes without materializing the JSON value for this check

#### Scenario: An operation inspects a SOAP envelope

- GIVEN a SOAP operation using blocking body validation in the request or response direction
- WHEN the envelope is incomplete, exceeds the configured XML bounds, or carries the wrong declared body element
- THEN a request SHALL receive a `400` SOAP Fault before forwarding and a backend response SHALL receive a `502` SOAP Fault
- AND schema validation SHALL use the namespaces in scope in the original envelope

#### Scenario: Concurrency ceilings are reached

- GIVEN the `maxConcurrentRequests`, `maxConcurrentUpgrades`, `validatePoolSize` or
  `blockingBufferBudgetBytes` setting
- WHEN one is reached
- THEN the excess SHALL be refused or shed with a stated status, and counted
- AND a validation sample that does not fit SHALL be counted rather than allowed to hold memory
- AND each of these SHALL be held as a number rather than as preallocated capacity, which is what
  makes a settings change a set of assignments instead of a restart

#### Scenario: An upstream sends headers and continues sending a body

- GIVEN a request admitted to the upstream concurrency gate
- WHEN the backend sends headers but the ordinary HTTP response is still being delivered
- THEN its route and instance slots SHALL stay occupied until the body ends, fails, or is cancelled
- AND a response with no body or a fully read body SHALL release its slots immediately, unless its
  request body is still being uploaded: the upload SHALL then hold the slots, and SHALL be ended once
  the route's timeout has passed since the response ended (review 2026-12-23 §M19)
- AND an origin connection that accepts no request byte for 240 seconds, the longest route timeout, SHALL
  be closed, which ends an upload whose origin has stopped reading and releases its slots
- AND an admitted SSE body SHALL use the stream registry for the rest of its lifetime

#### Scenario: An upgraded WebSocket cannot deliver messages fast enough

- GIVEN a client connected to a WebSocket passthrough route
- WHEN the upstream handshake is pending or either peer is slow to receive
- THEN the gateway SHALL bound the queued messages and bytes
- AND if queueing a message would exceed the pending handshake buffer, or either socket can no
  longer accept writes due to its backlog limit, the client connection SHALL close with `1013`
- AND the stream registry SHALL reclaim the admission slot and record the reason

#### Scenario: Response inspection would exceed the shared buffer budget

- GIVEN multiple upstream bodies that require buffering at the same time
- WHEN a response cannot reserve its bounded share of the instance's body-buffer budget
- THEN blocking response validation SHALL refuse it with `503`, as gateway-qualification says ("Blocking
  validation memory is full when the origin answers")
- AND optional response inspection SHALL be skipped and counted, with the original body streamed
- AND a cache-only response SHALL reserve no more than its cacheable body ceiling

#### Scenario: A backend body fails during response inspection

- GIVEN a backend that sends headers and then fails while the gateway is reading its body
- WHEN the gateway has yet to send headers to the caller
- THEN it SHALL return `504` for the upstream deadline or `502` for a broken transfer
- AND it SHALL release the body's buffer reservation and upstream concurrency slot
- AND it SHALL NOT serve or cache an empty success for the incomplete body

#### Scenario: The upstream response has no body

- GIVEN a backend response to HEAD, or a backend `204`, `205`, or `304`
- WHEN response policies apply
- THEN downstream framing SHALL preserve the absence of a body, including on a cache hit

#### Scenario: Owner-supplied patterns are compiled

- GIVEN `requireHeader`/`requireQuery` patterns and JSON Schema or XSD `pattern` facets, all of them
  supplied by owners
- WHEN the gateway compiles them for matching
- THEN each SHALL be compiled once, with the configuration that carries it, and released with that
  configuration, so no request compiles a pattern and a replaced document leaves none behind

#### Scenario: A value is held to its declared type

- GIVEN a JSON Schema `format` or an XSD built-in type, bound or enumeration
- WHEN a value is checked against it
- THEN a date, time or offset that does not exist SHALL be refused, not only one that is written wrongly
- AND XSD bounds and enumerations SHALL compare values: decimals and integers exactly, dates and times as
  instants (one without a zone read as UTC), and digits counted without the zeros that change nothing
- AND booleans and hexadecimal values SHALL be compared as values too, so `1` is `true`
- AND a restriction SHALL narrow what it restricts: a value SHALL match a pattern of each derivation step,
  a list SHALL keep its items and be counted in them, a union SHALL keep its members, and the facets of a
  `simpleContent` restriction SHALL hold for the element's text (review 2026-12-23, round 6)
- AND a leap second SHALL be taken only at the end of a UTC day
- AND a document nested too deep for its schema to be judged SHALL be refused, also under a `not`
- AND text beside the payload in a SOAP Envelope or Body SHALL be refused

#### Scenario: A pattern could backtrack without end

- GIVEN a JSON Schema or XSD `pattern`, or a `requireHeader`/`requireQuery` pattern, whose nested,
  overlapping or merely repeated repetition could match a text in very many ways
- WHEN the gateway matches it against a caller's text
- THEN the time SHALL be bounded by the size of the pattern multiplied by the length of the text
- AND an XSD value SHALL be held to its length facets before any pattern is run
- AND a text longer than 4096 bytes SHALL match no pattern
- AND a pattern that cannot be evaluated in that bound (lookaround, a backreference, or a repetition
  that expands too far) SHALL match nothing, so the value is refused and the rest of the document
  still activates (review 2026-12-23 §H2)
- AND a pattern that is valid only without the `u` flag SHALL be read without it, not refused with the
  document that carries it, and one that needs that only for a backslash without meaning, such as `\-`,
  SHALL be read with the flag and without that backslash
- AND the control plane SHALL refuse a pattern that cannot be bounded when it is written, counting a repetition as often as
  it can repeat, so nobody publishes a contract that refuses every value

#### Scenario: A compressed response is measured

- GIVEN a gzipped backend response the gateway decoded in order to read it
- WHEN its size is recorded
- THEN a `Content-Length` that describes the compressed bytes while the body has been transparently
  expanded SHALL NOT be trusted
- AND the presence of `Content-Encoding` SHALL be what makes the case detectable

#### Scenario: A compressed response is passed through

- GIVEN a gzipped backend response the gateway did not decode
- WHEN its size is recorded
- THEN the declared `Content-Length` SHALL be trusted, because it describes exactly the bytes being
  forwarded
- AND what is counted SHALL be the bytes on the wire, not what they expand to

### Requirement: Validate against compiled artifacts, in the declared mode

The platform SHALL validate against compiled artifacts, in the declared mode.

#### Scenario: A route validates in enforcing mode

- GIVEN a `validate` unit in enforcing mode and a body that does not match the schema
- WHEN the request arrives
- THEN it SHALL be refused, with the failure described in the problem document
- AND the validation log record SHALL NOT include the payload, so a log line never carries the body
  that failed validation

#### Scenario: A route validates in warning mode

- GIVEN a `validate` unit in warning mode
- WHEN the request arrives
- THEN the request SHALL proceed immediately with one copy of the body while another goes to the
  validation pool
- AND the sample SHALL be bounded by the same cap as everything else
- AND a body the gateway did not otherwise buffer SHALL be streamed to the backend as it arrives,
  with the copy read beside it and charged to the body-buffer budget; with no budget left the
  sample SHALL be dropped and counted, never the request
- AND a cache miss whose body is too large to inspect SHALL be passed through to the caller unstored,
  and counted as a sample dropped, as a sample the budget refused is
- AND a body over the cap SHALL be refused `413` exactly as in enforcing mode, and SHALL NOT reach
  the backend as an empty body

#### Scenario: An operation has no schema

- GIVEN an operation whose `schemaState` is `no-schema` or `unsupported-schema`
- WHEN validation would run
- THEN it SHALL be skipped and counted as such, so "not validated" is visible rather than assumed

### Requirement: Count what happened, in bounded series

The platform SHALL count what happened, in bounded series.

#### Scenario: Telemetry is reported

- GIVEN traffic
- WHEN a window closes
- THEN counters SHALL be reported per series, bounded by the `telemetryMaxSeries` and
  `telemetryMaxWindowsPerReport` settings, and the whole report by `MAX_REPORT_BYTES`
- AND `telemetryMaxSeries` SHALL bound the series held across every window not yet acknowledged, not
  each window alone; a series past it folds into the overflow series and counts toward `droppedSeries`
- AND an outcome SHALL distinguish served, refused by the gateway, and failed upstream
- AND the report SHALL supply `completeBeforeMs` at the start of the open UTC minute only when accepting the submitted series would drain every closed minute, including all parts of split windows
- AND the `telemetry` setting SHALL be able to switch counting off for a gateway, which blanks the
  Telemetry view for it and hands the response body through rather than pulling it through a
  counter

#### Scenario: The gateway's own share is counted separately from the backend's

- GIVEN a finished request with a total duration and, where there was one, a backend duration
- WHEN it is counted
- THEN it SHALL fall into a bucket of the total-latency histogram **and** into a bucket of a second
  histogram over `total − backend`, subtracted per request before bucketing
- AND the reason SHALL be that the p95 of a difference is not the difference of two percentiles, so
  a screen that subtracted an aggregate backend figure from an aggregate total would report a
  number no request experienced
- AND a request with no backend leg — no route matched, the key was refused, the cache answered —
  SHALL attribute its whole duration to the gateway, because that is where the whole duration went
- AND the sum and count of backend durations SHALL be carried beside them, the count being the
  requests that had a backend leg rather than the series total, so an average is not diluted by
  rejections

#### Scenario: A duration is recorded

- GIVEN any measured duration on this path
- WHEN it is written to a counter, a log line or a header
- THEN it SHALL keep three decimal places rather than be rounded to a whole millisecond
- AND the reason SHALL be that the figure the estate is trying to hold below one millisecond cannot
  be reported by a function whose smallest non-zero output is one millisecond

#### Scenario: A report arrives from a gateway built against a shorter histogram

- GIVEN counters from a build whose bucket array was shorter
- WHEN they are folded into a rollup
- THEN the shorter array SHALL be widened at the **low** end with zeroes and folded
- AND nothing SHALL be redistributed into the new buckets, because a request counted under a
  one-millisecond ceiling cannot be known to have been under half of one, and inventing that
  precision would make a fleet mid-upgrade look faster than it is

### Requirement: Tell a caller what this gateway cost it, only when the estate asks

A caller measuring a gateway over a real network cannot separate the pipeline from the wire: time
to first byte contains DNS, TCP, TLS, both crossings and the backend, and on a real deployment the
pipeline is a fraction of a percent of it. The gateway already computes both halves for its own
telemetry, so it SHALL be able to state them in the response — behind a setting, because the
backend's timing is not the caller's business by default.

#### Scenario: The setting is off

- GIVEN the `serverTiming` setting off, which is its default
- WHEN any request is answered — served, refused by the gateway, or failed upstream
- THEN no `Server-Timing` header SHALL be present

#### Scenario: A proxied request is answered

- GIVEN the setting on
- WHEN a request that reached a backend is answered
- THEN the response SHALL carry `Server-Timing: gw;dur=<total − backend>, backend;dur=<backend>`
- AND both figures SHALL be the same measurements the access log and telemetry record for that
  request, so a caller's subtraction and the estate's dashboard cannot disagree

#### Scenario: The gateway wrote the answer itself

- GIVEN the setting on
- WHEN an answer the gateway produced without a backend is returned
- THEN the header SHALL carry `gw` alone
- AND it SHALL NOT carry `backend;dur=0`, because a zero reads as "the backend answered instantly"
  and the honest statement is that no backend was involved

#### Scenario: A response is streamed

- GIVEN the setting on and a response the gateway does not buffer — an event stream, or a body
  handed straight through
- WHEN the headers are sent
- THEN the header SHALL carry the time to the **first byte**, because a trailer arriving after the
  body is not something every caller can read
- AND that SHALL be the right figure rather than an approximation of one, because everything after
  the first byte is the backend's pace rather than this gateway's
- AND the gateway SHALL NOT delay the first byte in order to report a better number

#### Scenario: A connection is upgraded

- GIVEN the setting on and a WebSocket upgrade
- WHEN the `101` is sent
- THEN it SHALL carry no `Server-Timing`
- AND the reason SHALL be the same one that keeps a stream's duration out of both latency
  attributions: how long the client stayed is neither this gateway's cost nor the backend's, and a
  duration stamped at the `101` would describe a session that has not happened yet

#### Scenario: A JSON-RPC response carries an error

- GIVEN an MCP or A2A response
- WHEN the outcome is counted
- THEN a body that does not parse SHALL simply not be an RPC error
- AND the response SHALL be passed through either way, and whether it matches the contract SHALL be
  a separate check with its own state and counters

### Requirement: Write one access-log line for every request, and never sample

The gateway SHALL write an unsampled access line.

#### Scenario: Recording a request

- WHEN a request terminates
- THEN the gateway SHALL write an unsampled access line

The estate keeps these lines to answer "who called what, when" for compliance. Sampling is
therefore not available at any rate, under any load, and there SHALL be no setting that reduces
the lines below one per request. The `accessLog` setting switches the log off entirely rather than
thinning it, so "we have all of them" and "we have none" are the only two states the estate can be
in — and because the lines are a promise to somebody outside engineering, it is the one setting
whose change is a typed confirmation and a named audit entry (see `gateway-settings`).

#### Scenario: A request is answered, however it was answered

- GIVEN any request the listener accepted — served, refused by the gateway, or failed upstream
- WHEN it finishes
- THEN exactly one request line SHALL be written
- AND a request refused before a route matched SHALL be logged with the route fields absent rather
  than not logged, because "a call arrived and was rejected" is the compliance question more often
  than "a call succeeded"

#### Scenario: Many requests are open at once

- GIVEN any number of requests, streams and WebSocket sessions open within the configured ceilings
- WHEN another request arrives
- THEN it SHALL be logged and SHALL NOT wait for one of them to finish, because an open request takes no room in
  the queue of lines that wait to be written
- AND only a sink that has stopped taking lines SHALL make a request wait, for at most 100 ms, and then go
  unlogged and counted in `accessLog.errors`

#### Scenario: A refusal names its outcome in the note

- GIVEN a request the gateway refused itself, whatever the refusal
- WHEN its line is written
- THEN `note` SHALL carry the refusal's outcome, as the refusal path passed it
- AND a refusal by a precondition SHALL carry `precondition:<check>` in `note`, naming the header or query parameter, `clientCert` or `operation` the check reads
- AND a served answer, or one a backend produced, SHALL carry no `note` unless its stream closed and named the side that closed it, or its response body was interrupted

#### Scenario: A blocking rejection also writes a validation line

- GIVEN a request that a validation rule rejected in blocking mode
- WHEN it finishes
- THEN its request line SHALL be written as above, and one further line with `event`
  `validation.failed` SHALL be written for the same `requestId`
- AND that line SHALL carry `schema` (`request`, or `response` for a 502 the backend's reply failed),
  the resource, API version, environment, operation, subscription and application, and `errors`
  holding at most five issues, with `truncated` true when there were more
- AND neither that line nor the request line's `error` SHALL quote a value of the document: they name the
  place, the rule and what it asks, and only the caller's answer repeats what the caller sent
- AND a sampled observation that did not reject the request SHALL NOT write this line, so a
  validation line always names a request that was refused

#### Scenario: The line is built

- GIVEN a finished request
- WHEN its line is built
- THEN it SHALL be one JSON object on one line, carrying the timestamp, the request id, the trace
  and span ids, the environment, gateway and instance, the method, path, redacted query and host,
  the status, the backend's status, the outcome and any error, the resource, version, revision,
  operation, subscription and consumer application, the client address, the total duration and the
  backend duration
- AND `outcome` SHALL be the same `Outcome` vocabulary telemetry counts in, so a line and a
  dashboard cell cannot disagree about what happened
- AND every line SHALL be built in **one** place, so a field cannot be present on the served path
  and missing on the refused one

#### Scenario: An error is a sentence in words

- GIVEN a request that failed
- WHEN its line is built
- THEN `error` SHALL be a string: the transport error and its causes, or the sentence the gateway
  wrote for a 5xx it produced itself, followed by the backend origin where one was tried
- AND `error` SHALL NOT be an object, so the log store maps it to `error.message` as one type
- AND a 5xx the gateway wrote SHALL carry that same sentence as `responseBody`, whatever the capture
  window says (see "Always record the reason a request failed below HTTP")

### Requirement: Never write a credential into a line

The platform SHALL never write a credential into a line.

#### Scenario: Headers are considered

- GIVEN any request
- WHEN its line is built
- THEN **no request or response header SHALL appear in it**, at any time, under any setting
- AND the reason SHALL be that `Authorization` and the subscription-key header are headers: a rule
  that named them would be a rule with a list to keep current, and the list would be wrong the
  first time a scheme was added

#### Scenario: The query string is written down

- GIVEN a request whose query carries a credential-shaped parameter — the route's own key
  parameter, or one of the names a caller put a token in because it was easier
- WHEN the line is built
- THEN the value SHALL be replaced by a marker and the parameter name SHALL remain
- AND the parameter name SHALL be matched whole and case-insensitively, so `sort_key` is not a key
- AND every name that is a credential in a captured body SHALL be one here, with or without `-` and `_`

#### Scenario: A captured body contains a credential

- GIVEN a body being captured under an open window
- WHEN it is written down
- THEN the values of credential-shaped JSON members, form fields, XML elements and XML attributes
  SHALL be replaced by a marker
- AND a name SHALL be recognised whatever its case and with or without `-` and `_`
- AND the scan SHALL work on a fragment, because the body is already truncated and a parser refuses
  a fragment
- AND it SHALL over-match rather than under-match, which is the correct direction for this

### Requirement: Capture bodies only inside an open window, and only the front of them

Bodies SHALL NOT appear in a line by default. A body is the one part of a call that contains
whatever the caller put in it, and the log index is read by more people than the API's backend is.

#### Scenario: No window is open

- GIVEN a route whose configuration carries no `logBodiesUntil`
- WHEN a request is logged
- THEN neither body SHALL appear in the line
- AND no body SHALL be buffered for logging, so the default costs nothing

#### Scenario: A window is open

- GIVEN a route whose `logBodiesUntil` is in the future by the instance's own clock
- WHEN a request is logged
- THEN the request and response bodies SHALL appear, each truncated to `MAX_LOGGED_BODY_BYTES`
  (8 KiB) and each marked when there was more of it
- AND the prefix SHALL be taken without preventing the body from being forwarded in full

#### Scenario: The window's instant passes

- GIVEN an open window whose instant has been reached
- WHEN the next request arrives
- THEN capture SHALL stop, on the instance's own clock
- AND it SHALL stop even if the control plane has been unreachable since the window was opened,
  which is what makes a temporary window actually temporary

#### Scenario: A response could be passed through compressed

- GIVEN an open capture window on a route that would otherwise qualify for compressed pass-through
- WHEN the request is forwarded
- THEN pass-through SHALL be suppressed, because a captured body has to be readable
- AND the window closing SHALL restore it without any other change

### Requirement: Always record the reason a request failed below HTTP

The platform SHALL always record the reason a request failed below HTTP.

#### Scenario: The backend connection or handshake fails

- GIVEN a TCP failure, a TLS failure, a timeout or any other transport error reaching the backend
- WHEN the gateway answers `502`, `504` or any other `5xx` of its own
- THEN the line SHALL carry the reason — the error's name, its message, its cause and the backend
  origin — in the response-body field
- AND this SHALL happen **regardless of whether a capture window is open**, because a reason the
  gateway generated is not the caller's data and is the only record of what went wrong
- AND the same SHALL apply to every `5xx` the gateway itself produces

### Requirement: Answer every gateway-written error in one shape

Every refusal and failure the gateway writes itself, in the REST format, SHALL be a problem document
with the same five fields, and the sentence a human reads SHALL say what was refused and why.

#### Scenario: A refusal the gateway writes

- GIVEN any `4xx` or `5xx` the gateway answers on its own account
- WHEN the caller reads it
- THEN the body SHALL carry `type` (`about:blank`), `title` (the status's word from the gateway's
  table: "Unauthorized", "Not Found", "Payload Too Large", "Bad Gateway", and so on), `status`,
  `detail` and `requestId`
- AND `requestId` SHALL equal the `x-request-id` on the response

#### Scenario: A caller with no key, a wrong key, or a key for another product

- GIVEN a route that requires a subscription key
- WHEN the key is absent, unknown or revoked, or it belongs to a product that does not contain the API
- THEN the `401` detail SHALL name where the key goes, as the operator configured it (for example
  "a subscription key is required in the X-Api-Key header", or the query parameter's name)
- AND an unknown or revoked key's `401` SHALL say so, and a key for another product's `403` SHALL say
  "this subscription's product does not contain this API"

#### Scenario: No published route matches

- GIVEN a host and path no published route matches
- WHEN the request arrives
- THEN the gateway SHALL answer `404` with the detail "no published route matches this host and path"

#### Scenario: A body over its cap

- GIVEN a request body larger than the cap that applies to its route
- WHEN the gateway refuses it
- THEN the `413` detail SHALL state the cap in bytes
- AND a body that declared no length, and was cut while it was being read, SHALL say so with the words
  "enforced while streaming"

#### Scenario: A backend too slow, or unreachable

- GIVEN a backend that does not answer within the operation's time budget, or cannot be reached
- WHEN the gateway answers for it
- THEN a timeout SHALL be a `504` whose detail names the budget in milliseconds ("the backend did not
  respond within 60ms")
- AND an unreachable backend SHALL be a `502` whose detail is "could not reach the backend: " followed by
  the transport error's own message, and SHALL NOT repeat the error's cause chain (the access line carries
  the cause beneath the message)
- AND once a backend was tried, both SHALL carry the backend's origin as `backend`

#### Scenario: The other error formats keep their shape

- GIVEN a route whose error format is JSON-RPC or SOAP
- WHEN the gateway refuses or fails a request on that route
- THEN the answer SHALL keep that format's shape (a JSON-RPC error object, or a SOAP fault), with the
  same sentence as its message or fault string and the same HTTP status

### Requirement: Correlate with W3C Trace Context

The platform SHALL correlate with W3C Trace Context.

#### Scenario: The caller sends a `traceparent`

- GIVEN a request carrying a well-formed `traceparent` — version `00`, a non-zero trace id and a
  non-zero parent span id
- WHEN it is handled
- THEN the trace id SHALL be continued, a fresh span id SHALL be minted for this hop, and the
  caller's span id SHALL be recorded as the parent
- AND a `tracestate` SHALL be carried onward only on a continued trace, bounded to 512 bytes
- AND the header sent to the backend SHALL name this gateway's span, not the caller's

#### Scenario: Access logging is switched off

- GIVEN the access log disabled on this gateway
- WHEN a request carrying a `traceparent` is handled
- THEN the backend SHALL still receive the continued trace with this hop's span, exactly as when the
  log is on, because propagation does not depend on logging

#### Scenario: The caller sends nothing, or something malformed

- GIVEN no `traceparent`, or one this gateway cannot parse
- WHEN it is handled
- THEN a new trace SHALL be started with a fresh trace id and span id and no parent
- AND a malformed header SHALL be replaced rather than propagated, so a bad hop cannot poison the
  trace downstream

#### Scenario: The caller repeats a header

- GIVEN a request carrying more than one `traceparent`, or more than one `tracestate`
- WHEN it is handled
- THEN the values SHALL be read as one, joined with `, `, as a repeated header reads under `Headers.get`
- AND a repeated `traceparent` is one malformed value, so the trace starts again rather than
  continuing either caller value
- AND a repeated `tracestate` on a continued trace is carried as that one joined value
- AND vendor state that is not visible ASCII SHALL be carried as the bytes the caller sent

### Requirement: Write the log where a shipper can read it, and rotate it

The platform SHALL write the log where a shipper can read it, and rotate it.

#### Scenario: `DP_ACCESS_LOG_PATH` is unset

- GIVEN the default
- WHEN lines are written
- THEN they SHALL go to standard output, which is what the container's own log driver collects

#### Scenario: Nobody reads the gateway's output any more

- GIVEN a gateway whose standard output and standard error have lost their reader, as when a container's
  log helper is killed
- WHEN the gateway has something to write to either
- THEN the line SHALL be lost, and an access log line SHALL be counted as a sink error (`accessLog.errors` on `/healthz`)
- AND the gateway SHALL go on serving and polling its control plane
- AND the reason SHALL be that a gateway which stops polling here keeps refusing every subscription and
  serving every policy made since, with nothing to show it (2026-12-27)

#### Scenario: `DP_ACCESS_LOG_PATH` names a file

- GIVEN a path
- WHEN lines are written
- THEN they SHALL be appended to that file, buffered and flushed by size and by an interval, so a
  gateway at rate does not make one syscall per request
- AND the buffer SHALL be flushed on an orderly shutdown
- AND the trade SHALL be stated: a process killed with `SIGKILL` loses what has not been flushed

#### Scenario: The gateway is asked to stop

- GIVEN buffered lines that no flush interval has reached yet
- WHEN the gateway receives `SIGTERM`
- THEN they SHALL reach the file before the process exits — a stop signal is an orderly shutdown,
  not the `SIGKILL` case above
- AND the gateway SHALL therefore handle the signal itself rather than leaving it to the default
  disposition, which PID 1 does not have; see `runtime-configuration`
- AND the reason SHALL be that a container restart is the most common way this process ever ends,
  so the unflushed tail of a compliance log would otherwise be lost on every deploy

#### Scenario: The file reaches its rotation size

- GIVEN a live log file at the `accessLogMaxBytes` setting
- WHEN it is rotated
- THEN the file SHALL be **renamed** and a new one opened, keeping `accessLogKeep` generations
- AND it SHALL NOT be truncated in place, because a tailing shipper loses whatever it had not read
- AND with `accessLogKeep` at `0` the live file SHALL still be renamed to a single generation, and not truncated; the log's disk is then `(max(accessLogKeep, 1) + 1) × accessLogMaxBytes`
- AND a failed rotation SHALL reopen the file anyway, and the line that triggered it SHALL still be
  written, so a rotation problem never becomes a logging outage
- AND one path SHALL serve one instance: two gateways sharing a path would interleave their buffers
  and race each other's rotation

### Requirement: Bound large document and quota transfer

The gateway SHALL verify all required bytes before activation, keep the previous generation on failure and send immutable bounded quota batches.

#### Scenario: Bound large document and quota transfer

- WHEN a replica negotiates chunk delivery or reports a backlog of quota deltas
- THEN the gateway SHALL verify all required bytes before activation, keep the previous generation on failure and send immutable bounded quota batches

#### Scenario: A chunk or asset fails

- WHEN assembling a chunked document
- THEN the gateway SHALL limit concurrent part downloads to four and assembly to 120 seconds
- AND it SHALL check part sizes, hashes, whole encoded generation, semantic digest and assets before switching
- AND a 401 or 403 SHALL retain revocation precedence over stale serving
- AND local health SHALL distinguish the persisted digest and a failed cache write from the active digest

#### Scenario: The ready set changes at the estate edge

- WHEN a replica fails its private readiness probe or has an operator drain marker
- THEN the estate ingress SHALL exclude it from new upstream selections by graceful reload and re-admit it only after both conditions clear
- AND the public environment prefixes SHALL hide private probes and explicitly forward the intended client and scheme headers

#### Scenario: Reuse an unchanged list order

- GIVEN a replica offering `acceptsOrderReuse` and a delta against its active base
- WHEN the ordered keys of a list are identical
- THEN the server MAY send `reuseOrder: true` with an empty order and only changed elements
- AND the gateway SHALL use the base order, reject ambiguous instructions and verify the resulting digest
- AND changed key sequences or clients without this capability SHALL receive explicit orders

### Requirement: Negotiate bounded fleet quota snapshots

The gateway SHALL accept bounded, verified fleet snapshots and refuse quota-dependent requests on incomplete installation.

#### Scenario: Negotiate bounded fleet quota snapshots

- WHEN a current replica polls with support for compressed quota snapshots
- THEN the server SHALL support 135,000 ordinary live counters in one environment, cap at 200,000 and 64 MiB decoded, and signal incomplete totals beyond either bound
- AND compact snapshots SHALL carry a gzip-compressed JSON array as base64 in `quotaGzip` and its lowercase SHA-256 over uncompressed bytes in `quotaSnapshot`. Small arrays may use the legacy encoding
- AND reuse SHALL require the same complete snapshot identifier held by that process. Restart and expiry SHALL require a fresh baseline. Changed counts SHALL require a fresh baseline or a verified patch from the held receipt
- AND legacy replies SHALL retain the array format and the 100,000-entry compatibility bound
- AND both encodings SHALL count escaped UTF-8 bytes toward the 64 MiB limit and withhold the payload on byte overflow
- AND malformed periods, window starts or missing identities SHALL prevent certification of a received batch
- AND at capacity the gateway SHALL reclaim closed windows without unreported admissions at the period boundary while retaining every live fleet count and unreported increment

### Requirement: Advance fleet quotas from a verified receipt

The server SHALL send bounded absolute updates only when a live replica offers both `acceptsQuotaGzip` and `acceptsQuotaPatch` and presents a known unexpired base.

#### Scenario: An active replica reports new usage

- WHEN the server has every change since the held receipt
- THEN it MAY send `quotaPatch` with that `base`, a base64 `gzip` of a JSON array of absolute aggregates and a lowercase SHA-256 `checksum`, alongside a new `quotaSnapshot` receipt
- AND the checksum SHALL cover the UTF-8 base, LF, target receipt, LF and exact decoded JSON in that order. A patch receipt is opaque to the gateway. A full baseline retains the SHA-256 of its full decoded bytes
- AND the patch SHALL exclude a simultaneous full payload, include all intermediate updates in order and contain at most 4 MiB of decoded data
- AND the server SHALL enforce both the negotiated entry bound and the 64 MiB limit on the complete logical snapshot, even for a one-row update
- AND a consolidated or retransmitted report SHALL have the same effect as one durable acceptance

#### Scenario: The replica loses its base or misses changes

- WHEN the process restarts, a window expires, time moves backwards or the base is unavailable
- THEN the control plane SHALL offer a fresh full baseline or the existing small-array format, and signal incomplete totals when necessary
- AND a missing or wrong base, malformed payload or checksum mismatch SHALL prevent receipt reuse and fail closed for quota admission until a complete installation
- AND the gateway SHALL merge absolute counts by maximum within each window, retaining unreported local usage and withholding the receipt on incomplete installation
- AND a client without patch support SHALL continue to use full snapshots or legacy arrays
- AND the server SHALL retain at most 32 transitions and 4 MiB of decoded history per cached environment

### Requirement: Accelerate acknowledged quota backlogs

An acknowledged backlog SHALL use the existing 250 ms confirmation delay. Gauges SHALL include queued report rows, pending usage evidence, held telemetry series and the configured ceiling. Managed estate replicas SHALL stop new admissions after 120 seconds without confirmation. Replacement SHALL wait for observed NGINX drain and local readiness.

#### Scenario: Accelerate acknowledged quota backlogs

- WHEN a successful report acknowledgement leaves queued quota counters
- THEN the gateway SHALL schedule a short bounded follow-up poll and preserve sequence retry semantics

#### Scenario: An HTTP replica still owns a stream during replacement

- WHEN the managed estate launcher observes the replica excluded from NGINX
- THEN it SHALL keep the running process alive until private health shows zero active requests and streams and a subsequent control-plane observation of the same process reports no queued quota, pending dedicated evidence on capable replicas or held telemetry
- AND for older replicas without report gauges it SHALL wait at least one full minute after idle and warn that backlog verification is unavailable
- AND on timeout or a failed check it SHALL leave the replica drained and abort the replacement

#### Scenario: Estate containers check their own readiness

- WHEN the local estate overrides the default control-plane port or enables direct gateway TLS
- THEN its container probes SHALL use the actual loopback listeners and the TLS probe SHALL verify the endpoint using the estate CA

### Requirement: Use the existing configuration document for reversible inactivity suspension

The control plane SHALL continue to decide effective membership without a gateway inactivity timer.

#### Scenario: The replica polls after an inactivity decision

- WHEN an API or subscription has been suspended
- THEN the document SHALL omit the affected routes or subscription respectively, and the gateway SHALL apply normal missing-route or unknown-key handling
- AND after restoration only otherwise eligible routes and unexpired keys SHALL return

### Requirement: Carry dedicated usage on authenticated polls

A replica SHALL keep bounded coalesced usage independently of telemetry. Each poll SHALL carry a sequenced usage batch until the same sequence is acknowledged on a valid reply. The gateway SHALL journal pending admissions beside the configuration cache for process restarts and signal loss on overflow, journal authentication failure or storage failure. Neither a request nor a poll SHALL wait for the journal's disk, and an orderly shutdown SHALL give the journal a bounded time to be written.

#### Scenario: An oversized usage report is rejected

- WHEN the control plane rejects a usage report for exceeding the size limit
- THEN the gateway SHALL retry with a smaller page

#### Scenario: Renewing a stream and checking for idle subjects

- WHEN the gateway receives a usage check generation
- THEN a subsequent complete round SHALL include calls pending at that boundary and renew active exchanges
- AND a renewed exchange SHALL be journalled in every round it is renewed in, so a restart before the acknowledgement keeps its use
- AND calls made while awaiting acknowledgement SHALL remain pending
- AND a control plane without usage acknowledgements SHALL NOT clear pending evidence

### Requirement: Protect client keepalive reuse during managed edge reloads

The managed TLS edge SHALL configure a one-second minimum client keepalive timeout on NGINX 1.27.4 or newer and keep upstream retries disabled.

#### Scenario: A replica leaves the active upstreams

- WHEN NGINX gracefully replaces the workers
- THEN the public listener SHALL allow recent keepalive sockets a grace period for reuse
- AND the independent membership probe SHALL check the new generation on a fresh connection
- AND the launcher SHALL continue to wait for active work and reports before stopping the gateway
