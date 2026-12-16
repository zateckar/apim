import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { QuotaService } from "../control-plane/src/quota.ts";
import { pruneOldRows } from "../control-plane/src/telemetry.ts";
import { windowStart } from "../shared/quota.ts";
import { makeCp, poll, publishApi, type TestCp } from "./helpers.ts";
import { FIXTURE_DIR, FIXTURE_ORIGIN, Normaliser, writeFixture } from "./fixtures.ts";

/**
 * Design section 5.7: quota is fleet-wide, and that is the whole reason it exists separately from
 * rate limiting.
 *
 * A per-instance monthly quota is not a quota — 100,000 calls times six instances is 600,000, and a
 * consumer told they have 100,000 would be wrong by a factor of the fleet size. So each instance
 * counts locally, reports its delta on the poll that already exists, and receives the fleet's total
 * back. Enforcement is `aggregate_at_last_poll + own_delta_since >= calls`.
 *
 * This file is the control plane's half. The gateway's half — the windows, the counter, the 403 and
 * the two-instance exchange — is in `data-plane-rust/src/tests/quota.rs`, which loads the document
 * written here (`testdata/quota.json`) and records the reports it sends (`testdata/quota_report_*.json`)
 * for the replays below.
 *
 * A report carries a sequence, and the control plane counts each `(instance, runId, seq)` once and
 * acknowledges it on every answer (review 2026-12-11 §Q3). A report whose answer was lost is sent again
 * unchanged, so a retransmission must neither be counted twice nor be left unacknowledged.
 */

const SPEC = {
  openapi: "3.0.0",
  info: { title: "meter", version: "1.0.0" },
  paths: { "/tick": { get: { operationId: "tick", responses: { "200": { description: "ok" } } } } },
};

const KEY = {
  "auth.subscriptionKey": { in: "header", name: "X-Api-Key" },
  rewrite: { stripBasePath: true },
};

/** A recorded delta's window is moved to the current one before replay: the control plane reports only
 *  live windows, so a recorded (epoch) window would never come back as an aggregate. */
const RECORDED_DELTA_PERIOD_SEC = 3600;

let cp: TestCp;

beforeEach(() => {
  cp = makeCp();
});
afterEach(() => {
  cp.close();
});

// --------------------------------------------------------------------------- the document

describe("the document the Rust gateway loads", () => {
  test("quota: a route with emitted headers, a route shared by two instances, and a product scope", async () => {
    const meter = await publishApi(cp, {
      backendUrl: FIXTURE_ORIGIN,
      name: "meter",
      basePath: "/meter",
      spec: SPEC,
      policy: {
        ...KEY,
        quota: { calls: 3, periodSec: 3600, per: "fleet", by: "subscription", scope: "route", emitHeaders: true },
      },
    });
    const shared = await publishApi(cp, {
      backendUrl: FIXTURE_ORIGIN,
      name: "shared",
      basePath: "/shared",
      spec: SPEC,
      policy: {
        ...KEY,
        quota: { calls: 4, periodSec: 3600, per: "fleet", by: "subscription", scope: "route" },
      },
    });
    const pool = await publishApi(cp, {
      backendUrl: FIXTURE_ORIGIN,
      name: "pool",
      basePath: "/pool",
      spec: SPEC,
      policy: {
        ...KEY,
        quota: { calls: 2, periodSec: 3600, per: "fleet", by: "subscription", scope: "product" },
      },
    });

    const norm = new Normaliser();
    norm.key(meter.key!, "sk_dev_fixture_meter");
    norm.key(shared.key!, "sk_dev_fixture_shared");
    norm.key(pool.key!, "sk_dev_fixture_pool");
    const { config } = await poll(cp);
    await writeFixture("quota", norm.document(config as unknown as Record<string, unknown>), "test/quota.test.ts");
  });
});

// --------------------------------------------------------------------------- the control plane's aggregate

describe("the control-plane aggregate", () => {
  test("deltas from several instances add up, and the total comes back", () => {
    const service = new QuotaService(cp.app.db);
    const key = {
      subscriptionId: "sub_1",
      scopeKind: "route" as const,
      scopeId: "res_1",
      periodSec: 3600,
      windowStart: windowStart(3600),
    };

    service.accept("dev", [{ ...key, count: 4 }]);
    service.accept("dev", [{ ...key, count: 7 }]);
    // Pending counts before it is flushed: an instance must never be told a smaller number than it
    // just reported.
    expect(service.aggregatesFor("dev")[0]!.count).toBe(11);

    expect(service.flush()).toBe(1);
    const afterFlush = service.aggregatesFor("dev");
    expect(afterFlush).toHaveLength(1);
    expect(afterFlush[0]!.count).toBe(11);

    // A second flush cycle adds rather than replaces.
    service.accept("dev", [{ ...key, count: 2 }]);
    service.flush();
    expect(service.aggregatesFor("dev")[0]!.count).toBe(13);
  });

  test("a failed usage transaction keeps the acknowledged batch until a successful retry", () => {
    const q = cp.app.quota;
    const delta = { subscriptionId: "sub", scopeKind: "route" as const, scopeId: "res",
      periodSec: 3600, windowStart: windowStart(3600), count: 7 };
    const report = { instanceId: "replica", runId: "run", seq: 1 };
    q.accept("dev", [delta], report);
    cp.app.db.exec("CREATE TEMP TRIGGER fail_usage BEFORE INSERT ON usage_counter BEGIN SELECT RAISE(ABORT,'busy'); END");
    expect(() => q.flush()).toThrow("busy");
    cp.app.db.exec("DROP TRIGGER fail_usage");
    q.accept("dev", [delta], report);
    q.accept("dev", [{ ...delta, count: 2 }], { ...report, seq: 2 });
    expect(q.flush()).toBe(1);
    expect(q.aggregatesFor("dev")[0]!.count).toBe(9);
  });

  test("environments do not see each other's counts", () => {
    const service = new QuotaService(cp.app.db);
    const key = {
      subscriptionId: "sub_1",
      scopeKind: "route" as const,
      scopeId: "res_1",
      periodSec: 3600,
      windowStart: windowStart(3600),
    };
    service.accept("dev", [{ ...key, count: 5 }]);
    service.accept("prod", [{ ...key, count: 90 }]);
    service.flush();

    expect(service.aggregatesFor("dev")[0]!.count).toBe(5);
    expect(service.aggregatesFor("prod")[0]!.count).toBe(90);
  });

  test("a closed window is not reported back, and is swept", () => {
    let now = Date.parse("2026-09-02T12:30:00Z");
    const service = new QuotaService(cp.app.db, 2000, () => now);
    service.accept("dev", [
      {
        subscriptionId: "sub_1",
        scopeKind: "route" as const,
        scopeId: "res_1",
        periodSec: 3600,
        windowStart: windowStart(3600, now),
        count: 3,
      },
    ]);
    service.flush();
    expect(service.aggregatesFor("dev")).toHaveLength(1);

    now += 3 * 3_600_000;
    // Nothing can be counted against a window that closed, so sending it would only cost bytes.
    expect(service.aggregatesFor("dev")).toHaveLength(0);
    expect(service.sweep()).toBe(1);
  });

  test("the retention job sweeps closed windows, and never one still open however old its last write", () => {
    const now = Date.now();
    const insert = (scopeId: string, periodSec: number, windowStartIso: string, updatedMsAgo: number) =>
      cp.app.db.run(
        `INSERT INTO usage_counter
           (subscription_id, environment, scope_kind, scope_id, period_sec, window_start, count, updated_at)
         VALUES ('sub_1', 'dev', 'route', ?, ?, ?, 1, ?)`,
        [scopeId, periodSec, windowStartIso, new Date(now - updatedMsAgo).toISOString()],
      );
    // An hourly window that closed two hours ago, last written as it closed.
    insert("closed", 3600, new Date(now - 3 * 3_600_000).toISOString(), 2 * 3_600_000);
    // A monthly window opened ten days ago and last written a week ago: idle, not closed.
    insert("open", 30 * 86_400, new Date(now - 10 * 86_400_000).toISOString(), 7 * 86_400_000);
    // Closed, but written within the hour: an instance whose clock is behind may still add to it.
    insert("recent", 60, new Date(now - 2 * 3_600_000).toISOString(), 60_000);
    // Not a date, so never live.
    insert("garbage", 3600, "not-a-date", 2 * 3_600_000);

    expect(pruneOldRows(cp.app)).toContain("2 closed quota windows");
    const left = cp.app.db
      .query<{ scope_id: string }, []>("SELECT scope_id FROM usage_counter ORDER BY scope_id")
      .all()
      .map((row) => row.scope_id);
    expect(left).toEqual(["open", "recent"]);
  });

  test("an oversized batch is retained and incomplete aggregate delivery is explicit", () => {
    const service = new QuotaService(cp.app.db, 2);
    const deltas = [1, 2, 3, 4].map((n) => ({
      subscriptionId: `sub_${n}`,
      scopeKind: "route" as const,
      scopeId: "res_1",
      periodSec: 3600,
      windowStart: windowStart(3600),
      count: 1,
    }));
    service.accept("dev", deltas);
    expect(service.stats().pending).toBe(4);
    expect(service.aggregatesFor("dev")).toHaveLength(2);
    expect(service.incomplete).toBe(true);
    expect(service.flush()).toBe(4);
  });
});

// --------------------------------------------------------------------------- what the gateway reports

/**
 * Replays a poll the Rust gateway recorded, with its delta windows moved to the current window.
 * `seq` and `runId` override the recorded report's, to replay a retransmission or a restart.
 */
async function replay(
  name: string,
  options: { token?: string; seq?: number | null; runId?: string } = {},
) {
  const body = JSON.parse(await Bun.file(new URL(`${name}.json`, FIXTURE_DIR)).text());
  for (const delta of body.quota?.deltas ?? []) {
    delta.windowStart = windowStart(RECORDED_DELTA_PERIOD_SEC);
  }
  if (options.seq === null) delete body.quota.seq;
  else if (options.seq !== undefined) body.quota.seq = options.seq;
  if (options.runId !== undefined) body.instance.runId = options.runId;
  const { response, payload } = await poll(cp, {
    rawBody: JSON.stringify(body),
    ...(options.token ? { token: options.token } : {}),
  });
  expect(response.status).toBe(200);
  return payload!;
}

/** A second gateway replica in DEV, minted the way the fleet screen mints one. */
async function mintReplica(name: string): Promise<string> {
  const alice = await cp.login("alice");
  const minted = await (
    await cp.call("POST", "/api/targets/dev/instances", { cookie: alice, body: { name } })
  ).json();
  return minted.token as string;
}

describe("what the Rust gateway reports, as the control plane stores it", () => {
  test("deltas ride the poll, are stored, and the aggregate comes back on the reply", async () => {
    await replay("quota_report_deltas");
    cp.app.quota.flush();
    const stored = cp.app.db
      .query<{ count: number; scope_kind: string }, []>("SELECT count, scope_kind FROM usage_counter")
      .get();
    expect(stored!.count).toBe(3);
    expect(stored!.scope_kind).toBe("route");

    // A poll that reports nothing still gets the fleet's count back.
    const { payload } = await poll(cp);
    expect(payload!.quotaAggregates![0]!.count).toBe(3);
  });

  test("two instances' reports sum into one aggregate, which both are told", async () => {
    const second = await mintReplica("quota-b");
    const first = await replay("quota_report_shared_a");
    const other = await replay("quota_report_shared_b", { token: second });
    expect(first.quotaAck).toBe(1);
    expect(other.quotaAck).toBe(1);
    cp.app.quota.flush();
    const { payload } = await poll(cp);
    expect(payload!.quotaAggregates).toHaveLength(1);
    expect(payload!.quotaAggregates![0]!.count).toBe(4);
  });
});

describe("a report the gateway sends again (review 2026-12-11 §Q3)", () => {
  test("a retransmission is acknowledged and counted once", async () => {
    const first = await replay("quota_report_deltas");
    expect(first.quotaAck).toBe(1);
    // The gateway's answer was lost, so it sends the same report again, unchanged.
    const again = await replay("quota_report_deltas");
    expect(again.quotaAck).toBe(1);
    cp.app.quota.flush();
    const stored = cp.app.db.query<{ count: number }, []>("SELECT count FROM usage_counter").get();
    expect(stored!.count).toBe(3);
  });

  test("the next sequence counts again, and an older one is acknowledged without counting", async () => {
    await replay("quota_report_deltas", { seq: 2 });
    const older = await replay("quota_report_deltas", { seq: 1 });
    expect(older.quotaAck).toBe(1);
    cp.app.quota.flush();
    const stored = cp.app.db.query<{ count: number }, []>("SELECT count FROM usage_counter").get();
    expect(stored!.count).toBe(3);
  });

  test("a new run of the same replica starts its own numbering", async () => {
    await replay("quota_report_deltas");
    const restarted = await replay("quota_report_deltas", { runId: "run-after-restart" });
    expect(restarted.quotaAck).toBe(1);
    // Late retransmissions must not replace either process's watermark.
    expect((await replay("quota_report_deltas")).quotaAck).toBe(1);
    expect((await replay("quota_report_deltas", { runId: "run-after-restart" })).quotaAck).toBe(1);
    cp.app.quota.flush();
    const stored = cp.app.db.query<{ count: number }, []>("SELECT count FROM usage_counter").get();
    expect(stored!.count).toBe(6);
  });

  test("an older gateway, which sends no sequence, is counted as it always was and gets no acknowledgement", async () => {
    const legacy = await replay("quota_report_deltas", { seq: null });
    expect(legacy.quotaAck).toBeUndefined();
    await replay("quota_report_deltas", { seq: null });
    cp.app.quota.flush();
    const stored = cp.app.db.query<{ count: number }, []>("SELECT count FROM usage_counter").get();
    expect(stored!.count).toBe(6);
  });

  test("a sequence that is not a positive integer is refused before anything is counted", async () => {
    const body = JSON.parse(await Bun.file(new URL("quota_report_deltas.json", FIXTURE_DIR)).text());
    body.quota.seq = 0;
    const { response } = await poll(cp, { rawBody: JSON.stringify(body) });
    expect(response.status).toBe(400);
    expect(cp.app.quota.stats().pending).toBe(0);
  });

  test("the service counts a (run, sequence) once and acknowledges every copy", () => {
    const now = Date.parse("2026-09-02T12:30:00Z");
    const service = new QuotaService(cp.app.db, 2000, () => now);
    const delta = {
      subscriptionId: "sub_1",
      scopeKind: "route" as const,
      scopeId: "res_1",
      periodSec: 3600,
      windowStart: windowStart(3600, now),
      count: 4,
    };
    const report = { instanceId: "gwi_1", runId: "run_a", seq: 1 };
    expect(service.accept("dev", [delta], report)).toBe(1);
    expect(service.accept("dev", [delta], report)).toBe(1);
    expect(service.aggregatesFor("dev")[0]!.count).toBe(4);
  });
});

describe("the bound: live windows first, and a pending delta is never a total (review 2026-12-11 §Q2)", () => {
  /** A stored window, written at `updatedMsAgo` before `now`. */
  const store = (
    cp: TestCp,
    now: number,
    row: { subscription: string; scope: string; periodSec: number; windowStart: string; count: number; updatedMsAgo: number },
  ) =>
    cp.app.db.run(
      `INSERT INTO usage_counter
         (subscription_id, environment, scope_kind, scope_id, period_sec, window_start, count, updated_at)
       VALUES (?, 'dev', 'route', ?, ?, ?, ?, ?)`,
      [
        row.subscription,
        row.scope,
        row.periodSec,
        row.windowStart,
        row.count,
        new Date(now - row.updatedMsAgo).toISOString(),
      ],
    );

  test("a live window is not pushed out of a one-entry bound by a closed one written later", () => {
    const now = Date.parse("2026-09-02T12:30:00Z");
    const hour = windowStart(3600, now);
    // The hourly window is live with 10; a minute window two hours old was written after it.
    store(cp, now, { subscription: "sub_1", scope: "res_1", periodSec: 3600, windowStart: hour, count: 10, updatedMsAgo: 60_000 });
    store(cp, now, {
      subscription: "sub_1",
      scope: "res_1",
      periodSec: 60,
      windowStart: windowStart(60, now - 2 * 3_600_000),
      count: 1,
      updatedMsAgo: 1_000,
    });
    const service = new QuotaService(cp.app.db, 1, () => now);
    service.accept("dev", [
      { subscriptionId: "sub_1", scopeKind: "route", scopeId: "res_1", periodSec: 3600, windowStart: hour, count: 1 },
    ]);

    // Ten stored plus the one pending: eleven, not the one the pending delta alone would say.
    expect(service.aggregatesFor("dev")).toEqual([
      { subscriptionId: "sub_1", scopeKind: "route", scopeId: "res_1", periodSec: 3600, windowStart: hour, count: 11 },
    ]);
  });

  test("a window closed half a second ago cannot occupy the last slot", () => {
    const now = Date.parse("2026-09-02T12:30:00.500Z");
    store(cp, now, { subscription: "live", scope: "r", periodSec: 3600, windowStart: windowStart(3600, now), count: 10, updatedMsAgo: 2000 });
    store(cp, now, { subscription: "closed", scope: "r", periodSec: 60, windowStart: windowStart(60, now - 60_000), count: 1, updatedMsAgo: 1000 });
    const service = new QuotaService(cp.app.db, 1, () => now);
    expect(service.aggregatesFor("dev").map((w) => w.subscriptionId)).toEqual(["live"]);
  });

  test("a pending delta is added to the stored count of its own window, whatever the bound left out", () => {
    const now = Date.parse("2026-09-02T12:30:00Z");
    const hour = windowStart(3600, now);
    // Another subscription's window was written more recently, and fills the one-entry bound.
    store(cp, now, { subscription: "sub_other", scope: "res_1", periodSec: 3600, windowStart: hour, count: 99, updatedMsAgo: 1_000 });
    store(cp, now, { subscription: "sub_1", scope: "res_1", periodSec: 3600, windowStart: hour, count: 5, updatedMsAgo: 60_000 });
    const service = new QuotaService(cp.app.db, 1, () => now);
    service.accept("dev", [
      { subscriptionId: "sub_1", scopeKind: "route", scopeId: "res_1", periodSec: 3600, windowStart: hour, count: 1 },
    ]);

    // This instance's own window is reported with its total; the window it has no traffic for is not.
    expect(service.aggregatesFor("dev")).toEqual([
      { subscriptionId: "sub_1", scopeKind: "route", scopeId: "res_1", periodSec: 3600, windowStart: hour, count: 6 },
    ]);
  });
});
