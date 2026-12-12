import {
  MAX_QUOTA_ENTRIES,
  quotaKeyString,
  type QuotaAggregate,
  type QuotaDelta,
  type QuotaScope,
} from "../../shared/quota.ts";
import { activeDocument, operationUnitKey, type QuotaUnit } from "../../shared/policy.ts";
import type { DB } from "./db.ts";
import { effectiveDocument } from "./globals.ts";

// Apply exactly the same expiry test before either the fleet or subscription result is capped.
const LIVE_WINDOW = "round(unixepoch(window_start, 'subsec') * 1000) + period_sec * 1000 > ?";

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
 * How many instance/run pairs' last reports are remembered. An instance is bounded by `MAX_INSTANCES_PER_TARGET`
 * per gateway, so this is far above any real estate; it exists so a flood of tokens cannot grow the map.
 */
const MAX_REMEMBERED_REPORTERS = 4096;

export class QuotaService {
  /** Counted but not yet written. Bounded by the same ceiling the wire is. */
  private pending = new Map<string, Pending>();
  /**
   * The newest report applied per instance and run, so a report the gateway sent again (its answer was lost,
   * or refused after it was applied) is acknowledged and not counted twice (review 2026-12-11 §Q3).
   * In memory, like `pending`: a restart forgets it, which can count one report twice only when that
   * report was also flushed and its answer was lost in the same crash. Insertion order is LRU order.
   */
  private applied = new Map<string, number>();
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
      // A late packet from the old process must not evict the current run's watermark.
      const key = JSON.stringify([report.instanceId, report.runId]);
      const last = this.applied.get(key);
      const retransmission = last !== undefined && report.seq <= last;
      // Re-inserted so the map's order is recency, and the oldest reporter is the one evicted.
      this.applied.delete(key);
      this.applied.set(key, Math.max(last ?? 0, report.seq));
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

    // Then the stored live windows, most recently written first, while there is room. Filter at the
    // same millisecond boundary as isLive before LIMIT, even during the first second after expiry.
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
            AND ${LIVE_WINDOW}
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
    // SQLite transactions here are synchronous. Until commit the original map still owns
    // the acknowledged counts, including on rollback when a retransmission is deduplicated.
    write();
    this.pending.clear();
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
        // The next tick retries the bounded batch with any new admissions.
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
  limit: number | null;
}

/**
 * The usage page and dashboard must compare a counter with the same active policy unit.
 * A previous period or a removed operation override can outlive that unit. Product members
 * can even disagree on a limit, in which case there is no single denominator to display.
 */
function limitsForSubscription(db: DB, productId: string, environment: string) {
  const members = new Set(db.query<{ resource_id: string }, [string]>(
    "SELECT resource_id FROM product_member WHERE product_id=?",
  ).all(productId).map((r) => r.resource_id));
  const documents = new Map<string, Record<string, unknown>>();
  function unit(id: string, key: string) {
    if (!members.has(id)) return undefined;
    let document = documents.get(id);
    if (!document) {
      document = activeDocument(effectiveDocument(db, id, environment) as Record<string, unknown>);
      documents.set(id, document);
    }
    return document[key] as QuotaUnit | undefined;
  }
  const products = new Map<number, number | null>();
  return (kind: string, id: string, period: number): number | null => {
    if (kind === "product") {
      if (id !== productId) return null;
      if (!products.has(period)) {
        const limits = new Set<number>();
        for (const member of members) {
          const quota = unit(member, "quota");
          if (quota?.scope === "product" && quota.periodSec === period) limits.add(quota.calls);
        }
        products.set(period, limits.size === 1 ? [...limits][0]! : null);
      }
      return products.get(period) ?? null;
    }
    if (kind === "operation") {
      // Only the first colon separates the resource. Operation ids can contain colons.
      const at = id.indexOf(":");
      if (at <= 0) return null;
      const quota = unit(id.slice(0, at), operationUnitKey(id.slice(at + 1), "quota"));
      return quota?.periodSec === period ? quota.calls : null;
    }
    if (kind !== "route") return null;
    const quota = unit(id, "quota");
    return quota?.scope === "route" && quota.periodSec === period ? quota.calls : null;
  };
}

/**
 * One subscription's windows that are still open at `atMs`, newest first — what it has spent and
 * against what. The consumer dashboard's quota rule and `GET /api/subscriptions/:id/usage` both
 * read this, and used to each write the query and the "still open" test out for themselves. A
 * floor rather than a ledger, like every number here: pending deltas are not in it (D15).
 */
export function openWindowsOf(
  db: DB,
  subscription: { id: string; environment: string; product_id: string },
  atMs: number,
): OpenWindow[] {
  const rows = db
    .query<
      { scope_kind: string; scope_id: string; period_sec: number; window_start: string; count: number },
      [string, string, number]
    >(
      `SELECT scope_kind, scope_id, period_sec, window_start, count
         FROM usage_counter
        WHERE subscription_id = ? AND environment = ? AND ${LIVE_WINDOW}
        ORDER BY window_start DESC LIMIT 100`,
    )
    .all(subscription.id, subscription.environment, atMs);
  if (!rows.length) return [];
  const limitFor = limitsForSubscription(db, subscription.product_id, subscription.environment);
  return rows.map((row) => ({
    limit: limitFor(row.scope_kind, row.scope_id, row.period_sec),
    scopeKind: row.scope_kind,
    scopeId: row.scope_id,
    periodSec: row.period_sec,
    windowStart: row.window_start,
    count: row.count,
    endsAt: endsAt({ windowStart: row.window_start, periodSec: row.period_sec }),
  }));
}
