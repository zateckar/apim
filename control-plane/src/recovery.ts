import { Database } from "bun:sqlite";
import { existsSync, statSync, chmodSync, copyFileSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { verifyRevisions } from "./revision-source.ts";
import { verifyBackupKey, verifyContents } from "./crypto.ts";
import { backupDatabase, migrate, MIGRATIONS } from "./db.ts";

// Twice the longest a scheduled backup may run (`backup-schedule.ts`): anything older is nobody's.
const ABANDONED_MS = 2 * 60 * 60_000;

/**
 * What an interrupted backup left: a whole copy of the database, which no rotation counts. Called by the
 * backup's own process, so a volume that stopped answering holds that up and not the control plane.
 */
export function sweepScratch(directory: string, now = Date.now()) {
  let names: string[];
  try { names = readdirSync(directory); } catch { return; }
  for (const name of names) {
    if (!/^(?:\.apim-(?:backup|replica)|apim-restore)-[A-Za-z0-9]{6}$/.test(name)) continue;
    const path = join(directory, name);
    try {
      const stat = lstatSync(path);
      if (stat.isDirectory() && now - stat.mtimeMs > ABANDONED_MS) rmSync(path, { recursive: true, force: true });
    } catch { /* Gone already, or not ours to remove. The backup itself reports a volume that fails. */ }
  }
}

// Run only against a self-contained snapshot. Never boot workers or dispatch a recovered outbox.
export function inspectRecovery(snapshot:string,key:string) {
  if (['-wal','-journal'].some(suffix=>existsSync(snapshot+suffix) && statSync(snapshot+suffix).size))
    throw new Error("Recovery inspection requires a standalone snapshot without a WAL");
  const drill=restoreDrill(snapshot,key,true);
  return {...drill, admission:false, reconcile:["revocations after snapshot","external effects","pending schedules","gateway tokens"]};
}

export function restoreDrill(snapshot: string, key: string, inspect=false) {
  const start = performance.now();
  const dir = mkdtempSync(join(tmpdir(), "apim-restore-"));
  try {
    const path = join(dir, "restored.sqlite");
    copyFileSync(snapshot, path);
    chmodSync(path, 0o600);
    const db = new Database(path, { readwrite: true });
    try {
      db.exec("PRAGMA foreign_keys=ON");
      const versions = db.query<{version: number}, []>("SELECT version FROM schema_version ORDER BY version").all();
      if (!versions.length || versions.some((r,i) => r.version !== MIGRATIONS[i]?.version)) {
        throw new Error("Unsupported or incomplete migration history");
      }
      migrate(db);
      if (db.query<{integrity_check: string}, []>("PRAGMA integrity_check").get()?.integrity_check !== "ok"
        || db.query("PRAGMA foreign_key_check").get()) throw new Error("Restored database failed integrity checks");
      const verified = verifyContents(db, key);
      const revisions = verifyRevisions(db);
      db.exec("BEGIN IMMEDIATE; CREATE TABLE recovery_probe (id INTEGER); INSERT INTO recovery_probe VALUES(1); ROLLBACK;");
      const pending = inspect ? {
        operations:db.query("SELECT COUNT(*) n FROM operation WHERE state NOT IN ('complete','superseded')").get(),
        outbox:db.query("SELECT COUNT(*) n FROM integration_event WHERE state IN ('queued','retrying')").get(),
        revocations:db.query("SELECT COUNT(*) n FROM subscription WHERE state='revoking'").get(),
        schedules:db.query("SELECT COUNT(*) n FROM promotion_schedule").get(),
        tokens:db.query("SELECT COUNT(*) n FROM gateway_instance WHERE revoked_at IS NULL").get(),
      } : undefined;
      return { ...(inspect ? {pending} : {}), verified, revisions, schema: MIGRATIONS.at(-1)!.version, elapsedMs: Math.ceil(performance.now()-start) };
    } finally { db.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

// Replicate a self-contained snapshot only. Never copy a live SQLite file with an outstanding WAL.
export function replicateBackup(snapshot: string, key: string, destination: string) {
  mkdirSync(dirname(destination), { recursive: true });
  const dir = mkdtempSync(join(dirname(destination), ".apim-replica-"));
  try {
    const copy = join(dir, "replica.sqlite");
    copyFileSync(snapshot, copy);
    chmodSync(copy, 0o600);
    const report = restoreDrill(copy, key);
    linkSync(copy, destination);
    return report;
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

export function verifiedBackup(source: string, key: string, destination: string, replica?: string) {
  mkdirSync(dirname(destination), { recursive: true });
  for (const place of new Set([dirname(destination), ...(replica ? [dirname(replica)] : []), tmpdir()])) sweepScratch(place);
  const dir = mkdtempSync(join(dirname(destination), ".apim-backup-"));
  try {
    const snapshot = join(dir, "copy.sqlite");
    // openDb would create or upgrade the live database. A backup must do neither.
    const live = new Database(source, { readonly: true });
    try { backupDatabase(live, snapshot); } finally { live.close(); }
    chmodSync(snapshot, 0o600);
    const copy = new Database(snapshot, { readonly: true });
    try { verifyBackupKey(copy, key); } finally { copy.close(); }
    const report = restoreDrill(snapshot, key);
    if(replica) replicateBackup(snapshot,key,replica);
    // Atomic no-clobber publication in the destination filesystem, including concurrent backups.
    linkSync(snapshot, destination);
    return report;
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
