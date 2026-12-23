## ADDED Requirements

### Requirement: Measure quota churn and configuration memory

The qualification tools SHALL measure changed quota delivery and high-water memory using disposable data.

#### Scenario: Compare sustained reporting and cold generation

- WHEN the quota workload runs
- THEN it SHALL compare absolute counts against independent expected totals for four alternating replicas with overlapping reports, periodic consolidation and 135,000 live counters
- AND the configuration workload SHALL report peak process RSS through manifest generation, support distinct operation indexes and check real replica installation of a new quota window and subsequent receipt
