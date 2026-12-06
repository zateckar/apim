import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { Control, type Estate } from "./estate.ts";

const file = process.argv[2];
assert(file, "usage: estate-subscribe.ts MANIFEST");
const estate = JSON.parse(readFileSync(file, "utf8")) as Estate;
const verifyLimits = process.env.APIM_ESTATE_VERIFY_LIMITS === "1";
if (estate.key && !verifyLimits) process.exit(0);
const ports = (process.env.APIM_ESTATE_SUBSCRIBER_PORTS ?? "19181,19182").split(",").map(Number);
const api = estate.apis.find(route => route.profile === "subscriber");
assert(api);
const stream = verifyLimits ? estate.apis.find(route => route.profile === "stream") : undefined;
const owner = new Control();
const consumer = new Control();
await Promise.all([owner.login("pavel"), consumer.login("clara")]);
const product = await (await owner.request("POST", "/api/products", {
  name: `estate-synthetic-subscription-${crypto.randomUUID().slice(0, 8)}`, applicationId: "application_platform",
  resourceIds: stream ? [api.id, stream.id] : [api.id],
})).json() as { id: string };
const subscription = await (await consumer.request("POST", "/api/subscriptions", {
  productId: product.id, applicationId: "application_orders", environment: "dev", purpose: "Synthetic gateway soak subscriber",
})).json() as { id: string; state: string };
if (subscription.state === "pending") {
  type Review = { id: string; subject: string; integration: string; state: string };
  let event: Review | undefined;
  const deadline = Date.now() + 30_000;
  while (!event && Date.now() < deadline) {
    const history = await (await owner.request("GET", "/api/integration-events?applicationId=application_platform")).json() as { items: Review[] };
    event = history.items.find(item => item.subject === subscription.id && item.integration === "skonet" && item.state === "awaiting-decision");
    if (!event) await Bun.sleep(1000);
  }
  assert(event, "subscription review event not found");
  await owner.request("POST", `/api/integration-events/${event.id}/decision`, { decision: "approved" });
}
const until = Date.now() + 90_000;
let activeKey: string;
while (true) {
  try {
    const keys = await (await consumer.request("POST", `/api/subscriptions/${subscription.id}/reveal`)).json() as { primaryKey: string };
    assert(keys.primaryKey);
    const probes = await Promise.all(ports.map(async (port) => {
      const response = await fetch(`http://127.0.0.1:${port}${api.path}/read`, { headers: { "x-api-key": keys.primaryKey }, signal: AbortSignal.timeout(1000) });
      await response.body?.cancel();
      return response.status;
    }));
    if (probes.every(status => status === 200)) {
      estate.key = keys.primaryKey;
      activeKey = keys.primaryKey;
      writeFileSync(file, JSON.stringify(estate, null, 2), { mode: 0o600 });
      console.log("[estate] subscription active on both gateways");
      break;
    }
  } catch (error) {
    if (Date.now() >= until) throw error;
  }
  if (Date.now() >= until) throw new Error("subscription did not activate on both gateways");
  await Bun.sleep(1500);
}

if (verifyLimits) {
  const [a, b] = ports;
  assert(a && b && stream);
  const url = `/api/resources/${api.id}/policy/units`;
  const set = (unit: string, value: unknown) =>
    owner.request("PUT", `${url}/${unit}?environment=dev`, { value });
  type State = { configDigest: string; runId: string; fullySupportedRoutes: number };
  const health = () => Promise.all(ports.map(async port => {
    const r = await fetch(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(2000) });
    const { configDigest, runId, fullySupportedRoutes } = await r.json() as State;
    return { configDigest, runId, fullySupportedRoutes };
  }));
  async function activate(change: () => Promise<unknown>) {
    const before = await health();
    await change();
    for (let attempt = 0; attempt < 30; attempt++) {
      const current = await health();
      if (current.every((state, index) => state.runId === before[index]!.runId
        && state.configDigest !== before[index]!.configDigest && state.fullySupportedRoutes === estate.apis.length)
        && current.every(state => state.configDigest === current[0]!.configDigest)) return current;
      await Bun.sleep(300);
    }
    throw new Error("Policy did not activate on both gateways");
  }
  const send = async (port: number, status: number) => {
    const r = await fetch(`http://127.0.0.1:${port}${api.path}/read`, {
      headers: { "x-api-key": activeKey }, signal: AbortSignal.timeout(4000),
    });
    await r.arrayBuffer();
    assert.equal(r.status, status);
    if (status === 200) assert.equal(r.headers.get("x-lab-origin"), "estate");
    return r.headers;
  };
  const quota = { calls: 3, periodSec: 86400, per: "fleet", by: "subscription", scope: "route", emitHeaders: true };
  const snapshot = await activate(() => set("quota", quota));
  for (const remaining of [2, 1, 0]) {
    assert.equal((await send(a, 200)).get("x-quota-remaining"), String(remaining));
  }
  await Bun.sleep(3200);
  assert.equal((await send(b, 403)).get("x-quota-remaining"), "0");
  assert.deepEqual(await health(), snapshot, "quota convergence must work without activating a new snapshot");

  const rate = { calls: 1, periodSec: 86399, per: "instance", by: "subscription", scope: "route", emitHeaders: true };
  await activate(async () => {
    await set("quota", { ...quota, calls: 100, periodSec: 86401 });
    await set("rateLimit", rate);
  });
  for (const port of [a, b]) {
    assert.equal((await send(port, 200)).get("x-ratelimit-remaining"), "0");
    assert(Number((await send(port, 429)).get("retry-after")) > 0);
  }

  const streamUnit = (unit: string, value: unknown) =>
    owner.request("PUT", `/api/resources/${stream.id}/policy/units/${unit}?environment=dev`, { value });
  await activate(async () => {
    await streamUnit("passthrough", { sse: true, websocket: true, maxConcurrentConnections: 2, streamIdleTimeoutSec: 30 });
    await streamUnit("auth.subscriptionKey", { in: "query", name: "key" });
  });
  const streamPath = (operation: "socket" | "events") =>
    `${stream.path}/${operation}?key=${encodeURIComponent(activeKey)}`;
  const ws = new WebSocket(`ws://127.0.0.1:${a}${streamPath("socket")}`);
  const opened = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<CloseEvent>();
  ws.addEventListener("open", () => opened.resolve());
  ws.addEventListener("close", event => closed.resolve(event));
  ws.addEventListener("error", () => opened.reject(new Error("Subscriber upgrade failed")));
  const timer = setTimeout(() => opened.reject(new Error("Subscriber upgrade timed out")), 5000);
  try {
    await opened.promise;
    const url = `http://127.0.0.1:${a}${streamPath("events")}&lab-paused-sse=1`;
    const sse = await fetch(url, { signal: AbortSignal.timeout(10_000) });
    assert.equal(sse.status, 200);
    const reader = sse.body!.getReader();
    assert.equal(new TextDecoder().decode((await reader.read()).value), "data: first\n\n");
    const extra = await fetch(url, { signal: AbortSignal.timeout(4000) });
    assert.equal(extra.status, 503);
    await extra.arrayBuffer();
    await activate(() => consumer.request("DELETE", `/api/subscriptions/${subscription.id}`));
    const end = await Promise.race([closed.promise, Bun.sleep(4000).then(() => null)]);
    assert.equal(end?.code, 1008);
    assert.equal(end.reason, "revoked");
    assert.equal((await reader.read()).done, true);
    await Promise.all(ports.map(port => send(port, 401)));
    console.log(JSON.stringify({ activationsObserved: 4, quotaAdmissions: 3, crossReplicaQuota: 403, perReplicaRateLimit: 429,
      sharedStreamCeiling: 503, revokedBoth: 401, websocketClose: 1008, sseRevoked: true }));
  } finally {
    clearTimeout(timer);
    ws.close();
  }
}
