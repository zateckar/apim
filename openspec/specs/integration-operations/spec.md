# integration-operations Specification

## Purpose

Connect an environment's publishers, dependencies and consumers for an application or APIM administration.

## Requirements

### Requirement: Limit each management view to its scope

The server SHALL authorize an application view against its path owner and reserve the estate view and quality rule writes for administrators.

#### Scenario: An operator opens the integration map

- WHEN a member requests an environment
- THEN the page SHALL include owned resources and topics and ones requested by that application, with only its own access on other publishers' objects
- AND the owner view SHALL list current consumer states and backend origins, certificate and credential references without secrets
- AND the estate view SHALL include all owners
- AND topic records outside Kafka's configured stages SHALL remain identifiable without offering a topic link that cannot resolve
- AND requested partition counts SHALL distinguish singular from plural
- AND a managed topic proxy SHALL link directly to the proxy workspace
- AND the platform-owned shared proxy SHALL open in the selected application, including from an unprefixed address
- AND a publisher without a selectable application SHALL retain its publisher and product names without links to unavailable rosters or product lists
- AND owners and administrators SHALL see Kafka broker observations as specified by `kafka-workspace`
- AND pages and large fan-outs SHALL be bounded and identify incomplete results

### Requirement: Explain an anonymous REST request

Owners and administrators SHALL be able to ask a converged replica to check an anonymous REST request without sending traffic to its backend.

#### Scenario: A publisher simulates a request

- WHEN a publisher supplies a method, relative path and client IP for an owned API
- THEN the management API SHALL offer only those inputs to a compatible replica serving that resource and environment
- AND a replica reporting blocked activation SHALL neither receive work nor supply results even when its digest matches
- AND the gateway SHALL use its active route matcher, network rules, authentication requirements and operation matcher
- AND the answer SHALL identify the revision, effective policy sources and any unevaluated stages
- AND jobs SHALL be bounded, expire and remain private to the submitting user and application
- AND unknown or partial results SHALL never imply that the request would succeed

### Requirement: Separate access and observation

Consumers SHALL be associated by product membership or Kafka grants in the selected environment.

#### Scenario: Preview a promotion

- WHEN the publisher or administrator previews a promotion
- THEN each current subscription SHALL include recent resource-level evidence for that subscription within retention, capped at one day
- AND missing observations SHALL be unknown and SHALL NOT imply no use or identify particular operations
- AND unrelated readers SHALL receive no consumer evidence

### Requirement: Schedule a reviewed promotion

An owner SHALL be able to schedule an ordinary API promotion with its chosen gateways and optional backend, or create a separate version instead. A schedule SHALL NOT reserve a route or change the serving configuration.

#### Scenario: An owner schedules a change

- WHEN the owner selects a local time from one minute through 30 days ahead and confirms the current promotion preview digest
- THEN promotion and restore SHALL compare the confirmed and current plan before enqueue, including after asynchronous validation
- AND the ordinary immediate promotion API SHALL continue accepting a command without a preview digest
- AND the platform SHALL protect the stored inputs, audit the decision and notify active consumer applications once through the outbox
- AND the portal SHALL show the UTC equivalent and prevent an invalid schedule with an inline correction, checking again on submission. A blank schedule SHALL retain immediate promotion
- AND the owner SHALL be able to inspect and cancel a pending schedule
- AND the worker SHALL rebuild the plan with current authority and enqueue the ordinary promotion only if the reviewed state still matches and the execution is within 15 minutes of the selected time
- AND a cancellation or changed plan SHALL prevent enqueue, and the worker SHALL never enqueue twice across restarts

### Requirement: Inspect operational measurements and upgrade readiness

Administrators SHALL see the selected environment's non-5xx share, p95 latency, telemetry freshness, change and promotion completion, decision delay, outstanding revocations and replica status alongside explicitly estate-wide integration queues.

#### Scenario: Open administrative controls

- WHEN an administrator opens upgrade readiness from a gateway environment or the dashboard shortcut
- THEN the environment SHALL appear alongside rollout controls and in the dialog title
- AND estate-wide outbox repair SHALL be a separate action from rollout and dependency review

#### Scenario: Compare measurements to operational targets

- WHEN an administrator reads objectives as JSON or as Prometheus text using `format=prometheus`
- THEN both representations SHALL use the same measured values, units and advisory targets
- AND the response SHALL distinguish unavailable measurements from met and missed targets
- AND database drill time SHALL NOT imply that end-to-end service recovery has been measured
- AND the portal SHALL identify the targets as advisory, separate from rollout blockers

#### Scenario: An operator checks a candidate

- WHEN the candidate poll envelope version is unsupported, the fleet has errors, is paused or has not converged, or revocations are outstanding
- THEN preflight SHALL identify the blockers and report that the upgrade is not ready
- AND the preflight SHALL change no deployment or gateway
- AND absent or truncated telemetry SHALL never claim perfect availability

#### Scenario: An administrator pauses or rolls back diagnostic poll negotiation

- WHEN an administrator pauses the rollout for an environment
- THEN only previously offered v9 instances in that environment that still advertise support SHALL receive v9
- AND a rollback SHALL answer all subsequent compatible polls with v8 without disabling configuration or revocations
- AND resuming v9 SHALL require fresh convergence with no paused gateway, blocked activation, config errors or outstanding revocations
- AND changes SHALL use an optimistic revision and be audited. They SHALL never install or replace a gateway binary

### Requirement: Score published resources

The owner and administrator views SHALL evaluate enabled advisory checks for stewardship, documentation, release, policy, reliability, routing, lifecycle and consumer readiness.

#### Scenario: An administrator replaces the enabled checks

- WHEN a valid nonempty subset of check names is saved
- THEN the new selection and audit SHALL commit together and subsequent views SHALL show the passing fraction and actions
- AND unavailable evidence SHALL be distinct from a pass

### Requirement: Coordinate consumer migration

A publisher SHALL be able to announce a successor and target date to active subscribers in one environment. Acknowledgement SHALL belong to a specific consumer application and announcement.

#### Scenario: Choose a migration deadline

- WHEN a publisher enters a migration date
- THEN the portal SHALL require a future UTC calendar date, explain invalid dates beside the field and recheck before submitting

#### Scenario: A consumer responds

- WHEN a current consumer acknowledges an announcement
- THEN the publisher SHALL see the response alongside current traffic and whether the successor already has active access
- AND any new access SHALL use the normal subscription and approval flow
- AND the successor SHALL be active and released in this environment
- AND withdrawal of the successor SHALL invalidate that announcement in this environment and prevent new acknowledgements
- AND a transfer of either resource SHALL retire the announcement and cancel pending promotions for the transferred resource
- AND a new announcement SHALL supersede the old one permanently, require a new acknowledgement and leave prior audit intact
- AND the advisory date SHALL NOT change a release or withdraw access automatically
