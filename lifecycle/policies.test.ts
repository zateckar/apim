/**
 * Backend pools and the policy vocabulary, through the management API and the Rust gateway.
 *
 * Three questions, in increasing breadth:
 *
 *  1. Does a pool spread, weigh and fail over the way its rule says?
 *  2. Does each policy unit have its effect on the wire? (Every unit that needs no external
 *     identity provider, Kafka cluster or stored credential; those are covered where their
 *     dependency is.)
 *  3. Is every pair of units the control plane accepts served in full by the gateway that ships?
 *     The control plane validates a policy document and the gateway compiles it; a document the
 *     first accepts and the second refuses is an API its owner believes is live and every caller
 *     gets a 503 from. This is the check that keeps the two from drifting.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { upstream } from "./harness.ts";
import {
  applied,
  bundle,
  type Key,
  op,
  publish,
  type RestApi,
  SAMPLE_OPENAPI,
  startWorld,
  subscribe,
  until,
  type World,
} from "./api.ts";

const SK = { in: "header", name: "X-Api-Key" };
const COUNTED = {
  type: "object",
  required: ["count"],
  properties: { count: { type: "integer" } },
};
const SPEC = SAMPLE_OPENAPI("matrix", {
  "/x": { get: op("getX") },
  "/slow": { get: op("getSlow") },
  "/counted": {
    get: op("getCounted", { responses: { "200": { description: "ok", content: { "application/json": { schema: COUNTED } } } } }),
  },
  "/bad": {
    get: op("getBad", { responses: { "200": { description: "ok", content: { "application/json": { schema: COUNTED } } } } }),
  },
  "/echo": {
    post: op("postEcho", { requestBody: { required: true, content: { "application/json": { schema: COUNTED } } } }),
  },
});

const UNSUPPORTED = /requires a different gateway/;

function origin(label: string, behaviour: { status?: number } = {}) {
  return upstream(async (request, recorded) => {
    if (behaviour.status) return new Response(`${label} failing`, { status: behaviour.status });
    const path = recorded.path;
    if (path.endsWith("/slow")) await Bun.sleep(1_500);
    if (path.endsWith("/bad")) return Response.json({ count: "not-a-number" }, { headers: { "x-served": label } });
    return Response.json(
      { count: 1, served: label, path, headers: recorded.headers },
      { headers: { "x-served": label } },
    );
  });
}

let world: World;
const a = origin("a");
const b = origin("b");
const c = origin("c");
const failing = origin("failing", { status: 503 });
// A port with nothing listening, for "connect" failures.
const dead = (() => {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const url = `http://127.0.0.1:${server.port}`;
  server.stop(true);
  return url;
})();

beforeAll(async () => {
  world = await startWorld({ replicas: { dev: 1 } });
});

afterAll(async () => {
  await world?.stop();
  for (const o of [a, b, c, failing]) o.stop();
});

const get = (api: RestApi, path: string, key: Key, headers: Record<string, string> = {}, init: RequestInit = {}) =>
  fetch(`${world.entry("dev")}${api.basePath}${path}`, { ...init, headers: { "x-api-key": key.primaryKey, ...headers } });

describe("backend pools", () => {
  const apis: Record<string, RestApi> = {};
  let key: Key;

  test("pools publish with each rule", async () => {
    const pools = {
      roundRobin: { pool: [{ url: a.url }, { url: b.url }, { url: c.url }], rule: "round-robin" as const },
      weighted: { pool: [{ url: a.url, weight: 1 }, { url: b.url, weight: 3 }], rule: "round-robin" as const },
      failoverDead: { pool: [{ url: dead }, { url: b.url }], rule: "failover" as const },
      failover503: { pool: [{ url: failing.url }, { url: c.url }], rule: "failover" as const },
    };
    for (const [name, binding] of Object.entries(pools)) {
      apis[name] = await publish(world, {
        name: `pool-${name.toLowerCase()}`,
        spec: SPEC,
        binding,
        product: false,
        policy: {
          "auth.subscriptionKey": SK,
          rewrite: { stripBasePath: true },
          retries: { attempts: 1, on: ["502", "503", "connect"] },
        },
      });
    }
    key = await subscribe(world, await bundle(world, "pools", Object.values(apis)));
    await applied(world);
    expect((await world.gateways.dev![0]!.health()).unsupportedRoutes).toBe(0);
  });

  const servedBy = async (api: RestApi, calls: number) => {
    const counts: Record<string, number> = {};
    for (let i = 0; i < calls; i++) {
      const response = await get(api, "/x", key);
      const label = `${response.status} ${response.headers.get("x-served")}`;
      counts[label] = (counts[label] ?? 0) + 1;
      await response.arrayBuffer();
    }
    return counts;
  };

  test("round-robin spreads across every member", async () => {
    const counts = await servedBy(apis.roundRobin!, 30);
    expect(counts["200 a"]).toBeGreaterThanOrEqual(8);
    expect(counts["200 b"]).toBeGreaterThanOrEqual(8);
    expect(counts["200 c"]).toBeGreaterThanOrEqual(8);
  });

  test("weights shift the share", async () => {
    const counts = await servedBy(apis.weighted!, 40);
    expect(counts["200 b"]!).toBeGreaterThan(counts["200 a"]! * 2);
  });

  test("failover moves past a member that refuses connections", async () => {
    expect(await servedBy(apis.failoverDead!, 5)).toEqual({ "200 b": 5 });
  });

  test("a retried 503 is served by the next member", async () => {
    expect(await servedBy(apis.failover503!, 5)).toEqual({ "200 c": 5 });
  });
});

describe("each policy unit has its effect", () => {
  const apis: Record<string, RestApi> = {};
  let key: Key;
  const units: Record<string, Record<string, unknown>> = {
    plain: {},
    headers: { "headers.request": { set: { "X-From-Gateway": "yes" } }, "headers.response": { set: { "X-Gateway": "yes" } } },
    noStrip: { rewrite: { stripBasePath: false } },
    ipDeny: { ipAllow: ["10.0.0.0/8"] },
    cors: { cors: { origins: ["https://app.example"] } },
    preconditions: { preconditions: [{ requireHeader: { name: "X-Tenant", present: true }, deny: { status: 403, reason: "tenant required" } }] },
    validate: { validate: { request: "blocking", response: "blocking" } },
    cache: { cache: { ttlSec: 60 } },
    rateLimit: { rateLimit: { calls: 2, periodSec: 60, per: "instance", by: "subscription", scope: "route" } },
    quota: { quota: { calls: 3, periodSec: 3600, per: "fleet", by: "subscription", scope: "route" } },
    timeout: { timeoutMs: 500 },
    concurrency: { concurrency: { maxInFlight: 1, per: "instance" } },
    problemJson: { errorFormat: { shape: "problem+json" } },
  };

  test("one API per unit publishes and is served in full", async () => {
    for (const [name, policy] of Object.entries(units)) {
      apis[name] = await publish(world, {
        name: `unit-${name.toLowerCase()}`,
        spec: SPEC,
        binding: { urls: [a.url] },
        product: false,
        policy: { "auth.subscriptionKey": SK, rewrite: { stripBasePath: true }, ...policy },
      });
    }
    key = await subscribe(world, await bundle(world, "units", Object.values(apis)));
    await applied(world);
    const health = await world.gateways.dev![0]!.health();
    expect(`${health.unsupportedRoutes} routes, ${health.unsupportedOperations} operations unsupported`).toBe(
      "0 routes, 0 operations unsupported",
    );
  });

  test("headers are set on the request and on the response", async () => {
    const response = await get(apis.headers!, "/x", key);
    expect(response.headers.get("x-gateway")).toBe("yes");
    expect((await response.json()).headers["x-from-gateway"]).toBe("yes");
  });

  test("the base path is stripped or kept as the rewrite says", async () => {
    expect((await (await get(apis.plain!, "/x", key)).json()).path).toBe("/x");
    expect((await (await get(apis.noStrip!, "/x", key)).json()).path).toBe(`${apis.noStrip!.basePath}/x`);
  });

  test("ipAllow refuses an address outside the list", async () => {
    expect((await get(apis.ipDeny!, "/x", key)).status).toBe(403);
  });

  test("CORS answers a preflight for an allowed origin and not for another", async () => {
    const preflight = (origin: string) =>
      fetch(`${world.entry("dev")}${apis.cors!.basePath}/x`, {
        method: "OPTIONS",
        headers: { origin, "access-control-request-method": "GET" },
      });
    const allowed = await preflight("https://app.example");
    expect(allowed.status).toBeLessThan(300);
    expect(allowed.headers.get("access-control-allow-origin")).toBe("https://app.example");
    expect((await preflight("https://evil.example")).headers.get("access-control-allow-origin")).toBeNull();
  });

  test("a precondition refuses a request without its header", async () => {
    expect((await get(apis.preconditions!, "/x", key)).status).toBe(403);
    expect((await get(apis.preconditions!, "/x", key, { "x-tenant": "t1" })).status).toBe(200);
  });

  test("blocking validation refuses a bad request and a bad response", async () => {
    const post = (body: unknown) =>
      get(apis.validate!, "/echo", key, { "content-type": "application/json" }, { method: "POST", body: JSON.stringify(body) });
    expect((await post({ count: 2 })).status).toBe(200);
    expect((await post({ count: "two" })).status).toBe(400);
    expect((await get(apis.validate!, "/counted", key)).status).toBe(200);
    expect((await get(apis.validate!, "/bad", key)).status).toBe(502);
  });

  test("a cached GET is answered without the origin", async () => {
    await (await get(apis.cache!, "/x", key)).arrayBuffer();
    const before = a.requests.length;
    const response = await get(apis.cache!, "/x", key);
    expect(response.status).toBe(200);
    await response.arrayBuffer();
    expect(a.requests.length).toBe(before);
  });

  test("a rate limit refuses the call past its allowance with Retry-After", async () => {
    const statuses: number[] = [];
    let retryAfter: string | null = null;
    for (let i = 0; i < 3; i++) {
      const response = await get(apis.rateLimit!, "/x", key);
      statuses.push(response.status);
      retryAfter ??= response.status === 429 ? response.headers.get("retry-after") : null;
      await response.arrayBuffer();
    }
    expect(statuses).toEqual([200, 200, 429]);
    expect(retryAfter).toBeTruthy();
  });

  test("a quota refuses once it is spent", async () => {
    const statuses: string[] = [];
    for (let i = 0; i < 4; i++) {
      const response = await get(apis.quota!, "/x", key);
      const body = await response.text();
      statuses.push(response.status === 200 ? "200" : `${response.status} ${body.slice(0, 160)}`);
    }
    // rust-gateway-qualification, "Another gateway consumes a subscription quota": a spent fleet
    // quota is 403, where a per-instance rate limit is 429 — the allowance is gone, not paced.
    expect(statuses.slice(0, 3)).toEqual(["200", "200", "200"]);
    expect(statuses[3]).toStartWith("403");
  });

  test("timeoutMs answers 504 when the origin is slower", async () => {
    expect((await get(apis.timeout!, "/x", key)).status).toBe(200);
    expect((await get(apis.timeout!, "/slow", key)).status).toBe(504);
  });

  test("concurrency refuses a second exchange while the first is in flight", async () => {
    const [first, second] = await Promise.all([
      get(apis.concurrency!, "/slow", key),
      Bun.sleep(200).then(() => get(apis.concurrency!, "/x", key)),
    ]);
    expect(first.status).toBe(200);
    expect(second.status).toBe(503);
    expect(second.headers.get("retry-after")).toBeTruthy();
  });

  test("errors are problem+json when the route says so", async () => {
    const response = await fetch(`${world.entry("dev")}${apis.problemJson!.basePath}/x`);
    expect(response.status).toBe(401);
    expect(response.headers.get("content-type")).toContain("application/problem+json");
  });
});

describe("every pair the control plane accepts is served in full", () => {
  /** A minimal value of each unit, valid on its own for a REST API with a subscription key. */
  const UNITS: Record<string, unknown> = {
    ipAllow: ["127.0.0.0/8"],
    cors: { origins: ["https://app.example"] },
    preconditions: [{ requireHeader: { name: "X-Tenant", present: true }, deny: { status: 403, reason: "tenant required" } }],
    validate: { request: "blocking", response: "blocking" },
    rewrite: { stripBasePath: true },
    "headers.request": { set: { "X-From-Gateway": "yes" } },
    "headers.response": { set: { "X-Gateway": "yes" } },
    cache: { ttlSec: 30 },
    rateLimit: { calls: 1000, periodSec: 60, per: "instance", by: "subscription", scope: "route" },
    quota: { calls: 100000, periodSec: 3600, per: "fleet", by: "subscription", scope: "product" },
    timeoutMs: 5_000,
    retries: { attempts: 2, on: ["502", "503", "connect"] },
    circuitBreaker: { failures: 5, windowSec: 60, openSec: 30 },
    concurrency: { maxInFlight: 64, per: "instance" },
    backendAuth: { type: "none" },
    passthrough: { sse: true, streamIdleTimeoutSec: 30 },
    errorFormat: { shape: "problem+json" },
  };
  const names = Object.keys(UNITS);
  const combos: Array<{ label: string; policy: Record<string, unknown> }> = [
    // The control plane's own default for `retries` (shared/policy.ts) retries on "timeout".
    { label: "retries with timeout", policy: { retries: { attempts: 2, on: ["502", "503", "504", "timeout", "connect"] } } },
    { label: "retries that may replay a write", policy: { retries: { attempts: 1, on: ["503"], idempotentOnly: false } } },
  ];
  for (const name of names) combos.push({ label: name, policy: { [name]: UNITS[name] } });
  for (let i = 0; i < names.length; i++) {
    for (let j = i + 1; j < names.length; j++) {
      combos.push({ label: `${names[i]} + ${names[j]}`, policy: { [names[i]!]: UNITS[names[i]!], [names[j]!]: UNITS[names[j]!] } });
    }
  }

  test(`${combos.length} combinations: accepted means served`, async () => {
    const refused: string[] = [];
    const accepted: Array<{ label: string; api: RestApi }> = [];
    let index = 0;
    for (const combo of combos) {
      const name = `combo-${index++}`;
      try {
        const api = await publish(world, {
          name,
          spec: SPEC,
          binding: { urls: [a.url] },
          product: false,
          policy: { "auth.subscriptionKey": SK, ...combo.policy },
        });
        accepted.push({ label: combo.label, api });
      } catch (err) {
        refused.push(`${combo.label}: ${String(err).replace(/^.*→ /, "").slice(0, 160)}`);
      }
    }
    const key = await subscribe(world, await bundle(world, "combinations", accepted.map((x) => x.api)));
    await applied(world);

    const unserved: string[] = [];
    for (const { label, api } of accepted) {
      const { response, body } = await until(
        `${label} to answer`,
        () => get(api, "/x", key, { "x-tenant": "t1" }),
        (r) => r.status !== 401,
      );
      if (response.status === 503 && UNSUPPORTED.test(body)) unserved.push(label);
    }
    if (refused.length) console.log(`refused by the control plane (${refused.length}):\n  ${refused.join("\n  ")}`);
    expect(unserved).toEqual([]);
  }, 600_000);
});
