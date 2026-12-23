import assert from "node:assert/strict";
import { expireSamples, completedHoursBefore } from "../control-plane/src/metric-retention.ts";
import type { DB } from "../control-plane/src/db.ts";
import {
  type Row,
  groupBy,
  readWindow,
  emptyTotals,
  fold,
  summarise,
} from "../control-plane/src/api/telemetry.ts";

// Read real dashboard data in disjoint windows to bound test memory. Independently
// reconcile the resulting counters with the clients and the underlying SQLite facts.
export function checkMetrics(db: DB, expected: number) {
  const facts = db
    .query<{ n: number; samples: number; bytesIn: number; bytesOut: number; backendCount: number }, []>(
      "SELECT sum(count) n,count(*) samples,sum(bytes_in) bytesIn,sum(bytes_out) bytesOut,sum(backend_count) backendCount FROM metric_sample",
    )
    .get()!;
  assert.equal(facts.n, expected);
  assert.equal(db.query<{ n: number }, []>("SELECT sum(n) n FROM resource_requests").get()!.n, expected);
  const windows = db.query<{ stamp: string }, []>("SELECT stamp FROM metric_window ORDER BY stamp").all();
  const totals = emptyTotals();
  const statuses: Record<string, number> = {};
  let slices = 0;
  for (let i = 0; i < windows.length; i += 5) {
    const rows = readWindow(db, "dev", windows[i]!.stamp, windows[i + 5]?.stamp, null);
    for (const row of rows) {
      fold(totals, row);
      statuses[row.status] = (statuses[row.status] ?? 0) + row.count;
    }
    slices++;
  }
  const summary = summarise(totals);
  assert.equal(summary.requests, expected);
  assert.equal(summary.bytesIn, facts.bytesIn);
  assert.equal(summary.bytesOut, facts.bytesOut);
  assert.equal(summary.backendCount, facts.backendCount);
  assert.equal(
    totals.buckets.reduce((a, b) => a + b, 0),
    expected,
  );
  assert.equal(summary.ok + summary.gatewayRejections + summary.upstreamErrors, expected);
  const pages = db
    .query(
      "SELECT page_count,freelist_count,page_size FROM pragma_page_count,pragma_freelist_count,pragma_page_size",
    )
    .get();
  const allocation = db
    .query("SELECT name,sum(pgsize) bytes FROM dbstat GROUP BY name ORDER BY bytes DESC")
    .all();
  return { facts, windows: windows.length, slices, statuses, summary, pages, allocation };
}

export function checkDashboard(
  db: DB,
  dashboard: {
    generatedAt: string;
    sinceMin: number;
    owner: {
      traffic: ReturnType<typeof summarise> & {
        truncated: boolean;
        series: { windowStart: string; requests: number }[];
        previous: ReturnType<typeof summarise> | null;
      };
    };
  },
) {
  const end = Date.parse(dashboard.generatedAt);
  const since = (n: number) => new Date(end - n * dashboard.sinceMin * 60000).toISOString();
  const traffic = dashboard.owner.traffic;
  assert.equal(traffic.truncated, false);
  const minutes = db
    .query<{ windowStart: string; requests: number }, [string]>(
      "SELECT window_start windowStart,sum(count) requests FROM telemetry_rollup WHERE environment='dev' AND window_start>=? GROUP BY window_start ORDER BY window_start",
    )
    .all(since(1));
  assert.deepEqual(
    traffic.series.map(({ windowStart, requests }) => ({ windowStart, requests })),
    minutes,
  );
  assert.equal(
    traffic.requests,
    minutes.reduce((n, row) => n + row.requests, 0),
  );
  const previous = db
    .query<{ n: number }, [string, string]>(
      "SELECT coalesce(sum(count),0) n FROM telemetry_rollup WHERE environment='dev' AND window_start>=? AND window_start<?",
    )
    .get(since(2), since(1))!.n;
  assert.equal(traffic.previous?.requests, previous);
  const { previous: prior, series, truncated, ...current } = traffic;
  const summary = (from: string, to?: string) =>
    summarise(readWindow(db, "dev", from, to, null).reduce(fold, emptyTotals()));
  assert.deepEqual(current, summary(since(1)));
  assert.deepEqual(prior, summary(since(2), since(1)));
  return { current: traffic.requests, previous, minutes: series.length, summariesMatched: true };
}

// For the disposable replay file only. Exercise a complete hour across retention batches.
export function checkArchivedHour(db: DB) {
  const oldest = db.query<{ stamp: string }, []>("SELECT min(stamp) stamp FROM metric_window").get()!.stamp;
  const start = Math.ceil(Date.parse(oldest) / 3600000) * 3600000;
  const iso = (minute: number) => new Date(start + minute * 60000).toISOString();
  const expected = new Map<string, ReturnType<typeof emptyTotals>>();
  for (let i = 0; i < 60; i += 5) {
    const rows = readWindow(db, "dev", iso(i), iso(i + 5), null);
    assert(rows.length > 0);
    for (const row of rows) {
      const t = expected.get(row.resource_id) ?? emptyTotals();
      fold(t, row);
      expected.set(row.resource_id, t);
    }
  }
  let batches = 0;
  while (true) {
    const removed = expireSamples(db, iso(60), iso(0));
    batches++;
    if (removed.changes < 10000) break;
  }
  assert.equal(completedHoursBefore(db), iso(60));
  const history = db
    .query<Row, [string]>("SELECT * FROM metric_hour WHERE environment='dev' AND hour=?")
    .all(iso(0));
  const actual = groupBy(history, (row) => row.resource_id);
  assert.equal(actual.size, expected.size);
  let requests = 0;
  for (const [id, t] of expected) {
    const found = actual.get(id)!;
    const { durationMsSum, backendMsSum, ...rest } = found;
    // Aggregate order may differ in the last floating point digits.
    assert(Math.abs(durationMsSum - t.durationMsSum) < 1e-6);
    assert(Math.abs(backendMsSum - t.backendMsSum) < 1e-6);
    assert.deepEqual({ ...rest, durationMsSum: t.durationMsSum, backendMsSum: t.backendMsSum }, t);
    requests += t.requests;
  }
  const bytes = db
    .query<{ n: number }, []>("SELECT sum(pgsize) n FROM dbstat WHERE name IN ('metric_hour','hours_by_api')")
    .get()!.n;
  return { start: iso(0), batches, requests, resources: actual.size, series: history.length, bytes };
}
