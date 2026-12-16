import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { CpConfig } from "./config.ts";

// The application's WAL stays available to normal reads, backup and recovery. Contention on
// this separate file is resolved by the local OS, including release on abrupt process exit.
export async function acquireWriter({dbPath, kekPath, standby}: Pick<CpConfig,"dbPath"|"kekPath"|"standby">) {
  if (dbPath === ":memory:") {
    if (standby) throw new Error("Standby requires a persistent database");
    return { close() {} };
  }
  if (!standby) mkdirSync(dirname(dbPath), {recursive: true});
  const canonical = () => existsSync(dbPath) ? realpathSync(dbPath) : join(realpathSync(dirname(dbPath)),basename(dbPath));
  const path = canonical();
  function check() {
    if (canonical() !== path || (existsSync(dbPath) && statSync(dbPath).nlink !== 1)) {
      throw new Error("The control database must have one stable local path");
    }
    if (standby && (!existsSync(dbPath) || !existsSync(kekPath))) throw new Error("Standby needs an existing database and key");
  }
  check();
  const lock = new Database(path + ".writer.sqlite", {create:true});
  try {
    lock.exec("PRAGMA busy_timeout=0");
    let waiting = false;
    for (;;) {
      try {
        lock.exec("BEGIN EXCLUSIVE");
        break;
      } catch (error) {
        if ((error as {code?:string}).code !== "SQLITE_BUSY") throw error;
        if (!standby) throw new Error("Another control plane holds the local writer lock");
        if (!waiting) console.log("[cp] Waiting for the local writer lock");
        waiting = true;
        await Bun.sleep(250);
      }
    }
    check();
    return lock;
  } catch (error) {
    lock.close();
    throw error;
  }
}
