import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { buildConfig } from "../../control-plane/src/config-build.ts";
import { runOperations } from "../../control-plane/src/operations.ts";
import { CONFIG_VERSION, MAX_LOGGED_BODY_BYTES } from "../../shared/config-doc.ts";
import { makeCp, MINI_SPEC, publishApi, serveCp } from "../../test/helpers.ts";

const [binary, reportPath] = process.argv.slice(2);
assert(binary && reportPath, "usage: bun estate-rust-observability.ts RUST_BINARY REPORT");
const port = Number(process.env.APIM_OBSERVABILITY_PORT ?? 29931);
const cp = makeCp();
const upstream = { trace: null as string | null, state: null as string | null };
const eventText = "data: first\n\n";
const origin = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(request, server) {
    if (request.headers.get("upgrade") === "websocket" && server.upgrade(request)) return;
    if (request.headers.get("accept") === "text/event-stream") {
      const body = new ReadableStream<Uint8Array>({
        start(controller) { controller.enqueue(new TextEncoder().encode(eventText)); },
      });
      return new Response(body, { headers: { "content-type": "text/event-stream" } });
    }
    upstream.trace = request.headers.get("traceparent");
    upstream.state = request.headers.get("tracestate");
    return new Response(request.body, {
      status: new URL(request.url).searchParams.has("fail") ? 500 : 200,
      headers: { "content-type": "application/json" },
    });
  },
  websocket: { message(socket, message) { socket.send(message); } },
});
const cpServer = serveCp(cp);
const logfile = join(cp.dir, "rust-requests.jsonl");
let child: ReturnType<typeof Bun.spawn> | undefined;
const gatewayUrl = `http://127.0.0.1:${port}`;
const trace = "00-0123456789abcdef0123456789abcdef-0123456789abcdef-01";
const secret = "sample-secret-never-write-to-disk";
const payload = '{"visible":"begin","pad":"' + "x".repeat(8130) + '","password":"' + secret.repeat(3) + '"}';
const resolve = async <T>(callback: () => T | Promise<T>, timeout = 8000): Promise<NonNullable<T>> => {
  const end = Date.now() + timeout;
  do {
    const value = await callback();
    if (value) return value;
    await Bun.sleep(50);
  } while (Date.now() < end);
  throw new Error("state did not converge");
};

try {
  const policy = { "auth.subscriptionKey": { in: "query", name: "sk" }, rewrite: { stripBasePath: true } };
  const spec = { ...MINI_SPEC, paths: { "/pet": { post: { ...MINI_SPEC.paths["/pet"].post,
    parameters: [{ in: "body", name: "request", schema: { type: "object" } }],
  } } } };
  const a = await publishApi(cp, { name: "observability", backendUrl: origin.url.origin, policy, spec });
  const b = await publishApi(cp, { name: "observability-control", backendUrl: origin.url.origin,
    policy: { ...policy, passthrough: { websocket: true, sse: true, streamIdleTimeoutSec: 1 } } });
  runOperations(cp.app);
  const digest = () => buildConfig(cp.app.db, cp.app.kek, "dev", cp.app.config).digest;
  for (const instance of cp.instances.filter(row => row.environment === "dev")) {
    const ack = await cp.call("POST", "/api/gateway/poll", {
      headers: { authorization: `Bearer ${instance.token}` },
      body: { wireVersion: CONFIG_VERSION, instance: { name: instance.name, runId: "fixture",
        startedAt: new Date().toISOString(), activeDigest: digest(), requestsTotal: 0, process: {} } },
    });
    assert(ack.ok, await ack.text());
  }
  runOperations(cp.app);
  child = Bun.spawn([binary], { stderr: "inherit", stdout: "inherit", env: { ...process.env,
    DP_ACCESS_LOG_PATH: logfile, DP_PORT: String(port), GATEWAY_CP_URL: cpServer.url,
    GATEWAY_TOKEN: cp.token, POLL_INTERVAL_SEC: "1",
  } });
  const health = async () => {
    try { return await (await fetch(gatewayUrl + "/healthz")).json(); } catch { return undefined; }
  };
  const waitDigest = async (previous?: string) => resolve(async () => {
    const current = await health();
    return current?.routes === 2 && current.configDigest !== previous ? current : undefined;
  });
  const baseline = await waitDigest();
  assert.equal(baseline.accessLog.enabled, true);
  assert.equal(baseline.fullySupportedRoutes, 2);
  const exchange = async (route: typeof a, id: string, fail = false, credential = route.key) => {
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        const bytes = new TextEncoder().encode(payload);
        controller.enqueue(bytes.subarray(0, 4000));
        await Bun.sleep(40);
        controller.enqueue(bytes.subarray(4000));
        controller.close();
      },
    });
    const response = await fetch(gatewayUrl + route.basePath + "/pet?sk=" + credential + "&keep=visible" + (fail ? "&fail=1" : ""), {
      method: "POST", body: stream, headers: { "content-type": "application/json", "x-request-id": id, authorization: secret, traceparent: trace, tracestate: "vendor=qualified" },
    });
    assert.equal(response.status, credential !== route.key ? 401 : fail ? 500 : 200);
    if (credential === route.key) assert.equal(await response.text(), payload);
    else await response.arrayBuffer();
  };
  const open = async () => {
    const response = await cp.call("POST", "/api/logs/body-capture", {
      cookie: a.pavel,
      body: { resourceId: a.resourceId, environment: "dev", reason: "Confirm controlled Rust access log body diagnostics", minutes: 1 },
    });
    assert.equal(response.status, 201);
    return response.json();
  };
  await exchange(a, "capture-before");
  const window = await open();
  const active = await waitDigest(baseline.configDigest);
  await exchange(a, "capture-active");
  const span = upstream.trace;
  assert.equal(upstream.state, "vendor=qualified");
  await exchange(a, "capture-upstream-error", true);
  await exchange(a, "capture-unauthorized", false, secret);
  await exchange(b, "capture-control");
  assert.equal((await cp.call("DELETE", `/api/logs/body-capture/${window.id}`, { cookie: a.pavel })).status, 204);
  const closed = await waitDigest(active.configDigest);
  await exchange(a, "capture-revoked");

  const message = "confirmed websocket payload";
  const socketId = "capture-websocket";
  const SocketWithHeaders = WebSocket as unknown as new (url: string, options: { headers: Record<string, string> }) => WebSocket;
  const socket = new SocketWithHeaders(`ws://127.0.0.1:${port}${b.basePath}/pet?sk=${b.key}`, { headers: { "x-request-id": socketId } });
  try {
    await new Promise<void>((complete, fail) => {
      const timer = setTimeout(() => fail(new Error("WebSocket did not close")), 5000);
      let echoed = false;
      socket.addEventListener("open", () => socket.send(message));
      socket.addEventListener("message", event => {
        if (event.data !== message || echoed) fail(new Error("unexpected WebSocket payload"));
        echoed = true;
        socket.close(1000);
      });
      socket.addEventListener("error", () => fail(new Error("WebSocket failed")));
      socket.addEventListener("close", event => {
        clearTimeout(timer);
        if (echoed && event.code === 1000) complete();
        else fail(new Error(`WebSocket closed with code ${event.code}`));
      });
    });
  } finally {
    socket.close();
  }
  const eventId = "sse-idle";
  const event = await fetch(gatewayUrl + b.basePath + "/pet?sk=" + b.key, {
    headers: { accept: "text/event-stream", "x-request-id": eventId },
    signal: AbortSignal.timeout(6000),
  });
  assert.equal(event.status, 200);
  const reader = event.body!.getReader();
  const firstFrame = await reader.read();
  assert.equal(new TextDecoder().decode(firstFrame.value), eventText);
  assert.equal((await reader.read()).done, true);
  const expected = new Set(["capture-before", "capture-active", "capture-upstream-error", "capture-unauthorized", "capture-control", "capture-revoked", socketId, eventId]);
  const telemetry = await resolve(() => {
    cp.app.telemetry.flushNow();
    const rows = cp.app.db.query(`SELECT resource_id, outcome, status, SUM(count) AS count, SUM(bytes_in) AS bytes_in,
      SUM(bytes_out) AS bytes_out, SUM(backend_count) AS backend_count, MIN(LENGTH(gateway_buckets_json)) AS gateway_buckets_length
      FROM telemetry_rollup WHERE resource_id IN (?, ?) GROUP BY resource_id, outcome, status`).all(a.resourceId, b.resourceId) as
        { resource_id: string; outcome: string; status: number; count: number; bytes_in: number; bytes_out: number; backend_count: number; gateway_buckets_length: number }[];
    return rows.reduce((total, row) => total + row.count, 0) >= expected.size ? rows : undefined;
  }, 66_000);
  const validation = cp.app.db.query(`SELECT json_extract(process_json, '$.validation') AS counters
    FROM gateway_instance WHERE json_extract(process_json, '$.runId') = ?`).get(baseline.runId) as { counters: string };
  assert.deepEqual(JSON.parse(validation.counters), { rejected: 0, observed: 0, sampleDropped: 0, unavailable: 0, budgetShed: 0 });
  assert.equal(telemetry.reduce((total, row) => total + row.count, 0), expected.size);
  assert.deepEqual(telemetry.filter(row => row.resource_id === a.resourceId).map(row => row.status).sort(), [200, 401, 500]);
  const stream = telemetry.find(row => row.resource_id === b.resourceId && row.status === 101);
  assert(stream);
  assert.equal(stream.outcome, "stream-closed");
  assert.equal(stream.count, 1);
  assert.equal(stream.bytes_in, message.length);
  assert.equal(stream.bytes_out, message.length);
  const sse = telemetry.find(row => row.resource_id === b.resourceId && row.status === 200 && row.outcome === "stream-closed");
  assert(sse);
  assert.equal(sse.count, 1);
  assert.equal(sse.bytes_out, eventText.length);
  assert.equal(telemetry.reduce((total, row) => total + row.backend_count, 0), 7);
  assert.equal(telemetry.reduce((total, row) => total + row.bytes_in, 0), payload.length * 5 + message.length);
  assert(telemetry.every(row => row.gateway_buckets_length > 20));

  const expiry = await open();
  cp.app.db.run("UPDATE body_capture SET expires_at = ? WHERE id = ?", [new Date(Date.now() + 4500).toISOString(), expiry.id]);
  const finalActive = await waitDigest(closed.configDigest);
  await exchange(a, "capture-before-expiry");
  cpServer.stop();
  await Bun.sleep(4700);
  await exchange(a, "capture-expired-offline");
  expected.add("capture-before-expiry").add("capture-expired-offline");

  const log = await resolve(async () => {
    const text = await readFile(logfile, "utf8");
    const rows = text.split("\n").slice(0, -1).map(line => JSON.parse(line));
    const samples = rows.filter(row => expected.has(row.requestId));
    return samples.length >= expected.size ? { text, samples } : undefined;
  });
  assert.equal(log.samples.length, expected.size);
  assert.equal(new Set(log.samples.map(row => row.requestId)).size, expected.size);
  assert(!log.text.includes(secret) && !log.text.includes(a.key!) && !log.text.includes(b.key!));
  const byId = Object.fromEntries(log.samples.map(row => [row.requestId, row]));
  for (const id of ["capture-before", "capture-unauthorized", "capture-control", "capture-revoked", "capture-expired-offline"]) {
    assert(!("requestBody" in byId[id]) && !("responseBody" in byId[id]), id);
  }
  for (const id of ["capture-active", "capture-upstream-error", "capture-before-expiry"]) {
    const row = byId[id];
    for (const field of ["requestBody", "responseBody"]) {
      assert(row[field].includes('"visible":"begin"'), id);
      assert(Buffer.byteLength(row[field]) <= MAX_LOGGED_BODY_BYTES, id);
      assert.equal(row[field + "Truncated"], true, id);
    }
    assert.equal(row.resourceId, a.resourceId);
    assert.equal(row.operationId, "addPet");
    assert.equal(row.subscriptionId, a.subscriptionId);
  }
  assert.equal(byId[socketId].outcome, "stream-closed");
  assert.equal(byId[socketId].status, 101);
  assert.equal(byId[socketId].note, "peer");
  assert(!("requestBody" in byId[socketId]) && !("responseBody" in byId[socketId]));
  assert.equal(byId[eventId].note, "idle");
  assert.equal(byId[eventId].outcome, "stream-closed");
  assert(byId[eventId].durationMs >= 950);
  assert.equal(byId["capture-upstream-error"].backendStatus, 500);
  assert.equal(byId["capture-upstream-error"].outcome, "upstream-error");
  assert.equal(byId["capture-active"].parentSpanId, trace.split("-")[2]);
  assert.equal(span?.split("-")[2], byId["capture-active"].spanId);
  assert(byId["capture-active"].query.includes("keep=visible"));
  assert.equal((await health()).configDigest, finalActive.configDigest);
  const evidence = { exchanges: expected.size, captureLimitBytes: MAX_LOGGED_BODY_BYTES, uniqueLogLines: log.samples.length,
    localExpiryWhileControlPlaneOffline: true, validation: JSON.parse(validation.counters), redaction: "subscription query key, Authorization and truncated credentials",
    websocket: { bytesEachWay: message.length, reason: "peer" }, sse: { bytesOut: eventText.length, reason: "idle" }, telemetry };
  await writeFile(reportPath, JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify(evidence));
} finally {
  if (child) {
    child.kill();
    await child.exited;
  }
  origin.stop(true);
  cpServer.stop();
  cp.close();
}


