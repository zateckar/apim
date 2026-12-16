## ADDED Requirements

### Requirement: Commit fleet writes with their audit events

The mutation SHALL roll back and no token SHALL be returned.

#### Scenario: Commit fleet writes with their audit events

- WHEN an audit insert fails during replica or gateway administration
- THEN the mutation SHALL roll back and no token SHALL be returned

#### Scenario: Check gateway capacity

- WHEN an administrator reads the capacity endpoint for a target
- THEN the response SHALL include the current encoded document size, part count, budget and names of unrevoked replicas without confirmed chunk support
- AND the ordinary gateway list SHALL NOT force document rendering
- AND the response SHALL include the configured quota entry limit and separately identify unrevoked replicas without confirmed compressed quota support
