# leanix-integration Specification

## Purpose

Define LeanIX as the source of an application's **business metadata** — its LeanIX id, its
description and its owner contact. LeanIX owns those values; this portal only quotes them.
`LEANIX_PROVIDER` picks a simulated implementation (`mock`, the default) or the real pathfinder API
(`leanix`), the one the predecessor portal read. Reads only: the CMDB relation writes that portal
ported and never wired are not part of this capability.

## Requirements

### Requirement: Quote LeanIX, never copy it

The platform SHALL quote LeanIX, never copy it.

#### Scenario: An application's metadata is read

- GIVEN an application
- WHEN its business metadata is needed
- THEN it SHALL be read from the delivered LeanIX outbox event, not from a table of its own
- AND the reason SHALL be that LeanIX owns these values and a second copy would be a second thing to
  keep in step

#### Scenario: The lookup has not answered yet

- GIVEN an application LeanIX has not been asked about, or one whose result cannot be parsed
- WHEN the metadata is read
- THEN there SHALL simply be no entry
- AND every screen showing the id SHALL degrade to showing nothing
- AND the id SHALL be a convenience for a human eye, never something a decision rests on

### Requirement: Ask once, per application

The platform SHALL ask once, per application.

#### Scenario: The estate is started

- GIVEN the control plane booting
- WHEN it initialises
- THEN a metadata lookup SHALL be emitted for every application

#### Scenario: An application is created

- GIVEN a new application
- WHEN it is created
- THEN a metadata lookup SHALL be emitted for it

#### Scenario: The lookup is emitted repeatedly

- GIVEN an application that has already been looked up
- WHEN a lookup is emitted again
- THEN the existing outbox event SHALL be returned and no second one created
- AND the outbox SHALL retry the transport on its own if the lookup failed

#### Scenario: An approval is raised

- GIVEN an approval request against a publisher
- WHEN it is emitted
- THEN a metadata lookup for the publisher SHALL be emitted alongside it, idempotently

### Requirement: Show the LeanIX id where it identifies an application

The platform SHALL show the LeanIX id where it identifies an application.

#### Scenario: An application card renders in the picker

- GIVEN an application with a known LeanIX id
- WHEN the card renders
- THEN the application's name SHALL be the primary line and the LeanIX id a monospace subline in
  the picker's open menu; the closed trigger SHALL show the name alone
- AND an application without one SHALL render its name alone, with no placeholder

#### Scenario: An application's page renders

- GIVEN an application
- WHEN its page renders
- THEN the LeanIX description and owner contact SHALL be shown when they are known
- AND they SHALL be marked as coming from LeanIX rather than presented as the portal's own fields
- AND they SHALL be read-only here, because this portal does not own them

### Requirement: Read the real pathfinder API when it is configured

The platform SHALL read the real pathfinder API when it is configured.

#### Scenario: The provider is `leanix`

- GIVEN `LEANIX_PROVIDER=leanix`, `LEANIX_URL` (the pathfinder base, e.g.
  `<gateway>/portfolio/leanix-pathfinder/v5/`) and `LEANIX_SUBSCRIPTION_KEY`
- WHEN the control plane starts
- THEN a missing URL or key SHALL fail startup naming the variable, and `LEANIX_URL` SHALL be
  checked against the denied ranges like `ELK_URL`
- AND `LEANIX_CLIENT_CERT_FILE` with `LEANIX_CLIENT_KEY_FILE` (PEM), and `LEANIX_CA_FILE`, SHALL be
  presented when set, read per call so a renewed certificate is the next call's, because the
  estate's gateway answers `403` to a key without its client certificate

#### Scenario: An application is looked up

- GIVEN a queued `leanix` outbox event and the real provider
- WHEN the job loop delivers it
- THEN the simulation SHALL leave it alone, and the real lookup SHALL deliver it, one pass at a time
- AND the lookup SHALL `GET <base>suggestions?perType=true&q=<application name>`, take the
  `Application` group, and accept only a suggestion whose display name equals the application's
  name case-insensitively — a near match would quote another team's id
- AND it SHALL then `POST <base>graphql` reading `factSheet(id)` for its `displayName`,
  `description` and `leanixId.externalId`, with the id passed as a GraphQL variable and never
  written into the query text
- AND every call SHALL send `LEANIX_SUBSCRIPTION_KEY` under `LEANIX_SUBSCRIPTION_KEY_HEADER`
  (`Ocp-Apim-Subscription-Key` by default) and be bounded by `LEANIX_TIMEOUT_MS` (15000)
- AND the result SHALL carry `simulated: false`, and the owner contact SHALL be `null`, because the
  field LeanIX keeps it in has not been confirmed and a guess would be quoted as fact

#### Scenario: Nothing in LeanIX has the application's name

- GIVEN no exact match
- WHEN the lookup completes
- THEN the event SHALL be delivered with no id, which every screen renders as the name alone

#### Scenario: LeanIX refuses or does not answer

- GIVEN a `401` or `403` from the gateway, a timeout, or an unreachable host
- WHEN a lookup runs
- THEN the event SHALL be retried on the outbox's schedule with the reason kept as its result
- AND a `401`/`403` SHALL be reported as `502`, because it is the portal's key or certificate being
  refused, never the signed-in user
- AND the Health screen's LeanIX row SHALL be a real probe — one Application suggestions read —
  rather than the simulated row

### Requirement: Mark every simulated LeanIX result as simulated

The platform SHALL mark every simulated LeanIX result as simulated.

#### Scenario: A metadata result is produced

- GIVEN the mocked LeanIX implementation (`LEANIX_PROVIDER=mock`)
- WHEN it answers
- THEN the result SHALL carry `simulated: true` and derive its values from the application's own
  name and id
- AND every screen that shows them SHALL say they are simulated

### Requirement: LeanIX is never on the path of a decision

The platform SHALL keep LeanIX outside the decision path.

#### Scenario: LeanIX is unavailable

- GIVEN a failing LeanIX lookup
- WHEN a publish, a subscription, an approval or a promotion is attempted
- THEN none of them SHALL be blocked
- AND the only consequence SHALL be that a screen shows an application's name without its business
  metadata
