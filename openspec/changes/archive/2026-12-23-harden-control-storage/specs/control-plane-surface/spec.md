## ADDED Requirements

### Requirement: Enforce storage invariants and decode compact revisions

The control plane SHALL validate ownership, placement and storage domains and read both compressed and legacy payloads.

#### Scenario: Enforce storage invariants and decode compact revisions

- WHEN the writer upgrades an existing store
- THEN it SHALL reject conflicting identities, ownership, placements, lifecycle domains and malformed policy or counter rows without committing the migration
- AND compact and legacy revisions SHALL produce the same model, operation index, export, digest and uncompressed UTF-8 byte count
- AND the same gzip threshold SHALL apply independently to the normalized model and operation index on ingest and correction, with literal TEXT fallback and a decoded limit of 128 MiB per binary field
- AND each retention pass SHALL compact at most 128 unpruned legacy rows and stop after crossing 4 MiB of decoded data, preserving tombstones and distinguishing empty indexes from missing indexes

## MODIFIED Requirements

### Requirement: Preserve exact revision source while reducing storage

The control plane SHALL preserve source bytes on import, correction, export and clone.

#### Scenario: A large definition repeats content

- WHEN a source between 1,024 UTF-8 bytes and 128 MiB inclusive compresses below 90 percent of its original size
- THEN the original column SHALL store gzip bytes and readers SHALL support both binary and legacy text
- AND the decoded normalized model and operation index, logical digest and retention protections SHALL be unchanged
- AND orphan artifact cleanup SHALL run even when no revision is pruned and SHALL commit with its audit event
