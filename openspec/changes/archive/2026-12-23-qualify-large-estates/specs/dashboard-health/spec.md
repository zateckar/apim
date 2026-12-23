## ADDED Requirements

### Requirement: Expose pending fleet projections

Fleet status SHALL expose pending summaries and their generation timestamps. Retained telemetry totals SHALL track inserts, updates and retention deletes.

#### Scenario: Expose pending fleet projections

- WHEN the dashboard lacks a current projection
- THEN it SHALL request refresh in the background and mark convergence pending until current counts and digests are available

#### Scenario: Request health for the visible API versions

- WHEN a list supplies repeated `resource` identifiers to the application health endpoint
- THEN the server SHALL restrict results to those identifiers within the specified application before aggregating traffic or route errors
- AND the selection SHALL preserve the caller's existing visibility restrictions
