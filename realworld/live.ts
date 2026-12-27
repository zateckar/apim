/**
 * What the driver is doing now, for realworld/console: RW_LIVE names a file that is written anew every two seconds with
 * the calls that ended in the last half minute, each one, the totals since the driver began, what the churn is
 * changing, and the newest failures. soak.jsonl remains the record; this is only the present. RW_LIVE_CALLS=0 leaves the
 * calls out: a heavy load has too many of them to be told one by one.
 */
import { renameSync, writeFileSync } from "node:fs";

export type Outcome = "ok" | "refused" | "planned" | "flux" | "failed";
/** Its number, when it began, how many milliseconds it took, which address, whether an edge case, how it ended, and what it was: the case, or the profile and, where it is no success, the answer it was owed ("rest-jwt:401"); the policy options it met together, if it was about those, and the host of its backend, if that is not the gateway's own. */
export type LiveCall = [seq: number, at: number, ms: number, address: number, edge: 0 | 1, outcome: Outcome, what: string, together?: string, backend?: string];
export interface LiveChange { action: string; at: number; ms?: number; api?: string; reachedMs?: number; ok?: boolean; skipped?: boolean; error?: string }
export interface LiveReport {
  at: number;
  run: string;
  since: number;
  rps: number;
  inFlight: number;
  apis: number;
  addresses: string[];
  calls: LiveCall[];
  totals: Record<string, Record<Outcome, number>>;
  kinds: Record<string, { calls: number; failed: number }>;
  edge: Record<string, { n: number; failed: number }>;
  /** How many calls each host's backends had, "" those beside the gateway; the edge cases are not among them. */
  places: Record<string, number>;
  changing: LiveChange | null;
  changes: LiveChange[];
  failures: Array<{ at: number; text: string }>;
}

const FILE = process.env.RW_LIVE;
const SHOWN_MS = 30_000;
const EACH = process.env.RW_LIVE_CALLS !== "0";

export class Live {
  private readonly since = Date.now();
  private seq = 0;
  private calls: LiveCall[] = [];
  private readonly addresses: string[] = [];
  private readonly totals: LiveReport["totals"] = {};
  private readonly kinds: LiveReport["kinds"] = {};
  private readonly edge: LiveReport["edge"] = {};
  private readonly places: LiveReport["places"] = {};
  private changing: LiveChange | null = null;
  private readonly changes: LiveChange[] = [];
  private readonly failures: LiveReport["failures"] = [];

  /** One exchange, or one edge case, that began at `at` and is over. */
  called(address: string, at: number, outcome: Outcome, what: string, kind?: string, together?: string[], backend?: string) {
    let index = this.addresses.indexOf(address);
    if (index < 0) index = this.addresses.push(address) - 1;
    const sum = (this.totals[address] ??= { ok: 0, refused: 0, planned: 0, flux: 0, failed: 0 });
    sum[outcome]++;
    if (kind) {
      const entry = (this.kinds[kind] ??= { calls: 0, failed: 0 });
      entry.calls++;
      if (outcome === "failed") entry.failed++;
      this.places[backend ?? ""] = (this.places[backend ?? ""] ?? 0) + 1;
    } else {
      const entry = (this.edge[what] ??= { n: 0, failed: 0 });
      entry.n++;
      if (outcome === "failed") entry.failed++;
    }
    if (FILE && EACH) this.calls.push([++this.seq, at, Date.now() - at, index, kind ? 0 : 1, outcome, what, together?.join(" "), backend]);
  }

  failed(text: string) {
    this.failures.unshift({ at: Date.now(), text });
    this.failures.length = Math.min(this.failures.length, 30);
  }

  /** A change to the estate begins; `changed` says how it ended. */
  begins(action: string) { this.changing = { action, at: Date.now() }; }
  changed(result: Omit<LiveChange, "at" | "ms">) {
    const at = this.changing?.at ?? Date.now();
    this.changes.unshift({ ...result, at, ms: Date.now() - at });
    this.changes.length = Math.min(this.changes.length, 30);
    this.changing = null;
  }

  report(now: { run: string; rps: number; inFlight: number; apis: number }): LiveReport {
    const from = Date.now() - SHOWN_MS;
    // By when each ended: a stream of a minute began long before it is news.
    this.calls = this.calls.filter(([, at, ms]) => at + ms > from);
    return { at: Date.now(), since: this.since, ...now, addresses: this.addresses, calls: this.calls, totals: this.totals, kinds: this.kinds, edge: this.edge, places: this.places, changing: this.changing, changes: this.changes, failures: this.failures };
  }

  /** Until the driver ends. A report that cannot be written is no reason to stop the load. */
  every(now: () => Parameters<Live["report"]>[0]) {
    if (!FILE) return;
    setInterval(() => {
      try {
        writeFileSync(`${FILE}.new`, JSON.stringify(this.report(now())));
        renameSync(`${FILE}.new`, FILE);
      } catch (error) {
        console.error(`[live] ${(error as Error).message}`);
      }
    }, 2000).unref();
  }
}

/** The one the load, the edge cases and the churn of this process tell. */
export const live = new Live();
