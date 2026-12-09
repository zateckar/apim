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
 * Dropped, not ported: "a lost report under-counts". Rust restores the deltas of a refused poll
 * (`subscription_limits.rs` refused_poll_restores_its_deltas_for_the_next_poll), so the case no longer
 * happens; a delta that is handed over is not sent again, which the Rust test checks.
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

  test("the payload is bounded in both directions, and the truncation is counted", () => {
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
    expect(service.stats().pending).toBe(2);
    // Silent truncation would read as "that traffic did not happen".
    expect(service.stats().droppedDeltas).toBe(2);
  });
});

// --------------------------------------------------------------------------- what the gateway reports

/** Replays a poll the Rust gateway recorded, with its delta windows moved to the current window. */
async function replay(name: string) {
  const body = JSON.parse(await Bun.file(new URL(`${name}.json`, FIXTURE_DIR)).text());
  for (const delta of body.quota?.deltas ?? []) {
    delta.windowStart = windowStart(RECORDED_DELTA_PERIOD_SEC);
  }
  const { response, payload } = await poll(cp, { rawBody: JSON.stringify(body) });
  expect(response.status).toBe(200);
  return payload!;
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
    await replay("quota_report_shared_a");
    await replay("quota_report_shared_b");
    cp.app.quota.flush();
    const { payload } = await poll(cp);
    expect(payload!.quotaAggregates).toHaveLength(1);
    expect(payload!.quotaAggregates![0]!.count).toBe(4);
  });
});
