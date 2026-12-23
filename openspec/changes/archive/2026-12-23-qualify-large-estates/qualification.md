# Gateway and SQLite qualification for 5,000 families per environment

**SQLite handled this fixture with a single writer.** The largest measured checkpointed core file was 370.1 MiB. The control process peaked at 5.27 GiB during concurrent changes. Budget separately for gateway memory, validators, telemetry, audit history, the WAL, migration scratch space and backups. These observations establish local correctness and sizing for the fixture. They do not establish production throughput or availability.

For the follow-up with 1,512,000 scheduled requests, see the [hour-long qualification](soak.md). It exercises two dev replicas, remote and local clients, blocking body validation, a stream across replacement and a separate metrics store.

## Reproduce the workload

Run the [README commands](../../../README.md) with the Linux lifecycle image built from this checkout. The disposable WSL lab used Bun 1.4.5, release Rust gateways, local storage, loopback and Docker with external networking disabled. Measurements are individual observations on a shared host except for the median of three warm catalog reads.

[The fixture](../../../scripts/qualify-scale.ts) inserts 5,000 families with three deployed versions each. Dev, test and prod share 45,000 stored revisions. Each environment has 15,000 routes, 45,000 policy entries and 45,000 active subscriptions. Each subscription has two keys. Dev starts with 135,000 quota windows. The three consumers overlap. Each version has one product. The long variant pads each operation summary to 500 ASCII bytes. Distinct operation identifiers vary by version. The definitions contain no body validation schemas and compress well.

## Single dev gateway through NGINX

Both runs used schema 39. The control plane rendered an independent reference, then the poll worker served the gateway. Confirmation times include waiting for persisted and observed digests. Both runs checked permitted and denied calls, quota patch and receipt, verification of all 270,000 encrypted values and 45,000 revisions on backup and local replica, and startup from disk with the control plane stopped.

| Measurement | 10 operations, shared | 60 operations, distinct, long |
|---|---:|---:|
| Checkpointed core with full search and dev counters | 225,558,528 B | 380,456,960 B |
| Warm catalog median / facets | 41.5 / 54.0 ms | 41.5 / 46.4 ms |
| Cold reference projection | 2,133 ms | 4,647 ms |
| Full document / 4 MiB parts | 40,376,561 B / 10 | 108,109,961 B / 26 |
| Initial confirmation wait | 3,540 ms | 7,590 ms |
| Single-route rebuild / delta response | 82 ms / 2,194 B | 159 ms / 6,514 B |
| Change confirmation wait | 1,581 ms | 3,165 ms |
| Verified backup / verified local replica | 2,553 / 2,255 ms | 7,155 / 6,649 ms |
| Offline gateway recovery | 1,132 ms | 2,134 ms |

Operation summaries remain searchable in management. Removing them from runtime bindings keeps the long case within the 512 MiB full-document budget. An incremental transfer still requires the gateway to reconstruct and compile the document. The estimated on-disk snapshot headroom accounts for encoded unique artifacts and excludes certificates and metadata.

## Concurrent policy changes and recovery

The mixed runs used the checkout with schema 40, one Rust gateway per environment and direct HTTP traffic to each. The fixture changed a timeout in all three environments by SQL for at least 60 seconds. Each round waited for changed, persisted and confirmed digests. It restarted all three gateways with empty caches against the warm control plane. Calls ran during policy edits and after each startup. The [independent process](../../../scripts/scale-poll-probe.ts) timed poll responses with a 10-second deadline. A poll response does not include subsequent part downloads and activation.

| Measurement | 60 distinct operations | 60 distinct operations, long |
|---|---:|---:|
| Checkpointed core with search and dev counters | 295,661,568 B | 388,055,040 B |
| Cold dashboard / all gateways ready | 439 / 10,730 ms | 382 / 11,796 ms |
| Policy rounds / dashboard range | 16 / 405–2,230 ms | 17 / 376–430 ms |
| Independent polls / slowest response | 60 / 5,707 ms | 61 / 6,510 ms |
| All gateways ready on restart | 3,318 ms | 3,292 ms |
| Allowed / refused / origin calls | 6,984 / 6,984 / 6,984 | 7,446 / 7,446 / 7,446 |
| Maximum control-loop timer gap | 2,250 ms | 432 ms |
| Control process peak RSS including workers | 4,474,336 KiB | 5,523,284 KiB |

The dashboard can return pending convergence during a cold build. A response time measures the page request, not the freshness of every summary. The mixed test bulk-loads SQLite and bypasses normal job timers and publication. A cold transactional publication can still occupy the writer while checking the selected target documents. The transaction guard covers release paths. Other changes that grow a document can still encounter delivery refusal.

## Separate checks and release limits

- With four alternating quota clients, 135,000 windows and 60 rounds of 1,000 deltas, the WAL test delivered 60 patches and zero full responses during churn, totaling 1,938,272 bytes. Median processing was 5.49 ms and p95 was 20.86 ms. Measure end-to-end admission lag separately.
- The NGINX test dropped the first reload signal, then observed removal and re-entry through TLS. The Linux lifecycle suite passed 56 tests including partition, expiry and recovery checks. The managed estate launcher uses a 120-second confirmation cutoff. A single-replica environment can lose service while drained.
- Before a production rollout, exercise the actual topology and validators, concurrent management writes, sustained telemetry and quota pressure, long-lived stream draining and restore on another host. Test one replica unavailable at peak traffic. The deployment script was not run against a live estate.
