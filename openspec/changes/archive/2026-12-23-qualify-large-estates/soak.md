# Distributed gateway qualification

## Measured on 19 December 2026

**Both hour-long tests passed.** The distributed run served 420 scheduled requests per second for 3,600 seconds. The failure and recovery exercise ran concurrently on four logical CPUs in a separate container. These workloads measure different things and their request rates must stay separate. The [recorded results](soak-results.json) include the 54 management observations, latency percentiles and offline recovery check.

| Client | Attempts | Started over 50 ms late | Missed | Incorrect | Small reads p50 / p95 / p99, ms |
|---|---:|---:|---:|---:|---:|
| WSL A | 720,000 | 73 | 0 | 0 | 0.42 / 0.62 / 1.28 |
| WSL B | 720,000 | 46 | 0 | 0 | 0.42 / 0.66 / 1.46 |
| Epsilon | 72,000 | 0 | 0 | 0 | 33.13 / 36.76 / 181.02 |

Every client verified all 14,999 ordinary routes at least once. Median and tail times are approximate logarithmic histogram values, including the tunnel on epsilon. The local clients also checked 6,094 large JSON round trips. Validated small JSON p99 was 1.37 ms on A, 1.57 ms on B and 187.40 ms on epsilon. The remote p99 warrants a direct network test before setting a WAN latency objective.

| Response | Count | Origin behavior |
|---|---:|---|
| 200 successful | 1,458,342 | Correct request identifier and body |
| 400 invalid JSON shape | 6,397 | Blocked before origin |
| 401 missing subscription key | 40,866 | Blocked before origin |
| 502 invalid upstream body | 6,395 | Rejected after reaching origin |

The three origin counters totaled 1,464,737, exactly the successes plus responses rejected after forwarding. Fleet quota counters matched 147,123 successful quota calls. After the last minute closed, SQLite had 1,512,001 telemetry events including one stream. The short 40-second rehearsal had checked before the first minute closed and failed that assertion. After adding a wait for sealed windows and worker persistence, the 100-second rehearsal reconciled 42,000 scheduled calls, 4,086 quota admissions and 42,001 telemetry events.

**Control-plane observations.** The independent client completed 3,560 polls. The slowest took 4.806 seconds against a ten-second deadline. Across 54 edits, the timeout update and dashboard read together took 930 ms median, 1,019 ms p95 and 2,573 ms maximum. Full confirmation on both persisted replicas took 4.114 seconds median, 6.713 seconds p95 and 13.348 seconds maximum. One change exceeded ten seconds end to end. A poll deadline does not bound total convergence. WSL wall time moved backward by about 225 seconds during the run. Durations use monotonic clocks. Clock changes can distort minute buckets, so the aggregate reconciliation is stronger evidence than any individual time bucket.

**Maintenance and recovery.** At 18 minutes, one replica left the NGINX upstream set. All 121 events arrived on the original connection over 120 seconds. There were 48,746 origin calls during the stream after withdrawal. The empty-cache replacement joined and all clients used it. Separately, the estate watcher retried a dropped reload signal and a 1.5 MiB transfer survived removal and re-entry byte for byte. The smaller lifecycle run checked 63,779,632 requests during repeated replica replacement. The five-second test cutoff blocked new admissions after control-plane loss. A local standby recovered the committed route and session in 208 ms after writer termination.

**Storage.** The final core file was 303.25 MiB plus a 10.32 MiB WAL. The separate metrics file reached 576.52 MiB plus an 86.10 MiB WAL. At this cardinality a linear 48-hour extrapolation is about 27 GiB for metrics alone. The hour did not exercise a complete retention cycle. Allow additional room for the WAL, checkpoints, indexes, backups and other workloads. The test process peaked at 2.96 GiB including workers, excluding separate gateway and NGINX processes. The combined container had about 8 GiB in use at a sampled point. Keep the higher control-plane peak from concurrent three-environment qualification in the memory plan.

The core backup was 305,467,392 bytes. WSL B independently opened a scratch copy, checked integrity and foreign keys, verified 270,000 encrypted values and 45,000 revisions, and tested a rolled-back write in 6.44 seconds. Admission stayed disabled. There were seven outbox entries and three test tokens to reconcile. The backup remained local. Independent physical-host recovery, the live epsilon stack, peak capacity, a full retention window and direct TLS draining remain unverified.

## Follow-up with the launcher drain check

The hour's supervisor waited for stream completion and pending reports. The estate launcher had previously stopped the replica immediately after observing NGINX withdrawal. SIGTERM stops configuration polling and requests stream shutdown, so waiting for NGINX alone could lose the tail of a stream or the last reports. The launcher and supervisor now share [wait-drained.ts](../../../realworld/wait-drained.ts). The check starts while the stream is active, waits for zero in-flight requests and open streams, then requires a later report from the same process with empty reporting queues. Legacy replicas without these gauges provide weaker assurance and get a warning and an idle wait.

A separate 300-second run on the same 15,000-route dev target and all three clients passed 126,000 requests with zero misses and errors. The test received all 121 events, with 48,743 origin calls during withdrawal. The replacement rejoined 43.7 seconds after the stream ended. Totals matched 122,059 origin calls, 12,262 quota admissions and 126,001 telemetry events. All 334 independent polls completed within 4.385 seconds. WSL B repeated the backup check. Three focused tests covered missing or stale proof, active work and both reporting queues. The test exercised the shared check against the live test gateway and management API. The actual Podman launcher, its local sign-in and legacy fallback have not been exercised on epsilon.

## Epsilon readiness probes

The existing r8 containers reported unhealthy during preflight. The control-plane image checked port 8080 instead of 18080. The direct gateway image used HTTP on TLS port 8443. The correct URLs returned 200 from inside both running containers, including certificate verification with the mounted CA on the gateway. The portal readiness endpoint on 443 also returned 200. The launcher now overrides both container commands for future deployments. The existing containers and their probe definitions were left unchanged. This check covers endpoint reachability only.

## Topology

The disposable control plane, two Rust dev replicas, the NGINX TLS listener and a separate origin worker run in the APIM Gateway Lab WSL distribution. A and B run Bun on two other WSL distributions. All three share a kernel, clock and physical resources. Epsilon generates remote traffic through a loopback-only reverse SSH forward. The tests do not need access to a deployed gateway, control plane or credentials.

The driver adapts the 3,600-second estate test from `a9dcbb0:tools/production-validation/estate-soak.ts`. It retains payload checks, logarithmic latency histograms, negative cases and per-worker progress. Scheduled arrivals continue independently of completions. A late start exceeds 50 ms. A start delayed over one second or beyond 256 outstanding calls is missed and fails the run. The controller gives all clients a relative start delay. Use monotonic elapsed time for durations and do not subtract wall times from different machines.

The three-environment fixture uses distinct operation indexes. Dev receives traffic on 14,999 ordinary versions and a separate server-sent event stream. One in ten versions validates JSON requests and responses, including nested arrays. Another tenth enforces fleet quota on subscription and route. The remaining versions primarily serve small reads. Clients check status, response content, request correlation and upstream identity. Invalid requests must stop before reaching the origin. Invalid origin responses must produce the gateway's validation error. Local clients also send approximately 500 KiB JSON bodies. Epsilon sends smaller requests.

The supervisor changes a timeout via the management API, reads the dashboard and checks that both gateways have persisted and confirmed the new generation. An independent process measures poll response time. The fleet telemetry series limit is set to 50,000 via the settings API. The production telemetry and quota flush timers run with a separate metrics database. The fixture bulk-loads SQLite and omits unrelated integrations and background jobs.

At 30% of the duration the supervisor opens a stream and reloads NGINX without the serving replica. The stream must deliver all events in order while the remaining replica serves traffic. The supervisor waits for a fresh report with zero held telemetry and queued quota before stopping the drained replica. It starts a replacement with an empty cache and verifies NGINX re-entry. This tests that sequence explicitly. The hour preceded the shared launcher guard. The follow-up exercises that guard directly. The Podman command sequence and direct TLS listener still require a dedicated deployment check.

## Repeat the test

Build the lifecycle runner as described in the [README](../../../README.md). Use a dedicated Linux test host with loopback port 27941 available. Use a fresh private output directory per run. It holds a disposable TLS private key and the synthetic database and matching encryption key. Keep these out of version control.

```bash
out=$(mktemp -d)
openssl req -x509 -nodes -newkey rsa:2048 -days 3 -subj /CN=127.0.0.1 \
  -addext subjectAltName=IP:127.0.0.1 -keyout "$out/lab.key" -out "$out/lab.pem"
docker run --rm --network host --log-driver none \
  -v "$PWD":/repo:ro -v "$out":/out -w /repo apim-lifecycle \
  bun --no-env-file scripts/qualify-scale.ts 5000 60 distinct soak seconds=3600 \
  >"$out/server.log" 2>&1
```

For rehearsal use 10 operations and `seconds=100`. As soon as the log shows `awaiting-clients`, run these in three separate terminals. The local distributions must share the lab's loopback interface. On the remote machine place only the standalone client script and public test certificate in a private temporary directory. The SSH client must be able to reach the lab listener on its own loopback. Verify the certificate is valid on all machines.

```bash
bun --no-env-file scripts/estate-soak.ts A "$out/lab.pem"
bun --no-env-file scripts/estate-soak.ts B "$out/lab.pem"
ssh -o ExitOnForwardFailure=yes -o ServerAliveInterval=20 \
  -R 127.0.0.1:27942:127.0.0.1:27941 "$remote" \
  "cd '$work' && bun --no-env-file estate-soak.ts epsilon lab.pem"
```

After the run, use a separate machine with the checkout or a bundled recovery script and the matching migration directory. Use only the backup and matching key from this disposable run. Inspection copies the database to scratch space, runs integrity, foreign key, revision, decryption and rollback checks, and leaves admission disabled. Bring the resulting JSON back to the reporting machine.

```bash
bun --no-env-file scripts/soak-recovery.ts recovery.sqlite recovery.key 5000 > restore.json
bun --no-env-file scripts/soak-report.ts "$out/server.log" restore.json 3600 5000 200 20
```

The report accepts the intended duration, family count, rate per local worker and remote rate. Check its exit code. The run must contain all three client reports, expected status counts, matching origin, quota and telemetry counts, membership changes and a successful recovery check. Preserve failed attempts separately. The supervisor's own pass covers local backup verification only.

## Independent tests

Run `bash scripts/test-edge.sh` for the actual estate watcher, deliberately dropped reload signal and uninterrupted byte comparison. The distributed test uses the estate proxy directives with a test-only loopback listener and controlled reloads. Run the existing resilience suite with its own disposable network and the production gateway image from the same source.

```bash
docker run --rm --network none -e LIFECYCLE_LOAD_SEC=3600 \
  -v "$PWD":/repo:ro -w /repo apim-lifecycle \
  bun test --timeout 3700000 ./lifecycle/resilience.test.ts
```

The resilience suite uses a smaller management-created estate. It checks continuous calls and a separately registered replacement, then stops the control plane to test expiry with a five-second test cutoff. Its second case crashes the writer and checks the standby on the same host. Its throughput must be reported separately from the scheduled TLS workload.
