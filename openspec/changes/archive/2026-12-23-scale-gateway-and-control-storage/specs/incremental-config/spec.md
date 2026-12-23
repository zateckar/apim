## ADDED Requirements

### Requirement: Deliver oversized generations by digest

The control plane SHALL offer target-authorized immutable chunks, refuse stale generations and leave ordinary small polls compatible.

#### Scenario: Deliver oversized generations by digest

- WHEN a capable instance needs a large full document
- THEN the control plane SHALL offer target-authorized immutable chunks, refuse stale generations and leave ordinary small polls compatible

#### Scenario: An unrelated environment remains warm

- WHEN a policy entry changes only in DEV
- THEN a warm TEST projection SHALL remain reusable and DEV SHALL reuse the unaffected subscription list
- AND cross-environment changes SHALL retain conservative invalidation, transaction bypass and reference verification

#### Scenario: A large replacement or delta

- WHEN a replica advertises `acceptsChunks` and the full document and any proposed delta exceed 4 MiB
- THEN the response SHALL carry a manifest with exact encoded length, SHA-256 of all bytes and ordered SHA-256 hashes of each 4 MiB part including the shorter last part
- AND every part request SHALL recheck authorization against that instance's current target and generation
- AND the server SHALL refuse segmented documents above 512 MiB

#### Scenario: Reuse an unchanged list order

- GIVEN a replica offering `acceptsOrderReuse` and a delta against its active base
- WHEN the ordered keys of a list are identical
- THEN the server MAY send `reuseOrder: true` with an empty order and only changed elements
- AND the gateway SHALL use the base order, reject ambiguous instructions and verify the resulting digest
- AND changed key sequences or clients without this capability SHALL receive explicit orders
