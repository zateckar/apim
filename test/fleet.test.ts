import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { fleetApplied } from "../control-plane/src/operations.ts";
import { makeCp, poll, publishApi, type TestCp } from "./helpers.ts";
import { FIXTURE_ORIGIN, Normaliser, writeFixture } from "./fixtures.ts";

/**
 * G3. Design section 8.5 keys the poll on `gateway_instance`, so "more gateways" is more rows in
 * that table plus one process each. An instance token is a credential: minted admin-only, shown
 * once, revocable, and capped per target.
 */
let cp: TestCp;

beforeEach(() => {
  cp = makeCp();
});
afterEach(() => {
  cp.close();
});

describe("instance tokens", () => {
  test("minting is admin-only and the token is shown exactly once", async () => {
    const pavel = await cp.login("pavel");
    const refused = await cp.call("POST", "/api/targets/dev/instances", {
      cookie: pavel,
      body: { name: "dev-9" },
    });
    expect(refused.status).toBe(403);

    const alice = await cp.login("alice");
    const minted = await cp.call("POST", "/api/targets/dev/instances", {
      cookie: alice,
      body: { name: "dev-9" },
    });
    expect(minted.status).toBe(201);
    const body = await minted.json();
    expect(body.token).toMatch(/^gwt_/);
    expect(minted.headers.get("cache-control")).toBe("no-store");

    // Only the hash is stored, so the token cannot be recovered from the list.
    const listed = await (
      await cp.call("GET", "/api/targets/dev/instances", { cookie: alice })
    ).json();
    const found = listed.items.find((i: { id: string }) => i.id === body.id);
    expect(found.name).toBe("dev-9");
    expect(JSON.stringify(found)).not.toContain(body.token);

    // And it works.
    expect((await poll(cp, { token: body.token })).response.status).toBe(200);
  });

  test("names are validated, duplicates rejected, and the per-target cap enforced", async () => {
    const alice = await cp.login("alice");
    const bad = await cp.call("POST", "/api/targets/dev/instances", {
      cookie: alice,
      body: { name: "Dev 9!" },
    });
    expect(bad.status).toBe(400);

    await cp.call("POST", "/api/targets/dev/instances", { cookie: alice, body: { name: "dev-9" } });
    const duplicate = await cp.call("POST", "/api/targets/dev/instances", {
      cookie: alice,
      body: { name: "dev-9" },
    });
    expect(duplicate.status).toBe(409);

    const capped = makeCp({ maxInstancesPerTarget: 2 });
    try {
      const admin = await capped.login("alice");
      // The seed already created dev-1 and dev-2.
      const over = await capped.call("POST", "/api/targets/dev/instances", {
        cookie: admin,
        body: { name: "dev-3" },
      });
      expect(over.status).toBe(409);
      expect((await over.json()).detail).toContain("MAX_INSTANCES_PER_TARGET");
    } finally {
      capped.close();
    }
  });

  test("revoking one gateway stops only that one", async () => {
    const alice = await cp.login("alice");
    const second = await (
      await cp.call("POST", "/api/targets/dev/instances", { cookie: alice, body: { name: "dev-9" } })
    ).json();

    expect((await poll(cp, { token: cp.token })).response.status).toBe(200);
    expect((await poll(cp, { token: second.token })).response.status).toBe(200);

    const revoked = await cp.call("DELETE", `/api/instances/${second.id}`, { cookie: alice });
    expect(revoked.status).toBe(200);
    expect((await revoked.json()).effective).toContain("next poll");

    expect((await poll(cp, { token: second.token })).response.status).toBe(401);
    expect((await poll(cp, { token: cp.token })).response.status).toBe(200);
  });

  test("a revoked gateway's token is refused by the control plane, and the rest of the fleet still polls", async () => {
    // The gateway half (503 for the revoked instance, the other still serving) is
    // data-plane/src/tests/fleet.rs; here the control plane refuses the revoked token and answers the live one.
    const api = await publishApi(cp, {
      backendUrl: FIXTURE_ORIGIN,
      basePath: "/fleet",
      policy: { rewrite: { stripBasePath: true } },
    });
    const alice = await cp.login("alice");
    const second = await (
      await cp.call("POST", "/api/targets/dev/instances", {
        cookie: alice,
        body: { name: "dev-9" },
      })
    ).json();
    expect((await poll(cp, { name: "two", token: second.token })).response.status).toBe(200);

    await cp.call("DELETE", `/api/instances/${second.id}`, { cookie: alice });
    // Design section 8.5: revocation always fails closed; the revoked token is refused from its next poll.
    expect((await poll(cp, { name: "two", token: second.token })).response.status).toBe(401);
    expect((await poll(cp, { name: "one" })).response.status).toBe(200);
    expect(api.resourceId).toBeTruthy();
  });

  test("the document the gateway loads: the fleet route", async () => {
    // A fixed name: the default is generated, and the fixture must be the same from run to run.
    const fleet = await publishApi(cp, {
      backendUrl: FIXTURE_ORIGIN,
      name: "fleet",
      basePath: "/fleet",
      policy: { rewrite: { stripBasePath: true } },
    });
    const norm = new Normaliser();
    norm.key(fleet.key!, "sk_dev_fixture_fleet");
    const { config } = await poll(cp);
    await writeFixture("fleet", norm.document(config as unknown as Record<string, unknown>), "test/fleet.test.ts");
  });
});

describe("the fleet view", () => {
  test("environments report their targets and live instance counts", async () => {
    const alice = await cp.login("alice");
    const body = await (await cp.call("GET", "/api/environments", { cookie: alice })).json();
    expect(body.chain).toEqual(["dev", "test", "prod"]);
    const byEnv = Object.fromEntries(
      body.items.map((i: { environment: string; instances: number }) => [i.environment, i]),
    );
    // The seed mints two gateways in dev and one each in test and prod.
    expect(byEnv.dev.instances).toBe(2);
    expect(byEnv.test.instances).toBe(1);
    expect(byEnv.prod.instances).toBe(1);
    expect(byEnv.dev.liveInstances).toBe(0);
    expect(byEnv.dev.maxInstances).toBe(16);
  });

  test("in-sync becomes true only once every live instance reports the current digest", async () => {
    await publishApi(cp, { backendUrl: "http://127.0.0.1:9999" });
    const alice = await cp.login("alice");
    const first = await poll(cp);

    // The digest was delivered, but the instance has not yet said it activated it.
    let health = await (await cp.call("GET", "/api/targets/dev/health", { cookie: alice })).json();
    expect(health.inSync).toBe(false);

    // The lag is exactly one poll (design section 8.7, v1 finding I3).
    await poll(cp, { activeDigest: first.config!.digest });
    health = await (await cp.call("GET", "/api/targets/dev/health", { cookie: alice })).json();
    expect(health.inSync).toBe(true);
    expect(health.liveInstances).toBe(2);
    expect(health.routes).toBe(1);
  });

  test("replicas that hold the digest but report a coverage block have not applied the change (review 2026-12-11 §Q1)", async () => {
    await publishApi(cp, { backendUrl: "http://127.0.0.1:9999" });
    const alice = await cp.login("alice");
    const digest = (await poll(cp)).config!.digest;
    // Both DEV replicas, as the seed minted them: each holds the digest, and each reports what the
    // gateway reports while it serves a partial snapshot (`/readyz` is 503 for it).
    const replicas = cp.instances.filter((i) => i.environment === "dev");
    expect(replicas.length).toBeGreaterThanOrEqual(2);
    const block = "this gateway version cannot serve all of it: 1 route and 0 operations not supported";
    for (const replica of replicas) {
      await poll(cp, { token: replica.token, name: replica.name, activeDigest: digest, activationBlocked: block });
    }

    // The digest agrees everywhere, and the fleet still has not applied the change: the operation
    // that promises it reached the fleet must keep waiting, and the fleet view must not say "in sync".
    let health = await (await cp.call("GET", "/api/targets/dev/health", { cookie: alice })).json();
    expect(health.inSync).toBe(false);
    expect(health.gateways[0].blockedReplicas).toBe(replicas.length);
    expect(health.gateways[0].behindReplicas).toBe(replicas.length);
    expect(fleetApplied(cp.app, "dev")).toBe(false);

    // Once each replica serves the document whole, the same digests are the change having reached it.
    for (const replica of replicas) {
      await poll(cp, { token: replica.token, name: replica.name, activeDigest: digest });
    }
    health = await (await cp.call("GET", "/api/targets/dev/health", { cookie: alice })).json();
    expect(health.inSync).toBe(true);
    expect(health.gateways[0].blockedReplicas).toBe(0);
    expect(fleetApplied(cp.app, "dev")).toBe(true);
  });

  test("the rendered config is admin-only, because it is the estate in one document", async () => {
    const api = await publishApi(cp, {
      backendUrl: "http://127.0.0.1:9999",
      policy: { "auth.subscriptionKey": { in: "header", name: "X-Api-Key" } },
    });
    const asPavel = await cp.call("GET", "/api/environments/dev/config", { cookie: api.pavel });
    expect(asPavel.status).toBe(403);

    const asAdmin = await cp.call("GET", "/api/environments/dev/config", {
      cookie: await cp.login("alice"),
    });
    expect(asAdmin.status).toBe(200);
    const config = await asAdmin.json();
    // Hashes, never keys: plaintext does not leave the control plane even for an admin read.
    expect(JSON.stringify(config)).not.toContain(api.key!);
    expect(config.subscriptions[0].keyHashes[0]).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  test("the poll records the instance's process report for the fleet view", async () => {
    await poll(cp, { requestsTotal: 42 });
    const alice = await cp.login("alice");
    const instances = await (
      await cp.call("GET", "/api/telemetry/instances?environment=dev", { cookie: alice })
    ).json();
    const reporting = instances.items.find((i: { process: unknown }) => i.process !== null);
    expect(reporting.process.requestsTotal).toBe(42);
    expect(reporting.process.droppedSeries).toBe(0);
    expect(reporting.process.runId).toBe("run_test");
  });
});
