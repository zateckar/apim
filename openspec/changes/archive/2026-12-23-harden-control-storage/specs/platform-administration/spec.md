## ADDED Requirements

### Requirement: Commit application directory edits atomically

Application writes SHALL preserve the prior directory and metadata on failure.

#### Scenario: A combined rename and remap conflicts

- WHEN a new application name is available but the requested source group is already taken
- THEN both original fields SHALL remain unchanged
- AND application creation, modification or deletion SHALL roll back associated metadata, membership and application writes on audit failure

## MODIFIED Requirements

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
