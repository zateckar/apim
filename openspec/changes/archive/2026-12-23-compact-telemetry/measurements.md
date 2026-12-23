# Compact telemetry qualification

## December 22 direct repeat

**The one-hour repeat passed.** The same schedule on WSL A, WSL B and epsilon produced exactly the reference counts for requests, status codes, quota, origins and policy edits. Each driver reached all 14,999 ordinary routes. There were zero late starts, missed starts or incorrect responses. One stream completed through the drain while the other replica served 48,748 origin requests. The earlier socket closure remains unexplained.

| Final live allocation | December 19 original | December 22 compact | Reduction |
| --- | ---: | ---: | ---: |
| Main metrics file | 576.52 MiB | 69.70 MiB | 87.91% |
| Metrics WAL | 86.10 MiB | 11.57 MiB | 86.56% |
| Combined | 662.61 MiB | 81.27 MiB | 87.73% |

The measurements were taken after the last minute settled, before backup and shutdown. WAL size varies during checkpoints. Across 54 observations at policy edits the largest compact WAL sample was 13.68 MiB. The compact database used 17,844 pages of 4,096 bytes with no free pages.

All 1,512,000 scheduled calls and the stream reconciled against 1,147,225 samples over 61 minute labels. Thirteen bounded slices matched status counts, 1,464,737 origin calls, backend counts, byte totals, histogram totals and retained popularity. Quota matched 147,123 admissions. The five-minute dashboard returned 89,635 persisted requests and 126,000 for the preceding period. Both full summaries matched and SQL independently verified the minute counts. The wide dashboard check returned 262,379 requests, explicitly truncated with no previous total. Treat this value as a lower bound.

Management completed 3,595 independent polls, the slowest in 4.523 seconds. The median for a policy edit plus dashboard read was 619 ms against 930.5 ms in the reference, with p95 of 663 ms against 1,019 ms. The same gateway image was used. The control-plane workspace had advanced from core schema 40 to 41, including unrelated usage coverage changes. The paired storage comparison below isolates the metrics layout. The repeat's control-plane peak was 3,845,956 KiB versus 3,099,244 KiB originally. Do not infer a process memory improvement from file savings.

The separate resilience test checked 66,971,224 requests. WSL B verified 270,000 encrypted values and 45,000 revisions on a copy of the core backup in 6.154 seconds, with admission disabled. The temporary epsilon driver, public certificate and both logs were removed.

## Live workload

The [December 19 baseline](../qualify-large-estates/soak.md) used 5,000 families, three versions, three revisions and 60 distinct operations. Two Rust replicas served 15,000 routes in dev behind NGINX. Each WSL client scheduled 200 calls per second and the third scheduled 20. The workload included validation, invalid requests and upstream responses, missing keys, quota, concurrent policy edits, a streaming exchange and replica replacement. The separate resilience test ran on four logical CPUs. Its request count is excluded from all telemetry figures.

The December 21 relay run used the same request schedule with the third driver running locally over a loopback-only SSH round trip through epsilon. It passed, including 1,512,001 recorded events, 147,123 quota admissions, 1,464,737 origin calls, 55 edits and a 4.948 second slowest independent poll. Two requests started more than 50 ms late. The metrics file used 73,052,160 bytes and WAL used 15,009,192 bytes at final accounting. Do not compare relay latency with direct epsilon latency.

**The first direct epsilon rerun failed.** Epsilon saw a socket close during fetch of validated POST `epsilon-21606` about 0.3 seconds into replica withdrawal. The temporal overlap does not establish a cause. The driver did not retry the POST. All 1,512,000 attempts were scheduled, with zero missed starts and one failed exchange. The two-minute stream completed. The zero-error assertion stopped final accounting, so this run contributes no full-hour size claim. The sample below predates the failure.

## Paired storage comparison

A SQLite snapshot from the first direct rerun contained ten complete minutes starting on December 21 at 19:34 UTC. Replaying all 193,214 absolute samples into two new SQLite files isolated the format change from differences in which replica served a request. The original layout included its four lookup indexes and schema-039 popularity triggers. Both files were checkpointed before measuring.

| Same 252,000 requests | Main file |
| --- | ---: |
| Original | 102,019,072 bytes |
| Compact | 14,225,408 bytes |
| Reduction | 86.06% |

Every resource and minute matched before percentile interpolation, including both histograms, bytes, maxima, duration sums, backend denominators and outcome groups. The ten-minute p95 was 0.241 ms overall and 0.238 ms for the gateway. The reference contained 243,057 served requests and 8,943 gateway rejections.

## Accelerated retention exercise

The offline tool repeated that ten-minute sequence with fresh timestamps, keeping the identities and series distribution fixed. It used the compact writer in hourly transactions to measure allocated SQLite pages. It did not simulate 48 hours of gateway or WAL behavior. Only the ten-minute comparison wrote both layouts.

| Check | Result |
| --- | ---: |
| 48 hours of minute detail | 72,576,000 requests in 55,645,632 samples |
| Main file after checkpoint | 3,486,183,424 bytes (3.25 GiB) |
| Sample table | 2,755,059,712 bytes |
| Series lookup index | 728,178,688 bytes |
| After removing and replacing ten minutes | 3,486,724,096 bytes |
| Optional archive for one complete hour, table and index | 3,584,000 bytes (3.42 MiB) |

The file passed SQLite quick_check after archiving. Across 147 bounded retention transactions, the completed hour retained 1,512,000 requests across 14,999 resources and 20,780 resource/outcome/status combinations. All per-API counts, bytes, maxima and histogram bins matched. Duration and backend sums matched within 0.000001 ms. Subscription and replica identifiers expired with the minutes.

An independent replay using the relay sample stored 54,156,960 samples for the same 72,576,000 requests in 3.17 GiB. Both replays stay under the provisional 5 GiB target for retained data. This workload has one busy environment, stable identifiers and a repeatable traffic mix. New subscriptions, restarts, longer identifiers, multiple busy environments and new statuses can raise the footprint. Reserve additional space for WAL and checkpoints. A 5 GiB hard page limit is not a general sizing recommendation.

## Reading the dashboard

The existing 200,000-row cap still applies per environment and time window. A single estate read for the full busy hour returns a flagged lower bound and suppresses the previous-period comparison. Five-minute slices cover the hour without crossing that limit. The limit applies after publisher and selected-resource filters.

On the archived replay database the ten-minute read for all 14,999 resources returned the same 252,000 requests as an unfiltered administrator read. The final scoped query used the ordered window and integer series keys. A 128-resource hour returned 9,258 samples and 12,288 requests in 12 ms in one local check. A separate relay sample took 2,138 ms for the earlier series-first query and 12 ms for the new query. These timings are observations without a controlled cache state.

## Reproduction

Use the [distributed qualification procedure](../qualify-large-estates/soak.md) with a fresh metrics file. During the run, capture an isolated metrics-only snapshot with SQLite VACUUM INTO after twelve consecutive minute labels have been persisted. Use only a synthetic qualification fixture. The replay creates a new scratch directory and writes several GiB there.

```sh
bun scripts/telemetry-replay.ts captured-metrics.sqlite new-scratch-directory 48
bun scripts/soak-report.ts server.log restore-B.json
```

The [recorded results](results.json) contain aggregate measurements only. The original [reference run](../qualify-large-estates/soak-results.json) used the same schedule and gateway profiles.
