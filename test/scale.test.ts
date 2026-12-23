import { readWindow } from "../control-plane/src/api/telemetry.ts";
import { writeSeries } from "../control-plane/src/telemetry.ts";
import { pruneRevisions } from "../control-plane/src/retention.ts";
import { afterEach, beforeEach, test, expect } from "bun:test";
import { join } from "node:path";
import { readFileSync, readdirSync, writeFileSync, unlinkSync } from "node:fs";
import { makeCp, publishApi, type TestCp } from "./helpers.ts";
import { chunks } from "../control-plane/src/config-chunks.ts";
import { fleetApplied } from "../control-plane/src/operations.ts";
import { metricsDb, metricsPartial } from "../control-plane/src/metrics-store.ts";
import { storeSource, readSource } from "../control-plane/src/revision-source.ts";
import { startBackups } from "../control-plane/src/backup-schedule.ts";
import { inspectRecovery } from "../control-plane/src/recovery.ts";
import { windowStart } from "../shared/quota.ts";
import { archiveAudit } from "../scripts/archive-audit.ts";

let cp: TestCp;
beforeEach(() => {
  cp = makeCp();
});
afterEach(() => cp.close());

test("an audit write failure rolls back the token", async () => {
  const cookie = await cp.login("alice");
  cp.app.db.exec(
    "CREATE TRIGGER reject_audit BEFORE INSERT ON audit BEGIN SELECT RAISE(ABORT,'audit unavailable'); END",
  );
  const response = await cp.call("POST", "/api/targets/dev/instances", { cookie, body: { name: "extra" } });
  expect(response.status).toBe(500);
  expect(cp.app.db.query("SELECT id FROM gateway_instance WHERE name='extra'").get()).toBeNull();
});

test("even removed placements require a fresh acknowledgement from their target", async () => {
  const { resourceId } = await publishApi(cp, { backendUrl: "https://example.com" });
  const { db, gatewayConfig } = cp.app;
  const dev = db.query<{ id: string }, []>("SELECT id FROM target WHERE environment='dev' LIMIT 1").get()!.id;
  db.run("INSERT INTO target(id,environment,name,adapter) VALUES('remote','dev','remote','native')");
  db.run("INSERT INTO route_gateway(resource_id,environment,target_id) VALUES(?,'dev','remote')", [
    resourceId,
  ]);
  const acknowledge = () =>
    db.run("UPDATE gateway_instance SET last_seen_at=?,config_digest=? WHERE target_id=?", [
      new Date().toISOString(),
      gatewayConfig.forTarget("dev", dev).digest,
      dev,
    ]);
  acknowledge();
  expect(fleetApplied(cp.app, "dev")).toBeFalse();
  db.run("DELETE FROM route_gateway WHERE target_id='remote'");
  acknowledge();
  expect(fleetApplied(cp.app, "dev")).toBeFalse();
  db.run(
    "INSERT INTO gateway_instance(id,target_id,name,token_hash,last_seen_at,config_digest) VALUES('extra','remote','extra','hash',?,?)",
    [new Date(Date.now() - 86400_000).toISOString(), gatewayConfig.forTarget("dev", "remote").digest],
  );
  expect(fleetApplied(cp.app, "dev")).toBeFalse();
  db.run("UPDATE gateway_instance SET last_seen_at=? WHERE id='extra'", [new Date().toISOString()]);
  expect(fleetApplied(cp.app, "dev")).toBeTrue();
});

test("quota acknowledgment survives both sides of consolidation and a full inbox disk", () => {
  const batch = Array.from({ length: 3000 }, (_, i) => ({
    scopeKind: "route" as const,
    scopeId: "res",
    subscriptionId: "sub" + i,
    count: 2,
    periodSec: 86400,
    windowStart: windowStart(86400),
  }));
  const send = (seq: number) =>
    cp.app.quota.accept("dev", batch.slice((seq - 1) * 1000, seq * 1000), {
      instanceId: "replica",
      runId: "first",
      seq,
    });
  expect(send(1)).toBe(1);
  cp.app.db.exec(
    "CREATE TRIGGER reject_inbox BEFORE INSERT ON quota_inbox BEGIN SELECT RAISE(ABORT,'full'); END",
  );
  expect(() => send(2)).toThrow("full");
  cp.app.db.exec("DROP TRIGGER reject_inbox");
  cp.restart();
  expect(send(1)).toBe(1);
  expect(send(2)).toBe(2);
  expect(send(3)).toBe(3);
  expect(cp.app.quota.aggregatesFor("dev")).toHaveLength(3000);
  cp.restart();
  expect(send(3)).toBe(3);
  expect(cp.app.quota.aggregatesFor("dev").every((d) => d.count === 2)).toBeTrue();
});

test("chunk reads are scoped to a current generation and a live token", async () => {
  const id = cp.app.db
    .query<{ id: string }, []>("SELECT id FROM target WHERE environment='dev' LIMIT 1")
    .get()!.id;
  const doc = cp.app.gatewayConfig.forTarget("dev", id);
  const { manifest, parts } = chunks(doc);
  const path = "/api/gateway/chunks/" + manifest.generation + "/0";
  const get = () => cp.call("GET", path, { headers: { authorization: "Bearer " + cp.token } });
  expect((await cp.call("GET", path)).status).toBe(401);
  const response = await get();
  expect(response.status).toBe(200);
  expect(Buffer.from(await response.arrayBuffer()).equals(parts[0]!)).toBeTrue();
  await publishApi(cp, { backendUrl: "https://example.com" });
  expect((await get()).status).toBe(404);
  cp.app.db.run("UPDATE gateway_instance SET revoked_at='revoked'");
  expect([401, 403]).toContain((await get()).status);
});

test("legacy rollups move once and new writes go to an independent writer", async () => {
  const { db, telemetry } = cp.app;
  db.run(
    "INSERT INTO telemetry_rollup VALUES('dev',(SELECT id FROM gateway_instance LIMIT 1),'old','2025-01-01','r','s','ok',200,3,1,1,1,1,'[]','[]',0,0)",
  );
  const path = join(cp.dir, "metrics.sqlite");
  telemetry.separate(path, [cp.app.config.dbPath]);
  try {
    expect(db.query("SELECT * FROM telemetry_rollup").get()).toBeNull();
    expect(metricsDb(db).query("SELECT count FROM telemetry_rollup").get()).toEqual({ count: 3 });
    telemetry.start(10);
    telemetry.accept("dev", "i", "new", {
      droppedSeries: 0,
      droppedWindows: 0,
      windows: [
        {
          windowStart: "2025-01-02",
          series: [
            {
              resourceId: "r",
              subscriptionId: "s",
              outcome: "ok",
              status: 200,
              count: 7,
              durationMsSum: 1,
              durationMsMax: 1,
              bytesIn: 1,
              bytesOut: 1,
              buckets: [],
              gatewayBuckets: [],
              backendMsSum: 1,
              backendCount: 1,
            },
          ],
        },
      ],
    });
    for (let i = 0; i < 150 && telemetry.pending; i++) await Bun.sleep(20);
    expect(telemetry.pending).toBe(0);
    expect(metricsPartial(db)).toBeFalse();
    expect(metricsDb(db).query("SELECT sum(count) n FROM telemetry_rollup").get()).toEqual({ n: 10 });
  } finally {
    await telemetry.close();
  }
});

test("an unusable metrics volume leaves the core writable and marks evidence partial", async () => {
  const { db, telemetry, config } = cp.app;
  expect(() => telemetry.separate(config.dbPath, [config.dbPath])).toThrow("own file");
  telemetry.separate(join(config.dbPath, "unavailable"), [config.dbPath]);
  try {
    expect(metricsPartial(db)).toBeTrue();
    await publishApi(cp, { backendUrl: "https://example.com" });
    expect(db.query("SELECT id FROM release").get()).toBeTruthy();
  } finally {
    await telemetry.close();
  }
});

test("dashboard totals and application ownership survive more than 200,000 telemetry rows", async () => {
  const { resourceId, pavel } = await publishApi(cp, { backendUrl: "https://example.com" });
  const { db, telemetry } = cp.app;
  telemetry.separate(join(cp.dir, "scoped.sqlite"), [cp.app.config.dbPath]);
  try {
    const metrics = metricsDb(db);
    const now = new Date().toISOString();
    const sample = {
      environment: "dev",
      instanceId: "i",
      runId: "run",
      windowStart: now,
      resourceId,
      subscriptionId: "s",
      outcome: "ok",
      status: 200,
      count: 3,
      durationMsSum: 1,
      durationMsMax: 1,
      bytesIn: 1,
      bytesOut: 1,
      buckets: [],
      gatewayBuckets: [],
      backendMsSum: 0,
      backendCount: 0,
    };
    writeSeries(metrics, [sample]);
    for (let offset = 0; offset <= 200000; offset += 5000) {
      writeSeries(
        metrics,
        Array.from({ length: offset === 200000 ? 1 : 5000 }, (_, i) => ({
          ...sample,
          resourceId: "unrelated",
          subscriptionId: String(offset + i),
          count: 1,
        })),
      );
    }
    const broadScope = [resourceId, ...Array.from({ length: 128 }, (_, i) => "absent-" + i)];
    const broadRows = readWindow(metrics, "dev", now, undefined, broadScope);
    expect(broadRows.map((row) => row.resource_id)).toEqual([resourceId]);
    const cookie = await cp.login("alice");
    const admin = await cp.call("GET", "/api/dashboard?environment=dev&sinceMin=60", { cookie });
    expect(admin.status).toBe(200);
    expect((await admin.json()).owner.traffic).toMatchObject({
      requests: 200004, truncated: false, previous: { requests: 0 },
    });
    const report = await cp.call("GET", "/api/telemetry/summary?environment=dev&sinceMin=60", { cookie });
    expect(await report.json()).toMatchObject({ truncated: false, totals: { requests: 200004 } });
    const reply = await cp.call("GET", "/api/dashboard?environment=dev&sinceMin=60", { cookie: pavel });
    expect(reply.status).toBe(200);
    const body = await reply.json();
    expect(body.owner.traffic.truncated).toBeFalse();
    expect(body.owner.traffic.requests).toBe(3);
    expect(JSON.stringify(body)).toContain(resourceId);
    expect(JSON.stringify(body)).not.toContain("unrelated");
  } finally {
    await telemetry.close();
  }
}, 20000);

test("compressible UTF-8 definitions round trip and legacy text remains readable", () => {
  const source = "Žluťoučký 🐎\n".repeat(3000);
  const stored = storeSource(source);
  expect(typeof stored).not.toBe("string");
  expect(readSource(stored)).toBe(source);
  expect(readSource(source)).toBe(source);
});

test("rotation preserves manual files and counts only present copies, recovery is fenced", async () => {
  const { config } = cp.app;
  await publishApi(cp, { backendUrl: "https://example.com" });
  config.backupKeep = 2;
  config.backupDir = join(cp.dir, "backups");
  config.backupReplicaDir = join(cp.dir, "replicas");
  const run = () => startBackups(cp.app)();
  await run();
  const first = readdirSync(config.backupDir)[0]!;
  await run();
  unlinkSync(
    join(
      config.backupDir,
      readdirSync(config.backupDir).find((n) => n !== first)!,
    ),
  );
  writeFileSync(join(config.backupDir, "manual.sqlite"), "keep");
  await run();
  expect(readdirSync(config.backupDir)).toContain(first);
  const snapshot = join(config.backupDir, first);
  expect(inspectRecovery(snapshot, config.kekPath)).toMatchObject({ admission: false });
  const inspection = Bun.spawnSync(
    [process.execPath, join(import.meta.dir, "../control-plane/src/server.ts")],
    {
      env: {
        ...process.env,
        AUTH_PROVIDERS: "",
        DB_PATH: snapshot,
        KEK_PATH: config.kekPath,
        CONTROL_PLANE_RECOVERY_ONLY: "1",
      },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 10000,
    },
  );
  expect(inspection.exitCode, inspection.stderr.toString()).toBe(0);
  expect(JSON.parse(inspection.stdout.toString())).toMatchObject({ admission: false });
  expect(readdirSync(config.backupDir)).toHaveLength(3);
  await run();
  expect(readdirSync(config.backupDir)).not.toContain(first);
  expect(readdirSync(config.backupDir)).toHaveLength(3);
  expect(readdirSync(config.backupReplicaDir)).toHaveLength(2);
  const archive = join(cp.dir, "audit.ndjson");
  const { count, sha256 } = archiveAudit(config.dbPath, archive);
  expect(sha256).toHaveLength(64);
  expect(count).toBeGreaterThan(0);
  expect(readFileSync(archive, "utf8").trim().split("\n")).toHaveLength(count);
  expect(() => archiveAudit(config.dbPath, archive)).toThrow();
}, 20000);

test("cloning and correcting a compressed revision preserve the exact export", async () => {
  const definition = (id: string) =>
    JSON.stringify({
      openapi: "3.0.3",
      info: { title: "Orders", version: "1", description: "Žluťoučký 🐎 ".repeat(1000) },
      paths: { "/orders": { get: { operationId: id, responses: { "200": { description: "OK" } } } } },
    });
  const a = definition("before"),
    b = definition("after");
  const { resourceId, pavel } = await publishApi(cp, {
    backendUrl: "https://example.com",
    spec: a,
    subscribe: false,
  });
  const v = await (
    await cp.call("POST", "/api/resources/" + resourceId + "/versions", {
      cookie: pavel,
      body: { apiVersion: "v2" },
    })
  ).json();
  const revision = (id: string) =>
    cp.app.db
      .query<{ id: string; digest: string; type: string }, [string]>(
        "SELECT id,version_digest AS digest,typeof(original) AS type FROM revision WHERE resource_id=?",
      )
      .get(id)!;
  const read = async (id: string) =>
    (
      await cp.call("GET", "/api/revisions/" + revision(id).id + "/spec?format=original", { cookie: pavel })
    ).text();
  const copy = revision(v.id);
  expect(copy.type).toBe("blob");
  expect(await read(v.id)).toBe(a);
  const updated = await cp.call("PUT", "/api/revisions/" + copy.id + "/spec", {
    cookie: pavel,
    headers: { "if-match": copy.digest },
    body: { spec: b },
  });
  expect(updated.status).toBe(200);
  expect(revision(v.id).type).toBe("blob");
  expect(await read(v.id)).toBe(b);
  expect(await read(resourceId)).toBe(a);
});

test("capacity inspection is scoped to an administrator and reports legacy replicas", async () => {
  const target = cp.app.db
    .query<{ name: string }, []>("SELECT name FROM target WHERE environment='dev' LIMIT 1")
    .get()!;
  const path = "/api/gateways/dev/" + target.name + "/capacity";
  expect((await cp.call("GET", path, { cookie: await cp.login("pavel") })).status).toBe(403);
  const response = await cp.call("GET", path, { cookie: await cp.login("alice") });
  expect(response.status).toBe(200);
  const result = await response.json();
  expect(result.documentBytes).toBeGreaterThan(0);
  expect(result.legacyOrUnknown.length).toBeGreaterThan(0);
  expect(result.quotaLegacyOrUnknown).toEqual(result.legacyOrUnknown);
  expect(result.quotaEntryLimit).toBe(cp.app.config.maxQuotaEntries);
  expect(result.withinLimit).toBeTrue();
});

test("orphan collection runs without tombstones and rolls back if audit fails", () => {
  const db = cp.app.db;
  db.run("INSERT INTO artifact VALUES('orphan','json-schema','{}',2,'2026-01-01')");
  db.exec(
    "CREATE TRIGGER fail_prune BEFORE INSERT ON audit BEGIN SELECT RAISE(ABORT,'audit unavailable'); END",
  );
  expect(() => pruneRevisions(cp.app)).toThrow("audit unavailable");
  expect(db.query("SELECT digest FROM artifact WHERE digest='orphan'").get()).toBeTruthy();
  db.exec("DROP TRIGGER fail_prune");
  expect(pruneRevisions(cp.app)).toEqual({ tombstoned: 0, artifactsDropped: 1 });
  expect(pruneRevisions(cp.app)).toEqual({ tombstoned: 0, artifactsDropped: 0 });
});
