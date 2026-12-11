import {
  MAX_QUOTA_ENTRIES,
  quotaKeyString,
  type QuotaAggregate,
  type QuotaDelta,
  type QuotaScope,
} from "../../shared/quota.ts";
import type { DB } from "./db.ts";

/**
 * The fleet side of design section 5.7. Instances count locally and report deltas on the poll they
 * already make; this adds them up and hands the total back, so `aggregate + own delta since` is
 * what each instance enforces against.
 *
 * Three properties are load-bearing:
 *
 *  - **Enforcement only, never a ledger** (deviation D15). These counters exist so a quota can be
 *    enforced; they are not billing records, they are dropped when their window closes, and a lost
 *    report under-counts rather than being reconciled. Anything that needs an audit trail reads
 *    telemetry, which has different guarantees and says so.
 *  - **Batched writes, so the flush interval *is* the RPO.** A poll adds to memory; a timer writes
 *    to SQLite. A control-plane crash loses at most one interval's counts, which is stated as
 *    `USAGE_FLUSH_INTERVAL_SEC` rather than discovered. Writing per poll would make the quota
 *    counter the busiest table in the database for no accuracy that matters at this resolution.
 *  - **The reply is the environment's live windows, not an echo of what was reported.** An instance
 *    that saw no traffic for a key this interval still needs that key's fleet count, because other
 *    instances did. Echoing deltas back would leave an idle instance enforcing against a stale
 *    total.
 */

interface Pending {
  environment: string;
  subscriptionId: string;
  scopeKind: QuotaScope;
  scopeId: string;
  periodSec: number;
  windowStart: string;
  delta: number;
}

/**
 * The last quota report applied for one instance. A report is numbered per gateway process, so a
 * `runId` change is a new numbering rather than a duplicate.
 */
interface AppliedReport {
  runId: string;
  seq: number;
}

/**
 * How many instances' last reports are remembered. An instance is bounded by `MAX_INSTANCES_PER_TARGET`
 * per gateway, so this is far above any real estate; it exists so a flood of tokens cannot grow the map.
 */
const MAX_REMEMBERED_REPORTERS = 4096;

export class QuotaService {
  /** Counted but not yet written. Bounded by the same ceiling the wire is. */
  private pending = new Map<string, Pending>();
  /**
   * The newest report applied per instance, so a report the gateway sent again (its answer was lost,
   * or refused after it was applied) is acknowledged and not counted twice (review 2026-12-11 §Q3).
   * In memory, like `pending`: a restart forgets it, which can count one report twice only when that
   * report was also flushed and its answer was lost in the same crash. Insertion order is LRU order.
   */
  private applied = new Map<string, AppliedReport>();
  /** Deltas that arrived past the ceiling, so the truncation is visible rather than silent. */
  droppedDeltas = 0;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly db: DB,
    private readonly maxEntries = MAX_QUOTA_ENTRIES,
    private readonly now: () => number = Date.now,
  ) {}

  /**
   * Takes one instance's report. Rejects nothing on grounds of size — the poll body is already
   * bounded by `MAX_REPORT_BYTES` — but stops accumulating new keys past the ceiling, because an
   * unbounded map here is a control-plane memory leak driven by data-plane traffic.
   *
   * With a `report` (the instance's run and sequence number) the deltas are counted once: a sequence
   * this instance has already had applied is a retransmission and is not added again. Returns the
   * sequence the instance may now clear, which is the report's own sequence, applied or not — the
   * ack says "this report is safe to forget", not "this report was new". Without a `report` nothing
   * is remembered and nothing is returned, as before.
   */
  accept(
    environment: string,
    deltas: QuotaDelta[] | undefined,
    report?: { instanceId: string; runId: string; seq: number },
  ): number | undefined {
    if (report) {
      const last = this.applied.get(report.instanceId);
      const retransmission =
        last !== undefined && last.runId === report.runId && report.seq <= last.seq;
      // Re-inserted so the map's order is recency, and the oldest reporter is the one evicted.
      this.applied.delete(report.instanceId);
      this.applied.set(
        report.instanceId,
        retransmission && last ? last : { runId: report.runId, seq: report.seq },
      );
      if (this.applied.size > MAX_REMEMBERED_REPORTERS) {
        const oldest = this.applied.keys().next().value;
        if (oldest !== undefined) this.applied.delete(oldest);
      }
      if (retransmission) return report.seq;
    }
    this.add(environment, deltas);
    return report?.seq;
  }

  private add(environment: string, deltas: QuotaDelta[] | undefined): void {
    for (const delta of deltas ?? []) {
      if (!Number.isFinite(delta.count) || delta.count <= 0) continue;
      if (!isScope(delta.scopeKind)) continue;
      const id = `${environment}|${quotaKeyString(delta)}`;
      const existing = this.pending.get(id);
      if (existing) {
        existing.delta += delta.count;
        continue;
      }
      if (this.pending.size >= this.maxEntries) {
        this.droppedDeltas++;
        continue;
      }
      this.pending.set(id, {
        environment,
        subscriptionId: delta.subscriptionId,
        scopeKind: delta.scopeKind,
        scopeId: delta.scopeId,
        periodSec: delta.periodSec,
        windowStart: delta.windowStart,
        delta: delta.count,
      });
    }
  }

  /**
   * The fleet's count for every window in this environment that has not closed yet, including
   * whatever is still pending — an instance must not be told a smaller number than it just
   * reported.
   *
   * Two properties keep this exact at the bound (review 2026-12-11 §Q2). Closed windows are filtered
   * in the query, before the `LIMIT`: a row that has already closed must not use up a place a live
   * window needs. And a pending delta is added to the stored count of its own window, which is read
   * by key when the bounded read did not return it — a pending delta is an increment, never the
   * total.
   */
  aggregatesFor(environment: string): QuotaAggregate[] {
    const at = this.now();
    const totals = new Map<string, QuotaAggregate>();

    // What this instance counted comes first, so the bound can only ever leave out windows it has
    // no traffic for. Each is the stored count plus the pending delta, read by key: the bounded read
    // below may not return a window that is stored, and a delta is not a total.
    for (const entry of this.pending.values()) {
      if (entry.environment !== environment) continue;
      if (totals.size >= this.maxEntries) break;
      const aggregate: QuotaAggregate = {
        subscriptionId: entry.subscriptionId,
        scopeKind: entry.scopeKind,
        scopeId: entry.scopeId,
        periodSec: entry.periodSec,
        windowStart: entry.windowStart,
        count: entry.delta,
      };
      if (!isLive(aggregate, at)) continue;
      totals.set(quotaKeyString(aggregate), {
        ...aggregate,
        count: this.storedCount(environment, aggregate) + entry.delta,
      });
    }

    // Then the stored live windows, most recently written first, while there is room. A superset of
    // the live windows is selected so that closed ones cannot take a place a live one needs: the second
    // of slack covers `unixepoch` dropping milliseconds, and `isLive` below is the exact test.
    const rows = this.db
      .query<
        {
          subscription_id: string;
          scope_kind: string;
          scope_id: string;
          period_sec: number;
          window_start: string;
          count: number;
        },
        [string, number, number]
      >(
        `SELECT subscription_id, scope_kind, scope_id, period_sec, window_start, count
           FROM usage_counter
          WHERE environment = ?
            AND (unixepoch(window_start) + period_sec + 1) * 1000 > ?
          ORDER BY updated_at DESC
          LIMIT ?`,
      )
      .all(environment, at, this.maxEntries);

    for (const row of rows) {
      if (totals.size >= this.maxEntries) break;
      const aggregate: QuotaAggregate = {
        subscriptionId: row.subscription_id,
        scopeKind: row.scope_kind as QuotaScope,
        scopeId: row.scope_id,
        periodSec: row.period_sec,
        windowStart: row.window_start,
        count: row.count,
      };
      if (!isLive(aggregate, at)) continue;
      // Already here when this instance counted it: its total includes the stored count.
      const key = quotaKeyString(aggregate);
      if (!totals.has(key)) totals.set(key, aggregate);
    }

    return [...totals.values()];
  }

  /** What is already written for one window; 0 when nothing is. Read by key, so the bound never hides it. */
  private storedCount(environment: string, key: QuotaAggregate): number {
    const row = this.db
      .query<{ count: number }, [string, string, string, string, number, string]>(
        `SELECT count FROM usage_counter
          WHERE subscription_id = ? AND environment = ? AND scope_kind = ?
            AND scope_id = ? AND period_sec = ? AND window_start = ?`,
      )
      .get(
        key.subscriptionId,
        environment,
        key.scopeKind,
        key.scopeId,
        key.periodSec,
        key.windowStart,
      );
    return row?.count ?? 0;
  }

  /** Writes what has accumulated. Called on a timer; the interval is the RPO. */
  flush(): number {
    if (this.pending.size === 0) return 0;
    const batch = [...this.pending.values()];
    this.pending = new Map();
    // The injected clock, not the wall clock: `updated_at` is what `sweep` compares against, so a
    // service given a clock has to use it for both or the two disagree.
    const at = new Date(this.now()).toISOString();
    const write = this.db.transaction(() => {
      for (const entry of batch) {
        this.db.run(
          `INSERT INTO usage_counter
             (subscription_id, environment, scope_kind, scope_id, period_sec, window_start, count, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (subscription_id, environment, scope_kind, scope_id, period_sec, window_start)
           DO UPDATE SET count = count + excluded.count, updated_at = excluded.updated_at`,
          [
            entry.subscriptionId,
            entry.environment,
            entry.scopeKind,
            entry.scopeId,
            entry.periodSec,
            entry.windowStart,
            entry.delta,
            at,
          ],
        );
      }
    });
    write();
    return batch.length;
  }

  /**
   * A window that has closed can never be counted against again, so keeping it would only grow the
   * table. One hour of grace covers an instance whose clock is behind and is still reporting into
   * a window this one considers finished. A `window_start` that is not a date is never live
   * (`isLive`), so it goes too.
   *
   * Run by the retention job (`pruneOldRows`). It was once run by nothing but its own test, so the
   * table grew for as long as there was traffic — and `aggregatesFor` reads it on every poll.
   */
  sweep(): number {
    const at = this.now();
    return this.db.run(
      `DELETE FROM usage_counter
        WHERE updated_at < ?
          AND (unixepoch(window_start) IS NULL
               OR (unixepoch(window_start) + period_sec + 3600) * 1000 <= ?)`,
      [new Date(at - 3_600_000).toISOString(), at],
    ).changes;
  }

  start(intervalMs: number): void {
    this.timer = setInterval(() => {
      try {
        this.flush();
      } catch (err) {
        // A failed flush loses that interval's counts, which is the RPO this design already
        // accepts. It must not stop the timer, or the loss would be unbounded instead.
        console.error("[cp] quota flush failed", err);
      }
    }, intervalMs);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  stats(): { pending: number; droppedDeltas: number } {
    return { pending: this.pending.size, droppedDeltas: this.droppedDeltas };
  }
}

function isScope(value: unknown): value is QuotaScope {
  return value === "route" || value === "product" || value === "operation";
}

/** When a window closes, in ms; `NaN` for a `window_start` that is not a date. */
function endsAt(key: { windowStart: string; periodSec: number }): number {
  return Date.parse(key.windowStart) + key.periodSec * 1000;
}

/** Open at `atMs`. `NaN > atMs` is false, so a window that is not a date is never live. */
function isLive(key: { windowStart: string; periodSec: number }, atMs: number): boolean {
  return endsAt(key) > atMs;
}

export interface OpenWindow {
  scopeKind: string;
  scopeId: string;
  periodSec: number;
  windowStart: string;
  count: number;
  endsAt: number;
}

/**
 * One subscription's windows that are still open at `atMs`, newest first — what it has spent and
 * against what. The consumer dashboard's quota rule and `GET /api/subscriptions/:id/usage` both
 * read this, and used to each write the query and the "still open" test out for themselves. A
 * floor rather than a ledger, like every number here: pending deltas are not in it (D15).
 */
export function openWindowsOf(
  db: DB,
  subscriptionId: string,
  environment: string,
  atMs: number,
): OpenWindow[] {
  return db
    .query<
      { scope_kind: string; scope_id: string; period_sec: number; window_start: string; count: number },
      [string, string]
    >(
      `SELECT scope_kind, scope_id, period_sec, window_start, count
         FROM usage_counter
        WHERE subscription_id = ? AND environment = ?
        ORDER BY window_start DESC LIMIT 100`,
    )
    .all(subscriptionId, environment)
    .map((row) => ({
      scopeKind: row.scope_kind,
      scopeId: row.scope_id,
      periodSec: row.period_sec,
      windowStart: row.window_start,
      count: row.count,
      endsAt: endsAt({ windowStart: row.window_start, periodSec: row.period_sec }),
    }))
    .filter((window) => window.endsAt > atMs);
}
