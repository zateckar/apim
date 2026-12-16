import { gunzipSync } from "node:zlib";
import type { DB } from "./db.ts";

// The SQLite storage class is the codec discriminator. TEXT is always literal,
// even for legacy YAML. BLOB is gzip, including the original-only format in 035.
export type StoredText = string | Uint8Array;
const MAX_INFLATED = 128 * 1024 * 1024;

export function storeSource(text: string): StoredText {
  const size = Buffer.byteLength(text);
  if (size < 1024 || size > MAX_INFLATED) return text;
  const compressed = Bun.gzipSync(Buffer.from(text), { level: 3 });
  return compressed.length < size * 0.9 ? compressed : text;
}

export function readSource(value: StoredText): string {
  return typeof value === "string"
    ? value
    : gunzipSync(value, { maxOutputLength: MAX_INFLATED }).toString("utf8");
}

export function readIndex(value: StoredText | null | undefined): string | null {
  return value == null ? null : readSource(value);
}

// Existing rows stay readable during rolling compaction. One small transaction
// per maintenance pass. original_bytes doubles as a durable completion marker.
export function compactRevisions(db: DB, limit = 128): number {
  return db.transaction(() => {
    const ids = db
      .query<{ id: string }, [number]>(
        "SELECT id FROM revision WHERE original_bytes IS NULL AND pruned_at IS NULL ORDER BY id LIMIT ?",
      )
      .all(limit);
    const fetch = db.query<
      { original: StoredText; model: StoredText; index_json: StoredText | null },
      [string]
    >("SELECT original, model, index_json FROM revision WHERE id=?");
    let processed = 0;
    let bytes = 0;
    for (const { id } of ids) {
      const row = fetch.get(id)!;
      const original = readSource(row.original);
      const model = readSource(row.model);
      const index = readIndex(row.index_json);
      const size = Buffer.byteLength(original);
      db.run("UPDATE revision SET original=?, original_bytes=?, model=?, index_json=? WHERE id=?", [
        storeSource(original),
        size,
        storeSource(model),
        index === null ? null : storeSource(index),
        id,
      ]);
      processed++;
      bytes += size + Buffer.byteLength(model) + Buffer.byteLength(index ?? "");
      if (bytes >= 4 * 1024 * 1024) break;
    }
    return processed;
  })();
}

// Page checks cannot detect a bad gzip member or a wrong original byte count.
// Verify the restored copy one revision at a time, never logging its contents.
export function verifyRevisions(db: DB): number {
  let checked = 0;
  const rows = db.query<{
    id: string;
    original: StoredText;
    original_bytes: number | null;
    model: StoredText;
    index_json: StoredText | null;
  }, []>("SELECT id, original, original_bytes, model, index_json FROM revision WHERE pruned_at IS NULL");
  for (const row of rows.iterate()) {
    try {
      const original = readSource(row.original);
      if (row.original_bytes !== null && row.original_bytes !== Buffer.byteLength(original))
        throw new Error("length");
      const model = JSON.parse(readSource(row.model));
      if (!model || typeof model !== "object" || Array.isArray(model)) throw new Error("model");
      const index = readIndex(row.index_json);
      if (index !== null && !Array.isArray(JSON.parse(index))) throw new Error("index");
    } catch {
      throw new Error(`Invalid revision payload in revision ${row.id}`);
    }
    checked++;
  }
  return checked;
}
