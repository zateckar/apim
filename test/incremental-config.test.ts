import { chunks, PART_BYTES } from "../control-plane/src/config-chunks.ts";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { buildConfig } from "../control-plane/src/config-build.ts";
import { canonicalDeltaText, canonicalDocumentText, documentDigest } from "../control-plane/src/config-text.ts";
import { GatewayConfigCache } from "../control-plane/src/gateway-config-cache.ts";
import { canonicalJson, digestOf, sha256Hex } from "../shared/canonical.ts";
import { applyConfigDelta, type ConfigDelta } from "../shared/config-delta.ts";
import type { GatewayConfig } from "../shared/config-doc.ts";
import { addGlobalRule, globalRules, denyRule, makeCp, poll, publishApi, type TestCp } from "./helpers.ts";
import { Normaliser, writeFixture } from "./fixtures.ts";

/**
 * incremental-config: the route cache, the delta, and the one property both rest on — what an
 * instance activates is byte for byte what `buildConfig` from scratch would have built.
 *
 * Every test in the suite runs the cache in `always` mode, which compares each incremental build
 * with a full one and throws on a difference; this file states the property directly and covers
 * the cases the rest of the suite does not reach: a mark that is missing, a delta that is wrong.
 */

let cp: TestCp;
let alice: string;

beforeEach(async () => {
  cp = makeCp();
  alice = await cp.login("alice");
});

afterEach(() => cp.close());

/** The DEV gateway every seeded replica belongs to. */
function devTarget(): string {
  return cp.app.db.query<{ id: string }, []>("SELECT id FROM target WHERE environment = 'dev' ORDER BY name").get()!.id;
}

function full(targetId?: string): GatewayConfig {
  return buildConfig(cp.app.db, cp.app.kek, "dev", cp.app.config, targetId);
}

function cached(targetId?: string): GatewayConfig {
  return targetId ? cp.app.gatewayConfig.forTarget("dev", targetId) : cp.app.gatewayConfig.forEnvironment("dev");
}

/** The cache's answer, for one gateway and for the environment, is the full build's. */
function expectExact(): GatewayConfig {
  const target = devTarget();
  const document = cached(target);
  expect(document.digest).toBe(full(target).digest);
  expect(cached().digest).toBe(full().digest);
  return document;
}

async function publishSome(n: number) {
  const apis = [];
  for (let i = 0; i < n; i++) {
    apis.push(await publishApi(cp, { backendUrl: "http://127.0.0.1:9", subscribe: false, name: `inc-${i}` }));
  }
  return apis;
}

describe("the incremental build", () => {
  test("every build under test is compared with a build from scratch", async () => {
    expect(cp.app.gatewayConfig.verification.mode).toBe("always");
    await publishSome(1);
    const before = cp.app.gatewayConfig.verification.checks;
    expectExact();
    expect(cp.app.gatewayConfig.verification.checks).toBeGreaterThan(before);
    expect(cp.app.gatewayConfig.verification.mismatches).toBe(0);
  });

  test("the text assembled from parts is the canonical text, and so is the digest", async () => {
    await publishSome(3);
    const document = full(devTarget());
    expect(canonicalDocumentText(document)).toBe(canonicalJson(document));
    const { digest: _digest, generatedAt: _at, ...body } = document;
    expect(documentDigest(body)).toBe(digestOf(body));
    expect(document.digest).toBe(digestOf(body));
  });

  test("multibyte documents hash and segment at byte boundaries across many batches", async () => {
    await publishSome(1);
    const config = full(devTarget());
    const route = config.routes[0]!;
    // Include surrogate pairs and escaped characters inside and between parts.
    const name = "Příliš 🦊 \\ \" ".repeat(512);
    config.routes = Array.from({length: 1100}, (_, i) => ({
      ...route, resourceId: "id_" + i, resourceName: name + i,
    }));
    const expected = Buffer.from(canonicalJson(config));
    const {parts,manifest} = chunks(config);
    expect(parts.length).toBeGreaterThan(2);
    expect(parts.slice(0,-1).every(p=>p.length===PART_BYTES)).toBeTrue();
    expect(Buffer.concat(parts).equals(expected)).toBeTrue();
    expect(manifest.bytes).toBe(expected.length);
    expect(manifest.hashes).toEqual(parts.map(p=>sha256Hex(p)));
    expect(manifest.generation).toBe(sha256Hex(expected));
    expect(documentDigest(config)).toBe(digestOf(config));
    expect(documentDigest(config,false)).toBe(digestOf(config));
  });

  test("a write re-renders the route it touched and reuses every other", async () => {
    const [first, second, third] = await publishSome(3);
    const before = expectExact();
    const response = await cp.call("PUT", `/api/resources/${second!.resourceId}/policy/units/timeoutMs`, {
      cookie: second!.pavel,
      body: { value: 12_345 },
    });
    expect(response.status).toBe(200);
    const after = expectExact();
    const route = (doc: GatewayConfig, id: string) => doc.routes.find((r) => r.resourceId === id)!;
    expect(route(after, first!.resourceId)).toBe(route(before, first!.resourceId));
    expect(route(after, third!.resourceId)).toBe(route(before, third!.resourceId));
    expect(route(after, second!.resourceId)).not.toBe(route(before, second!.resourceId));
    expect((route(after, second!.resourceId).policy as Record<string, unknown>).timeoutMs).toBe(12_345);
  });

  test("a change of every kind a route is made of reaches the document exactly", async () => {
    const [api, other] = await publishSome(2);
    const id = api!.resourceId;
    const pavel = api!.pavel;
    expectExact();

    // The resource's own policy, and a global rule above it.
    expect((await cp.call("PUT", `/api/resources/${id}/policy/units/timeoutMs`, { cookie: pavel, body: { value: 7_000 } })).status).toBe(200);
    expectExact();
    const rule = await addGlobalRule(cp, "timeoutMs", 5_000);
    expectExact();
    expect((await cp.call("PUT", `/api/policy/global/rules/${rule}/exceptions/${id}`, { cookie: alice, body: { kind: "value", value: 6_000, reason: "INFRA-1" } })).status).toBe(200);
    expect(cached(devTarget()).routes.map((r) => (r.policy as Record<string, unknown>).timeoutMs).sort()).toEqual([5_000, 6_000]);
    expectExact();
    const kept = (await globalRules(cp)).map((entry) => entry.id).reverse();
    expect((await cp.call("POST", "/api/policy/global/order?environment=dev", { cookie: alice, body: { rules: kept } })).status).toBe(200);
    expectExact();
    expect((await cp.call("DELETE", `/api/policy/global/rules/${rule}/exceptions/${id}`, { cookie: alice })).status).toBe(200);
    expectExact();
    expect((await cp.call("DELETE", `/api/policy/global/rules/${rule}`, { cookie: alice })).status).toBe(200);
    expectExact();

    // The binding and the route.
    expect((await cp.call("PUT", `/api/resources/${id}/binding`, { cookie: pavel, body: { environment: "dev", urls: ["http://127.0.0.1:8", "http://127.0.0.1:7"] } })).ok).toBe(true);
    expectExact();
    expect((await cp.call("PUT", `/api/resources/${id}/routes`, { cookie: pavel, body: { environment: "dev", host: "*", basePath: api!.basePath + "-moved" } })).ok).toBe(true);
    expectExact();

    // Product membership: a second product carrying both APIs.
    expect((await cp.call("POST", "/api/products", { cookie: pavel, body: { name: "inc-bundle", applicationId: "application_platform", resourceIds: [id, other!.resourceId] } })).status).toBe(201);
    expectExact();

    // A TLS exception and a body-capture window, which the build selects by the clock.
    const soon = new Date(Date.now() + 3_600_000).toISOString();
    cp.app.db.run(
      `INSERT INTO tls_exception (id, resource_id, environment, mode, reason, created_by, created_at, expires_at)
       VALUES ('tlsx_inc', ?, 'dev', 'insecure', 'test', 'test', ?, ?)`,
      [id, new Date().toISOString(), soon],
    );
    expectExact();
    expect(cached(devTarget()).routes.find((r) => r.resourceId === id)!.backend.tls.mode).toBe("insecure");
    cp.app.db.run("UPDATE tls_exception SET revoked_at = ? WHERE id = 'tlsx_inc'", [new Date().toISOString()]);
    expectExact();
    const opened = await cp.call("POST", "/api/logs/body-capture", {
      cookie: pavel,
      body: { resourceId: id, environment: "dev", reason: "INC-1: incremental-config test" },
    });
    expect(opened.ok).toBe(true);
    expectExact();

    // A deny rule takes the route out; its removal puts it back.
    denyRule(cp, { hostPattern: "127.0.0.1", reason: "test" });
    expect(expectExact().routes.length).toBe(0);
    cp.app.db.run("DELETE FROM egress_deny_rule");
    expect(expectExact().routes.length).toBe(2);

    // The resource itself, and a new revision released over the old one.
    expect((await cp.call("PATCH", `/api/resources/${id}`, { cookie: pavel, body: { description: "changed" } })).status).toBeLessThan(500);
    expectExact();
    expect((await cp.call("POST", `/api/resources/${id}/revisions`, { cookie: pavel, body: { spec: { swagger: "2.0", info: { title: "mini", version: "2.0.0" }, paths: { "/y": { get: { operationId: "getY", responses: { "200": { description: "ok" } } } } } } } })).ok).toBe(true);
    expect((await cp.call("POST", `/api/resources/${id}/releases`, { cookie: pavel, body: { revision: 2, environment: "dev" } })).ok).toBe(true);
    expectExact();
    expect(cached(devTarget()).routes.find((r) => r.resourceId === id)!.rev).toBe(2);
  });

  test("a render made for an instant in the past is not kept as the present one", async () => {
    await publishSome(1);
    const now = cached(devTarget());
    const earlier = cp.app.gatewayConfig.forTarget("dev", devTarget(), new Date(Date.now() - 60_000));
    expect(earlier.digest).toBe(buildConfig(cp.app.db, cp.app.kek, "dev", cp.app.config, devTarget(), new Date(Date.now() - 60_000)).digest);
    expect(cp.app.gatewayConfig.forTarget("dev", devTarget()).digest).toBe(now.digest);
  });

  describe("a mark that is missing", () => {
    /** A cache that compares every build, as production does once per interval. */
    const periodic = () => new GatewayConfigCache(cp.app.db, cp.app.kek, cp.app.config, { verify: "periodic", verifyIntervalMs: 0 });

    async function withUnmarkedEdit() {
      const [api] = await publishSome(1);
      expect((await cp.call("PUT", `/api/resources/${api!.resourceId}/policy/units/timeoutMs`, { cookie: api!.pavel, body: { value: 5_000 } })).status).toBe(200);
      return api!;
    }

    test("is found by the comparison, which serves the full build and forgets the cached routes", async () => {
      const api = await withUnmarkedEdit();
      const cache = periodic();
      const target = devTarget();
      cache.forTarget("dev", target);
      // The defect being simulated: a write the triggers do not see.
      cp.app.db.run("DROP TRIGGER mark_policy_entry_update");
      cp.app.db.run(
        "UPDATE policy_entry SET value_json = '6000' WHERE resource_id = ? AND environment = 'dev' AND unit_key = 'timeoutMs'",
        [api.resourceId],
      );
      const errors: string[] = [];
      const original = console.error;
      console.error = (message: string) => void errors.push(message);
      let served: GatewayConfig;
      try {
        served = cache.forTarget("dev", target);
      } finally {
        console.error = original;
      }
      expect(served.digest).toBe(full(target).digest);
      expect((served.routes[0]!.policy as Record<string, unknown>).timeoutMs).toBe(6_000);
      expect(cache.verification.mismatches).toBe(1);
      expect(cache.verification.lastMismatch).toContain(`route ${api.resourceId}`);
      expect(errors.join("\n")).toContain("differs from the full build");
    });

    test("found through one document, also drops the other documents built from the stale route", async () => {
      const api = await withUnmarkedEdit();
      // Each document is compared on its first build and then not again for an hour.
      const cache = new GatewayConfigCache(cp.app.db, cp.app.kek, cp.app.config, { verify: "periodic", verifyIntervalMs: 3_600_000 });
      const target = devTarget();
      cache.forEnvironment("dev");
      cp.app.db.run("DROP TRIGGER mark_policy_entry_update");
      cp.app.db.run(
        "UPDATE policy_entry SET value_json = '6000' WHERE resource_id = ? AND environment = 'dev' AND unit_key = 'timeoutMs'",
        [api.resourceId],
      );
      const timeoutOf = (doc: GatewayConfig) =>
        (doc.routes.find((r) => r.resourceId === api.resourceId)!.policy as Record<string, unknown>).timeoutMs;
      // Not due for a comparison, so built from the stale route and cached.
      expect(timeoutOf(cache.forEnvironment("dev"))).toBe(5_000);
      const original = console.error;
      console.error = () => {};
      try {
        // The gateway's own document is new to the cache, so it is compared, and the comparison fails.
        expect(timeoutOf(cache.forTarget("dev", target))).toBe(6_000);
      } finally {
        console.error = original;
      }
      expect(cache.verification.mismatches).toBe(1);
      expect(timeoutOf(cache.forEnvironment("dev"))).toBe(6_000);
    });

    test("fails the build outright under test", async () => {
      const api = await withUnmarkedEdit();
      const cache = new GatewayConfigCache(cp.app.db, cp.app.kek, cp.app.config, { verify: "always" });
      cache.forTarget("dev", devTarget());
      cp.app.db.run("DROP TRIGGER mark_policy_entry_update");
      cp.app.db.run(
        "UPDATE policy_entry SET value_json = '6000' WHERE resource_id = ? AND environment = 'dev' AND unit_key = 'timeoutMs'",
        [api.resourceId],
      );
      expect(() => cache.forTarget("dev", devTarget())).toThrow(/differs from the full build/);
    });
  });
});

describe("the delta", () => {
  test("rebuilds the document exactly, carrying only what changed", async () => {
    const [first, second] = await publishSome(2);
    const target = devTarget();
    const before = cached(target);
    cp.app.gatewayConfig.remember("dev", target, before);
    expect((await cp.call("PUT", `/api/resources/${second!.resourceId}/policy/units/timeoutMs`, { cookie: second!.pavel, body: { value: 9_000 } })).status).toBe(200);
    const after = cached(target);
    const delta = cp.app.gatewayConfig.deltaFor("dev", target, before.digest, after)!;
    expect(delta).not.toBeNull();
    expect(delta.routes.upsert.map((r) => (r as { resourceId: string }).resourceId)).toEqual([second!.resourceId]);
    expect(delta.routes.order).toEqual(after.routes.map((r) => r.resourceId));
    expect(delta.routes.order).toContain(first!.resourceId);
    const compact=cp.app.gatewayConfig.deltaFor("dev",target,before.digest,after,true)!;
    expect(compact.routes.reuseOrder).toBeTrue();
    expect(compact.subscriptions.order).toEqual([]);
    expect(canonicalDeltaText(compact)).toBe(canonicalJson(compact));
    expect(applyConfigDelta(before,JSON.parse(canonicalDeltaText(compact)))).toEqual({config:JSON.parse(canonicalJson(after))});
    expect(canonicalDeltaText(delta)).toBe(canonicalJson(delta));

    const applied = applyConfigDelta(JSON.parse(canonicalJson(before)), JSON.parse(canonicalDeltaText(delta)));
    expect("config" in applied).toBe(true);
    expect(canonicalJson((applied as { config: GatewayConfig }).config)).toBe(canonicalJson(after));
  });

  test("removes a route by leaving it out of the order", async () => {
    const [first, second] = await publishSome(2);
    const target = devTarget();
    const before = cached(target);
    cp.app.gatewayConfig.remember("dev", target, before);
    cp.app.db.run("DELETE FROM route_gateway WHERE resource_id = ?", [first!.resourceId]);
    const after = cached(target);
    expect(after.routes.map((r) => r.resourceId)).toEqual([second!.resourceId]);
    const delta = cp.app.gatewayConfig.deltaFor("dev", target, before.digest, after);
    // One of two routes changed membership and none changed content: under the share limit.
    expect(delta).not.toBeNull();
    const applied = applyConfigDelta(before, delta!) as { config: GatewayConfig };
    expect(applied.config.digest).toBe(after.digest);
  });

  test("is refused when it does not reproduce its digest, names an unknown element or the wrong base", async () => {
    const [, second] = await publishSome(2);
    const target = devTarget();
    const before = cached(target);
    cp.app.gatewayConfig.remember("dev", target, before);
    await cp.call("PUT", `/api/resources/${second!.resourceId}/policy/units/timeoutMs`, { cookie: second!.pavel, body: { value: 9_100 } });
    const after = cached(target);
    const delta = JSON.parse(canonicalJson(cp.app.gatewayConfig.deltaFor("dev", target, before.digest, after))) as ConfigDelta;

    const tampered = structuredClone(delta);
    (tampered.routes.upsert[0] as { policy: Record<string, unknown> }).policy.timeoutMs = 1;
    expect(applyConfigDelta(before, tampered)).toEqual({ refused: expect.stringContaining("reproduced") });

    const unknown = structuredClone(delta);
    unknown.routes.order.push("res_nobody");
    expect(applyConfigDelta(before, unknown)).toEqual({ refused: expect.stringContaining("res_nobody") });

    const twice = structuredClone(delta);
    twice.routes.order.push(twice.routes.order[0]!);
    expect(applyConfigDelta(before, twice)).toEqual({ refused: expect.stringContaining("twice") });

    expect(applyConfigDelta(after, delta)).toEqual({ refused: expect.stringContaining("not the active") });

    const reserved = structuredClone(delta);
    reserved.set.routes = [];
    expect(applyConfigDelta(before, reserved)).toEqual({ refused: expect.stringContaining("reserved") });

    // Off the wire, so a missing or mistyped member is refused, never thrown.
    const mangle = (change: (d: Record<string, any>) => void) => {
      const copy = structuredClone(delta) as unknown as Record<string, any>;
      change(copy);
      return applyConfigDelta(before, copy as unknown as ConfigDelta);
    };
    for (const change of [
      (d: Record<string, any>) => delete d.routes,
      (d: Record<string, any>) => (d.subscriptions = null),
      (d: Record<string, any>) => (d.routes.order = "res_a"),
      (d: Record<string, any>) => (d.routes.order = [1]),
      (d: Record<string, any>) => (d.subscriptions.upsert = {}),
      (d: Record<string, any>) => (d.routes.upsert = [null]),
      (d: Record<string, any>) => (d.routes.upsert = [{ resourceId: 7 }]),
      (d: Record<string, any>) => delete d.unset,
      (d: Record<string, any>) => (d.set = []),
      (d: Record<string, any>) => delete d.base,
    ]) {
      expect(mangle(change)).toEqual({ refused: expect.any(String) });
    }
    expect(applyConfigDelta(before, null as unknown as ConfigDelta)).toEqual({ refused: "malformed delta: not an object" });
  });

  test("is not sent for a base this process never served, nor when most of the document changed", async () => {
    const apis = await publishSome(2);
    const target = devTarget();
    const before = cached(target);
    expect(cp.app.gatewayConfig.deltaFor("dev", target, before.digest, before)).toBeNull();
    expect(cp.app.gatewayConfig.deltaFor("dev", target, "sha256:never", before)).toBeNull();
    cp.app.gatewayConfig.remember("dev", target, before);
    for (const api of apis) {
      await cp.call("PUT", `/api/resources/${api.resourceId}/policy/units/timeoutMs`, { cookie: api.pavel, body: { value: 8_000 } });
    }
    expect(cp.app.gatewayConfig.deltaFor("dev", target, before.digest, cached(target))).toBeNull();
  });
});

/**
 * A delta from `base` to `next`, written out member by member the way the control plane's delta is:
 * changed top-level members are `set`, vanished ones `unset`, and each keyed list gives its order and
 * the elements that differ. Built here only for the Rust poll loop's pair, where the control plane's own
 * cache is not in play; {@link applyConfigDelta} is what checks it.
 */
function deltaBetween(base: GatewayConfig, next: GatewayConfig): ConfigDelta {
  const before = base as unknown as Record<string, unknown>;
  const after = next as unknown as Record<string, unknown>;
  const skipped = new Set(["digest", "generatedAt", "routes", "subscriptions"]);
  const set: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(after)) {
    if (!skipped.has(key) && canonicalJson(value) !== canonicalJson(before[key])) set[key] = value;
  }
  const unset = Object.keys(before).filter((key) => !skipped.has(key) && after[key] === undefined);
  const keyed = (member: "routes" | "subscriptions", field: string) => {
    const was = (before[member] as Array<Record<string, unknown>>) ?? [];
    const now = (after[member] as Array<Record<string, unknown>>) ?? [];
    return {
      order: now.map((element) => String(element[field])),
      upsert: now.filter((element) => {
        const known = was.find((item) => item[field] === element[field]);
        return canonicalJson(element) !== canonicalJson(known ?? null);
      }),
    };
  };
  return {
    base: base.digest,
    digest: next.digest,
    generatedAt: next.generatedAt,
    set,
    unset,
    routes: keyed("routes", "resourceId"),
    subscriptions: keyed("subscriptions", "id"),
  } as unknown as ConfigDelta;
}

/**
 * The Rust gateway's fixture (`data-plane-rust/src/config_delta.rs`), made here by the control
 * plane's own serialisation. The values are chosen to be where two JSON implementations disagree —
 * non-ASCII and control characters, U+2028, a key that sorts differently by code unit than by code
 * point, numbers JavaScript prints in exponent form — so a gateway that re-serialised anything
 * instead of joining the bytes it was sent would fail on them.
 */
function rustFixture() {
  const route = (resourceId: string, basePath: string, extra: Record<string, unknown> = {}) => ({
    resourceId,
    basePath,
    text: "é \u0001\"\\/ 𝄞",
    numbers: [0.1, 1e21, 1e-7, -0, 123456789012345680000, 5e-324],
    nested: { "ﬁ": 1, "\u{1F600}": 2, z: [true, null] },
    ...extra,
  });
  const document = (body: Record<string, unknown>, generatedAt: string) => {
    const digest = digestOf(body);
    return JSON.parse(canonicalJson({ ...body, digest, generatedAt })) as GatewayConfig;
  };
  const baseBody = {
    configVersion: 8,
    environment: "dev",
    limits: { xml: { maxDepth: 64 } },
    settings: { maxBodyBytes: 1048576 },
    routes: [route("res_a", "/a"), route("res_b", "/b"), route("res_c", "/c")],
    subscriptions: [{ id: "sub_1", keyHashes: ["sha256:x"] }, { id: "sub_2", keyHashes: [] }],
    certificates: [],
    trustAnchors: [],
    references: { issuers: { "ünï": { issuer: "https://idp.example/" } } },
    errors: [{ resourceId: "res_c", detail: "x" }],
  };
  const base = document(baseBody, "2026-12-08T10:00:00.000Z");
  const nextBody = {
    ...baseBody,
    settings: { maxBodyBytes: 2097152 },
    routes: [route("res_d", "/0"), route("res_a", "/a"), route("res_b", "/b2", { weight: 3 })],
    subscriptions: [{ id: "sub_2", keyHashes: ["sha256:y"] }],
  } as Record<string, unknown>;
  delete nextBody.errors;
  const expected = document(nextBody, "2026-12-08T10:00:05.000Z");
  const delta: ConfigDelta = {
    base: base.digest,
    digest: expected.digest,
    generatedAt: expected.generatedAt,
    set: { settings: nextBody.settings },
    unset: ["errors"],
    routes: { order: ["res_d", "res_a", "res_b"], upsert: [(nextBody.routes as unknown[])[0], (nextBody.routes as unknown[])[2]] },
    subscriptions: { order: ["sub_2"], upsert: [(nextBody.subscriptions as unknown[])[0]] },
  };
  return { base, delta, expected };
}

test("the Rust gateway's delta fixture is what this control plane produces", async () => {
  const { base, delta, expected } = rustFixture();
  // The TypeScript gateway's reading of the same bytes agrees.
  const applied = applyConfigDelta(base, JSON.parse(canonicalDeltaText(delta))) as { config: GatewayConfig };
  expect(canonicalJson(applied.config)).toBe(canonicalJson(expected));

  const text =
    `{"base":${JSON.stringify(canonicalDocumentText(base))},"baseDigest":${JSON.stringify(base.digest)},` +
    `"delta":${canonicalDeltaText(delta)},"expected":${JSON.stringify(canonicalDocumentText(expected))},` +
    `"expectedDigest":${JSON.stringify(expected.digest)}}\n`;
  const path = new URL("../data-plane-rust/src/testdata/config_delta.json", import.meta.url);
  if (process.env.UPDATE_FIXTURES === "1") await Bun.write(path, text);
  // Compared with line endings folded: a checkout with `core.autocrlf` writes CRLF, and git stores LF.
  expect((await Bun.file(path).text()).replace(/\r\n/g, "\n")).toBe(text);
});

describe("the poll", () => {
  test("answers an instance that asks with a delta against what it holds, and anyone else in full", async () => {
    const [, second] = await publishSome(2);
    const first = await poll(cp, { acceptsDelta: true });
    expect(first.config).not.toBeNull();
    const base = first.config!;

    await cp.call("PUT", `/api/resources/${second!.resourceId}/policy/units/timeoutMs`, { cookie: second!.pavel, body: { value: 11_000 } });

    const plain = await poll(cp, { activeDigest: base.digest });
    expect(plain.config).not.toBeNull();
    expect(plain.payload!.delta).toBeUndefined();

    const asked = await poll(cp, { activeDigest: base.digest, acceptsDelta: true });
    expect(asked.payload!.unchanged).toBe(false);
    expect(asked.payload!.config).toBeUndefined();
    const delta = asked.payload!.delta as ConfigDelta;
    expect(delta.base).toBe(base.digest);
    expect(delta.digest).toBe(asked.payload!.digest);
    const applied = applyConfigDelta(base, delta) as { config: GatewayConfig };
    expect(applied.config.digest).toBe(plain.config!.digest);
    expect(canonicalJson(applied.config)).toBe(canonicalJson({ ...plain.config!, generatedAt: applied.config.generatedAt }));

    const caughtUp = await poll(cp, { activeDigest: applied.config.digest, acceptsDelta: true });
    expect(caughtUp.payload!.unchanged).toBe(true);
    expect(caughtUp.payload!.delta).toBeUndefined();

    const ready = (await (await cp.call("GET", "/readyz")).json()) as {
      configDelivery: { full: number; fullBytes: number; delta: number; deltaBytes: number };
    };
    expect(ready.configDelivery.full).toBe(2);
    expect(ready.configDelivery.delta).toBe(1);
    expect(ready.configDelivery.deltaBytes).toBeLessThan(ready.configDelivery.fullBytes / 2);
  });

  test("answers in full when the base is one this process does not know", async () => {
    await publishSome(1);
    const answer = await poll(cp, { activeDigest: "sha256:from-a-previous-process", acceptsDelta: true });
    expect(answer.config).not.toBeNull();
    expect(answer.payload!.delta).toBeUndefined();
  });

  test("after a gateway refuses a delta, the control plane answers its next poll in full", async () => {
    // The gateway's half (applying the delta, and asking for the whole document after a refused one) is
    // data-plane-rust/src/tests/incremental.rs, on the documents the producer below writes.
    const [, second] = await publishSome(2);
    const base = (await poll(cp, { acceptsDelta: true })).config!;
    await cp.call("PUT", `/api/resources/${second!.resourceId}/policy/units/timeoutMs`, { cookie: second!.pavel, body: { value: 13_000 } });

    const asked = await poll(cp, { activeDigest: base.digest, acceptsDelta: true });
    expect(asked.payload!.delta).toBeDefined();

    // Refused, so the gateway no longer says it accepts a delta: the answer is the whole document.
    const whole = await poll(cp, { activeDigest: base.digest });
    expect(whole.config).not.toBeNull();
    expect(whole.payload!.delta).toBeUndefined();
    expect(whole.config!.digest).toBe(full(devTarget()).digest);
  });

  test("the documents the Rust poll loop loads: a base, the document after a change, and the delta between them", async () => {
    const [, second] = await publishSome(2);
    const norm = new Normaliser();
    const base = norm.document((await poll(cp)).config as unknown as Record<string, unknown>) as unknown as GatewayConfig;
    await cp.call("PUT", `/api/resources/${second!.resourceId}/policy/units/timeoutMs`, { cookie: second!.pavel, body: { value: 11_000 } });
    const expected = norm.document((await poll(cp)).config as unknown as Record<string, unknown>) as unknown as GatewayConfig;

    // Built from the normalised pair, so the digests the delta names are the ones the gateway holds.
    const delta = deltaBetween(base, expected);
    // The shared oracle agrees: applying the delta to the base is the next document, byte for byte.
    expect(canonicalJson((applyConfigDelta(base, delta) as { config: GatewayConfig }).config)).toBe(canonicalJson(expected));

    await writeFixture("incremental_base", base, "test/incremental-config.test.ts");
    await writeFixture("incremental_expected", expected, "test/incremental-config.test.ts");
    await writeFixture("incremental_delta", delta, "test/incremental-config.test.ts");
  });

  test("/readyz reports the comparisons, without the detail", async () => {
    await publishSome(1);
    expectExact();
    const ready = (await (await cp.call("GET", "/readyz")).json()) as { configVerification: Record<string, unknown> };
    expect(ready.configVerification.mode).toBe("always");
    expect(Number(ready.configVerification.checks)).toBeGreaterThan(0);
    expect(ready.configVerification.mismatches).toBe(0);
    expect(ready.configVerification).not.toHaveProperty("lastMismatch");
  });
});
