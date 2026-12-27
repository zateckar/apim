import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import {
  closeSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

// A full ordered snapshot without an audit-delete privilege or a cross-volume commit.
// The caller records the returned digest separately from the archive.
export function archiveAudit(source: string, destination: string) {
  mkdirSync(dirname(destination), { recursive: true });
  const dir = mkdtempSync(join(dirname(destination), ".audit-"));
  const file = join(dir, "audit.ndjson");
  try {
    let count = 0;
    const hash = createHash("sha256");
    const db = new Database(source, { readonly: true });
    try {
      const fd = openSync(file, "wx", 0o600);
      try {
        for (const row of db.query("SELECT * FROM audit ORDER BY rowid").iterate()) {
          const line = JSON.stringify(row) + "\n";
          writeFileSync(fd, line);
          hash.update(line);
          count++;
        }
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
    } finally {
      db.close();
    }
    const sha256 = hash.digest("hex");
    const reread = createHash("sha256");
    const buf = Buffer.alloc(64 * 1024);
    const fd = openSync(file, "r");
    try {
      for (;;) {
        const size = readSync(fd, buf, 0, buf.length, null);
        if (!size) break;
        reread.update(buf.subarray(0, size));
      }
    } finally {
      closeSync(fd);
    }
    if (reread.digest("hex") !== sha256) throw Error("Archive verification failed");
    linkSync(file, destination);
    return { count, sha256 };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** `apim-control-plane archive-audit` in the image. */
export function archive([source, destination]: string[]): void {
  if (!source || !destination) throw Error("usage: archive-audit <DB_PATH> <new.ndjson>");
  console.log(JSON.stringify(archiveAudit(source, destination)));
}

if (import.meta.main) archive(process.argv.slice(2));
