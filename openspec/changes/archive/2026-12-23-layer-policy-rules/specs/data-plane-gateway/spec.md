## ADDED Requirements

### Requirement: Apply several limits at once

A route or an operation SHALL accept one `rateLimit` and one `quota`, or a list of either.

#### Scenario: A route carries two limits

- GIVEN a list of limits, no two of them with the same scope and period
- WHEN a request arrives
- THEN every limit SHALL be counted on its own, and the request SHALL be refused by the first that is
  spent, asked from the shortest period to the longest
- AND every quota SHALL be asked before any is counted, so a request refused by one spends none
- AND the limit headers SHALL describe the limit closest to being spent

#### Scenario: A list cannot be applied

- GIVEN an empty list, or two limits with the same scope and period
- WHEN the document is applied
- THEN the route SHALL be refused like any other policy that does not compile
