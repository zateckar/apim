## ADDED Requirements

### Requirement: Compare storage under a verified telemetry workload

The qualification SHALL measure main database and WAL sizes separately for the same traffic schedule and reconcile traffic with persisted evidence.

#### Scenario: Exercise compact telemetry

- WHEN the sustained workload finishes
- THEN bounded reads spanning the run SHALL account for every scheduled request plus the stream
- AND the current dashboard series and previous total SHALL agree with independently grouped minute requests
- AND storage comparisons SHALL distinguish live traffic from accelerated replays and report any topology differences
