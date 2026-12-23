## ADDED Requirements

### Requirement: Exclude metadata from route invalidation

Only effective subscription and policy changes SHALL advance their local configuration epochs.

#### Scenario: Exclude metadata from route invalidation

- WHEN only subscription purpose, resource touch time or unchanged policy values are written
- THEN the writer SHALL preserve the reusable projection and SHALL invalidate both affected locations on an environment move
- AND confirming an activation or completing a withdrawal with unchanged credentials SHALL preserve the subscription projection
- AND changing the ordering of eligible platform keys SHALL invalidate that environment
