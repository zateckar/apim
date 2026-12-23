import { Database } from "bun:sqlite";
import { readTraffic, type TrafficQuery } from "./traffic-read.ts";

// One read-only connection per store. Requests are serialized here, independent
// of gateway polling and the flush worker.
let db: Database | undefined;
self.onmessage = ({
  data,
}: MessageEvent<{ path: string; query: TrafficQuery; id: number } | { close: true }>) => {
  if ("close" in data) {
    db?.close();
    postMessage({ closed: true });
    return;
  }
  try {
    if (!db) {
      db = new Database(data.path, { readonly: true });
      db.exec("PRAGMA busy_timeout=1000");
    }
    postMessage({ id: data.id, result: readTraffic(db, data.query, true) });
  } catch (error) {
    postMessage({ id: data.id, error: String(error) });
  }
};
