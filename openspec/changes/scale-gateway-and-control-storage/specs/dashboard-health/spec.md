## ADDED Requirements

### Requirement: Filter traffic before bounding it

Resource ownership SHALL restrict the scan before its ceiling and unavailable or incomplete evidence SHALL be signalled.

#### Scenario: Filter traffic before bounding it

- WHEN a member requests traffic for a time range
- THEN resource ownership SHALL restrict the scan before its ceiling and unavailable or incomplete evidence SHALL be signalled

#### Scenario: The earlier comparison period is incomplete

- WHEN either period exceeds its scan bound or metrics are migrating or unavailable
- THEN the response SHALL flag partial coverage even when no authorized samples remain
