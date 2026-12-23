## ADDED Requirements

### Requirement: Publish revision storage and search together

Revision creation, regeneration and correction SHALL commit the contract, compiled artifact, search projection and audit in one transaction.

#### Scenario: Audit storage rejects the revision

- WHEN a write fails after the definition has been compiled
- THEN the prior revision list, definitions, search results and artifacts SHALL remain intact
- AND retrying with the original correction precondition SHALL be possible if no concurrent decision has intervened
