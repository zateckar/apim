import { verifiedBackup } from "../control-plane/src/recovery.ts";

const [dbPath, kekPath, destination, replica] = Bun.argv.slice(2);
if (!dbPath || !kekPath || !destination) {
  throw new Error("usage: bun run scripts/backup.ts <DB_PATH> <KEK_PATH> <destination.sqlite> [replica.sqlite]");
}
const report = verifiedBackup(dbPath, kekPath, destination, replica);
console.log(JSON.stringify(report));
