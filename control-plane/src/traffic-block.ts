import type { DB } from "./db.ts";
import { BUCKET_COUNT } from "../../shared/telemetry.ts";
import { classify, emptyTotals, fold, type Row, type Totals } from "./metric-totals.ts";
import { mergeBins } from "./metric-samples.ts";

// A derived ten-minute block can always be discarded. Its series ids are local
// to this SQLite snapshot. Deletion or replacement invalidates the block first.
export type Dimension = Pick<Row, "resource_id" | "subscription_id" | "outcome" | "status"> & { id: number };
export type Overview = {
  environment: string;
  minutes: [string, Totals][];
  instances: [string, Totals][];
  outcomes: [string, number][];
  statuses: [number, number][];
  from: number;
  to: number;
  rankFrom: number;
  rankTo: number;
};
export const width = 9 + 2 * BUCKET_COUNT;
export const upper = "9999-12-31T23:59:59.999Z";

export function group<K>(map: Map<K, Totals>, key: K) {
  let totals = map.get(key);
  if (!totals) map.set(key, (totals = emptyTotals()));
  return totals;
}
export function plus<K>(map: Map<K, number>, key: K, n: number) {
  map.set(key, (map.get(key) ?? 0) + n);
}

export function addTotals(to: Totals, other: Totals) {
  to.requests += other.requests;
  to.ok += other.ok;
  to.upstreamErrors += other.upstreamErrors;
  // Absent from a block built before v1.5.2, which counted them as failures.
  to.unclassified += other.unclassified ?? 0;
  to.gatewayRejections += other.gatewayRejections;
  to.bytesIn += other.bytesIn;
  to.bytesOut += other.bytesOut;
  to.durationMsSum += other.durationMsSum;
  to.durationMsMax = Math.max(to.durationMsMax, other.durationMsMax);
  to.backendCount += other.backendCount;
  to.backendMsSum += other.backendMsSum;
  for (let i = 0; i < BUCKET_COUNT; i++) {
    to.buckets[i]! += other.buckets[i]!;
    to.gatewayBuckets[i]! += other.gatewayBuckets[i]!;
  }
}

function pack(values: number[], small = false) {
  const view = small ? Uint8Array.from(values) : Float64Array.from(values);
  return Bun.zstdCompressSync(new Uint8Array(view.buffer), { level: 1 });
}
export function unpack(bytes: Uint8Array, small = false) {
  const view = Bun.zstdDecompressSync(bytes);
  if (small) return view;
  return new Float64Array(view.buffer, view.byteOffset, view.byteLength / 8);
}
export type BlockHeader = { small: boolean; rankBytes: number; groups: Overview[] };

// The top ten need just request categories and the end-to-end histogram.
// Keep this narrow read independent of the detailed consumer and API sums.
export function unpackRank(bytes: Uint8Array, size: number) {
  const view = Bun.zstdDecompressSync(bytes);
  const length = view.byteLength / size;
  if (size === 2) return new Uint16Array(view.buffer, view.byteOffset, length);
  if (size === 4) return new Uint32Array(view.buffer, view.byteOffset, length);
  return new Float64Array(view.buffer, view.byteOffset, length);
}

export function buildBlock(db: DB, prefix: string) {
  const sums: number[] = [],
    points: number[] = [],
    rank: number[] = [];
  const groups: Overview[] = [];
  const query = db.query<Row & { series: number; environment: string }, [number]>(`
    SELECT series,environment,instance_id,resource_id,subscription_id,outcome,status,count,
      duration_ms_sum,coalesce(peak,duration_ms_sum) duration_ms_max,bytes_in,bytes_out,
      total_bins buckets_json,gateway_bins gateway_buckets_json,backend_count,backend_ms_sum
    FROM metric_sample p JOIN metric_series s ON p.series=s.id
    JOIN metric_source g ON p.source=g.id WHERE p.win=?`);
  type Series = { totals: Totals; points: number[] };
  const envs = new Map<
    string,
    {
      minutes: Map<string, Totals>;
      instances: Map<string, Totals>;
      outcomes: Map<string, number>;
      statuses: Map<number, number>;
      series: Map<number, Series>;
    }
  >();
  const bins = new Array<number>(BUCKET_COUNT);
  const windows = db
    .query<{ stamp: string; id: number }, [string]>(
      "SELECT stamp,id FROM metric_window WHERE substr(stamp,1,15)=? ORDER BY stamp",
    )
    .all(prefix);
  // Bound scratch memory even for exceptionally high-cardinality minutes.
  // An empty marker leaves reads on the streaming path until the next mutation.
  let distinct = 0,
    projected = 0;
  for (const win of windows) {
    for (const row of query.iterate(win.id)) {
      const env = row.environment;
      let e = envs.get(env);
      if (!e)
        envs.set(
          env,
          (e = {
            minutes: new Map(),
            instances: new Map(),
            outcomes: new Map(),
            statuses: new Map(),
            series: new Map(),
          }),
        );
      fold(group(e.minutes, win.stamp), row);
      fold(group(e.instances, row.instance_id), row);
      plus(e.statuses, row.status, row.count);
      plus(e.outcomes, row.outcome, row.count);
      let series = e.series.get(row.series);
      if (projected > 4000000) return null;
      if (!series) {
        if (++distinct > 100000) return null;
        e.series.set(row.series, (series = { totals: emptyTotals(), points: [] }));
      }
      fold(series.totals, row);
      // Minute projections only need requests and the client latency histogram.
      // Keep zero/absent histograms distinct from an attributed request.
      const list = series.points;
      list.push(e.minutes.size - 1, row.count, 0);
      const size = list.length - 1;
      bins.fill(0);
      mergeBins(bins, row.buckets_json);
      for (let b = 0; b < bins.length; b++)
        if (bins[b]) {
          list.push(b, bins[b]!);
          list[size]!++;
        }
      projected += 3 + 2 * list[size]!;
    }
  }
  for (const [environment, e] of envs) {
    const from = sums.length,
      rankFrom = rank.length;
    for (const [id, { totals: t, points: values }] of e.series) {
      for (const value of values) points.push(value);
      rank.push(id, t.requests, 0);
      const size = rank.length - 1;
      for (let b = 0; b < t.buckets.length; b++)
        if (t.buckets[b]) {
          rank.push(b, t.buckets[b]!);
          rank[size]!++;
        }
      sums.push(
        id,
        points.length,
        t.requests,
        t.bytesIn,
        t.bytesOut,
        t.durationMsSum,
        t.durationMsMax,
        t.backendMsSum,
        t.backendCount,
        ...t.buckets,
        ...t.gatewayBuckets,
      );
    }
    groups.push({
      environment,
      from,
      to: sums.length,
      rankFrom,
      rankTo: rank.length,
      minutes: [...e.minutes],
      instances: [...e.instances],
      outcomes: [...e.outcomes],
      statuses: [...e.statuses],
    });
  }
  const small = points.every((v) => Number.isInteger(v) && v >= 0 && v < 256);
  const Rank = rank.every((v) => Number.isInteger(v) && v >= 0 && v < 65536)
    ? Uint16Array
    : rank.every((v) => Number.isInteger(v) && v >= 0 && v < 2 ** 32)
      ? Uint32Array
      : Float64Array;
  const header: BlockHeader = { small, rankBytes: Rank.BYTES_PER_ELEMENT, groups };
  return {
    overview: Bun.zstdCompressSync(Buffer.from(JSON.stringify(header)), { level: 1 }),
    ranking: Bun.zstdCompressSync(new Uint8Array(Rank.from(rank).buffer), { level: 1 }),
    sums: pack(sums),
    points: pack(points, small),
  };
}

// Called on the writer between flushes. A deferred transaction upgrades to a
// write only after aggregation. SQLITE_BUSY_SNAPSHOT leaves the block absent.
export function buildNextBlock(db: DB, before = new Date().toISOString()) {
  return db.transaction(() => {
    const key = db
      .query<{ prefix: string }, [string]>(
        `
      SELECT substr(stamp,1,15) prefix FROM metric_window w WHERE stamp<?
        AND NOT EXISTS(SELECT 1 FROM metric_block b WHERE b.prefix=substr(w.stamp,1,15))
      ORDER BY stamp DESC LIMIT 1`,
      )
      .get(before.slice(0, 15));
    if (!key) return false;
    const block = buildBlock(db, key.prefix);
    if (block)
      db.run("INSERT INTO metric_block VALUES(?,?,?,?,?)", [
        key.prefix,
        block.overview,
        block.ranking,
        block.sums,
        block.points,
      ]);
    else db.run("INSERT INTO metric_block VALUES(?,x'',x'',x'',x'')", [key.prefix]);
    return true;
  })();
}

export function addSeries(
  t: Totals,
  data: Float64Array | Uint8Array,
  i: number,
  kind: ReturnType<typeof classify>,
) {
  t.requests += data[i + 2]!;
  t[kind] += data[i + 2]!;
  t.bytesIn += data[i + 3]!;
  t.bytesOut += data[i + 4]!;
  t.durationMsSum += data[i + 5]!;
  t.durationMsMax = Math.max(t.durationMsMax, data[i + 6]!);
  t.backendMsSum += data[i + 7]!;
  t.backendCount += data[i + 8]!;
  for (let j = 0; j < BUCKET_COUNT; j++) {
    t.buckets[j]! += data[i + 9 + j]!;
    t.gatewayBuckets[j]! += data[i + 9 + BUCKET_COUNT + j]!;
  }
}
