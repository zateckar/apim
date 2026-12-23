import { beforeEach, afterEach, describe, expect, test, setDefaultTimeout } from "bun:test";
import { makeCp, poll, publishApi, setFleetSettings, type TestCp } from "./helpers.ts";
import { FIXTURE_ORIGIN, Normaliser, writeFixture } from "./fixtures.ts";

// The fixture test publishes every API the gateway's tests call, about five seconds' work on a busy machine.
setDefaultTimeout(30_000);

/**
 * Goal 3, design section 5.8: `passthrough` — WebSocket and SSE — and the stream registry.
 *
 * This file keeps what the control plane decides about a stream: the exclusion table, which is
 * refused at write time, and the document a gateway receives for a streaming route. Everything a
 * gateway does with a live stream (deadlines, budgets, idle and lifetime timers, ceilings,
 * revocation and shutdown closing a stream) is in `data-plane/src/tests/streaming.rs`, which
 * loads the fixtures written at the bottom of this file.
 */

const SPEC = {
  openapi: "3.0.0",
  info: { title: "feed", version: "1.0.0" },
  paths: {
    "/events": { get: { operationId: "streamEvents", responses: { "200": { description: "ok" } } } },
    "/ws": { get: { operationId: "openSocket", responses: { "200": { description: "ok" } } } },
  },
};

let cp: TestCp;

beforeEach(() => {
  cp = makeCp();
});
afterEach(() => {
  cp.close();
});

// --------------------------------------------------------------------------- the exclusion table

describe("§5.8's exclusion table, at write time", () => {
  async function draft(kind: "rest" | "soap" = "rest") {
    const cookie = await cp.login("pavel");
    const created = await (
      await cp.call("POST", "/api/resources", {
        cookie,
        body: { kind, name: `x-${Math.random().toString(36).slice(2, 8)}`, applicationId: "application_platform", apiVersion: "v1" },
      })
    ).json();
    return { id: created.id as string, cookie };
  }

  function put(id: string, cookie: string, unitKey: string, value: unknown) {
    return cp.call("PUT", `/api/resources/${id}/policy/units/${encodeURIComponent(unitKey)}`, {
      cookie,
      body: { value },
    });
  }

  test("a passthrough unit that enables neither protocol is refused", async () => {
    const { id, cookie } = await draft();
    const response = await put(id, cookie, "passthrough", { streamIdleTimeoutSec: 30 });
    expect(response.status).toBe(400);
    expect((await response.json()).detail).toContain("expected websocket or sse to be true");
  });

  test("websocket forbids request validation, whichever unit is written second", async () => {
    const first = await draft();
    expect((await put(first.id, first.cookie, "passthrough", { websocket: true })).status).toBe(200);
    const late = await put(first.id, first.cookie, "validate", { request: "blocking" });
    expect(late.status).toBe(400);
    expect((await late.json()).detail).toContain("no complete message to validate");

    // The check is on the assembled document, not on the unit being written, so the other order
    // has to fail too — otherwise the same pair of units is legal or not depending on typing order.
    const second = await draft();
    expect((await put(second.id, second.cookie, "validate", { request: "blocking" })).status).toBe(200);
    const reverse = await put(second.id, second.cookie, "passthrough", { websocket: true });
    expect(reverse.status).toBe(400);
    expect((await reverse.json()).detail).toContain("no complete message to validate");
  });

  test("websocket forbids the cache, and so does sse", async () => {
    const ws = await draft();
    expect((await put(ws.id, ws.cookie, "cache", { ttlSec: 30 })).status).toBe(200);
    const wsCache = await put(ws.id, ws.cookie, "passthrough", { websocket: true });
    expect(wsCache.status).toBe(400);
    expect((await wsCache.json()).detail).toContain("passthrough.websocket: cache cannot be attached");

    const sse = await draft();
    expect((await put(sse.id, sse.cookie, "cache", { ttlSec: 30 })).status).toBe(200);
    const sseCache = await put(sse.id, sse.cookie, "passthrough", { sse: true });
    expect(sseCache.status).toBe(400);
    expect((await sseCache.json()).detail).toContain("passthrough.sse: cache cannot be attached");
  });

  test("sse forbids response validation — blocking would have to buffer the stream", async () => {
    const { id, cookie } = await draft();
    expect((await put(id, cookie, "passthrough", { sse: true })).status).toBe(200);
    const response = await put(id, cookie, "validate", { response: "blocking" });
    expect(response.status).toBe(400);
    expect((await response.json()).detail).toContain("would have to buffer the stream");
  });

  test("sse forbids a response transform", async () => {
    // On a soap API, because `soap-to-json` is the only response transform there is and it is
    // rejected outright anywhere else — which would test the wrong rule.
    const { id, cookie } = await draft("soap");
    expect((await put(id, cookie, "transform", { response: "soap-to-json" })).status).toBe(200);
    const response = await put(id, cookie, "passthrough", { sse: true });
    expect(response.status).toBe(400);
    expect((await response.json()).detail).toContain("passthrough.sse: transform.response must be none");
  });

  test("a websocket route's request validation is disabled by the build, not by the author", async () => {
    // Nobody wrote `validate` at all. The default is `blocking`, and after the upgrade there is no
    // complete message to block on, so config-build resolves it to `disabled` explicitly rather
    // than leaving the gateway to work it out (design section 5.1, `[V3-03]`).
    const api = await publishApi(cp, {
      backendUrl: FIXTURE_ORIGIN,
      name: "ws-validate",
      basePath: "/ws-validate",
      spec: SPEC,
      policy: { rewrite: { stripBasePath: true }, passthrough: { websocket: true } },
    });
    const { config } = await poll(cp);
    const route = (config as unknown as { routes: Array<{ basePath: string; policy: Record<string, { request?: string } & Record<string, unknown>> }> })
      .routes.find((r) => r.basePath === api.basePath)!;
    expect(route.policy.validate!.request).toBe("disabled");
    expect(route.policy.passthrough).toEqual({ websocket: true });
  });
});

// ------------------------------------------------------- the fixtures the gateway loads

/** Every route the stream tests need. A route is named for the test that uses it. */
type Route = { name: string; basePath: string; policy: Record<string, unknown> };

const SSE = { "auth.subscriptionKey": { in: "header", name: "x-api-key" } };
const WS = { "auth.subscriptionKey": { in: "query", name: "key" } };
const STRIP = { rewrite: { stripBasePath: true } };

function sse(name: string, passthrough: Record<string, unknown> = {}, extra: Record<string, unknown> = {}): Route {
  return { name, basePath: `/${name}`, policy: { ...STRIP, ...SSE, passthrough: { sse: true, ...passthrough }, ...extra } };
}

function ws(name: string, passthrough: Record<string, unknown> = {}, extra: Record<string, unknown> = {}): Route {
  return { name, basePath: `/${name}`, policy: { ...STRIP, ...WS, passthrough: { websocket: true, ...passthrough }, ...extra } };
}

/** One API per test that needs a stream of its own, so each test's ceilings and timers are its own. */
const ROUTES: Route[] = [
  sse("sse-deadline", { streamIdleTimeoutSec: 2 }, { timeoutMs: 250 }),
  sse("sse-plain"),
  sse("sse-budget", { maxBytesPerConnection: 32 }),
  sse("sse-idle", { streamIdleTimeoutSec: 1 }),
  sse("sse-lifetime", { maxConnectionSec: 1, streamIdleTimeoutSec: 30 }),
  sse("sse-revoke"),
  sse("sse-retry", {}, { retries: { attempts: 2, on: ["502", "503", "504"], idempotentOnly: true } }),
  sse("sse-retry-503", {}, { retries: { attempts: 2, on: ["503"], idempotentOnly: true } }),
  sse("sse-ceiling", { maxConcurrentConnections: 1 }),
  ws("ws-plain"),
  ws("ws-stall", {}, { timeoutMs: 200 }),
  ws("ws-ip", {}, { ipAllow: ["10.0.0.0/8"] }),
  ws("ws-limited", {}, { rateLimit: { calls: 1, periodSec: 60, per: "instance", by: "subscription", scope: "route" } }),
  ws("ws-idle", { streamIdleTimeoutSec: 1 }),
  ws("ws-lifetime", { maxConnectionSec: 1 }),
  ws("ws-budget", { maxBytesPerConnection: 24 }),
  ws("ws-ceiling", { maxConcurrentConnections: 1 }),
  ws("ws-revoke"),
];

/** Publishes `routes` in a control plane of their own and returns the fixture name keys. */
async function publishRoutes(plane: TestCp, routes: Route[]) {
  const apis: Record<string, Awaited<ReturnType<typeof publishApi>>> = {};
  for (const route of routes) {
    apis[route.name] = await publishApi(plane, {
      backendUrl: FIXTURE_ORIGIN,
      name: route.name,
      basePath: route.basePath,
      spec: SPEC,
      policy: route.policy,
    });
  }
  return apis;
}

describe("the fixtures the gateway loads", () => {
  test("streaming*.json and streaming_limits.json are what this control plane produces", async () => {
    const plane = makeCp();
    try {
      const apis = await publishRoutes(plane, ROUTES);
      const norm = new Normaliser();
      for (const route of ROUTES) norm.key(apis[route.name]!.key!, `sk_dev_fixture_${route.name}`);

      const fullConfig = async () => {
        const { config } = await poll(plane);
        if (!config) throw new Error("the control plane did not answer a full poll");
        return config as unknown as Record<string, unknown>;
      };
      await writeFixture("streaming", norm.document(await fullConfig()));

      // Phase 1: the two revocation tests' subscriptions are deleted. Everything else is unchanged.
      for (const name of ["sse-revoke", "ws-revoke"]) {
        const api = apis[name]!;
        const revoked = await plane.call("DELETE", `/api/subscriptions/${api.subscriptionId}`, { cookie: api.clara });
        expect(revoked.status).toBe(200);
      }
      await writeFixture("streaming_phase1", norm.document(await fullConfig()));
    } finally {
      plane.close();
    }

    // A plane of its own: the upgrade ceiling is a fleet setting, so the instance-ceiling tests
    // cannot share a plane whose ceiling is the default.
    const limits = makeCp();
    try {
      setFleetSettings(limits, { maxConcurrentUpgrades: 1 });
      const apis = await publishRoutes(limits, [sse("sse-plain"), ws("ws-plain")]);
      const norm = new Normaliser();
      for (const name of ["sse-plain", "ws-plain"]) norm.key(apis[name]!.key!, `sk_dev_fixture_${name}`);
      const { config } = await poll(limits);
      await writeFixture("streaming_limits", norm.document(config as unknown as Record<string, unknown>));
    } finally {
      limits.close();
    }
  });
});
