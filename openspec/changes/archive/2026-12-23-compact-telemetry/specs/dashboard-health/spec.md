## ADDED Requirements

### Requirement: Preserve exact minute evidence in compact telemetry storage

The separate metrics database SHALL store minute samples with integer dimension keys and lossless sparse histograms. Configuration, quota and usage observation SHALL remain independent.

#### Scenario: An absolute sample is retried or upgraded

- WHEN a series arrives again or is copied from either legacy store
- THEN the latest absolute values SHALL count once and migration SHALL never replace a newer sample
- AND the dashboard SHALL retain minute boundaries, application scope, outcome and status splits, bytes, maxima, both histograms and backend denominators throughout detail retention
- AND a failed store or unfinished transfer SHALL signal partial evidence

#### Scenario: Minute detail expires

- WHEN longer hourly retention is configured
- THEN only expired detail SHALL feed separate per-API UTC hour totals without subscription or replica identifiers
- AND completed hours SHALL be available to administrators without adding them to minute queries or popularity
- AND replay of expired samples SHALL never inflate the archive
- AND a configured SQLite page budget SHALL limit database growth and surface a failed write as partial evidence without evicting current detail
