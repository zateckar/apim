import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { buildConfig } from "../control-plane/src/config-build.ts";
import { makeCp, publishApi, startBackend, type TestCp } from "./helpers.ts";
import { validateDocument } from "../shared/policy.ts";

/**
 * One rule for what a policy may do, judged the same way on every path that writes or serves it
 * (`control-plane/src/policy-authority.ts`). Review 2026-12-11 §P1–§P3 and §P-T.
 *
 * The fixture is one policy and one environment, sent through each path that answers for it:
 *
 *  - the per-unit writer (`PUT …/policy/units/<unit>`), as the owner and as an administrator;
 *  - the configuration build, which is what the gateway is given;
 *  - the release planner (`POST …/releases?dryRun=1`), which judges a promotion before it is sent.
 *
 * Where a path refuses a policy, the others must refuse it too, and where one accepts it, they all
 * do. That agreement is what the shared function exists to guarantee, so it is what these assert.
 */

let cp: TestCp;
let backend: ReturnType<typeof startBackend>;

beforeEach(() => {
  cp = makeCp();
  backend = startBackend();
});
afterEach(() => {
  backend.stop();
  cp.close();
});

const KEY_HEADER = { in: "header" as const, name: "X-Api-Key" };
const RATE_LIMIT = { calls: 5, periodSec: 60, per: "instance", by: "subscription", scope: "route", emitHeaders: true };

describe("§P3: a promotion judges the policy the gateway will serve", () => {
  test("a local rate limit that the environment's subscription key satisfies is accepted by every path", async () => {
    // The key is a global rule in DEV and TEST: an owner's API carries only its own rate limit.
    // Path 1: the per-unit writer, as the owner. A rate limit counts by subscription, and the subscription
    // key it counts against comes from the environment; refused before §P3 only when a plan looked at rows.
    const api = await publishApi(cp, {
      backendUrl: backend.url,
      basePath: "/agree",
      subscribe: false,
      policy: { "auth.subscriptionKey": KEY_HEADER, rateLimit: RATE_LIMIT },
    });
    expect(api.resourceId).toBeTruthy();

    // Path 2: the configuration build, which is what the gateway is handed. The route is served, and no
    // error is reported for it.
    const built = buildConfig(cp.app.db, cp.app.kek, "dev", cp.app.config);
    const route = built.routes.find((r) => r.resourceId === api.resourceId);
    expect(route).toBeDefined();
    expect((route!.policy as Record<string, unknown>).rateLimit).toBeDefined();
    expect(built.errors.filter((e) => e.resourceId === api.resourceId)).toEqual([]);

    // Path 3: the release planner. Judged as the destination stage would serve it: no invalid merge, and
    // no warning that the route is open, because TEST attaches the key.
    const plan = await (
      await cp.call("POST", `/api/resources/${api.resourceId}/releases?dryRun=1`, {
        cookie: api.pavel,
        body: { revision: 1, environment: "test" },
      })
    ).json();
    const codes = (plan.plan.blockers as Array<{ code: string }>).map((b) => b.code);
    expect(codes).not.toContain("invalid-merge");
    expect(plan.plan.warnings).not.toContain(
      "no authentication policy attached in test: this route is open to anyone who can reach the gateway",
    );
  });
});

describe("§P2: the requirement for a subscription key is an administrator's, on every path", () => {
  test("an owner may not switch the key off by listing it in disabled, and an administrator is sent to an exception", async () => {
    const api = await publishApi(cp, {
      backendUrl: backend.url,
      basePath: "/key-off",
      subscribe: false,
      policy: { "auth.subscriptionKey": KEY_HEADER },
    });
    const off = await cp.call("PUT", `/api/resources/${api.resourceId}/policy/units/disabled`, {
      cookie: api.pavel,
      body: { value: ["auth.subscriptionKey"] },
    });
    expect(off.status).toBe(403);
    expect((await off.json()).detail).toContain("An administrator switches a global rule off for one API with an exception");

    // The gateway would be given the route with no key: the owner's refusal is the only thing keeping it so.
    const served = buildConfig(cp.app.db, cp.app.kek, "dev", cp.app.config).routes.find(
      (r) => r.resourceId === api.resourceId,
    )!;
    expect((served.policy as Record<string, unknown>)["auth.subscriptionKey"]).toEqual(KEY_HEADER);

    const alice = await cp.login("alice");
    const adminOff = await cp.call("PUT", `/api/resources/${api.resourceId}/policy/units/disabled`, {
      cookie: alice,
      body: { value: ["auth.subscriptionKey"] },
    });
    expect(adminOff.status).toBe(409);
    expect((await adminOff.json()).detail).toContain("with an exception");
  });

  test("an owner may not delete the key unit, because the API has none of its own", async () => {
    const api = await publishApi(cp, {
      backendUrl: backend.url,
      basePath: "/key-delete",
      subscribe: false,
      policy: { "auth.subscriptionKey": KEY_HEADER },
    });
    const del = await cp.call(
      "DELETE",
      `/api/resources/${api.resourceId}/policy/units/${encodeURIComponent("auth.subscriptionKey")}`,
      { cookie: api.pavel },
    );
    expect(del.status).toBe(409);
    expect((await del.json()).detail).toContain("global rule");
  });

  test("an owner's unit write that changes the key is refused, and an unrelated one is not", async () => {
    const api = await publishApi(cp, {
      backendUrl: backend.url,
      basePath: "/key-change",
      subscribe: false,
      policy: { "auth.subscriptionKey": KEY_HEADER },
    });
    const changed = await cp.call(
      "PUT",
      `/api/resources/${api.resourceId}/policy/units/${encodeURIComponent("auth.subscriptionKey")}`,
      { cookie: api.pavel, body: { value: { in: "header", name: "X-Other-Key" } } },
    );
    expect(changed.status).toBe(403);

    const unrelated = await cp.call("PUT", `/api/resources/${api.resourceId}/policy/units/timeoutMs`, {
      cookie: api.pavel,
      body: { value: 4000 },
    });
    expect(unrelated.status).toBe(200);
  });
});

describe("§P1: a route names only its own application's credentials", () => {
  test("an owner's write naming another application's credential is refused", async () => {
    const api = await publishApi(cp, { backendUrl: backend.url, basePath: "/foreign-write", subscribe: false });
    // The route is owned by `application_platform`; `application_orders` owns the credential it names.
    const response = await cp.call("PUT", `/api/resources/${api.resourceId}/policy/units/auth.basic`, {
      cookie: api.pavel,
      body: { value: { credentialRef: "app:application_orders:backend", realm: "orders" } },
    });
    expect(response.status).toBe(400);
    expect((await response.json()).detail).toContain("another application's credential");
  });

  test("a policy that reaches the build naming another application's credential is not served, and its secret is not handed over", async () => {
    const api = await publishApi(cp, { backendUrl: backend.url, basePath: "/foreign-build", subscribe: false });
    // Stored behind the API's back, as a hand-edited database or a carried policy could leave it.
    cp.app.db.run(
      `INSERT INTO policy_entry (resource_id, environment, unit_key, value_json, origin, updated_by, updated_at)
       VALUES (?, 'dev', 'auth.basic', ?, 'local', 'test', '2026-12-11T00:00:00Z')`,
      [api.resourceId, JSON.stringify({ credentialRef: "app:application_orders:backend", realm: "orders" })],
    );

    const built = buildConfig(cp.app.db, cp.app.kek, "dev", cp.app.config);
    expect(built.routes.some((r) => r.resourceId === api.resourceId)).toBe(false);
    const error = built.errors.find((e) => e.resourceId === api.resourceId);
    expect(error?.detail).toContain("another application's credential");
    expect(Object.keys(built.references.secretHashes)).not.toContain("app:application_orders:backend");
  });
});

describe("§K8: a name that is an object's own property resolves to nothing in the build", () => {
  test("an issuer named like Object's member is absent, and the build reports it rather than throwing", async () => {
    const api = await publishApi(cp, {
      backendUrl: backend.url,
      basePath: "/k8-issuer",
      subscribe: false,
    });
    // Refused where it is written, now that a write is held to the integrations file; so the row is
    // put there directly, as one written before that rule would be.
    const refused = await cp.call("PUT", `/api/resources/${api.resourceId}/policy/units/auth.jwt`, {
      cookie: api.pavel,
      body: { value: { issuerRef: "constructor" } },
    });
    expect(refused.status).toBe(400);
    expect((await refused.json()).detail).toContain('no token issuer "constructor"');
    cp.app.db.run(
      `INSERT INTO policy_entry (resource_id, environment, unit_key, value_json, origin, updated_by, updated_at)
       VALUES (?, 'dev', 'auth.jwt', '{"issuerRef":"constructor"}', 'local', 'test', '2026-01-01T00:00:00.000Z')`,
      [api.resourceId],
    );
    const built = buildConfig(cp.app.db, cp.app.kek, "dev", cp.app.config);
    expect(Object.keys(built.references.issuers)).not.toContain("constructor");
    const error = built.errors.find((e) => e.resourceId === api.resourceId);
    expect(error?.detail).toContain('"constructor"');
  });
});

describe("§P-T: a template may not copy the subscription key out of the query", () => {
  test("a template reading the key's query parameter is refused, and one reading another parameter is not", () => {
    const keyInQuery = { in: "query", name: "api_key" };
    expect(
      validateDocument({
        "auth.subscriptionKey": keyInQuery,
        "headers.response": { set: { "X-Key": "${query.api_key}" } },
      }),
    ).toEqual([
      expect.stringContaining("${query.api_key} reads the subscription key's query parameter"),
    ]);
    expect(
      validateDocument({
        "auth.subscriptionKey": keyInQuery,
        "headers.response": { set: { "X-Page": "${query.page}" } },
      }),
    ).toEqual([]);
  });

  test("forwardCredentials lets the key's query parameter through, as it does for a header", () => {
    expect(
      validateDocument({
        "auth.subscriptionKey": { in: "query", name: "api_key", forwardCredentials: true },
        "headers.response": { set: { "X-Key": "${query.api_key}" } },
      }),
    ).toEqual([]);
  });
});
