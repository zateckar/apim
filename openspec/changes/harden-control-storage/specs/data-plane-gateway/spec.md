## ADDED Requirements

### Requirement: Negotiate bounded fleet quota snapshots

The gateway SHALL accept bounded, verified fleet snapshots and refuse quota-dependent requests on incomplete installation.

#### Scenario: Negotiate bounded fleet quota snapshots

- WHEN a current replica polls with support for compressed quota snapshots
- THEN the server SHALL support 135,000 ordinary live counters in one environment, cap at 200,000 and 64 MiB decoded, and signal incomplete totals beyond either bound
- AND compact snapshots SHALL carry a gzip-compressed JSON array as base64 in `quotaGzip` and its lowercase SHA-256 over uncompressed bytes in `quotaSnapshot`. Small arrays may use the legacy encoding
- AND reuse SHALL require the same complete snapshot identifier held by that process. Restart, changed counts and expiry SHALL require a fresh snapshot
- AND legacy replies SHALL retain the array format and the 100,000-entry compatibility bound
- AND both encodings SHALL count escaped UTF-8 bytes toward the 64 MiB limit and withhold the payload on byte overflow
- AND malformed periods, window starts or missing identities SHALL prevent certification of a received batch
- AND at capacity the gateway SHALL reclaim closed windows without unreported admissions at the period boundary while retaining every live fleet count and unreported increment

## MODIFIED Requirements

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
- AND a window still open then SHALL be kept and sent again, whole, until it is cleared
- AND the reason SHALL be that the control plane accepts a window by its clock while the instance
  files requests by its own: a window still open here went on counting through the round trip, and
  clearing it lost that tail — or, on a clock running behind, let the next request re-create it from
  zero, a report that *replaces* the full count (`formal/Formal/Counters.lean`)

#### Scenario: Validation counters are acknowledged

- GIVEN a poll that reported the instance's validation counters
- WHEN its response arrives
- THEN the instance SHALL subtract the counts that report carried, not reset the counters
- AND the reason SHALL be that the report was read before the round trip, and a count made during it
  was in no report at all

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
