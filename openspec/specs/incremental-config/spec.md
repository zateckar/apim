# incremental-config Specification

## Purpose

Keep the gateway document cheap to build and cheap to deliver as the estate grows, without letting
either economy change what a gateway serves. At a thousand APIs a document is 3.7 MB and took
170 ms to build; every write rebuilt every route of every gateway's document and sent all of it to
every replica, which is what made publishing slow down as the estate grew (real-world run,
2026-12-08). The control plane now re-renders only the routes a write touched, and sends a replica
only what changed since the document it holds.

Neither is allowed to be a second definition of the document. `buildConfig` from scratch is the
definition; the incremental build is compared against it, and a gateway activates a document only
when its members hash to the digest the control plane stated. An economy that goes wrong makes the
control plane slower or a gateway later, never a gateway wrong.

## Requirements

### Requirement: A write re-renders the routes it touched and nothing else

The platform SHALL limit incremental rendering to affected routes.

#### Scenario: A write touches one API

- GIVEN a built document for a gateway
- WHEN a write changes a row a route is made of — the resource, its release, revision, route,
  binding, gateway selection, own policy, product membership, TLS exception or body-capture window
- THEN a trigger SHALL mark that resource's scope in `gateway_config_mark` with a sequence number
  larger than any before it, in the same transaction as the write
- AND the next build SHALL re-render that resource's route and reuse every other route's last render
- AND the order and membership of the routes SHALL still be read in full, by the same statement the
  full build uses, so a route that appears, disappears or moves is never served from a stale list

#### Scenario: A write touches every route of an environment or of the estate

- GIVEN a write to an environment's global rules or their exceptions, or to an egress deny rule
- WHEN the next build runs
- THEN every route of that environment, or of every environment, SHALL be re-rendered
- AND a scope the build does not recognise SHALL be treated as touching every route

#### Scenario: A render depends on the clock

- GIVEN a route whose render selected a TLS exception or a body-capture window
- WHEN the selected row's end passes
- THEN the route SHALL be re-rendered, because its render was only the answer until then
- AND a build asked about an instant earlier than a cached render SHALL render for that instant
  without replacing the cached render

#### Scenario: Everything that is not a route

- WHEN any write that can affect a document commits
- THEN subscriptions, certificates, trust anchors, references, settings and errors SHALL be rebuilt
  as before, whenever `gateway_config_epoch` moves
- AND a subscription key's hash MAY be remembered by its ciphertext, because one ciphertext can only
  decrypt to one key under one KEK

### Requirement: The full build is the definition and the incremental build is checked against it

The platform SHALL check incremental results against the full build.

#### Scenario: Under test

- GIVEN `CONFIG_VERIFY=always`, which every test control plane runs
- WHEN any document is built incrementally
- THEN it SHALL also be built from scratch in the same snapshot
- AND a difference in digest SHALL fail the build with the routes and members that differ
- AND every cached render SHALL be frozen, so a mutation of a shared route fails instead of
  corrupting the next document's text

#### Scenario: In production

- GIVEN `CONFIG_VERIFY=periodic`, the default
- WHEN a document is built and `CONFIG_VERIFY_INTERVAL_SEC` (default 600) has passed since that
  document — that environment's, for that gateway or environment-wide — was last compared
- THEN the build SHALL be compared with one from scratch
- AND on a difference the control plane SHALL serve the full build, forget every cached route and
  every cached document built from them, log what differed, and count the mismatch
- AND `/readyz` SHALL report the mode, the number of comparisons, the number of mismatches and the
  time of the last one — counts only, because the endpoint is public and the detail names resources

#### Scenario: A configuration value is wrong

- WHEN `CONFIG_VERIFY` is not `always`, `periodic` or `off`, or `CONFIG_VERIFY_INTERVAL_SEC` is `0`
- THEN the control plane SHALL refuse to start, naming the variable

### Requirement: A gateway can be sent the difference from the document it holds

The platform SHALL support delivering a delta against a known gateway document.

#### Scenario: A gateway asks for a delta

- GIVEN an instance that holds the document named by its `activeDigest`, and sends
  `instance.acceptsDelta: true`
- AND that document is among the eight this control-plane process most recently served to that
  gateway
- WHEN the poll's current document differs
- THEN the response MAY carry `delta` instead of `config`: `base` (the held digest), `digest`,
  `generatedAt`, `set` and `unset` for the top-level members that changed, and for `routes` and
  `subscriptions` the explicit or negotiated base order plus every element that is new or
  whose canonical text changed
- AND the response SHALL carry the whole document instead when more than half of the elements
  changed, when the base is unknown to this process, or when the instance did not ask

#### Scenario: An instance that does not ask

- GIVEN an instance, or a control plane, that does not know `acceptsDelta`
- WHEN it polls or answers
- THEN the whole document SHALL travel, so the field needs no wire-version step

#### Scenario: An operator asks whether deltas are in use

- WHEN `/readyz` is read
- THEN it SHALL report `configDelivery`: how many documents this process has sent whole and as
  deltas since it started, and the bytes of each

#### Scenario: A carried element is the bytes the digest was taken over

- WHEN a delta is serialised
- THEN every carried route and subscription SHALL be the exact canonical text it has inside the
  whole document, so an instance can rebuild the document's text by joining the bytes it was sent

### Requirement: A gateway activates only a document that hashes to its stated digest

The platform SHALL verify the digest before activation.

#### Scenario: A delta reproduces its digest

- GIVEN an instance holding the document `base` names
- WHEN it receives a delta
- THEN it SHALL rebuild the whole document — the held members, minus `unset`, plus `set`, and each
  keyed array in the delta's order from the delta's elements and the held ones — and take its digest
  over every member except `digest` and `generatedAt`
- AND only if that digest is the delta's SHALL it activate the document, persist it, and hold it as
  the base for the next delta

#### Scenario: A delta does not reproduce its digest

- GIVEN a delta against a base the instance does not hold, missing a member or carrying one of the
  wrong type, naming an element neither document holds, listing an element twice, setting a
  reserved member, or rebuilding to a different digest, or to a document that fails any later check
  the gateway makes of its length and digest
- WHEN the instance receives it
- THEN it SHALL change nothing that is serving
- AND it SHALL report the refusal and send its next poll at once without `acceptsDelta`, so the
  whole document arrives
- AND it SHALL ask for deltas again after the next activation

#### Scenario: A whole document does not hash to its digest

- WHEN an instance receives a whole document whose members do not hash to its `digest`
- THEN it SHALL refuse to activate it, keep serving what it has, and report why as
  `activationBlocked`
- AND the Rust gateway SHALL hold a restored snapshot to the same check before serving it

#### Scenario: The Rust gateway rebuilds the text without re-serialising it

- GIVEN the Rust gateway applying a delta or checking a document
- WHEN it assembles the canonical text
- THEN it SHALL join the members' and elements' raw bytes in canonical key order (UTF-16 code
  units, as `canonicalize` sorts), and SHALL NOT parse and re-serialise any value, so number
  formatting and string escaping cannot differ from the control plane's
- AND `data-plane-rust/src/testdata/config_delta.json` SHALL be the control plane's own output for
  values chosen where JSON implementations disagree, regenerated and compared by the bun suite

#### Scenario: The poll's ordering still holds

- WHEN deltas are in use
- THEN one poll at a time SHALL still be in flight, and `formal/Formal/ConfigClient.lean` SHALL hold
  that the serving document is always one an answer carried whole, in full or rebuilt exactly, and
  that a delta cannot bring back a revoked instance

### Requirement: Deliver oversized generations by digest

The control plane SHALL offer target-authorized immutable chunks, refuse stale generations and leave ordinary small polls compatible.

#### Scenario: Deliver oversized generations by digest

- WHEN a capable instance needs a large full document
- THEN the control plane SHALL offer target-authorized immutable chunks, refuse stale generations and leave ordinary small polls compatible

#### Scenario: An unrelated environment remains warm

- WHEN a policy entry changes only in DEV
- THEN a warm TEST projection SHALL remain reusable and DEV SHALL reuse the unaffected subscription list
- AND cross-environment changes SHALL retain conservative invalidation, transaction bypass and reference verification

#### Scenario: A large replacement or delta

- WHEN a replica advertises `acceptsChunks` and the full document and any proposed delta exceed 4 MiB
- THEN the response SHALL carry a manifest with exact encoded length, SHA-256 of all bytes and ordered SHA-256 hashes of each 4 MiB part including the shorter last part
- AND every part request SHALL recheck authorization against that instance's current target and generation
- AND the server SHALL refuse segmented documents above 512 MiB

#### Scenario: Reuse an unchanged list order

- GIVEN a replica offering `acceptsOrderReuse` and a delta against its active base
- WHEN the ordered keys of a list are identical
- THEN the server MAY send `reuseOrder: true` with an empty order and only changed elements
- AND the gateway SHALL use the base order, reject ambiguous instructions and verify the resulting digest
- AND changed key sequences or clients without this capability SHALL receive explicit orders

### Requirement: Exclude metadata from route invalidation

Only effective subscription and policy changes SHALL advance their local configuration epochs.

#### Scenario: Exclude metadata from route invalidation

- WHEN only subscription purpose, resource touch time or unchanged policy values are written
- THEN the writer SHALL preserve the reusable projection and SHALL invalidate both affected locations on an environment move
- AND confirming an activation or completing a withdrawal with unchanged credentials SHALL preserve the subscription projection
- AND changing the ordering of eligible platform keys SHALL invalidate that environment

### Requirement: Stream canonical configuration generation

The control plane SHALL hash and segment the canonical document without requiring a joined full-document string for either operation.

#### Scenario: Large multilingual documents are built and transferred

- WHEN the document contains multibyte names or operation indexes spanning transfer boundaries
- THEN the semantic digest and reconstructed transfer bytes SHALL equal the canonical reference encoding, including every transfer hash
- AND reuse of decoded operation indexes SHALL be bounded, require exact source equivalence and be scoped to one render
- AND an independent verification render SHALL remain enabled according to the existing verification setting

### Requirement: Keep cold reads off the HTTP loop

File-backed servers SHALL validate committed projections against current epochs, secret files, time bounds and caller authority after asynchronous work.

#### Scenario: Keep cold reads off the HTTP loop

- WHEN a file-backed server projects a committed generation
- THEN it SHALL run rendering and verification outside the HTTP loop, share warm results and reject obsolete results before serving them

### Requirement: Apply inactivity consistently to full and incremental documents

A change to effective suspension SHALL invalidate the relevant projection atomically.

#### Scenario: Traffic resumes after an owner restores access

- WHEN a suspension is placed or cleared
- THEN an API SHALL invalidate its route membership and render, and a subscription SHALL invalidate the environment's subscription generation
- AND last-use updates and notices alone SHALL NOT change the gateway document
