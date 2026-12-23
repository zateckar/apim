import { expect, test } from "bun:test";
import { makeCp, publishApi, serveCp, MINI_SPEC } from "./helpers.ts";
import { publication } from "../control-plane/src/publication.ts";
import { writeSeries } from "../control-plane/src/telemetry.ts";
import { openMetrics } from "../control-plane/src/metrics-store.ts";
import { runKeyExpiry } from "../control-plane/src/key-expiry.ts";
import { CONFIG_VERSION } from "../shared/config-doc.ts";

test("a failed target budget rolls back and the next transaction cannot reuse its routes", async () => {
  const cp = makeCp();
  try {
    const api = await publishApi(cp, { backendUrl: "http://127.0.0.1:9999" });
    const db = cp.app.db;
    const change = (path: string, limit: number) =>
      publication(
        cp.app,
        "dev",
        ({ validate, environmentConfig }) => {
          db.run("UPDATE route SET base_path=? WHERE resource_id=? AND environment='dev'", [
            path,
            api.resourceId,
          ]);
          validate(api.resourceId);
          return environmentConfig().digest;
        },
        limit,
      );
    const before = cp.app.gatewayConfig.forEnvironment("dev").digest;
    expect(() => change("/failed", 1)).toThrow("Partition routes");
    expect(cp.app.gatewayConfig.forEnvironment("dev").digest).toBe(before);
    const after = change("/success", 500000);
    expect(after).not.toBe(before);
    expect(cp.app.gatewayConfig.forEnvironment("dev").digest).toBe(after);
  } finally {
    cp.close();
  }
});

test("workspace scope, product filters, subscription filters and preserved operation phrases", async () => {
  const cp = makeCp();
  try {
    const spec = {
      ...MINI_SPEC,
      paths: { "/x": { get: { ...MINI_SPEC.paths["/x"].get, summary: "Fjord identifier lookup" } } },
    };
    const first = await publishApi(cp, { name: "catalog-a", backendUrl: "http://127.0.0.1:9999", spec });
    const second = await publishApi(cp, { name: "catalog-b", backendUrl: "http://127.0.0.1:9999", spec });
    const get = async (path: string) => {
      const response = await cp.call("GET", path, { cookie: first.clara });
      expect(response.status).toBe(200);
      return response.json();
    };
    const path = "/api/resources?workspace=application_orders&section=apis&showing=theirs&limit=1&q=catalog";
    const page = await get(path);
    expect(page.matched).toBe(2);
    expect(page.items[0].id).toBe(first.resourceId);
    expect((await get(path + "&cursor=" + page.nextCursor)).items[0]).toMatchObject({
      id: second.resourceId,
      products: ["catalog-b-product"],
      environments: ["dev"],
    });
    expect(
      (await cp.call("GET", "/api/resources?workspace=application_platform", { cookie: first.clara })).status,
    ).toBe(403);
    const health = await get(
      "/api/dashboard/resources?applicationId=application_platform&environment=dev&resource=" +
        second.resourceId,
    );
    expect(health.visible).toBe(false);
    expect(health.items.map((row: { resourceId: string }) => row.resourceId)).toEqual([second.resourceId]);
    const filtered = await get(
      "/api/subscriptions?limit=1&counts=1&state=active&resource=" + second.resourceId,
    );
    expect(filtered.items[0]).toMatchObject({ id: second.subscriptionId, firstMemberId: second.resourceId });
    expect(filtered.nextCursor).toBeNull();
    cp.app.db.run("UPDATE subscription SET created_at='2020-01-01' WHERE id=?", [first.subscriptionId]);
    const subs = "/api/subscriptions?limit=1&application=application_orders&environment=dev&state=active";
    const start = await get(subs);
    expect(start.cursor).toBe(start.nextCursor);
    expect(start.items[0].id).toBe(second.subscriptionId);
    // An intervening removal must not skip the following item.
    cp.app.db.run("UPDATE subscription SET state='revoking' WHERE id=?", [second.subscriptionId]);
    expect((await get(subs + "&cursor=" + start.nextCursor)).items[0].id).toBe(first.subscriptionId);
    cp.app.db.run("UPDATE subscription SET state='active' WHERE id=?", [second.subscriptionId]);
    expect((await get("/api/products?id=" + second.productId)).items).toHaveLength(1);
    expect(
      (await get("/api/resources?application=application_platform&candidate=CATALOG-B&limit=1")).items[0].id,
    ).toBe(second.resourceId);
    expect(
      (await get("/api/products?application=application_platform&lifecycle=active&q=CATALOG-B")).total,
    ).toBe(1);
    const member = (await get("/api/products?details=1&id=" + second.productId)).items[0].members[0];
    expect(member).toMatchObject({
      id: second.resourceId,
      name: "catalog-b",
      kind: "rest",
      kafkaTopic: null,
    });
    const picker = "/api/resources?application=application_platform&counts=1&limit=1&q=catalog";
    const choices = await get(picker);
    expect(choices.total).toBe(2);
    expect((await get(picker + "&cursor=" + choices.nextCursor)).items[0].id).toBe(second.resourceId);
    expect((await get(picker + "-b")).total).toBe(1);
    const doc = cp.app.gatewayConfig.forEnvironment("dev");
    expect(JSON.stringify(doc.routes)).not.toContain("Fjord identifier");
    expect(
      cp.app.db
        .query("SELECT operations FROM resource_fts WHERE resource_fts MATCH ?")
        .all('"Fjord identifier"'),
    ).toEqual([{ operations: null }, { operations: null }]);
    cp.app.db.run(
      "UPDATE subscription SET primary_key_at='2000-01-01T00:00:00.000Z',secondary_key_at='2000-01-01T00:00:00.000Z',secondary_key_enc=primary_key_enc WHERE id=?",
      [second.subscriptionId],
    );
    expect(runKeyExpiry(cp.app, Date.now(), true).expired).toBe(2);
    expect(runKeyExpiry(cp.app, Date.now(), true).expired).toBe(0);
  } finally {
    cp.close();
  }
});

test("projection work coalesces, invalidates and rechecks the instance after handoff", async () => {
  const cp = makeCp();
  const server = serveCp(cp);
  try {
    const service = cp.app.projections!;
    const environment = "dev";
    const q = { environment, kind: "summary" as const };
    const cold = service.read(q);
    expect(service.read(q)).toBe(cold);
    await cold;
    expect(service.summary(environment)).not.toBeNull();
    cp.app.db.run("UPDATE gateway_config_epoch SET epoch=epoch+1");
    expect(service.summary(environment)).toBeNull();
    await service.read(q);
    const instance = cp.instances.find((i) => i.environment === "dev")!;
    const read = service.read.bind(service);
    service.read = async (query) => {
      const result = await read(query);
      cp.app.db.run("UPDATE gateway_instance SET revoked_at='now'");
      return result;
    };
    const response = await cp.call("POST", "/api/gateway/poll", {
      headers: { authorization: "Bearer " + instance.token },
      body: {
        wireVersion: CONFIG_VERSION,
        instance: { name: instance.name, runId: "async", activeDigest: null },
      },
    });
    expect(response.status).toBe(401);
  } finally {
    await server.stop();
    cp.close();
  }
});

test("popularity follows retained samples including replay and pruning", () => {
  const db = openMetrics(":memory:");
  try {
    const sample = {
      environment: "dev",
      instanceId: "i",
      runId: "run",
      windowStart: "time",
      resourceId: "resource",
      subscriptionId: "sub",
      outcome: "ok",
      status: 200,
      count: 3,
      durationMsSum: 0,
      durationMsMax: 0,
      bytesIn: 0,
      bytesOut: 0,
      buckets: [],
      gatewayBuckets: [],
      backendMsSum: 0,
      backendCount: 0,
    };
    writeSeries(db, [sample]);
    writeSeries(db, [sample]);
    const totals = () => db.query("SELECT n FROM resource_requests").all();
    expect(totals()).toEqual([{ n: 3 }]);
    writeSeries(db, [{ ...sample, count: 12 }]);
    expect(totals()).toEqual([{ n: 12 }]);
    db.run("DELETE FROM metric_sample");
    expect(totals()).toEqual([]);
  } finally {
    db.close();
  }
});
