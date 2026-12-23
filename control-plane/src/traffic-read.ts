import { BUCKET_COUNT } from "../../shared/telemetry.ts";
import type { DB } from "./db.ts";
import { scopedSamples } from "./metric-samples.ts";
import { classify, emptyTotals, fold, type Row, type Totals } from "./metric-totals.ts";
import {
  addSeries,
  addTotals,
  group,
  plus,
  unpack,
  unpackRank,
  upper,
  width,
  type BlockHeader,
  type Dimension,
} from "./traffic-block.ts";

export interface TrafficQuery {
  environments: readonly string[];
  since: string;
  until?: string;
  previous?: string;
  allowed: readonly string[] | null;
  mode: "dashboard" | "summary" | "resources" | "instances" | "consumers" | "health";
  top?: number;
  spark?: { sinceMs: number; sliceMs: number; size: number };
}

export type TrafficResult = ReturnType<typeof readTraffic>;

// All blocks, dictionary entries and uncovered minutes come from the same
// SQLite snapshot, including the comparison window. The core file stays free.
export function readTraffic(db: DB, q: TrafficQuery, packed: boolean) {
  const { allowed, mode, spark } = q;
  const environments = new Set(q.environments);
  let scope = allowed === null ? null : new Set(allowed);
  const minutes = new Map<string, Totals>(),
    groups = new Map<string, Totals>();
  const series = new Map<string, number[]>(),
    outcomes = new Map<string, number>(),
    statuses = new Map<number, number>();
  const totals = emptyTotals(),
    previous = emptyTotals();
  const result = { totals, previous, minutes, groups, outcomes, statuses, series };
  if (!environments.size || scope?.size === 0) return result;
  const chart = mode === "dashboard" || mode === "summary";
  const until = q.until ?? upper;
  const start = q.previous ?? q.since;
  const slot = (stamp: string) => Math.floor((Date.parse(stamp) - spark!.sinceMs) / spark!.sliceMs);
  function point(id: string, index: number, count: number) {
    if (index < 0 || index >= spark!.size) return;
    let values = series.get(id);
    if (!values) series.set(id, (values = new Array<number>(spark!.size).fill(0)));
    values[index]! += count;
  }

  // Also used for the live tail, partial blocks, upgrades and invalidations.
  // Never materialise the sample set or apply a LIMIT ahead of aggregation.
  function raw(first: string, last: string) {
    const resources = "resource_id IN (SELECT value FROM json_each(?))";
    const filter = packed ? `series IN (SELECT id FROM metric_series WHERE ${resources})` : resources;
    const rows = db.query<Row, string[]>(`SELECT * FROM ${packed ? scopedSamples : "telemetry_rollup"}
      WHERE environment IN (SELECT value FROM json_each(?)) AND window_start>=? AND window_start<=?
      AND window_start<? ${scope ? `AND ${filter}` : ""} ${mode === "consumers" ? "AND subscription_id<>''" : ""}`);
    for (const row of rows.iterate(
      JSON.stringify(q.environments),
      first,
      last,
      until,
      ...(scope ? [JSON.stringify(allowed)] : []),
    )) {
      if (row.window_start < q.since) {
        fold(previous, row);
        continue;
      }
      if (chart) {
        fold(totals, row);
        fold(group(minutes, row.window_start), row);
      }
      if (mode === "summary") {
        plus(outcomes, row.outcome, row.count);
        plus(statuses, row.status, row.count);
      } else {
        const id =
          mode === "consumers"
            ? row.subscription_id
            : mode === "instances"
              ? row.instance_id
              : row.resource_id;
        fold(group(groups, id), row);
        if (spark) point(id, slot(row.window_start), row.count);
      }
    }
  }

  let dictionary: Map<number, Dimension> | undefined;
  function dimensions() {
    if (!dictionary) {
      dictionary = new Map();
      for (const row of db
        .query<Dimension, []>("SELECT id,resource_id,subscription_id,outcome,status FROM metric_series")
        .iterate())
        if (!scope || scope.has(row.resource_id)) dictionary.set(row.id, row);
    }
    return dictionary;
  }

  let ranking = mode === "dashboard" && allowed === null && q.top !== undefined;
  // Fold dense series ids numerically and resolve their labels once, after
  // all selected blocks. Sparse/high ids use the bounded map path below.
  const stride = BUCKET_COUNT + 2;
  let dense: Float64Array | undefined;
  const ranked = new Map<number, { resource: string; kind: ReturnType<typeof classify>; t: Totals }>();
  function cached(prefix: string, prior: boolean, partial: boolean) {
    if (partial && !ranking) return false;
    const row = db
      .query<{ overview: Uint8Array }, [string]>("SELECT overview FROM metric_block WHERE prefix=?")
      .get(prefix);
    if (!row?.overview.length) return false;
    const header = JSON.parse(Buffer.from(Bun.zstdDecompressSync(row.overview)).toString()) as BlockHeader;
    let sums: ReturnType<typeof unpack> | undefined, points: ReturnType<typeof unpack> | undefined;
    let rank: ReturnType<typeof unpackRank> | undefined;
    for (const env of header.groups) {
      if (!environments.has(env.environment)) continue;
      if (!scope) {
        if (chart)
          for (const [stamp, t] of env.minutes) {
            if (stamp < start || stamp >= until) continue;
            if (stamp < q.since) addTotals(previous, t);
            else {
              addTotals(totals, t);
              addTotals(group(minutes, stamp), t);
            }
          }
        if (prior) continue;
        if (mode === "summary") {
          for (const [key, n] of env.outcomes) plus(outcomes, key, n);
          for (const [key, n] of env.statuses) plus(statuses, key, n);
          continue;
        }
        if (mode === "instances") {
          for (const [id, t] of env.instances) addTotals(group(groups, id), t);
          continue;
        }
      }
      const dims = dimensions();
      const slots = spark ? env.minutes.map(([stamp]) => slot(stamp)) : [];
      // A sparkline needs no minute detail if the whole block falls into one slot.
      if (!partial && (ranking || (spark && slots[0] === slots.at(-1)))) {
        rank ??= unpackRank(
          db
            .query<{ ranking: Uint8Array }, [string]>("SELECT ranking FROM metric_block WHERE prefix=?")
            .get(prefix)!.ranking,
          header.rankBytes,
        );
        if (ranking) {
          dense ??= new Float64Array(
            stride *
              Math.min(
                100001,
                1 + db.query<{ id: number }, []>("SELECT max(id) id FROM metric_series").get()!.id,
              ),
          );
        }
        for (let i = env.rankFrom; i < env.rankTo;) {
          const id = rank[i++]!,
            n = rank[i++]!,
            bins = rank[i++]!;
          const base = id * stride;
          if (dense && base < dense.length) {
            dense[base] = 1;
            dense[base + 1]! += n;
            for (let k = 0; k < bins; k++) dense[base + 2 + rank[i++]!]! += rank[i++]!;
            continue;
          }
          let target = ranked.get(id);
          if (!target) {
            const dim = dims.get(id);
            if (!dim) {
              i += 2 * bins;
              continue;
            }
            ranked.set(
              id,
              (target = {
                resource: dim.resource_id,
                kind: classify(dim.outcome),
                t: group(groups, dim.resource_id),
              }),
            );
          }
          target.t.requests += n;
          target.t[target.kind] += n;
          if (spark) point(target.resource, slots[0]!, n);
          for (let k = 0; k < bins; k++) target.t.buckets[rank[i++]!]! += rank[i++]!;
        }
        continue;
      }
      sums ??= unpack(
        db.query<{ sums: Uint8Array }, [string]>("SELECT sums FROM metric_block WHERE prefix=?").get(prefix)!
          .sums,
      );
      const project = !prior && (partial || spark || (scope && chart));
      const minuteTargets = new Array<Totals>(env.minutes.length);
      for (let i = env.from; i < env.to; i += width) {
        const dim = dims.get(sums[i]!);
        if (!dim) continue;
        const kind = classify(dim.outcome);
        if (prior) {
          addSeries(previous, sums, i, kind);
          continue;
        }
        if (scope && chart) addSeries(totals, sums, i, kind);
        if (mode === "summary") {
          plus(outcomes, dim.outcome, sums[i + 2]!);
          plus(statuses, dim.status, sums[i + 2]!);
        } else if (!partial) {
          const id = mode === "consumers" ? dim.subscription_id : dim.resource_id;
          if (mode === "consumers" && !id) continue;
          addSeries(group(groups, id), sums, i, kind);
        }
        if (!project) continue;
        points ??= unpack(
          db
            .query<{ points: Uint8Array }, [string]>("SELECT points FROM metric_block WHERE prefix=?")
            .get(prefix)!.points,
          header.small,
        );
        for (let j = i === 0 ? 0 : sums[i - width + 1]!; j < sums[i + 1]!;) {
          const ordinal = points[j++]!,
            n = points[j++]!,
            bins = points[j++]!;
          if (partial) {
            const stamp = env.minutes[ordinal]![0];
            if (stamp < q.since || stamp >= until) {
              j += 2 * bins;
              continue;
            }
            const t = group(groups, dim.resource_id);
            t.requests += n;
            t[kind] += n;
            for (let k = 0; k < bins; k++) t.buckets[points[j++]!]! += points[j++]!;
          } else if (spark) {
            point(dim.resource_id, slots[ordinal]!, n);
            j += 2 * bins;
          } else {
            const minute = (minuteTargets[ordinal] ??= group(minutes, env.minutes[ordinal]![0]));
            minute.requests += n;
            minute[kind] += n;
            for (let k = 0; k < bins; k++) minute.buckets[points[j++]!]! += points[j++]!;
          }
        }
      }
    }
    return true;
  }

  db.transaction(() => {
    if (!packed || (scope && mode === "instances")) {
      raw(start, until);
      return;
    }
    if (scope) {
      // A handful of indexed series can be cheaper than decoding an estate.
      const ids = JSON.stringify(allowed);
      const refs = db
        .query<{ n: number }, [string]>(
          "SELECT coalesce(sum(refs),0) n FROM metric_series WHERE resource_id IN (SELECT value FROM json_each(?))",
        )
        .get(ids)!.n;
      if (!refs) return;
      if (refs < 50000 && db.query("SELECT 1 FROM metric_block LIMIT 1 OFFSET 10").get()) {
        raw(start, until);
        return;
      }
      if (
        mode === "dashboard" &&
        q.top !== undefined &&
        !db
          .query(
            "SELECT 1 FROM metric_series WHERE resource_id NOT IN (SELECT value FROM json_each(?)) LIMIT 1",
          )
          .get(ids)
      ) {
        // Only this snapshot has been checked. Never cache the authorization decision.
        scope = null;
        ranking = true;
      }
    }
    const windows = db
      .query<{ prefix: string; first: string; last: string }, []>(
        "SELECT substr(stamp,1,15) prefix,min(stamp) first,max(stamp) last FROM metric_window GROUP BY 1 ORDER BY 1",
      )
      .all();
    for (const { prefix, first, last } of windows) {
      if (last < start || first >= until) continue;
      const partial = first < start || last >= until || (first < q.since && last >= q.since);
      if (cached(prefix, last < q.since, partial)) continue;
      raw(first < start ? start : first, last);
    }
  })();
  if (dense && dictionary) {
    for (const [id, dim] of dictionary) {
      const offset = id * stride;
      if (!dense[offset]) continue;
      const t = group(groups, dim.resource_id);
      t.requests += dense[offset + 1]!;
      t[classify(dim.outcome)] += dense[offset + 1]!;
      for (let b = 0; b < BUCKET_COUNT; b++) t.buckets[b]! += dense[offset + 2 + b]!;
    }
  }
  if (q.top !== undefined)
    result.groups = new Map(
      [...groups].sort(([a, x], [b, y]) => y.requests - x.requests || a.localeCompare(b)).slice(0, q.top),
    );
  return result;
}
