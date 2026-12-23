## ADDED Requirements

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
