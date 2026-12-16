import { test, expect, beforeEach, afterEach } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { makeCp, publishApi, type TestCp } from "./helpers.ts";
import { migrate, MIGRATIONS } from "../control-plane/src/db.ts";
import { compactRevisions, readSource } from "../control-plane/src/revision-source.ts";
import { QuotaService } from "../control-plane/src/quota.ts";
import { windowStart } from "../shared/quota.ts";

let cp: TestCp;
beforeEach(() => {
  cp = makeCp();
});
afterEach(() => cp.close());

for (const action of ["rotate", "members", "delete", "revoke", "outbox"]) {
  test(action + " failure rolls back the decision, survives restart and can be retried", async () => {
    const api = await publishApi(cp, { backendUrl: "https://example.com", subscribe: action !== "delete" });
    const product = "/api/products/" + api.productId;
    const sub = "/api/subscriptions/" + api.subscriptionId;
    const cookie = api.pavel;
    const act = () => {
      if (action === "members")
        return cp.call("PUT", product + "/members", { cookie, body: { resourceIds: [] } });
      if (action === "delete") return cp.call("DELETE", product, { cookie });
      if (action === "rotate")
        return cp.call("POST", sub + "/rotate", { cookie: api.clara, body: { which: "primary" } });
      return cp.call("DELETE", sub, { cookie });
    };
    const snapshot = () => {
      const db = cp.app.db;
      return [
        db.query("SELECT id FROM product WHERE id=?").get(api.productId),
        db.query("SELECT * FROM product_member WHERE product_id=?").all(api.productId),
        db.query("SELECT state, primary_key_enc FROM subscription WHERE product_id=?").all(api.productId),
        db.query("SELECT id FROM integration_event WHERE kind='subscription.revoked'").all(),
        db.query("SELECT * FROM gateway_local_epoch ORDER BY environment").all(),
      ];
    };
    const before = snapshot();
    const table = action === "outbox" ? "integration_event" : "audit";
    cp.app.db.exec(`CREATE TEMP TRIGGER reject BEFORE INSERT ON ${table}
      BEGIN SELECT RAISE(ABORT,'storage unavailable'); END`);
    expect((await act()).status).toBe(500);
    expect(snapshot()).toEqual(before);
    cp.restart();
    expect(snapshot()).toEqual(before);
    expect((await act()).ok).toBe(true);
    expect(snapshot()).not.toEqual(before);
  });
}

test("all open subscriptions prevent deletion until withdrawal finishes", async () => {
  const api = await publishApi(cp, { backendUrl: "https://example.com" });
  const remove = () => cp.call("DELETE", "/api/products/" + api.productId, { cookie: api.pavel });
  for (const state of ["pending", "activating", "active"]) {
    cp.app.db.run("UPDATE subscription SET state=? WHERE id=?", [state, api.subscriptionId!]);
    expect((await remove()).status).toBe(409);
  }
  expect(
    (await cp.call("DELETE", "/api/subscriptions/" + api.subscriptionId, { cookie: api.clara })).ok,
  ).toBe(true);
  cp.restart();
  expect((await remove()).status).toBe(409);
  expect(
    cp.app.db.run("UPDATE subscription SET state='revoked' WHERE id=? AND state='revoking'", [
      api.subscriptionId!,
    ]).changes,
  ).toBe(1);
  expect((await remove()).status).toBe(204);
});

test("migration rejects invalid history without committing DDL and retries after repair", () => {
  const db = new Database(":memory:");
  try {
    for (const m of MIGRATIONS.filter((m) => m.version < 36)) {
      db.exec(readFileSync("control-plane/migrations/" + m.file, "utf8"));
      db.run("INSERT INTO schema_version VALUES(?, 'then')", [m.version]);
    }
    db.exec("PRAGMA foreign_keys=ON; INSERT INTO application(id,name) VALUES(NULL,'legacy')");
    expect(() => migrate(db)).toThrow(/invalid row.*application/);
    expect(db.query("SELECT max(version) v FROM schema_version").get()).toEqual({ v: 35 });
    expect(db.query("PRAGMA foreign_keys").get()).toEqual({ foreign_keys: 1 });
    db.exec("UPDATE application SET id='fixed' WHERE id IS NULL");
    db.exec(`INSERT INTO resource(id,kind,name,application_id,created_at,updated_at)
      VALUES('a','rest','A','fixed','then','then'),('b','rest','B','fixed','then','then');
      INSERT INTO revision(id,resource_id,rev,model,original,original_format,version_digest,created_by,created_at)
      VALUES('rev','a',1,'{}','{}','json','hash','u','then');
      INSERT INTO release_plan VALUES('plan','a','rev','dev','{}','hash','u','then');
      INSERT INTO release(id,resource_id,revision_id,environment,state,version_digest,released_by,released_at,plan_id)
      VALUES('old','b','rev','dev','converged','hash','u','then','plan');
      INSERT INTO policy_entry VALUES('a','dev','timeoutMs','123','local',NULL,'u','then');
      INSERT INTO target(id,environment,name,adapter) VALUES('t','dev','local','native');
      INSERT INTO route_gateway VALUES('a','dev','t')`);
    expect(() => migrate(db)).toThrow(/invalid row.*release/);
    db.exec(`UPDATE release SET resource_id='a';
      INSERT INTO resource_fts(rowid,resource_id,tags) VALUES (19,'a','legacy'),(55,'gone','orphan')`);
    migrate(db);
    migrate(db);
    db.exec("VACUUM");
    expect(db.query("SELECT k.docid,f.tags FROM resource_search_key k JOIN resource_fts f ON k.docid=f.rowid").all())
      .toEqual([{ docid: 19, tags: "legacy" }]);
    expect(db.query("SELECT count(*) n FROM resource_fts").get()).toEqual({ n: 1 });
    expect(db.query("SELECT plan_id FROM release WHERE id='old'").get()).toEqual({ plan_id: "plan" });
    expect(db.query("SELECT value_json FROM policy_entry WHERE resource_id='a'").get()).toEqual({
      value_json: "123",
    });
    expect(db.query("SELECT target_id FROM route_gateway WHERE resource_id='a'").get()).toEqual({
      target_id: "t",
    });
    expect(db.query("SELECT * FROM gateway_retirement").all()).toEqual([]);
    expect(db.query("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
  } finally {
    db.close();
  }
});

test("database enforces identities, owner pairs, state, scope, policy and counter domains", async () => {
  const a = await publishApi(cp, { backendUrl: "https://example.com" });
  const db = cp.app.db;
  const bad = [
    "INSERT INTO application(id,name) VALUES(NULL,'nullkey')",
    "INSERT OR REPLACE INTO audit SELECT * FROM audit LIMIT 1",
    "UPDATE subscription SET state='invented'",
    "UPDATE release SET resource_id='other'",
    "UPDATE release_plan SET resource_id='other'",
    "UPDATE route_gateway SET environment='outside'",
    "UPDATE product SET application_id='application_orders'",
    "INSERT INTO policy_entry(resource_id,environment,unit_key,value_json,updated_at,updated_by) SELECT id,'dev','bad','{','now','u' FROM resource LIMIT 1",
    "INSERT INTO usage_counter VALUES ('sub','dev','route','scope',-1,'now',1,'now')",
    "INSERT INTO usage_counter VALUES ('sub','dev','route','scope',3600,'now','abc','now')",
    "UPDATE gateway_setting SET scope_id='other' WHERE scope='fleet'",
  ];
  db.exec(`INSERT INTO resource(id,kind,name,application_id,created_at,updated_at)
      VALUES('other','rest','other','application_orders','now','now');
    INSERT INTO gateway_setting VALUES('fleet','','probe','1','now','u')`);
  db.run(
    "INSERT INTO release_plan SELECT 'another',resource_id,revision_id,environment,'{}','hash','u','now' FROM release LIMIT 1",
  );
  for (const sql of bad) expect(() => db.run(sql)).toThrow();
  expect(() => db.run("INSERT INTO product_member VALUES(?,'other')", [a.productId])).toThrow();
  expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
});

test("metadata and no-op updates preserve epochs and a move invalidates both locations", async () => {
  const api = await publishApi(cp, { backendUrl: "https://example.com" });
  const db = cp.app.db;
  db.run(
    "INSERT INTO policy_entry(resource_id,environment,unit_key,value_json,updated_by,updated_at) VALUES(?,'dev','probe','1','u','now')",
    [api.resourceId],
  );
  const epoch = (env: string) =>
    db.query<{ n: number }, [string]>("SELECT epoch n FROM gateway_local_epoch WHERE environment=?").get(env)
      ?.n ?? 0;
  const dev = epoch("dev"),
    other = epoch("test");
  const global = () => db.query("SELECT * FROM gateway_config_epoch").get();
  const start = global();
  db.exec(
    "UPDATE subscription SET purpose='metadata'; UPDATE policy_entry SET value_json=value_json; UPDATE application SET description='user metadata'",
  );
  expect(epoch("dev")).toBe(dev);
  expect(global()).toEqual(start);
  db.exec("UPDATE subscription SET state='activating'; UPDATE subscription SET state='active'");
  expect(epoch("dev")).toBe(dev);
  db.exec("UPDATE policy_entry SET environment='test' WHERE unit_key='probe'");
  expect(epoch("dev")).toBe(dev + 1);
  expect(epoch("test")).toBe(other + 1);
});

test("compaction is resumable and preserves Unicode, logical indexes and export", async () => {
  const spec = JSON.stringify({
    openapi: "3.0.3",
    info: { title: "Žluťoučký 🐎".repeat(200), version: "1" },
    paths: Object.fromEntries(
      Array.from({ length: 50 }, (_, i) => [
        "/orders/" + i,
        { get: { operationId: "orders" + i, responses: { "200": { description: "OK" } } } },
      ]),
    ),
  });
  const a = await publishApi(cp, { backendUrl: "https://example.com", spec, subscribe: false });
  const db = cp.app.db;
  const read = () =>
    db
      .query<{ id: string; model: Uint8Array; index_json: Uint8Array; version_digest: string }, [string]>(
        "SELECT id,model,index_json,version_digest FROM revision WHERE resource_id=?",
      )
      .get(a.resourceId)!;
  const before = read();
  expect(typeof before.model).toBe("object");
  expect(typeof before.index_json).toBe("object");
  db.run("UPDATE revision SET model=?,index_json=?,original=?,original_bytes=NULL WHERE id=?", [
    readSource(before.model),
    readSource(before.index_json),
    spec,
    before.id,
  ]);
  const list = async () =>
    (await cp.call("GET", "/api/resources/" + a.resourceId + "/revisions", { cookie: a.pavel })).json();
  const legacy = await list();
  expect(legacy.items[0].originalBytes).toBe(Buffer.byteLength(spec));
  expect(compactRevisions(db, 1)).toBe(1);
  expect(compactRevisions(db, 1)).toBe(0);
  expect(await list()).toEqual(legacy);
  const next = read();
  expect(next.version_digest).toBe(before.version_digest);
  expect(readSource(next.model)).toBe(readSource(before.model));
  expect(readSource(next.index_json)).toBe(readSource(before.index_json));
  expect(
    await (
      await cp.call("GET", "/api/revisions/" + before.id + "/spec?format=original", { cookie: a.pavel })
    ).text(),
  ).toBe(spec);
});

test("quota baseline negotiates by instance, invalidates on change, expires and cannot survive restart", async () => {
  const db = cp.app.db;
  let now = Date.now();
  const start = windowStart(3600, now);
  db.run(
    `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<600)
    INSERT INTO usage_counter SELECT 'sub'||i,'dev','route','scope',3600,?,1,? FROM n`,
    [start, new Date(now).toISOString()],
  );
  const report = async (id?: string) => {
    const res = await cp.call("POST", "/api/gateway/poll", {
      headers: { authorization: "Bearer " + cp.token },
      body: {
        wireVersion: 8,
        instance: { name: "test-1", runId: "quota-run" },
        acceptsQuotaGzip: true,
        quotaSnapshot: id,
      },
    });
    expect(res.status).toBe(200);
    return res.json();
  };
  const full = await report();
  expect(full.quotaGzip).toBeTruthy();
  const raw = Bun.gunzipSync(Buffer.from(full.quotaGzip, "base64"));
  expect(JSON.parse(Buffer.from(raw).toString())).toHaveLength(600);
  expect(new Bun.CryptoHasher("sha256").update(raw).digest("hex")).toBe(full.quotaSnapshot);
  expect((await report(full.quotaSnapshot)).quotaGzip).toBeUndefined();
  expect((await report()).quotaGzip).toBe(full.quotaGzip);
  cp.app.quota.accept("dev", [
    {
      subscriptionId: "sub1",
      scopeKind: "route",
      scopeId: "scope",
      periodSec: 3600,
      windowStart: start,
      count: 1,
    },
  ]);
  const changed = await report(full.quotaSnapshot);
  expect(changed.quotaSnapshot).not.toBe(full.quotaSnapshot);
  expect(changed.quotaGzip).toBeTruthy();
  const service = new QuotaService(db, 600, () => now);
  const initial = service.pollTotals("dev", true);
  expect(initial.quotaSnapshot).toBeTruthy();
  expect(service.pollTotals("test", true, initial.quotaSnapshot)).toEqual({});
  now = Date.parse(start) + 3600000;
  expect(service.pollTotals("dev", true, initial.quotaSnapshot)).toEqual({});
  cp.restart();
  expect((await report(changed.quotaSnapshot)).quotaGzip).toBeTruthy();
});

test("live quota capacity is negotiated independently of the configured receiver", () => {
  const { db } = cp.app;
  const now = Date.now();
  const start = windowStart(86400, now);
  const add = (from: number, through: number) =>
    db.run(
      `WITH RECURSIVE seq(i) AS (SELECT ? UNION ALL SELECT i+1 FROM seq WHERE i<?)
       INSERT INTO usage_counter SELECT 'sub'||i,'dev','operation','r:op',86400,?,1,? FROM seq`,
      [from, through, start, new Date(now).toISOString()],
    );
  for (const n of [45000, 90000, 135000]) {
    add(n - 44999, n);
    const service = new QuotaService(db, 200000, () => now);
    const baseline = service.pollTotals("dev", true);
    expect(baseline.quotaIncomplete).toBeUndefined();
    const raw = Bun.gunzipSync(Buffer.from(baseline.quotaGzip!, "base64"));
    expect(JSON.parse(Buffer.from(raw).toString())).toHaveLength(n);
    expect(service.pollTotals("dev", true, baseline.quotaSnapshot)).toEqual({
      quotaSnapshot: baseline.quotaSnapshot,
    });
    if (n === 135000) {
      const legacy = service.pollTotals("dev", false);
      expect(legacy.quotaAggregates).toHaveLength(100000);
      expect(legacy.quotaIncomplete).toBe(true);
    }
  }
  add(135001, 200001);
  const over = new QuotaService(db, 200000, () => now).pollTotals("dev", true);
  expect(over).toEqual({ quotaIncomplete: true });
}, 30000);

test("delimiter characters never merge distinct quota keys before or after replay", () => {
  const base = { periodSec: 3600, windowStart: windowStart(3600), count: 1 };
  cp.app.quota.accept("dev", [
    { ...base, subscriptionId: "s", scopeKind: "route", scopeId: "r|operation|op" },
    { ...base, subscriptionId: "s|route|r", scopeKind: "operation", scopeId: "op" },
  ], { instanceId: "gw", runId: "run", seq: 1 });
  expect(cp.app.quota.aggregatesFor("dev")).toHaveLength(2);
  const resumed = new QuotaService(cp.app.db);
  expect(resumed.flush()).toBe(2);
  expect(resumed.aggregatesFor("dev").map(row => row.count)).toEqual([1, 1]);
});

test("withdrawal invalidates the first transition only and removal clears the FTS projection", async () => {
  const api = await publishApi(cp, { backendUrl: "https://example.com" });
  const db = cp.app.db;
  const epoch = () => db.query<{n:number},[]>("SELECT subscriptions n FROM gateway_local_epoch WHERE environment='dev'").get()!.n;
  const before = epoch();
  db.exec("UPDATE subscription SET state='revoking'");
  expect(epoch()).toBe(before+1);
  db.exec("UPDATE subscription SET state='revoked'");
  expect(epoch()).toBe(before+1);
  const indexed = () => db.query("SELECT rowid FROM resource_fts WHERE resource_id=?").all(api.resourceId);
  expect(indexed()).toHaveLength(1);
  db.run("DELETE FROM resource WHERE id=?", [api.resourceId]);
  expect(indexed()).toHaveLength(0);
  expect(db.query("SELECT docid FROM resource_search_key WHERE resource_id=?").get(api.resourceId)).toBeNull();
});

test("escaped JSON over 64 MiB produces neither a partial array nor a receipt", () => {
  const db = cp.app.db;
  const now = Date.now();
  // Each control character occupies six bytes on the JSON wire.
  db.run(`WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM seq WHERE i<1024)
    INSERT INTO usage_counter SELECT 's'||i,'dev','operation',?,86400,?,1,? FROM seq`,
    ["\u0001".repeat(11000), windowStart(86400,now), new Date(now).toISOString()]);
  const service = new QuotaService(db, 200000, () => now);
  expect(service.pollTotals("dev", true)).toEqual({ quotaIncomplete: true });
  expect(service.pollTotals("dev", false)).toEqual({ quotaIncomplete: true });
  db.run("DELETE FROM usage_counter");
  expect(service.pollTotals("dev", true)).toEqual({});
}, 30000);
