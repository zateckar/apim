# api-lifecycle-qualification Specification

## Purpose

Define the end-to-end qualification of the product as an operator uses it: an API taken from
nothing to served, changed, versioned, promoted, retired and deleted through the management API
alone, and served by the production gateway (behind NGINX `http`). The suite is `lifecycle/`,
run by `scripts/lifecycle.sh`.

The other suites test parts: `test/` tests control-plane behaviour in process and writes its
database to set up a state; `cargo test` tests the gateway against hand-written configuration
documents. Neither notices when the control plane accepts what the gateway refuses, when a state
that every unit test sets directly cannot be reached through the API, or when NGINX changes what a
stream looks like. This capability owns those seams.

The behaviours asserted are specified by their own capabilities (`api-publish-flow`,
`api-subscription-management`, `api-versioning-and-stage`, `api-policy-controls`,
`data-plane-gateway`, `gateway-qualification`, `ai-gateway-mcp-a2a`). This spec states what
the qualification covers and the rules it runs by, not those behaviours again.

## Requirements

### Requirement: Exercise failures and churn on a schedule

The nightly qualification SHALL exercise the disposable database, control and data plane failure suites and a sustained loopback workload.

#### Scenario: Replica replacement and loss of control

- WHEN a second instance restarts while the first receives concurrent traffic
- THEN authorized requests SHALL reach the expected origin and missing keys SHALL be refused
- AND the replacement SHALL start serving after convergence
- AND after stopping the control process, the age-limited pool SHALL reject new requests and fail readiness
- AND the job SHALL report request counts without treating shared CI hardware as a capacity baseline

#### Scenario: An anonymous request is simulated on a live replica

- WHEN the publisher simulates a call to a protected operation using the management API
- THEN a converged replica SHALL identify the missing key and its policy origin without a backend request

### Requirement: Manage the running estate both ways

The endless soak (`realworld/`) SHALL make its changes while calls go on both through the management API and at the
portal's own screens in a real browser, since people manage the product in both ways and either can fail alone.

#### Scenario: A change is made at the screens

- GIVEN an action of the soak whose name begins with `screen:`
- WHEN its turn comes
- THEN a browser SHALL sign in as the person whose action it is, press what that person would press, and log out
- AND what follows SHALL be checked at the portal and at every gateway exactly as for the same action through the API
- AND a page that throws, or says in red why it refused, SHALL fail the action with a picture of the page

#### Scenario: A route that changes something is added

- GIVEN the table in `realworld/features.ts`
- WHEN the router has a changing route the table does not name, or the table names one the router does not have
- THEN a test SHALL fail
- AND each route SHALL name the action that uses it in each of the two ways, or say why none does

#### Scenario: An action stops using its route

- GIVEN an action the table names for a route in one of the two ways
- WHEN it ends without having sent that request with success in that way, or a browser sent one the table says no screen sends
- THEN the action SHALL fail, unless the portal is of a release from before its screen could do so

### Requirement: Say what the soak's watcher cannot see

The watcher of the endless soak (`realworld/soak/watch.py`) SHALL report "no alarm" only after it has seen everything
that has to run on its host, since a quiet soak is read as evidence for a release.

#### Scenario: The containers cannot be listed

- WHEN the container engine is absent, fails or does not answer in time
- THEN the look SHALL be written with an alarm that gives the engine's reason

#### Scenario: A container that has to be there is not

- GIVEN the services of the estate's compose file on that host, and the drivers whose systemd unit is enabled
- WHEN one of them has no container, outside the nightly interruptions
- THEN an alarm SHALL name it
- AND a driver whose unit is disabled or was never installed SHALL raise none

#### Scenario: One container cannot be read

- WHEN a gateway has no configuration yet, or what a container answers cannot be understood
- THEN an alarm SHALL name that container
- AND the look SHALL still hold every other container of the host

### Requirement: Qualify both image candidates by digest

The images workflow SHALL promote only the digests whose containers passed smoke checks and whose payloads passed the lifecycle together. The control plane under test SHALL be the compiled program copied out of the candidate, not the sources.

#### Scenario: Either plane fails qualification

- WHEN a smoke test, CI gate or paired lifecycle fails
- THEN the workflow SHALL leave public release tags unchanged
- AND a successful run SHALL reuse the tested manifests without rebuilding

### Requirement: Run the isolated lifecycle in CI

CI SHALL exercise the management API through the disposable lifecycle stack.

#### Scenario: A branch changes

- WHEN CI runs on a push or pull request
- THEN it SHALL run the lifecycle script on Linux with Docker and propagate failures

### Requirement: Drive the product only through its management API

The suite SHALL set up and change every state through the control plane's HTTP API, signed in as
the person whose action it is, and SHALL NOT import control-plane code or write its database.

#### Scenario: A subscription is approved

- GIVEN a consumer's subscription request to another application's product
- WHEN the suite approves it
- THEN it SHALL find the approval request through `GET /api/integration-events` and decide it as
  the product's owner through `POST /api/integration-events/:id/decision`
- AND it SHALL wait for the subscription to become `active` through the subscriptions list, which
  requires every enrolled replica to have acknowledged the configuration

#### Scenario: A gateway replica is provisioned

- GIVEN an environment of the promotion chain
- WHEN the suite starts a replica
- THEN it SHALL enrol it through `POST /api/targets/:environment/instances` as an administrator
- AND start the production gateway binary with the minted token in a file

#### Scenario: The development directory supplies the people

- GIVEN `AUTH_PROVIDERS=dev`
- WHEN the control plane starts
- THEN its development users and applications SHALL be the only state the suite does not create
  through the API, as the directory provides them in a deployment

### Requirement: Run against the production gateway and the production front

The suite SHALL run the gateway binary built by the gateway image's own build stage, and SHALL put
NGINX `http`, configured as `data-plane/README.md` prescribes, in front of each environment's
first replica when NGINX is installed.

#### Scenario: A consumer call is asserted

- GIVEN a published, subscribed API
- WHEN the suite asserts that it is served
- THEN it SHALL call it through NGINX and directly on each replica
- AND a difference between the two SHALL fail the test

#### Scenario: A change is known to have arrived

- GIVEN a change made through the management API
- WHEN the suite asserts its effect
- THEN it SHALL first wait until every replica's `/healthz` reports the configuration digest the
  control plane reports for the environment, or until the effect is observed on the wire
- AND it SHALL NOT assert on a replica that may still be serving the previous document

### Requirement: Cover each resource kind's lifecycle

It SHALL exercise at least the following journeys.

#### Scenario: Qualifying a release

- WHEN the lifecycle suite runs
- THEN it SHALL exercise at least the following journeys

The suite SHALL cover, at minimum:

- REST: publish through `/api/publish` (idempotent, operation reaching `complete`) and step by step;
  subscribe, approve, reveal; secondary key minting; primary key rotation; undeclared paths;
  a revision released and rolled back; a policy change without a release; promotion with its plan
  blockers; a second version beside the first; deprecation with sunset; retirement; revocation;
  deletion.
- SOAP: a WSDL published with XSD validation both ways; routing on SOAPAction and Body; mismatched
  action and invalid body answered as faults.
- Streaming: refuse publication of a 600-second SSE idle policy behind the supplied 250-second
  NGINX HTTP front. Check SSE events delivered as produced, an LLM-style SSE completion and an NDJSON token
  stream, each longer than the route's `timeoutMs`, delivered token by token through NGINX.
- MCP passthrough: discovery into one operation per tool; initialize and session; the
  `notifications/initialized` notification; tools/list; tools/call with argument validation and
  unknown tools; the server's SSE stream; session end.
- Backend pools: round-robin, weights, failover past a refused connection, a retried 503.

#### Scenario: A streamed answer is asserted

- GIVEN a backend that produces a stream over several seconds
- WHEN the suite reads it through the gateway
- THEN it SHALL assert when the first token arrived, not only that every token did

### Requirement: Whatever the control plane accepts, the gateway serves

For every policy unit that needs no external identity provider, Kafka cluster or stored credential,
the suite SHALL publish an API with that unit alone and with every pair of such units. Each document
the control plane accepts SHALL be served by the production gateway without a "requires a different
gateway" refusal; a document it refuses is consistent and only reported.

#### Scenario: A combination is accepted but not served

- GIVEN a pair of units the control plane accepted for a REST API
- WHEN the gateway answers that route with 503 "Route requires a different gateway"
- THEN the qualification SHALL fail, naming the combination
- AND the fix SHALL be in whichever of the two disagrees with the specs: the control plane's
  validator refusing the document, or the gateway serving it

#### Scenario: Each unit's effect is observed

- GIVEN one API per unit
- WHEN the suite calls it
- THEN it SHALL observe that unit's effect on the wire: headers set both ways, the base path kept
  or stripped, an address refused, a CORS preflight answered for one origin and not another, a
  precondition refusing, validation refusing a request and a response, a cached answer not reaching
  the origin, a rate limit's 429 with Retry-After, a fleet quota's 403, a 504 past `timeoutMs`, a
  concurrency refusal with Retry-After, and problem+json errors
