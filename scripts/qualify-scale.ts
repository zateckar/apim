import { reindexAll } from "../control-plane/src/search.ts";
import { windowStart } from "../shared/quota.ts";
// Run in the lifecycle image with a disposable control plane, gateway, nginx and origin.
// Arguments select family count, operations per version and optional distinct indexes. No existing database is opened.
import { tmpdir } from "node:os";
import { storeSource } from "../control-plane/src/revision-source.ts";
import { loadConfig } from "../control-plane/src/config.ts";
import { createApp, startServer } from "../control-plane/src/server.ts";
import {
  mintInstanceToken,
  hashToken,
  decrypt,
  encrypt,
  loadKek,
  mintSubscriptionKey,
} from "../control-plane/src/crypto.ts";
import { Gateway, Nginx, waitFor } from "../lifecycle/harness.ts";
import { runKeyExpiry } from "../control-plane/src/key-expiry.ts";
import { enqueueArtifactBackfill } from "../control-plane/src/jobs.ts";
import { chunks } from "../control-plane/src/config-chunks.ts";
import { openDb } from "../control-plane/src/db.ts";

import { pollBody } from "../control-plane/src/api/gateway.ts";
import { verifiedBackup, replicateBackup } from "../control-plane/src/recovery.ts";
import { statSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";

import { testKey } from "./estate-soak.ts";
import { runSoak, startSoakOrigin } from "./soak-supervisor.ts";
const soak = Bun.argv.includes("soak");
const n = Number(Bun.argv[2] || 5000),
  ops = Number(Bun.argv[3] || 10);
const dir = mkdtempSync(join(tmpdir(), "apim-scale-"));
const [path, key, bak, rep] = ["source.sqlite", "key", "backup.sqlite", "replica.sqlite"].map((f) =>
  join(dir, f),
) as [string, string, string, string];
let closed = false;
const db = openDb(path),
  k = loadKek(db, key),
  now = new Date().toISOString();
const config = loadConfig({
  port: 0,
  dbPath: path,
  kekPath: key,
  publicUrl: "https://control.example.org",
  authProviders: ["dev"],
  targets: [],
});
let originCalls = 0;
const origin = soak
  ? await startSoakOrigin()
  : Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => {
        originCalls++;
        return new Response("scale-ok");
      },
    });
const binding = JSON.stringify({ pool: [{ url: "http://127.0.0.1:" + origin.port }], rule: "failover" });
const sql = (s: string, ...a: (string | number | Uint8Array)[]) => db.query(s).run(...a);
const timed = <T>(label: string, f: () => T) => {
  const start = performance.now();
  const r = f();
  console.log(
    label,
    +(performance.now() - start).toFixed(2),
    "ms",
    Math.round(process.memoryUsage.rss() / 1048576),
    "MiB RSS",
  );
  return r;
};
import { normalizeSpec } from "../control-plane/src/normalize.ts";
import { compileAndStore } from "../control-plane/src/artifacts.ts";
import { digestOf } from "../shared/canonical.ts";

const envs = ["dev", "test", "prod"];
// Distinct mode gives each version its own valid operation index and revision digest.
const distinct = Bun.argv[4] === "distinct";
const definitions = (suffix = "", validate = false) =>
  [1, 2, 3].map((j) => {
    const raw = JSON.stringify({
      openapi: "3.0.3",
      info: { title: "Orders", version: "1.0." + j },
      // The soak adds blocking JSON validation to one in ten deployed versions.
      paths: Object.fromEntries(
        Array.from({ length: ops }, (_, i) => [
          "/orders" + i,
          {
            ...(validate && i === 0
              ? { post: validatedOperation(suffix) }
              : {
                  get: {
                    operationId: "getOrder" + i + suffix,
                    summary: "Retrieve order details for a given customer identifier".padEnd(
                      Bun.argv.includes("long") ? 500 : 0,
                      "x",
                    ),
                    responses: { "200": { description: "Success" } },
                  },
                }),
          },
        ]),
      ),
    });
    const { model, format } = normalizeSpec(raw);
    const { digest, index } = compileAndStore(db, model, 8388608);
    if (Boolean(digest) !== validate || index.length !== ops) throw Error("unexpected schema");
    return {
      raw,
      stored: storeSource(raw),
      model: storeSource(JSON.stringify(model)),
      format,
      artifact: digest ?? "",
      hash: digestOf(model),
      idx: storeSource(JSON.stringify(index)),
    };
  });
function validatedOperation(suffix: string) {
  const shape = {
    type: "object",
    required: ["id"],
    properties: {
      id: { type: "integer", minimum: 0 },
      title: { type: "string" },
      rows: {
        type: "array",
        items: {
          type: "object",
          required: ["id", "message"],
          properties: { id: { type: "integer" }, message: { type: "string" } },
        },
      },
    },
  };
  const content = { "application/json": { schema: shape } };
  return {
    operationId: "writeOrder" + suffix,
    requestBody: { required: true, content },
    responses: { "200": { description: "Order", content } },
  };
}
const shared = definitions();
const { raw, model, idx } = shared[2]!;
try {
  console.log(
    n,
    ops,
    "operations",
    idx.length,
    "index bytes",
    raw.length,
    model.length,
    "orig/model",
    db.query("pragma synchronous").get(),
  );
  timed(
    "seed",
    db.transaction(() => {
      for (const e of envs)
        sql("insert into target(id,environment,name,adapter) values(?,?,?,?)", e, e, "managed", "native");
      for (const a of ["owner", "consumer1", "consumer2", "consumer3"])
        sql("insert into application(id,name) values(?,?)", a, a);
      for (let i = 0; i < n * 3; i++) {
        const revisions =
          distinct || (soak && i % 10 === 1) ? definitions("_" + i, soak && i % 10 === 1) : shared;
        const id = "res_" + String(i).padStart(10, "0"),
          prod = "prd_" + id.slice(4),
          v = "v" + (1 + (i % 3)),
          name = "Orders " + Math.floor(i / 3);
        sql(
          "insert into resource(id,kind,name,application_id,api_version,created_at,updated_at) values(?,'rest',?,'owner',?,?,?)",
          id,
          name,
          v,
          now,
          now,
        );
        sql("insert into product(id,name,application_id) values(?,?,'owner')", prod, name + " " + v);
        sql("insert into product_member values(?,?)", prod, id);
        for (let j = 1; j <= 3; j++)
          sql(
            "insert into revision(id,resource_id,rev,model,original,original_format,version_digest,created_by,created_at,index_json,artifact_digest,original_bytes) values(?,?,?,?,?,?,?,'seed',?,?,?,?)",
            id + j,
            id,
            j,
            revisions[j - 1]!.model,
            revisions[j - 1]!.stored,
            revisions[j - 1]!.format,
            revisions[j - 1]!.hash,
            now,
            revisions[j - 1]!.idx,
            revisions[j - 1]!.artifact,
            Buffer.byteLength(revisions[j - 1]!.raw),
          );
        for (const e of envs) {
          sql(
            "insert into release(id,resource_id,revision_id,environment,state,version_digest,released_by,released_at) values(?,?,?,?,'converged',?,'seed',?)",
            id + e,
            id,
            id + 3,
            e,
            revisions[2]!.hash,
            now,
          );
          sql("insert into route values(?,?,?,?)", id, e, "*", "/orders/" + i);
          sql("insert into route_gateway(resource_id,environment,target_id) values(?,?,?)", id, e, e);
          sql("insert into binding values(?,?,?)", id, e, binding);
          for (const [unit, value] of Object.entries({
            timeoutMs: 10000,
            ...(soak && i === 0
              ? { passthrough: { sse: true, streamIdleTimeoutSec: 30, maxConnectionSec: 600 } }
              : {}),
            ...(soak && i % 10 === 1 ? { validate: { request: "blocking", response: "blocking" } } : {}),
            ...(soak && i % 10 === 2
              ? {
                  quota: {
                    calls: 1000000,
                    periodSec: 86400,
                    per: "fleet",
                    by: "subscription",
                    scope: "route",
                  },
                }
              : {}),
            "auth.subscriptionKey": { in: "header", name: "X-Api-Key" },
            concurrency: { maxInFlight: 100, per: "instance" },
          }))
            sql(
              "insert into policy_entry(resource_id,environment,unit_key,value_json,updated_by,updated_at) values(?,?,?,?,'seed',?)",
              id,
              e,
              unit,
              JSON.stringify(value),
              now,
            );
          for (let j = 1; j <= 3; j++)
            sql(
              "insert into subscription(id,product_id,application_id,environment,state,primary_key_enc,secondary_key_enc,created_at) values(?,?,?,?,'active',?,?,?)",
              "sub_" + String(i * 9 + envs.indexOf(e) * 3 + j).padStart(10, "0"),
              prod,
              "consumer" + j,
              e,
              encrypt(soak && e === "dev" && j === 1 ? testKey(i) : mintSubscriptionKey(e), k),
              encrypt(mintSubscriptionKey(e), k),
              now,
            );
        }
      }
    }),
  );
  db.exec("pragma wal_checkpoint(truncate)");
  console.log("bytes", statSync(path).size);

  timed("index catalog", () => reindexAll(db));
  // Three concurrent operation counters per subscription cross the legacy
  // ceiling. Start with a full baseline and require its reuse on the delta poll.
  const period = 30 * 86400;
  for (let scope = 1; scope <= 3; scope++) {
    sql(
      `INSERT INTO usage_counter
         SELECT id, environment, 'operation', ?, ?, ?, 1, ?
         FROM subscription WHERE environment='dev'`,
      "orders:op" + scope,
      period,
      windowStart(period),
      now,
    );
  }
  db.exec("PRAGMA wal_checkpoint(truncate)");
  console.log("bytes with search and quota", statSync(path).size);
  db.close();
  closed = true;
  const app = createApp(config);
  const token = mintInstanceToken();
  app.db.run("INSERT INTO gateway_instance(id,target_id,name,token_hash) VALUES('scale','dev','scale',?)", [
    hashToken(token),
  ]);
  const server = startServer(app, undefined, "127.0.0.1");
  const url = "http://127.0.0.1:" + server.port;
  let gateway: Gateway | undefined, edge: Nginx | undefined;
  try {
    // Exercise the HTTP handler as one of the three overlapping consumers.
    // 2,000 candidates would hide most of this fixture even without a filter.
    app.db.run("INSERT INTO membership(application_id,user_id) VALUES('consumer1','clara')");
    const login = await fetch(url + "/api/auth/dev-login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ userId: "clara" }),
    });
    const cookie = login.headers.get("set-cookie")?.split(";")[0];
    if (!cookie) throw Error("catalog login failed " + login.status);
    await login.text();
    const samples: number[] = [];
    for (let i = 0; i < 4; i++) {
      const start = performance.now();
      const page = await (await fetch(url + "/api/catalog", { headers: { cookie } })).json();
      if (
        page.truncated ||
        page.total !== 3 * n ||
        page.items.length !== Math.min(50, 3 * n) ||
        page.items.some(
          (card: { subscriberCount: number; subscribed: boolean; operationCount: number }) =>
            card.subscriberCount !== 3 || !card.subscribed || card.operationCount !== ops,
        )
      )
        throw Error("catalog coverage or subscription projection mismatch");
      if (i) samples.push(performance.now() - start);
    }
    console.log("catalog median", samples.sort((a, b) => a - b)[1], "ms");
    const facetsStart = performance.now();
    const facets = await (await fetch(url + "/api/catalog/facets", { headers: { cookie } })).json();
    if (
      facets.total !== 3 * n ||
      facets.truncated ||
      facets.environments.length !== 3 ||
      facets.environments.some((e: { count: number }) => e.count !== 3 * n)
    )
      throw Error("facet coverage");
    console.log("facets", performance.now() - facetsStart, "ms");
    const last = Buffer.from(String(3 * n - 1)).toString("base64url");
    const tail = await (
      await fetch(url + "/api/catalog?sort=name&cursor=" + last, { headers: { cookie } })
    ).json();
    if (tail.items.length !== 1 || tail.cursor) throw Error("last catalog page lost");

    timed("idle expiry", () => runKeyExpiry(app));
    timed("idle backfill", () => enqueueArtifactBackfill(app.db));
    const workspace = await (
      await fetch(
        url +
          "/api/resources?workspace=consumer1&section=apis&cursor=" +
          Buffer.from(String(n - 1)).toString("base64url"),
        { headers: { cookie } },
      )
    ).json();
    if (
      workspace.total !== n ||
      workspace.items.length !== 3 ||
      workspace.items.some((r: any) => r.products.length !== 1 || r.environments.length !== 3)
    )
      throw Error("last workspace page lost: " + JSON.stringify(workspace).slice(0, 200));
    const lastId = "res_" + String(3 * n - 1).padStart(10, "0");
    const relationships = await (
      await fetch(url + "/api/subscriptions?resource=" + lastId + "&counts=1&limit=2", {
        headers: { cookie },
      })
    ).json();
    if (
      relationships.total !== 3 ||
      !relationships.nextCursor ||
      relationships.items.some((r: any) => r.firstMemberId !== lastId)
    )
      throw Error("wrong relationship page: " + JSON.stringify(relationships).slice(0, 200));
    if (soak) {
      await runSoak(app, url, token, dir, n);
    } else if (Bun.argv.includes("mixed")) {
      const login = await fetch(url + "/api/auth/dev-login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ userId: "alice" }),
      });
      const admin = login.headers.get("set-cookie")!.split(";")[0]!;
      await login.text();
      await qualifyMixed(app, url, admin, token);
    } else {
      const cache = app.gatewayConfig;
      const get = (e = "dev") => cache.forTarget(e, e);
      // The reference cache is independent of the worker that serves the poll.
      const doc = timed("cold dev", () => get());
      if (doc.errors.length || doc.routes.length !== 3 * n || doc.subscriptions.length !== 9 * n)
        throw Error("incomplete projection");
      cache.remember("dev", "dev", doc);
      const { manifest } = timed("manifest", () => chunks(doc));
      console.log("document bytes", manifest.bytes, "chunks", manifest.hashes.length);
      console.log("CP generation peak KiB", process.resourceUsage().maxRSS);
      const test = ops <= 10 ? get("test") : null;
      const options = {
        token,
        name: "scale",
        environment: "dev",
        env: { GATEWAY_CONFIG_CACHE: join(dir, "warm.json") },
      };
      const replica = await Gateway.start({ url }, options);
      gateway = replica;
      edge = await Nginx.start(replica);
      const confirmed = async (digest: string) => {
        const start = performance.now();
        await waitFor(
          "persisted and confirmed digest",
          async () => {
            const h = await replica.health();
            if (h.lastError) throw Error(h.lastError);
            return (
              h.ok &&
              h.persistedDigest === digest &&
              h.configDigest === digest &&
              h.routes === 3 * n &&
              h.quotaKeys === 27 * n &&
              !h.quotaIncomplete &&
              !!app.db
                .query("SELECT 1 FROM gateway_instance WHERE id='scale' AND config_digest=?")
                .get(digest)
            );
          },
          { timeoutMs: 150000, intervalMs: 500 },
        );
        console.log("confirmed", Math.round(performance.now() - start), "ms");
      };
      await confirmed(doc.digest);
      const stored = app.db
        .query<{ v: string }, []>("SELECT primary_key_enc v FROM subscription WHERE id='sub_0000000001'")
        .get()!;
      const target = edge.url + "/orders/0/orders0";
      const request = async () => fetch(target, { headers: { "X-Api-Key": decrypt(stored.v, k) } });
      if ((await (await request()).text()) !== "scale-ok" || (await fetch(target)).status !== 401)
        throw Error("ingress access mismatch");
      app.db.run(
        "UPDATE policy_entry SET value_json='9000' WHERE resource_id='res_0000000000' AND environment='dev' AND unit_key='timeoutMs'",
      );
      const next = timed("dev rebuild", () => get());
      if (test && get("test") !== test) throw Error("unrelated target invalidated");
      const delta = cache.deltaFor("dev", "dev", doc.digest, next, true);
      if (!delta || delta.routes.upsert.length !== 1 || delta.subscriptions.upsert.length)
        throw Error("incorrect delta");
      console.log(
        "delta bytes",
        Buffer.byteLength(
          pollBody({ wireVersion: 8, digest: next.digest, delta, unchanged: false, acceptedWindows: [] }),
        ),
      );
      await confirmed(next.digest);
      if (cache.delivery.deltaBytes > 65536 || !cache.delivery.delta || cache.verification.mismatches)
        throw Error("delivery verification failed");
      // After configuration delta verification, offer one previously unseen
      // counter. The running gateway must install it and present the new receipt.
      if (27 * n >= 1000) {
        const delivery = app.quota.delivery;
        const before = { ...delivery };
        app.quota.accept("dev", [
          {
            subscriptionId: "sub_0000000001",
            scopeKind: "route",
            scopeId: "res_0000000000",
            periodSec: period,
            windowStart: windowStart(period),
            count: 7,
          },
        ]);
        await waitFor("verified quota patch and receipt", async () => {
          const h = await replica.health();
          return (
            h.quotaKeys === 27 * n + 1 &&
            !h.quotaIncomplete &&
            delivery.patches > before.patches &&
            delivery.receipts > before.receipts
          );
        });
        if (delivery.baselines !== before.baselines) throw Error("unexpected quota fallback");
        console.log("quota transfer", delivery);
      }
      const report = timed("verified backup", () => verifiedBackup(path, key, bak));
      if (report.revisions !== n * 9) throw Error("incomplete revision verification");
      if (report.verified !== n * 54) throw Error("incomplete key verification");
      if (timed("replica", () => replicateBackup(bak, key, rep)).verified !== report.verified)
        throw Error("replica mismatch");
      await edge.stop();
      edge = undefined;
      await gateway.stop();
      gateway = undefined;
      await server.stop(true);
      const started = performance.now();
      const recovered = await Gateway.start({ url }, options);
      gateway = recovered;
      await waitFor(
        "offline cache",
        async () => {
          const h = await recovered.health();
          return h.servingFromCache && h.configDigest === next.digest && h.routes === 3 * n;
        },
        { timeoutMs: 30000, intervalMs: 500 },
      );
      const cached = await fetch(recovered.url + "/orders/0/orders0", {
        headers: { "X-Api-Key": decrypt(stored.v, k) },
      });
      if ((await cached.text()) !== "scale-ok") throw Error("offline cache access mismatch");
      console.log("offline recovery", Math.round(performance.now() - started), "ms");
      console.log("PASS", n, ops, report, cache.delivery);
    }
  } finally {
    await edge?.stop();
    await gateway?.stop();
    await server.stop(true);
    app.db.close();
  }
} finally {
  origin.stop(true);
  if (!closed) db.close();
  // The whole folder, not a list of names: one file the list did not know (the gateway's warm.json.usage) made this
  // throw, which failed every run after its PASS and would have replaced a real error. The soak keeps its measurements.
  if (!soak) rmSync(dir, { recursive: true, force: true });
  else
    for (const f of [path, key, bak, rep])
      for (const suffix of ["", "-wal", "-shm"]) rmSync(f + suffix, { force: true });
}

async function qualifyMixed(
  app: ReturnType<typeof createApp>,
  url: string,
  cookie: string,
  devToken: string,
) {
  const members = envs.map((environment, i) => {
    const token = i ? mintInstanceToken() : devToken;
    const name = i ? "scale-" + environment : "scale";
    if (i)
      app.db.run("INSERT INTO gateway_instance(id,target_id,name,token_hash) VALUES(?,?,?,?)", [
        name,
        environment,
        name,
        hashToken(token),
      ]);
    const stored = app.db
      .query<{ v: string }, [string]>("SELECT primary_key_enc v FROM subscription WHERE id=?")
      .get("sub_" + String(i * 3 + 1).padStart(10, "0"))!;
    return { environment, name, token, secret: decrypt(stored.v, k) };
  });
  const probeToken = mintInstanceToken();
  app.db.run(
    "INSERT INTO gateway_instance(id,target_id,name,token_hash) VALUES('deadline','dev','deadline',?)",
    [hashToken(probeToken)],
  );
  const probe = Bun.spawn([process.execPath, "--no-env-file", join(import.meta.dir, "scale-poll-probe.ts")], {
    env: { PROBE_TOKEN: probeToken, PROBE_URL: url },
    stdin: "pipe",
    stdout: "inherit",
    stderr: "inherit",
  });
  const fleet: Gateway[] = [];
  let accepted = 0,
    refused = 0;
  let maxGap = 0,
    then = performance.now();
  const timer = setInterval(() => {
    const now = performance.now();
    maxGap = Math.max(maxGap, now - then);
    then = now;
  }, 25);
  const dashboard = async () => {
    const start = performance.now();
    const response = await fetch(url + "/api/dashboard?environment=all", {
      headers: { cookie },
      signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) throw Error("dashboard " + response.status);
    await response.text();
    return Math.round(performance.now() - start);
  };
  const traffic = async () =>
    Promise.all(
      fleet.map(async (g, i) => {
        const path = g.url + "/orders/0/orders0";
        const good = await fetch(path, { headers: { "X-Api-Key": members[i]!.secret } });
        if ((await good.text()) !== "scale-ok") throw Error("authorized call failed " + good.status);
        accepted++;
        const bad = await fetch(path);
        await bad.text();
        if (bad.status !== 401) throw Error("wrong refusal " + bad.status);
        refused++;
      }),
    );
  const stop = async () => {
    await Promise.all(fleet.splice(0).map((g) => g.stop()));
  };
  try {
    for (let round = 0; round < 2; round++) {
      const started = performance.now();
      const starting = Promise.all(
        members.map(async ({ name, environment, token }, i) => {
          fleet[i] = await Gateway.start({ url }, { name, environment, token });
        }),
      );
      const dashboardMs = await dashboard();
      await starting;
      await waitFor(
        "all replicas to recover",
        async () => {
          for (const g of fleet) {
            const h = await g.health();
            if (h.lastError) throw Error(g.name + " poll: " + h.lastError);
            if (!h.ok || h.routes !== 3 * n || h.persistedDigest !== h.configDigest || h.quotaIncomplete)
              return false;
          }
          return true;
        },
        { timeoutMs: 90000, intervalMs: 250 },
      );
      console.log(
        "fleet",
        round,
        "dashboard ms",
        dashboardMs,
        "activated ms",
        Math.round(performance.now() - started),
      );
      await traffic();
      if (round === 0) {
        const durations: number[] = [];
        const until =
          performance.now() + Number(Bun.argv.find((v) => v.startsWith("seconds="))?.slice(8) ?? 60) * 1000;
        for (let edit = 0; edit < 3 || performance.now() < until; edit++) {
          const before = await Promise.all(fleet.map((g) => g.health()));
          app.db.run(
            "UPDATE policy_entry SET value_json=? WHERE resource_id='res_0000000000' AND unit_key='timeoutMs'",
            [String(9000 + (edit % 1000))],
          );
          let done = false;
          const hammer = (async () => {
            while (!done) {
              await traffic();
              await Bun.sleep(20);
            }
          })();
          try {
            durations.push(await dashboard());
            await waitFor(
              "policy change",
              async () => {
                for (const [i, g] of fleet.entries()) {
                  const h = await g.health();
                  if (h.lastError) throw Error(g.name + " poll: " + h.lastError);
                  if (
                    h.configDigest === before[i].configDigest ||
                    h.persistedDigest !== h.configDigest ||
                    !app.db
                      .query("SELECT 1 FROM gateway_instance WHERE id=? AND config_digest=?")
                      .get(g.name, h.configDigest)
                  )
                    return false;
                }
                return true;
              },
              { timeoutMs: 30000, intervalMs: 250 },
            );
          } finally {
            done = true;
            await hammer;
          }
        }
        console.log("change dashboards ms", durations);
      }
      await stop();
    }
    await probe.stdin.end();
    if ((await probe.exited) !== 0) throw Error("independent poll deadline or response failure");
    if (originCalls !== accepted || refused !== accepted || app.gatewayConfig.verification.mismatches)
      throw Error("mixed traffic mismatch");
    console.log("PASS mixed", {
      n,
      ops,
      accepted,
      refused,
      originCalls,
      maxGapMs: Math.round(maxGap),
      peakKiB: process.resourceUsage().maxRSS,
    });
  } finally {
    if (probe.exitCode === null) probe.kill();
    clearInterval(timer);
    await stop();
  }
}
