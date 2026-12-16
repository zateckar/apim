// Run with bun scripts/measure-storage.ts. Each fixture exists only in memory.
// Timings are local observations. The counter variants deliberately omit shared
// validation triggers to isolate their table and index costs.
import { Database } from "bun:sqlite";
import { openDb } from "../control-plane/src/db.ts";
import { QuotaService } from "../control-plane/src/quota.ts";
import { windowStart, type QuotaDelta } from "../shared/quota.ts";

const now = Date.now();
const start = windowStart(86400, now);
const timestamp = new Date(now).toISOString();
const seed = `WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM seq WHERE i<135000)
  INSERT INTO usage_counter SELECT 'sub_'||printf('%010d',i/3),'dev','operation',
    'res_'||printf('%010d',i/9)||':op'||(i%3),86400,?,1,? FROM seq`;

function medianMs(run: () => void, repeats = 5) {
  const values = Array.from({ length: repeats }, () => {
    const t = performance.now();
    run();
    return performance.now() - t;
  }).sort((a, b) => a - b);
  return Number(values[Math.floor(repeats / 2)]!.toFixed(3));
}

function measureLayout(sql: string, layout: "two-index" | "one-index" | "without-rowid") {
  const db = new Database(":memory:");
  try {
    db.exec(sql + (layout === "without-rowid" ? " WITHOUT ROWID" : ""));
    db.exec("CREATE INDEX usage_by_update ON usage_counter(environment, updated_at DESC)");
    if (layout === "two-index")
      db.exec("CREATE INDEX usage_by_window ON usage_counter(environment, window_start)");
    const insertMs = medianMs(() => {
      db.run(seed, [start, timestamp]);
    }, 1);
    db.exec("ANALYZE");
    const query = db.query(`SELECT subscription_id,scope_kind,scope_id,period_sec,window_start,count
      FROM usage_counter WHERE environment='dev' AND round(unixepoch(window_start,'subsec')*1000)+period_sec*1000>?
      ORDER BY updated_at DESC LIMIT 200001`);
    const scanMs = medianMs(() => {
      let count = 0;
      for (const _ of query.iterate(now)) count++;
      if (count !== 135000) throw Error("missing counters");
    });
    const pages = db
      .query<{ mib: number }, []>(
        `SELECT round(
      (SELECT page_count FROM pragma_page_count)*(SELECT page_size FROM pragma_page_size)/1048576.0,2
    ) mib`,
      )
      .get()!;
    return { layout, MiB: pages.mib, insertMs, scanMs };
  } finally {
    db.close();
  }
}

const db = openDb(":memory:");
try {
  const { sql } = db
    .query<{ sql: string }, []>("SELECT sql FROM sqlite_schema WHERE name='usage_counter'")
    .get()!;
  const layouts = ["two-index", "one-index", "without-rowid"] as const;
  console.table(layouts.map((layout) => measureLayout(sql, layout)));

  db.run(seed, [start, timestamp]);
  const service = new QuotaService(db, 200000, () => now);
  const batch: QuotaDelta[] = Array.from({ length: 1000 }, (_, i) => ({
    subscriptionId: "sub_" + String(Math.floor((i + 1) / 3)).padStart(10, "0"),
    scopeKind: "operation",
    scopeId: "res_" + String(Math.floor((i + 1) / 9)).padStart(10, "0") + ":op" + ((i + 1) % 3),
    periodSec: 86400,
    windowStart: start,
    count: 1,
  }));
  let held: string | undefined;
  const changedMs = medianMs(() => {
    service.accept("dev", batch);
    const poll = service.pollTotals("dev", true, held);
    if (!poll.quotaGzip || poll.quotaIncomplete || !poll.quotaSnapshot || poll.quotaSnapshot === held)
      throw Error("missing updated quota snapshot");
    held = poll.quotaSnapshot;
  });
  const heldMs = medianMs(() => {
    for (let i = 0; i < 1000; i++) {
      const poll = service.pollTotals("dev", true, held);
      if (poll.quotaGzip || poll.quotaSnapshot !== held) throw Error("receipt mismatch");
    }
  });
  console.log("Quota median milliseconds", { changedMs, perThousandUnchangedMs: heldMs });

  db.exec(`INSERT INTO application(id,name) VALUES('own','Owner');
    WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM seq WHERE i<15000)
    INSERT INTO resource(id,kind,name,application_id,created_at,updated_at)
    SELECT 'res_'||printf('%010d',i),'rest','API '||i,'own','then','then' FROM seq;
    INSERT INTO resource_search_key(resource_id) SELECT id FROM resource;
    INSERT INTO resource_fts(rowid,resource_id,tags,operations)
    SELECT docid,resource_id,'legacy','op1 op2 op3' FROM resource_search_key;
    ANALYZE`);
  const ids = JSON.stringify(
    db
      .query<{ id: string }, []>("SELECT id FROM resource ORDER BY id LIMIT 50")
      .all()
      .map((r) => r.id),
  );
  for (const q of [
    "SELECT resource_id,tags FROM resource_fts WHERE resource_id IN (SELECT value FROM json_each(?))",
    `SELECT k.resource_id, f.tags FROM resource_search_key k CROSS JOIN resource_fts f
      ON f.rowid=k.docid WHERE k.resource_id IN (SELECT value FROM json_each(?))`,
  ]) {
    const query = db.query(q);
    const ms = medianMs(() => {
      if (query.all(ids).length !== 50) throw Error("missing tags");
    }, 11);
    const plan = db
      .query<{ detail: string }, [string]>("EXPLAIN QUERY PLAN " + q)
      .all(ids)
      .map((x) => x.detail);
    console.log("Tags for 50 resources, median milliseconds", ms, plan);
  }
} finally {
  db.close();
}
