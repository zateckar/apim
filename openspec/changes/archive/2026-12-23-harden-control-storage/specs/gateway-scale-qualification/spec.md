## MODIFIED Requirements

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
