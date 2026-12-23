// Run against the disposable file made by telemetry-replay.ts --dashboard.
// bun --no-env-file scripts/qualify-dashboard.ts fresh-directory/compact.sqlite
import { setSystemTime } from "bun:test";
import { Database } from "bun:sqlite";
import { makeCp } from "../test/helpers.ts";
import { readTraffic } from "../control-plane/src/traffic-read.ts";
import { emptyTotals, fold, groupBy, summarise, type Row } from "../control-plane/src/metric-totals.ts";
import { statSync } from "node:fs";
import assert from "node:assert/strict";

const file = Bun.argv[2];
assert(file);
const source = new Database(file, { readonly: true });
const stamps = source.query<{ stamp: string }, []>("SELECT stamp FROM metric_window ORDER BY stamp").all();
const blocks = source.query<{ n: number }, []>("SELECT count(*) n FROM metric_block").get()!.n;
assert.equal(blocks, new Set(stamps.map((w) => w.stamp.slice(0, 15))).size);
const start = Date.parse(stamps[0]!.stamp);
const iso = (i: number) => new Date(start + i * 60000).toISOString();
const duration = stamps.length;
assert(duration >= 120, "Use at least two hours to check the previous hour");
const environments = ["dev"];
// Independent raw reference. Each copy of these ten minutes carries identical counters.
const ref = readTraffic(
  source,
  { mode: "dashboard", environments, since: iso(0), until: iso(10), allowed: null },
  false,
);
const copies = duration / 10;
const expected = summarise(ref.totals);
for (const key of [
  "requests",
  "ok",
  "gatewayRejections",
  "upstreamErrors",
  "bytesIn",
  "bytesOut",
  "gatewayAttributed",
  "backendCount",
] as const)
  expected[key] *= copies;
const top = [...ref.groups]
  .filter(([, t]) => t.requests > 0)
  .sort(([a, x], [b, y]) => y.requests - x.requests || a.localeCompare(b))
  .slice(0, 10);
const scopes = [...ref.groups.keys()].sort();
source.close();
const cp = makeCp({ telemetryRetentionHours: duration / 60 });
try {
  setSystemTime(start + duration * 60000 - 1);
  const cookie = await cp.login("alice");
  cp.app.telemetry.separate(file, [cp.app.config.dbPath]);
  for (const window of [duration, duration, duration, duration / 2, 60, 60]) {
    const begin = performance.now();
    const res = await cp.call("GET", "/api/dashboard?environment=dev&sinceMin=" + window, { cookie });
    if (res.status !== 200) throw Error((await res.text()).slice(0, 180));
    const {
      owner: { traffic, topApis },
    } = await res.json();
    const ms = performance.now() - begin;
    const { previous, series, truncated, ...summary } = traffic;
    assert.equal(truncated, false);
    assert.equal(series.length, window);
    assert.equal(summary.requests, (ref.totals.requests * window) / 10);
    for (let i = 0; i < window; i++) {
      const m = ref.minutes.get(iso(i % 10))!;
      const { requests, ok, gatewayRejections, upstreamErrors, p95Ms } = summarise(m);
      assert.deepEqual(series[i], {
        windowStart: iso(duration - window + i),
        requests,
        ok,
        gatewayRejections,
        upstreamErrors,
        p95Ms,
      });
    }
    if (window === duration) {
      assert.deepEqual(summary, expected);
      assert.equal(previous, null);
    } else assert.deepEqual(previous, summary);
    assert.deepEqual(
      topApis.map((r: any) => [r.resourceId, r.requests, r.p95Ms]),
      top.map(([id, t]) => [id, (t.requests * window) / 10, summarise(t).p95Ms]),
    );
    console.log(
      JSON.stringify({
        window,
        ms,
        requests: traffic.requests,
        prior: previous?.requests,
        minutes: series.length,
        blocks,
        bytes: statSync(file).size,
        rss: process.memoryUsage().rss,
      }),
    );
  }
} finally {
  setSystemTime();
  await cp.app.telemetry.close();
  cp.close();
}

// Time the previous query and folds on the same detail, without a portal or
// network cost. The old limit belongs only in this comparison.
const db = new Database(file, { readonly: true });
const begin = performance.now();
const old = db
  .query<Row, [string, string, string]>(
    "SELECT * FROM telemetry_rollup WHERE environment=? AND window_start>=? AND window_start<? ORDER BY window_start DESC LIMIT 200000",
  )
  .all("dev", iso(0), iso(duration))
  .reverse();
const counted = old.reduce(fold, emptyTotals());
const olderMinutes = groupBy(old, (r) => r.window_start);
const olderResources = groupBy(old, (r) => r.resource_id);
console.log(
  JSON.stringify({
    referenceMs: performance.now() - begin,
    limited: old.length,
    requests: counted.requests,
    minutes: olderMinutes.size,
    resources: olderResources.size,
  }),
);
for (const size of [1, 50, 1000, scopes.length]) {
  const allowed = scopes.slice(0, size);
  const target = allowed.reduce((n, id) => n + ref.groups.get(id)!.requests * copies, 0);
  for (const mode of ["dashboard", "health"] as const) {
    const t = performance.now();
    const result = readTraffic(
      db,
      {
        mode,
        environments,
        allowed,
        since: iso(0),
        top: mode === "dashboard" ? 10 : undefined,
        spark: mode === "health" ? { sinceMs: start, sliceMs: (duration * 60000) / 24, size: 24 } : undefined,
      },
      true,
    );
    const ms = performance.now() - t;
    if (mode === "dashboard") {
      assert.equal(result.totals.requests, target);
      assert.equal(
        [...result.minutes.values()].reduce((n, m) => n + m.requests, 0),
        target,
      );
    } else {
      for (const id of allowed) {
        const n = ref.groups.get(id)!.requests * copies;
        assert.equal(result.groups.get(id)!.requests, n);
        assert.equal(
          result.series.get(id)!.reduce((sum, k) => sum + k, 0),
          n,
        );
      }
    }
    console.log(JSON.stringify({ mode, scope: allowed.length, target, ms }));
  }
}
db.close();
