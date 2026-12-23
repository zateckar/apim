import { buildNextBlock, upper } from "../control-plane/src/traffic-block.ts";
import { readTraffic, type TrafficQuery } from "../control-plane/src/traffic-read.ts";
import { summarise } from "../control-plane/src/metric-totals.ts";
import { test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { emptyBuckets, windowStartOf } from "../shared/telemetry.ts";
import { makeCp, publishApi } from "./helpers.ts";
import { encodeBins, mergeBins } from "../control-plane/src/metric-samples.ts";
import { metricsDb, metricsPartial, openMetrics } from "../control-plane/src/metrics-store.ts";
import { pruneMetrics, writeSeries, type BufferedSeries } from "../control-plane/src/telemetry.ts";

const sample: BufferedSeries = {
  environment: "dev",
  instanceId: "replica",
  runId: "boot",
  windowStart: windowStartOf(Date.now() - 120000),
  resourceId: "r",
  subscriptionId: "s",
  outcome: "ok",
  status: 200,
  count: 3,
  durationMsSum: 10.345,
  durationMsMax: 9.125,
  bytesIn: 44,
  bytesOut: 2048,
  buckets: [0, 1, 1, 0, 0, 1],
  gatewayBuckets: [1, 2],
  backendMsSum: 8.223,
  backendCount: 2,
};

test("sparse counters round trip exact bins, legacy boundaries, large counts and old fractional reports", () => {
  for (const n of [0, 1, 127, 128, 255, 16384, 2 ** 32 + 7, Number.MAX_SAFE_INTEGER, 1.5]) {
    const bins = emptyBuckets();
    bins[0] = n;
    bins[16] = n;
    const out = emptyBuckets();
    mergeBins(out, encodeBins(bins));
    expect(out).toEqual(bins);
  }
  const old = Array(15).fill(1);
  const out = emptyBuckets();
  mergeBins(out, encodeBins(old));
  mergeBins(out, JSON.stringify(old));
  expect(out).toEqual([0, 0, ...Array(15).fill(2)]);
  expect(() => mergeBins(out, Uint8Array.of(1, 128))).toThrow();
});

test("the legacy and compact stores give the same dashboard, trend, health and four traffic views", async () => {
  const cp = makeCp();
  try {
    const alice = await cp.login("alice");
    const { resourceId, pavel } = await publishApi(cp, { backendUrl: "https://example.com" });
    const { db, telemetry } = cp.app;
    const instanceId = (db.query("SELECT id FROM gateway_instance LIMIT 1").get() as { id: string }).id;
    const applicationId = (
      db.query("SELECT application_id FROM resource WHERE id=?").get(resourceId) as { application_id: string }
    ).application_id;
    const row = { ...sample, resourceId, instanceId };
    const old = windowStartOf(Date.now() - 75 * 60000);
    writeSeries(db, [
      row,
      { ...row, windowStart: old },
      { ...row, runId: "restart", outcome: "upstream-error", status: 502 },
      {
        ...row,
        subscriptionId: "s2",
        outcome: "quota-exceeded",
        status: 429,
        gatewayBuckets: [],
        backendCount: 0,
        backendMsSum: 0,
      },
      { ...row, resourceId: "", subscriptionId: "", outcome: "no-route", status: 404 },
      { ...row, environment: "test", count: 55 },
    ]);
    const read = async () => {
      const get = async (path: string, cookie = alice) => {
        const result = await cp.call("GET", "/api/" + path, { cookie });
        expect(result.status).toBe(200);
        return await result.json();
      };
      const owner = (await get("dashboard?environment=dev&sinceMin=60", pavel)).owner;
      const health = await get(
        "dashboard/resources?applicationId=" + applicationId + "&environment=dev&sinceMin=60",
        pavel,
      );
      return {
        traffic: owner.traffic,
        top: owner.topApis,
        health: health.items,
        ...Object.fromEntries(
          await Promise.all(
            ["summary", "resources", "consumers", "instances"].map(async (path) => [
              path,
              await get("telemetry/" + path + "?environment=dev&sinceMin=60"),
            ]),
          ),
        ),
      };
    };
    const reference = await read();
    expect(reference.traffic.requests).toBe(9);
    expect(reference.traffic.previous.requests).toBe(3);
    telemetry.separate(join(cp.dir, "compact.db"), [cp.app.config.dbPath]);
    expect(metricsPartial(db)).toBeFalse();
    expect(await read()).toEqual(reference);
    while (buildNextBlock(metricsDb(db), upper)) {}
    expect(await read()).toEqual(reference);
  } finally {
    await cp.app.telemetry.close();
    cp.close();
  }
});

test("the independent legacy store resumes after restart and never replaces newer evidence", async () => {
  const cp = makeCp();
  try {
    const path = join(cp.dir, "legacy.db");
    const db = new Database(path, { create: true });
    db.exec(`PRAGMA application_id=1095781709;
      CREATE TABLE telemetry_rollup(environment,instance_id,run_id,window_start,resource_id,subscription_id,
        outcome,status,count,duration_ms_sum,duration_ms_max,bytes_in,bytes_out,buckets_json,gateway_buckets_json,backend_ms_sum,backend_count);
      WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM seq WHERE i<1001)
        INSERT INTO telemetry_rollup SELECT 'dev','replica','boot','2026-01-01T00:00:00.000Z',
        'r',cast(i as text),'ok',200,1,0.2,0.2,1,1,'[1]','[]',0,0 FROM seq;`);
    db.close();
    const app = cp.app;
    app.telemetry.separate(path, [app.config.dbPath]);
    expect(metricsPartial(app.db)).toBeTrue();
    writeSeries(metricsDb(app.db), [
      { ...sample, windowStart: "2026-01-01T00:00:00.000Z", subscriptionId: "1001" },
    ]);
    await app.telemetry.close();
    app.telemetry.separate(path, [app.config.dbPath]);
    for (let i = 0; i < 100 && metricsPartial(app.db); i++) await Bun.sleep(10);
    expect(metricsPartial(app.db)).toBeFalse();
    expect(
      metricsDb(app.db).query("SELECT count(*) n,sum(count) requests FROM telemetry_rollup").get(),
    ).toEqual({ n: 1001, requests: 1003 });
  } finally {
    await cp.app.telemetry.close();
    cp.close();
  }
});

test("a write can reclaim derived pages before refusing detail", () => {
  const db = openMetrics(":memory:", 1);
  try {
    writeSeries(db, [sample]);
    db.run("INSERT INTO metric_block VALUES('pressure',zeroblob(700000),x'',x'',x'')");
    writeSeries(db, [{ ...sample, instanceId: "x".repeat(220000) }]);
    expect(db.query("SELECT count(*) n FROM metric_block").get()).toEqual({ n: 0 });
    expect(db.query("SELECT sum(count) n FROM metric_sample").get()).toEqual({ n: 6 });
  } finally {
    db.close();
  }
});

test("a full metrics page budget rolls back the whole batch", () => {
  const db = openMetrics(":memory:", 1);
  try {
    writeSeries(db, [sample]);
    expect(() =>
      writeSeries(db, [
        { ...sample, count: 10 },
        { ...sample, resourceId: "x".repeat(1100000) },
      ]),
    ).toThrow();
    expect(db.query("SELECT n FROM resource_requests").all()).toEqual([{ n: 3 }]);
  } finally {
    db.close();
  }
});

test("expired detail contributes once to completed UTC hours without exposing subscription identities", async () => {
  const cp = makeCp({ telemetryRetentionHours: 1, telemetryHourlyRetentionHours: 24 });
  try {
    const { app } = cp;
    app.telemetry.separate(join(cp.dir, "archive.db"), [app.config.dbPath]);
    const db = metricsDb(app.db);
    const start = Math.floor(Date.now() / 3600000) * 3600000;
    const iso = (minutes: number) => new Date(start + minutes * 60000).toISOString();
    const first = { ...sample, windowStart: iso(-165) };
    const last = {
      ...sample,
      windowStart: iso(-125),
      subscriptionId: "different",
      instanceId: "other",
      status: 429,
      outcome: "rate-limited",
    };
    const keep = { ...sample, windowStart: iso(-30) };
    writeSeries(db, [first, last, keep]);
    const alice = await cp.login("alice");
    const hourly = (cookie: string) =>
      cp.call("GET", "/api/telemetry/hourly?environment=dev&resourceId=r", { cookie });
    expect((await hourly(await cp.login("pavel"))).status).toBe(403);
    expect(pruneMetrics(db, iso(-150), iso(-1000)).changes).toBe(1);
    expect((await (await hourly(alice)).json()).items).toEqual([]);
    writeSeries(db, [first]);
    expect(pruneMetrics(db, iso(-60), iso(-1000)).changes).toBe(1);
    const reply = await (await hourly(alice)).json();
    expect(reply.enabled).toBeTrue();
    expect(reply.items).toHaveLength(1);
    expect(reply.items[0]).toMatchObject({
      windowStart: iso(-180),
      requests: 6,
      ok: 3,
      gatewayRejections: 3,
      bytesIn: 88,
      bytesOut: 4096,
      gatewayAttributed: 6,
      backendCount: 4,
      maxMs: 9.125,
    });
    expect(JSON.stringify(reply)).not.toContain("different");
    expect(db.query("SELECT n FROM resource_requests").all()).toEqual([{ n: 3 }]);
    expect(pruneMetrics(db, iso(0), iso(-119)).changes).toBe(1);
    expect(db.query("SELECT hour FROM metric_hour").all()).toEqual([{ hour: iso(-60) }]);
    pruneMetrics(db, iso(0));
    for (const table of ["metric_sample", "metric_series", "metric_window", "metric_source", "metric_hour"])
      expect(db.query("SELECT 1 FROM " + table).get()).toBeNull();
  } finally {
    await cp.app.telemetry.close();
    cp.close();
  }
});

test("bounded archive sweeps merge across batches, hide incomplete hours and roll back on failure", () => {
  const db = openMetrics(":memory:");
  try {
    const stamp = "2026-01-01T04:12:00.000Z";
    const cutoff = "2026-01-01T05:00:00.000Z";
    const archive = "2026-01-01T00:00:00.000Z";
    writeSeries(
      db,
      Array.from({ length: 10001 }, (_, i) => ({ ...sample, subscriptionId: String(i), windowStart: stamp })),
    );
    expect(pruneMetrics(db, cutoff, archive).changes).toBe(10000);
    db.exec("CREATE TRIGGER broken BEFORE INSERT ON metric_hour BEGIN SELECT RAISE(ABORT,'busy'); END");
    expect(() => pruneMetrics(db, cutoff, archive)).toThrow("busy");
    expect(db.query("SELECT n FROM resource_requests").get()).toEqual({ n: 3 });
    db.exec("DROP TRIGGER broken");
    expect(pruneMetrics(db, cutoff, archive).changes).toBe(1);
    const row = db
      .query<{ count: number; buckets_json: Uint8Array }, []>("SELECT count,buckets_json FROM metric_hour")
      .get()!;
    expect(row.count).toBe(30003);
    const bins = emptyBuckets();
    mergeBins(bins, row.buckets_json);
    expect(bins[1]).toBe(10001);
    expect(bins[5]).toBe(10001);
  } finally {
    db.close();
  }
});

test("writer page exhaustion signals partial data and withholds new acknowledgements until a retry succeeds", async () => {
  const cp = makeCp();
  try {
    const app = cp.app;
    const store = app.telemetry;
    store.separate(join(cp.dir, "limit.db"), [app.config.dbPath], 1);
    const db = metricsDb(app.db);
    const old = windowStartOf(Date.now() - 24 * 3600000);
    writeSeries(db, [{ ...sample, windowStart: old, resourceId: "a".repeat(220000) }]);
    const report = {
      droppedSeries: 0,
      droppedWindows: 0,
      windows: [
        {
          windowStart: sample.windowStart,
          series: [{ ...sample, resourceId: "b".repeat(320000), outcome: "ok" as const }],
        },
      ],
    };
    expect(store.accept("dev", "i", "run", report)).toEqual([]);
    store.start(50);
    for (let i = 0; i < 100 && !metricsPartial(app.db); i++) await Bun.sleep(20);
    expect(metricsPartial(app.db)).toBeTrue();
    expect(store.pending).toBe(1);
    expect(store.accept("dev", "i", "run", report)).toEqual([]);
    store.prune(windowStartOf(Date.now() - 3600000));
    for (let i = 0; i < 100 && store.pending; i++) await Bun.sleep(20);
    expect(store.pending).toBe(0);
    expect(metricsPartial(app.db)).toBeFalse();
    expect(db.query("SELECT count FROM telemetry_rollup").all()).toEqual([{ count: 3 }]);
    expect(store.accept("dev", "i", "run", report)).toEqual([sample.windowStart]);
  } finally {
    await cp.app.telemetry.close();
    cp.close();
  }
});

test("closed summaries and raw boundaries agree across scopes, late replacements and expiry", () => {
  const db = openMetrics(":memory:");
  const stamp = (minute: number) => new Date(Date.UTC(2025, 0, 1, 1, minute)).toISOString();
  const rows = Array.from({ length: 75 }, (_, i) => ({
    ...sample,
    windowStart: stamp(i),
    count: i === 30 ? 500 : 3,
    buckets: i === 30 ? [500] : sample.buckets,
  }));
  try {
    writeSeries(
      db,
      rows.flatMap((r) => [
        r,
        { ...r, instanceId: "other", outcome: "quota-exceeded", status: 429 },
        {
          ...r,
          environment: "test",
          resourceId: "other",
          subscriptionId: "",
          outcome: "upstream-error",
          status: 500,
        },
        { ...r, environment: "test", resourceId: "r2", outcome: "cache-hit" },
      ]),
    );
    const check = () => {
      for (const allowed of [null, ["r", "r2"], ["other"], []]) {
        for (const mode of [
          "dashboard",
          "summary",
          "health",
          "consumers",
          "instances",
          "resources",
        ] as const) {
          const q: TrafficQuery = {
            environments: ["dev", "test"],
            allowed,
            mode,
            since: stamp(23),
            until: stamp(68),
            previous: mode === "dashboard" ? stamp(4) : undefined,
            spark:
              mode === "health" ? { sinceMs: Date.parse(stamp(23)), sliceMs: 123000, size: 24 } : undefined,
          };
          const visible = (res: ReturnType<typeof readTraffic>) => ({
            totals: summarise(res.totals),
            prior: summarise(res.previous),
            minutes: [...res.minutes]
              .map(([stamp, t]) => [
                stamp,
                t.requests,
                t.gatewayRejections,
                t.upstreamErrors,
                t.ok,
                t.buckets,
              ])
              .sort(),
            groups: [...res.groups]
              .map(([id, t]) => [
                id,
                mode === "health" ? [t.requests, t.gatewayRejections, t.upstreamErrors] : summarise(t),
              ])
              .sort(),
            series: res.series,
            outcomes: res.outcomes,
            statuses: res.statuses,
          });
          const direct = readTraffic(db, q, false);
          expect(visible(readTraffic(db, q, true))).toEqual(visible(direct));
          if (mode === "dashboard") {
            const ranked = readTraffic(db, { ...q, top: 10 }, true);
            const summary = (r: typeof direct) =>
              [...r.groups]
                .map(([id, t]) => [id, t.requests, t.ok, t.gatewayRejections, t.upstreamErrors, t.buckets])
                .sort();
            expect(summary(ranked)).toEqual(summary(direct));
            expect(summarise(ranked.totals)).toEqual(summarise(direct.totals));
            expect(summarise(ranked.previous)).toEqual(summarise(direct.previous));
          }
        }
      }
    };
    const count = () => db.query<{ n: number }, []>("SELECT count(*) n FROM metric_block").get()!.n;
    while (buildNextBlock(db, stamp(73))) {}
    expect(count()).toBe(7);
    check();
    writeSeries(db, [{ ...rows[30]!, count: 13, buckets: [13] }]);
    expect(count()).toBe(6);
    check();
    expect(buildNextBlock(db, stamp(73))).toBeTrue();
    pruneMetrics(db, stamp(32));
    expect(count()).toBe(3);
    check();
  } finally {
    db.close();
  }
});

test("v1 metrics acquire rebuildable summaries on startup without waiting for a flush", async () => {
  const cp = makeCp();
  try {
    const path = join(cp.dir, "v1.sqlite");
    const db = openMetrics(path);
    writeSeries(db, [{ ...sample, windowStart: "2026-01-01T10:00:00.000Z" }]);
    db.exec("DROP TABLE metric_block;PRAGMA user_version=1");
    db.close();
    cp.app.telemetry.separate(path, [cp.app.config.dbPath]);
    const metrics = metricsDb(cp.app.db);
    cp.app.telemetry.start(30000);
    for (let i = 0; i < 200 && !metrics.query("SELECT 1 FROM metric_block").get(); i++) await Bun.sleep(10);
    expect(metrics.query("SELECT count(*) n FROM metric_block").get()).toEqual({ n: 1 });
    expect(metrics.query("SELECT sum(count) n FROM metric_sample").get()).toEqual({ n: 3 });
  } finally {
    await cp.app.telemetry.close();
    cp.close();
  }
});
