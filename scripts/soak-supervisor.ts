// The only externally reachable port is a loopback TLS listener. The management API,
// database, synthetic origin and gateway tokens stay inside the disposable lab.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, existsSync, statSync, copyFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { Gateway, Proc, waitFor } from "../lifecycle/harness.ts";
import { hashToken, mintInstanceToken } from "../control-plane/src/crypto.ts";
import { checkDashboard, checkMetrics } from "./soak-metrics.ts";
import { metricsDb } from "../control-plane/src/metrics-store.ts";
import type { App } from "../control-plane/src/router.ts";
import { waitDrained } from "../realworld/wait-drained.ts";
import { testKey } from "./estate-soak.ts";

const output = process.env.SOAK_DIR ?? "/out";
const seconds = Number(Bun.argv.find((v) => v.startsWith("seconds="))?.slice(8) ?? "3600");
const log = (event: string, values: object = {}) =>
  console.log(JSON.stringify({ event, at: new Date(), ...values }));
const counts = new Int32Array(new SharedArrayBuffer(3 * 4));
const origins = () => Object.fromEntries(clients.map((id, i) => [id, Atomics.load(counts, i)]));
const clients = ["A", "B", "epsilon"];
const rate = (id: string) =>
  Number(id === "epsilon" ? (process.env.WAN_RPS ?? 20) : (process.env.LOCAL_RPS ?? 200));

export async function startSoakOrigin() {
  const worker = new Worker(new URL("./soak-origin.ts", import.meta.url).href);
  const port = await new Promise<number>((resolve, reject) => {
    worker.onmessage = ({ data }) => resolve(data);
    worker.onerror = reject;
    worker.postMessage({ counts, clients, seconds });
  });
  return { port, stop: (_force: boolean) => worker.terminate() };
}

type Report = {
  id: string;
  run: string;
  scheduled: number;
  attempts: number;
  missed: number;
  errors: number;
  origins: number;
  quota: number;
  covered: number;
  seconds: number;
  upstreams: Record<string, number>;
};

export async function runSoak(app: App, url: string, token: string, dir: string, n: number) {
  const run = randomUUID(); // Client reports must belong to this generation.
  const routes = 3 * n;
  assert(Number.isInteger(seconds) && seconds >= 30 && seconds <= 86400);
  const credentials = [token, mintInstanceToken(), mintInstanceToken()];
  for (const name of ["peer", "deadline"])
    app.db.run("INSERT INTO gateway_instance(id,target_id,name,token_hash) VALUES(?,'dev',?,?)", [
      name,
      name,
      hashToken(credentials[name === "peer" ? 1 : 2]!),
    ]);
  const login = await fetch(url + "/api/auth/dev-login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ userId: "alice" }),
  });
  assert(login.ok);
  const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
  await login.text();
  const headers = { cookie, origin: app.config.publicUrl, "content-type": "application/json" };
  const settings = await fetch(url + "/api/gateway-settings", {
    method: "PATCH",
    headers,
    body: JSON.stringify({
      scope: "fleet",
      scopeId: "",
      values: { telemetryMaxSeries: 50000 },
    }),
  });
  if (!settings.ok)
    throw Error("telemetry settings " + settings.status + " " + (await settings.text()).slice(0, 200));
  await settings.text();
  const fleet: Gateway[] = [];
  const workers = ["scale", "peer"];
  const launch = async (i: number) => {
    const g = await Gateway.start(
      { url },
      {
        name: workers[i]!,
        environment: "dev",
        token: credentials[i]!,
        env: { GATEWAY_MAX_UNCONFIRMED_SEC: "120" },
      },
    );
    fleet[i] = g;
    await waitFor(
      "persisted gateway " + i,
      async () => {
        const h = await g.health();
        if (h.lastError) throw Error(h.lastError);
        return (
          h.ok &&
          h.routes === routes &&
          h.persistedDigest === h.configDigest &&
          !h.quotaIncomplete &&
          (await g.ready())
        );
      },
      { timeoutMs: 90000, intervalMs: 500 },
    );
    log("ready", { name: g.name, port: g.port });
  };
  const joined = new Set<string>();
  const reports = new Map<string, Report>();
  let start = 0;
  const coordinator = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    maxRequestBodySize: 65536,
    async fetch(req) {
      const id = new URL(req.url).pathname.slice(5);
      if (!clients.includes(id)) return new Response(null, { status: 404 });
      if (req.method === "POST") {
        const report = (await req.json()) as Report;
        if (report.run !== run || report.id !== id || !start || reports.has(id))
          return new Response(null, { status: 409 });
        reports.set(id, report);
        log("client", report);
      } else {
        joined.add(id);
        if (!start && joined.size === clients.length) {
          start = performance.now() + 4000;
          log("joined", { run, seconds, routes });
        }
      }
      return Response.json({
        delay: start ? start - performance.now() : null,
        run,
        seconds,
        routes,
        rate: rate(id),
      });
    },
  });
  let nginx: Proc | undefined;
  const nginxConf = join(dir, "nginx.conf");
  const base = "https://127.0.0.1:27941";
  const tls = { ca: readFileSync(join(output, "lab.pem"), "utf8") };
  // Keep the estate's buffering, retry, timeout and header rules. Never proxy the
  // portal or another service on this host. Probe the generation on new connections.
  const template = readFileSync(join(import.meta.dir, "../realworld/edge-nginx.conf"), "utf8");
  const version = Bun.spawnSync(["nginx", "-v"]).stderr.toString().trim();
  const [, major, minor, patch] = version.match(/nginx\/(\d+)\.(\d+)\.(\d+)/) ?? [];
  const grace = Number(major)>1 || (Number(major)===1 && (Number(minor)>27 || (Number(minor)===27 && Number(patch)>=4)));
  log("edge", {version, keepaliveGrace: grace});
  const proxy = template.slice(
    template.indexOf(grace ? "    keepalive_min_timeout" : "    client_max_body_size"),
    template.indexOf("    # Detailed readiness"),
  );
  async function membership(active: Gateway[]) {
    const generation = randomUUID();
    writeFileSync(
      nginxConf,
      `worker_processes 2;
pid ${dir}/nginx.pid;
events { worker_connections 16384; }
http {
  access_log off;
  keepalive_requests 10000;
  map $http_upgrade $connection_upgrade { default upgrade; '' ''; }
  upstream dev { ${active.map((g) => "server 127.0.0.1:" + g.port + ";").join(" ")} keepalive 128; keepalive_timeout 5s; }
  server {
    listen 127.0.0.1:27941 ssl;
    http2 on;
    ssl_certificate ${output}/lab.pem;
    ssl_certificate_key ${output}/lab.key;
    ssl_protocols TLSv1.2 TLSv1.3;
    ${proxy}
    add_header X-Lab-Upstream $upstream_addr always;
    location = /membership { return 200 "${generation}"; }
    location /lab/ { proxy_pass http://127.0.0.1:${coordinator.port}; }
    location /dev/orders/ { proxy_pass http://dev/orders/; }
    location / { return 404; }
  }
}`,
    );
    if (!nginx) nginx = Proc.spawn("soak-nginx", ["nginx", "-c", nginxConf, "-g", "daemon off;"], {});
    else assert.equal(Bun.spawnSync(["nginx", "-c", nginxConf, "-s", "reload"]).exitCode, 0);
    await waitFor(
      "NGINX membership",
      async () => {
        if (nginx?.exited) throw Error(nginx.output());
        const r = await fetch(base + "/membership", { tls, keepalive: false });
        return (await r.text()) === generation;
      },
      { timeoutMs: 8000 },
    );
    log("membership", { active: active.map((g) => g.port) });
  }
  const metrics = join(dir, "metrics.sqlite");
  app.telemetry.separate(metrics, [app.config.dbPath, app.config.kekPath]);
  app.telemetry.start(app.config.telemetryFlushIntervalSec * 1000);
  app.quota.start(app.config.usageFlushIntervalSec * 1000);
  const probe = Bun.spawn([process.execPath, "--no-env-file", join(import.meta.dir, "scale-poll-probe.ts")], {
    env: { PROBE_TOKEN: credentials[2], PROBE_URL: url },
    stdin: "pipe",
    stdout: "inherit",
    stderr: "inherit",
  });
  const size = (file: string) => (existsSync(file) ? statSync(file).size : 0);
  const totals = () => ({
    telemetry: metricsDb(app.db)
      .query<{ n: number }, []>("SELECT coalesce(sum(count),0) n FROM metric_sample")
      .get()!.n,
    quota: app.db
      .query<{ n: number }, []>("SELECT coalesce(sum(count),0) n FROM usage_counter WHERE scope_kind='route'")
      .get()!.n,
    core: size(app.config.dbPath),
    wal: size(app.config.dbPath + "-wal"),
    metrics: size(metrics),
    metricsWal: size(metrics + "-wal"),
    rss: process.memoryUsage.rss(),
    peakKiB: process.resourceUsage().maxRSS,
  });
  let rounds = 0,
    drained = false;
  async function edit() {
    const before = (await fleet[0]!.health()).configDigest;
    const at = performance.now();
    const res = await fetch(url + "/api/resources/res_0000000003/policy/units/timeoutMs?environment=dev", {
      method: "PUT",
      headers,
      body: JSON.stringify({ value: 9000 + (rounds % 100) }),
    });
    if (!res.ok) throw Error("policy " + res.status + " " + (await res.text()).slice(0, 250));
    await res.text();
    const dashboard = await fetch(url + "/api/dashboard?environment=all", {
      headers,
      signal: AbortSignal.timeout(10000),
    });
    assert(dashboard.ok);
    await dashboard.text();
    const dashboardMs = Math.round(performance.now() - at);
    await waitFor(
      "confirmed edit",
      async () => {
        for (const g of fleet) {
          const h = await g.health();
          if (
            !h.ok ||
            h.lastError ||
            h.quotaIncomplete ||
            h.configDigest === before ||
            h.configDigest !== h.persistedDigest ||
            !app.db
              .query("SELECT 1 FROM gateway_instance WHERE id=? AND config_digest=?")
              .get(g.name, h.configDigest)
          )
            return false;
        }
        return true;
      },
      { timeoutMs: 45000, intervalMs: 500 },
    );
    log("edit", {
      elapsed: Math.round((performance.now() - start) / 1000),
      round: ++rounds,
      dashboardMs,
      confirmedMs: Math.round(performance.now() - at),
      ...totals(),
    });
  }
  async function replace() {
    const r = await fetch(base + "/dev/orders/0/orders0", {
      tls,
      headers: { "x-api-key": testKey(0), "x-lab-id": "stream", accept: "text/event-stream" },
      signal: AbortSignal.timeout(160000),
    });
    assert.equal(r.status, 200);
    const index = fleet.findIndex((g) => r.headers.get("x-lab-upstream") === "127.0.0.1:" + g.port);
    assert(index >= 0);
    const old = fleet[index]!,
      other = fleet[1 - index]!;
    const reader = r.body!.getReader();
    const first = await reader.read();
    assert(!first.done);
    let stream = new TextDecoder().decode(first.value);
    assert.equal(stream, "data: 0\n\n");
    await membership([other]);
    // Start the same guard as the managed launcher while the stream is active.
    // Failing early is observable even if the stream would complete on its own.
    let delivered = false;
    await Promise.all([
      (async () => {
        const prior = Object.values(origins()).reduce((a, b) => a + b, 0);
        while (true) {
          const event = await reader.read();
          if (event.done) break;
          stream += new TextDecoder().decode(event.value);
        }
        const ticks = seconds < 180 ? 6 : 120;
        assert.equal(stream, Array.from({ length: ticks + 1 }, (_, i) => "data: " + i + "\n\n").join(""));
        const served = Object.values(origins()).reduce((a, b) => a + b, 0) - prior;
        assert(served > 0);
        log("stream-complete", { ticks, served, drained: old.port });
        delivered = true;
      })(),
      waitDrained(old.name, old.port, async () => {
        const response = await fetch(url + "/api/targets/dev/instances", {
          headers,
          signal: AbortSignal.timeout(10000),
        });
        if (!response.ok) throw Error("fleet reports " + response.status);
        return response.json();
      }).then(() => assert(delivered, "allowed stop before the stream completed")),
    ]);
    await old.stop();
    await launch(index);
    await membership(fleet);
    drained = true;
  }
  try {
    await Promise.all(workers.map((_, i) => launch(i)));
    await membership(fleet);
    log("awaiting-clients", { run, seconds });
    await waitFor("three drivers", async () => start, { timeoutMs: 240000, intervalMs: 500 });
    await Bun.sleep(Math.max(0, start - performance.now()));
    const deadline = start + seconds * 1000;
    let next = start;
    while (performance.now() < deadline) {
      if (probe.exitCode !== null) throw Error("independent deadline probe exited");
      if (!drained && performance.now() >= start + seconds * 300) await replace();
      if (performance.now() >= next) {
        await edit();
        next = performance.now() + (seconds < 180 ? 12000 : 60000);
      }
      await Bun.sleep(500);
    }
    await waitFor("all client reports", async () => reports.size === clients.length, { timeoutMs: 60000 });
    assert(drained && rounds > 0);
    // Keep evidence for a failed client too. A transport error does not tell
    // us whether a POST reached the gateway. Never infer or replay that call.
    if ([...reports.values()].some((report) => report.errors || report.missed)) {
      const remaining = 60000 - (Date.now() % 60000);
      await Bun.sleep(remaining + 2 * app.config.telemetryFlushIntervalSec * 1000);
      log("failed-accounting", { ...totals(), origins: origins() });
    }
    let expectedQuota = 0,
      attempts = 0;
    for (const id of clients) {
      const report = reports.get(id)!;
      assert.equal(report.scheduled, rate(id) * seconds);
      assert.equal(report.attempts, report.scheduled);
      assert.equal(report.errors + report.missed, 0);
      assert.equal(report.origins, origins()[id]);
      assert(report.seconds >= seconds - 1);
      if (seconds >= 3600) assert.equal(report.covered, routes - 1);
      expectedQuota += report.quota;
      attempts += report.attempts;
    }
    const expectedTelemetry = attempts + 1; // One streaming exchange in addition to the worker requests.
    await waitFor(
      "last telemetry minute",
      async () => {
        const t = totals();
        log("settling", { ...t, expectedTelemetry, expectedQuota });
        return t.telemetry >= expectedTelemetry;
      },
      { timeoutMs: 135000, intervalMs: 5000 },
    );
    await waitFor("quota consolidation", async () => totals().quota === expectedQuota, {
      timeoutMs: 35000,
      intervalMs: 2000,
    });
    assert.equal(app.gatewayConfig.verification.mismatches, 0);
    await probe.stdin.end();
    assert.equal(await probe.exited, 0);
    const final = totals();
    assert(!nginx?.exited);
    log("accounting", { attempts, origins: origins(), expectedQuota, ...final });
    assert.equal(final.telemetry, expectedTelemetry);
    const db = metricsDb(app.db);
    const dashboard = await fetch(url + "/api/dashboard?environment=dev&sinceMin=5", { headers });
    assert(dashboard.ok);
    const current = checkDashboard(db, await dashboard.json());
    const measured = checkMetrics(db, expectedTelemetry);
    let bounded;
    if (seconds === 3600) {
      const whole = await fetch(url + "/api/dashboard?environment=dev&sinceMin=120", { headers });
      assert(whole.ok);
      const { requests, truncated, previous } = (await whole.json()).owner.traffic;
      assert.equal(truncated, false);
      assert.equal(requests, expectedTelemetry);
      bounded = { requests, truncated, previousSuppressed: previous === null };
    }
    log("metrics-check", { dashboard: current, bounded, ...measured });
    const snapshot = join(output, "recovery.sqlite");
    const backup = Bun.spawn(
      [
        process.execPath,
        "--no-env-file",
        "-e",
        'import {verifiedBackup} from "./control-plane/src/recovery.ts";console.log(JSON.stringify(verifiedBackup(...Bun.argv.slice(1))))',
        app.config.dbPath,
        app.config.kekPath,
        snapshot,
      ],
      { stdout: "pipe", stderr: "inherit" },
    );
    const report = await new Response(backup.stdout).json();
    assert.equal(await backup.exited, 0);
    assert.equal(report.verified, 54 * n);
    assert.equal(report.revisions, 9 * n);
    copyFileSync(app.config.kekPath, join(output, "recovery.key"));
    log("PASS soak", { run, rounds, seconds, report });
  } finally {
    if (probe.exitCode === null) probe.kill();
    await nginx?.stop();
    await coordinator.stop(true);
    await Promise.all(fleet.map((g) => g.stop()));
    app.quota.stop();
    app.telemetry.stop();
    await app.telemetry.close();
  }
}
