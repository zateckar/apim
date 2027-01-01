# api-versioning-and-stage Specification

## Purpose

Define versions, revisions, releases and promotion along the chain. Two tiers: **the contract is
promoted, everything else is edited in place**. The data plane never learns that environments have
an order. See *Release States* in `openspec/project.md`.

## Requirements

### Requirement: Copy catalog metadata from the version selected in the workspace

The platform SHALL copy catalog metadata from the version selected in the workspace.

#### Scenario: An owner publishes another version through the portal

- GIVEN a saved source version, including one older than the latest
- WHEN New version calls `POST /api/publish` with its `sourceResourceId`
- THEN the control plane SHALL copy the source summary, description, tags, documentation link and icon
  in the publish transaction, whether the definition is copied or imported
- AND the saved values, including nulls, SHALL take precedence over draft metadata
- AND a missing source or a different application, name or resource kind SHALL fail without creating
  a resource, product or operation
- AND without a source reference ordinary publication SHALL continue to use its own metadata

### Requirement: Use the saved source for a new version

The platform SHALL use the saved source for a new version.

#### Scenario: The owner opens New version

- GIVEN a workspace holding edits
- WHEN the owner opens New version
- THEN the clone SHALL use the saved definition and settings and name the tabs whose edits are excluded
- AND Revision history SHALL label gateway operation counts separately from contract items in a comparison and offer to load older pages while a cursor exists
- AND A page boundary SHALL NOT be described as the first revision until history is exhausted.

### Requirement: Keep version and revision previews attached to the chosen source

The platform SHALL keep version and revision previews attached to the chosen source.

#### Scenario: A new version is published from the workspace

- GIVEN an API bound to a subset of gateways
- WHEN its new-version dialog publishes
- THEN it SHALL carry the saved gateway selection into the new resource
- AND the dialog SHALL explain that access follows the selected product's subscriptions — as a
  warning when both versions would share one product, so one key opens both, and as a plain
  sentence otherwise
- AND it SHALL offer **Cancel**, and say beside the disabled publish control when the application has
  no active product to put the version in

#### Scenario: A different revision is selected

- GIVEN an open comparison or rollback preview
- WHEN another revision is selected
- THEN the preview SHALL be reset for that revision
- AND a rollback confirmation SHALL NOT reuse the previous revision's plan

#### Scenario: Promotion is opened with an unsaved draft

- GIVEN the workspace's promotion dialog
- WHEN it explains what will be promoted
- THEN it SHALL say that the saved definition and settings are what is copied, and that backends
  already set in the target are kept
- AND when the workspace holds unsaved edits it SHALL warn that they are not promoted, naming the
  tabs that hold them, rather than a general reminder shown whether or not there is anything to save
- AND it SHALL offer **Cancel** beside **Promote**, and a successful promotion SHALL switch to the
  target environment through the unsaved-edits question, never around it

### Requirement: Two versions of an API are two resources

The platform SHALL represent distinct API versions as separate resources.

#### Scenario: A new version is created

- GIVEN an existing API
- WHEN a new version is created
- THEN a **new resource** SHALL be created carrying the same name and a different `apiVersion`
- AND both SHALL be able to answer at once, because the version is a segment of the published
  address
- AND the new version SHALL open in its own workspace after creation

#### Scenario: The next version is suggested

- GIVEN a current version
- WHEN the new-version dialog opens
- THEN the next version SHALL be suggested, and the form pre-filled from the current API
- AND the suggestion SHALL be editable, and validated against `API_VERSION_PATTERN`

#### Scenario: The new version's address is shown

- GIVEN the new-version dialog
- WHEN the identifier changes
- THEN the published path SHALL be re-derived from the API's catalog location and that identifier,
  and shown **read-only**
- AND it SHALL NOT be an editable field, because a path somebody may type freely is a path that
  can contradict the catalog it is derived from — the same rule that keeps the public path out of
  the workspace's editable fields
- AND it SHALL still be shown rather than dropped, because the dialog promises that the current
  version keeps serving on its own path and this is the claim that makes that checkable

#### Scenario: The identifier is one the API already has

- GIVEN the new-version dialog
- WHEN an identifier matching an existing version is typed
- THEN the dialog SHALL refuse it **before** the request, with the publish control disabled and the
  reason rendered beside the field rather than in that control's tooltip
- AND the comparison SHALL be case-insensitive, because the version is a segment of the published
  address and two that differ only by case are one version to anybody reading it
- AND the reason SHALL name the version already there and list the ones the API has, so a free
  identifier can be chosen without leaving the dialog
- AND the control plane SHALL refuse it too — the browser check keeps the reader in the dialog they
  can fix it in, and is not what makes the rule

#### Scenario: A new version's definition is chosen

- GIVEN the new-version dialog
- WHEN the source is chosen
- THEN it SHALL default to the saved definition and allow an optional replacement file
- AND it SHALL reject an empty file before publishing and preserve WSDL as text
- AND the new resource SHALL carry the current one's summary, description, tags, documentation link
  and icon across

### Requirement: A revision is immutable; a release points at one

The platform SHALL point releases at immutable revisions.

#### Scenario: A definition changes

- GIVEN an edited definition or an edited set of properties
- WHEN it is saved
- THEN a new `revision` SHALL be written with the next `rev`
- AND nothing SHALL be served differently until that revision is released

#### Scenario: A revision is listed

- GIVEN a resource
- WHEN its revisions are listed
- THEN each SHALL show its number, when it was written, by whom, and — per environment — whether it
  is live, was live, or has never been released there
- AND a structural diff against the previous revision SHALL be available
- AND a comparison or rollback that cannot be offered SHALL be shown disabled with its reason drawn
  beside it — the revision was pruned, it is the first, the one before it was pruned, the reader may
  not change this API, it is already live here, it was never released here — rather than in a
  tooltip
- AND an API with no revision yet SHALL offer the way to the definition as its empty state's action

#### Scenario: The newest revision is corrected

- GIVEN the revisions panel's correction form, which replaces the definition of a revision that has
  never been released, keeping its number
- WHEN a definition has been pasted into it
- THEN leaving the workspace SHALL ask first, because the pasted document is an unsaved edit
- AND its submit control SHALL say why it is disabled while nothing has been pasted
- AND what it sends SHALL name the digest of the definition it replaces, as the control plane requires: without it every
  correction made on the screen was refused with `428`, while the same through the API went well
- AND a correction that somebody else's overtook SHALL be refused with the reason drawn in the form
- AND when every revision has been released the form SHALL be absent, because there is nothing it could
  correct (ui-review D21); a reader who may not change the API SHALL still see it with the reason

#### Scenario: A revision freezes when its publishing is accepted

- GIVEN a revision
- WHEN a release of it is confirmed, or an operation that will publish it is queued
- THEN it SHALL be frozen at that moment, not when the release or operation is later applied
- AND a correction of a frozen revision SHALL be refused with `409`, saying where it was released
  or that it is queued for publishing, and offering a new revision instead
- AND the reason SHALL be that what somebody confirmed is what gets published: a correction landing
  while the work waits its turn would otherwise ship a definition nobody confirmed

#### Scenario: A revision is released while a correction of it is in flight

- GIVEN a correction that has passed its checks and is still reading its body or fetching its
  `specUrl`
- WHEN the revision is released, queued for publishing, pruned or corrected by someone else in the
  meantime
- THEN the correction SHALL write nothing and answer `409`, naming what happened
- AND the reason SHALL be that the config build reads a released revision's definition on every
  poll, so a correction written after the release would be served under the same `rev` with no
  release at all (`formal/Formal/Revision.lean`)

### Requirement: Promote only along the chain, and only what has already reached the fleet

The platform SHALL promote only along the chain, and only what has already reached the fleet.

#### Scenario: A promotion is planned

- GIVEN a revision and a target environment
- WHEN the plan is computed
- THEN it SHALL be permitted if the target is the first link of the chain, or if the revision has
  **at some point** reached the predecessor
- AND "at some point" rather than "currently" SHALL be what makes rollback work
- AND reaching the fleet SHALL be read from `release.state` being `converged`, `superseded` or
  `withdrawn`, which a database trigger makes sufficient

#### Scenario: The chain is not satisfied

- GIVEN a revision that has not reached the predecessor
- WHEN the plan is computed
- THEN a `chain` blocker SHALL be produced naming the predecessor, the target, the whole chain, and
  the furthest point the revision has reached so far — or "nowhere"

#### Scenario: The target lacks what only it can supply

- GIVEN a target environment with no route, no backend binding or no gateway
- WHEN the plan is computed
- THEN a `no-route`, `no-binding` or `no-target` blocker SHALL be produced, each naming the
  environment
- AND route and binding SHALL **not** be seeded from the predecessor
- AND the reason SHALL be that they are in the edited-in-place tier, and a TEST backend guessed from
  DEV is exactly the mistake that tier prevents

### Requirement: Merge policy per unit on promotion, by where each target unit came from

The merger SHALL treat units configured, edited or copied on the target as `local` and unchanged
units carried by promotion as `seeded`. The release plan
(`POST /api/resources/:id/releases`), the operation spine's promotion (`POST /api/resources/:id/promote`)
and the promotion preview all compute it with one function (`mergePromotedPolicy`).

#### Scenario: The predecessor carries a unit the target does not

- GIVEN a unit present in the source environment and absent in the target
- WHEN a promotion is planned
- THEN it SHALL be listed under **create**, with the source environment named, and written `seeded`

#### Scenario: A carried unit has changed upstream

- GIVEN a unit present in both, `seeded` in the target, with a different value in the source
- WHEN a promotion is planned
- THEN it SHALL be listed under **update** and take the source's value
- AND the reason SHALL be that a carried unit is the predecessor's decision, and a promotion that
  never carried a changed value would leave production on whatever the first promotion brought

#### Scenario: A unit was set on the target stage

- GIVEN a unit `local` in the target, whether or not the source has it
- WHEN a promotion is planned
- THEN it SHALL be listed under **keep** (the source has it) or **localOnly** (it does not), and its
  value SHALL NOT change
- AND a promotion SHALL never overwrite or remove a unit set on the stage it promotes into

#### Scenario: A carried unit was dropped upstream

- GIVEN a unit `seeded` in the target and absent in the source
- WHEN a promotion is planned
- THEN it SHALL be listed under **remove** and deleted when the promotion is applied
- AND the reason SHALL be that nobody chose it on that stage; it was there only because a promotion
  brought it, and the plan and the preview both list the removal before anything is confirmed
- AND the write SHALL be guarded on `origin = 'seeded'`, so a unit set on the stage in the meantime
  is never deleted by it

#### Scenario: A carried unit is saved back unchanged

- GIVEN a `seeded` unit in a stage
- WHEN the stage is configured and the unit is written back with the same value
- THEN it SHALL stay `seeded`, keeping the stage it was carried from
- AND only a unit whose value the configure changes SHALL become `local`
- AND the reason SHALL be that otherwise the first save of a stage's policy would make every unit its
  own, and nothing would follow its predecessor again

#### Scenario: A unit removed on the target stage itself

- GIVEN a carried unit that was deleted on the target stage while the source still has it
- WHEN the next promotion is planned
- THEN it SHALL be listed under **create** again, because no record of the deletion is kept
- AND the preview SHALL list it as added, so the publisher sees it before confirming

#### Scenario: The destination has a stricter NGINX limit

- GIVEN the merged policy with destination-local units preserved
- WHEN planning a release against its bound gateways or all destination gateways if unbound
- THEN an incompatible policy SHALL produce an `invalid-merge` blocker as defined in api-policy-controls
- AND confirmation, immediate and scheduled promotion SHALL enforce the destination limits
- AND a failed recheck during activation SHALL leave the prior release and placements intact

#### Scenario: The merge would be invalid

- GIVEN a merged document that fails validation for the resource's kind
- WHEN the plan is computed
- THEN an `invalid-merge` blocker SHALL be produced, quoting the validation errors

#### Scenario: The plan judges the document the gateway will be given

- GIVEN a carried unit that is valid only with one the destination stage sets by a global rule — a
  rate limit counted by a subscription key
- WHEN the plan is computed
- THEN the judged document SHALL be the destination's effective document: the carried units resolved
  under its global rules and the platform's units, as a configuration build assembles it
- AND the plan SHALL NOT be blocked for a rule the gateway will satisfy from a global rule
- AND the reason SHALL be that a plan which judged only the rows refused a release the gateway would
  serve, and the refusal named nothing the publisher could change (review 2026-12-11 §P3)

#### Scenario: A global rule of the destination decides a carried unit

- GIVEN a carried unit that a global rule of the destination outranks
- WHEN the promotion is previewed and confirmed
- THEN the destination's rule SHALL apply there and the promotion SHALL NOT be blocked
- AND the carried unit SHALL be stored and listed in the preview with the rule that decides it
- AND the source stage's global rules and exceptions SHALL NOT be carried

#### Scenario: The merged document has no authentication

- GIVEN a merged document with no `auth.subscriptionKey` in its effective form
- WHEN the plan is computed
- THEN a warning SHALL say this route is open to anyone who can reach the gateway
- AND a key a global rule of the destination supplies SHALL count as present, so no warning is raised for it
- AND it SHALL be a warning, not a blocker, because an intentionally public route is a real case

### Requirement: Confirm a promotion against the plan that was shown

The platform SHALL confirm a promotion against the plan that was shown.

#### Scenario: A plan is reviewed and confirmed

- GIVEN a dry-run plan
- WHEN the promotion is confirmed
- THEN the confirmation SHALL name the plan, and a plan SHALL be confirmable once
- AND the single-use check, the `pending` release, the revision's freeze and the queued reconcile
  job SHALL be written in one transaction, so no release is ever left `pending` with no job to
  settle it, and two control planes on one database cannot both confirm one plan
- AND the dry run SHALL return the plan's digest, covering only its decided content — the resource,
  the revision, the two environments, the created, kept and local-only units, and the blocker codes
  — so a second dry run a minute later matches while a real change does not

#### Scenario: The plan changed between review and apply

- GIVEN a confirmed plan whose inputs changed before it was applied — a policy edit in the
  predecessor, say
- WHEN the release is applied
- THEN the plan SHALL be re-computed and the current one applied, so the release carries the
  environment's validated policy as it is at apply time
- AND a re-computed plan with blockers SHALL be retried rather than applied
- AND the reason SHALL be that a promotion is one business action: asking the publisher to
  re-confirm a plan for an edit they made themselves is a second action nobody wanted

#### Scenario: A release that will never be applied is shown as such

- GIVEN a `stale` release
- WHEN it is shown
- THEN the chip SHALL read *Needs confirming*, with the underlying state and its meaning in the
  tooltip
- AND its reason SHALL say which release overtook it

#### Scenario: A release fails or goes stale

- GIVEN a release that does not complete
- WHEN it ends
- THEN **no policy SHALL have changed**, because the seeded units are written inside the same
  transaction that moves `release.state`

### Requirement: Explain the three levels of publication

The glossary SHALL define version, revision and release, and say what a rollback is.

#### Scenario: A publisher meets the three words

- GIVEN *How this works* and the tooltips, which read the same glossary
- WHEN a publisher looks up version, revision or release
- THEN the definitions SHALL distinguish a public address, a definition and a release to an environment
- AND the revision table and the rollback card SHALL NOT open with those definitions, which are the same on
  every API at every visit (ui-review D20)

### Requirement: Restore compatible operating limits independently of definition rollback

A publisher SHALL preview a completed change's operational settings and confirm against the live configuration.

#### Scenario: An owner confirms the preview

- WHEN a completed operation is submitted to `POST /api/operations/:id/restore` with `preview: true`
- THEN the server SHALL show differences for the API's own historical timeout, concurrency and circuit breaker units
- AND the action SHALL keep current backend, gateways, revision, certificates, authentication and access decisions
- AND confirmation SHALL require the reviewed digest, If-Match, an idempotency key and current ownership
- AND normal configuration checks SHALL apply before enqueueing an audited configure operation
- AND a change of publisher, an unsettled change, generated Kafka routing or a withdrawal SHALL prevent restoration

### Requirement: Roll back by releasing an earlier revision again

The platform SHALL roll back by releasing an earlier revision again.

#### Scenario: The live revision is not on the page being read

- GIVEN more newer revisions than one page of the list holds
- WHEN `GET /api/resources/:id/revisions` is served
- THEN `live` SHALL name the number of the revision live in each environment
- AND the rollback SHALL name that revision, and SHALL say that nothing is live only where nothing is

#### Scenario: A rollback is planned

- GIVEN an environment whose live revision is newer than the one being released
- WHEN the plan is computed
- THEN it SHALL be marked as a rollback

#### Scenario: A rollback would seed policy

- GIVEN a rollback whose merge would create units from the predecessor
- WHEN the plan is computed
- THEN a warning SHALL say the merge seeds policy from the predecessor **as it is today**, not as it
  was when that revision was current
- AND the warning SHALL be shown before the rollback is confirmed

#### Scenario: History is not rewritten

- GIVEN a rollback
- WHEN it completes
- THEN it SHALL be a new release pointing at the older revision
- AND the superseded release SHALL remain readable, because a rollback that erased its own cause is
  a rollback nobody can explain

### Requirement: Never let an earlier release overtake one that reached the fleet after it

The platform SHALL never let an earlier release overtake one that reached the fleet after it.

#### Scenario: An earlier release's retry comes due after a later one went live

- GIVEN a release whose reconcile failed and is waiting to retry — a paused environment, a missing
  route
- AND a release of the same API into the same environment, confirmed after it, that has since
  reached the fleet (`converged`, `superseded` or `withdrawn`)
- WHEN the earlier release's retry runs
- THEN it SHALL be marked `stale`, with a reason naming the release that overtook it
- AND nothing SHALL be published and no policy SHALL be seeded, so the environment keeps serving
  what it served
- AND it SHALL NOT be retried again
- AND the reason SHALL be that converging it would supersede the later release and roll the
  environment back with nobody having asked; a rollback is a new release of the older revision

#### Scenario: A release's apply runs again after it already reached the fleet

- GIVEN a release that is `converged`, `superseded` or `withdrawn`
- WHEN its reconcile runs again — a job re-queued because the process stopped between committing
  the apply and marking the job done
- THEN nothing SHALL be written: the release SHALL keep its state and the environment SHALL keep
  serving what it served
- AND in particular a superseded or withdrawn release SHALL NOT be converged again, and none of the
  three SHALL become `stale`, because the promotion gate would then read a revision that reached the
  fleet as one that never did

#### Scenario: A scheduled promotion meets a passing failure

- GIVEN a scheduled promotion that is due
- WHEN it fails for a reason that may pass, such as a name that does not resolve, an unavailable host, or a conflict with another operation that is still on its way
- THEN it SHALL stay pending and be tried again until its grace period ends
- AND only a refusal that would be repeated SHALL close it as refused
- AND its next attempt SHALL be kept apart from its due time, across restarts, after a wait that grows from
  15 seconds to two minutes and never passes the end of the grace period

#### Scenario: Many scheduled promotions keep failing

- GIVEN more due promotions that keep failing for a passing reason than one pass takes, and one that was never tried
- WHEN the worker's next pass runs
- THEN the one that was never tried SHALL be taken before every retry
- AND retries SHALL be taken in the order their waits ended

#### Scenario: A withdrawal overtakes an operation or a scheduled promotion

- WHEN an owner requests withdrawal from a stage
- THEN the same transaction SHALL supersede unsettled operations there, promotions captured from those operations and later unsettled changes based on those promotions
- AND pending schedules into or directly from that stage SHALL be cancelled and their encrypted commands cleared
- AND while removal is pending the control plane SHALL reject a release into that stage, configuration, restore and promotion involving that stage for this API
- AND completed commands SHALL remain in history without providing a current snapshot after withdrawal
- AND once operations have settled the editor and promotion preview SHALL use the converged release and current binding, route and effective policy

#### Scenario: A withdrawal overtakes a release still waiting to apply

- GIVEN a release whose reconcile failed and is waiting to retry
- WHEN the API is withdrawn from that environment
- THEN that release SHALL be marked `stale` in the same transaction as the withdrawal, with a reason
  saying it was withdrawn before it was applied
- AND when its retry runs, nothing SHALL be written, so the API SHALL stay withdrawn
- AND the reason SHALL be that the withdrawal is the later act; publishing the API again when an
  earlier confirmation's backoff expires would undo it with nobody having asked

#### Scenario: Only a pending release is applied

- GIVEN a release that is not `pending`
- WHEN its reconcile runs
- THEN nothing SHALL be written

#### Scenario: What "confirmed after" means

- GIVEN two releases of one API into one environment
- WHEN their order is decided
- THEN it SHALL be the order the release rows were inserted, which is shared by releases confirmed
  through promotion and releases the operation spine writes
- AND it SHALL NOT be the release timestamps, which can be equal

### Requirement: Show the difference between two environments

The platform SHALL show the difference between two environments.

#### Scenario: Divergence is read

- GIVEN a resource live in more than one environment
- WHEN divergence is read
- THEN it SHALL report which revision each environment serves, and how their per-environment state —
  route, binding, policy units, gateways — differs
- AND the reader SHALL be able to see this before deciding to promote
- AND a reader outside the publisher without administrative authority SHALL receive revision, gateway, route and difference categories without backend bindings, policy values or editor identities

### Requirement: Show what a promotion changes before it is confirmed

The platform SHALL show what a promotion changes before it is confirmed.

#### Scenario: The preview is read

- GIVEN a resource and a target environment after the first link of the chain
- WHEN `GET /api/resources/:id/promotion-preview?to=<env>` is read
- THEN it SHALL report what promoting the predecessor's revision would change in the target, against
  what the target serves now: the revision, the definition, the policy, the base path, the host, the
  backend and the gateways
- AND it SHALL write nothing: no release, operation, plan or policy row
- AND every application SHALL be able to read it, as any API can be read
- AND only the publisher and administrators SHALL receive subscriber impact from `integration-operations`
- AND other readers SHALL receive the diff without either backend URL list or the confirmation digest
- AND a target that is the first link SHALL be refused with a reason, and so SHALL a predecessor that
  does not serve the API; the promotion's own refusals (a route another API holds, a pending path
  reservation) are answered when the promotion is sent, not repeated here

#### Scenario: The definition is summarised, not text-diffed

- GIVEN a target that serves a different revision from the one being carried
- WHEN the preview is read
- THEN the definition SHALL be the structural diff of the two normalized models: operations added,
  removed and changed, each marked breaking when a rule fires
- AND a request that takes more than before, such as a `number` where it took an `integer`, SHALL be a
  change that is not breaking, and one that now lists the values it takes SHALL be breaking
- AND a response that can no longer be one of its former types SHALL NOT be breaking, and a request that
  takes fewer `oneOf` or `anyOf` alternatives than before, or now has to fit one of them, SHALL be
- AND an alternative left in a response SHALL be breaking when it says less than each former alternative
  that is gone, and one added to a response SHALL be reported and SHALL NOT be breaking, as for a value
  added to its enum
- AND a document whose paths were only reordered SHALL have no change, also where operations have no id
- AND a target whose revision was pruned SHALL be reported as not comparable with the reason, never as
  "no change"

#### Scenario: A first promotion lists what arrives

- GIVEN a target that has never published the API
- WHEN the preview is read
- THEN `firstPromotion` SHALL be true, and every operation and policy unit the predecessor carries
  SHALL be listed as arriving
- AND the host and base path SHALL be the predecessor's, and the backend SHALL be left to the URL the
  publisher gives

#### Scenario: The policy change is the per-unit merge

- GIVEN a promotion
- WHEN the preview lists policy units
- THEN the units SHALL be the difference between the target's effective document now and the one the
  per-unit merge would leave ("Merge policy per unit on promotion, by where each target unit came
  from"), named by their registry titles
- AND a removed unit SHALL only ever be a carried one the predecessor dropped, and the dialog SHALL
  say that a unit set on the target stage itself is never removed

#### Scenario: The release plan shows its policy changes

- GIVEN a release dry run from a predecessor
- WHEN the plan is shown
- THEN the units it creates, updates and removes SHALL be listed before it is confirmed

#### Scenario: Nothing differs except the version

- GIVEN a target that already serves the definition, policy, address and backend the promotion would
  give it
- WHEN the dialog shows the changes
- THEN it SHALL say that nothing differs except the version, and name the revision that moves
- AND when the revision is also the same, it SHALL say nothing differs and that promoting again
  changes nothing

#### Scenario: The preview fails to load

- GIVEN the preview read fails
- WHEN the promotion dialog is open
- THEN the error SHALL be shown with a Try again control
- AND Promote SHALL stay allowed with a warning that the changes were not shown, because the preview
  is advice and the promotion still refuses on its own checks when it is sent
- AND Promote SHALL wait while the preview is still loading, so the publisher does not confirm before
  the changes are shown

### Requirement: Delete forward-first

The platform SHALL delete forward-first.

#### Scenario: A resource is deleted while a later environment still serves it

- GIVEN a resource live in a later environment of the chain
- WHEN deletion from an earlier one is attempted
- THEN it SHALL be refused, naming the environment that still serves it
- AND the reason SHALL be that deleting the source of a promotion chain leaves a downstream
  environment serving something nothing can explain

### Requirement: Promotion is invisible to the gateway

The platform SHALL resolve promotion entirely in the control plane.

#### Scenario: A gateway receives a promoted configuration

- GIVEN a promotion into an environment
- WHEN that environment's configuration document is built
- THEN it SHALL contain the routes, policies and subscriptions of that environment and nothing about
  the chain
- AND the data plane SHALL never learn that environments have an order

### Requirement: Use positive integer version identifiers

The platform SHALL use positive integer version identifiers.

#### Scenario: A version is written

- GIVEN a new resource, a publish, a version clone or an explicit version edit
- WHEN its apiVersion is validated
- THEN it SHALL match `^v[1-9][0-9]{0,30}$`: v1, v2 and so on, at most 32 characters
- AND dates, arbitrary words, v0, leading zeroes, uppercase V and decimal versions SHALL be refused by both the portal and control plane
- AND versions stored before this rule SHALL remain readable and SHALL NOT be renamed automatically
- AND the next-version suggestion SHALL choose a free valid identifier without losing precision for large numbers

### Requirement: Publish revision storage and search together

Revision creation, regeneration and correction SHALL commit the contract, compiled artifact, search projection and audit in one transaction.

#### Scenario: Audit storage rejects the revision

- WHEN a write fails after the definition has been compiled
- THEN the prior revision list, definitions, search results and artifacts SHALL remain intact
- AND retrying with the original correction precondition SHALL be possible if no concurrent decision has intervened

#### Scenario: The content of a revision has been pruned

- GIVEN a revision of which retention kept only the record
- WHEN its definition is asked for, or a new version is started from it
- THEN the answer SHALL be `409` naming the revision and the day it was pruned
- AND uploading the same definition again SHALL store it as a new revision rather than report no change
