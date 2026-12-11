// A consistent backup of the control plane's database, checked against its key (README, Backup and restore).
//
//   bun run scripts/backup.ts <DB_PATH> <KEK_PATH> <destination.sqlite>
//
// The copy is written with VACUUM INTO, so it is one point in time even while the portal is serving,
// and it is a single file with no -wal beside it. Then the copy is opened read-only and its verifier
// is decrypted under the KEK file: a backup that the key does not open is reported as a failed backup
// now, not discovered at restore. Copy the KEK to a different store yourself; this script never writes
// it, because a backup directory holding both halves is the arrangement the README warns against.

import { Database } from "bun:sqlite";
import { existsSync, rmSync } from "node:fs";
import { loadKek } from "../control-plane/src/crypto.ts";
import { backupDatabase, openDb } from "../control-plane/src/db.ts";

const [dbPath, kekPath, destination] = Bun.argv.slice(2);
if (!dbPath || !kekPath || !destination) {
  console.error("usage: bun run scripts/backup.ts <DB_PATH> <KEK_PATH> <destination.sqlite>");
  process.exit(2);
}

if (!existsSync(kekPath)) {
  console.error(`no backup: the KEK file ${kekPath} does not exist, and a backup is not made without its key`);
  process.exit(1);
}

// openDb migrates the live file forward first, so the verifier the copy carries is the current one.
const live = openDb(dbPath);
backupDatabase(live, destination);
live.close();

const copy = new Database(destination, { readonly: true });
try {
  // Never a generated key here: a backup is checked against the key that exists, or it is not a backup.
  const verifier = copy.query("SELECT 1 FROM kek_verifier WHERE id = 1").get();
  if (!verifier) throw new Error("the copy has no verifier, so nothing says which key opens it");
  // With a verifier present, loadKek only reads: it refuses rather than generating or writing.
  loadKek(copy, kekPath);
} catch (err) {
  copy.close();
  // A copy the key does not open is not a backup, and it must not sit in the backup directory looking like one.
  rmSync(destination, { force: true });
  console.error(`backup at ${destination} was removed: it does not open under ${kekPath}: ${(err as Error).message}`);
  process.exit(1);
}
copy.close();

console.log(`backup written to ${destination}; its verifier opens under ${kekPath}.`);
console.log("Store the KEK file apart from this copy. Restore: stop the portal, put both back, start it.");
