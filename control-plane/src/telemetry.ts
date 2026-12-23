import { expireSamples } from "./metric-retention.ts";
import { compactMetrics, writeSamples, prioritizeSamples } from "./metric-samples.ts";
import { compactRevisions } from "./revision-source.ts";
import {metricsDb, separateMetrics} from "./metrics-store.ts";
import { addBuckets, emptyBuckets, windowStartOf, type TelemetryReport } from "../../shared/telemetry.ts";
import { writeAudit } from "./audit.ts";
import { nowIso, type DB } from "./db.ts";
import { prunePlaygroundHistory, pruneRevisions } from "./retention.ts";
import type { App } from "./router.ts";

/**
 * Telemetry aggregation (plan G4, deviation D15).
 *
 * Design section 5.7's rule for `usage_counter` applies here for the same reason: N instances x
 * active subscriptions x poll rate against a single SQLite writer is a steady write load. So
 * reports accumulate in memory and are flushed on a slower cadence in one batched transaction.
 *
 * The report is **absolute per (window, series), never a delta**, and the flush **replaces**.
 * That is what makes a re-sent report idempotent, which matters because a lost response is the
 * normal outcome of a control-plane restart — exactly when someone is looking at the dashboard
 * (review V1-01). Two supporting rules: a request is counted in the minute it *completed*, so a
 * closed window never reopens; and the instance clears a window only once it is closed and
 * acknowledged.
 */
export interface BufferedSeries {
  environment: string;
  instanceId: string;
  runId: string;
  windowStart: string;
  resourceId: string;
  subscriptionId: string;
  outcome: string;
  status: number;
  count: number;
  durationMsSum: number;
  durationMsMax: number;
  bytesIn: number;
  bytesOut: number;
  buckets: number[];
  /** `duration − backend` per request, bucketed on the instance. See `TelemetrySeries`. */
  gatewayBuckets: number[];
  backendMsSum: number;
  backendCount: number;
}

/** Replaced, not changed, when more series arrive, so a flush under way marks only what it holds. */
interface ClosedWindow {
  storedAt: number | null;
  series: Set<string>;
}

const seriesKey = (s: { resourceId?: string | null; subscriptionId?: string | null; outcome: string; status: number }) =>
  `${s.resourceId ?? ""}|${s.subscriptionId ?? ""}|${s.outcome}|${s.status}`;

const OVERFLOW_RUN = "overflow";
/** Far beyond a full batch and a retention pass on a slow disk. */
const WORKER_DEADLINE_MS = 60_000;

export class TelemetryAggregator {
  private buffer = new Map<string, BufferedSeries>();
  /** `${instanceId}|${windowStart}` → run ids seen, so a crash loop cannot multiply rows. */
  private runsSeen = new Map<string, Set<string>>();
  /**
   * Closed windows by `${instanceId}|${runId}|${windowStart}`. Only once stored are they acknowledged
   * (review 2026-12-23 §M8), and only when every series sent is among those stored: a gateway that had to
   * cut its report down sends the rest of a minute later.
   */
  private closed = new Map<string, ClosedWindow>();
  /**
   * The folded row of each window, kept until the window is too old to be reported into. It outlives
   * the flush, because the flush replaces: started again from zero, the next folded run would erase
   * the ones before it (review 2026-12-23 §M6).
   */
  private folded = new Map<string, BufferedSeries>();
  private timer: ReturnType<typeof setInterval> | null = null;
  // Hold a rolled-back batch intact. The instance can safely retry its sealed windows
  // while SQLite recovers, without growing this buffer on every poll.
  private retryingFlush = false;
  foldedRuns = 0;

  constructor(
    private readonly db: DB,
    private readonly maxRunsPerInstanceWindow: number,
  ) {}

  /**
   * Buffers the report and returns the **closed** windows that are already stored, which are the ones
   * the instance may clear. A window received for the first time is acknowledged on the poll after
   * its flush: acknowledged on arrival, a control plane that died before the flush lost it for good.
   * Re-sending is safe, because a report is absolute and replaces. The current partial minute is
   * never acknowledged: it will be re-sent, and replaced, until it closes.
   */
  accept(
    environment: string,
    instanceId: string,
    runId: string,
    report: TelemetryReport,
    nowMs = Date.now(),
  ): string[] {
    if (this.retryingFlush || (this.storage && !this.storage.store.path)) return [];
    if (this.buffer.size + report.windows.reduce((sum,w)=>sum+w.series.length,0) > 100_000) return [];
    const currentWindow = windowStartOf(nowMs);
    const accepted: string[] = [];

    for (const window of report.windows ?? []) {
      const effectiveRun = this.runFor(instanceId, window.windowStart, runId);
      const mark = `${instanceId}|${runId}|${window.windowStart}`;
      const isClosed = window.windowStart < currentWindow;
      const known = this.closed.get(mark);
      const fresh = isClosed ? (window.series ?? []).filter((s) => !known?.series.has(seriesKey(s))) : [];
      if (isClosed) {
        // Nothing in it to store, so nothing to wait for, unless an earlier report of it still waits.
        if (!window.series?.length) {
          if (!known || known.storedAt) accepted.push(window.windowStart);
        } else if (fresh.length > 0) {
          this.closed.set(mark, { storedAt: null, series: new Set([...(known?.series ?? []), ...fresh.map(seriesKey)]) });
        } else if (known?.storedAt) {
          accepted.push(window.windowStart);
          // Whatever is sent of this minute from here on is stored before it is acknowledged too. A folded
          // run stays known, because adding a re-send of it a second time would be wrong.
          if (effectiveRun !== OVERFLOW_RUN) this.closed.delete(mark);
        }
      }
      // Folded runs share one row, so their counts add — which is right once per run and wrong for
      // every re-send. So a folded run is counted when its window closes, and only the first time.
      for (const series of (effectiveRun === OVERFLOW_RUN ? fresh : window.series) ?? []) {
        const key = [
          environment,
          instanceId,
          effectiveRun,
          window.windowStart,
          series.resourceId,
          series.subscriptionId,
          series.outcome,
          series.status,
        ].join("|");

        const previous = this.folded.get(key);
        if (previous && effectiveRun === OVERFLOW_RUN) {
          // A worker may still be flushing the previous absolute sample.
          const existing = { ...previous, buckets:[...previous.buckets], gatewayBuckets:[...previous.gatewayBuckets] };
          this.buffer.set(key,existing);
          this.folded.set(key,existing);
          // Folded runs are several processes sharing one key, so their counts add rather than
          // replace — otherwise the last one to report would erase the others.
          existing.count += series.count;
          existing.durationMsSum += series.durationMsSum;
          existing.durationMsMax = Math.max(existing.durationMsMax, series.durationMsMax);
          existing.bytesIn += series.bytesIn;
          existing.bytesOut += series.bytesOut;
          existing.backendMsSum += series.backendMsSum ?? 0;
          existing.backendCount += series.backendCount ?? 0;
          addBuckets(existing.buckets, series.buckets ?? []);
          addBuckets(existing.gatewayBuckets, series.gatewayBuckets ?? []);
          continue;
        }
        const row: BufferedSeries = {
          environment,
          instanceId,
          runId: effectiveRun,
          windowStart: window.windowStart,
          resourceId: series.resourceId ?? "",
          subscriptionId: series.subscriptionId ?? "",
          outcome: series.outcome,
          status: series.status,
          count: series.count,
          durationMsSum: series.durationMsSum,
          durationMsMax: series.durationMsMax,
          bytesIn: series.bytesIn,
          bytesOut: series.bytesOut,
          buckets: addBuckets(emptyBuckets(), series.buckets ?? []),
          gatewayBuckets: addBuckets(emptyBuckets(), series.gatewayBuckets ?? []),
          backendMsSum: series.backendMsSum ?? 0,
          backendCount: series.backendCount ?? 0,
        };
        this.buffer.set(key, row);
        if (effectiveRun === OVERFLOW_RUN) this.folded.set(key, row);
      }
    }
    return accepted;
  }

  private runFor(instanceId: string, windowStart: string, runId: string): string {
    const key = `${instanceId}|${windowStart}`;
    let runs = this.runsSeen.get(key);
    if (!runs) {
      runs = new Set();
      this.runsSeen.set(key, runs);
    }
    if (runs.has(runId)) return runId;
    if (runs.size >= this.maxRunsPerInstanceWindow) {
      this.foldedRuns++;
      return OVERFLOW_RUN;
    }
    runs.add(runId);
    return runId;
  }

  /** Writes everything buffered. Called on a timer and, by tests, directly — never slept on. */
  flushNow(): number {
    if (this.buffer.size === 0) {
      this.forgetOldRunWindows();
      return 0;
    }
    const pending = [...this.buffer.values()];
    const received = this.received();
    this.retryingFlush = true;

    writeSeries(metricsDb(this.db),pending);
    this.buffer.clear();
    for (const window of received) window.storedAt = Date.now();
    this.retryingFlush = false;
    this.forgetOldRunWindows();
    return pending.length;
  }

  /** The closed windows whose series are all in the buffer now, so are stored when it is. */
  private received(): ClosedWindow[] {
    return [...this.closed.values()].filter((window) => window.storedAt === null);
  }

  /** What is remembered about a window is only needed while it can still be reported into. */
  private forgetOldRunWindows(nowMs = Date.now()): void {
    const cutoff = windowStartOf(nowMs - 60 * 60_000);
    for (const key of this.runsSeen.keys()) {
      const windowStart = key.slice(key.indexOf("|") + 1);
      if (windowStart < cutoff) this.runsSeen.delete(key);
    }
    // By when it was stored, not by its own minute: a gateway that was cut off for hours reports old
    // windows, and forgetting those at the flush would leave them unacknowledged and re-sent for ever.
    for (const [mark, { storedAt }] of this.closed) {
      if (storedAt !== null && storedAt < nowMs - 60 * 60_000) this.closed.delete(mark);
    }
    for (const [key, row] of this.folded) if (row.windowStart < cutoff) this.folded.delete(key);
  }

  private storage?: ReturnType<typeof separateMetrics>;
  private worker?: Worker;
  private active?: Promise<void>;

  private budgetMiB = 0;
  separate(path: string, protectedPaths: string[], budgetMiB = 0) {
    this.budgetMiB = budgetMiB;
    this.storage = separateMetrics(this.db, path, protectedPaths, budgetMiB);
  }

  private cutoff?: string;
  private archiveCutoff?: string;
  private pruning?: Timer;
  prune(cutoff: string, archiveCutoff?: string) {
    if (this.storage) {
      this.cutoff = cutoff;
      this.archiveCutoff = archiveCutoff;
      this.send();
      return {changes:0};
    }
    return pruneMetrics(this.db,cutoff);
  }

  private send(prime=false) {
    const store = this.storage?.store;
    if (!store?.path || this.active || (!prime && !this.buffer.size && !this.cutoff)) return;
    const batch = [...this.buffer.entries()];
    const received = this.received();
    const cutoff = store.moving ? undefined : this.cutoff;
    if (!prime && !batch.length && !cutoff) return;
    const worker = this.worker ??= new Worker(new URL("./metrics-worker.ts",import.meta.url).href);
    this.active = new Promise<void>(resolve => {
      // A worker that neither answers nor fails would hold `active` for the life of the process, and
      // telemetry would stop with nothing said (review 2026-12-23 §M7). Stopped, the batch is still
      // here and the next flush starts a new worker.
      const deadline = setTimeout(() => abandon("did not answer"), WORKER_DEADLINE_MS);
      const abandon = (why:string) => {
        console.error(`[cp] the metrics writer ${why}; starting another`);
        worker.onmessage = worker.onerror = null;
        worker.terminate();
        this.worker = undefined;
        finish(false);
      };
      const finish = (ok:boolean,more=false) => {
        clearTimeout(deadline);
        if (ok) for (const window of received) window.storedAt = Date.now();
        if (ok && !more && this.cutoff === cutoff) this.cutoff=undefined;
        if (ok) {
          for (const [key,row] of batch) if (this.buffer.get(key) === row) this.buffer.delete(key);
        }
        store.failed = !ok;
        this.retryingFlush = !ok;
        this.forgetOldRunWindows();
        if (ok && more && this.timer) this.pruning=setTimeout(()=>this.send(),50);
        resolve();
      };
      worker.onmessage = event => finish(event.data.ok === true, event.data.more);
      worker.onerror = () => abandon("failed");
      worker.postMessage({
        path: store.path, cutoff, archiveCutoff: this.archiveCutoff, budgetMiB: this.budgetMiB,
        rows: batch.map(([, row]) => row),
      });
    }).finally(()=>{this.active=undefined;});
  }

  async close() {
    this.stop();
    await this.active;
    const worker = this.worker;
    if (worker) {
      // terminate() alone returns while SQLite can still hold the WAL on Windows.
      // Bound the handshake if a failed worker cannot answer at shutdown.
      await new Promise<void>(resolve => {
        const deadline = setTimeout(resolve, 2000);
        const done = () => { clearTimeout(deadline); resolve(); };
        worker.onmessage = done;
        worker.onerror = done;
        worker.postMessage({close: true});
      });
      worker.terminate();
      this.worker = undefined;
    }
    try {
      if (!this.storage || this.storage.store.path) this.flushNow();
    } catch (error) {
      if (!this.storage) throw error;
      console.error("[cp] Unable to drain metrics before shutdown");
    } finally { await this.storage?.close(); }
  }

  start(intervalMs: number): void {
    if(this.storage)this.send(true);
    this.timer = setInterval(() => {
      try {
        if (this.storage) this.send();
        else this.flushNow();
      } catch (err) {
        console.error("[cp] telemetry flush failed", err);
      }
    }, intervalMs);
  }

  stop(): void {
    if (this.pruning) clearTimeout(this.pruning);
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  get pending(): number {
    return this.buffer.size;
  }
}

/**
 * Three subjects, one job (review V1-22). `audit` is never pruned: dropping its triggers is a
 * separate, logged act the design puts out of scope here.
 */
export function pruneMetrics(db: DB, cutoff: string, archiveCutoff?: string) {
  if (compactMetrics(db)) return prioritizeSamples(db,()=>expireSamples(db, cutoff, archiveCutoff));
  return db.run("DELETE FROM telemetry_rollup WHERE rowid IN (SELECT rowid FROM telemetry_rollup WHERE window_start < ? ORDER BY window_start LIMIT 10000)",[cutoff]);
}

export function pruneOldRows(app: App): string {
  const { db, config } = app;
  const telemetryCutoff = new Date(
    Date.now() - config.telemetryRetentionHours * 3_600_000,
  ).toISOString();
  const jobCutoff = new Date(Date.now() - config.jobRetentionHours * 3_600_000).toISOString();

  let telemetry = {changes:0};
  try {
    const archiveCutoff = config.telemetryHourlyRetentionHours > config.telemetryRetentionHours
      ? new Date(Date.now() - config.telemetryHourlyRetentionHours * 3_600_000).toISOString()
      : undefined;
    telemetry = app.telemetry.prune(telemetryCutoff, archiveCutoff);
  } catch { console.error("[cp] Metrics retention unavailable"); }
  const removed = db.transaction(() => {

    const jobs = db.run("DELETE FROM job WHERE state IN ('done','failed') AND updated_at < ?", [
      jobCutoff,
    ]);
    const plans = db.run(
      `DELETE FROM release_plan
        WHERE computed_at < ?
          AND id NOT IN (SELECT plan_id FROM release WHERE plan_id IS NOT NULL)`,
      [jobCutoff],
    );
    return {
      telemetry: telemetry.changes,
      jobs: jobs.changes,
      plans: plans.changes,
    };
  })();

  // v4: the same job, two more subjects (plan §7.4). Ordered after the plan delete on purpose —
  // a plan the prune job has already removed protects no revision, and saying so is better than
  // implying a guarantee this schedule takes away `[P1-15]`.
  const revisions = pruneRevisions(app);
  compactRevisions(db);
  db.exec("PRAGMA optimize");
  const playground = prunePlaygroundHistory(app);
  // v5: sign-ins and sessions `[P1-19]`. Both tables grow with use and neither is ever read again
  // once it is past its horizon — an abandoned sign-in is dead 120 seconds after it started, and a
  // revoked or expired session is dead the moment it is. Left alone, `auth_flow` in particular
  // grows by one row per user who opens the sign-in page and changes their mind.
  const auth = pruneAuthRows(app);
  // Quota counters whose window has closed (design §5.7: dropped when their window closes).
  const usageCounters = app.quota.sweep();

  const summary =
    `pruned ${removed.telemetry} telemetry rows, ${removed.jobs} jobs, ${removed.plans} plans, ` +
    `${revisions.tombstoned} revisions (${revisions.artifactsDropped} artifacts), ` +
    `${playground} playground history entries, ${auth.flows} abandoned sign-ins, ` +
    `${auth.sessions} dead sessions, ${usageCounters} closed quota windows`;
  const total =
    removed.telemetry +
    removed.jobs +
    removed.plans +
    revisions.tombstoned +
    revisions.artifactsDropped +
    playground +
    auth.flows +
    auth.sessions +
    usageCounters;
  if (total > 0) {
    writeAudit(db, {
      actor: "system",
      action: "prune",
      subject: "retention",
      outcome: "ok",
      detail: {
        ...removed,
        revisionsTombstoned: revisions.tombstoned,
        artifactsDropped: revisions.artifactsDropped,
        playgroundEntries: playground,
        authFlows: auth.flows,
        sessions: auth.sessions,
        usageCounters,
        telemetryCutoff,
        jobCutoff,
        at: nowIso(),
      },
    });
  }
  return summary;
}

/**
 * Abandoned sign-ins and dead sessions.
 *
 * A session is deleted rather than left revoked because it is not evidence: the audit log records
 * who signed in and who signed out, and the session row's only job is to answer "is this cookie
 * still good". `SESSION_PRUNE_AFTER_DAYS` past its own expiry is a horizon generous enough that
 * "my other devices" still lists a laptop somebody has not opened this week.
 */
function pruneAuthRows(app: App): { flows: number; sessions: number } {
  const { db, config } = app;
  const now = nowIso();
  const sessionCutoff = new Date(
    Date.now() - config.sessionPruneAfterDays * 86_400_000,
  ).toISOString();
  return db.transaction(() => {
    const flows = db.run("DELETE FROM auth_flow WHERE expires_at < ?", [now]);
    const sessions = db.run(
      `DELETE FROM session
        WHERE expires_at < ?
           OR (revoked_at IS NOT NULL AND revoked_at < ?)`,
      [sessionCutoff, sessionCutoff],
    );
    return { flows: flows.changes, sessions: sessions.changes };
  })();
}

export function writeSeries(db: DB, pending: BufferedSeries[]) {
  if (compactMetrics(db)) return prioritizeSamples(db,()=>db.transaction(() => writeSamples(db, pending)).immediate());
  /*
   * Ids are stored as reported, including ones whose resource has since been deleted. There is
   * deliberately no foreign key here (`''` has no referent), so a dangling id cannot fail a
   * batch — and keeping it means a deleted API's traffic stays attributable to that API for the
   * retention window instead of being dumped into the no-route bucket, which would report
   * requests as having matched no route when they plainly did.
   *
   * The consequence is that such rows become admin-only, because application scoping resolves through
   * `resource.application_id` and there is no longer a row to resolve.
   */
  const upsert = db.query(
    `INSERT INTO telemetry_rollup
       (environment, instance_id, run_id, window_start, resource_id, subscription_id,
        outcome, status, count, duration_ms_sum, duration_ms_max, bytes_in, bytes_out, buckets_json,
        gateway_buckets_json, backend_ms_sum, backend_count)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (environment, instance_id, run_id, window_start, resource_id, subscription_id,
                  outcome, status)
     DO UPDATE SET count = excluded.count,
                   duration_ms_sum = excluded.duration_ms_sum,
                   duration_ms_max = excluded.duration_ms_max,
                   bytes_in = excluded.bytes_in,
                   bytes_out = excluded.bytes_out,
                   buckets_json = excluded.buckets_json,
                   gateway_buckets_json = excluded.gateway_buckets_json,
                   backend_ms_sum = excluded.backend_ms_sum,
                   backend_count = excluded.backend_count`,
  );

  const write = db.transaction((rows: BufferedSeries[]) => {
    for (const row of rows) {
      upsert.run(
        row.environment,
        row.instanceId,
        row.runId,
        row.windowStart,
        row.resourceId,
        row.subscriptionId,
        row.outcome,
        row.status,
        row.count,
        row.durationMsSum,
        row.durationMsMax,
        row.bytesIn,
        row.bytesOut,
        JSON.stringify(row.buckets),
        JSON.stringify(row.gatewayBuckets),
        row.backendMsSum,
        row.backendCount,
      );
    }
  });
  write(pending);
}
