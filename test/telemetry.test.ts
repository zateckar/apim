import { afterEach, beforeEach, describe, expect, test, setDefaultTimeout } from "bun:test";
import { CONFIG_VERSION } from "../shared/config-doc.ts";
import { pruneOldRows } from "../control-plane/src/telemetry.ts";
import {
  addBuckets,
  BUCKET_COUNT,
  bucketIndex,
  emptyBuckets,
  GATEWAY_REJECTIONS,
  LEGACY_BUCKET_COUNT,
  OUTCOMES,
  percentile,
  SERVED_OUTCOMES,
  widenBuckets,
  windowStartOf,
  type Outcome,
  type TelemetryReport,
  type TelemetrySeries,
} from "../shared/telemetry.ts";
import { makeCp, poll, publishApi, setFleetSettings, type TestCp } from "./helpers.ts";
import { FIXTURE_DIR, FIXTURE_ORIGIN, Normaliser, writeArtifacts, writeFixture } from "./fixtures.ts";

// The fixture test publishes every API the gateway's tests call, about five seconds' work on a busy machine.
setDefaultTimeout(30_000);

/**
 * G4. The decision that everything else rests on: a report is **absolute per (window, series)**
 * and the flush **replaces**, so a re-sent report is idempotent — which matters because a lost
 * response is the normal outcome of a control-plane restart (review V1-01).
 */
let cp: TestCp;

beforeEach(() => {
  cp = makeCp();
});
afterEach(() => {
  cp.close();
});

const CLOSED_WINDOW = windowStartOf(Date.now() - 120_000);

/**
 * A definition whose single operation is one path segment, for the tests below that encode what
 * the backend should do into the URL — a status to return, an encoding to use. The default fixture
 * declares named paths, and the gateway refuses a path its contract does not declare, so these
 * need a contract that says "one segment, whatever it is".
 */
const STATUS_IN_PATH_SPEC = {
  swagger: "2.0",
  info: { title: "status-in-path", version: "1.0.0" },
  host: "example.test",
  basePath: "/",
  schemes: ["https"],
  paths: {
    "/{segment}": {
      get: {
        operationId: "bySegment",
        parameters: [{ name: "segment", in: "path", required: true, type: "string" }],
        responses: { "200": { description: "ok" } },
      },
    },
  },
};

/**
 * One series, with the latency attribution filled in from the totals it already states.
 *
 * Here so the fixtures below say what they are testing rather than restating three fields nobody
 * in them cares about — and so adding a fourth is one edit rather than nine.
 */
function seriesOf(partial: Partial<TelemetrySeries> & { count: number }): TelemetrySeries {
  return {
    resourceId: "",
    subscriptionId: "",
    outcome: "ok",
    status: 200,
    durationMsSum: partial.count,
    durationMsMax: 1,
    bytesIn: 0,
    bytesOut: 0,
    buckets: emptyBuckets(),
    gatewayBuckets: emptyBuckets(),
    backendMsSum: 0,
    backendCount: 0,
    ...partial,
  };
}

function report(count: number, overrides: Record<string, unknown> = {}): TelemetryReport {
  const buckets = emptyBuckets();
  buckets[bucketIndex(60)] = count;
  return {
    droppedSeries: 0,
    droppedWindows: 0,
    windows: [
      {
        windowStart: CLOSED_WINDOW,
        series: [
          seriesOf({
            count,
            durationMsSum: count * 60,
            durationMsMax: 90,
            bytesOut: count * 100,
            buckets,
            ...overrides,
          }),
        ],
      },
    ],
  };
}

async function summary(sinceMin = 60) {
  const alice = await cp.login("alice");
  return (
    await cp.call(`GET`, `/api/telemetry/summary?environment=dev&sinceMin=${sinceMin}`, {
      cookie: alice,
    })
  ).json();
}

describe("the report and the flush", () => {
  test("a rejected quota report leaves telemetry and the entire sequence untouched", async () => {
    const delta = { subscriptionId: "sub", scopeKind: "route", scopeId: "res",
      periodSec: 3600, windowStart: "2026-01-01T00:00:00.000Z", count: 2 };
    const send = (seq: number, deltas: unknown[]) => poll(cp, {
      rawBody: JSON.stringify({ wireVersion: CONFIG_VERSION, instance: { runId: "r" },
        telemetry: report(5), quota: { seq, deltas } }),
    });
    for (const invalid of [[0, [delta]], [1, [delta, null]], [1, [{ ...delta, count: 0.5 }]],
      [1, [{ ...delta, windowStart: "2026-01-01T00:00:01.000Z" }]],
      [1, [{ ...delta, windowStart: "2026-01-01T01:00:00+01:00" }]]] as const) {
      expect((await send(invalid[0], [...invalid[1]])).response.status).toBe(400);
      expect(cp.app.telemetry.pending).toBe(0);
      expect(cp.app.quota.stats().pending).toBe(0);
    }
    expect((await send(1, [delta])).payload!.quotaAck).toBe(1);
    expect(cp.app.quota.stats().pending).toBe(1);
  });

  test("a malformed trailing series rejects the entire window before buffering", async () => {
    const telemetry = report(5);
    telemetry.windows[0]!.series.push(seriesOf({ count: 2 }));
    const rawBody = JSON.stringify({ wireVersion: CONFIG_VERSION, instance: { runId: "r" },
      telemetry: { ...telemetry, windows: [...telemetry.windows, { windowStart: CLOSED_WINDOW, series: [null] }] } });
    expect((await poll(cp, { rawBody })).response.status).toBe(400);
    expect(cp.app.telemetry.pending).toBe(0);
  });

  test("a failed rollup transaction retains accepted windows", async () => {
    await poll(cp, { telemetry: report(5) });
    cp.app.db.exec("CREATE TEMP TRIGGER fail_rollup BEFORE INSERT ON telemetry_rollup BEGIN SELECT RAISE(ABORT,'busy'); END");
    expect(() => cp.app.telemetry.flushNow()).toThrow("busy");
    const waiting = await poll(cp, { runId: "later", telemetry: report(2) });
    expect(waiting.payload!.acceptedWindows).toEqual([]);
    expect(cp.app.telemetry.pending).toBe(1);
    cp.app.db.exec("DROP TRIGGER fail_rollup");
    expect(cp.app.telemetry.flushNow()).toBe(1);
    expect((await summary()).totals.requests).toBe(5);
    await poll(cp, { runId: "later", telemetry: report(2) });
    cp.app.telemetry.flushNow();
    const retry = await poll(cp, { runId: "later", telemetry: report(2) });
    expect(retry.payload!.acceptedWindows).toEqual([CLOSED_WINDOW]);
    expect((await summary()).totals.requests).toBe(7);
  });

  test("a closed window is acknowledged once it is stored, and shows up in the summary", async () => {
    // Acknowledged on arrival, a control plane that died before its flush lost the minute: the
    // gateway had already let go of it (review 2026-12-23 §M8).
    const first = await poll(cp, { telemetry: report(5) });
    expect(first.payload!.acceptedWindows).toEqual([]);

    cp.app.telemetry.flushNow();
    const second = await poll(cp, { telemetry: report(5) });
    expect(second.payload!.acceptedWindows).toEqual([CLOSED_WINDOW]);
    cp.app.telemetry.flushNow();
    const body = await summary();
    expect(body.totals.requests).toBe(5);
    expect(body.totals.ok).toBe(5);
    expect(body.totals.gatewayRejections).toBe(0);
    expect(body.totals.upstreamErrors).toBe(0);
    expect(body.totals.errorRate).toBe(0);
    expect(body.totals.approximate).toBe(true);
    expect(body.series).toHaveLength(1);
    expect(body.series[0].windowStart).toBe(CLOSED_WINDOW);
  });

  test("the current partial minute is never acknowledged, so it can still grow", async () => {
    const open = windowStartOf(Date.now());
    const result = await poll(cp, {
      telemetry: {
        droppedSeries: 0,
        droppedWindows: 0,
        windows: [
          {
            windowStart: open,
            series: [seriesOf({ count: 1 })],
          },
        ],
      },
    });
    expect(result.payload!.acceptedWindows).toEqual([]);
  });

  test("re-sending a window does not double-count", async () => {
    await poll(cp, { telemetry: report(5) });
    cp.app.telemetry.flushNow();
    expect((await summary()).totals.requests).toBe(5);

    // The instance never saw the response, so it sends the same absolute window again.
    await poll(cp, { telemetry: report(5) });
    cp.app.telemetry.flushNow();
    expect((await summary()).totals.requests).toBe(5);

    // And a genuinely larger absolute count replaces rather than adds.
    await poll(cp, { telemetry: report(9) });
    cp.app.telemetry.flushNow();
    expect((await summary()).totals.requests).toBe(9);
  });

  test("a restart writes new rows instead of replacing the minute's earlier counts", async () => {
    await poll(cp, { runId: "run_a", telemetry: report(4) });
    cp.app.telemetry.flushNow();
    await poll(cp, { runId: "run_b", telemetry: report(3) });
    cp.app.telemetry.flushNow();

    // Same instance, same minute, two processes: 4 + 3, not 3 (review V2-01).
    expect((await summary()).totals.requests).toBe(7);
  });

  test("runs past the cap fold into one, so a crash loop cannot multiply rows", async () => {
    const small = makeCp({ maxRunsPerInstanceWindow: 2 });
    try {
      for (let i = 0; i < 6; i++) {
        await poll(small, { runId: `run_${i}`, telemetry: report(1) });
      }
      small.app.telemetry.flushNow();
      const rows = small.app.db
        .query("SELECT DISTINCT run_id FROM telemetry_rollup ORDER BY run_id")
        .all() as Array<{ run_id: string }>;
      expect(rows.map((r) => r.run_id)).toEqual(["overflow", "run_0", "run_1"]);
      expect(small.app.telemetry.foldedRuns).toBe(4);

      const total = () =>
        small.app.db.query<{ n: number }, []>("SELECT SUM(count) AS n FROM telemetry_rollup").get()!.n;
      expect(total()).toBe(6);
      // Re-sent, a folded run is not added again; and one that arrives after a flush is added to the
      // folded row, not written over it (review 2026-12-23 §M6).
      await poll(small, { runId: "run_3", telemetry: report(1) });
      await poll(small, { runId: "run_6", telemetry: report(1) });
      small.app.telemetry.flushNow();
      expect(total()).toBe(7);
    } finally {
      small.close();
    }
  });

  test("a deleted API's traffic stays attributed to it, and does not pollute the no-route bucket", async () => {
    const api = await publishApi(cp, { backendUrl: "http://127.0.0.1:9999" });
    await poll(cp, { telemetry: report(2, { resourceId: api.resourceId }) });
    cp.app.telemetry.flushNow();

    // Delete the API. Its rollup rows survive: there is no foreign key, deliberately.
    cp.app.db.run("DELETE FROM resource WHERE id = ?", [api.resourceId]);
    await poll(cp, { runId: "run_b", telemetry: report(3, { resourceId: api.resourceId }) });
    cp.app.telemetry.flushNow();

    const alice = await cp.login("alice");
    const resources = await (
      await cp.call("GET", "/api/telemetry/resources?environment=dev", { cookie: alice })
    ).json();
    const deleted = resources.items.find((i: { resourceId: string }) => i.resourceId === api.resourceId);
    expect(deleted.name).toBe("(deleted)");
    expect(deleted.requests).toBe(5);

    // The no-route bucket means exactly that, and nothing has been dumped into it.
    expect(resources.items.find((i: { resourceId: string }) => i.resourceId === "")).toBeUndefined();
  });

  test("an oversize report is 413, which tells the instance to send less", async () => {
    const tiny = makeCp({ maxReportBytes: 512 });
    try {
      const big = report(1);
      big.windows[0]!.series = Array.from({ length: 50 }, (_, i) => ({
        ...big.windows[0]!.series[0]!,
        status: 200 + i,
      }));
      const response = await poll(tiny, { telemetry: big });
      expect(response.response.status).toBe(413);
    } finally {
      tiny.close();
    }
  });

  test("prune removes telemetry past the retention window, and terminal jobs", () => {
    cp.app.db.run(
      `INSERT INTO telemetry_rollup (environment, instance_id, run_id, window_start, resource_id,
        subscription_id, outcome, status, count, duration_ms_sum, duration_ms_max, bytes_in,
        bytes_out, buckets_json)
       SELECT 'dev', id, 'run_old', '2020-01-01T00:00:00.000Z', '', '', 'ok', 200, 1, 1, 1, 0, 0, '[]'
         FROM gateway_instance LIMIT 1`,
    );
    cp.app.db.run(
      `INSERT INTO job (id, kind, state, payload, created_at, updated_at)
       VALUES ('job_old', 'reconcile', 'done', '{}', '2020-01-01T00:00:00.000Z', '2020-01-01T00:00:00.000Z')`,
    );

    const summaryLine = pruneOldRows(cp.app);
    expect(summaryLine).toContain("1 telemetry rows");
    expect(summaryLine).toContain("1 jobs");
    expect(
      (cp.app.db.query("SELECT COUNT(*) AS n FROM telemetry_rollup").get() as { n: number }).n,
    ).toBe(0);
  });
});

describe("reading telemetry back", () => {
  test("the three numbers are reported separately, never summed into one", async () => {
    const buckets = emptyBuckets();
    buckets[5] = 1;
    const mixed: TelemetryReport = {
      droppedSeries: 0,
      droppedWindows: 0,
      windows: [
        {
          windowStart: CLOSED_WINDOW,
          series: [
            seriesOf({ outcome: "ok", status: 200, count: 10, durationMsSum: 100, durationMsMax: 20, buckets }),
            seriesOf({ outcome: "rate-limited", status: 429, count: 3, durationMsSum: 3, durationMsMax: 2, buckets }),
            seriesOf({ outcome: "upstream-error", status: 500, count: 2, durationMsSum: 40, durationMsMax: 30, buckets }),
          ],
        },
      ],
    };
    await poll(cp, { telemetry: mixed });
    cp.app.telemetry.flushNow();

    const body = await summary();
    expect(body.totals.requests).toBe(15);
    expect(body.totals.ok).toBe(10);
    expect(body.totals.gatewayRejections).toBe(3);
    expect(body.totals.upstreamErrors).toBe(2);
    expect(body.totals.errorRate).toBeCloseTo(1 / 3, 5);
    expect(body.outcomes.map((o: { outcome: string }) => o.outcome)).toContain("rate-limited");
    expect(body.statuses.map((s: { status: number }) => s.status).sort()).toEqual([200, 429, 500]);
  });

  /**
   * A cached response, a completed stream and a tool answering "no" are requests that got an
   * answer. They used to be counted as gateway rejections, because the rejection set was derived
   * by excluding `ok` and `upstream-error` — so every outcome added in v3 became a "rejection" by
   * default, and a well-cached API read as though the gateway were refusing most of its traffic.
   */
  test("a cache hit, a closed stream and an rpc-error are served requests, not rejections", async () => {
    const buckets = emptyBuckets();
    buckets[4] = 1;
    const line = (outcome: Outcome, status: number, count: number) =>
      seriesOf({ outcome, status, count, durationMsMax: 2, buckets });

    await poll(cp, {
      telemetry: {
        droppedSeries: 0,
        droppedWindows: 0,
        windows: [
          {
            windowStart: CLOSED_WINDOW,
            series: [
              line("ok", 200, 1),
              line("cache-hit", 200, 4),
              line("stream-closed", 200, 2),
              line("rpc-error", 200, 3),
              // The refusals that surround them, so this is a classification test and not just a
              // "nothing is a rejection" test: a stream a ceiling cut short *is* a refusal.
              line("upgrade-rejected", 503, 5),
              line("quota-exceeded", 429, 6),
              line("upstream-error", 502, 7),
            ],
          },
        ],
      },
    });
    cp.app.telemetry.flushNow();

    const body = await summary();
    expect(body.totals.requests).toBe(28);
    expect(body.totals.ok).toBe(10);
    expect(body.totals.gatewayRejections).toBe(11);
    expect(body.totals.upstreamErrors).toBe(7);
    // The grouping hides nothing: each value is still its own row in the breakdown.
    expect(body.outcomes.map((o: { outcome: string }) => o.outcome).sort()).toEqual([
      "cache-hit",
      "ok",
      "quota-exceeded",
      "rpc-error",
      "stream-closed",
      "upgrade-rejected",
      "upstream-error",
    ]);
  });

  test("every outcome is classified, so adding one cannot silently default to 'rejection'", () => {
    const served = new Set<string>(SERVED_OUTCOMES);
    const rejected = new Set<string>(GATEWAY_REJECTIONS);
    for (const outcome of OUTCOMES) {
      const groups = [served.has(outcome), rejected.has(outcome), outcome === "upstream-error"];
      expect([outcome, groups.filter(Boolean).length]).toEqual([outcome, 1]);
    }
  });

  test("the estate view is admin-only, and its rows are still application-scoped", async () => {
    const api = await publishApi(cp, { backendUrl: "http://127.0.0.1:9999" });
    await poll(cp, { telemetry: report(7, { resourceId: api.resourceId }) });
    await poll(cp, { runId: "run_b", telemetry: report(4) });
    cp.app.telemetry.flushNow();

    const asAdmin = await summary();
    expect(asAdmin.totals.requests).toBe(11);

    // The Telemetry screen is the estate's — it names every replica behind the proxy — and the
    // route table has always said so. The endpoints now agree with the sidebar rather than
    // answering anyone who types the address.
    for (const cookie of [api.pavel, api.clara]) {
      const denied = await cp.call("GET", "/api/telemetry/summary?environment=dev", { cookie });
      expect(denied.status).toBe(403);
    }

    // The row-level scoping is unchanged and is what the member-facing dashboard reads: Pavel
    // owns the API and sees its traffic, never the estate's unmatched bucket.
    const dashboard = await (
      await cp.call("GET", "/api/dashboard?environment=dev", { cookie: api.pavel })
    ).json();
    expect(dashboard.owner.traffic.requests).toBe(7);
  });

  test("per-resource, per-consumer and per-instance views agree with the totals", async () => {
    const api = await publishApi(cp, {
      backendUrl: "http://127.0.0.1:9999",
      policy: { "auth.subscriptionKey": { in: "header", name: "X-Api-Key" } },
    });
    await poll(cp, {
      telemetry: report(6, { resourceId: api.resourceId, subscriptionId: api.subscriptionId }),
    });
    cp.app.telemetry.flushNow();
    const alice = await cp.login("alice");

    const resources = await (
      await cp.call("GET", "/api/telemetry/resources?environment=dev", { cookie: alice })
    ).json();
    expect(resources.items[0].resourceId).toBe(api.resourceId);
    expect(resources.items[0].requests).toBe(6);
    expect(resources.items[0].apiVersion).toBe("v1");

    const consumers = await (
      await cp.call("GET", "/api/telemetry/consumers?environment=dev", { cookie: alice })
    ).json();
    expect(consumers.items[0].subscriptionId).toBe(api.subscriptionId);
    expect(consumers.items[0].requests).toBe(6);

    const instances = await (
      await cp.call("GET", "/api/telemetry/instances?environment=dev", { cookie: alice })
    ).json();
    expect(instances.items[0].requests).toBe(6);
    expect(instances.items[0].share).toBe(1);
    expect(instances.items[0].process.rssBytes).toBe(1);
  });

  test("percentiles interpolate inside a bucket and are null with no data", () => {
    expect(percentile(emptyBuckets(), 0.5)).toBeNull();
    const buckets = emptyBuckets();
    // Addressed through `bucketIndex` rather than by number: the bounds gained two sub-millisecond
    // entries and every literal index in this file moved by two, silently and without failing.
    // The claim is that the answer lands *inside* the bucket everything was counted in — it used
    // to read `toBe(1)`, which was the old bucket's upper bound reached by rounding 0.5 up, and
    // stating a bound rather than an interpolation is what made it survive the bounds changing.
    buckets[bucketIndex(1)] = 100;
    const median = percentile(buckets, 0.5)!;
    expect(median).toBeGreaterThan(0.5);
    expect(median).toBeLessThanOrEqual(1);
    const spread = emptyBuckets();
    spread[bucketIndex(100)] = 90;
    spread[bucketIndex(1000)] = 10;
    const p95 = percentile(spread, 0.95)!;
    expect(p95).toBeGreaterThan(500);
    expect(p95).toBeLessThanOrEqual(1000);
  });

  test("the histogram can tell a fast gateway from a one-millisecond one", () => {
    // The defect this exists to prevent: with a lowest bound of 1 ms every one of these landed in
    // bucket 0 and the dashboard could only ever answer "1 ms", so the platform had no instrument
    // capable of observing its own latency target.
    expect(bucketIndex(0.2)).toBe(0);
    expect(bucketIndex(0.34)).toBe(1);
    expect(bucketIndex(0.9)).toBe(2);
    expect(new Set([bucketIndex(0.2), bucketIndex(0.34), bucketIndex(0.9)]).size).toBe(3);

    const fast = emptyBuckets();
    fast[bucketIndex(0.34)] = 100;
    const slow = emptyBuckets();
    slow[bucketIndex(0.9)] = 100;
    expect(percentile(fast, 0.5)).toBeLessThan(percentile(slow, 0.5)!);
    expect(percentile(fast, 0.5)).toBeLessThan(1);
  });

  test("a 15-bucket array from an older build keeps the meaning it was written with", () => {
    // Index 0 meant "<= 1 ms" then and means "<= 0.25 ms" now, so the counts move rather than the
    // bounds being reinterpreted underneath them. Migration 14 applies the same rule to stored rows.
    const legacy = new Array(LEGACY_BUCKET_COUNT).fill(0);
    legacy[0] = 40; // <= 1 ms, under the old bounds
    legacy[6] = 60; // <= 100 ms, under the old bounds
    const widened = widenBuckets(legacy);
    expect(widened).toHaveLength(BUCKET_COUNT);
    expect(widened[bucketIndex(1)]).toBe(40);
    expect(widened[bucketIndex(100)]).toBe(60);
    // Folded into a current-width total without shifting anything by two.
    expect(addBuckets(emptyBuckets(), legacy)[bucketIndex(100)]).toBe(60);
  });
});


/*
 * The gateway's half of the counts is the gateway's, in `data-plane/src/tests/telemetry.rs`:
 * the outcomes, the latency split, bytes out, the series cap and the two switches (`accessLog`,
 * `telemetry`). Moved here: "client requests, requestsTotal and the control plane's sum agree", "a slow
 * backend moves total latency and leaves the gateway's own share alone", "a rejected request attributes
 * its whole duration to the gateway", "response bytes come from Content-Length when trusted", "DP_ACCESS_LOG
 * off still counts", "DP_TELEMETRY off counts nothing", and "past the series cap, further keys fold".
 *
 * What stays is what the control plane does with what the gateway sends. The reports below are the
 * poll bodies the gateway recorded (`testdata/telemetry_report_*.json`), replayed through `poll()`
 * and read back from the rollup table: a window is stored by its own minute, so the totals are read
 * from the table rather than through the summary, which covers only the last hour.
 */

const DAY_ZERO = "1970-01-01T00:00:00.000Z";

/** Replays one recorded poll body and returns what the control plane stored from it, by outcome. */
async function replayed(name: string) {
  const recorded = await Bun.file(new URL(`${name}.json`, FIXTURE_DIR)).text();
  const { response, payload } = await poll(cp, { rawBody: recorded });
  expect(response.status).toBe(200);
  // Every window the gateway sent was closed, so each one is acknowledged once it is stored.
  expect(payload!.acceptedWindows).toEqual([]);
  cp.app.telemetry.flushNow();
  expect((await poll(cp, { rawBody: recorded })).payload!.acceptedWindows).toEqual([DAY_ZERO]);
  cp.app.telemetry.flushNow();
  return cp.app.db
    .query<{ outcome: string; count: number; bytes_out: number; backend_count: number; status: number }, []>(
      `SELECT outcome, status, SUM(count) AS count, SUM(bytes_out) AS bytes_out, SUM(backend_count) AS backend_count
         FROM telemetry_rollup WHERE environment = 'dev' GROUP BY outcome, status ORDER BY outcome`,
    )
    .all();
}

describe("what the gateway reports, as the control plane stores it", () => {
  test("client requests, requestsTotal and the control plane's sum agree", async () => {
    const stored = await replayed("telemetry_report_counted");
    const byOutcome = Object.fromEntries(stored.map((row) => [row.outcome, row.count]));
    expect(stored.reduce((sum, row) => sum + row.count, 0)).toBe(4);
    expect(byOutcome).toEqual({ "no-key": 1, "no-route": 1, ok: 2 });
  });

  test("a slow backend is counted as the backend's, and the gateway's share is what is left", async () => {
    const stored = await replayed("telemetry_report_attributed");
    expect(stored.reduce((sum, row) => sum + row.count, 0)).toBe(2);
    // Both calls reached the backend, so both are attributed to it.
    expect(stored.reduce((sum, row) => sum + row.backend_count, 0)).toBe(2);
    expect(stored.map((row) => row.outcome)).toEqual(["ok"]);
  });

  test("a rejected request is a gateway rejection, with no backend call", async () => {
    const stored = await replayed("telemetry_report_refused");
    expect(stored).toHaveLength(1);
    expect(stored[0]!.outcome).toBe("no-key");
    expect(stored[0]!.status).toBe(401);
    expect(stored[0]!.backend_count).toBe(0);
    expect(GATEWAY_REJECTIONS).toContain("no-key");
  });
});

/*
 * The fixtures `data-plane/src/tests/telemetry.rs` loads. Each document is the control plane's own
 * answer to a poll, normalised (`test/fixtures.ts`). The switches are fleet settings, so each switched
 * document comes from a plane of its own.
 */
const STATUS_IN_PATH = STATUS_IN_PATH_SPEC;
const KEY_HEADER = { "auth.subscriptionKey": { in: "header", name: "X-Api-Key" } };
const STRIP = { rewrite: { stripBasePath: true } };

/** The artifacts a plane serves, for `writeArtifacts`. */
const artifactsOf = (plane: TestCp) => (digest: string) =>
  plane.call("GET", `/api/gateway/artifacts/${digest}`, { headers: { authorization: `Bearer ${plane.token}` } });

/** The control plane's configuration as a poll that has never seen a document receives it. */
async function documentOf(plane: TestCp): Promise<Record<string, unknown>> {
  const { config } = await poll(plane);
  if (!config) throw new Error("the control plane did not answer a full poll");
  return config as unknown as Record<string, unknown>;
}

describe("the fixtures the gateway loads", () => {
  test("telemetry*.json are what this control plane produces", async () => {
    const norm = new Normaliser();

    const counted = await publishApi(cp, { backendUrl: FIXTURE_ORIGIN, name: "counted", basePath: "/counted", policy: { ...KEY_HEADER, ...STRIP } });
    const attributed = await publishApi(cp, { backendUrl: FIXTURE_ORIGIN, name: "attributed", basePath: "/attributed", policy: { ...KEY_HEADER, ...STRIP } });
    const refused = await publishApi(cp, { backendUrl: FIXTURE_ORIGIN, name: "refused", basePath: "/refused", policy: KEY_HEADER });
    const sized = await publishApi(cp, { backendUrl: FIXTURE_ORIGIN, name: "sized", basePath: "/sized", spec: STATUS_IN_PATH, policy: { rewrite: { stripBasePath: false } } });
    // Every minted key is aliased: an unaliased one puts a fresh hash into keyHashes on every run.
    norm.key(counted.key!, "sk_dev_fixture_counted");
    norm.key(attributed.key!, "sk_dev_fixture_attributed");
    if (refused.key) norm.key(refused.key, "sk_dev_fixture_refused");
    if (sized.key) norm.key(sized.key, "sk_dev_fixture_sized");
    const main = norm.document(await documentOf(cp));
    await writeFixture("telemetry", main);
    await writeArtifacts("telemetry_artifacts", main, artifactsOf(cp));

    // The folding plane: a status in the path is a series of its own, and the cap is two.
    const capped = makeCp();
    try {
      const folding = await publishApi(capped, { backendUrl: FIXTURE_ORIGIN, name: "folding", basePath: "/folding", spec: STATUS_IN_PATH, policy: STRIP });
      setFleetSettings(capped, { telemetryMaxSeries: 2 });
      const cappedNorm = new Normaliser();
      if (folding.key) cappedNorm.key(folding.key, "sk_dev_fixture_folding");
      const doc = cappedNorm.document(await documentOf(capped));
      await writeFixture("telemetry_capped", doc);
      await writeArtifacts("telemetry_capped_artifacts", doc, artifactsOf(capped));
    } finally {
      capped.close();
    }

    // The access log switched off, on a plane with one API to call.
    const quiet = makeCp();
    try {
      const logged = await publishApi(quiet, { backendUrl: FIXTURE_ORIGIN, name: "logged", basePath: "/logged", policy: STRIP });
      setFleetSettings(quiet, { accessLog: false });
      const quietNorm = new Normaliser();
      if (logged.key) quietNorm.key(logged.key, "sk_dev_fixture_logged");
      const doc = quietNorm.document(await documentOf(quiet));
      await writeFixture("telemetry_quiet", doc);
      await writeArtifacts("telemetry_quiet_artifacts", doc, artifactsOf(quiet));
    } finally {
      quiet.close();
    }

    // Counting switched off, on a plane with one API to call.
    const off = makeCp();
    try {
      const quietApi = await publishApi(off, { backendUrl: FIXTURE_ORIGIN, name: "quiet", basePath: "/quiet", policy: STRIP });
      setFleetSettings(off, { telemetry: false });
      const offNorm = new Normaliser();
      if (quietApi.key) offNorm.key(quietApi.key, "sk_dev_fixture_quiet");
      const doc = offNorm.document(await documentOf(off));
      await writeFixture("telemetry_off", doc);
      await writeArtifacts("telemetry_off_artifacts", doc, artifactsOf(off));
    } finally {
      off.close();
    }
  });
});
