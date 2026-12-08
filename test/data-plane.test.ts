import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { type DataPlane, type DpConfig } from "../data-plane/src/server.ts";
import {
  FIXTURE_DOMAIN,
  FIXTURE_SUBDOMAIN,
  makeCp,
  makeDp as newDataPlane,
  poll,
  publishApi,
  serveCp,
  setFleetSettings,
  startBackend,
  underDomain,
  type TestCp,
} from "./helpers.ts";
import { FIXTURE_DEAD, FIXTURE_DIR, FIXTURE_ORIGIN, Normaliser, writeFixture } from "./fixtures.ts";

const KEY_UNIT = { in: "header", name: "X-Api-Key" };
const CHECK_HEADER = [
  {
    requireHeader: { name: "X-Request-Origin", equals: "skoda-portal" },
    deny: {
      status: 403,
      reason: "Forbidden - missing or invalid X-Request-Origin header",
      body: { statusCode: 403, message: "Forbidden - missing or invalid X-Request-Origin header" },
    },
  },
];

let cp: TestCp;
let served: ReturnType<typeof serveCp>;
let backend: ReturnType<typeof startBackend>;
const planes: DataPlane[] = [];

function makeDp(overrides: Partial<DpConfig> = {}) {
  const dp = newDataPlane(served.url, cp.token, cp.dir, {
    // Long interval: tests poll explicitly, so nothing depends on timing.
    pollIntervalMs: 3_600_000,
    ...overrides,
  });
  planes.push(dp);
  return dp;
}

/**
 * Paths here are written the way the fixture asks for them — `/petstore/store/inventory` — and the
 * gateway serves them under the fixture's domain, so the domain prefix is added here rather than at
 * every call. A path that already carries it is left alone, which is what the 404 cases want.
 */
async function get(dp: DataPlane, path: string, headers: Record<string, string> = {}) {
  const url = underDomain(path, FIXTURE_DOMAIN, FIXTURE_SUBDOMAIN);
  return dp.fetchHttp(new Request(`http://gateway.test${url}`, { headers }), "203.0.113.7");
}

beforeEach(() => {
  cp = makeCp();
  served = serveCp(cp);
  backend = startBackend();
});

afterEach(() => {
  for (const dp of planes.splice(0)) dp.stop();
  backend.stop();
  served.stop();
  cp.close();
});

describe("authentication and authorization", () => {
  test("no key, an unknown key and a revoked key are all 401", async () => {
    const published = await publishApi(cp, {
      backendUrl: backend.url,
      basePath: "/petstore",
      policy: { "auth.subscriptionKey": KEY_UNIT, rewrite: { stripBasePath: true } },
    });
    const dp = makeDp();
    await dp.client.pollOnce();

    const none = await get(dp, "/petstore/store/inventory");
    expect(none.status).toBe(401);
    expect(none.headers.get("content-type")).toContain("application/problem+json");
    expect((await none.json()).detail).toContain("X-Api-Key");

    expect((await get(dp, "/petstore/store/inventory", { "X-Api-Key": "sk_dev_nope" })).status).toBe(401);

    await cp.call("DELETE", `/api/subscriptions/${published.subscriptionId}`, { cookie: published.clara });
    await dp.client.pollOnce();
    expect((await get(dp, "/petstore/store/inventory", { "X-Api-Key": published.key! })).status).toBe(401);
    expect(backend.requests).toHaveLength(0);
  });

  test("a valid key for a product that does not contain this API is 403", async () => {
    const first = await publishApi(cp, {
      backendUrl: backend.url,
      basePath: "/one",
      policy: { "auth.subscriptionKey": KEY_UNIT },
    });
    const second = await publishApi(cp, {
      backendUrl: backend.url,
      basePath: "/two",
      policy: { "auth.subscriptionKey": KEY_UNIT },
    });
    const dp = makeDp();
    await dp.client.pollOnce();

    expect((await get(dp, "/one/x", { "X-Api-Key": first.key! })).status).toBe(200);
    const wrongProduct = await get(dp, "/two/x", { "X-Api-Key": first.key! });
    expect(wrongProduct.status).toBe(403);
    expect((await wrongProduct.json()).detail).toContain("product does not contain this API");
    expect(second.key).toBeTruthy();
  });

  test("an unknown host and path is 404", async () => {
    await publishApi(cp, { backendUrl: backend.url, basePath: "/petstore" });
    const dp = makeDp();
    await dp.client.pollOnce();
    const response = await get(dp, "/nothing/here");
    expect(response.status).toBe(404);
    expect((await response.json()).detail).toContain("no published route matches");
  });
});

describe("policies", () => {

});

describe("what reaches the backend", () => {
  test("a header no rule mentions is forwarded, and the gateway's own headers win", async () => {
    const published = await publishApi(cp, {
      backendUrl: backend.url,
      basePath: "/petstore",
      policy: {
        "auth.subscriptionKey": KEY_UNIT,
        rewrite: { stripBasePath: true },
        "headers.request": { set: { "X-Tenant": "platform" }, skip: { "X-Region": "eu" } },
      },
    });
    const dp = makeDp();
    await dp.client.pollOnce();

    const callerTrace = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
    const response = await get(dp, "/petstore/store/inventory", {
      "X-Api-Key": published.key!,
      "X-Tenant-Hint": "nordics",
      "X-Server-Ms": "42",
      "Accept-Language": "cs-CZ",
      "X-Tenant": "caller-said-this",
      "X-Region": "apac",
      traceparent: callerTrace,
      "X-Forwarded-Proto": "gopher",
      "X-Forwarded-Host": "elsewhere.test",
      "Proxy-Authorization": "Basic Zm9vOmJhcg==",
    });
    expect(response.status).toBe(200);

    const seen = backend.requests[0]!;
    // No rule mentions either, so both arrive as the caller wrote them.
    expect(seen.headers["x-tenant-hint"]).toBe("nordics");
    expect(seen.headers["x-server-ms"]).toBe("42");
    expect(seen.headers["accept-language"]).toBe("cs-CZ");
    // `set` is the gateway speaking; `skip` is a default, and a default only fills an absence.
    expect(seen.headers["x-tenant"]).toBe("platform");
    expect(seen.headers["x-region"]).toBe("apac");
    // The caller's trace is continued, and its claim about the hop is not: same trace id, and a
    // `traceparent` naming this gateway as the backend's parent rather than the caller's span.
    expect(seen.headers.traceparent).toContain("4bf92f3577b34da6a3ce929d0e0e4736");
    expect(seen.headers.traceparent).not.toBe(callerTrace);
    expect(seen.headers["x-forwarded-proto"]).toBe("http");
    // Set from the inbound `Host`, which a constructed `Request` does not carry — so what this
    // asserts is that the caller's claim did not survive, which is the part that matters.
    expect(seen.headers["x-forwarded-host"]).not.toBe("elsewhere.test");
    // Hop-by-hop: it describes the caller's connection to this gateway, not this gateway's to the
    // backend. `Proxy-Authorization` is the one worth asserting on — `Connection` and `TE` are
    // stripped here too, but the runtime writes its own onto the outbound socket, so a test of
    // those would be a test of Bun.
    expect(seen.headers["proxy-authorization"]).toBeUndefined();
  });

});

describe("limits and backend failures", () => {

  test("a body with no declared length is capped while streaming", async () => {
    const published = await publishApi(cp, {
      backendUrl: backend.url,
      basePath: "/petstore",
      policy: { "auth.subscriptionKey": KEY_UNIT },
    });
    setFleetSettings(cp, { maxBodyBytes: 1024 });
    const dp = makeDp();
    await dp.client.pollOnce();

    // A chunked request declares no length, so the header check cannot see it.
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(768).fill(120));
        controller.enqueue(new Uint8Array(768).fill(120));
        controller.close();
      },
    });
    const response = await dp.fetchHttp(
      new Request("http://gateway.test/it/solution/petstore/pet", {
        method: "POST",
        headers: { "X-Api-Key": published.key!, "content-type": "application/json" },
        body: stream,
        // @ts-expect-error duplex is required for a streaming request body
        duplex: "half",
      }),
      "203.0.113.7",
    );
    expect(response.status).toBe(413);
    expect((await response.json()).detail).toContain("while streaming");
    expect(backend.requests).toHaveLength(0);
    expect(dp.budget.inUse).toBe(0);
  });

  test("a slow backend is 504 and an unreachable one is 502", async () => {
    backend.stop();
    backend = startBackend(async () => {
      await Bun.sleep(300);
      return Response.json({ late: true });
    });
    const slow = await publishApi(cp, {
      backendUrl: backend.url,
      basePath: "/slow",
      policy: { "auth.subscriptionKey": KEY_UNIT, rewrite: { stripBasePath: true }, timeoutMs: 60 },
    });

    const dead = startBackend();
    const deadUrl = dead.url;
    dead.stop();
    const gone = await publishApi(cp, {
      backendUrl: deadUrl,
      basePath: "/gone",
      policy: { "auth.subscriptionKey": KEY_UNIT, rewrite: { stripBasePath: true } },
    });

    const dp = makeDp();
    await dp.client.pollOnce();

    const timedOut = await get(dp, "/slow/x", { "X-Api-Key": slow.key! });
    expect(timedOut.status).toBe(504);
    expect((await timedOut.json()).detail).toContain("60ms");

    const unreachable = await get(dp, "/gone/x", { "X-Api-Key": gone.key! });
    expect(unreachable.status).toBe(502);
  });
});

describe("config distribution", () => {

  test("a revoked instance token fails closed: every request becomes 503", async () => {
    const published = await publishApi(cp, {
      backendUrl: backend.url,
      basePath: "/petstore",
      policy: { "auth.subscriptionKey": KEY_UNIT, rewrite: { stripBasePath: true } },
    });
    const dp = makeDp();
    await dp.client.pollOnce();
    expect((await get(dp, "/petstore/x", { "X-Api-Key": published.key! })).status).toBe(200);

    cp.app.db.run("UPDATE gateway_instance SET revoked_at = ?", [new Date().toISOString()]);
    expect(await dp.client.pollOnce()).toBe("revoked");

    const response = await get(dp, "/petstore/x", { "X-Api-Key": published.key! });
    expect(response.status).toBe(503);
    expect((await response.json()).detail).toContain("revoked");
    expect(dp.health().ok).toBe(false);
  });

  // Bun-only runtime behaviour (in-flight poll skip, dev-mode listener, cached log timestamp, DNS cache) has no Rust counterpart and is not ported; those cases were removed here.

  // The control plane's half: what it offers each replica. The replicas' serving is the Rust
  // gateway's, in `tests/data_plane.rs`.
  test("an API and a policy change reach two live replicas when each polls", async () => {
    const published = await publishApi(cp, {
      backendUrl: backend.url,
      basePath: "/petstore",
      policy: { "auth.subscriptionKey": KEY_UNIT, rewrite: { stripBasePath: true } },
    });
    const replicas = cp.instances.filter((instance) => instance.environment === "dev");
    expect(replicas).toHaveLength(2);
    const pollAs = (replica: (typeof replicas)[number], activeDigest: string | null) =>
      poll(cp, { token: replica.token, name: replica.name, runId: `run_${replica.name}`, activeDigest });

    const first = await Promise.all(replicas.map((replica) => pollAs(replica, null)));
    const digest = first[0]!.config!.digest;
    expect(first.map((answer) => answer.config?.digest)).toEqual([digest, digest]);

    const changed = await cp.call("PUT", `/api/resources/${published.resourceId}/policy/units/preconditions`, {
      cookie: published.pavel,
      body: { value: CHECK_HEADER },
    });
    expect(changed.status).toBe(200);
    await publishApi(cp, { backendUrl: backend.url, basePath: "/new-api" });

    // Both replicas, holding the digest they were given, are offered the same new document.
    const next = await Promise.all(replicas.map((replica) => pollAs(replica, digest)));
    const changedDigest = next[0]!.config!.digest;
    expect(changedDigest).not.toBe(digest);
    expect(next.map((answer) => answer.config?.digest)).toEqual([changedDigest, changedDigest]);

    // And a replica that holds it is answered unchanged.
    const again = await pollAs(replicas[0]!, changedDigest);
    expect(again.payload?.unchanged).toBe(true);
  });

  test("withdrawing an API leaves it out of the configuration offered on the next poll", async () => {
    const published = await publishApi(cp, {
      backendUrl: backend.url,
      basePath: "/petstore",
      policy: { "auth.subscriptionKey": KEY_UNIT, rewrite: { stripBasePath: true } },
    });
    const first = await poll(cp);
    const digest = first.config!.digest;
    // Route base paths carry the fixture domain, so the test matches on the API's own segment.
    const served = (config: { routes: { basePath: string }[] }) =>
      config.routes.some((route) => route.basePath.endsWith("/petstore"));
    expect(served(first.config!)).toBe(true);

    await cp.call("DELETE", `/api/resources/${published.resourceId}/releases?environment=dev`, {
      cookie: published.pavel,
    });
    const after = await poll(cp, { activeDigest: digest });
    expect(after.config!.digest).not.toBe(digest);
    expect(served(after.config!)).toBe(false);
  });

  test("the fleet view is in sync once an instance reports the digest it serves", async () => {
    await publishApi(cp, { backendUrl: backend.url, basePath: "/petstore" });
    const first = await poll(cp, { runId: "run_fleet" });
    const digest = first.config!.digest;

    // The instance reports the digest it has *activated*, so the fleet view learns it on the
    // following poll — one poll interval of lag by design (section 8.7).
    const second = await poll(cp, { runId: "run_fleet", activeDigest: digest });
    expect(second.payload?.unchanged).toBe(true);

    const alice = await cp.login("alice");
    const fleet = await (await cp.call("GET", "/api/targets/dev/health", { cookie: alice })).json();
    expect(fleet.configDigest).toBe(digest);
    expect(fleet.inSync).toBe(true);
  });

  test("with no config and no cache, every request is 503 rather than a wrong answer", async () => {
    const dp = makeDp({ cpUrl: "http://127.0.0.1:1", cachePath: `${cp.dir}/missing.json` });
    await dp.client.pollOnce();
    const response = await get(dp, "/petstore/x");
    expect(response.status).toBe(503);
    expect((await response.json()).detail).toContain("no gateway configuration");
  });
});

describe("the poll the Rust gateway sends", () => {
  test("the control plane stores from the recorded bytes what a poll of its own would store", async () => {
    // Recorded by `the_first_poll_the_gateway_sends_is_the_one_the_control_plane_replays`
    // (data-plane-rust/src/tests/data_plane.rs). Read as the bytes the file holds, so nothing between
    // the two sides rewrites what the gateway sent.
    const recorded = await Bun.file(new URL("poll_report.json", FIXTURE_DIR)).text();
    const instance = cp.instances.find((candidate) => candidate.token === cp.token)!;

    const { response, payload } = await poll(cp, { rawBody: recorded });
    expect(response.status).toBe(200);
    expect(payload!.config).toBeTruthy();

    const stored = cp.app.db
      .query<{ config_digest: string | null; process_json: string }, [string]>(
        "SELECT config_digest, process_json FROM gateway_instance WHERE id = ?",
      )
      .get(instance.id)!;
    expect(stored.config_digest).toBe("");
    expect(JSON.parse(stored.process_json)).toMatchObject({
      rssBytes: 1,
      cpuUserMs: 1,
      cpuSystemMs: 1,
      uptimeSec: 1,
      startedAt: "1970-01-01T00:00:00.000Z",
      requestsTotal: 0,
      activationBlocked: null,
    });
  });
});

/*
 * The fixtures `data-plane-rust/src/tests/data_plane.rs` loads. Each document is the control plane's
 * own answer to a poll, normalised (`test/fixtures.ts`), with every backend on the placeholder origin.
 * The phases are cumulative: each one is the state after the step before it, and `data_plane_limits`
 * is a plane of its own, with the body cap and Server-Timing the limits tests need.
 */
const AUTH_UNIT = { "auth.subscriptionKey": KEY_UNIT };
const STRIP = { rewrite: { stripBasePath: true } };
const ONCE = { calls: 1, periodSec: 60, per: "instance", by: "subscription", scope: "route" };
const METERED = { calls: 2, periodSec: 60, per: "instance", by: "subscription", scope: "route", emitHeaders: true };

const KEYED_APIS = [
  { name: "petstore", basePath: "/petstore", backend: `${FIXTURE_ORIGIN}/v2`, policy: { ...AUTH_UNIT, ...STRIP, "headers.request": { set: { "X-Subscription-Name": "${subscription.name}" }, remove: ["X-Internal-Debug"] } } },
  { name: "one", basePath: "/one", policy: AUTH_UNIT },
  { name: "two", basePath: "/two", policy: AUTH_UNIT },
  { name: "guarded", basePath: "/guarded", policy: { ...AUTH_UNIT, ...STRIP, preconditions: CHECK_HEADER } },
  { name: "metered", basePath: "/metered", policy: { ...AUTH_UNIT, ...STRIP, rateLimit: METERED } },
  { name: "guarded-metered", basePath: "/guarded-metered", policy: { ...AUTH_UNIT, ...STRIP, preconditions: CHECK_HEADER, rateLimit: METERED } },
  { name: "limited-a", basePath: "/limited-a", policy: { ...AUTH_UNIT, rateLimit: ONCE } },
  { name: "limited-b", basePath: "/limited-b", policy: { ...AUTH_UNIT, rateLimit: ONCE } },
  { name: "forward", basePath: "/forward", policy: { ...AUTH_UNIT, ...STRIP, "headers.request": { set: { "X-Tenant": "platform" }, skip: { "X-Region": "eu" } } } },
  { name: "forwarded", basePath: "/forwarded", policy: { "auth.subscriptionKey": { in: "header", name: "X-Api-Key", forwardCredentials: true }, ...STRIP } },
  { name: "body", basePath: "/body", policy: { ...AUTH_UNIT, ...STRIP } },
  { name: "answers", basePath: "/answers", policy: { ...AUTH_UNIT, ...STRIP } },
  { name: "slow", basePath: "/slow", backend: `${FIXTURE_ORIGIN}/slow`, policy: { ...AUTH_UNIT, ...STRIP, timeoutMs: 60 } },
  { name: "gone", basePath: "/gone", backend: FIXTURE_DEAD, policy: { ...AUTH_UNIT, ...STRIP } },
  { name: "fleet", basePath: "/fleet", policy: { ...AUTH_UNIT, ...STRIP } },
];

const UPLOAD = {
  name: "upload",
  basePath: "/upload",
  subscribe: false,
  policy: { validate: { always: { contentType: ["application/octet-stream"], maxBodyBytes: 4 * 1024 * 1024 } } },
  spec: {
    openapi: "3.0.0",
    info: { title: "Upload", version: "1.0.0" },
    paths: { "/blob": { post: { responses: { "200": { description: "OK" } } } } },
  },
};

/** The fixture's name for a subscription key: a Rust test presents exactly this string. */
const fixtureKey = (name: string) => `sk_dev_fixture_${name}`;

/** The control plane's configuration as a poll that has never seen a document receives it. */
async function fullConfig(plane: TestCp) {
  const { config } = await poll(plane);
  if (!config) throw new Error("the control plane did not answer a full poll");
  return config as unknown as Record<string, unknown>;
}

describe("the fixtures the Rust gateway loads", () => {
  test("data_plane*.json and data_plane_limits.json are what this control plane produces", async () => {
    const apis: Record<string, Awaited<ReturnType<typeof publishApi>>> = {};
    for (const api of KEYED_APIS) {
      apis[api.name] = await publishApi(cp, { backendUrl: api.backend ?? FIXTURE_ORIGIN, name: api.name, basePath: api.basePath, policy: api.policy });
    }
    apis.upload = await publishApi(cp, { backendUrl: FIXTURE_ORIGIN, name: UPLOAD.name, basePath: UPLOAD.basePath, subscribe: false, policy: UPLOAD.policy, spec: UPLOAD.spec });

    const norm = new Normaliser();
    for (const api of KEYED_APIS) norm.key(apis[api.name]!.key!, fixtureKey(api.name));

    await writeFixture("data_plane", norm.document(await fullConfig(cp)));

    // Phase 1: the petstore subscription is deleted, so its key is revoked.
    await cp.call("DELETE", `/api/subscriptions/${apis.petstore!.subscriptionId}`, { cookie: apis.petstore!.clara });
    await writeFixture("data_plane_phase1", norm.document(await fullConfig(cp)));

    // Phase 2: petstore is withdrawn from dev.
    await cp.call("DELETE", `/api/resources/${apis.petstore!.resourceId}/releases?environment=dev`, { cookie: apis.petstore!.pavel });
    await writeFixture("data_plane_phase2", norm.document(await fullConfig(cp)));

    // Phase 3: the fleet API's preconditions change, and a new API is published.
    const changed = await cp.call("PUT", `/api/resources/${apis.fleet!.resourceId}/policy/units/preconditions`, {
      cookie: apis.fleet!.pavel,
      body: { value: CHECK_HEADER },
    });
    expect(changed.status).toBe(200);
    await publishApi(cp, { backendUrl: FIXTURE_ORIGIN, name: "new-api", basePath: "/new-api", subscribe: false });
    await writeFixture("data_plane_phase3", norm.document(await fullConfig(cp)));

    // A plane of its own: the body cap and Server-Timing are fleet settings, and the limits tests
    // need both, so they cannot share the plane the other tests use.
    const limits = makeCp();
    try {
      setFleetSettings(limits, { maxBodyBytes: 1024, serverTiming: true });
      for (const name of ["small", "timed"]) {
        const api = await publishApi(limits, { backendUrl: FIXTURE_ORIGIN, name, basePath: `/${name}`, policy: { ...AUTH_UNIT, ...STRIP } });
        norm.key(api.key!, fixtureKey(name));
      }
      await writeFixture("data_plane_limits", norm.document(await fullConfig(limits)));
    } finally {
      limits.close();
    }
  });
});
