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
