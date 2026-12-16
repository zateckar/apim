## ADDED Requirements

### Requirement: Require gateway coverage before convergence

Each required target SHALL have a fresh, unblocked replica serving its current digest before convergence, and the existing guards on counted replicas SHALL still hold.

#### Scenario: Require gateway coverage before convergence

- WHEN a release is active or a placement has just been removed
- THEN each required target SHALL have a fresh, unblocked replica serving its current digest before convergence, and the existing guards on counted replicas SHALL still hold

#### Scenario: An abandoned replica was the only one at a removed target

- WHEN a placement disappears before its gateway has confirmed the change
- THEN the removal SHALL survive process restart until the environment converges or the target is explicitly deleted
- AND an unused target without a removal marker SHALL NOT require a new replica

### Requirement: Preserve exact revision source while reducing storage

The control plane SHALL preserve source bytes on import, correction, export and clone.

#### Scenario: A large definition repeats content

- WHEN a source between 1,024 UTF-8 bytes and 128 MiB inclusive compresses below 90 percent of its original size
- THEN the original column SHALL store gzip bytes and readers SHALL support both binary and legacy text
- AND the decoded normalized model and operation index, logical digest and retention protections SHALL be unchanged
- AND orphan artifact cleanup SHALL run even when no revision is pruned and SHALL commit with its audit event
