import { verifiedBackup } from "../control-plane/src/recovery.ts";

/** `apim-control-plane backup` in the image; the scheduler runs the same (backup-schedule.ts). */
export function backup([dbPath, kekPath, destination, replica]: string[]): void {
  if (!dbPath || !kekPath || !destination) {
    throw new Error("usage: backup <DB_PATH> <KEK_PATH> <destination.sqlite> [replica.sqlite]");
  }
  console.log(JSON.stringify(verifiedBackup(dbPath, kekPath, destination, replica)));
}

if (import.meta.main) backup(process.argv.slice(2));
