## Design and implementation sequence

1. Reproduce the four audit failures and the delete race through the router. Enclose post-body validation, writes, durable delivery and audit in one synchronous transaction. Preserve terminal history semantics. Reflect the deletion barrier in Lean and UI.
2. Filter candidate visibility, environment and metadata before the ranking limit, preserve FTS order and add stable identity ties. Batch distinct subscription and caller enrichment for page IDs. Project subscription metadata with the existing union of consumer and publisher visibility. Add product, placement, artifact and consumer access paths and optimize planner statistics.
3. Keep sequenced durable reporting. Advertise snapshot support separately from config versions. For current gateways use gzip with an explicit decoded byte bound, retain a process-local receipt only for a complete installation and invalidate on changes and rollover. Enforce both entry and byte limits before delivery. Test old readers, local pressure, replay, incomplete and restart. Keep wire and storage limits distinct.
4. Preflight invalid rows inside the migration transaction. Guard NULL identities, immutable audit, release identity, target environment, bundle ownership, fleet scope, JSON and integer domains. Narrow policy and subscription update triggers with null-safe comparisons. Keep parent actions and all historical migration files. Check integrity on an upgraded file and force failures.
5. Compress profitable revision payloads with legacy decoding and bounds. Record the original size, preserve tombstones, test correction, clone, export, retention, search, promotion and restore. Rebuild policy_entry with a composite primary key and keep rowid-sensitive tables intact. Measure the large estate, run strict validation, type checks, tests, Lean and Linux gateway qualification.

## Rollout

Stop competing writers, verify a pre-upgrade restore and key, budget temporary storage for table copies, WAL and snapshots and rehearse the migration. Upgrade readers before admitting expanded quotas. Watch incomplete flags, report backlog, catalog latency, writer latency, memory and restore age. Revert by fencing writers and restoring the pre-upgrade pair, reconciling later decisions before serving.

See the [qualification record](qualification.md) for reproduction, migration results and operating limits.
