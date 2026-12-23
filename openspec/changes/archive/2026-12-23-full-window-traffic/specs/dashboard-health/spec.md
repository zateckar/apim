## ADDED Requirements

### Requirement: Read complete retained traffic windows

The dashboard, API health, service objectives and telemetry breakdowns SHALL use all matching retained samples. Request volume SHALL NOT shorten the requested window. The production server SHALL perform large detail reads outside the control-plane request thread.

#### Scenario: An estate exceeds 200,000 matching samples

- WHEN a reader selects one or all environments and a window up to detail retention
- THEN totals, the minute series and rankings SHALL reflect all authorized samples in that window
- AND the platform SHALL merge histogram counts before computing approximate percentiles
- AND top APIs SHALL be ranked after combining the selected environments
- AND a preceding period within retention SHALL use the same snapshot with no overlap

#### Scenario: Summary data is missing or changes

- WHEN a minute arrives late, is replaced, is migrated or expires
- THEN affected summaries SHALL be invalidated in the same transaction
- AND readers SHALL use exact minute evidence for any uncovered portion without double counting
- AND a configured storage budget SHALL prioritize detail over rebuildable summaries

#### Scenario: Membership changes after aggregation

- WHEN a reader selects an application or requests API health
- THEN current resource ownership SHALL restrict both periods, rankings and sparklines
- AND the no-route bucket and deleted resources SHALL remain visible only to unfiltered administrators
