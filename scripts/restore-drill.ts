import { restoreDrill } from "../control-plane/src/recovery.ts";

const [snapshot, key] = Bun.argv.slice(2);
if (!snapshot || !key) throw new Error("usage: bun run scripts/restore-drill.ts <snapshot.sqlite> <KEK_PATH>");
console.log(JSON.stringify(restoreDrill(snapshot, key)));
