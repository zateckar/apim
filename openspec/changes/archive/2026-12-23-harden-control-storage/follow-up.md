# Critical review and follow-up plan | 14 December 2026

1. Trace automatic key expiry and platform rotation alongside manual decisions. Inject an audit failure and verify retry, including delivery rollback. Commit each change with its audit record.
2. Apply listing visibility to sibling versions. Bound the data carried through ranking and replace per-resource facet lookups and full-index single-item scans. Verify facet isolation, reindex, delete and upgrade.
3. Reject malformed window identities before acknowledgement, avoid ambiguous composite keys and prevent partial gateway receipts. Stream the fleet scan, retain pending priority and check byte and entry boundaries on both protocols. Test replay, overflow and rollover with the Rust and TypeScript suites.
4. Measure counter table and index alternatives. Migrate only supported changes in a new transaction, validate plans for lookup, expiry and artifact invalidation, and exercise the historical migration chain.
5. Exercise corrupt compressed inputs on a disposable restore. Require readable revision payloads before publication. Rerun the two 5,000-family qualifications, verification suites and proofs.

## Review of the plan before edits

- A single transaction around the entire expiry sweep would monopolize the writer. Use a conditional update per expiring slot or platform key and check that the observed key is still current.
- A hidden sibling must be absent even if its parent is published. Preserve the existing detail response fields, all visible facets, full-text scoring and deterministic page order. Never depend on an implicit SQLite rowid surviving VACUUM.
- The gateway accepts clock skew at an aligned window boundary. Keep that behavior, distinguish expired windows from malformed data and withhold receipts on malformed data. Keep legacy array limits. Only pending keys need a map because persisted keys are already unique.
- Account for the secondary index size when testing WITHOUT ROWID. Exclude empty artifact digests only when every invalidation query can still use the partial index.
- SQLite page integrity alone cannot validate a gzip stream. Check one revision at a time on the isolated copy. Keep legacy text, archived rows and empty sentinels readable. Record restore cost.

## Findings and disposition

1. **Atomic decisions.** Automatic expiry and platform rotation could commit before audit. A single subscription-wide notification key also suppressed the second slot and later expirations. Conditional writes now commit per key with their audit and delivery. A conflicting directory group could preserve half a rename. Application create, change and delete now keep related writes together. Fault tests cover both key types, failed delivery, retry and the directory conflict.
2. **Catalog.** Sibling queries exposed unpublished or unlisted versions through a public listing. They now apply the visibility rule before returning any identifiers. A slim ranking projection, grouped environment facets and explicit search document IDs remove excess row copies and repeated scans. Distinct slots for names such as `constructor` remain countable. The migration keeps the newest existing FTS row per resource, removes orphaned entries and uses an integer primary key that survives vacuum. Resource creation, edits and revision writes commit with search and audit. Failure injection checks the previous ETag, revision, index and retry.
3. **Quota.** A delimiter in an identifier could merge different pending keys. Misaligned times could enter durable receipts and Rust could skip malformed rows while certifying a snapshot. Window keys are now tuples, ingress requires the canonical aligned instant and malformed replies cannot establish receipts. Parsing precedes the admission lock. At capacity, reclaiming every safe slot in one pass allows rollover without holding expired fleet counts for a grace minute. Tests retain unreported admissions at the exact boundary. Both encodings count escaped JSON bytes. A compressed response over either limit carries no partial baseline. The service streams SQLite results, tracks only pending keys for deduplication and retains compressed snapshots until a change or expiry.
4. **Database.** Migration 37 drops the unused start-only index. The artifact index omits empty sentinels. All artifact marking triggers use the partial predicate. Query plans show the artifact covering index, environment update index and composite quota primary key for their respective lookups. Acknowledging activation and finishing withdrawal no longer force another subscription rebuild. Changing platform key order invalidates that environment. Keep the primary store for configuration, audit and delivery so failures remain atomic. Optional rollups stay independent.
5. **Storage and recovery.** Page and key checks accepted structurally sound databases with unreadable revision data. The drill now reads retained originals, checks recorded sizes and parses models and operation indexes on the disposable copy. The read-only snapshot verifier runs first. Full ciphertext verification runs once on each migrated restore. The test damages each field and checks neither destination is published. This verifies readability and structure, without proving semantic equivalence to an external API contract.

## Additional measurements

Run `bun scripts/measure-storage.ts` on a development machine. The synthetic 135,000-counter layout comparison uses the current table declaration with identical data and no validation triggers. The three variants keep the environment/update index. The two-index variant adds the old start index. Each scan reads all live counters in update order. Space includes the in-memory database pages.

| Layout | MiB | Median scan, ms |
|---|---:|---:|
| Original two indexes | 37.71 | 70.2 |
| Retained update index | 32.29 | 67.2 |
| WITHOUT ROWID with update index | 31.08 | 120.2 |

The wide composite key increases the secondary index cost on the last layout. Keep the rowid layout. The single insert timings vary with host load and give no basis for a throughput claim. The 15,000-resource projection probe measured 1.99 ms for a scan and 0.072 ms for indexed lookups of 50 tag lists. The query plan confirms a covering key lookup followed by a rowid constraint on the virtual table. These are isolated SQL reads. The [qualification run](qualification.md) measures authenticated requests.

A 1,000-delta change against 135,000 counters took about 129–201 ms per new complete snapshot across two Windows development runs. Repeated held receipts skipped that work. These measurements omit network and Rust installation time. Sustained reports can drive synchronous compression on the control-plane request path. Test simultaneous replicas and representative churn before setting poll latency targets. A future delta protocol would need a confirmed base, replay handling, expiry and fallback on missed updates. Reusing an old receipt after new admissions would undercount.

The next storage candidates are compaction scheduling and cold gateway memory. Physical revision rewrites still conservatively advance configuration epochs. Bypassing invalidation based on SQLite storage class alone could hide changed content. Keep bounded maintenance and measure concurrent poll impact before changing those guards. The 60-operation manifest sampled about 2.4 GiB RSS. Exercise real schemas, high-cardinality operation names and history on deployment hardware before choosing capacity limits.

The [subsequent quota and configuration work](../2026-12-23-optimize-quota-and-config/qualification.md) implements negotiated updates and measures generation with repeated and distinct operation indexes.
