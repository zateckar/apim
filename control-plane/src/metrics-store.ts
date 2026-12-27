import { Database } from "bun:sqlite";
import { mkdirSync, statSync, existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { DB } from "./db.ts";
import { readTraffic, type TrafficQuery, type TrafficResult } from "./traffic-read.ts";
import { compactMetrics, initializeSamples, writeSamples, prioritizeSamples } from "./metric-samples.ts";
import type { BufferedSeries } from "./telemetry.ts";

interface Store {
  db: DB;
  path?: string;
  failed: boolean;
  moving: boolean;
  reader?: TrafficReader;
}
const stores = new WeakMap<DB, Store>();
export const metricsDb = (core: DB) => stores.get(core)?.db ?? core;
export const metricsPartial = (core: DB) => {
  const store = stores.get(core);
  return !!store && (store.failed || store.moving);
};

const READ_DEADLINE_MS = 30_000;

class TrafficReader {
  private worker: Worker;
  private seq = 0;
  private pending = new Map<number, { resolve: (r: TrafficResult) => void; reject: (e: Error) => void }>();
  /**
   * One worker answers in turn, so one query that never returns would hold every later screen
   * (review 2026-12-23 §M7). Past the deadline the worker is stopped and the next query starts another.
   * Counted from the last answer and not from the request, or waiting behind slow queries was enough to
   * be stopped along with them.
   */
  private deadline?: Timer;
  private watch() {
    clearTimeout(this.deadline);
    this.deadline = this.pending.size ? setTimeout(() => this.stop(), READ_DEADLINE_MS) : undefined;
  }
  constructor(private store: Store) {
    // Here and not at the field: the compiler finds a worker's file only in code it can follow.
    this.worker = new Worker(new URL("./traffic-worker.ts", import.meta.url).href);
    this.worker.onmessage = ({ data }) => {
      const job = this.pending.get(data.id);
      if (!job) return;
      this.pending.delete(data.id);
      this.watch();
      if (data.error) job.reject(new Error(data.error));
      else job.resolve(data.result);
    };
    this.worker.onerror = () => this.stop();
  }
  run(query: TrafficQuery) {
    return new Promise<TrafficResult>((resolve, reject) => {
      if (this.pending.size >= 32) return reject(new Error("Telemetry reader overloaded"));
      const id = ++this.seq;
      this.pending.set(id, { resolve, reject });
      if (this.pending.size === 1) this.watch();
      this.worker.postMessage({ id, path: this.store.path, query });
    });
  }
  private stop() {
    if (this.store.reader === this) this.store.reader = undefined;
    this.worker.terminate();
    for (const job of this.pending.values()) job.reject(new Error("Telemetry reader stopped"));
    this.pending.clear();
    this.watch();
  }
  async close() {
    await new Promise<void>((resolve) => {
      const timeout = setTimeout(resolve, 2000);
      const done = () => {
        clearTimeout(timeout);
        resolve();
      };
      const deliver = this.worker.onmessage;
      this.worker.onmessage = (e) => (e.data.closed ? done() : deliver?.call(this.worker, e));
      this.worker.onerror = done;
      this.worker.postMessage({ close: true });
    });
    this.stop();
  }
}

export async function queryTraffic(core: DB, query: TrafficQuery) {
  const store = stores.get(core);
  const db = metricsDb(core);
  const partial = metricsPartial(core);
  const result = store?.path
    ? await (store.reader ??= new TrafficReader(store)).run(query)
    : readTraffic(db, query, compactMetrics(db));
  return { ...result, truncated: partial || metricsPartial(core) };
}

export function openMetrics(path: string, budgetMiB = 0) {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path, { create: true });
  try {
    const tag = db.query<{ application_id: number }, []>("PRAGMA application_id").get()!.application_id;
    if (tag !== 1095781709 && (tag !== 0 || db.query("SELECT 1 FROM sqlite_master LIMIT 1").get()))
      throw new Error("Telemetry path already contains a different database");
    db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=1000; PRAGMA application_id=1095781709;
      PRAGMA journal_size_limit=8388608;`);
    if (budgetMiB) {
      const size = db.query<{ page_size: number }, []>("PRAGMA page_size").get()!.page_size;
      const pages = Math.floor((budgetMiB * 1048576) / size);
      db.exec(`PRAGMA max_page_count=${pages}`);
    }
    initializeSamples(db);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

// Move the local metrics file first. Its copy and delete commit together. The core
// copy commits before deletion, so a crash only repeats a conflict-safe insert.
// Readers see the new format and report partial coverage until both sources drain.
export function separateMetrics(core: DB, path: string, protectedPaths: string[], budgetMiB = 0) {
  const files = [path, path + "-wal", path + "-shm", path + "-journal"];
  if (
    path === ":memory:" ||
    protectedPaths.some((p) =>
      files.some(
        (f) =>
          resolve(p) === resolve(f) ||
          (existsSync(p) &&
            existsSync(f) &&
            statSync(p).dev === statSync(f).dev &&
            statSync(p).ino === statSync(f).ino),
      ),
    )
  )
    throw new Error("Telemetry requires its own file");
  let store: Store;
  try {
    store = { db: openMetrics(path, budgetMiB), path, failed: false, moving: true };
  } catch {
    console.error("[cp] Telemetry volume unavailable. Configuration remains active.");
    store = { db: openMetrics(":memory:"), failed: true, moving: false };
  }
  stores.set(core, store);
  let timer: Timer | undefined;
  let local = !!store.db.query("SELECT 1 FROM sqlite_master WHERE name='legacy_samples'").get();
  const transfer = () => {
    try {
      const source = local ? store.db : core;
      const table = local ? "legacy_samples" : "telemetry_rollup";
      const rows = source
        .query<BufferedSeries & { id: number; total: string; gateway: string }, []>(
          `
        SELECT rowid id,environment,instance_id instanceId,run_id runId,window_start windowStart,
          resource_id resourceId,subscription_id subscriptionId,outcome,status,count,
          duration_ms_sum durationMsSum,duration_ms_max durationMsMax,bytes_in bytesIn,bytes_out bytesOut,
          buckets_json total,gateway_buckets_json gateway,backend_ms_sum backendMsSum,backend_count backendCount
        FROM ${table} ORDER BY rowid LIMIT 1000`,
        )
        .all();
      if (rows.length) {
        for (const row of rows) {
          row.buckets = JSON.parse(row.total);
          row.gatewayBuckets = JSON.parse(row.gateway || "[]");
        }
        const remove = () => source.run(`DELETE FROM ${table} WHERE rowid<=?`, [rows.at(-1)!.id]);
        prioritizeSamples(store.db, () =>
          store.db
            .transaction(() => {
              writeSamples(store.db, rows, true);
              if (local) remove();
            })
            .immediate(),
        );
        if (!local) remove();
      }
      if (rows.length < 1000) {
        if (!local) {
          store.moving = false;
          return;
        }
        store.db.exec("DROP TABLE legacy_samples");
        local = false;
      }
      timer = setTimeout(transfer, 50);
    } catch {
      timer = setTimeout(transfer, 30_000);
    }
  };
  if (store.path) transfer();
  return {
    store,
    async close() {
      if (timer) clearTimeout(timer);
      if (store.reader) await store.reader.close();
      store.db.close();
      stores.delete(core);
    },
  };
}
