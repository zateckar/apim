# control-plane-surface Specification

## Purpose

Define the control plane as the thing that **owns every decision**: the router in front of it, the
durable operations behind it, the reconciler that turns intent into a configuration document, and
the audit, job and retention machinery that keeps all of it accountable. The document it produces
is specified in `data-plane-gateway`; this spec is about how it gets built and who is allowed to
ask for it.

## Requirements

### Requirement: Route with a fixed dispatch order and no middleware chain

There SHALL be one router, and authentication, the CSRF origin check and error shaping SHALL
happen once, in one function, in a fixed order.

#### Scenario: A request is dispatched

- GIVEN any HTTP request
- WHEN it is handled
- THEN the route SHALL be matched by exact segment count with `:name` capture, a `requestId` SHALL
  be minted, and the route's declared authentication mode SHALL be applied
- AND a middleware ordering hazard SHALL NOT exist, because there is no middleware chain

#### Scenario: A route declares its authentication mode

- GIVEN a registered route
- WHEN it is added
- THEN it SHALL declare exactly one of `public`, `session` or `instance`
- AND `session` routes SHALL additionally pass the origin check on mutating methods and the
  forced-password-change gate

#### Scenario: A request names an environment that is not in the chain

- GIVEN an environment name that is not a stage of `PROMOTION_CHAIN`
- WHEN a handler reads it
- THEN it SHALL be refused by one check with one message naming the chain
- AND the status SHALL be `404` when the name is a segment of the address, because the thing
  addressed does not exist, and `400` when it is a field or query parameter of the request

### Requirement: Every business change is a durable operation

Publishing, configuring, promoting and subscribing SHALL be recorded as `operation` rows and
carried out by a runner, not inside the request.

#### Scenario: A command is accepted

- GIVEN a valid publish, configure or promote request
- WHEN it is accepted
- THEN an `operation` row SHALL be inserted with `state = "queued"`, its application, actor, kind,
  resource, environment and an input snapshot
- AND the response SHALL be `202` carrying `{ id, applicationId, resourceId, environment, kind,
  state }`
- AND one audit row SHALL be written naming the action, the resource and the operation id

#### Scenario: An operation moves through its states

- GIVEN a queued operation
- WHEN the runner processes it
- THEN it SHALL move `queued → applying → waiting-for-gateways → complete`
- AND `waiting-for-gateways` SHALL end only when every gateway the operation changed has acknowledged
  the current configuration: the ones its API was on before and the ones it is on
- AND on completion an `operation.complete` notification SHALL be emitted naming the kind and the
  environment

#### Scenario: A replica is counted towards the fleet's acknowledgement

- GIVEN an environment whose registered replicas have not all acknowledged the current document
- WHEN convergence is evaluated
- THEN a replica that has **never** been seen SHALL NOT count — its token was minted and nothing has
  used it, so it serves nobody, and what it fetches first is the current document
- AND a publish SHALL still wait for a gateway none of whose replicas has ever been seen, because
  each gateway it is on needs a replica that has reported within `INSTANCE_STALE_AFTER_SEC`
- AND a replica seen within `INSTANCE_ABANDONED_AFTER_SEC` SHALL count, and hold the operation
  pending even while it reads as offline by `INSTANCE_STALE_AFTER_SEC` — reporting complete for a
  gateway nobody has heard from would tell a consumer an API is live that one gateway answers `404`
  for, and a rolling restart passes through this window
- AND a replica silent for longer than `INSTANCE_ABANDONED_AFTER_SEC` SHALL NOT count — it is gone
  rather than restarting, it is serving nobody, and it will fetch the current document if it ever
  returns
- AND a replica whose gateway has since been deleted SHALL NOT count, there being no document this
  environment still builds for it
- AND an environment with no counting replica at all SHALL NOT be treated as converged, because
  that is an environment nobody is serving rather than one that agrees
- AND the reason SHALL be that `waiting-for-gateways`, a subscription's `activating` and a
  withdrawn subscription's `revoking` all end here and none of them has a timeout: a container
  replaced during a redeploy left a row with `revoked_at IS NULL` whose `last_seen_at` never
  advanced, and every one of those three states then waited on it until an administrator revoked
  the dead token by hand

#### Scenario: One gateway of an environment stays away

- GIVEN an environment with two gateways, of which one has reported nothing for as long as it takes
- WHEN convergence is evaluated
- THEN an operation SHALL complete once the gateways it changed have acknowledged, whatever the other
  one does, and SHALL wait where the other one is among them
- AND an `activating` subscription SHALL become `active` once every gateway an API of its product is on
  has acknowledged
- AND a `revoking` subscription SHALL wait for every gateway of the environment, because one that is cut
  off from the portal keeps serving the configuration it has, the withdrawn key included
- AND taking its replicas' tokens back, moving its APIs and removing the gateway SHALL release all that
  waits for it
- AND the reason SHALL be that one gateway kept from the portal by a firewall held every publish and
  subscription of its environment, on gateways that were all well (2026-12-27)

#### Scenario: A withdrawal supersedes work

- WHEN a withdrawal or resource deletion supersedes unfinished operations
- THEN the runner SHALL neither retry them nor report successful convergence for them
- AND completed operations SHALL retain their original result

#### Scenario: A command is repeated

- GIVEN a command carrying an `Idempotency-Key`
- WHEN the same key is presented again with the **same** request digest
- THEN the original operation SHALL be returned with `202`, and nothing new SHALL be queued
- AND an identical concurrent submission SHALL recheck that key inside the write transaction before evaluating a now-stale ETag or preview
- AND WHEN the same key is presented with a **different** request digest
- THEN it SHALL be refused with `409` saying the key was already used for a different command

#### Scenario: The portal sends a failed command again

- GIVEN a command the portal sent that failed or whose answer was lost
- WHEN the same command is sent again
- THEN the portal SHALL send it with the same key, until it succeeds
- AND a changed command to the same address SHALL have a new key, and the portal SHALL keep only the last
  unsuccessful command for each address

#### Scenario: A command omits the idempotency key

- GIVEN a publish, configure, promote or subscribe request with no `Idempotency-Key` header, or one
  longer than 160 characters
- WHEN it is dispatched
- THEN it SHALL be refused with `400` naming the header and the limit

#### Scenario: A part of an API is edited while a whole change to it is pending

- GIVEN an operation for an API and environment that is `queued`, `retrying` or `blocked`
- WHEN one of its policy units is set, removed or copied in from another environment, its backend or
  route is set, or a revision is released, in that environment
- THEN it SHALL be refused with `409`, `code: "operation_pending"` and the operation's id, checked
  beside the write
- AND the reason SHALL be that the pending operation carries a copy taken when it was submitted and
  replaces every row with it, so the edit would be answered `200` and then undone

#### Scenario: A pending operation is cancelled

- GIVEN an operation that is `queued`, `retrying` or `blocked`
- WHEN a member of its application or an administrator calls `POST /api/operations/:id/cancel`
- THEN it SHALL become `superseded`, with who cancelled it as its error, and SHALL NOT be retried
- AND unapplied promotions captured from it SHALL be cancelled with it, since they wait for a
  completion that cannot come, and the answer SHALL name every operation cancelled
- AND unapplied later operations for the same API and environment SHALL be cancelled with it, because
  each started from the pending snapshot and would apply the cancelled change
- AND a configure still being validated when the change it started from is cancelled SHALL be refused
  with `409`
- AND an operation already applied, complete or superseded SHALL be refused with `409`
- AND it SHALL be audited

#### Scenario: Two operations queue for the same resource in the same environment

- GIVEN an earlier operation for the same resource and environment that is neither `complete` nor
  `superseded`
- WHEN the runner reaches the later one
- THEN the later one SHALL wait
- AND ordering SHALL be by insertion, so a promotion cannot overtake the publish it depends on
- AND rows waiting for an earlier command or source SHALL NOT consume the batch limit and prevent unrelated ready operations from advancing

#### Scenario: A promotion waits for its source

- GIVEN an operation whose snapshot names a `sourceOperationId`
- WHEN the runner reaches it
- THEN it SHALL proceed only once that source operation is `complete`
- AND GIVEN a snapshot that names only a `sourceEnvironment`, it SHALL proceed only once that
  environment's fleet has applied its current configuration

#### Scenario: The environment cannot take the change

- GIVEN a chosen gateway does not exist in the target environment
- WHEN the runner resolves the snapshot's gateway names
- THEN the operation SHALL fail naming the environment and every missing gateway
- AND GIVEN the environment has no gateway at all, or **any** chosen gateway is paused
- THEN the operation SHALL be held with "deployment will resume automatically"
- AND the reason SHALL be that deploying to the half that is running would leave the API answering
  in one locality and not the other, which is the one state "published on both" must never quietly
  mean

#### Scenario: Gateways are resolved by name, late

- GIVEN a snapshot carrying gateway **names** rather than target ids
- WHEN the runner acts
- THEN the names SHALL be resolved against the environment at execution time, not at request time
- AND the reason SHALL be that a snapshot travels along the promotion chain, "published on
  `managed` and `onprem`" has to still mean something in the next environment, and a gateway could
  have been removed while the operation sat in the queue
- AND an absent gateway list SHALL mean every gateway the environment has today

### Requirement: Report whether the fleet has applied the current configuration

The platform SHALL report whether the fleet has applied the current configuration.

#### Scenario: An environment's convergence is evaluated

- GIVEN an environment with gateways and unrevoked instances
- WHEN convergence is computed
- THEN it SHALL be true only when the built configuration has no errors, at least one instance
  has reported, and every counted unrevoked replica has reported the digest of its own gateway and
  no `activationBlocked`
- AND never-seen tokens and instances beyond `INSTANCE_ABANDONED_AFTER_SEC` SHALL NOT be in the
  counted set, while each active or retiring placement SHALL require a replica seen within
  `INSTANCE_STALE_AFTER_SEC`
- AND the digest and the block SHALL be asked separately: a replica holding the digest while it
  reports a block (a partial snapshot, `/readyz` answering 503) has been handed the change, but has
  not applied it, and an operation or subscription waiting on the fleet SHALL NOT complete on it
  (review 2026-12-11 §Q1)
- AND each instance SHALL be compared against its own gateway's document rather than the union,
  because two gateways in one environment serve different subsets and comparing both to the union
  would say "behind" forever
- AND this SHALL hold for an environment's only gateway too, whose document differs from the
  environment-wide one as soon as it carries a gateway-scope setting

### Requirement: Run background work as durable jobs with a lease

Long-running work SHALL happen in a job table, retried with backoff, never inside a request.

#### Scenario: A job is enqueued with a key

- GIVEN a job enqueued with an idempotency key that already exists
- WHEN it is enqueued
- THEN the existing job's id SHALL be returned and no second row created

#### Scenario: Two runners reach the same target

- GIVEN a reconcile job for a target
- WHEN a runner takes it
- THEN it SHALL acquire a 30-second lease on that target inside a transaction, as a holder that
  names its own process
- AND a runner that finds a live lease held by somebody else SHALL fail rather than proceed, and be
  retried
- AND the lease SHALL be released in a `finally`, whatever the outcome, and only if it is still
  the runner's own

#### Scenario: A job other than a reconcile fails repeatedly

- GIVEN a job that is not a reconcile, and throws
- WHEN it has been attempted `MAX_ATTEMPTS` (3) times
- THEN it SHALL stop being retried and its failure SHALL be readable at `GET /api/jobs/:id`
- AND that read SHALL be an administrator's. The row is the queue's machinery (payload, attempts,
  the last error verbatim), and an owner follows their own work on the operation, which is
  owner-scoped

#### Scenario: A reconcile fails repeatedly

- GIVEN a reconcile job that throws — a paused gateway, a missing route, a live lease
- WHEN it is retried
- THEN it SHALL be retried with backoff capped at five minutes until it applies, however many
  attempts that takes
- AND the reason SHALL be that giving up would abandon desired state and hand a technical retry
  back to the publisher, while every one of these conditions clears
- AND from its `MAX_ATTEMPTS`th attempt on it SHALL be shown to administrators as attention, with
  the reason it last gave and that it will keep trying, because a job that never fails is otherwise
  a job nobody sees stuck

#### Scenario: A reconcile has nothing left to do, or can never succeed

- GIVEN a reconcile job whose release no longer exists, because its API was deleted
- WHEN it runs
- THEN it SHALL finish with nothing applied rather than throw
- AND GIVEN a reconcile job whose gateway no longer exists and that does not say which environment
  it was for, it SHALL fail at once, because no retry can succeed

#### Scenario: A release is applied onto more than one gateway

- GIVEN a release whose API is bound to several gateways in its environment
- WHEN any of them is paused
- THEN the release SHALL be held, naming every paused gateway, and SHALL write nothing to any of them
- AND a withdrawal, which removes the API from every gateway in the environment, SHALL be held while
  any gateway there is paused
- AND the job's gateway SHALL be a handle only: its scope SHALL be the environment, carried on the
  job, so deleting the handle while the job waits SHALL not strand it
- AND the reason SHALL be the operation spine's: deploying to the half that is running would leave
  the API answering in one locality and not the other

#### Scenario: Work is kicked and swept

- GIVEN a release
- WHEN it is created
- THEN the runner SHALL be kicked immediately, and a short interval sweep SHALL also run
- AND the design SHALL be event-driven first, sweep second

### Requirement: Build one complete configuration document per environment

The document SHALL be derived from the database, never assembled incrementally on the wire.

#### Scenario: A document is built

- GIVEN an environment
- WHEN its configuration is built
- THEN the result SHALL carry the document's fields at the top level, plus `digest` and
  `generatedAt`
- AND the digest SHALL be a canonical hash, so an unchanged estate produces an unchanged digest
- AND when an environment holds several gateways, a per-gateway document SHALL be built, because
  each gateway serves a different subset

#### Scenario: A route's effective policy is invalid

- GIVEN a route whose merged global-plus-local policy document does not validate
- WHEN the document is built
- THEN that route SHALL be **omitted** and an entry added to `errors[]` naming the resource and the
  reason
- AND the reason SHALL be that an API that does not answer is visible, and an API answering under a
  document nobody validated is not

#### Scenario: A route names a reference nothing answers to

- GIVEN a route whose policy names a `credentialRef`, `schemeRef`, `issuerRef` or `tokenProviderRef`
  that resolves to neither an application's own credential nor an entry in `INTEGRATIONS_FILE`
- WHEN the document is built
- THEN the reference SHALL be left out of `references`, because the gateway refusing a reference it
  cannot resolve is the correct behaviour
- AND an entry SHALL be added to `errors[]` naming the resource, the reference and the environment
- AND the route SHALL still be served, unlike the invalid-document case above, because the data
  plane's own 503 already names the reference to the caller
- AND the reason SHALL be the same one: a route answering 503 to every request because a credential
  is absent is not visible, and the case this exists for is a promotion — credentials are per
  environment and a promotion carries policy but not secrets, so a `backendAuth` that works in one
  stage arrives in the next naming a credential nobody has created there
- AND a reference SHALL resolve by its own shape with no fallback between the two sources, so an
  `app:<application>:<name>` that resolves to nothing SHALL be reported rather than falling through
  to an administrator's entry of the same name

#### Scenario: A disabled policy unit is carried

- GIVEN a document whose reserved `disabled` key names units it also carries
- WHEN the configuration is built
- THEN those units SHALL be subtracted before the document is rendered
- AND no gateway SHALL have to know the concept exists

#### Scenario: Secrets are projected, not copied

- GIVEN subscriptions and registered references
- WHEN the document is built
- THEN subscription keys SHALL travel as sha256 hashes only
- AND a shared secret the gateway only has to **check** SHALL travel as a hash
- AND only a secret the gateway must **present** to a backend SHALL travel in plaintext
- AND only the references this environment's routes actually use SHALL be included, so the blast
  radius of the document is the estate that is actually configured

### Requirement: Compile validators onto a separate channel

The platform SHALL compile validators onto a separate channel.

#### Scenario: A definition is imported

- GIVEN a definition with schemas
- WHEN it is normalized
- THEN a compiled validator bundle SHALL be produced, stored as an `artifact`, and referenced from
  the route rather than embedded in the document
- AND the reason SHALL be that schemas reach megabytes and the document is polled every two seconds

#### Scenario: One operation's schema cannot be compiled

- GIVEN a document whose operations share one compiler, and an operation whose schema the compiler
  refuses
- WHEN the remaining operations are compiled
- THEN that operation SHALL be marked `unsupported-schema` with the reason, and the import SHALL
  still succeed, because one unsupported keyword must not block the whole API
- AND every **other** operation reaching the same refused schema SHALL be refused in the same way
- AND the compiler SHALL leave nothing behind under that schema's name, because the placeholder it
  uses to terminate a self-referencing schema accepts anything: memoising it before the schema was
  known to compile reported the second operation as validated while it checked nothing, which is
  worse than the honest downgrade the first one got

#### Scenario: A definition would expand far beyond its size

- GIVEN a definition whose references or groups multiply as they are followed
- WHEN it is compiled
- THEN an operation whose body schema expands to more than `MAX_EXPANDED_SCHEMA` schemas, leads through
  more than `MAX_REF_CHAIN` references, or is nested deeper than `MAX_ARTIFACT_DEPTH` levels of JSON SHALL
  be marked `unsupported-schema`
- AND a WSDL whose types expand to more than `MAX_XSD_NODES` elements and attributes, or are nested that
  deep, SHALL be refused, naming the construct
- AND a schema that contains itself SHALL stay legal
- AND the reason SHALL be that every gateway writes the references out, so two kilobytes of definition
  could ask each of them for gigabytes, and an artifact too deep to read stops a gateway from taking
  the whole document

#### Scenario: A definition carries a regular expression

- GIVEN a `pattern` in a JSON schema or an XSD pattern facet
- WHEN it is compiled
- THEN it SHALL be held to the rule every policy pattern is, because the text it is matched against is
  the caller's

#### Scenario: An instance has not fetched an artifact

- GIVEN a configuration whose routes reference artifacts an instance does not hold
- WHEN the instance receives it
- THEN it SHALL fetch them from `GET /api/gateway/artifacts/:digest` before activating
- AND it SHALL NOT activate a configuration whose artifacts are missing, reporting
  `activationBlocked` instead

#### Scenario: Older revisions wait for their validators

- WHEN revisions without a compiled validator are found
- THEN at most one backfill job SHALL be queued or running, and it SHALL compile a few revisions under the
  configured artifact limit, because it shares the thread that answers gateway polls

### Requirement: Retain telemetry, jobs, revisions and playground history under stated bounds

The platform SHALL retain telemetry, jobs, revisions and playground history under stated bounds.

#### Scenario: Old rows are pruned

- GIVEN the retention job runs
- WHEN it prunes
- THEN telemetry older than `TELEMETRY_RETENTION_HOURS` and jobs older than `JOB_RETENTION_HOURS`
  SHALL be removed
- AND playground history SHALL be bounded per resource by `PLAYGROUND_HISTORY_PER_RESOURCE` and by
  `PLAYGROUND_HISTORY_RETENTION_DAYS`
- AND a quota counter SHALL be removed once its window closed more than an hour ago and it has not
  been written for an hour, because a closed window is never counted against again and the poll
  reads the table on every call; the hour is for an instance whose clock is behind

#### Scenario: Revisions are pruned

- GIVEN a resource with more revisions than `REVISION_KEEP_COUNT`
- WHEN retention runs
- THEN the newest `REVISION_KEEP_COUNT` SHALL be kept, and anything older than
  `REVISION_KEEP_DAYS` SHALL be eligible
- AND retention SHALL keep the **tighter** of the two bounds
- AND a revision that is currently released anywhere, that is a rollback target, or that a pending
  operation references SHALL never be pruned
- AND "pending" SHALL mean any operation not yet `complete` or `superseded`, because every other
  state is retried and will publish its revision when its turn comes

### Requirement: Never store what can be derived, and never store per-request logs

The platform SHALL never store what can be derived, and never store per-request logs.

#### Scenario: A request log is asked for

- GIVEN a caller opens the Logs tab
- WHEN the control plane serves it
- THEN the lines SHALL come from the configured log provider
- AND the control plane SHALL NOT hold a per-request log table of its own

### Requirement: Expose operations and audit as first-class reading

The platform SHALL expose operations and audit as first-class reading.

#### Scenario: A user watches what they started

- GIVEN a user who queued an operation
- WHEN they open Activity, or call `GET /api/operations`
- THEN they SHALL see its kind, resource, environment, state, attempts, error and result
- AND `GET /api/operations/:id` SHALL return the same shape for one operation

#### Scenario: A reader expands a change

- WHEN the operation owner or administrator reads `GET /api/operations/:id/timeline`
- THEN the timeline SHALL correlate recorded command and release times, related jobs, notification and external event outcomes by identity
- AND only administrators SHALL receive matching audit entries
- AND the current per-gateway convergence summary SHALL be separate from historical events
- AND the latest 50 rows per related source SHALL omit payloads and audit details

#### Scenario: An administrator reads the audit log

- GIVEN an administrator
- WHEN they call `GET /api/audit`
- THEN they SHALL see who changed what, when, and what happened as a result
- AND the log SHALL be readable by administrators only
- AND it SHALL be paged with `?limit=` (1 to 500, default 100) and `?cursor=`, returning `nextCursor`
  or `null` on the last page, and filtered with `action`, `actor`, `subject`, `q`, `from` and `to`
  as `platform-administration` describes
- AND `GET /api/audit/export` SHALL return the same filter as `text/csv`, refused above 5000 events
- AND each row SHALL carry `actorName`, the principal's display name or the stored id when nobody by
  that id exists, and `subjectName`, the name of a `resource:`, `application:`, `product:` or
  `user:` subject that still exists, or `null` — resolved in one query per kind for the page

### Requirement: Require gateway coverage before convergence

Each required target SHALL have a fresh, unblocked replica serving its current digest before convergence, and the existing guards on counted replicas SHALL still hold.

#### Scenario: Require gateway coverage before convergence

- WHEN a release is active or a placement has just been removed
- THEN each required target SHALL have a fresh, unblocked replica serving its current digest before convergence, and the existing guards on counted replicas SHALL still hold

#### Scenario: An abandoned replica was the only one at a removed target

- WHEN a placement disappears before its gateway has confirmed the change
- THEN the removal SHALL survive process restart until the environment converges or the target is explicitly deleted
- AND an unused target without a removal marker SHALL NOT require a new replica

### Requirement: Preserve exact revision source while reducing storage

The control plane SHALL preserve source bytes on import, correction, export and clone.

#### Scenario: A large definition repeats content

- WHEN a source between 1,024 UTF-8 bytes and 128 MiB inclusive compresses below 90 percent of its original size
- THEN the original column SHALL store gzip bytes and readers SHALL support both binary and legacy text
- AND the decoded normalized model and operation index, logical digest and retention protections SHALL be unchanged
- AND orphan artifact cleanup SHALL run even when no revision is pruned and SHALL commit with its audit event

### Requirement: Enforce storage invariants and decode compact revisions

The control plane SHALL validate ownership, placement and storage domains and read both compressed and legacy payloads.

#### Scenario: Enforce storage invariants and decode compact revisions

- WHEN the writer upgrades an existing store
- THEN it SHALL reject conflicting identities, ownership, placements, lifecycle domains and malformed policy or counter rows without committing the migration
- AND compact and legacy revisions SHALL produce the same model, operation index, export, digest and uncompressed UTF-8 byte count
- AND the same gzip threshold SHALL apply independently to the normalized model and operation index on ingest and correction, with literal TEXT fallback and a decoded limit of 128 MiB per binary field
- AND each retention pass SHALL compact at most 128 unpruned legacy rows and stop after crossing 4 MiB of decoded data, preserving tombstones and distinguishing empty indexes from missing indexes

### Requirement: Check the recovery budget on publication

Publication SHALL check the canonical UTF-8 bytes of the complete selected target document against 512 MiB in the release transaction. Management descriptions SHALL remain searchable.

#### Scenario: Check the recovery budget on publication

- WHEN a release is about to become current
- THEN the writer SHALL reject a selected target above the full document limit even if a small delta could deliver the edit, and SHALL omit descriptive operation summaries from gateway bindings

### Requirement: Record usage before acknowledging gateway windows

The service SHALL persist the latest qualifying gateway minute independently of short-lived rollups.

#### Scenario: A replica reports calls through the existing poll

- WHEN the control plane processes the report
- THEN the authenticated target and environment SHALL constrain attribution before a response acknowledges the windows
- AND the heartbeat and usage evidence SHALL commit together
- AND an incompatible report, missing telemetry, dropped counts, a process restart or a gap beyond the freshness limit SHALL pause accrual without discarding verified time. The service SHALL enforce only after the active digest matches the current projection and closed minutes are drained
