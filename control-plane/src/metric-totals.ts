import { mergeBins } from "./metric-samples.ts";
import {
  emptyBuckets,
  GATEWAY_REJECTIONS,
  percentile,
  roundMs,
  SERVED_OUTCOMES,
} from "../../shared/telemetry.ts";
const REJECTION_SET = new Set<string>(GATEWAY_REJECTIONS);
const SERVED = new Set<string>(SERVED_OUTCOMES);

export interface Row {
  window_start: string;
  resource_id: string;
  subscription_id: string;
  instance_id: string;
  outcome: string;
  status: number;
  count: number;
  duration_ms_sum: number;
  duration_ms_max: number;
  bytes_in: number;
  bytes_out: number;
  buckets_json: string | Uint8Array;
  gateway_buckets_json: string | Uint8Array;
  backend_ms_sum: number;
  backend_count: number;
}

export interface Totals {
  requests: number;
  ok: number;
  gatewayRejections: number;
  upstreamErrors: number;
  /** Folded past a gateway's series cap, which keeps the count and loses how each one ended. */
  unclassified: number;
  bytesIn: number;
  bytesOut: number;
  durationMsSum: number;
  durationMsMax: number;
  buckets: number[];
  /** The gateway's own contribution, bucketed per request on the instance. */
  gatewayBuckets: number[];
  backendMsSum: number;
  backendCount: number;
}

export function emptyTotals(): Totals {
  return {
    requests: 0,
    ok: 0,
    gatewayRejections: 0,
    upstreamErrors: 0,
    unclassified: 0,
    bytesIn: 0,
    bytesOut: 0,
    durationMsSum: 0,
    durationMsMax: 0,
    buckets: emptyBuckets(),
    gatewayBuckets: emptyBuckets(),
    backendMsSum: 0,
    backendCount: 0,
  };
}

export function classify(outcome: string) {
  // Not an outcome: the gateway's overflow series holds served, refused and failed requests alike.
  // Counted with the failures, an estate past the cap read as an outage (review 2026-12-23, slice 11).
  if (outcome === "overflow") return "unclassified";
  return SERVED.has(outcome) ? "ok" : REJECTION_SET.has(outcome) ? "gatewayRejections" : "upstreamErrors";
}

export function fold(into: Totals, row: Row): Totals {
  into.requests += row.count;
  // Every outcome lands in exactly one bucket. `served` is wider than the literal `ok`
  // outcome: a cache hit, a completed stream and a JSON-RPC error are all requests that got an
  // answer, and the detail survives in the outcome breakdown either way.
  into[classify(row.outcome)] += row.count;
  into.bytesIn += row.bytes_in;
  into.bytesOut += row.bytes_out;
  into.durationMsSum += row.duration_ms_sum;
  into.durationMsMax = Math.max(into.durationMsMax, row.duration_ms_max);
  into.backendMsSum += row.backend_ms_sum ?? 0;
  into.backendCount += row.backend_count ?? 0;
  mergeBins(into.buckets, row.buckets_json);
  // `'[]'` is what a row written before v14 carries, and `addBuckets` folds it as nothing — which
  // is the correct reading: those requests were counted, and their attribution was never recorded.
  mergeBins(into.gatewayBuckets, row.gateway_buckets_json);
  return into;
}

// Combining sums in a different order can put the same half-microsecond
// average just below a rounding boundary. Discard floating point noise first.
function meanMs(sum: number, n: number) {
  return n === 0 ? null : roundMs(Number((sum / n).toPrecision(12)));
}

/** The share of the requests whose outcome is known that nobody was served; null when none is known. */
export function errorRate(totals: Totals) {
  const known = totals.requests - totals.unclassified;
  if (known === 0) return totals.requests === 0 ? 0 : null;
  return 1 - totals.ok / known;
}

/** Percentiles are interpolated inside a bucket, so they are labelled approximate everywhere. */
export function summarise(totals: Totals) {
  /**
   * How many requests carry a latency attribution, which is what qualifies the three `gateway*`
   * percentiles below. It is not `requests`: rows written before v14 have none, and a stream's
   * duration is deliberately excluded (see `InstanceTelemetry.record`). Reported rather than
   * inferred, so a percentile drawn from a tenth of the traffic cannot be read as the whole of it.
   */
  const attributed = totals.gatewayBuckets.reduce((sum, n) => sum + n, 0);
  return {
    requests: totals.requests,
    ok: totals.ok,
    gatewayRejections: totals.gatewayRejections,
    upstreamErrors: totals.upstreamErrors,
    unclassified: totals.unclassified,
    errorRate: errorRate(totals),
    bytesIn: totals.bytesIn,
    bytesOut: totals.bytesOut,
    // `roundMs`, not `Math.round`: an estate whose gateway answers in 0.34 ms reported an average
    // of 0 before this, which reads as "no data" and is the opposite of the truth.
    avgMs: meanMs(totals.durationMsSum, totals.requests),
    maxMs: totals.durationMsMax,
    p50Ms: percentile(totals.buckets, 0.5),
    p95Ms: percentile(totals.buckets, 0.95),
    p99Ms: percentile(totals.buckets, 0.99),
    /**
     * What this gateway added, as opposed to what the caller waited for. The pair is the whole
     * point: `p95Ms` of 500 with `gatewayP95Ms` of 0.4 is a slow backend, and the same `p95Ms` with
     * a `gatewayP95Ms` of 480 is a slow gateway. Before v14 the estate could not tell those apart
     * from this screen, and the difference is the only actionable thing in the row.
     */
    gatewayP50Ms: percentile(totals.gatewayBuckets, 0.5),
    gatewayP95Ms: percentile(totals.gatewayBuckets, 0.95),
    gatewayP99Ms: percentile(totals.gatewayBuckets, 0.99),
    gatewayAttributed: attributed,
    /** Averaged over the requests that made a backend call, never over the ones that did not. */
    avgBackendMs: meanMs(totals.backendMsSum, totals.backendCount),
    backendCount: totals.backendCount,
    approximate: true,
  };
}

export function groupBy(rows: Iterable<Row>, key: (row: Row) => string): Map<string, Totals> {
  const groups = new Map<string, Totals>();
  for (const row of rows) {
    const id = key(row);
    let totals = groups.get(id);
    if (!totals) {
      totals = emptyTotals();
      groups.set(id, totals);
    }
    fold(totals, row);
  }
  return groups;
}
