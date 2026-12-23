import type { DB } from "./db.ts";
import type { BufferedSeries } from "./telemetry.ts";
import { BUCKET_COUNT, widenBuckets } from "../../shared/telemetry.ts";

const compact = new WeakSet<DB>();
export const compactMetrics = (db: DB) => compact.has(db);

// Each nonzero bin is a byte index followed by an unsigned base-128 count.
// Old reporters could send non-integer counters. Keep those as JSON.
export function encodeBins(values: readonly number[]) {
  const bins = widenBuckets(values);
  const bytes: number[] = [];
  for (let i = 0; i < bins.length; i++) {
    let n = bins[i]!;
    if (n === 0) continue;
    if (i >= BUCKET_COUNT || !Number.isSafeInteger(n) || n < 0) return JSON.stringify(bins);
    bytes.push(i);
    while (n >= 128) {
      bytes.push(128 + (n % 128));
      n = Math.floor(n / 128);
    }
    bytes.push(n);
  }
  return Uint8Array.from(bytes);
}

export function mergeBins(into: number[], value: string | Uint8Array) {
  if (typeof value === "string") {
    const bins = widenBuckets(JSON.parse(value || "[]"));
    for (let i = 0; i < BUCKET_COUNT; i++) into[i]! += bins[i] ?? 0;
    return;
  }
  for (let i = 0; i < value.length;) {
    const index = value[i++]!;
    let n = 0,
      scale = 1;
    while (true) {
      const digit = value[i++];
      if (index >= BUCKET_COUNT || digit === undefined || scale > Number.MAX_SAFE_INTEGER)
        throw new Error("Invalid telemetry histogram");
      n += (digit % 128) * scale;
      if (digit < 128) break;
      scale *= 128;
    }
    into[index]! += n;
  }
}

const sampleColumns = `environment,instance_id,run_id,stamp window_start,
    resource_id,subscription_id,outcome,status,count,duration_ms_sum,coalesce(peak,duration_ms_sum) duration_ms_max,
    bytes_in,bytes_out,total_bins buckets_json,gateway_bins gateway_buckets_json,backend_ms_sum,backend_count`;

// For scoped reads, walk only the requested minutes and look up matching
// integer series within each. CROSS JOIN keeps the time range outermost.
export const scopedSamples = `(SELECT p.series, ${sampleColumns}
    FROM metric_window w CROSS JOIN metric_sample p ON p.win=w.id
    JOIN metric_series s ON p.series=s.id JOIN metric_source g ON p.source=g.id)`;

// The series dictionary is also the subscription and resource index. Neither
// index repeats the series strings for each minute and replica.
const schema = `
  CREATE TABLE metric_window (id INTEGER PRIMARY KEY, stamp TEXT NOT NULL UNIQUE);
  CREATE TABLE metric_source (id INTEGER PRIMARY KEY, environment TEXT NOT NULL,
    instance_id TEXT NOT NULL, run_id TEXT NOT NULL, refs INTEGER NOT NULL DEFAULT 0,
    UNIQUE(environment,instance_id,run_id));
  CREATE TABLE metric_series (id INTEGER PRIMARY KEY, resource_id TEXT NOT NULL,
    subscription_id TEXT NOT NULL, outcome TEXT NOT NULL, status INTEGER NOT NULL,
    n NUMERIC NOT NULL DEFAULT 0, refs INTEGER NOT NULL DEFAULT 0,
    UNIQUE(resource_id,subscription_id,outcome,status));
  CREATE INDEX series_by_subscription ON metric_series(subscription_id,outcome);
  CREATE TABLE metric_sample (
    win INTEGER NOT NULL, series INTEGER NOT NULL, source INTEGER NOT NULL,
    count NUMERIC NOT NULL, duration_ms_sum NUMERIC NOT NULL, peak NUMERIC,
    bytes_in NUMERIC NOT NULL, bytes_out NUMERIC NOT NULL,
    total_bins BLOB NOT NULL, gateway_bins BLOB NOT NULL, backend_ms_sum NUMERIC, backend_count NUMERIC,
    PRIMARY KEY(win,series,source)
  ) WITHOUT ROWID;
  CREATE INDEX samples_by_series ON metric_sample(series,win);
  CREATE VIEW telemetry_rollup AS SELECT ${sampleColumns}
    FROM metric_sample p JOIN metric_series s ON p.series=s.id
    JOIN metric_window w ON p.win=w.id JOIN metric_source g ON p.source=g.id;
  CREATE VIEW resource_requests AS SELECT resource_id,sum(n) n FROM metric_series GROUP BY resource_id;
  CREATE TRIGGER sample_insert AFTER INSERT ON metric_sample BEGIN
    UPDATE metric_series SET n=n+NEW.count,refs=refs+1 WHERE id=NEW.series;
    UPDATE metric_source SET refs=refs+1 WHERE id=NEW.source;
  END;
  CREATE TRIGGER sample_change AFTER UPDATE OF count ON metric_sample WHEN OLD.count<>NEW.count BEGIN
    UPDATE metric_series SET n=n+NEW.count-OLD.count WHERE id=NEW.series;
  END;
  CREATE TRIGGER sample_delete AFTER DELETE ON metric_sample BEGIN
    UPDATE metric_series SET n=n-OLD.count,refs=refs-1 WHERE id=OLD.series;
    DELETE FROM metric_series WHERE id=OLD.series AND refs=0;
    UPDATE metric_source SET refs=refs-1 WHERE id=OLD.source;
    DELETE FROM metric_source WHERE id=OLD.source AND refs=0;
  END;
  CREATE TABLE metric_expiry (singleton INTEGER PRIMARY KEY CHECK(singleton=1), cutoff TEXT NOT NULL);
  INSERT INTO metric_expiry VALUES(1,'');
  CREATE TABLE metric_hour (
    hour TEXT NOT NULL, environment TEXT NOT NULL, resource_id TEXT NOT NULL, outcome TEXT NOT NULL, status INTEGER NOT NULL,
    count NUMERIC NOT NULL, duration_ms_sum NUMERIC NOT NULL, duration_ms_max NUMERIC NOT NULL,
    bytes_in NUMERIC NOT NULL, bytes_out NUMERIC NOT NULL, buckets_json BLOB NOT NULL, gateway_buckets_json BLOB NOT NULL,
    backend_ms_sum NUMERIC NOT NULL, backend_count NUMERIC NOT NULL,
    PRIMARY KEY(hour,environment,resource_id,outcome,status)
  ) WITHOUT ROWID;
  CREATE INDEX hours_by_api ON metric_hour(environment,resource_id,hour);
  PRAGMA user_version=1;`;

export function initializeSamples(db: DB) {
  db.transaction(() => {
    const { user_version: version } = db.query<{ user_version: number }, []>("PRAGMA user_version").get()!;
    if (version > 2) throw Error("Unsupported metrics version");
    if (!version) {
      if (db.query("SELECT 1 FROM sqlite_master WHERE name='telemetry_rollup'").get()) {
        db.exec(`DROP TRIGGER IF EXISTS requests_insert;
          DROP TRIGGER IF EXISTS requests_update;
          DROP TRIGGER IF EXISTS requests_delete;
          DROP TABLE IF EXISTS resource_requests;
          ALTER TABLE telemetry_rollup RENAME TO legacy_samples;`);
      }
      db.exec(schema);
    }
    if (version < 2)
      db.exec(`
      CREATE TABLE metric_block(
        prefix TEXT PRIMARY KEY, overview BLOB NOT NULL, ranking BLOB NOT NULL, sums BLOB NOT NULL, points BLOB NOT NULL
      );
      PRAGMA user_version=2;`);
  }).immediate();
  compact.add(db);
}

// Summaries are expendable. Only retry complete, rolled-back transactions.
// If the detail alone cannot fit, propagate the failure to normal backpressure.
export function prioritizeSamples<T>(db: DB, write: () => T): T {
  try {
    return write();
  } catch (error) {
    if (
      (error as { code?: string })?.code !== "SQLITE_FULL" ||
      db.inTransaction ||
      !db.query("SELECT 1 FROM metric_block LIMIT 1").get()
    )
      throw error;
    db.exec("DELETE FROM metric_block");
    return write();
  }
}

function intern(db: DB, table: string, columns: string[]) {
  const get = db.query<{ id: number }, (string | number)[]>(
    `SELECT id FROM ${table} WHERE ${columns.map((c) => c + "=?").join(" AND ")}`,
  );
  const insert = db.query(`INSERT INTO ${table}(${columns}) VALUES(${columns.map(() => "?")})`);
  return (...key: (string | number)[]) => get.get(...key)?.id ?? Number(insert.run(...key).lastInsertRowid);
}

// A block contains every environment sharing the same UTC ten-minute prefix.
export function invalidateBlock(db: DB, stamp: string) {
  db.query("DELETE FROM metric_block WHERE prefix=?").run(stamp.slice(0, 15));
}

export function expiry(db: DB) {
  return db.query<{ cutoff: string }, []>("SELECT cutoff FROM metric_expiry").get()!.cutoff;
}

// Called inside the writer transaction. Local caches cannot survive rollback or id reuse.
export function writeSamples(db: DB, pending: BufferedSeries[], migrating = false) {
  const cutoff = expiry(db);
  const window = intern(db, "metric_window", ["stamp"]);
  const source = intern(db, "metric_source", ["environment", "instance_id", "run_id"]);
  const series = intern(db, "metric_series", ["resource_id", "subscription_id", "outcome", "status"]);
  const upsert = db.query(`INSERT INTO metric_sample VALUES(?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(win,series,source) DO ${
      migrating
        ? "NOTHING"
        : `UPDATE SET
      count=excluded.count,duration_ms_sum=excluded.duration_ms_sum,peak=excluded.peak,
      bytes_in=excluded.bytes_in,bytes_out=excluded.bytes_out,total_bins=excluded.total_bins,
      gateway_bins=excluded.gateway_bins,backend_ms_sum=excluded.backend_ms_sum,backend_count=excluded.backend_count`
    }`);
  let previous: BufferedSeries | undefined;
  let win = 0,
    src = 0;
  for (const row of pending) {
    if (row.windowStart < cutoff) continue;
    if (previous?.windowStart !== row.windowStart) {
      win = window(row.windowStart);
      invalidateBlock(db, row.windowStart);
    }
    if (
      !previous ||
      previous.environment !== row.environment ||
      previous.instanceId !== row.instanceId ||
      previous.runId !== row.runId
    )
      src = source(row.environment, row.instanceId, row.runId);
    previous = row;
    upsert.run(
      win,
      series(row.resourceId, row.subscriptionId, row.outcome, row.status),
      src,
      row.count,
      row.durationMsSum,
      row.durationMsMax === row.durationMsSum ? null : row.durationMsMax,
      row.bytesIn,
      row.bytesOut,
      encodeBins(row.buckets),
      encodeBins(row.gatewayBuckets),
      row.backendMsSum,
      row.backendCount,
    );
  }
}
