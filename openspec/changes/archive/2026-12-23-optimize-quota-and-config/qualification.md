# Quota and configuration qualification

Local development runs, December 2026. All databases, keys and caches were disposable.

## Sustained reporting

Run with Bun from the repository root. Add `--wal` for a temporary SQLite file. The `full` argument selects a gzip-only reader on the same implementation.

```sh
bun scripts/measure-quota-traffic.ts full --wal
bun scripts/measure-quota-traffic.ts --wal
bun scripts/measure-quota-traffic.ts full
bun scripts/measure-quota-traffic.ts
```

Four simulated replicas take turns on Windows (Bun 1.4.5). Each obtains a complete baseline before sampling. Each of 60 measured polls advances 1,000 out of 135,000 live counters, overlapping the previous poll by 500. The timer includes sequenced acceptance, quota response construction and consolidation every fourth poll. Response JSON serialization, simulated receiver checks and the four final catch-up polls are outside the timer. The test checks the checksum, receipt, key coverage and expected changes after every response, then verifies 135,000 persisted rows with a sum of 195,000.

| SQLite | Delivery | Median ms | p95 ms | Quota JSON bytes over 60 polls |
|---|---|---:|---:|---:|
| Memory, before changes | Full | 163.74 | 396.84 | 65,960,740 |
| Memory | Full | 124.00 | 211.90 | 65,960,740 |
| Memory | Patch | 2.39 | 20.10 | 1,938,272 |
| WAL | Full | 131.89 | 203.76 | 65,960,740 |
| WAL | Patch | 4.67 | 28.07 | 1,938,272 |

All 60 measured responses used patches when negotiated. They used 97.1% fewer serialized quota bytes. A separate WAL run measured medians of 158.23 and 4.82 ms and p95 of 309.67 and 29.65 ms respectively. The host was shared. These are control-plane measurements with a fixed clock. They exclude HTTP, concurrent queuing and Rust installation. Expiry, restarts and slow readers outside the history budget still incur a full read. Over 2,000 distinct changed keys between seals also force fallback. Small snapshots continue to use arrays.

## Configuration generation

Run in the Linux lifecycle harness with nginx and the release gateway available, as described in the [operator guide](../../../../README.md).

```sh
bun scripts/qualify-scale.ts 5000 10
bun scripts/qualify-scale.ts 5000 60
bun scripts/qualify-scale.ts 5000 60 distinct
```

The WSL Linux run (Bun 1.4.2) used 5,000 families, three versions per family, three revisions per version, 15,000 active routes and 45,000 subscriptions per environment. Peak is process high-water RSS through the first manifest, including fixture setup, search indexing and verification, before starting the gateway. It excludes later rebuilds, backup and gateway memory. The distinct fixture gives each version its own operation names.

| Operations per version | Indexes and stage | Cold build ms | Manifest ms | Peak MiB | Document bytes | Parts |
|---|---|---:|---:|---:|---:|---:|
| 60 | Repeated, before changes | 3,532 | 279 | 2,441 | 163,676,561 | 40 |
| 60 | Repeated, optimized | 3,324 | 398 | 943 | 163,676,561 | 40 |
| 60 | Repeated, confirmation run | 2,476 | 282 | 976 | 163,676,561 | 40 |
| 60 | Distinct, streaming before verification reuse | 3,418 | 338 | 2,037 | 168,409,961 | 41 |
| 60 | Distinct, optimized | 4,221 | 346 | 1,679 | 168,409,961 | 41 |
| 10 | Repeated, optimized | 1,747 | 115 | 496 | 50,426,561 | 13 |

Repeated indexes reduced peak RSS by 60–61% relative to the original build. The distinct comparison isolates discarding byte-identical verification routes after rendering them independently. That step reduced peak RSS by 17.6%. Build and manifest timings varied, including slower samples. Capacity planning should include distinct schemas, gateway processes, retained histories and simultaneous environments. Measure these on deployment hardware before choosing memory limits.

Each optimized scenario confirmed installation and a small configuration delta through the Rust gateway. The test checked subscription access and anonymous refusal through nginx, observed a new quota window (135,001 keys) and a subsequent receipt with no second baseline, verified 270,000 encrypted values and 45,000 revisions in backup and local replication, and exercised offline recovery. Separate tests check exact canonical JSON and hashes across a multibyte transfer boundary, retry, failed consolidation, expiry, clock reversal, history eviction, mixed readers and snapshot size limits.
