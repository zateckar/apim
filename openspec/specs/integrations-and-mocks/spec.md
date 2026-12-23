# integrations-and-mocks Specification

## Purpose

Define the surrounding systems this portal talks to — Kafka, SkoNET, email, LdapWS, FixMe and
LeanIX — as **native interfaces with mock implementations behind them**, delivered through one
durable outbox. Plus the rule that a simulated result is always labelled as one.

## Requirements

### Requirement: There are exactly six outbound systems, plus log search

The platform SHALL limit outbound integrations to the six listed systems and log search.

#### Scenario: The list of systems is read

- GIVEN any signed-in user
- WHEN `GET /api/integrations` is served
- THEN it SHALL list `kafka`, `skonet`, `email`, `ldapws`, `fixme` and `leanix` as outbound
  integrations, and log search as a **read** integration
- AND each SHALL carry its own mode and whether it is simulated
- AND each SHALL carry as `last` the state and time of its newest exchange and how many are being retried,
  counted only over the applications the reader belongs to unless they are an administrator, or `null`
  where there is none

#### Scenario: The exchanges of one system are read

- GIVEN more than 500 newer exchanges with other systems
- WHEN `GET /api/integration-events?integration=skonet` is served
- THEN it SHALL return the newest 500 exchanges with that system, so that an approval still to be
  decided is not pushed off the list by a stream of mail

#### Scenario: The External systems screen is opened

- GIVEN an administrator
- WHEN the External systems screen renders
- THEN it SHALL list every system from that list with what the portal uses it for, whether it is
  simulated or connected, and its most recent exchange and how many are retrying now
- AND it SHALL list recent exchanges across every application, newest first, filterable by system
  and paged, each naming the system, what was asked in words, the application and the state, and
  opening to show what was sent and what came back
- AND it SHALL offer to ask LeanIX for an application's metadata, and the directory for its
  contacts, again
- AND the screen SHALL be offered only to an administrator: a member meets each system where it
  matters to them — an approval, a mail, a FixMe run on Health Status — and a list of transports
  scoped to one application answered no question a member arrives with

#### Scenario: Log search is real while the six are not

- GIVEN `LOGS_PROVIDER=elk`
- WHEN the list is served
- THEN log search SHALL report the `elk` mode and the index it reads, while the six report `mock`
- AND the screen SHALL be able to say so rather than labelling everything with one word
- AND the reason SHALL be that an estate can point at a real cluster while the business
  integrations are still simulated

### Requirement: Deliver through one durable outbox

The platform SHALL deliver through one durable outbox.

#### Scenario: A business decision needs to reach another system

- GIVEN any decision that must be communicated
- WHEN it is made
- THEN one `integration_event` SHALL be written inside the same transaction as the decision
- AND the reason SHALL be that a transport failure must not be able to roll back a business
  decision

#### Scenario: The same event is emitted twice

- GIVEN an emit with the same integration, kind and subject as an existing event
- WHEN it is emitted
- THEN the existing event's id SHALL be returned and no second row created
- AND callers SHALL therefore be able to emit freely without tracking what they have already sent

#### Scenario: A delivery fails

- GIVEN an event whose transport fails
- WHEN the runner retries
- THEN it SHALL back off exponentially, capped at five minutes
- AND the event SHALL stay `retrying` with its attempt count visible
- AND state and results SHALL survive both a process restart and a browser restart

#### Scenario: The outbox is drained

- GIVEN queued and retrying events
- WHEN the runner sweeps
- THEN it SHALL take them oldest first, in bounded batches
- AND each SHALL be processed in its own transaction

### Requirement: Each system has a defined simulated behaviour

The platform SHALL define simulation separately for each integration.

#### Scenario: An email is delivered

- GIVEN an `email` event
- WHEN it is processed
- THEN the recipients, the subject and the body SHALL be recorded on the result
- AND the outbox SHALL therefore be readable as the estate's mailbox

#### Scenario: An approval is requested

- GIVEN a `skonet` event
- WHEN it is processed
- THEN it SHALL settle in `awaiting-decision` with a tracking reference rather than `delivered`
- AND the reason SHALL be that an approval request is not finished when it is sent

#### Scenario: A directory lookup is made

- GIVEN an `ldapws` event
- WHEN it is processed
- THEN the contacts SHALL be resolved from the application's own memberships

#### Scenario: A diagnose-and-repair run is made

- GIVEN a `fixme` event
- WHEN it is processed
- THEN it SHALL settle as `completed` with its steps and a summary
- AND the summary SHALL state plainly that no infrastructure was changed

#### Scenario: FixMe is run from Health Status

- GIVEN a member of the selected application, or an administrator, on Health Status
- WHEN the *Diagnose and repair* section renders
- THEN it SHALL name the application the run is for, offer the environments of the chain to choose
  from, and start a run for that application and environment
- AND it SHALL list that application's earlier runs, newest first, with when each started, its
  environment, its state and the steps it took
- AND it SHALL say in its own words that the run is simulated and changes nothing outside the portal
- AND while a run is still queued or retrying the section SHALL re-read on its own until it settles
- AND FixMe SHALL have no screen or sidebar entry of its own, because diagnosing and repairing a
  deployment is the second half of the question Health Status answers

#### Scenario: Kafka provisioning completes

- GIVEN a `kafka` event of kind `topic.create`, `access.grant` or `access.revoke`, in a stage with
  no real broker
- WHEN it is processed
- THEN the corresponding topic or access row SHALL move out of its transitional state
- AND the transition SHALL be guarded on the state it is moving **from**, so a repeated delivery
  changes nothing
- AND `topic.configure` and `topic.delete` SHALL be delivered with nothing to do

#### Scenario: Kafka is real where a stage names a broker

- GIVEN `KAFKA_REST_URL_<ENV>` set for a Kafka stage
- WHEN that stage's `kafka` events are swept
- THEN the simulated runner SHALL leave them to the broker runner (`kafka-workspace`, "The broker is
  real where a stage names one"), which delivers them through the same outbox — its back-off, its
  results, its `retrying` — with `simulated: false` on each result
- AND `GET /api/integrations` SHALL report Kafka as simulated unless every Kafka stage is real
- AND the reason SHALL be that one estate can have a real TEST cluster while PROD is still to come,
  and the local stack keeps the simulated one

#### Scenario: LeanIX is real when the pathfinder API is configured

- GIVEN `LEANIX_PROVIDER=leanix`
- WHEN `leanix` events are swept
- THEN the simulated runner SHALL leave them to the LeanIX runner (`leanix-integration`, "Read the
  real pathfinder API when it is configured"), which delivers them through the same outbox with
  `simulated: false` on each result
- AND `GET /api/integrations` SHALL report LeanIX with the mode `pathfinder`, not simulated, naming
  the base it reads

#### Scenario: A record reaches the simulated Kafka REST Proxy

- GIVEN the local stack's `kafka-rest` upstream (`tools/kafka-rest/server.ts`, port 9087, cluster
  `local-cluster`), which the shared Kafka proxy (`kafka-rest-proxy`) is pointed at as
  `http://127.0.0.1:9087` — not `localhost`, which the platform's egress rule for the portal's own
  address denies on every port
- WHEN `POST /v3/clusters/{cluster}/topics/{topic}/records` arrives
- THEN it SHALL accept only a body of `{"value":{"type":"JSON","data":…}}`, answering `400`
  otherwise, and `404` for any cluster but its own
- AND it SHALL answer with Confluent's v3 produce response — `topic_name`, `partition_id`, a
  per-topic `offset`, `timestamp` — and errors as `{ error_code, message }`
- AND it SHALL be strict rather than accepting anything, so a gateway that wrapped a record wrongly
  fails here instead of passing
- AND it SHALL keep the last records per topic in memory only, answering a `GET` on the same path
  that is not part of Confluent's API and SHALL say `simulated: true`; nothing is written to a broker

### Requirement: Approval fans out to five events, once

The platform SHALL emit the five approval events exactly once.

#### Scenario: Access is requested from another application

- GIVEN a consumer application and a publisher application
- WHEN an approval is requested
- THEN five events SHALL be emitted: the approval request to SkoNET against the publisher, a
  "requested" email to the consumer, an "approval needed" email to the publisher, a contacts lookup
  for the consumer, and a metadata lookup for the publisher
- AND each SHALL be idempotent on its own subject, so the same request emitted twice produces
  nothing new

### Requirement: Read integration history scoped to what the caller may see

The platform SHALL read integration history scoped to what the caller may see.

#### Scenario: The history is read

- GIVEN a signed-in user
- WHEN they read integration events
- THEN they SHALL see events for their own applications, or all of them if they are an administrator
- AND naming an application they may not read SHALL be refused
- AND the list SHALL be bounded, newest first

### Requirement: Mark every simulated result, everywhere

The platform SHALL mark every simulated result, everywhere.

#### Scenario: A simulated result is produced

- GIVEN any mocked integration
- WHEN it produces a result
- THEN the result SHALL carry `simulated: true`
- AND every endpoint that returns it SHALL carry the same marker
- AND every screen that renders it SHALL say so, in words
- AND the topbar SHALL carry a standing chip while any surrounding system is simulated

#### Scenario: A simulated action is audited

- GIVEN an audited action carried out through a mocked system
- WHEN the audit row is written
- THEN its detail SHALL record that it was simulated
- AND the reason SHALL be that an audit trail which cannot distinguish a simulated action from a
  real one is an audit trail nobody can use afterwards

### Requirement: A mock is not a fallback

The platform SHALL use mocks only when explicitly selected.

#### Scenario: A real implementation is configured and fails

- GIVEN an integration configured against a real system
- WHEN it fails
- THEN the failure SHALL be reported
- AND the portal SHALL NOT quietly produce a simulated result instead
- AND the reason SHALL be that a simulated result presented as an observation is worse than an error
