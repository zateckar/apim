// Offline size experiment. Use an isolated copy of the qualification fixture's metrics file.
// bun scripts/telemetry-replay.ts captured.sqlite fresh-directory [hours] [--dashboard]
import { buildNextBlock, upper } from "../control-plane/src/traffic-block.ts";
import assert from "node:assert/strict";
import { Database } from "bun:sqlite";
import { mkdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { checkArchivedHour } from "./soak-metrics.ts";
import { openMetrics } from "../control-plane/src/metrics-store.ts";
import { pruneMetrics, writeSeries, type BufferedSeries } from "../control-plane/src/telemetry.ts";
import { mergeBins, writeSamples } from "../control-plane/src/metric-samples.ts";
import { emptyBuckets } from "../shared/telemetry.ts";
import { emptyTotals, fold, readWindow, summarise, type Row } from "../control-plane/src/api/telemetry.ts";

const [, , source, dir, duration = "48"] = Bun.argv;
assert(source && dir, "Pass a captured metrics snapshot and a new scratch directory");
const hours = Number(duration);
assert(Number.isInteger(hours) && hours > 0 && hours <= 48);
mkdirSync(dir);
const snapshot = new Database(source, { readonly: true });
const minutes = snapshot
  .query<{ stamp: string }, []>("SELECT stamp FROM metric_window ORDER BY stamp LIMIT 12")
  .all();
assert.equal(minutes.length, 12, "need 10 complete minutes between boundary windows");
const bins = (encoded: Uint8Array | string) => {
  const values = emptyBuckets();
  mergeBins(values, encoded);
  return values;
};
const template: BufferedSeries[][] = [];
let requests = 0,
  samples = 0;
for (let i = 1; i <= 10; i++) {
  const stamp = minutes[i]!.stamp;
  assert.equal(Date.parse(minutes[i + 1]!.stamp) - Date.parse(stamp), 60000);
  const rows = snapshot
    .query<Row & { environment: string; run_id: string }, [string]>(
      "SELECT * FROM telemetry_rollup WHERE window_start=?",
    )
    .all(stamp);
  template.push(
    rows.map((row) => {
      requests += row.count;
      samples++;
      return {
        windowStart: stamp,
        environment: row.environment,
        instanceId: row.instance_id,
        runId: row.run_id,
        resourceId: row.resource_id,
        subscriptionId: row.subscription_id,
        outcome: row.outcome,
        status: row.status,
        durationMsSum: row.duration_ms_sum,
        durationMsMax: row.duration_ms_max,
        count: row.count,
        bytesIn: row.bytes_in,
        bytesOut: row.bytes_out,
        backendCount: row.backend_count,
        backendMsSum: row.backend_ms_sum,
        buckets: bins(row.buckets_json),
        gatewayBuckets: bins(row.gateway_buckets_json),
      };
    }),
  );
}
snapshot.close();
const start = Date.parse(minutes[1]!.stamp);
const iso = (offset: number) => new Date(start + offset * 60000).toISOString();
const oldPath = join(dir, "original.sqlite");
const prior = new Database(oldPath, { create: true });
// Original separate file plus the retained-popularity migration used for the reference run.
prior.exec(`PRAGMA journal_mode=WAL;
  CREATE TABLE telemetry_rollup (
    environment TEXT NOT NULL, instance_id TEXT NOT NULL, run_id TEXT NOT NULL, window_start TEXT NOT NULL,
    resource_id TEXT NOT NULL, subscription_id TEXT NOT NULL, outcome TEXT NOT NULL, status INTEGER NOT NULL,
    count INTEGER NOT NULL, duration_ms_sum INTEGER NOT NULL, duration_ms_max INTEGER NOT NULL,
    bytes_in INTEGER NOT NULL, bytes_out INTEGER NOT NULL, buckets_json TEXT NOT NULL,
    gateway_buckets_json TEXT NOT NULL, backend_ms_sum INTEGER, backend_count INTEGER,
    PRIMARY KEY(environment,instance_id,run_id,window_start,resource_id,subscription_id,outcome,status)
  );
  CREATE INDEX telemetry_by_window ON telemetry_rollup(environment,window_start);
  CREATE INDEX telemetry_by_resource ON telemetry_rollup(resource_id,environment,window_start);
  CREATE INDEX telemetry_by_subscription ON telemetry_rollup(subscription_id,outcome);
  CREATE INDEX telemetry_by_age ON telemetry_rollup(window_start);`);
prior.exec(
  readFileSync(new URL("../control-plane/migrations/schema-039-popularity.sql", import.meta.url), "utf8"),
);
const newPath = join(dir, "compact.sqlite");
const db = openMetrics(newPath);
const checkpoint = (conn: Database, path: string) => {
  assert.equal(conn.query<{ busy: number }, []>("PRAGMA wal_checkpoint(TRUNCATE)").get()!.busy, 0);
  return statSync(path).size;
};
const print = (event: string, details: object) => console.log(JSON.stringify({ event, ...details }));
for (const batch of template) {
  writeSeries(prior, batch);
  writeSeries(db, batch);
}
// Every minute and each resource, including both histograms before percentile interpolation.
function compare(conn: Database) {
  const groups = new Map<string, ReturnType<typeof emptyTotals>>();
  const totals = emptyTotals();
  for (let i = 0; i < 10; i++) {
    const rows = readWindow(conn, "dev", iso(i), iso(i + 1), null);
    // Identical summation order for floating point durations, independent of B-tree order.
    rows.sort(
      (a, b) =>
        a.resource_id.localeCompare(b.resource_id) ||
        a.subscription_id.localeCompare(b.subscription_id) ||
        a.instance_id.localeCompare(b.instance_id) ||
        a.outcome.localeCompare(b.outcome) ||
        a.status - b.status ||
        a.duration_ms_sum - b.duration_ms_sum,
    );
    const minute = emptyTotals();
    for (const row of rows) {
      const resource = groups.get(row.resource_id) ?? emptyTotals();
      fold(resource, row);
      groups.set(row.resource_id, resource);
      fold(minute, row);
      fold(totals, row);
    }
    groups.set("minute:" + i, minute);
  }
  assert.equal(totals.requests, requests);
  return { groups, summary: summarise(totals) };
}
const reference = compare(prior);
assert.deepEqual(compare(db), reference);
print("paired", {
  start: iso(0),
  minutes: 10,
  samples,
  requests,
  resources: reference.groups.size - 10,
  summary: reference.summary,
  original: checkpoint(prior, oldPath),
  compact: checkpoint(db, newPath),
});
prior.close();

// Group offline writes to reduce checkpoint traffic. This measures B-tree allocation,
// not production WAL pressure, throughput, changing cardinality or gateway behavior.
db.exec("PRAGMA cache_size=-1048576; PRAGMA temp_store=MEMORY");
const dashboard = Bun.argv.includes("--dashboard");
const copy = db.query(
  `INSERT INTO metric_sample SELECT ?,series,source,count,duration_ms_sum,peak,bytes_in,bytes_out,total_bins,gateway_bins,backend_ms_sum,backend_count FROM metric_sample WHERE win=(SELECT id FROM metric_window WHERE stamp=?)`,
);
const writeMinutes = db.transaction((first: number, until: number) => {
  for (let i = first; i < until; i++) {
    const batch = template[i % 10]!;
    const stamp = iso(i);
    if (dashboard) {
      const id = db.query("INSERT INTO metric_window(stamp) VALUES(?)").run(stamp).lastInsertRowid;
      copy.run(id, iso(i % 10));
      continue;
    }
    for (const r of batch) r.windowStart = stamp;
    writeSamples(db, batch);
  }
});
for (let hour = 1; hour <= hours; hour++) {
  writeMinutes(hour === 1 ? 10 : (hour - 1) * 60, hour * 60);
  const bytes = checkpoint(db, newPath);
  const total = db.query<{ n: number }, []>("SELECT sum(n) n FROM resource_requests").get()!.n;
  assert.equal(total, requests * hour * 6);
  print("replay", { hour, bytes, total });
}
const actual = db
  .query<{ n: number; rows: number }, []>("SELECT sum(count) n,count(*) rows FROM metric_sample")
  .get()!;
assert.equal(actual.n, requests * hours * 6);
assert.equal(actual.rows, samples * hours * 6);
const before = checkpoint(db, newPath);
const allocation = db
  .query("SELECT name,sum(pgsize) bytes FROM dbstat GROUP BY name ORDER BY bytes DESC")
  .all();
print("retained", { hours, ...actual, bytes: before, allocation });
if (dashboard) {
  const time = performance.now();
  let blocks = 0;
  while (buildNextBlock(db, upper)) {
    if (++blocks % 30 === 0) print("progress", { blocks, ms: performance.now() - time });
  }
  print("indexed", { blocks, ms: performance.now() - time, bytes: checkpoint(db, newPath) });
  db.close();
  process.exit(0);
}
let removed = 0;
while (true) {
  const n = pruneMetrics(db, iso(10)).changes;
  removed += n;
  if (n < 10000) break;
}
assert.equal(removed, samples);
writeMinutes(hours * 60, hours * 60 + 10);
assert.equal(db.query<{ n: number }, []>("SELECT sum(n) n FROM resource_requests").get()!.n, actual.n);
print("rotated", { removed, minutes: 10, bytes: checkpoint(db, newPath) });
if (hours >= 2) print("archived", checkArchivedHour(db));
db.close();
