import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { restoreDrill } from "../control-plane/src/recovery.ts";

/** The newest snapshot of `BACKUP_DIR`: the image has no shell to look for it with. */
function newestBackup(): string | undefined {
  const dir = process.env.BACKUP_DIR;
  if (!dir) return undefined;
  const at = (file: string) => statSync(file).mtimeMs;
  return readdirSync(dir)
    .filter((file) => file.endsWith(".sqlite"))
    .map((file) => join(dir, file))
    .reduce<string | undefined>((newest, file) => (newest === undefined || at(file) > at(newest) ? file : newest), undefined);
}

/** `apim-control-plane restore-drill` in the image. */
export function drill([snapshot = newestBackup(), key = process.env.KEK_PATH]: string[]): void {
  if (!snapshot || !key) {
    throw new Error("usage: restore-drill [<snapshot.sqlite> <KEK_PATH>], by default the newest in BACKUP_DIR under KEK_PATH");
  }
  console.log(JSON.stringify(restoreDrill(snapshot, key)));
}

if (import.meta.main) drill(process.argv.slice(2));
