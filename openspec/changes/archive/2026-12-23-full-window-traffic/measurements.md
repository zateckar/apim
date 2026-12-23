# Full-window traffic and graceful reload qualification

## Dashboard replay

The Windows Bun 1.4.5 replay repeated ten complete minutes from the [direct soak capture](../compact-telemetry/measurements.md) 288 times. Each copy had 193,214 samples from 252,000 requests across 14,999 dev resources. The resulting 55,645,632 samples represented 72,576,000 requests. The first ten minutes were compared with the original storage format before replication. SQLite copied the remaining compact samples under new minute keys with counter triggers enabled.

The run used a disposable control plane, the real dashboard route and a fixed clock just before the end of the last minute. Every minute's request counts, outcome categories and displayed p95 matched the raw reference. Checks also covered the full summary, top ten identifiers, counts and p95, and the previous summary where retention supported it. Percentiles use the existing histogram approximation.

| Read | Requests | Previous | Elapsed ms |
| --- | ---: | ---: | ---: |
| Historical capped query and folds | 260,650 | — | 171 |
| Dashboard, 48 hours | 72,576,000 | Outside retention | 168, 142, 128 |
| Dashboard, 24 hours | 36,288,000 | 36,288,000 | 110 |
| Dashboard, one hour | 1,512,000 | 1,512,000 | 36, 32 |

The capped comparison read 200,000 samples spanning just 11 minute labels. It timed the SQL and grouping alone. The new route times include in-process dispatch, worker messaging and JSON parsing with a small test catalog and populated summaries. They exclude browser rendering and network latency. A separate reader check removed the newest four-minute block inside a rolled-back transaction. One-hour, 24-hour and 48-hour totals and comparisons remained correct in 115, 185 and 222 ms respectively. SQLite `quick_check` returned `ok`.

| Resource scope | 48-hour dashboard aggregation ms | 48-hour health aggregation ms |
| ---: | ---: | ---: |
| 1 | 26 | 25 |
| 50 | 964 | 209 |
| 1,000 | 1,097 | 355 |
| 14,999 | 314 | 862 |

These are individual local reader measurements. Each scope was checked against the corresponding subset of the original ten minutes, including the sum of the health sparkline for every selected API. Small selections can use the series index. Intermediate selections decode detailed summaries for the matching resources. When the scope covers every stored series, the dashboard can use the estate ranking after verifying ownership in the same snapshot.

### Space and backfill

The checkpointed replay grew from 3,535,908,864 to 3,714,412,544 bytes, an increase of **170.23 MiB (5.05%)**. The final rebuild of 289 ten-minute intervals took 107.2 seconds in an offline loop. The first and last intervals were partial. Production yields between intervals, so backfill may take longer. Readers stream unindexed detail during this time. The earlier compact replay used a different insertion order. The size delta above uses the same detail file throughout.

These results cover one active environment with repeated traffic distribution. They do not measure changing cardinality, simultaneous cold reads, production WAL growth, or 48 hours of live ingress. The full backend run during development passed 1,348 tests with two real-broker tests skipped. After the final reader changes, 141 focused backend tests passed. The UI suite passed 494 tests.

Run on a disposable snapshot and a fresh destination directory.

```sh
bun --no-env-file scripts/telemetry-replay.ts capture.sqlite scratch 48 --dashboard
bun --no-env-file scripts/qualify-dashboard.ts scratch/compact.sqlite
```

## Socket closure during graceful reload

The WSL probe sent unique TLS HTTP/1.1 POSTs through a loopback TCP relay with 16 ms delay each way. Four sequential request lanes ran across confirmed worker generations. It compared each failed request ID with both the NGINX access log and origin receipts. There were no application retries.

| NGINX | Client connection policy | Reloads | Attempts | Failed | Received by origin |
| --- | --- | ---: | ---: | ---: | ---: |
| 1.26.3 | Reuse, no reload | 0 | 1,007 | 0 | 1,007 |
| 1.26.3 | Reuse | 60 | 2,956 | 190 | 2,766 |
| 1.26.3 | Fresh connections | 30 | 915 | 0 | 915 |
| 1.30.8 | Reuse | 60 | 2,970 | 186 | 2,784 |
| 1.30.8 | Reuse, one-second grace | 60 | 2,921 | 0 | 2,921 |
| 1.30.8 | Grace read from estate template | 120 | 6,017 | 0 | 6,017 |

All 376 failed requests were absent from both logs. No origin duplicates occurred. The final run logged 5,533 requests on reused connections. The controls support a race between HTTP/1.1 socket reuse and idle connection closure during graceful worker shutdown. The original epsilon exchange had no equivalent per-request capture, so its exact cause is unconfirmed. An arbitrary transport failure remains ambiguous for a POST.

The public TLS listener now uses [NGINX keepalive_min_timeout](https://nginx.org/en/docs/http/ngx_http_core_module.html#keepalive_min_timeout), available from 1.27.4. The isolated estate test also recovered a dropped reload signal, withheld traffic from an excluded replica, restored it, and verified a 1,572,864-byte transfer byte for byte across both changes. These tests did not repeat the remote hour-long soak or qualify HTTP/2 socket reuse.

Run in a disposable Linux Docker lab with local port 28751 free. The first command requires the previously built qualification image.

```sh
bun scripts/qualify-reload.ts apim-ready-hour baseline 30
bun scripts/qualify-reload.ts apim-ready-hour reload 60
bun scripts/qualify-reload.ts apim-ready-hour fresh 30
bun scripts/qualify-reload.ts nginx:stable-alpine reload 60
bun scripts/qualify-reload.ts nginx:stable-alpine grace 120
bash scripts/test-edge.sh
```
