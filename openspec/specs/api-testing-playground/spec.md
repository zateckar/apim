# api-testing-playground Specification

## Purpose

Define the playground: a way to call a published API from the portal that cannot be turned into a
request forger, never puts a key in a browser, and is an ordinary gateway call in every other
respect.

## Requirements

### Requirement: Save and run personal response checks

The playground SHALL support named collections of up to 100 checks per person across environments. Only a body-free REST GET or HEAD without custom headers or query values SHALL be eligible for replay.

#### Scenario: An operation is checked

- WHEN a reader saves expectations for the selected operation, environment and subscription
- THEN only the creator SHALL be able to read, execute or remove the check
- AND environment-specific sample path values SHALL be limited to declared placeholders and URL-safe segments and encrypted with expectations
- AND the gateway SHALL be resolved by the normal playground with current user membership, subscription authority and rate limits on every run
- AND the platform SHALL reject writes and streams before replay, never persist a supplied key, header or body and encrypt expectations
- AND the result SHALL compare HTTP status including refusals, header presence, JSON field types and scalar values by pointer
- AND non-finite numeric expectations SHALL be refused before storage so they cannot become JSON null
- AND a numeric expectation beyond 9007199254740991 in either direction SHALL be refused, and a number beyond it in the response SHALL fail a numeric equality as too large to compare, because JSON parsing gives adjacent numbers there the same value. An identifier sent as a string SHALL be compared exactly
- AND a transport or local refusal SHALL fail even when a refusal status was expected
- AND results SHALL retain only the last execution time, status, duration and failed assertion names per environment

#### Scenario: A schedule is enabled explicitly

- WHEN an hourly check becomes due or a new completed promotion is observed for a promotion check
- THEN a bounded runner SHALL claim the sample before dispatch and coalesce promotions to the latest completed one
- AND a crash after claim MAY lose that sample without replaying it
- AND a manual check SHALL never run on the timer

### Requirement: Validate the selected operation's inputs only

The platform SHALL validate the selected operation's inputs only.

#### Scenario: The agent card is selected

- GIVEN an operation draft with missing path parameters or a large body
- WHEN the caller selects GET the agent card
- THEN those hidden operation fields SHALL NOT block the request
- AND the request SHALL carry no operation body

### Requirement: The caller names no host

There SHALL be no target URL field.

#### Scenario: A call is composed

- GIVEN a resource, an environment, a gateway label and an operation
- WHEN the target is composed
- THEN it SHALL be built from an address the platform offers for that resource and the **published
  route**, and from nothing a caller wrote
- AND the composed URL SHALL be egress-checked anyway
- AND there SHALL therefore be no field in which a caller can write a host

#### Scenario: The environment has no address to call

- GIVEN an environment where no gateway this resource is on publishes a hostname and whose targets
  declare no `config.gatewayUrls`
- WHEN the playground is opened there
- THEN it SHALL say no gateway URL is configured for that environment, and name both remedies — the
  gateway's own published hostname and `config.gatewayUrls` in `TARGETS_FILE`
- AND it SHALL NOT fall back to any other address

### Requirement: Offer the gateway's published address first, and show the whole URL

The addresses the console offers SHALL be, in order: one per published address of each gateway the
resource is bound to in that environment, then each replica the environment declares in
`config.gatewayUrls`. Each entry SHALL carry a label unique within the environment, and the label
SHALL be the whole of what a send names.

#### Scenario: The console draws its target

- GIVEN a resource published on a gateway that has a published hostname
- WHEN the form renders
- THEN the gateway choice SHALL be offered whenever there is at least one address, including when
  there is only one, because it is what says *where* the call goes
- AND the selected address, the base path and the operation's own template SHALL be shown as one
  whole URL rather than as a bare path
- AND a gateway's published address and a replica SHALL be told apart on the control, because a
  replica's address changes when the fleet is resized and is never published to a consumer
- AND the explanation of that difference SHALL appear only when a replica is on offer

#### Scenario: The call is taken elsewhere

- GIVEN the composed call on screen
- WHEN the reader wants it outside the portal
- THEN the whole URL SHALL be copyable, and so SHALL the call as one `curl` line
- AND the `curl` line SHALL carry the method, the query and the enabled headers and body as they
  would be sent, each quoted for a POSIX shell
- AND where the effective policy wants a key it SHALL carry the placeholder `<subscription-key>` in
  the header or query parameter the policy names, and **never** a key, which the browser does not
  have
- AND a response's body, and the request as it was sent, SHALL each be copyable from the result

#### Scenario: No gateway label is given

- GIVEN a send that names no gateway
- WHEN the target is resolved
- THEN it SHALL use the first offered address, which is a published gateway hostname wherever one
  exists
- AND a replica SHALL therefore never be the default while the gateway itself is addressable

#### Scenario: An unknown gateway label is given

- GIVEN a label that is not one of the offered addresses
- WHEN the send is resolved
- THEN it SHALL be refused, naming the labels this resource can be called at

### Requirement: The key never reaches the browser

The platform SHALL keep the subscription key on the server.

#### Scenario: A subscription is used

- GIVEN a `subscriptionId` and a key kind
- WHEN the call is made
- THEN the key SHALL be decrypted on the control plane, injected into the header or query parameter
  the **effective policy** names, and never returned, logged or stored
- AND the response and the history row SHALL carry the headers **except** the key header

#### Scenario: The caller supplies headers

- GIVEN caller-supplied headers
- WHEN they are applied
- THEN hop-by-hop headers, and any header a caller must not forge, SHALL be dropped, among them
  `Forwarded`, `X-Forwarded-*` and `X-Real-IP`: the gateway may trust the portal's address, and a forged
  one would pass an IP allowlist
- AND a path parameter that makes a segment `.` or `..` SHALL be refused with `400`, because it would
  address another route with this API's key
- AND every dropped header SHALL be **named** in the response rather than silently removed
- AND `Host` SHALL be set from the route rather than from the request, because the route's host is
  what selects the route on the gateway

### Requirement: The call is an ordinary gateway request

The platform SHALL send playground calls through the gateway.

#### Scenario: A playground call is made

- GIVEN a composed call
- WHEN it is sent
- THEN it SHALL go to the environment's **gateway**, not to the backend
- AND it SHALL therefore pass through every policy on the route, spend the subscription's rate
  limit and quota, and appear in telemetry attributed to that subscription
- AND the screen SHALL state the full consequence before Send, wrapping the quota and telemetry warning on narrow screens

#### Scenario: Resolution and the gateway could disagree

- GIVEN the route, the key header, the base path and the operation list
- WHEN the playground resolves them
- THEN it SHALL read them from the same function that renders the configuration document
- AND the playground SHALL therefore never disagree with the gateway about any of them

### Requirement: Only operations the definition declares are callable

The platform SHALL restrict calls to declared operations.

#### Scenario: The operation list renders

- GIVEN a resource with an operation index
- WHEN the playground renders
- THEN it SHALL offer exactly those operations, with their method, path template and parameters
- AND for an A2A agent it SHALL additionally offer fetching the agent card the **gateway** serves
- AND an arbitrary path SHALL NOT be callable

#### Scenario: A form is built for an operation

- GIVEN an operation with path, query, header and body parameters
- WHEN the form renders
- THEN each declared parameter SHALL get a field, required ones marked, with the declared schema
  driving the control
- AND a request body SHALL be pre-filled from the schema where one exists

### Requirement: Bound what may be sent, read and stored

The platform SHALL bound what may be sent, read and stored.

#### Scenario: The request is too large

- GIVEN a body over `PLAYGROUND_MAX_BODY_BYTES`
- WHEN it is submitted
- THEN it SHALL be refused, and the editor SHALL say so **before** sending, stating the size and
  the limit in bytes, kilobytes or megabytes rather than as a raw byte count
- AND a response's size and duration SHALL be shown in the same human units

#### Scenario: The response is too large

- GIVEN a response over `PLAYGROUND_MAX_RESPONSE_BYTES`
- WHEN it is read
- THEN the body SHALL be truncated and the response SHALL state that it was

#### Scenario: The call takes too long

- GIVEN a call that exceeds `PLAYGROUND_TIMEOUT_MS`
- WHEN it times out
- THEN the timeout SHALL be reported as such, distinguishable from an error the API returned

#### Scenario: A user calls repeatedly

- GIVEN more than `PLAYGROUND_RATE_PER_MIN` calls from one user in a minute
- WHEN the next is attempted
- THEN it SHALL be refused
- AND the limit SHALL be understood as protecting the control plane, not the consumer's quota
- AND the console SHALL state the wait the refusal carries in `retryAfterSec`, not a number taken from
  its sentence

#### Scenario: The form moves on while a call runs

- GIVEN a call that has not answered
- WHEN another operation, the agent card or a call from the history is chosen
- THEN the answer SHALL NOT be shown under the new choice, and SHALL still be in the history
- AND a call loaded from the history SHALL keep its own parameters, headers and body when it belongs to
  another operation, with a query parameter that was switched off still off, and its key and gateway
  where this environment has them

### Requirement: Keep a per-resource history the caller can clear

The platform SHALL keep a per-resource history the caller can clear.

#### Scenario: A call is recorded

- GIVEN a completed call
- WHEN it is recorded
- THEN the history row SHALL carry the method, the path as sent, the safe headers, the status, the
  duration and a bounded preview of the request body and the response
- AND the stored copy SHALL be bounded by `PLAYGROUND_HISTORY_BODY_BYTES`, which bounds what is
  **stored** and not what was sent
- AND a call whose body was stored only in part SHALL NOT be offered for loading, and the reason SHALL
  be shown beside it

#### Scenario: History is pruned

- GIVEN more than `PLAYGROUND_HISTORY_PER_RESOURCE` entries for a resource, or entries older than
  `PLAYGROUND_HISTORY_RETENTION_DAYS`
- WHEN retention runs
- THEN the excess SHALL be removed

#### Scenario: History is cleared

- GIVEN the caller's own history
- WHEN they clear one entry or all of them
- THEN it SHALL be permitted without a typed confirmation
- AND the reason SHALL be that it removes a record of the caller's own console, not a thing anybody
  depends on
- AND a failed removal SHALL be shown beside the history, rather than the row silently staying

#### Scenario: History is listed

- GIVEN recorded calls
- WHEN the history renders
- THEN each row SHALL carry its environment, its status as the shared HTTP status chip, and two
  actions — **Load**, which puts the call back in the form, and **Delete**

### Requirement: Explain a failure before it looks like the API's fault

The platform SHALL explain a failure before it looks like the API's fault.

#### Scenario: Something about the call is worth knowing

- GIVEN a call with no subscription on a route that requires a key, a deprecated route, a validation
  mode that will reject, or a dropped header
- WHEN the call is composed
- THEN a warning SHALL be returned naming it
- AND the reason SHALL be that these are things the caller should know before reading the response
  as the API's fault

### Requirement: Keep key selection consistent with its subscription

The platform SHALL keep key selection consistent with its subscription.

#### Scenario: A draft is edited

- GIVEN the request form
- WHEN its fields are edited
- THEN changing the selected subscription SHALL reset the key choice to primary
- AND the key control SHALL be disabled until a subscription is selected and explain that secondary-key availability belongs to that subscription
