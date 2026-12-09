import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { MAX_POOL_SIZE } from "../shared/backend.ts";
import { makeCp, poll, publishApi, startBackend, type TestCp } from "./helpers.ts";
import { FIXTURE_ORIGIN, Normaliser, writeFixture } from "./fixtures.ts";

/**
 * Goal 7 (plan section 8): several backends per API, a load-balancing rule, and a circuit breaker
 * per instance per backend.
 *
 * What a gateway does with a pool (rotation, failover, retries to the next backend, the breaker
 * opening and skipping an origin, pool-open 503s, the 4xx rule, the whole-request timeout budget)
 * is in `data-plane-rust/src/tests/backends.rs`, which loads the fixtures written at the bottom of
 * this file. What stays here is what the control plane decides about a pool when it is written.
 *
 * Dropped with the Bun gateway: the selection-order and CircuitBreaker unit tests. Those tested
 * `shared/backend.ts`, which the Rust gateway replaces; `origin_pool.rs` tests the same rules.
 */

const SPEC = {
  openapi: "3.0.0",
  info: { title: "echo", version: "1.0.0" },
  paths: { "/ping": { get: { operationId: "ping", responses: { "200": { description: "ok" } } } } },
};

const ORIGIN_A = `${FIXTURE_ORIGIN}/a`;
const ORIGIN_B = `${FIXTURE_ORIGIN}/b`;
const KEY = { "auth.subscriptionKey": { in: "header", name: "X-Api-Key" }, rewrite: { stripBasePath: true } };
const BREAKER = { failures: 2, windowSec: 60, openSec: 30, halfOpenProbes: 1 };

/** Every pool a gateway test needs. Each one is named for the test that uses it. */
const POOLS: Array<{
  name: string;
  pool: string[];
  rule: "round-robin" | "failover";
  policy: Record<string, unknown>;
}> = [
  { name: "pool-rr", pool: [ORIGIN_A, ORIGIN_B], rule: "round-robin", policy: {} },
  { name: "pool-failover", pool: [ORIGIN_A, ORIGIN_B], rule: "failover", policy: {} },
  {
    name: "pool-retry",
    pool: [ORIGIN_A, ORIGIN_B],
    rule: "failover",
    policy: { retries: { attempts: 2, on: ["503"], idempotentOnly: true } },
  },
  {
    name: "pool-breaker",
    pool: [ORIGIN_A, ORIGIN_B],
    rule: "failover",
    policy: { retries: { attempts: 2, on: ["503"], idempotentOnly: true }, circuitBreaker: BREAKER },
  },
  {
    name: "pool-open",
    pool: [ORIGIN_A, ORIGIN_B],
    rule: "failover",
    policy: {
      retries: { attempts: 2, on: ["503"], idempotentOnly: true },
      circuitBreaker: { failures: 1, windowSec: 60, openSec: 30, halfOpenProbes: 1 },
    },
  },
  {
    name: "pool-4xx",
    pool: [ORIGIN_A],
    rule: "failover",
    policy: { retries: { attempts: 1, on: ["502", "503", "504"], idempotentOnly: true }, circuitBreaker: BREAKER },
  },
  {
    name: "pool-instance",
    pool: [ORIGIN_A],
    rule: "failover",
    policy: {
      retries: { attempts: 1, on: ["503"], idempotentOnly: true },
      circuitBreaker: { failures: 1, windowSec: 60, openSec: 30, halfOpenProbes: 1 },
    },
  },
  {
    name: "pool-timeout",
    pool: [ORIGIN_A, ORIGIN_B],
    rule: "failover",
    policy: { timeoutMs: 250, retries: { attempts: 3, on: ["timeout"], idempotentOnly: true } },
  },
  { name: "solo", pool: [ORIGIN_A], rule: "failover", policy: {} },
];

let cp: TestCp;

beforeEach(() => {
  cp = makeCp();
});
afterEach(() => {
  cp.close();
});

// --------------------------------------------------------------------------- binding a pool

describe("binding a pool", () => {
  test("a v2 single-URL row still reads, as a failover pool of one", async () => {
    const backend = startBackend();
    try {
      const api = await publishApi(cp, { backendUrl: backend.url, spec: SPEC });
      // A row written by v2, in the database as v2 left it. The migration is at read time, so an
      // environment that has not been touched since the upgrade keeps serving without a data
      // migration — and the first v3 write stores the new shape.
      cp.app.db.run("UPDATE binding SET backend_json = ? WHERE resource_id = ?", [
        JSON.stringify({ urls: [backend.url] }),
        api.resourceId,
      ]);

      const { config } = await poll(cp);
      expect(config!.routes[0]!.backend.pool).toEqual([{ url: backend.url }]);
      expect(config!.routes[0]!.backend.rule).toBe("failover");
    } finally {
      backend.stop();
    }
  });

  test("`urls` on the write path means an ordered failover pool", async () => {
    const backend = startBackend();
    try {
      const api = await publishApi(cp, { backendUrl: backend.url, spec: SPEC });
      const read = await (
        await cp.call("GET", `/api/resources/${api.resourceId}/binding?environment=dev`, {
          cookie: api.pavel,
        })
      ).json();
      expect(read.backend).toEqual({ pool: [{ url: backend.url }], rule: "failover" });
    } finally {
      backend.stop();
    }
  });

  test("every URL in a pool passes the egress check", async () => {
    const backend = startBackend();
    try {
      const api = await publishApi(cp, { backendUrl: backend.url, spec: SPEC });
      const refused = await cp.call("PUT", `/api/resources/${api.resourceId}/binding`, {
        cookie: api.pavel,
        body: {
          environment: "dev",
          // The first is fine; the second is not. A pool is as safe as its least-checked member.
          pool: [{ url: backend.url }, { url: "http://169.254.169.254/latest/meta-data" }],
        },
      });
      expect(refused.status).toBe(400);
      expect((await refused.json()).detail.length).toBeGreaterThan(0);
    } finally {
      backend.stop();
    }
  });

  test("the pool is bounded, duplicates are refused, and weights need round robin", async () => {
    const backend = startBackend();
    try {
      const api = await publishApi(cp, { backendUrl: backend.url, spec: SPEC });
      const put = (body: unknown) =>
        cp.call("PUT", `/api/resources/${api.resourceId}/binding`, { cookie: api.pavel, body });

      const tooMany = await put({
        environment: "dev",
        pool: Array.from({ length: MAX_POOL_SIZE + 1 }, (_, i) => ({ url: `${backend.url}/${i}` })),
      });
      expect(tooMany.status).toBe(400);
      expect((await tooMany.json()).detail).toContain(String(MAX_POOL_SIZE));

      const duplicate = await put({
        environment: "dev",
        pool: [{ url: backend.url }, { url: backend.url }],
      });
      expect(duplicate.status).toBe(400);
      expect((await duplicate.json()).detail).toContain("twice");

      // A weight under failover would be silently ignored, which is worse than being refused.
      const ignoredWeight = await put({
        environment: "dev",
        rule: "failover",
        pool: [{ url: backend.url, weight: 3 }],
      });
      expect(ignoredWeight.status).toBe(400);
      expect((await ignoredWeight.json()).detail).toContain("round-robin");

      const ok = await put({
        environment: "dev",
        rule: "round-robin",
        pool: [{ url: backend.url, weight: 3 }],
      });
      expect(ok.status).toBe(200);
      expect((await ok.json()).backend).toEqual({
        pool: [{ url: backend.url, weight: 3 }],
        rule: "round-robin",
      });
    } finally {
      backend.stop();
    }
  });
});

// ------------------------------------------------------- the fixtures the Rust gateway loads

describe("the fixtures the Rust gateway loads", () => {
  test("backends.json is what this control plane produces", async () => {
    const plane = makeCp();
    try {
      const norm = new Normaliser();
      const apis: Record<string, Awaited<ReturnType<typeof publishApi>>> = {};
      for (const entry of POOLS) {
        apis[entry.name] = await publishApi(plane, {
          backendUrl: entry.pool[0]!,
          name: entry.name,
          basePath: `/${entry.name}`,
          spec: SPEC,
          policy: { ...KEY, ...entry.policy },
        });
        const written = await plane.call("PUT", `/api/resources/${apis[entry.name]!.resourceId}/binding`, {
          cookie: apis[entry.name]!.pavel,
          body: {
            environment: "dev",
            pool: entry.pool.map((url) => ({ url })),
            rule: entry.rule,
          },
        });
        expect(written.status).toBe(200);
        norm.key(apis[entry.name]!.key!, `sk_dev_fixture_${entry.name}`);
      }
      const { config } = await poll(plane);
      await writeFixture("backends", norm.document(config as unknown as Record<string, unknown>));
    } finally {
      plane.close();
    }
  });
});
