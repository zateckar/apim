import { afterEach, beforeEach, expect, test } from "bun:test";
import { openDb, type DB } from "../control-plane/src/db.ts";
import { QuotaService } from "../control-plane/src/quota.ts";
import { sha256Hex } from "../shared/canonical.ts";
import { windowStart, type QuotaAggregate } from "../shared/quota.ts";

let db: DB;
let now: number;
let service: QuotaService;
const key = (id: string, count = 1): QuotaAggregate => ({
  subscriptionId: id,
  scopeKind: "operation",
  scopeId: "api:op",
  periodSec: 3600,
  windowStart: windowStart(3600, now),
  count,
});
const poll = (held?: string, patches = true) => service.pollTotals("dev", true, held, patches);
function decode(result: ReturnType<typeof poll>, base: string) {
  expect(result.quotaIncomplete).toBeUndefined();
  expect(result.quotaGzip).toBeUndefined();
  expect(result.quotaAggregates).toBeUndefined();
  const patch = result.quotaPatch!;
  expect(patch.base).toBe(base);
  const bytes = Buffer.from(Bun.gunzipSync(Buffer.from(patch.gzip, "base64")));
  expect(patch.checksum).toBe(
    sha256Hex(Buffer.concat([Buffer.from(base + "\n" + result.quotaSnapshot + "\n"), bytes])),
  );
  return JSON.parse(bytes.toString()) as QuotaAggregate[];
}

beforeEach(() => {
  now = Date.parse("2026-01-01T10:01:00Z");
  db = openDb(":memory:");
  db.run(
    `WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM seq WHERE i<600)
    INSERT INTO usage_counter SELECT 's'||i,'dev','operation','api:op',3600,?,9,? FROM seq`,
    [windowStart(3600, now), new Date(now).toISOString()],
  );
  service = new QuotaService(db, 601, () => now);
});
afterEach(() => db.close());

test("a missed response and replay keep absolute counts across the inbox and consolidation", () => {
  const base = poll().quotaSnapshot!;
  const report = { instanceId: "gateway", runId: "started", seq: 1 };
  const first = [key("s1"), key("s1", 2), key("new")];
  expect(service.accept("dev", first, report)).toBe(1);
  const changed = poll(base);
  expect(decode(changed, base)).toEqual([key("s1", 12), key("new")]);
  expect(service.accept("dev", first, report)).toBe(1);
  expect(poll(base)).toEqual(changed);
  const next = changed.quotaSnapshot!;
  service.accept("dev", [key("s1", 4), key("new")], { ...report, seq: 2 });
  db.exec(
    "CREATE TRIGGER reject_update BEFORE UPDATE ON usage_counter BEGIN SELECT RAISE(ABORT,'full'); END",
  );
  expect(() => service.flush()).toThrow("full");
  expect(decode(poll(next), next)).toEqual([key("s1", 16), key("new", 2)]);
  db.exec("DROP TRIGGER reject_update");
  expect(service.flush()).toBe(2);
  service.accept("dev", [key("s1")], { ...report, seq: 3 });
  const catchup = poll(base);
  expect(decode(catchup, base)).toEqual([
    key("s1", 12),
    key("new"),
    key("s1", 16),
    key("new", 2),
    key("s1", 17),
  ]);
  expect(poll(catchup.quotaSnapshot)).toEqual({ quotaSnapshot: catchup.quotaSnapshot });
  const restarted = new QuotaService(db, 601, () => now);
  expect(restarted.pollTotals("dev", true, base, true).quotaGzip).toBeTruthy();
  expect(restarted.aggregatesFor("dev").find((r) => r.subscriptionId === "s1")).toEqual(key("s1", 17));
});

test("a new or gzip-only peer can obtain a full baseline without stranding current replicas", () => {
  const base = poll().quotaSnapshot!;
  service.accept("dev", [key("s1")]);
  const next = poll(base).quotaSnapshot!;
  const legacy = poll(base, false);
  expect(legacy.quotaGzip).toBeTruthy();
  expect(legacy.quotaPatch).toBeUndefined();
  expect(poll()).toEqual(legacy);
  expect(decode(poll(next), next)).toEqual([]);
  expect(decode(poll(base), base)).toEqual([key("s1", 10)]);
  expect(service.pollTotals("test", true, base, true)).toEqual({});
  service.accept("dev", [key("s2")]);
  expect(decode(poll(next), next)).toEqual([key("s2", 10)]);
  expect(service.pollTotals("dev", false, base, true).quotaAggregates).toHaveLength(600);
});

test("reject a small patch when the reconstructed snapshot exceeds the entry limit", () => {
  const base = poll().quotaSnapshot!;
  service.accept("dev", [key("new")]);
  const first = poll(base);
  expect(decode(first, base)).toEqual([key("new")]);
  service.accept("dev", [key("extra")]);
  expect(poll(first.quotaSnapshot)).toEqual({ quotaIncomplete: true });
});

test("a new shorter window bounds reuse, even across a flush and clock reversal", () => {
  const base = poll().quotaSnapshot!;
  const short = { ...key("short"), periodSec: 60, windowStart: windowStart(60, now) };
  service.accept("dev", [short]);
  service.flush();
  const next = poll(base);
  expect(decode(next, base)).toEqual([short]);
  now += 60000;
  expect(poll(next.quotaSnapshot).quotaGzip).toBeTruthy();
  now -= 60000;
  expect(poll(base).quotaGzip).toBeTruthy();
  now += 3600000;
  expect(poll(base)).toEqual({});
});

test("a clock reversal after an unchanged receipt requires a new baseline", () => {
  const base = poll().quotaSnapshot!;
  now += 1000;
  expect(poll(base)).toEqual({ quotaSnapshot: base });
  now -= 500;
  expect(poll(base).quotaGzip).toBeTruthy();
});

test("journal eviction requires a full baseline while a recent peer can still catch up", () => {
  const base = poll().quotaSnapshot!;
  let latest = base;
  for (let turn = 0; turn < 33; turn++) {
    service.accept("dev", [key("s1")]);
    const step = poll(latest);
    expect(decode(step, latest)).toEqual([key("s1", 10 + turn)]);
    latest = step.quotaSnapshot!;
  }
  expect(poll(base).quotaGzip).toBeTruthy();
  expect(decode(poll(latest), latest)).toEqual([]);
});

test("a patch exceeding four MiB falls back without cutting off an entry", () => {
  const base = poll().quotaSnapshot!;
  service.accept("dev", [{ ...key("new"), scopeId: "x".repeat(4 * 1024 * 1024) }]);
  const response = poll(base);
  expect(response.quotaGzip).toBeTruthy();
  expect(response.quotaPatch).toBeUndefined();
  expect(
    JSON.parse(Buffer.from(Bun.gunzipSync(Buffer.from(response.quotaGzip!, "base64"))).toString()),
  ).toHaveLength(601);
});

test("a single decimal digit cannot push a full logical snapshot past 64 MiB", () => {
  // The repeated control character is escaped to six bytes on the wire.
  db.run("DELETE FROM usage_counter");
  const count = 1024;
  const row = key("s0000", 9);
  const bytes = Buffer.byteLength(JSON.stringify(row)) + 1;
  const room = 64 * 1024 * 1024 - 1 - count * bytes;
  const perRow = Math.floor(room / count);
  const padding = "\u0001".repeat(Math.floor(perRow / 6)) + "x".repeat(perRow % 6);
  db.run(
    `WITH RECURSIVE seq(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM seq WHERE i<1023)
    INSERT INTO usage_counter SELECT 's'||printf('%04d',i),'dev','operation',
    ? || CASE WHEN i=0 THEN ? ELSE '' END,3600,?,9,? FROM seq`,
    [row.scopeId + padding, "y".repeat(room % count), row.windowStart, new Date(now).toISOString()],
  );
  service = new QuotaService(db, 200000, () => now);
  const base = poll();
  expect(base.quotaGzip).toBeTruthy();
  service.accept("dev", [{ ...key("s0001"), scopeId: row.scopeId + padding }]);
  expect(poll(base.quotaSnapshot)).toEqual({ quotaIncomplete: true });
}, 30000);
