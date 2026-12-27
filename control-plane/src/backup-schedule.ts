import { randomUUID } from "node:crypto";
import { join,resolve } from "node:path";
import { lstatSync, unlinkSync } from "node:fs";
import type { App } from "./router.ts";

interface Health {
  running: boolean;
  failed: boolean;
  replicaConfigured: boolean;
  replicated: boolean;
  recoveryPoint: string | null;
  drillMs: number | null;
}

const states = new WeakMap<App, Health>();

// A backup of the largest database this is sized for takes minutes. One still running after this is
// stuck, on a volume that stopped answering, and nothing else would ever start the next.
const DEADLINE_MS = 60 * 60_000;

export function backupHealth(app: App) {
  const state = states.get(app);
  if (!state) return null;
  const ageSec = state.recoveryPoint ? Math.floor((Date.now() - Date.parse(state.recoveryPoint)) / 1000) : null;
  return { ...state, intervalSec: app.config.backupIntervalSec,
    ageSec: ageSec !== null && ageSec >= 0 ? ageSec : null };
}

function identity(path:string) {
  const stat = lstatSync(path,{bigint:true});
  if (!stat.isFile()) return null;
  return [stat.dev,stat.ino,stat.size,stat.mtimeNs].join("/");
}

// Never glob the volume. Replaced files, manual snapshots and pre-upgrade backups
// are outside the rotation set. A restored ledger can contain obsolete paths.
export function rotateSnapshots(app:App,directory:string,name:string) {
  const destination=resolve(directory);
  const db=app.db;
  const published=identity(join(destination,name));
  if (!published) throw new Error("Snapshot is not a regular file");
  db.run("INSERT INTO backup_generation(destination,name,identity) VALUES(?,?,?)",
    [destination,name,published]);
  const tracked=db.query<{id:number;name:string;identity:string},[string]>(
    "SELECT id,name,identity FROM backup_generation WHERE destination=? ORDER BY id DESC"
  ).all(destination);
  let retained=0;
  for (const old of tracked) {
    if (!/^apim-[0-9T.Z-]+-[0-9a-f-]{36}\.sqlite$/.test(old.name)) continue;
    const file=join(destination,old.name);
    try {
      if (identity(file)===old.identity) {
        if (++retained <= app.config.backupKeep) continue;
        unlinkSync(file);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code!=="ENOENT") throw error;
    }
    db.run("DELETE FROM backup_generation WHERE id=?",[old.id]);
  }
}

export function startBackups(app: App, deadlineMs = DEADLINE_MS) {
  const { dbPath, kekPath, backupDir, backupReplicaDir, backupIntervalSec } = app.config;
  if (!backupDir) return async (_abandon = false) => {};
  const state: Health = { running: false, failed: false, replicaConfigured: !!backupReplicaDir,
    replicated: false, recoveryPoint: null, drillMs: null };
  states.set(app, state);
  let job: Bun.Subprocess<"ignore", "pipe", "ignore"> | undefined;
  let stopped = false;
  const run = async () => {
    state.running = true;
    const point = new Date().toISOString();
    const name = "apim-" + point.replaceAll(":", "-") + "-" + randomUUID() + ".sqlite";
    try {
      // This program again, as its `backup` command: compiled, it is the executable itself.
      job = Bun.spawn([process.execPath, ...(Bun.isStandaloneExecutable ? [] : [join(import.meta.dir, "main.ts")]), "backup",
        dbPath, kekPath, join(backupDir, name), ...(backupReplicaDir ? [join(backupReplicaDir, name)] : [])],
        { stdout: "pipe", stderr: "ignore", stdin: "ignore", timeout: deadlineMs, killSignal: "SIGKILL" });
      const [code, output] = await Promise.all([job.exited, new Response(job.stdout).text()]);
      if (code !== 0) throw new Error("backup failed");
      const { elapsedMs } = JSON.parse(output);
      if (!Number.isSafeInteger(elapsedMs) || elapsedMs < 0) throw new Error("invalid drill result");
      rotateSnapshots(app,backupDir,name);
      if (backupReplicaDir) rotateSnapshots(app,backupReplicaDir,name);
      state.recoveryPoint = point;
      state.replicated = !!backupReplicaDir;
      state.drillMs = elapsedMs;
      state.failed = false;
    } catch {
      if (stopped) return;
      state.failed = true;
      console.error("[cp] Scheduled backup or restore drill failed. Check storage, database and key.");
    } finally { state.running = false; }
  };
  let active = run();
  const timer = setInterval(() => {
    if (!state.running) active = run();
  }, backupIntervalSec * 1000);
  /**
   * `abandon` ends a running backup instead of waiting for it. A shutdown that waited minutes for a copy was
   * killed before the telemetry and quota buffers after it were written; the next start takes a new backup.
   */
  return async (abandon = false) => {
    clearInterval(timer);
    if (abandon && state.running) {
      stopped = true;
      job?.kill("SIGKILL");
    }
    await active;
  };
}
