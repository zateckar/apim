# Scale and recovery qualification

13 December 2026. Passed the disposable reference matrix on Linux in the local WSL Docker lab. The measurements below come from the same lifecycle image built for the integration suite. They are individual observations on a shared machine.

## Estate and results

The script seeds 5,000 families with three active versions and three revisions per version. Across dev, test and prod this gives 45,000 releases, 45,000 retained revisions, 135,000 policy entries, 135,000 subscriptions and 270,000 encrypted key slots. Each environment has 15,000 routes and 45,000 active subscriptions. One Rust replica serves dev behind nginx. The smaller case also warms test and checks that a dev edit leaves the test object intact.

| Observation | 10 operations per version | 60 operations per version |
|---|---:|---:|
| Checkpointed core, bytes | 309,239,808 | 1,092,268,032 |
| Idle expiry / backfill, ms | 1.49 / 0.06 | 1.26 / 0.06 |
| First dev projection, ms | 1,936 | 3,616 |
| First manifest, ms | 116 | 252 |
| Full document, bytes | 50,426,561 | 163,676,561 |
| Parts | 13 | 40 |
| Wait for persistence and acknowledgement, ms | 1,017 | 3,043 |
| One-route rebuild, ms | 130 | 386 |
| Full-order delta before reuse, bytes | 1,022,743 | 1,030,293 |
| Negotiated delta, bytes | 2,781 | 10,331 |
| Wait for change acknowledgement, ms | 2,075 | 3,673 |
| Verified backup including primary drill, ms | 1,812 | 2,646 |
| Replica including its own drill, ms | 1,093 | 1,870 |
| Offline gateway restart through successful request, ms | 1,133 | 2,128 |

The acknowledgement timers start after projection and initial process startup. They include poll cadence and observation delay. The offline restart timer includes process startup and reading the authenticated cache with the control plane stopped. The larger run sampled 2,488 MiB of Bun process RSS after constructing its manifest. This is neither an upper bound nor a whole-estate memory measurement.

Both runs checked the route and subscription counts, a permitted request and a denied request, persistence, the target digest reported back to the control plane, one changed route and no changed subscriptions, an actual delta under 64 KiB, both restore drills and offline serving. Both copies verified 270,000 encrypted values. The drills validate SQLite and the supplied key. They do not measure recovery of external systems.

## Reproduction and fault checks

1. Run `bash scripts/lifecycle.sh` on a Linux Docker host to build the lifecycle image and exercise the real gateway. Run `bash scripts/test-edge.sh` for the estate readiness watcher. This is a separate, isolated TLS nginx with a synthetic readiness responder and an operator drain marker.
2. Run `docker run --rm -v "$PWD":/repo:ro -w /repo apim-lifecycle bun scripts/qualify-scale.ts 5000 10` and repeat with 60. The scheduled resilience workflow runs both sizes. All generated databases, keys and cache files are disposable.
3. Run `bun test ./test/scale.test.ts ./test/contracts.test.ts ./test/revisions.test.ts` to exercise the failure paths, including missing targets, rejected audit and quota writes, quota replay after restart, stale generation and revoked token reads, the telemetry writer and outage, filtering over 200,001 unrelated rows, compressed source correction and cloning, orphan cleanup, rotation, archive verification and the isolated inspection command.
4. Run the full Bun tests, TypeScript checks, strict OpenSpec validation, `lake build` under `formal`, and the locked release Rust tests and Clippy on Linux.

## Release boundary

This establishes delivery and recovery for the modeled fixture. It does not certify a production service level. The fixture normalizes three reusable REST definitions without body schemas, then seeds the database directly. It does not exercise large schema assets, accumulated audit and outbox history, sustained mixed management and gateway traffic at this size, every target restarting together, remote storage or an external failover. Projection and dashboard queries still do synchronous work. Repeated changes can invalidate an in-progress transfer. Poll lag rises with quota backlog. Budget disk space independently and measure representative contracts, concurrent updates, cache replacement, recovery objectives and headroom on the deployment hardware before admission.

## Verification record

- Strict OpenSpec validation covered all 42 items. Lean completed 25 build jobs. TypeScript and the executable inventory checks passed.
- The full Bun run passed 1,253 control-plane and shared tests and 445 UI tests. Two tests requiring an explicitly configured real Kafka broker were skipped. After adding the final clone, capacity and cleanup checks and moving recovery ahead of auth setup, the affected scale, contract and revision suites passed all 43 tests. These totals overlap.
- The Linux release Rust suite passed 574 tests with one profiling benchmark ignored. Clippy passed with warnings denied. The 56 lifecycle tests and the independent nginx readiness, drain and re-entry check passed again after the recovery change.
