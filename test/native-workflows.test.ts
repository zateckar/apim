import { afterEach, describe, expect, test } from "bun:test";
import { makeCp, type TestCp, MINI_SPEC } from "./helpers.ts";
import { runDueJobs } from "../control-plane/src/jobs.ts";
import { buildConfig } from "../control-plane/src/config-build.ts";
import { duePromotions } from "../control-plane/src/promotion-calendar.ts";
import { runOperations } from "../control-plane/src/operations.ts";
import { hashToken } from "../control-plane/src/crypto.ts";
import { CONFIG_VERSION } from "../shared/config-doc.ts";
let cp: TestCp;
afterEach(() => cp?.close());
function setup() {
  cp = makeCp();
  return cp;
}
async function call(
  method: string,
  path: string,
  user: string,
  body?: unknown,
  headers: Record<string, string> = {},
) {
  return cp.call(method, path, { cookie: await cp.login(user), body, headers });
}
async function publish(name = "sample") {
  const response = await call(
    "POST",
    "/api/publish",
    "pavel",
    {
      applicationId: "application_platform",
      name,
      productName: `${name}-product`,
      backendUrl: "http://127.0.0.1:9999",
      // Every published thing is classified, and the domain is the first segment of its path, so
      // this API answers on `/it/<name>` rather than `/<name>`.
      domain: "IT",
      subdomain: "Solution",
      spec: MINI_SPEC,
    },
    { "idempotency-key": name },
  );
  expect(response.status).toBe(202);
  return response.json();
}
/** Acknowledge the current configuration on every gateway in `environment`, or only on `only`. */
async function ack(environment: string, only?: string[]) {
  const instances = cp.app.db
    .query<{ id: string; name: string }, [string]>(
      "SELECT gi.id,gi.name FROM gateway_instance gi JOIN target t ON t.id=gi.target_id WHERE t.environment=?",
    )
    .all(environment)
    .filter((instance) => !only || only.includes(instance.name));
  const digest = buildConfig(
    cp.app.db,
    cp.app.kek,
    environment,
    cp.app.config,
  ).digest;
  for (const instance of instances) {
    const token = `test-${instance.id}`;
    cp.app.db.run("UPDATE gateway_instance SET token_hash=? WHERE id=?", [
      hashToken(token),
      instance.id,
    ]);
    const response = await cp.call("POST", "/api/gateway/poll", {
      headers: { authorization: `Bearer ${token}` },
      body: {
        wireVersion: CONFIG_VERSION,
        instance: {
          name: instance.name,
          runId: "native-test",
          startedAt: new Date().toISOString(),
          activeDigest: digest,
          requestsTotal: 0,
          process: {},
        },
      },
    });
    expect(response.status).toBe(200);
  }
  runOperations(cp.app);
}
function stateOf(operationId: string): string {
  return cp.app.db
    .query<{ state: string }, [string]>("SELECT state FROM operation WHERE id=?")
    .get(operationId)!.state;
}
function releasesIn(resourceId: string, environment: string) {
  return cp.app.db
    .query<{ revision_id: string; state: string }, string[]>(
      "SELECT revision_id,state FROM release WHERE resource_id=? AND environment=?",
    )
    .all(resourceId, environment);
}
describe("native application workflows", () => {
  test("rejected subscriptions can be requested again without losing decision history", async () => {
    setup();
    const op = await publish();
    runDueJobs(cp.app);
    await ack("dev");
    const product = cp.app.db
      .query<{ product_id: string }, [string]>(
        "SELECT product_id FROM product_member WHERE resource_id=?",
      )
      .get(op.resourceId)!;
    const body = {
      applicationId: "application_orders",
      productId: product.product_id,
      environment: "dev",
      purpose: "Initial request",
    };
    const first = await (
      await call("POST", "/api/subscriptions", "clara", body)
    ).json();
    runDueJobs(cp.app);
    const event = cp.app.db
      .query<{ id: string }, [string]>(
        "SELECT id FROM integration_event WHERE subject=? AND integration='skonet'",
      )
      .get(first.id)!;
    const pendingEvents = await (await call("GET", "/api/integration-events?applicationId=application_platform", "pavel")).json();
    expect(pendingEvents.items.find((item: any) => item.id === event.id).approval).toEqual({
      environment: "dev", name: "sample-product", state: "pending",
    });
    expect(
      (
        await call(
          "POST",
          `/api/integration-events/${event.id}/decision`,
          "pavel",
          { decision: "rejected", reason: "Clarify the purpose" },
        )
      ).status,
    ).toBe(200);
    const second = await call("POST", "/api/subscriptions", "clara", {
      ...body,
      purpose: "Revised order processing request",
    });
    expect(second.status).toBe(201);
    expect((await second.json()).id).not.toBe(first.id);
    const resolvedEvents = await (await call("GET", "/api/integration-events?applicationId=application_platform", "pavel")).json();
    expect(resolvedEvents.items.find((item: any) => item.id === event.id).approval.state).toBe("rejected");
    expect(
      cp.app.db
        .query<{ state: string }, [string]>(
          "SELECT state FROM subscription WHERE id=?",
        )
        .get(first.id)?.state,
    ).toBe("rejected");
    expect(
      (await call("POST", "/api/subscriptions", "clara", body)).status,
    ).toBe(409);
  });
  test("product creation rolls back when a member belongs to another application", async () => {
    setup();
    const op = await publish();
    const response = await call("POST", "/api/products", "alice", {
      applicationId: "application_orders",
      name: "invalid-product",
      resourceIds: [op.resourceId],
    });
    expect(response.status).toBe(409);
    expect(
      cp.app.db
        .query("SELECT id FROM product WHERE name='invalid-product'")
        .get(),
    ).toBeNull();
  });
  test("schema has one application ownership model and rejects unrelated callers", async () => {
    setup();
    expect(
      cp.app.db
        .query(
          "SELECT name FROM sqlite_master WHERE type='table' AND name='team'",
        )
        .get(),
    ).toBeNull();
    const response = await call(
      "POST",
      "/api/publish",
      "clara",
      { applicationId: "application_platform" },
      { "idempotency-key": "denied" },
    );
    expect(response.status).toBe(403);
    const apps = await (await call("GET", "/api/applications", "pavel")).json();
    expect(apps.items.filter((a: any) => a.mine).map((a: any) => a.id)).toEqual(
      ["application_platform"],
    );
  });
  test("a reviewed restore applies historical limits to the current backend and rejects stale confirmations", async () => {
    setup();
    const op = await publish();
    runDueJobs(cp.app);
    await ack("dev");
    const resource = `/api/resources/${op.resourceId}`;
    async function configure(timeoutMs: number) {
      const etag = (await call("GET", resource, "pavel")).headers.get("etag")!;
      const response = await call("POST", resource + "/configure", "pavel",
        { environment: "dev", backendUrl: `http://127.0.0.1:${timeoutMs}`, policy: { timeoutMs } },
        { "if-match": etag, "idempotency-key": "limits-" + timeoutMs });
      expect(response.status).toBe(202);
      runDueJobs(cp.app);
      await ack("dev");
      return response.json();
    }
    const first = await configure(7000);
    await configure(8000);
    const path = `/api/operations/${first.id}/restore`;
    const preview = async () => (await call("POST", path, "pavel", { preview: true })).json();
    const plan = await preview();
    expect(plan.changes).toEqual([{ unit: "timeoutMs", before: 8000, after: 7000 }]);
    expect((await call("POST", path, "clara", { preview: true })).status).toBe(403);
    const confirm = (p: typeof plan) => call("POST", path, "pavel", { digest: p.digest },
      { "if-match": p.etag, "idempotency-key": "restore" });
    await configure(9000);
    expect((await confirm(plan)).status).toBe(409);
    const current = await preview();
    const saved = await confirm(current);
    expect(saved.status).toBe(202);
    expect((await (await confirm(current)).json()).id).toBe((await saved.json()).id);
    runDueJobs(cp.app);
    await ack("dev");
    const editor = await (await call("GET", resource + "/editor?environment=dev", "pavel")).json();
    expect(editor.settings.policy.timeoutMs).toBe(7000);
    expect(editor.settings.backend.pool[0].url).toContain(":9000");
    expect(editor.settings.policy["auth.subscriptionKey"]).toBeUndefined();
    expect(editor.policy.document["auth.subscriptionKey"]).toBeDefined();
  });

  test("publish is atomic, idempotent and completes only after both gateways acknowledge", async () => {
    setup();
    const op = await publish();
    expect((await publish()).id).toBe(op.id);
    runDueJobs(cp.app);
    let row = await (
      await call("GET", `/api/operations/${op.id}`, "pavel")
    ).json();
    expect(row.state).toBe("waiting-for-gateways");
    expect(
      cp.app.db
        .query("SELECT * FROM product_member WHERE resource_id=?")
        .all(op.resourceId),
    ).toHaveLength(1);
    await ack("dev");
    row = await (await call("GET", `/api/operations/${op.id}`, "pavel")).json();
    expect(row.state).toBe("complete");
    const path = `/api/operations/${op.id}/timeline`;
    const timeline = await (await call("GET", path, "pavel")).json();
    expect(timeline.events.map((e: { source: string }) => e.source)).toEqual(expect.arrayContaining(["Operation", "Release", "email"]));
    expect(timeline.events.some((e: { source: string }) => e.source === "Audit")).toBe(false);
    expect(timeline.fleet).toMatchObject([{ expectedReplicas: 2, behindReplicas: 0, inSync: true }]);
    expect((await call("GET", path, "clara")).status).toBe(403);
    const audit = await (await call("GET", path, "alice")).json();
    expect(audit.events.some((e: { source: string }) => e.source === "Audit")).toBe(true);
    const bad = await call(
      "POST",
      "/api/publish",
      "pavel",
      {
        applicationId: "application_platform",
        name: "bad-api",
        productName: "bad-prod",
        spec: MINI_SPEC,
        backendUrl: "http://127.0.0.1:9999",
        policy: { madeUp: true },
      },
      { "idempotency-key": "invalid" },
    );
    expect(bad.status).toBe(400);
    expect(
      cp.app.db.query("SELECT id FROM resource WHERE name='bad-api'").get(),
    ).toBeNull();
  });
  test("a resource names only the environments it is actually in, and gains one on promotion", async () => {
    // What the shell's environment switcher is drawn from: a stage the API is not in is not one
    // it may be opened in, so the set has to follow a promotion rather than list the chain.
    setup();
    const op = await publish();
    const reach = async (user = "pavel") =>
      (
        await (await call("GET", `/api/resources/${op.resourceId}/environments`, user)).json()
      ).environments;
    // Queued, not yet converged: the workspace already renders this as published in DEV, so the
    // switcher has to agree — the two read the same rule.
    expect(await reach()).toEqual(["dev"]);
    runDueJobs(cp.app);
    await ack("dev");
    expect(await reach()).toEqual(["dev"]);
    expect(
      (
        await call(
          "POST",
          `/api/resources/${op.resourceId}/promote`,
          "pavel",
          { environment: "test", backendUrl: "http://127.0.0.1:9998" },
          { "idempotency-key": "reach-to-test" },
        )
      ).status,
    ).toBe(202);
    runDueJobs(cp.app);
    await ack("test");
    expect(await reach()).toEqual(["dev", "test"]);
    // In chain order, not insertion order — the switcher draws the chain and cannot re-sort it.
    expect(await reach()).toEqual(cp.app.config.promotionChain.filter((e) => e !== "prod"));
    // Readable by anybody: you may read everything, and which stages an API is in is not a secret.
    expect(await reach("clara")).toEqual(["dev", "test"]);
  });
  test("promotion requires no technical plan and retains target backend on later promotion", async () => {
    setup();
    const op = await publish();
    runDueJobs(cp.app);
    await ack("dev");
    const response = await call(
      "POST",
      `/api/resources/${op.resourceId}/promote`,
      "pavel",
      { environment: "test", backendUrl: "http://127.0.0.1:9998" },
      { "idempotency-key": "to-test" },
    );
    expect(response.status).toBe(202);
    const promote = await response.json();
    runDueJobs(cp.app);
    await ack("test");
    expect(
      (
        await (
          await call("GET", `/api/operations/${promote.id}`, "pavel")
        ).json()
      ).state,
    ).toBe("complete");
    const again = await call(
      "POST",
      `/api/resources/${op.resourceId}/promote`,
      "pavel",
      { environment: "test" },
      { "idempotency-key": "to-test-again" },
    );
    expect(again.status).toBe(202);
    runDueJobs(cp.app);
    const editor = await (
      await call(
        "GET",
        `/api/resources/${op.resourceId}/editor?environment=test`,
        "pavel",
      )
    ).json();
    expect(editor.settings.backend.pool[0].url).toBe("http://127.0.0.1:9998");
  });
  test("a promotion merges policy per unit: carried units follow the source, a stage's own are kept", async () => {
    setup();
    const op = await publish();
    runDueJobs(cp.app);
    await ack("dev");
    const promote = async (key: string, body: Record<string, unknown> = {}) => {
      const response = await call(
        "POST",
        `/api/resources/${op.resourceId}/promote`,
        "pavel",
        { environment: "test", ...body },
        { "idempotency-key": key },
      );
      expect(response.status).toBe(202);
      runDueJobs(cp.app);
      await ack("test");
    };
    const unitsIn = (environment: string) =>
      cp.app.db
        .query<{ unit_key: string; value_json: string; origin: string; seeded_from_env: string | null }, string[]>(
          "SELECT unit_key,value_json,origin,seeded_from_env FROM policy_entry WHERE resource_id=? AND environment=? ORDER BY unit_key",
        )
        .all(op.resourceId, environment);
    const putUnit = async (environment: string, unit: string, value: unknown) => {
      const response = await call(
        "PUT",
        `/api/resources/${op.resourceId}/policy/units/${unit}?environment=${environment}`,
        "pavel",
        { value },
      );
      expect(response.status).toBe(200);
    };
    const corsIn = (environment: string) =>
      JSON.parse(unitsIn(environment).find((u) => u.unit_key === "cors")?.value_json ?? "null");
    /** The policy tab's save: the API's own policy, with `cors` changed. */
    const configureCors = async (environment: string, origin: string) => {
      const editor = await (
        await call("GET", `/api/resources/${op.resourceId}/editor?environment=${environment}`, "pavel")
      ).json();
      const etag = (await call("GET", `/api/resources/${op.resourceId}`, "pavel")).headers.get("etag")!;
      const response = await call(
        "POST",
        `/api/resources/${op.resourceId}/configure`,
        "pavel",
        {
          environment,
          domain: "IT",
          subdomain: "Solution",
          policy: { ...editor.settings.policy, cors: { origins: [origin] } },
        },
        { "idempotency-key": `configure-${environment}-${origin}`, "if-match": etag },
      );
      expect(response.status).toBe(202);
      runDueJobs(cp.app);
      await ack(environment);
    };

    // Nothing of its own there yet: what arrives is the source's, and says so.
    await configureCors("dev", "https://first.example");
    await promote("first", { backendUrl: "http://127.0.0.1:9998" });
    expect(unitsIn("test").length).toBeGreaterThan(0);
    for (const unit of unitsIn("test")) expect([unit.origin, unit.seeded_from_env]).toEqual(["seeded", "dev"]);

    // Still nothing of its own: a change in DEV is carried on.
    await configureCors("dev", "https://from-dev.example");
    await promote("second");
    expect(corsIn("test")).toEqual({ origins: ["https://from-dev.example"] });

    // TEST is configured with a policy of its own, and one unit of it is then edited on TEST alone.
    await configureCors("test", "https://configured-on-test.example");
    await putUnit("test", "cors", { origins: ["https://edited-on-test.example"] });

    // The next promotion keeps TEST's own unit as it is now — not as it was when it was configured,
    // which is what `environment_override` used to hand back — and a DEV change does not reach it.
    await configureCors("dev", "https://later-in-dev.example");
    await promote("third");
    expect(corsIn("test")).toEqual({ origins: ["https://edited-on-test.example"] });
    // Only the unit that was changed on TEST is TEST's. The configure wrote every other unit back
    // unchanged, and those are still the carried ones — so they still follow DEV.
    for (const unit of unitsIn("test")) {
      expect([unit.unit_key, unit.origin]).toEqual([unit.unit_key, unit.unit_key === "cors" ? "local" : "seeded"]);
    }

    // A unit added in DEV arrives, though TEST has a unit of its own. The whole-document rule kept
    // TEST's document entire here, so it never did.
    await putUnit("dev", "rewrite", { stripBasePath: true });
    await promote("fourth");
    const arrived = unitsIn("test").find((u) => u.unit_key === "rewrite");
    expect([arrived?.origin, arrived?.seeded_from_env]).toEqual(["seeded", "dev"]);

    // And when DEV drops it, the carried copy goes too; TEST's own unit stays.
    expect(
      (await call("DELETE", `/api/resources/${op.resourceId}/policy/units/rewrite?environment=dev`, "pavel")).status,
    ).toBe(204);
    await promote("fifth");
    expect(unitsIn("test").some((u) => u.unit_key === "rewrite")).toBe(false);
    expect(corsIn("test")).toEqual({ origins: ["https://edited-on-test.example"] });
  });
  test("cross-application approvals gate credentials; duplicates are idempotent; revocation converges", async () => {
    setup();
    const op = await publish();
    runDueJobs(cp.app);
    await ack("dev");
    const product = cp.app.db
      .query<{ product_id: string }, [string]>(
        "SELECT product_id FROM product_member WHERE resource_id=?",
      )
      .get(op.resourceId)!;
    const response = await call("POST", "/api/subscriptions", "clara", {
      applicationId: "application_orders",
      productId: product.product_id,
      environment: "dev",
      purpose: "Order processing",
    });
    expect(response.status).toBe(201);
    const sub = await response.json();
    expect(sub.state).toBe("pending");
    expect(sub.primaryKey).toBeUndefined();
    expect(
      buildConfig(cp.app.db, cp.app.kek, "dev", cp.app.config)
        .subscriptions,
    ).toHaveLength(0);
    expect(
      (await call("POST", `/api/subscriptions/${sub.id}/reveal`, "clara", {}))
        .status,
    ).toBe(409);
    runDueJobs(cp.app);
    const e = cp.app.db
      .query<{ id: string }, [string]>(
        "SELECT id FROM integration_event WHERE integration='skonet' AND subject=?",
      )
      .get(sub.id)!;
    expect(
      (
        await call(
          "POST",
          `/api/integration-events/${e.id}/decision`,
          "clara",
          { decision: "approved" },
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await call(
          "POST",
          `/api/integration-events/${e.id}/decision`,
          "pavel",
          { decision: "approved" },
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await call(
          "POST",
          `/api/integration-events/${e.id}/decision`,
          "pavel",
          { decision: "approved" },
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await call(
          "POST",
          `/api/integration-events/${e.id}/decision`,
          "pavel",
          { decision: "rejected" },
        )
      ).status,
    ).toBe(409);
    await ack("dev");
    expect(
      (await call("POST", `/api/subscriptions/${sub.id}/reveal`, "clara", {}))
        .status,
    ).toBe(200);
    expect(
      (await call("POST", `/api/subscriptions/${sub.id}/reveal`, "pavel", {}))
        .status,
    ).toBe(403);
    const revoke = await (
      await call("DELETE", `/api/subscriptions/${sub.id}`, "pavel")
    ).json();
    expect(revoke.state).toBe("revoking");
    expect(
      buildConfig(cp.app.db, cp.app.kek, "dev", cp.app.config)
        .subscriptions,
    ).toHaveLength(0);
    await ack("dev");
    expect(
      cp.app.db
        .query<{ state: string }, [string]>(
          "SELECT state FROM subscription WHERE id=?",
        )
        .get(sub.id)!.state,
    ).toBe("revoked");
  });
  test("own-product subscription is automatically approved but waits for activation", async () => {
    setup();
    const op = await publish();
    runDueJobs(cp.app);
    await ack("dev");
    const product = cp.app.db
      .query<{ product_id: string }, [string]>(
        "SELECT product_id FROM product_member WHERE resource_id=?",
      )
      .get(op.resourceId)!;
    const sub = await (
      await call("POST", "/api/subscriptions", "pavel", {
        applicationId: "application_platform",
        productId: product.product_id,
        environment: "dev",
        purpose: "Own service testing",
      })
    ).json();
    expect(sub.state).toBe("activating");
    await ack("dev");
    expect(
      (await call("POST", `/api/subscriptions/${sub.id}/reveal`, "pavel", {}))
        .status,
    ).toBe(200);
  });
  test("Kafka subscription and playground exercise persisted mock ACLs and messages", async () => {
    setup();
    const response = await call("POST", "/api/kafka/topics", "pavel", {
      applicationId: "application_platform",
      environment: "test",
      name: "orders.events",
      domain: "Sales",
      subdomain: "Orders",
    });
    expect(response.status).toBe(202);
    const topic = await response.json();
    runDueJobs(cp.app);
    const sub = await (
      await call("POST", `/api/kafka/topics/${topic.id}/subscribe`, "pavel", {
        applicationId: "application_platform",
        purpose: "Test events",
        authType: "oauth",
        principal: "orders-service",
        operations: ["read", "write"],
      })
    ).json();
    expect(sub.state).toBe("activating");
    runDueJobs(cp.app);
    const [read, write] = sub.items;
    const produced = await (
      await call("POST", `/api/kafka/topics/${topic.id}/playground`, "pavel", {
        applicationId: "application_platform",
        accessId: write.id,
        action: "produce",
        value: "hello",
      })
    ).json();
    expect(produced.simulated).toBe(true);
    expect(produced.record.offset).toBe(0);
    const consumed = await (
      await call("POST", `/api/kafka/topics/${topic.id}/playground`, "pavel", {
        applicationId: "application_platform",
        accessId: read.id,
        action: "consume",
      })
    ).json();
    expect(consumed.items[0].value).toBe("hello");
  });
  test("all mocked integrations are reachable and failures retry without disappearing", async () => {
    setup();
    for (const integration of ["leanix", "ldapws", "fixme"]) {
      const response = await call(
        "POST",
        `/api/applications/application_platform/integrations/${integration}`,
        "pavel",
        { environment: "dev", simulateFailures: 1 },
      );
      expect(response.status).toBe(202);
      const event = await response.json();
      runDueJobs(cp.app);
      expect(
        cp.app.db
          .query<{ state: string }, [string]>(
            "SELECT state FROM integration_event WHERE id=?",
          )
          .get(event.id)!.state,
      ).toBe("retrying");
      cp.app.db.run(
        "UPDATE integration_event SET next_attempt_at=NULL WHERE id=?",
        [event.id],
      );
      runDueJobs(cp.app);
      expect(
        cp.app.db
          .query<{ state: string }, [string]>(
            "SELECT state FROM integration_event WHERE id=?",
          )
          .get(event.id)!.state,
      ).toBe(integration === "fixme" ? "completed" : "delivered");
    }
  });
  test("temporary deployment failures continue past the old three-attempt limit", async () => {
    setup();
    const op = await publish();
    cp.app.db.run("UPDATE target SET paused=1 WHERE environment='dev'");
    for (let i = 0; i < 6; i++) {
      runDueJobs(cp.app);
      cp.app.db.run("UPDATE operation SET next_attempt_at=NULL WHERE id=?", [
        op.id,
      ]);
    }
    expect(
      cp.app.db
        .query<{ state: string }, [string]>(
          "SELECT state FROM operation WHERE id=?",
        )
        .get(op.id)!.state,
    ).toBe("blocked");
    cp.app.db.run("UPDATE target SET paused=0 WHERE environment='dev'");
    runDueJobs(cp.app);
    await ack("dev");
    expect(
      cp.app.db
        .query<{ state: string }, [string]>(
          "SELECT state FROM operation WHERE id=?",
        )
        .get(op.id)!.state,
    ).toBe("complete");
  });

  test("a gateway that was offline for the change catches up by itself, and is not counted twice", async () => {
    setup();
    await ack("dev");
    const op = await publish();
    runDueJobs(cp.app);
    // dev-2 has just gone down. Reporting complete here would be a claim about a gateway nobody has heard
    // from — the acceptance criterion is that it stays visibly pending instead.
    await ack("dev", ["dev-1"]);
    expect(stateOf(op.id)).toBe("waiting-for-gateways");
    // Nothing needs to be resubmitted, and no reconciliation is invoked by hand: the returning
    // instance polls, and the same pass that noticed it was missing notices it is back.
    await ack("dev", ["dev-2"]);
    expect(stateOf(op.id)).toBe("complete");
    expect(releasesIn(op.resourceId, "dev")).toHaveLength(1);
  });

  test("a replica that is gone rather than restarting stops holding the environment open", async () => {
    // The other side of the test above, and the one that was missing. A container replaced during a
    // redeploy leaves `revoked_at IS NULL` and a `last_seen_at` that never advances again. Every
    // transition that runs through `fleetApplied` — an operation to `complete`, a subscription to
    // `active`, a withdrawn one to `revoked` — then waited on it with no timeout and nothing on any
    // screen naming the replica being waited for.
    setup();
    await ack("dev");
    const op = await publish();
    runDueJobs(cp.app);
    await ack("dev", ["dev-1"]);
    // dev-2 has polled at some point, so it is a replica that went away rather than one that has
    // never appeared — and while it is merely offline it still counts, because a rolling restart
    // passes through here.
    cp.app.db.run(
      "UPDATE gateway_instance SET last_seen_at=? WHERE name='dev-2'",
      [new Date(Date.now() - 60_000).toISOString()],
    );
    runDueJobs(cp.app);
    expect(stateOf(op.id)).toBe("waiting-for-gateways");

    // Past the abandonment threshold it is gone, and the fleet converges on what is actually
    // running. `INSTANCE_ABANDONED_AFTER_SEC` defaults to 900.
    cp.app.db.run(
      "UPDATE gateway_instance SET last_seen_at=? WHERE name='dev-2'",
      [new Date(Date.now() - 3_600_000).toISOString()],
    );
    runDueJobs(cp.app);
    expect(stateOf(op.id)).toBe("complete");
    expect(releasesIn(op.resourceId, "dev")).toHaveLength(1);
  });

  const subscribed = async (resourceId: string) => {
    const { product_id } = cp.app.db.query<{ product_id: string }, [string]>("SELECT product_id FROM product_member WHERE resource_id=?").get(resourceId)!;
    // An application's own product needs no approval, so this waits for the gateways at once.
    const made = await call("POST", "/api/subscriptions", "pavel", {
      applicationId: "application_platform", productId: product_id, environment: "dev", purpose: "Convergence",
    });
    expect(made.status).toBe(201);
    return (await made.json()).id as string;
  };
  const subscriptionState = (id: string) =>
    cp.app.db.query<{ state: string }, [string]>("SELECT state FROM subscription WHERE id=?").get(id)!.state;
  /** A second gateway in dev, with one replica last seen `agoMs` ago, or never. */
  const secondGateway = (agoMs: number | null) => {
    const { db } = cp.app;
    db.run("INSERT INTO target(id,environment,name,adapter) VALUES('remote','dev','remote','native')");
    db.run("INSERT INTO gateway_instance(id,target_id,name,token_hash,last_seen_at) VALUES('far','remote','far','hash',?)",
      [agoMs === null ? null : new Date(Date.now() - agoMs).toISOString()]);
  };
  const near = () => ack("dev", ["dev-1", "dev-2"]);

  test("a token nobody has used yet holds nothing up", async () => {
    setup();
    await ack("dev");
    const { target_id } = cp.app.db.query<{ target_id: string }, []>("SELECT target_id FROM gateway_instance WHERE name='dev-1'").get()!;
    cp.app.db.run("INSERT INTO gateway_instance(id,target_id,name,token_hash) VALUES('new','" + target_id + "','dev-7','hash')");
    const op = await publish();
    runDueJobs(cp.app);
    await near();
    expect(stateOf(op.id)).toBe("complete");
    const subscription = await subscribed(op.resourceId);
    await near();
    expect(subscriptionState(subscription)).toBe("active");
    expect((await call("DELETE", `/api/subscriptions/${subscription}`, "pavel")).status).toBeLessThan(300);
    await near();
    expect(subscriptionState(subscription)).toBe("revoked");
  });

  test("a publish still waits for its gateway where nothing has ever used that gateway's token", async () => {
    setup();
    secondGateway(null);
    const op = await publish();
    runDueJobs(cp.app);
    await near();
    // Published on both, and nobody has read it at the second.
    expect(stateOf(op.id)).toBe("waiting-for-gateways");
  });

  test("a gateway that stays away holds what is on it, and nothing else", async () => {
    setup();
    const elsewhere = await publish("elsewhere");
    runDueJobs(cp.app);
    await near();
    expect(stateOf(elsewhere.id)).toBe("complete");
    // The second gateway comes with an API of its own, and is then gone for a day.
    secondGateway(86_400_000);
    cp.app.db.run("INSERT INTO route_gateway(resource_id,environment,target_id) VALUES(?,'dev','remote')", [elsewhere.resourceId]);
    const there = await subscribed(elsewhere.resourceId);

    const response = await call("POST", "/api/publish", "pavel", {
      applicationId: "application_platform", name: "here", productName: "here-product", backendUrl: "http://127.0.0.1:9999",
      domain: "IT", subdomain: "Solution", spec: MINI_SPEC, gateways: [cp.app.db.query<{ name: string }, []>("SELECT name FROM target WHERE environment='dev' AND id<>'remote'").get()!.name],
    }, { "idempotency-key": "here" });
    expect(response.status).toBe(202);
    const here = await response.json();
    runDueJobs(cp.app);
    await near();
    expect(stateOf(here.id)).toBe("complete");
    const mine = await subscribed(here.resourceId);
    await near();
    expect(subscriptionState(mine)).toBe("active");
    expect(subscriptionState(there)).toBe("activating");

    // A withdrawn key waits for every gateway: one that is cut off may still be taking it.
    expect((await call("DELETE", `/api/subscriptions/${mine}`, "pavel")).status).toBeLessThan(300);
    await near();
    expect(subscriptionState(mine)).toBe("revoking");

    // The way out, for good: its token taken back, its API moved, the gateway removed.
    cp.app.db.run("UPDATE gateway_instance SET revoked_at=? WHERE id='far'", [new Date().toISOString()]);
    cp.app.db.run("DELETE FROM route_gateway WHERE target_id='remote'");
    expect((await call("DELETE", "/api/gateways/dev/remote", "alice")).status).toBeLessThan(300);
    await near();
    expect(subscriptionState(there)).toBe("active");
    expect(subscriptionState(mine)).toBe("revoked");
  });

  test("an API moved off a gateway waits for the one it left as well", async () => {
    setup();
    const op = await publish();
    runDueJobs(cp.app);
    await near();
    secondGateway(60_000);
    cp.app.db.run("INSERT INTO route_gateway(resource_id,environment,target_id) VALUES(?,'dev','remote')", [op.resourceId]);
    const editor = await (await call("GET", `/api/resources/${op.resourceId}/editor?environment=dev`, "pavel")).json();
    const moved = await call("POST", `/api/resources/${op.resourceId}/configure`, "pavel",
      { environment: "dev", gateways: [cp.app.db.query<{ name: string }, []>("SELECT name FROM target WHERE environment='dev' AND id<>'remote'").get()!.name] },
      { "idempotency-key": "move", "if-match": editor.resource.etag });
    expect(moved.status).toBe(202);
    const { id } = await moved.json();
    runDueJobs(cp.app);
    await near();
    expect(cp.app.db.query("SELECT 1 FROM route_gateway WHERE target_id='remote'").get()).toBeNull();
    expect(stateOf(id)).toBe("waiting-for-gateways");
  });

  test("an environment whose every replica is gone has not converged, it is down", async () => {
    setup();
    const op = await publish();
    runDueJobs(cp.app);
    cp.app.db.run("UPDATE gateway_instance SET last_seen_at=?", [
      new Date(Date.now() - 3_600_000).toISOString(),
    ]);
    runDueJobs(cp.app);
    // Nothing is serving this environment, so there is nothing for it to have converged on. The
    // operation stays pending rather than reporting success into an empty fleet.
    expect(stateOf(op.id)).toBe("waiting-for-gateways");
  });

  test("a change queued before a restart converges afterwards, and is not applied twice", async () => {
    setup();
    const op = await publish();
    // Accepted and durable, but nothing has run: exactly the window a deployment lands in.
    expect(stateOf(op.id)).toBe("queued");
    cp.restart();
    expect(stateOf(op.id)).toBe("queued");
    runDueJobs(cp.app);
    await ack("dev");
    expect(stateOf(op.id)).toBe("complete");
    expect(releasesIn(op.resourceId, "dev")).toHaveLength(1);
    // A browser that was open across the restart retries its submission: the idempotency key is on
    // disk too, so it is the same operation rather than a second API.
    const again = await publish();
    expect(again.id).toBe(op.id);
    expect(
      cp.app.db.query("SELECT id FROM resource WHERE name='sample'").all(),
    ).toHaveLength(1);
  });

  test("a backend pool set through configure reaches the gateway, with the binding's own rules", async () => {
    setup();
    const op = await publish();
    runDueJobs(cp.app);
    await ack("dev");
    const editor = await (
      await call(
        "GET",
        `/api/resources/${op.resourceId}/editor?environment=dev`,
        "pavel",
      )
    ).json();
    const pool = [
      { url: "http://127.0.0.1:9999", weight: 3 },
      { url: "http://127.0.0.1:9998", weight: 1 },
    ];
    expect(
      (
        await call(
          "POST",
          `/api/resources/${op.resourceId}/configure`,
          "pavel",
          { environment: "dev", pool, rule: "round-robin" },
          { "idempotency-key": "pool", "if-match": editor.resource.etag },
        )
      ).status,
    ).toBe(202);
    runDueJobs(cp.app);
    await ack("dev");
    const built = buildConfig(
      cp.app.db,
      cp.app.kek,
      "dev",
      cp.app.config,
    );
    const route = built.routes.find((r) => r.resourceId === op.resourceId)!;
    expect(route.backend.pool).toEqual(pool);
    expect(route.backend.rule).toBe("round-robin");

    // The command path and the binding endpoint read a pool through the same validator, so a shape
    // one refuses cannot be reached through the other.
    const fresh = await (
      await call(
        "GET",
        `/api/resources/${op.resourceId}/editor?environment=dev`,
        "pavel",
      )
    ).json();
    const weighted = await call(
      "POST",
      `/api/resources/${op.resourceId}/configure`,
      "pavel",
      {
        environment: "dev",
        pool: [{ url: "http://127.0.0.1:9999", weight: 2 }],
        rule: "failover",
      },
      { "idempotency-key": "weighted", "if-match": fresh.resource.etag },
    );
    expect(weighted.status).toBe(400);
    expect((await weighted.json()).detail).toContain("round-robin");
  });

  test("a new version serves beside its predecessor and carries its own subscriptions", async () => {
    setup();
    const first = await publish();
    runDueJobs(cp.app);
    await ack("dev");
    const editor = await (
      await call(
        "GET",
        `/api/resources/${first.resourceId}/editor?environment=dev`,
        "pavel",
      )
    ).json();
    expect(editor.versions.map((v: any) => v.apiVersion)).toEqual(["v1"]);

    const second = await call(
      "POST",
      "/api/publish",
      "pavel",
      {
        applicationId: "application_platform",
        name: "sample",
        apiVersion: "v2",
        productName: "sample-v2-product",
        domain: "IT",
        subdomain: "Solution",
        basePath: "/it/solution/sample/v2",
        pool: editor.settings.backend.pool,
        rule: editor.settings.backend.rule,
        policy: editor.settings.policy,
        spec: MINI_SPEC,
      },
      { "idempotency-key": "sample-v2" },
    );
    expect(second.status).toBe(202);
    const v2 = await second.json();
    runDueJobs(cp.app);
    await ack("dev");

    // Both live at once, on their own paths.
    const built = buildConfig(
      cp.app.db,
      cp.app.kek,
      "dev",
      cp.app.config,
    );
    expect(
      built.routes
        .filter((r) => [first.resourceId, v2.resourceId].includes(r.resourceId))
        .map((r) => r.basePath)
        .sort(),
    ).toEqual(["/it/solution/sample/v1", "/it/solution/sample/v2"]);
    // And each knows about the other, which is what the version switcher reads.
    const after = await (
      await call(
        "GET",
        `/api/resources/${v2.resourceId}/editor?environment=dev`,
        "pavel",
      )
    ).json();
    expect(after.versions.map((v: any) => v.apiVersion).sort()).toEqual(["v1", "v2"]);
    // A third publish of a version that already exists is refused rather than silently replacing it.
    expect(
      (
        await call(
          "POST",
          "/api/publish",
          "pavel",
          {
            applicationId: "application_platform",
            name: "sample",
            apiVersion: "v2",
            productName: "sample-v2-again",
            domain: "IT",
            subdomain: "Solution",
            basePath: "/it/solution/sample/v2-again",
            backendUrl: "http://127.0.0.1:9999",
            spec: MINI_SPEC,
          },
          { "idempotency-key": "sample-v2-again" },
        )
      ).status,
    ).toBe(409);
  });

  test("an edit made after a promotion was accepted belongs to a later operation", async () => {
    setup();
    const op = await publish();
    runDueJobs(cp.app);
    await ack("dev");
    const editor = await (
      await call(
        "GET",
        `/api/resources/${op.resourceId}/editor?environment=dev`,
        "pavel",
      )
    ).json();
    const captured = releasesIn(op.resourceId, "dev")[0]!.revision_id;

    // Submitted against DEV as it stands at this moment.
    expect(
      (
        await call(
          "POST",
          `/api/resources/${op.resourceId}/promote`,
          "pavel",
          { environment: "test", backendUrl: "http://127.0.0.1:9998" },
          { "idempotency-key": "capture" },
        )
      ).status,
    ).toBe(202);
    // …and DEV moves on before that promotion has reached its gateways.
    expect(
      (
        await call(
          "POST",
          `/api/resources/${op.resourceId}/configure`,
          "pavel",
          {
            environment: "dev",
            spec: { ...MINI_SPEC, info: { title: "mini", version: "2.0.0" } },
          },
          { "idempotency-key": "later-edit", "if-match": editor.resource.etag },
        )
      ).status,
    ).toBe(202);

    runDueJobs(cp.app);
    await ack("dev");
    await ack("test");
    // TEST carries what was captured at submission, not whatever DEV said by the time it ran.
    expect(releasesIn(op.resourceId, "test").map((r) => r.revision_id)).toEqual([
      captured,
    ]);
    expect(
      releasesIn(op.resourceId, "dev").filter((r) => r.state === "converged")[0]!
        .revision_id,
    ).not.toBe(captured);

    // The other half of a concurrent edit: the tab that was open before the save cannot land on
    // top of it, because its ETag is no longer the resource's.
    expect(
      (
        await call(
          "POST",
          `/api/resources/${op.resourceId}/configure`,
          "pavel",
          { environment: "dev", description: "from a stale tab" },
          { "idempotency-key": "stale", "if-match": editor.resource.etag },
        )
      ).status,
    ).toBe(412);
  });
});

test("a publisher must still own the application when a remote definition finishes loading", async () => {
  setup();
  const pavel = await cp.login("pavel");
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const upstream = Bun.serve({hostname:"127.0.0.1", port:0, async fetch() {
    started.resolve();
    await finish.promise;
    return Response.json(MINI_SPEC);
  }});
  try {
    const request = cp.call("POST", "/api/publish", {
      cookie:pavel, headers:{"idempotency-key":"slow-definition"},
      body:{applicationId:"application_platform", name:"slow-definition", domain:"IT", subdomain:"Solution",
        backendUrl:"http://127.0.0.1:9999", specUrl:`http://127.0.0.1:${upstream.port}/spec`},
    });
    await Promise.race([started.promise, request.then(async res => { throw new Error(await res.text()); })]);
    expect((await call("DELETE","/api/users/pavel/applications/application_platform","alice")).status).toBe(200);
    finish.resolve();
    expect((await request).status).toBe(403);
    expect(cp.app.db.query("SELECT id FROM resource WHERE name='slow-definition'").get()).toBeNull();
  } finally { finish.resolve(); await upstream.stop(true); }
});

test("concurrent retries of a configure command return one accepted operation", async () => {
  setup();
  const op = await publish();
  const path = `/api/resources/${op.resourceId}`;
  const cookie = await cp.login("pavel");
  const etag = (await cp.call("GET",path,{cookie})).headers.get("etag")!;
  const send = () => cp.call("POST", path + "/configure", {
    cookie, headers:{"idempotency-key":"double-click","if-match":etag},
    body:{environment:"dev", description:"Updated"},
  });
  const [a,b] = await Promise.all([send(), send()]);
  expect([a.status,b.status]).toEqual([202,202]);
  expect((await a.json()).id).toBe((await b.json()).id);
  expect(cp.app.db.query("SELECT id FROM operation WHERE kind='configure'").all()).toHaveLength(1);
});

test("a transfer cannot carry an unapplied publisher command into the receiving application", async () => {
  setup();
  const op = await publish();
  const path = `/api/resources/${op.resourceId}`;
  const transfer = async () => call("POST", path + "/owner", "alice", {applicationId:"application_orders"},
    {"if-match":(await call("GET",path,"alice")).headers.get("etag")!});
  expect((await transfer()).status).toBe(409);
  runOperations(cp.app);
  await ack("dev");
  expect((await transfer()).status).toBe(200);
});

test("a full batch waiting on an earlier command cannot starve an unrelated publisher", async () => {
  setup();
  const first = await publish("waiting");
  runOperations(cp.app);
  expect(stateOf(first.id)).toBe("waiting-for-gateways");
  for (let i=0; i<30; i++) {
    cp.app.db.run(`INSERT INTO operation(id, application_id, actor, kind, resource_id, environment,
        input_json, created_at, updated_at, idempotency_key)
      SELECT ?, application_id, actor, 'configure', resource_id, environment, input_json, created_at, updated_at, ?
      FROM operation WHERE id=?`, ["held-"+i, "batch-"+i, first.id]);
  }
  const unrelated = await publish("unrelated");
  runOperations(cp.app);
  expect(stateOf(unrelated.id)).toBe("waiting-for-gateways");
  expect(stateOf("held-0")).toBe("queued");
});

test("withdrawal retires queued snapshots and their dependent promotions across restart", async () => {
  setup();
  const op = await publish();
  const resource = `/api/resources/${op.resourceId}`;
  const promote = await call("POST", resource + "/promote", "pavel",
    { environment: "test", backendUrl: "http://127.0.0.1:9998" }, { "idempotency-key": "child" });
  expect(promote.status).toBe(202);
  const child = await promote.json();
  expect((await call("DELETE", resource + "/releases?environment=dev", "pavel")).status).toBe(202);
  cp.restart();
  runDueJobs(cp.app);
  await ack("dev");
  await ack("test");
  expect([stateOf(op.id), stateOf(child.id)]).toEqual(["superseded", "superseded"]);
  expect((await (await call("GET", resource + "/environments", "pavel")).json()).environments).toEqual([]);
  expect(releasesIn(op.resourceId,"test")).toHaveLength(0);
});

test("a completed operation is history after withdrawal, even for an already reviewed schedule", async () => {
  setup();
  const op = await publish();
  runDueJobs(cp.app);
  await ack("dev");
  const resource = `/api/resources/${op.resourceId}`;
  const preview = () => call("GET",resource + "/promotion-preview?to=test","pavel");
  const due = Date.now() + 120000;
  const schedule = await call("POST",resource + "/promotion-schedules","pavel", {
    environment:"test", backendUrl:"http://127.0.0.1:9998", dueAt:new Date(due).toISOString(),
    reviewDigest:(await (await preview()).json()).reviewDigest,
  }, {"idempotency-key":"before-withdrawal"});
  expect(schedule.status).toBe(202);
  cp.app.db.run("UPDATE target SET paused=1 WHERE environment='dev'");
  expect((await call("DELETE", resource + "/releases?environment=dev", "pavel")).status).toBe(202);
  expect((await preview()).status).toBe(409);
  expect((await call("POST", resource + "/releases", "pavel", {environment:"dev",revision:1})).status).toBe(409);
  expect((await call("POST", `/api/operations/${op.id}/restore`, "pavel", {preview:true})).status).toBe(409);
  cp.app.db.run("UPDATE target SET paused=0 WHERE environment='dev'");
  cp.app.db.run("UPDATE job SET next_attempt_at=NULL WHERE kind='reconcile'");
  runDueJobs(cp.app);
  await duePromotions(cp.app,due);
  expect(stateOf(op.id)).toBe("complete");
  expect(cp.app.db.query("SELECT id FROM operation WHERE kind='promote'").all()).toHaveLength(0);
  expect((await preview()).status).toBe(409);
  expect((await (await call("GET", resource + "/environments", "pavel")).json()).environments).toEqual([]);
  expect(cp.app.db.query("SELECT state,command_enc FROM promotion_schedule").get()).toEqual({state:"cancelled",command_enc:null});
});

test("calendar rechecks a reviewed promotion and dispatches once across restarts", async () => {
  setup();
  const op = await publish();
  runDueJobs(cp.app);
  await ack("dev");
  const path = `/api/resources/${op.resourceId}/promotion-schedules`;
  const due = Date.now() + 120000;
  const preview = async () => (await (await call("GET",`/api/resources/${op.resourceId}/promotion-preview?to=test`,"pavel")).json()).reviewDigest;
  const body = { environment: "test", backendUrl: "http://127.0.0.1:9998", dueAt: new Date(due).toISOString(), reviewDigest: await preview() };
  expect((await call("POST",path,"pavel",{...body,reviewDigest:"stale"},{"idempotency-key":"stale"})).status).toBe(409);
  const submit = (key: string) => call("POST", path, "pavel", body, { "idempotency-key": key });
  const latest = async () => (await (await call("GET",path+"?environment=test","pavel")).json()).latest;
  expect((await call("POST",path,"clara",body)).status).toBe(403);
  const first = await submit("later");
  expect(first.status).toBe(202);
  const id = (await first.json()).id;
  expect((await (await submit("later")).json()).id).toBe(id);
  expect((await submit("other")).status).toBe(409);
  expect((await call("DELETE",path+"/"+id,"pavel")).status).toBe(200);
  await duePromotions(cp.app,due);
  expect((await latest()).state).toBe("cancelled");
  expect((await submit("second")).status).toBe(202);
  cp.restart();
  await duePromotions(cp.app,due-1);
  expect((await latest()).state).toBe("pending");
  await Promise.all([duePromotions(cp.app,due), duePromotions(cp.app,due)]);
  expect((await latest()).state).toBe("queued");
  expect(cp.app.db.query("SELECT id FROM operation WHERE kind='promote'").all()).toHaveLength(1);
  expect(cp.app.db.query("SELECT id FROM promotion_schedule WHERE command_enc IS NOT NULL").all()).toHaveLength(0);
  body.reviewDigest = await preview();
  expect((await submit("third")).status).toBe(202);
  cp.app.db.run("UPDATE resource SET updated_at='changed' WHERE id=?",[op.resourceId]);
  await duePromotions(cp.app,due);
  expect((await latest()).state).toBe("refused");
  expect(cp.app.db.query("SELECT id FROM operation WHERE kind='promote'").all()).toHaveLength(1);
});

test("promotions that keep failing do not use up the grace period of one that was never tried", async () => {
  setup();
  const due = Date.now() + 120000;
  const db = cp.app.db;
  for (let i = 0; i < 12; i++) {
    const op = await publish("queue-" + i);
    runOperations(cp.app);
    await ack("dev");
    const path = `/api/resources/${op.resourceId}`;
    const { reviewDigest } = await (await call("GET", path + "/promotion-preview?to=test", "pavel")).json();
    const response = await call("POST", path + "/promotion-schedules", "pavel", { environment: "test",
      backendUrl: "http://127.0.0.1:9998", dueAt: new Date(due + i).toISOString(), reviewDigest }, { "idempotency-key": "queue-" + i });
    expect(response.status).toBe(202);
  }
  const rows = () => cp.app.db.query<{ id: string; state: string; next_attempt_at: string | null }, []>(
    "SELECT id,state,next_attempt_at FROM promotion_schedule ORDER BY due_at").all();
  const jobs = rows().map(row => row.id);
  // An error that is not a refusal, for as long as the command cannot be read: the first ten, and the last of all.
  for (const id of jobs.slice(0, 10)) db.run("UPDATE promotion_schedule SET command_enc='unreadable' WHERE id=?", [id]);
  expect((await call("DELETE", `/api/resources/${db.query<{resource_id:string},string[]>("SELECT resource_id FROM promotion_schedule WHERE id=?")
    .get(jobs[11]!)!.resource_id}/promotion-schedules/${jobs[11]}`, "pavel")).status).toBe(200);
  const at = (seconds: number) => duePromotions(cp.app, due + 20 + seconds * 1000);

  await at(15);
  expect(rows().map(row => row.state)).toEqual([...Array(11).fill("pending"), "cancelled"]);
  expect(rows().filter(row => row.next_attempt_at)).toHaveLength(10);
  // Kept in the database, so a restart neither forgets the waits nor the one behind them.
  cp.restart();
  await duePromotions(cp.app, due + 20 + 16_000);
  expect(rows()[10]!.state).toBe("queued");
  expect(rows()[11]!.state).toBe("cancelled");

  // A retry waits for its time, and the waits grow to two minutes at most.
  const first = () => Date.parse(rows()[0]!.next_attempt_at!) - due;
  const waits: number[] = [];
  for (let seconds = 30; seconds < 900; seconds += 15) {
    const before = first();
    await at(seconds);
    if (first() !== before) waits.push(Math.round((first() - seconds * 1000) / 1000));
  }
  expect(waits.slice(0, 3)).toEqual([45, 105, 120]);
  expect(Math.max(...waits)).toBe(120);
  expect(first()).toBeLessThanOrEqual(900_000);
  expect(rows().slice(0, 10).every(row => row.state === "pending")).toBe(true);
  await at(900);
  expect(rows().map(row => row.state)).toEqual([...Array(10).fill("refused"), "queued", "cancelled"]);
}, 60_000);

test("reconciliation repairs one missing outbox event without granting access or replaying a decision", async () => {
  setup();
  const op = await publish();
  runDueJobs(cp.app);
  await ack("dev");
  const db = cp.app.db;
  const product = db.query<{product_id:string},string[]>("SELECT product_id FROM product_member WHERE resource_id=?").get(op.resourceId)!;
  const sub = await (await call("POST","/api/subscriptions","clara",{
    applicationId:"application_orders",productId:product.product_id,environment:"dev",purpose:"Example",
  })).json();
  const path = "/api/management/admin/reconciliation";
  expect((await call("GET",path,"pavel")).status).toBe(403);
  const review = async () => (await (await call("GET",path+"?refresh=1","alice")).json()).items
    .find((item: {subject:string}) => item.subject === sub.id);
  expect(await review()).toBeUndefined();
  db.run("DELETE FROM integration_event WHERE subject=? AND integration='skonet'",[sub.id]);
  const pending = await review();
  expect(pending.kind).toBe("subscription.request");
  const repair = (user: string) => call("POST",path,user,{digest:pending.digest});
  expect((await repair("pavel")).status).toBe(403);
  db.run("UPDATE subscription SET purpose='Change' WHERE id=?",[sub.id]);
  expect((await repair("alice")).status).toBe(409);
  db.run("UPDATE subscription SET purpose='Example' WHERE id=?",[sub.id]);
  expect((await repair("alice")).status).toBe(200);
  expect((await repair("alice")).status).toBe(409);
  expect(await review()).toBeUndefined();
  expect(db.query("SELECT state FROM subscription WHERE id=?").get(sub.id)).toEqual({state:"pending"});
  expect(db.query("SELECT id FROM integration_event WHERE subject=? AND integration='skonet'").all(sub.id)).toHaveLength(1);
});
