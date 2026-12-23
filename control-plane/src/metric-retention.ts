import type { DB } from "./db.ts";
import { emptyBuckets } from "../../shared/telemetry.ts";
import { encodeBins, mergeBins, expiry, invalidateBlock } from "./metric-samples.ts";
import type { Row } from "./api/telemetry.ts";

const LIMIT = 10_000;
type Expired = Row & { environment: string; win: number; series: number; source: number };
const hourOf = (stamp: string) => new Date(Math.floor(Date.parse(stamp) / 3600000) * 3600000).toISOString();

// All detail deletes, the replay fence and the corresponding archive increments
// commit together. No write can resurrect a key that has already been archived.
export function expireSamples(db: DB, cutoff: string, archiveCutoff?: string) {
  return db
    .transaction(() => {
      db.run("UPDATE metric_expiry SET cutoff=max(cutoff,?)", [cutoff]);
      const boundary = expiry(db);
      const removed = db.run(
        `DELETE FROM metric_hour WHERE (hour,environment,resource_id,outcome,status)
      IN (SELECT hour,environment,resource_id,outcome,status FROM metric_hour WHERE hour<? ORDER BY hour LIMIT ?)`,
        [archiveCutoff ?? "9999", LIMIT],
      ).changes;
      if (removed === LIMIT) return { changes: LIMIT };
      const rows = db
        .query<Expired, [string, number]>(
          `
      SELECT win,series,source,environment,stamp window_start,resource_id,outcome,status,
        count,duration_ms_sum,coalesce(peak,duration_ms_sum) duration_ms_max,bytes_in,bytes_out,
        total_bins buckets_json,gateway_bins gateway_buckets_json,backend_count,backend_ms_sum
      FROM metric_window w CROSS JOIN metric_sample p ON p.win=w.id
      JOIN metric_source g ON g.id=p.source JOIN metric_series s ON s.id=p.series
      WHERE stamp<? ORDER BY stamp LIMIT ?`,
        )
        .all(boundary, LIMIT);
      const discard = db.query("DELETE FROM metric_sample WHERE win=? AND series=? AND source=?");
      const windows = new Set<number>();
      for (const row of rows) {
        if (!windows.has(row.win)) invalidateBlock(db, row.window_start);
        discard.run(row.win, row.series, row.source);
        windows.add(row.win);
      }
      const clean = db.query(
        "DELETE FROM metric_window WHERE id=? AND NOT EXISTS(SELECT 1 FROM metric_sample WHERE win=metric_window.id)",
      );
      for (const win of windows) clean.run(win);
      if (archiveCutoff && rows.length) archive(db, rows, archiveCutoff);
      return { changes: rows.length };
    })
    .immediate();
}

function archive(db: DB, rows: Expired[], archiveCutoff: string) {
  const prior = db.query<Row, (string | number)[]>(`SELECT * FROM metric_hour
    WHERE hour=? AND environment=? AND resource_id=? AND outcome=? AND status=?`);
  const save = db.query("INSERT OR REPLACE INTO metric_hour VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)");
  const groups = new Map<string, { key: (string | number)[]; samples: Row[] }>();
  for (const row of rows) {
    const hour = hourOf(row.window_start);
    if (hour < archiveCutoff) continue;
    const key = [hour, row.environment, row.resource_id, row.outcome, row.status];
    const id = JSON.stringify(key);
    let group = groups.get(id);
    if (!group) {
      const existing = prior.get(...key);
      group = { key, samples: existing ? [existing] : [] };
      groups.set(id, group);
    }
    group.samples.push(row);
  }
  for (const { key, samples } of groups.values()) {
    const bins = emptyBuckets(),
      gateway = emptyBuckets();
    let count = 0,
      sum = 0,
      peak = 0,
      input = 0,
      output = 0,
      backend = 0,
      calls = 0;
    for (const row of samples) {
      count += row.count;
      sum += row.duration_ms_sum;
      peak = Math.max(peak, row.duration_ms_max);
      input += row.bytes_in;
      output += row.bytes_out;
      backend += row.backend_ms_sum ?? 0;
      calls += row.backend_count ?? 0;
      mergeBins(bins, row.buckets_json);
      mergeBins(gateway, row.gateway_buckets_json);
    }
    save.run(...key, count, sum, peak, input, output, encodeBins(bins), encodeBins(gateway), backend, calls);
  }
}

// Never expose the in-progress hour during a bounded, multi-transaction sweep.
export function completedHoursBefore(db: DB) {
  const cutoff = expiry(db);
  if (!cutoff) return "";
  const oldest = db.query<{ stamp: string | null }, []>("SELECT min(stamp) stamp FROM metric_window").get()!
    .stamp;
  return hourOf(oldest && oldest < cutoff ? oldest : cutoff);
}
