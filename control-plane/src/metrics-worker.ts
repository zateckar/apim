import { openMetrics } from "./metrics-store.ts";
import { pruneMetrics, writeSeries, type BufferedSeries } from "./telemetry.ts";

// One outstanding batch per writer. A failed batch remains owned by the aggregator.
let db: ReturnType<typeof openMetrics> | undefined;
self.onmessage = ({
  data,
}: MessageEvent<{ close: true } | { path: string; cutoff?: string; rows: BufferedSeries[] }>) => {
  try {
    if ("close" in data) {
      db?.close();
      db = undefined;
      postMessage({ closed: true });
      return;
    }
    db ??= openMetrics(data.path);
    if (data.rows.length) writeSeries(db, data.rows);
    // Yield to pending ingestion between bounded retention transactions.
    const more = data.cutoff && pruneMetrics(db, data.cutoff).changes === 10000;
    postMessage({ ok: true, more });
  } catch {
    db?.close();
    db = undefined;
    postMessage({ ok: false });
  }
};
