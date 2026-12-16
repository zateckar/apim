// Measure quota processing only. In-memory or disposable WAL SQLite includes sequenced report
// writes and periodic consolidation. Verify the wire result outside timed polls.
import { openDb } from "../control-plane/src/db.ts";
import { QuotaService } from "../control-plane/src/quota.ts";
import { windowStart, type QuotaDelta } from "../shared/quota.ts";
import { sha256Hex } from "../shared/canonical.ts";

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = Bun.argv.includes("--wal") ? mkdtempSync(join(tmpdir(), "apim-quota-probe-")) : null;
const db = openDb(dir ? join(dir, "usage.sqlite") : ":memory:");
const now = Date.now();
const start = windowStart(86400, now);
const patches = !Bun.argv.includes("full");
const clients = Array.from({ length: 4 }, () => ({
  held: undefined as string | undefined,
  totals: new Map<string, number>(),
}));
const samples: number[] = [];
let bytes = 0,
  full = 0,
  updates = 0;
try {
  db.run(
    `WITH RECURSIVE seq(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM seq WHERE i<134999)
    INSERT INTO usage_counter SELECT 'sub_'||printf('%010d',i/3),'dev','operation',
    'orders:op'||(i%3),86400,?,1,? FROM seq`,
    [start, new Date(now).toISOString()],
  );
  const service = new QuotaService(db, 200000, () => now);
  const expected = new Map<string, number>();
  for (let turn = 0; turn < 68; turn++) {
    const client = clients[turn % clients.length]!;
    const batch: QuotaDelta[] = Array.from({ length: turn < 4 || turn >= 64 ? 0 : 1000 }, (_, i) => {
      const id = ((turn - 4) * 500 + i) % 135000;
      const subscriptionId = "sub_" + String(Math.floor(id / 3)).padStart(10, "0");
      const scopeId = "orders:op" + (id % 3);
      const key = subscriptionId + scopeId;
      expected.set(key, (expected.get(key) ?? 1) + 1);
      return {
        subscriptionId,
        scopeKind: "operation",
        scopeId,
        periodSec: 86400,
        windowStart: start,
        count: 1,
      };
    });
    const t = performance.now();
    if (
      batch.length &&
      service.accept("dev", batch, { instanceId: String(turn % 4), runId: "traffic", seq: turn }) !== turn
    )
      throw Error("report was not acknowledged");
    const result = service.pollTotals("dev", true, client.held, patches);
    if (turn % 4 === 3) service.flush();
    const elapsed = performance.now() - t;
    if (batch.length) {
      samples.push(elapsed);
      bytes += Buffer.byteLength(JSON.stringify(result));
    }
    if (!result.quotaSnapshot || result.quotaIncomplete) throw Error("missing snapshot");
    const patch = result.quotaPatch;
    if (patch || result.quotaGzip) {
      const raw = Buffer.from(Bun.gunzipSync(Buffer.from(patch?.gzip ?? result.quotaGzip!, "base64")));
      if (patch) {
        if (
          patch.base !== client.held ||
          patch.checksum !==
            sha256Hex(Buffer.concat([Buffer.from(patch.base + "\n" + result.quotaSnapshot + "\n"), raw]))
        )
          throw Error("invalid patch");
        if (batch.length) updates++;
      } else {
        if (result.quotaSnapshot !== sha256Hex(raw)) throw Error("bad baseline");
        if (batch.length) full++;
        client.totals.clear();
      }
      for (const row of JSON.parse(raw.toString()))
        client.totals.set(row.subscriptionId + row.scopeId, row.count);
    }
    client.held = result.quotaSnapshot;
    if (client.totals.size !== 135000) throw Error("incomplete coverage");
    for (const [key, n] of expected)
      if (client.totals.get(key) !== n) throw Error("divergent count on turn " + turn);
  }
  samples.sort((a, b) => a - b);
  if (patches ? updates !== 60 : full !== 60) throw Error("unexpected quota encoding");
  const totals = db
    .query<{ n: number; count: number }, []>("SELECT count(*) n,sum(count) count FROM usage_counter")
    .get()!;
  if (totals.n !== 135000 || totals.count !== 195000) throw Error("incorrect consolidated sum");
  console.log({
    storage: dir ? "WAL" : "memory",
    patches,
    full,
    updates,
    bytes,
    medianMs: samples[30],
    p95Ms: samples[56],
    maxMs: samples.at(-1),
  });
} finally {
  db.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
}
