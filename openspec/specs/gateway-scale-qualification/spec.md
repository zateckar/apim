# gateway-scale-qualification Specification

## Purpose

Exercise large gateway configurations and storage recovery with reproducible disposable estates.

## Requirements

### Requirement: Exercise the multi-version estate

It SHALL use disposable data, measure full and incremental delivery, verify recovery and fail on incorrect counts or digests.

#### Scenario: Exercise the multi-version estate

- WHEN the scale qualification is invoked
- THEN it SHALL use disposable data, measure full and incremental delivery, verify recovery and fail on incorrect counts or digests

#### Scenario: Run the reference matrix

- GIVEN 5,000 families, three versions per family and three revisions per version
- WHEN the qualification runs with ten and sixty operations in separate runs
- THEN it SHALL seed three environments, three subscriptions with two keys and three policy units per deployed version, exercise permitted and denied traffic through nginx, verify the one-route delta, verify 270,000 ciphertexts on both copies and test offline gateway startup
- AND the gateway SHALL hold 135,000 live quota windows without incomplete enforcement and reuse the baseline on the small configuration delta
- AND authenticated catalog requests SHALL exercise a full index, distinct consumers, operation counts and last-page access

### Requirement: Measure quota churn and configuration memory

The qualification tools SHALL measure changed quota delivery and high-water memory using disposable data.

#### Scenario: Compare sustained reporting and cold generation

- WHEN the quota workload runs
- THEN it SHALL compare absolute counts against independent expected totals for four alternating replicas with overlapping reports, periodic consolidation and 135,000 live counters
- AND the configuration workload SHALL report peak process RSS through manifest generation, support distinct operation indexes and check real replica installation of a new quota window and subsequent receipt

### Requirement: Exercise contention and recovery

Mixed qualification SHALL compare accepted and refused calls against origin requests with concurrent dashboard reads, policy changes and a restart of all replicas.

#### Scenario: Exercise contention and recovery

- WHEN the mixed workload runs
- THEN it SHALL measure concurrent dashboard reads and gateway requests during change and fleet recovery and report failures

### Requirement: Sustain verified traffic across a replica drain

The qualification SHALL run for an hour by default with a shorter rehearsal mode. It SHALL use synthetic credentials, independent clients and a disposable estate.

#### Scenario: Serve a multi-version estate during maintenance

- WHEN clients send scheduled, authenticated calls during a management edit and replica replacement
- THEN the run SHALL account for scheduled calls, late and skipped starts, observed statuses, body integrity, validation failures, denied access, origin totals, route coverage and latency
- AND the run SHALL check stream completion through drain, continued service on the other replica, policy convergence, telemetry persistence, quota reporting and recovery from a verified backup
- AND a failed check or missing client SHALL prevent a passing result

### Requirement: Compare storage under a verified telemetry workload

The qualification SHALL measure main database and WAL sizes separately for the same traffic schedule and reconcile traffic with persisted evidence.

#### Scenario: Exercise compact telemetry

- WHEN the sustained workload finishes
- THEN bounded reads spanning the run SHALL account for every scheduled request plus the stream
- AND the current dashboard series and previous total SHALL agree with independently grouped minute requests
- AND storage comparisons SHALL distinguish live traffic from accelerated replays and report any topology differences

### Requirement: Verify retained-window accuracy and reload safety

The qualification SHALL distinguish accelerated replay from live traffic and isolate client socket reuse during graceful reloads.

#### Scenario: The detail window exceeds the historical row limit

- WHEN captured minute reports are repeated across the retention period
- THEN the dashboard check SHALL reconcile requests, minute categories, latency histograms through their displayed percentiles, previous periods and top APIs with the original detail
- AND report elapsed times and incremental summary storage

#### Scenario: Client sockets span graceful reloads

- WHEN repeated TLS POSTs cross confirmed NGINX worker generations
- THEN the test SHALL compare client outcomes with edge and origin receipts using unique identifiers and no application retries
- AND report connection reuse, duplicates and failures separately from the fresh-connection control
