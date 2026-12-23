## ADDED Requirements

### Requirement: Bound large document and quota transfer

The gateway SHALL verify all required bytes before activation, keep the previous generation on failure and send immutable bounded quota batches.

#### Scenario: Bound large document and quota transfer

- WHEN a replica negotiates chunk delivery or reports a backlog of quota deltas
- THEN the gateway SHALL verify all required bytes before activation, keep the previous generation on failure and send immutable bounded quota batches

#### Scenario: A chunk or asset fails

- WHEN assembling a chunked document
- THEN the gateway SHALL limit concurrent part downloads to four and assembly to 120 seconds
- AND it SHALL check part sizes, hashes, whole encoded generation, semantic digest and assets before switching
- AND a 401 or 403 SHALL retain revocation precedence over stale serving
- AND local health SHALL distinguish the persisted digest and a failed cache write from the active digest

#### Scenario: The ready set changes at the estate edge

- WHEN a replica fails its private readiness probe or has an operator drain marker
- THEN the estate ingress SHALL exclude it from new upstream selections by graceful reload and re-admit it only after both conditions clear
- AND the public environment prefixes SHALL hide private probes and explicitly forward the intended client and scheme headers

#### Scenario: Reuse an unchanged list order

- GIVEN a replica offering `acceptsOrderReuse` and a delta against its active base
- WHEN the ordered keys of a list are identical
- THEN the server MAY send `reuseOrder: true` with an empty order and only changed elements
- AND the gateway SHALL use the base order, reject ambiguous instructions and verify the resulting digest
- AND changed key sequences or clients without this capability SHALL receive explicit orders
