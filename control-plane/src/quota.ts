import type { PollResponse } from "../../shared/telemetry.ts";
import {
  MAX_QUOTA_ENTRIES,
  quotaKeyString,
  type QuotaAggregate,
  type QuotaDelta,
  type QuotaScope,
} from "../../shared/quota.ts";
import { operationUnitKey, type QuotaUnit } from "../../shared/policy.ts";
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
 *  - Sequenced reports enter the durable inbox with their replay watermark. A flush
 *    consolidates counters and removes inbox rows in one commit. Legacy unsequenced
 *    reports are still best effort until that commit.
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

const MAX_BYTES = 64 * 1024 * 1024;
const PATCH_BYTES = 4 * 1024 * 1024;
const HISTORY = 32;
type Totals = Pick<
  PollResponse,
  "quotaSnapshot" | "quotaGzip" | "quotaPatch" | "quotaAggregates" | "quotaIncomplete"
>;

interface Snapshot {
  digest: string;
  gzip?: string;
  at: number;
  expires: number;
  entries: number;
  bytes: number;
  // Pending contribution before the first change since the preceding receipt.
  dirty: Map<string, number>;
  history: { base: string; rows: Buffer }[];
  historyBytes: number;
}

function advance(snapshot: Snapshot, digest: string, rows: Buffer) {
  snapshot.history.push({ base: snapshot.digest, rows });
  snapshot.historyBytes += rows.length + 1;
  while (snapshot.history.length > HISTORY || snapshot.historyBytes + 1 > PATCH_BYTES) {
    snapshot.historyBytes -= snapshot.history.shift()!.rows.length + 1;
  }
  snapshot.digest = digest;
  snapshot.gzip = undefined;
}

function patchSince(snapshot: Snapshot, base: string): Totals | undefined {
  const index = snapshot.history.findIndex((step) => step.base === base);
  if (index < 0) return;
  const parts: Buffer[] = [Buffer.from("[")];
  for (const step of snapshot.history.slice(index)) {
    if (!step.rows.length) continue;
    if (parts.length > 1) parts.push(Buffer.from(","));
    parts.push(step.rows);
  }
  parts.push(Buffer.from("]"));
  const raw = Buffer.concat(parts);
  const checksum = new Bun.CryptoHasher("sha256")
    .update(base + "\n" + snapshot.digest + "\n")
    .update(raw)
    .digest("hex");
  return {
    quotaSnapshot: snapshot.digest,
    quotaPatch: {
      base,
      checksum,
      gzip: Buffer.from(Bun.gzipSync(raw, { level: 1 })).toString("base64"),
    },
  };
}

export class QuotaService {
  private pending = new Map<string, Pending>();
  readonly delivery = { patches: 0, receipts: 0, baselines: 0 };
  droppedDeltas = 0;
  incomplete = false;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly db: DB,
    private readonly maxEntries = MAX_QUOTA_ENTRIES,
    private readonly now: () => number = Date.now,
  ) {
    // The inbox and watermark commit before ACK. Replay only the unflushed inbox.
    for (const row of db
      .query<{ environment: string; deltas: string }, []>(
        "SELECT environment,deltas FROM quota_inbox ORDER BY id",
      )
      .iterate()) {
      this.add(row.environment, JSON.parse(row.deltas));
    }
  }

  accept(
    environment: string,
    deltas: QuotaDelta[] | undefined,
    report?: { instanceId: string; runId: string; seq: number },
  ): number | undefined {
    if (!report) {
      if (this.pending.size + (deltas?.length ?? 0) > this.maxEntries) this.flush();
      this.add(environment, deltas);
      return;
    }
    const { instanceId, runId, seq } = report;
    const previous = this.db
      .query<{ seq: number }, [string, string]>(
        "SELECT seq FROM quota_report WHERE instance_id=? AND run_id=?",
      )
      .get(instanceId, runId);
    if (previous && previous.seq >= seq) return seq;
    const batch = deltas ?? [];
    if (this.pending.size + batch.length > this.maxEntries) this.flush();
    this.db.transaction(() => {
      this.db.run(
        "INSERT INTO quota_report VALUES(?,?,?,?) ON CONFLICT(instance_id,run_id) DO UPDATE SET seq=excluded.seq,updated_at=excluded.updated_at",
        [instanceId, runId, seq, new Date(this.now()).toISOString()],
      );
      if (batch.length)
        this.db.run("INSERT INTO quota_inbox(environment,deltas) VALUES(?,?)", [
          environment,
          JSON.stringify(batch),
        ]);
    })();
    this.add(environment, batch);
    return seq;
  }

  private add(environment: string, deltas: QuotaDelta[] | undefined): void {
    let snapshot = this.snapshots.get(environment);
    for (const delta of deltas ?? []) {
      if (!Number.isFinite(delta.count) || delta.count <= 0) continue;
      if (!isScope(delta.scopeKind)) continue;
      const id = `${environment}|${quotaKeyString(delta)}`;
      const existing = this.pending.get(id);
      if (snapshot && !snapshot.dirty.has(id)) {
        if (snapshot.dirty.size >= 2000) {
          this.snapshots.delete(environment);
          snapshot = undefined;
        } else snapshot.dirty.set(id, existing?.delta ?? 0);
      }
      if (existing) {
        existing.delta += delta.count;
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
  aggregatesFor(environment: string, limit = this.maxEntries): QuotaAggregate[] {
    return [...this.liveTotals(environment, limit)];
  }

  private *liveTotals(environment: string, limit: number, at = this.now()): Generator<QuotaAggregate> {
    // Large pending reports are cheaper to commit once than to probe by key on each poll.
    if (this.pending.size > 2000) this.flush();
    this.incomplete = false;
    const pending = new Set<string>();
    const pendingSubscriptions = new Set<string>();
    let emitted = 0;

    // What this instance counted comes first, so the bound can only ever leave out windows it has
    // no traffic for. Each is the stored count plus the pending delta, read by key: the bounded read
    // below may not return a window that is stored, and a delta is not a total.
    for (const entry of this.pending.values()) {
      if (entry.environment !== environment) continue;
      const aggregate: QuotaAggregate = {
        subscriptionId: entry.subscriptionId,
        scopeKind: entry.scopeKind,
        scopeId: entry.scopeId,
        periodSec: entry.periodSec,
        windowStart: entry.windowStart,
        count: entry.delta,
      };
      if (!isLive(aggregate, at)) continue;
      if (emitted >= limit) {
        this.incomplete = true;
        return;
      }
      pending.add(quotaKeyString(aggregate));
      pendingSubscriptions.add(aggregate.subscriptionId);
      emitted++;
      aggregate.count += this.storedCount(environment, aggregate) ?? 0;
      yield aggregate;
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
      .iterate(environment, at, limit + 1);

    for (const row of rows) {
      const aggregate: QuotaAggregate = {
        subscriptionId: row.subscription_id,
        scopeKind: row.scope_kind as QuotaScope,
        scopeId: row.scope_id,
        periodSec: row.period_sec,
        windowStart: row.window_start,
        count: row.count,
      };
      if (!isLive(aggregate, at)) continue;
      // The composite primary key already deduplicates all stored counters.
      if (pendingSubscriptions.has(aggregate.subscriptionId) && pending.has(quotaKeyString(aggregate)))
        continue;
      if (emitted >= limit) {
        this.incomplete = true;
        return;
      }
      emitted++;
      yield aggregate;
    }
  }

  // Sole writer of usage_counter. Seal changed keys while both the pending
  // contribution and the persisted value are still available, even before a
  // flush. A rollback leaves exactly the same logical aggregate.
  private snapshots = new Map<string, Snapshot>();

  private seal(environment: string, at: number): Snapshot | undefined {
    const snapshot = this.snapshots.get(environment);
    if (!snapshot) return;
    const discard = () => {
      this.snapshots.delete(environment);
      return undefined;
    };
    if (at < snapshot.at || at >= snapshot.expires) return discard();
    if (!snapshot.dirty.size) {
      snapshot.at = at;
      return snapshot;
    }
    let { entries, bytes, expires } = snapshot;
    const rows: string[] = [];
    let patchBytes = 1;
    for (const [id, prior] of snapshot.dirty) {
      const current = this.pending.get(id);
      if (!current) return discard();
      const end = endsAt(current);
      if (!(end > at)) continue;
      const { subscriptionId, scopeKind, scopeId, periodSec, windowStart } = current;
      const row = { subscriptionId, scopeKind, scopeId, periodSec, windowStart, count: current.delta };
      const stored = this.storedCount(environment, row);
      row.count += stored ?? 0;
      if (!Number.isSafeInteger(row.count)) return discard();
      const part = JSON.stringify(row);
      const size = Buffer.byteLength(part);
      patchBytes += size + 1;
      if (patchBytes > PATCH_BYTES) return discard();
      if (stored === undefined && prior === 0) {
        entries++;
        bytes += size + 1;
      } else {
        // Only a decimal count changes for an existing key.
        bytes += String(row.count).length - String((stored ?? 0) + prior).length;
      }
      if (entries > this.maxEntries || bytes > MAX_BYTES) return discard();
      expires = Math.min(expires, end);
      rows.push(part);
    }
    if (rows.length) {
      const data = Buffer.from(rows.join(","));
      const next = new Bun.CryptoHasher("sha256")
        .update(snapshot.digest + "\n")
        .update(data)
        .digest("hex");
      advance(snapshot, next, data);
    }
    Object.assign(snapshot, { at, entries, bytes, expires });
    snapshot.dirty.clear();
    return snapshot;
  }

  pollTotals(environment: string, compressed: boolean, held?: string, patches = false): Totals {
    const at = this.now();
    const cached = compressed ? this.seal(environment, at) : undefined;
    if (cached) {
      this.incomplete = false;
      if (held === cached.digest) {
        this.delivery.receipts++;
        return { quotaSnapshot: cached.digest };
      }
      if (patches && held) {
        const patch = patchSince(cached, held);
        if (patch) {
          this.delivery.patches++;
          return patch;
        }
      }
      if (cached.gzip) {
        this.delivery.baselines++;
        return { quotaSnapshot: cached.digest, quotaGzip: cached.gzip };
      }
    }
    const limit = compressed ? this.maxEntries : Math.min(this.maxEntries, 100_000);
    const rows: QuotaAggregate[] = [];
    // Bound both protocols while reading. For a large compressed response keep only
    // serialized batches, never the entire SQLite result plus a map of object copies.
    const chunks: Buffer[] = [];
    let batch = "[";
    let entries = 0;
    let bytes = 2;
    let expires = Infinity;
    // Seal and read at one cutoff, even if a window ends while preparing the fallback.
    for (const row of this.liveTotals(environment, limit, at)) {
      entries++;
      const part = JSON.stringify(row);
      const separator = bytes === 2 ? "" : ",";
      bytes += Buffer.byteLength(part) + separator.length;
      if (bytes > MAX_BYTES || !Number.isSafeInteger(row.count)) {
        this.incomplete = true;
        return { quotaIncomplete: true };
      }
      if (!compressed || bytes < 64 * 1024) rows.push(row);
      if (compressed) {
        batch += separator + part;
        if (batch.length >= 64 * 1024) {
          chunks.push(Buffer.from(batch));
          batch = "";
        }
        expires = Math.min(expires, endsAt(row));
      }
    }
    if (this.incomplete && compressed) return { quotaIncomplete: true };
    if (bytes === 2) return {};
    if (!compressed || bytes < 64 * 1024)
      return { quotaAggregates: rows, quotaIncomplete: this.incomplete || undefined };
    chunks.push(Buffer.from(batch + "]"));
    const raw = Buffer.concat(chunks, bytes);
    const digest = new Bun.CryptoHasher("sha256").update(raw).digest("hex");
    const gzip = Buffer.from(Bun.gzipSync(raw, { level: 1 })).toString("base64");
    if (cached) {
      // A newer replica or a gzip-only reader needed a full baseline. The
      // previous head and this byte digest describe the same live totals.
      // Bridge them without forcing every other replica to start again.
      if (cached.digest !== digest) advance(cached, digest, Buffer.alloc(0));
      Object.assign(cached, { at, gzip, entries, bytes, expires });
    } else {
      if (this.snapshots.size >= 3) this.snapshots.delete(this.snapshots.keys().next().value!);
      this.snapshots.set(environment, {
        at,
        expires,
        digest,
        gzip,
        entries,
        bytes,
        dirty: new Map(),
        history: [],
        historyBytes: 0,
      });
    }
    this.delivery.baselines++;
    return { quotaSnapshot: digest, quotaGzip: gzip };
  }

  /** Distinguish an absent row from a stored zero for entry/byte accounting. */
  private storedCount(environment: string, key: QuotaAggregate): number | undefined {
    const row = this.db
      .query<{ count: number }, [string, string, string, string, number, string]>(
        `SELECT count FROM usage_counter
          WHERE subscription_id = ? AND environment = ? AND scope_kind = ?
            AND scope_id = ? AND period_sec = ? AND window_start = ?`,
      )
      .get(key.subscriptionId, environment, key.scopeKind, key.scopeId, key.periodSec, key.windowStart);
    return row?.count;
  }

  /** Consolidate durable reports and write the in-memory legacy totals. */
  flush(): number {
    if (this.pending.size === 0) return 0;
    const now = this.now();
    for (const env of this.snapshots.keys()) this.seal(env, now);
    const batch = [...this.pending.values()];
    // The injected clock, not the wall clock: `updated_at` is what `sweep` compares against, so a
    // service given a clock has to use it for both or the two disagree.
    const at = new Date(now).toISOString();
    const write = this.db.transaction(() => {
      this.db.run("DELETE FROM quota_inbox");
      const upsert = this.db.query(
        `INSERT INTO usage_counter
           (subscription_id, environment, scope_kind, scope_id, period_sec, window_start, count, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (subscription_id, environment, scope_kind, scope_id, period_sec, window_start)
         DO UPDATE SET count = count + excluded.count, updated_at = excluded.updated_at`,
      );
      for (const entry of batch) {
        upsert.run(
          entry.subscriptionId,
          entry.environment,
          entry.scopeKind,
          entry.scopeId,
          entry.periodSec,
          entry.windowStart,
          entry.delta,
          at,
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
    // The longest supported window lasts 366 days. Retain the receipt beyond its grace.
    this.db.run("DELETE FROM quota_report WHERE updated_at < ?", [
      new Date(at - 367 * 86400_000).toISOString(),
    ]);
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
  const members = new Set(
    db
      .query<{ resource_id: string }, [string]>("SELECT resource_id FROM product_member WHERE product_id=?")
      .all(productId)
      .map((r) => r.resource_id),
  );
  const documents = new Map<string, Record<string, unknown>>();
  // A route may hold several quotas: a global rule's and the API's own, each with its own window.
  function quotas(id: string, key: string): QuotaUnit[] {
    if (!members.has(id)) return [];
    let document = documents.get(id);
    if (!document) {
      document = effectiveDocument(db, id, environment) as Record<string, unknown>;
      documents.set(id, document);
    }
    return [document[key] ?? []].flat() as QuotaUnit[];
  }
  const products = new Map<number, number | null>();
  return (kind: string, id: string, period: number): number | null => {
    if (kind === "product") {
      if (id !== productId) return null;
      if (!products.has(period)) {
        const limits = new Set<number>();
        for (const member of members) {
          for (const quota of quotas(member, "quota")) {
            if (quota.scope === "product" && quota.periodSec === period) limits.add(quota.calls);
          }
        }
        products.set(period, limits.size === 1 ? [...limits][0]! : null);
      }
      return products.get(period) ?? null;
    }
    if (kind === "operation") {
      // Only the first colon separates the resource. Operation ids can contain colons.
      const at = id.indexOf(":");
      if (at <= 0) return null;
      return quotas(id.slice(0, at), operationUnitKey(id.slice(at + 1), "quota")).find((quota) => quota.periodSec === period)?.calls ?? null;
    }
    if (kind !== "route") return null;
    return quotas(id, "quota").find((quota) => quota.scope === "route" && quota.periodSec === period)?.calls ?? null;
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
