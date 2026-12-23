# Control storage qualification | 14 December 2026

## What passed

The reference runs used WSL Linux, Bun 1.4.2, a Rust 1.100.1 release build and nginx 1.24 on ephemeral loopback ports. The repository's lifecycle harness ran directly with an extracted nginx binary. No shared stack or production files participated. Both runs created their own data and keys.

| Measurement | 10 operations | 60 operations |
|---|---:|---:|
| Main file after seed, before FTS and quota | 173.53 MiB | 217.58 MiB |
| Main file including search and live counters | 219.27 MiB | 332.04 MiB |
| Full search projection | 642 ms | 2,020 ms |
| HTTP catalog, median of three warm reads | 38.9 ms | 43.6 ms |
| HTTP facets, one request | 56.8 ms | 72.5 ms |
| Cold dev projection | 1,689 ms | 3,533 ms |
| Encoded gateway document | 50,426,561 bytes | 163,676,561 bytes |
| First persisted gateway confirmation | 1,018 ms | 3,053 ms |
| Control process RSS observed at manifest creation | 913 MiB | 2,462 MiB |
| One-route delta poll body, including quota receipt | 2,864 bytes | 10,414 bytes |
| Verified backup | 2,858 ms | 5,025 ms |
| Independent local copy and verification | 2,575 ms | 4,577 ms |
| Offline gateway recovery | 1,130 ms | 2,128 ms |

The earlier schema 36 run measured 52.6 and 63.7 ms for the same catalog calls and 2,161 and 2,725 ms for verified backup. Schema 37 spends extra time decoding and validating retained revision data on both restores. Timings are observations on a shared development machine. RSS is sampled at one point and can grow further under concurrent work.

Each environment has 5,000 families, 15,000 deployed versions, 45,000 subscriptions and 45,000 policy entries. The 45,000 revisions are shared. Each catalog call was made through HTTP as one consumer, with three distinct consumers per API, after rebuilding the full search index. The test checks the first 50 cards, operation counts, total, truncation and the last page. The earlier 6.4-second review was a Windows handler probe with a 2,000-candidate ceiling and no populated search index. Treat that baseline separately.

Each gateway had to hold all 135,000 dev quota windows without incomplete enforcement, serve an authorized request through nginx, deny a request without a key, apply a delta below 64 KiB and recover with the control plane offline. Both recovery copies had to verify all 270,000 encrypted values and 45,000 retained revisions. Both destinations were local to this test host.

## Upgrade rehearsal

A separate Windows Bun 1.4.5 run used a disposable 60-operation database seeded through schema 35 with original compression and uncompressed model and index fields. The test opened an isolated fixture at that historical migration boundary, applied the production upgrader, checked all foreign keys and compared resource, revision, placement, release, subscription and policy counts. Counts remained 15,000 / 45,000 / 45,000 / 45,000 / 135,000 / 135,000.

The 1,041.67 MiB source upgraded in 1.66 seconds through schema 37. Calling the bounded compactor repeatedly to simulate successive maintenance passes took 6.26 seconds for all 45,000 rows. The live database occupied 1,053.42 MiB with 214,603 reusable pages (838.29 MiB). VACUUM INTO produced a 209.20 MiB snapshot, verified by a disposable restore with the matching key. This exercise excluded the full search projection and quota population. The hourly maintenance job processes one bounded batch per pass. It never schedules a whole-database vacuum.

## Reproduction and fault cases

* Run `bun scripts/measure-storage.ts` on Bun with SQLite FTS5 for disposable index, quota and tag comparisons. See the [critical review](follow-up.md) for what the measurements cover.

* Run `bun test ./test/storage-integrity.test.ts ./test/migration.test.ts ./test/scale.test.ts ./test/dashboard.test.ts ./test/catalog.test.ts` on a development checkout. The cases cover failed writes and restart, pending withdrawal, failed and repaired migrations, direct database guards, no-op invalidation, Unicode compaction, snapshot reuse, changed counters, expiration, and a legacy peer. The capacity test checks 45,000, 90,000, 135,000 and 200,001 windows. The last must signal incomplete totals.
* Run `bun run test`, `bun run typecheck`, `openspec validate --all --strict` and `lake build` under formal. On Linux run the locked release Rust tests and Clippy with warnings denied.
* Run `bash scripts/lifecycle.sh` to build the lifecycle image and execute the real gateway suite. Run `docker run --rm -v "$PWD":/repo:ro -w /repo apim-lifecycle bun scripts/qualify-scale.ts 5000 10` and repeat with 60. Alternatively set APIM_GATEWAY_BIN to the release executable and place nginx and Bun on PATH in an isolated Linux test environment.

## Operating limits

These are correctness and sizing checks on a synthetic fixture. The three reusable REST definitions have no large body schemas. The measurements exclude accumulated history, sustained mixed management and gateway traffic, full-fleet simultaneous restarts, cross-host replication and external failover. Each changed aggregate set still requires a new snapshot. Test realistic quota churn and report lag, realistic contracts, cold and warm memory, write latency, disk headroom and recovery objectives on the target hardware before admitting production traffic.

Retain the 50,000 eligible candidate ceiling with explicit overflow. Keep the 100,000-entry limit for legacy quota clients and the lower configured limit where applicable. A current client has ceilings of 200,000 live counters and 64 MiB uncompressed quota JSON. Incomplete totals cause quota-dependent admissions to fail closed. Clients that lack a verified in-memory receipt must acquire a baseline again.

## Verification record

* The final Windows run passed 1,279 control-plane and shared tests and 445 UI tests. Two tests requiring an explicitly configured real Kafka broker were skipped. Type checking and the UI production build passed. Vite reported large chunks.
* The Linux release suite passed 575 Rust tests with one profiling benchmark ignored. Clippy passed with warnings denied. Two consecutive final Linux lifecycle runs passed all 56 tests through the native harness in 52.83 and 54.36 seconds.
* A repeat run initially reported 20-second activation timeouts in tests that recorded 0.8–1.5 seconds elapsed. These broke later tests that needed the issued key. The harness now uses monotonic elapsed time and reports the last observed subscription state. The timeout remains 20 seconds. The discrepancy was intermittent and its underlying cause was not independently established.
* Lean built all 25 jobs. Strict OpenSpec validation passed all 43 items.
* No deployment, external Kafka broker, external failover or production database was used.
