import { Database } from "bun:sqlite";
import { mkdirSync, statSync, existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { DB } from "./db.ts";

interface Store {
  db: DB;
  path?: string;
  failed: boolean;
  moving: boolean;
}
const stores = new WeakMap<DB, Store>();
export const metricsDb = (core: DB) => stores.get(core)?.db ?? core;
export const metricsPartial = (core: DB) => {
  const store = stores.get(core);
  return !!store && (store.failed || store.moving);
};

export function openMetrics(path: string) {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path, { create: true });
  try {
    const tag = db.query<{ application_id: number }, []>("PRAGMA application_id").get()!.application_id;
    if (tag !== 1095781709 && (tag !== 0 || db.query("SELECT 1 FROM sqlite_master LIMIT 1").get()))
      throw new Error("Telemetry path already contains a different database");
    db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=1000; PRAGMA application_id=1095781709;
      CREATE TABLE IF NOT EXISTS telemetry_rollup (
        environment TEXT NOT NULL, instance_id TEXT NOT NULL, run_id TEXT NOT NULL, window_start TEXT NOT NULL,
        resource_id TEXT NOT NULL, subscription_id TEXT NOT NULL, outcome TEXT NOT NULL, status INTEGER NOT NULL,
        count INTEGER NOT NULL, duration_ms_sum INTEGER NOT NULL, duration_ms_max INTEGER NOT NULL,
        bytes_in INTEGER NOT NULL, bytes_out INTEGER NOT NULL, buckets_json TEXT NOT NULL,
        gateway_buckets_json TEXT NOT NULL, backend_ms_sum INTEGER, backend_count INTEGER,
        PRIMARY KEY(environment,instance_id,run_id,window_start,resource_id,subscription_id,outcome,status)
      );
      CREATE INDEX IF NOT EXISTS telemetry_by_window ON telemetry_rollup(environment,window_start);
      CREATE INDEX IF NOT EXISTS telemetry_by_resource ON telemetry_rollup(resource_id,environment,window_start);
      CREATE INDEX IF NOT EXISTS telemetry_by_subscription ON telemetry_rollup(subscription_id,outcome);
      CREATE INDEX IF NOT EXISTS telemetry_requests ON telemetry_rollup(resource_id,count);
      CREATE INDEX IF NOT EXISTS telemetry_by_age ON telemetry_rollup(window_start);`);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

// The old table remains readable during upgrades. Never enlist the metrics volume in a
// configuration transaction. A crash between copy and delete just repeats an INSERT OR IGNORE.
export function separateMetrics(core: DB, path: string, protectedPaths: string[]) {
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
    store = { db: openMetrics(path), path, failed: false, moving: true };
  } catch {
    console.error("[cp] Telemetry volume unavailable. Configuration remains active.");
    store = { db: openMetrics(":memory:"), failed: true, moving: false };
  }
  stores.set(core, store);
  let timer: Timer | undefined;
  const transfer = () => {
    try {
      const rows = core
        .query("SELECT rowid AS source_id,* FROM telemetry_rollup ORDER BY rowid LIMIT 1000")
        .all() as Array<Record<string, string | number | null> & { source_id: number }>;
      if (!rows.length) {
        store.moving = false;
        return;
      }
      const insert = store.db.query(
        "INSERT INTO telemetry_rollup VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING",
      );
      store.db.transaction(() => {
        for (const row of rows)
          insert.run(
            row.environment!,
            row.instance_id!,
            row.run_id!,
            row.window_start!,
            row.resource_id!,
            row.subscription_id!,
            row.outcome!,
            row.status!,
            row.count!,
            row.duration_ms_sum!,
            row.duration_ms_max!,
            row.bytes_in!,
            row.bytes_out!,
            row.buckets_json!,
            row.gateway_buckets_json!,
            row.backend_ms_sum ?? null,
            row.backend_count ?? null,
          );
      })();
      core.run("DELETE FROM telemetry_rollup WHERE rowid<=?", [rows.at(-1)!.source_id]);
      if (rows.length === 1000) timer = setTimeout(transfer, 50);
      else store.moving = false;
    } catch {
      timer = setTimeout(transfer, 30_000);
    }
  };
  if (store.path) transfer();
  return {
    store,
    close() {
      if (timer) clearTimeout(timer);
      store.db.close();
      stores.delete(core);
    },
  };
}
