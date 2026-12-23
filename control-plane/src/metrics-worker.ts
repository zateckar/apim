import { openMetrics } from "./metrics-store.ts";
import { pruneMetrics, writeSeries, type BufferedSeries } from "./telemetry.ts";

import { buildNextBlock } from "./traffic-block.ts";
let timer: Timer | undefined;
function schedule(delay: number) {
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => {
    timer = undefined;
    if (!db) return;
    try {
      // Reserve the last tenth of a configured page budget for detail. The
      // writer can also reclaim all summaries if a larger batch needs space.
      const pages = db.query<{ page_count: number }, []>("PRAGMA page_count").get()!.page_count;
      const free = db.query<{ freelist_count: number }, []>("PRAGMA freelist_count").get()!.freelist_count;
      const max = db.query<{ max_page_count: number }, []>("PRAGMA max_page_count").get()!.max_page_count;
      schedule(pages - free < max * 0.9 && buildNextBlock(db) ? 50 : 30000);
    } catch (error) {
      console.warn("[cp] Deferred telemetry summary", String(error));
      schedule(30000);
    }
  }, delay);
}

// One outstanding batch per writer. A failed batch remains owned by the aggregator.
let db: ReturnType<typeof openMetrics> | undefined;
self.onmessage = ({
  data,
}: MessageEvent<
  | { close: true }
  | { path: string; budgetMiB: number; cutoff?: string; archiveCutoff?: string; rows: BufferedSeries[] }
>) => {
  try {
    if ("close" in data) {
      if (timer) clearTimeout(timer);
      db?.close();
      db = undefined;
      postMessage({ closed: true });
      return;
    }
    db ??= openMetrics(data.path, data.budgetMiB);
    // Yield to pending ingestion between bounded retention transactions.
    const more = data.cutoff && pruneMetrics(db, data.cutoff, data.archiveCutoff).changes === 10000;
    // At the configured page limit, free expired pages before retrying a failed flush.
    if (data.rows.length) writeSeries(db, data.rows);
    if (!timer) schedule(50);
    postMessage({ ok: true, more });
  } catch {
    if (timer) clearTimeout(timer);
    timer = undefined;
    db?.close();
    db = undefined;
    postMessage({ ok: false });
  }
};
