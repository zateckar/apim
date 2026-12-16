import { expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { backupHealth, startBackups } from "../control-plane/src/backup-schedule.ts";
import { acquireWriter } from "../control-plane/src/writer.ts";
import { MIGRATIONS } from "../control-plane/src/db.ts";
import { restoreDrill, verifiedBackup } from "../control-plane/src/recovery.ts";
import { makeCp, publishApi } from "./helpers.ts";

test("online recovery drill reads committed WAL data, preserves the snapshot and refuses damaged secrets", async () => {
  const cp = makeCp();
  try {
    await publishApi(cp, { backendUrl: "https://example.com" });
    const { dbPath, kekPath } = cp.app.config;
    const dest = join(cp.dir, "verified.sqlite");
    const wrong = join(cp.dir, "wrong.key");
    writeFileSync(wrong, Buffer.alloc(32, 1).toString("base64"));
    expect(() => verifiedBackup(dbPath, wrong, dest)).toThrow("incorrect backup key");
    expect(existsSync(dest)).toBe(false);
    const report = verifiedBackup(dbPath, kekPath, dest);
    expect(report.verified).toBeGreaterThan(0);
    expect(report.schema).toBe(MIGRATIONS.at(-1)!.version);
    const bytes = readFileSync(dest);
    expect(() => verifiedBackup(dbPath, kekPath, dest)).toThrow();
    expect(restoreDrill(dest, kekPath).verified).toBe(report.verified);
    expect(readFileSync(dest).equals(bytes)).toBe(true);
    cp.app.db.run("UPDATE subscription SET primary_key_enc='corrupted'");
    expect(() => verifiedBackup(dbPath, kekPath, dest + ".bad")).toThrow("Invalid encrypted value");
    expect(existsSync(dest + ".bad")).toBe(false);
    expect(() => verifiedBackup(dest + ".missing", kekPath, dest)).toThrow();
    expect(existsSync(dest + ".missing")).toBe(false);
  } finally { cp.close(); }
});

test("scheduled snapshots publish only verified copies on both volumes and stop cleanly", async () => {
  const cp = makeCp();
  try {
    await publishApi(cp, { backendUrl: "https://example.com" });
    const config = cp.app.config;
    expect(backupHealth(cp.app)).toBeNull();
    config.backupDir = join(cp.dir, "snapshots");
    config.backupReplicaDir = join(cp.dir, "standby");
    const stop = startBackups(cp.app);
    expect(backupHealth(cp.app)).toMatchObject({ running: true, replicated: false });
    await stop();
    expect(backupHealth(cp.app)).toMatchObject({ failed: false, running: false, replicated: true });
    const copies = readdirSync(config.backupReplicaDir);
    expect(copies).toHaveLength(1);
    expect(readdirSync(config.backupDir)).toEqual(copies);
    const copy = join(config.backupReplicaDir, copies[0]!);
    expect(readFileSync(copy).equals(readFileSync(join(config.backupDir, copies[0]!)))).toBe(true);
    // A regular file in place of the second volume must not overwrite the old recovery point.
    config.backupReplicaDir = copy;
    await startBackups(cp.app)();
    expect(backupHealth(cp.app)).toMatchObject({ failed: true, replicated: false, recoveryPoint: null });
    expect(restoreDrill(copy, config.kekPath).verified).toBeGreaterThan(0);
  } finally { cp.close(); }
});

test("a full SQLite volume rolls back writes and leaves an earlier recovery point readable", () => {
  const cp = makeCp();
  try {
    const { db, config } = cp.app;
    const dest = join(cp.dir, "before.sqlite");
    verifiedBackup(config.dbPath, config.kekPath, dest);
    db.exec("CREATE TABLE failure_probe (payload BLOB)");
    const pages = db.query<{page_count: number}, []>("PRAGMA page_count").get()!.page_count;
    db.exec(`PRAGMA max_page_count=${pages}`);
    expect(() => db.exec("INSERT INTO failure_probe VALUES(zeroblob(1048576))")).toThrow(/full/i);
    expect(db.query("SELECT * FROM failure_probe").all()).toHaveLength(0);
    expect(restoreDrill(dest, config.kekPath).schema).toBe(MIGRATIONS.at(-1)!.version);
  } finally { cp.close(); }
});

test("local writer contention fails closed and only a released lock admits a standby", async () => {
  const cp = makeCp();
  try {
    const config = cp.app.config;
    const lock = await acquireWriter(config);
    try {
      await expect(acquireWriter(config)).rejects.toThrow("writer lock");
      await expect(acquireWriter({...config, standby: true, kekPath:config.kekPath+".absent"})).rejects.toThrow("database and key");
    } finally { lock.close(); }
    const next = await acquireWriter({...config,standby:true});
    next.close();
  } finally {cp.close();}
});

test("rehearsal refuses unreadable revision storage before publishing either copy", async () => {
  const cp = makeCp();
  try {
    await publishApi(cp, { backendUrl: "https://example.com" });
    const { dbPath, kekPath } = cp.app.config;
    const dest = join(cp.dir, "verified.sqlite");
    const replica = join(cp.dir, "replica.sqlite");
    const db = cp.app.db;
    const original = db.query<Record<string, string | Uint8Array | number | null>, []>(
      "SELECT original, model, index_json, original_bytes FROM revision",
    ).get()!;
    for (const field of ["original", "model", "index_json", "original_bytes"]) {
      db.run(`UPDATE revision SET ${field}=?`, [field === "original_bytes" ? 0 : Buffer.from("broken")]);
      expect(() => verifiedBackup(dbPath, kekPath, dest, replica)).toThrow("Invalid revision payload");
      expect(existsSync(dest)).toBeFalse();
      expect(existsSync(replica)).toBeFalse();
      db.run(`UPDATE revision SET ${field}=?`, [original[field] ?? null]);
    }
    expect(verifiedBackup(dbPath, kekPath, dest, replica).revisions).toBe(1);
    expect(restoreDrill(replica, kekPath).revisions).toBe(1);
  } finally { cp.close(); }
});
