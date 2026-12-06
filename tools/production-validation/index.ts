import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { cpus, release, totalmem } from "node:os";

const MiB = 1024 * 1024;
const control = "http://127.0.0.1:19081";
const ingress = "http://127.0.0.1:19080";
const gateways = ["http://127.0.0.1:19181", "http://127.0.0.1:19182"] as const;
const origin = "http://127.0.0.2:19083";
const routePath = "/it/solution/production-load";
const streamPath = "/it/solution/production-stream";
const newPath = "/it/solution/production-new";
const movedPath = "/it/solution/production-moved";
const timeout = 6_000;
const [actionFile, resultFile, phaseSeconds = "30", concurrencyArg = "40"] = process.argv.slice(2);
const duration = Number(phaseSeconds) * 1_000;
const concurrency = Number(concurrencyArg);
assert(actionFile && resultFile, "usage: bun index.ts <fault-action-script> <result.json> [phase-seconds] [concurrency]");
assert(Number.isInteger(duration) && duration >= 1_000 && duration <= 600_000, "invalid phase duration");
assert(Number.isInteger(concurrency) && concurrency >= 1 && concurrency <= 256, "invalid concurrency");

const startedAt = new Date().toISOString();
const milestones: Record<string, unknown> = {};
const phases: Record<string, unknown> = {};
const faults: string[] = [];
const gatewayCut = { beganAt: Infinity, firstSurvivorResponseAt: Infinity };
const bytes256k = new Uint8Array(256 * 1024).fill(73);
const variants = [
  ...Array<string>(63).fill("small"), ...Array<string>(18).fill("medium"),
  ...Array<string>(5).fill("large"), ...Array<string>(4).fill("download"),
  ...Array<string>(5).fill("upload"), ...Array<string>(3).fill("slow"),
  ...Array<string>(2).fill("slow-upload"),
];

type PeerHealth = {
  ok: boolean;
  configDigest: string;
  runId: string;
  servingFromCache: boolean;
  lastError: string | null;
  process: { rssBytes: number; peakInFlight: number };
  validation: { blockingBytesInUse: number };
  concurrency: { inFlight: number; shedRoute: number; shedInstance: number };
};
type OutcomeCounts = { completed: number; errors: number; peer: Record<string, number>; kinds: Record<string, number> };

async function request(base: string, path: string, init?: RequestInit): Promise<Response> {
  return fetch(base + path, { signal: AbortSignal.timeout(timeout), ...init });
}

async function command(action: string): Promise<void> {
  const run = Bun.spawn(["bash", actionFile!, action], { stdout: "inherit", stderr: "inherit" });
  assert.equal(await run.exited, 0, `lab action ${action} failed`);
}

async function eventually<T>(check: () => Promise<T | undefined>, what: string, maxMs = 20_000): Promise<T> {
  const until = performance.now() + maxMs;
  let last: unknown;
  while (performance.now() < until) {
    try {
      const result = await check();
      if (result !== undefined) return result;
    } catch (error) {
      last = error;
    }
    await Bun.sleep(100);
  }
  throw new Error(`timed out waiting for ${what}`, { cause: last });
}

async function health(peer: string): Promise<PeerHealth> {
  return (await request(peer, "/healthz")).json() as Promise<PeerHealth>;
}

async function peers(predicate: (health: PeerHealth) => boolean, what: string): Promise<PeerHealth[]> {
  return eventually(async () => {
    const state = await Promise.all(gateways.map(health));
    if (state.every(predicate)) return state;
  }, what);
}

let cookie = "";
async function update(method: string, path: string, body: unknown): Promise<Record<string, unknown>> {
  const response = await request(control, path, {
    method,
    headers: { origin: control, "content-type": "application/json", ...(cookie ? { cookie } : {}) },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`${method} ${path} returned ${response.status}: ${(await response.text()).slice(0, 800)}`);
  if (!cookie) cookie = response.headers.get("set-cookie")!.split(";", 1)[0]!;
  return response.json() as Promise<Record<string, unknown>>;
}

async function policy(id: string, unit: string, value: unknown): Promise<void> {
  await update("PUT", `/api/resources/${id}/policy/units/${encodeURIComponent(unit)}`, { value });
}

async function setGeneration(id: string, generation: string): Promise<void> {
  await policy(id, "headers.response", {
    set: { "x-lab-policy": generation, "x-lab-policy-pair": `verified-${generation}` },
  });
}

async function publish(name: string, basePath: string, operations: Record<string, string>, streaming = false) {
  const resource = await update("POST", "/api/resources", {
    kind: "rest", name, applicationId: "application_platform", apiVersion: "v1", domain: "IT", subdomain: "Solution",
  });
  const id = String(resource.id);
  await update("POST", `/api/resources/${id}/revisions`, {
    spec: {
      openapi: "3.0.0", info: { title: name, version: "1.0.0" },
      paths: Object.fromEntries(Object.entries(operations).map(([path, method]) => [
        path, { [method]: { responses: { "200": { description: "OK" } } } },
      ])),
    },
  });
  await update("PUT", `/api/resources/${id}/routes`, { environment: "dev", host: "*", basePath });
  await update("PUT", `/api/resources/${id}/binding`, { environment: "dev", urls: [origin] });
  await policy(id, "rewrite", { stripBasePath: true });
  await setGeneration(id, "v1");
  if (streaming) {
    await policy(id, "passthrough", { sse: true, websocket: true, streamIdleTimeoutSec: 8, maxConnectionSec: 15 });
    await policy(id, "timeoutMs", 350);
  } else {
    await policy(id, "validate", { always: { maxBodyBytes: 2 * MiB, contentType: ["application/octet-stream"] } });
  }
  const release = await update("POST", `/api/resources/${id}/releases`, { environment: "dev", revision: 1 });
  return { id, release };
}

function assertPolicy(response: Response, required?: string) {
  const value = response.headers.get("x-lab-policy");
  assert(value === "v1" || value === "v2", "missing or unknown policy generation");
  if (required) assert.equal(value, required);
  assert.equal(response.headers.get("x-lab-policy-pair"), `verified-${value}`, "mixed policy snapshot");
  return value;
}

async function canary(base: string, path: string, generation: string): Promise<string> {
  const response = await request(base, path + "/small");
  assert.equal(response.status, 200);
  assert.equal(await response.text(), "ok");
  assertPolicy(response, generation);
  return response.headers.get("x-lab-replica") ?? "";
}

function slowUpload(): ReadableStream<Uint8Array> {
  let pos = 0;
  return new ReadableStream({
    async pull(controller) {
      if (pos === bytes256k.length) return controller.close();
      if (pos > 0) await Bun.sleep(15);
      const end = pos + 32 * 1024;
      controller.enqueue(bytes256k.subarray(pos, end));
      pos = end;
    },
  });
}

async function call(kind: string, path: string): Promise<string> {
  const upload = kind === "upload" || kind === "slow-upload";
  const endpoint = upload ? "upload" : kind;
  const response = await request(ingress, `${path}/${endpoint}`, upload ? {
    method: "POST",
    headers: { "content-type": "application/octet-stream" },
    body: kind === "upload" ? bytes256k : slowUpload(),
  } : undefined);
  if (response.status !== 200) {
    await response.body?.cancel();
    throw new Error(`HTTP ${response.status}`);
  }
  const replica = response.headers.get("x-lab-replica") ?? "unknown";
  assertPolicy(response);
  if (kind === "medium" || kind === "large" || kind === "download") {
    const byte = kind === "medium" ? 17 : 29;
    const size = kind === "medium" ? 8 * 1024 : MiB;
    if (kind === "download") {
      let total = 0;
      for await (const chunk of response.body!) {
        assert(chunk[0] === byte && chunk[chunk.length - 1] === byte, "wrong stream payload");
        total += chunk.length;
        await Bun.sleep(4);
      }
      assert.equal(total, size);
    } else {
      const bytes = new Uint8Array(await response.arrayBuffer());
      assert.equal(bytes.length, size);
      assert(bytes[0] === byte && bytes[bytes.length - 1] === byte, "wrong response payload");
    }
  } else {
    assert.equal(await response.text(), upload ? String(bytes256k.length) : "ok");
  }
  return replica;
}

async function openSse(base: string, hold = false): Promise<Response> {
  const response = await request(base, streamPath + `/events${hold ? "?hold=1" : ""}`);
  assert.equal(response.status, 200);
  assertPolicy(response);
  return response;
}

async function checkSse(response: Response): Promise<void> {
  const feed = await response.text();
  assert.equal(feed, Array.from({ length: 20 }, (_, sequence) => `data: ${sequence}\n\n`).join(""));
}

async function sse(): Promise<string> {
  const response = await openSse(ingress);
  await checkSse(response);
  return response.headers.get("x-lab-replica") ?? "unknown";
}

async function websocket(): Promise<string> {
  const socket = new WebSocket(ingress.replace("http:", "ws:") + streamPath + "/socket");
  const result = Promise.withResolvers<string>();
  const timer = setTimeout(() => result.reject(new Error("websocket timed out")), timeout);
  socket.addEventListener("open", () => socket.send("hello"));
  socket.addEventListener("message", (event) => {
    if (event.data === "hello") result.resolve("upgraded");
    else result.reject(new Error("websocket payload mismatch"));
  });
  socket.addEventListener("error", () => result.reject(new Error("websocket transport failed")));
  socket.addEventListener("close", () => result.reject(new Error("websocket closed before reply")));
  try {
    return await result.promise;
  } finally {
    clearTimeout(timer);
    socket.close();
  }
}

function counter(): OutcomeCounts {
  return { completed: 0, errors: 0, peer: {}, kinds: {} };
}

async function phase(name: string, action?: () => Promise<unknown>) {
  console.log(`[lab] ${name}`);
  const start = performance.now();
  const end = start + duration;
  const http = counter(), streams = counter();
  const latencies: number[] = [];
  const errors: Record<string, number> = {};
  const errorStarts: number[] = [];
  const rss = new Map<string, { first: number; max: number; last: number }>();
  let cursor = 0;
  let actionError: unknown;
  const withinFault = name === "gateway-loss";

  const measured = async (count: OutcomeCounts, kind: string, fn: () => Promise<string>) => {
    const time = performance.now();
    try {
      const peer = await fn();
      count.completed++;
      count.peer[peer] = (count.peer[peer] ?? 0) + 1;
    } catch (error) {
      count.errors++;
      errorStarts.push(time);
      const label = `${kind}: ${error instanceof Error ? error.message.split("\n", 1)[0] : String(error)}`;
      errors[label] = (errors[label] ?? 0) + 1;
    } finally {
      count.kinds[kind] = (count.kinds[kind] ?? 0) + 1;
      if (count === http) latencies.push(performance.now() - time);
    }
  };
  const workers = Array.from({ length: concurrency }, async () => {
    while (performance.now() < end) {
      const kind = variants[cursor++ % variants.length]!;
      await measured(http, kind, () => call(kind, routePath));
    }
  });
  workers.push((async () => {
    while (performance.now() < end) await measured(streams, "sse", sse);
  })(), (async () => {
    while (performance.now() < end) {
      await measured(streams, "websocket", websocket);
      await Bun.sleep(77);
    }
  })(), (async () => {
    while (performance.now() < end) {
      await Promise.all(gateways.map(async (gateway) => {
        try {
          const sample = await health(gateway);
          const value = sample.process.rssBytes;
          const range = rss.get(gateway) ?? { first: value, max: value, last: value };
          range.max = Math.max(range.max, value);
          range.last = value;
          rss.set(gateway, range);
        } catch { /* the fault phases intentionally withdraw endpoints */ }
      }));
      await Bun.sleep(1_000);
    }
  })());
  if (action) workers.push((async () => {
    await Bun.sleep(Math.min(2_000, duration / 4));
    try { await action(); } catch (error) { actionError = error; }
  })());
  await Promise.all(workers);
  latencies.sort((a, b) => a - b);
  const percentile = (q: number) => +(latencies[Math.max(0, Math.ceil(latencies.length * q) - 1)] ?? 0).toFixed(2);
  const summary = {
    seconds: duration / 1_000, wallSeconds: +((performance.now() - start) / 1_000).toFixed(2), http, streams, errors,
    rps: +(http.completed / (duration / 1_000)).toFixed(1), p50: percentile(.5), p95: percentile(.95), p99: percentile(.99),
    rss: Object.fromEntries(rss),
  };
  phases[name] = summary;
  console.log(JSON.stringify({ phase: name, ...summary }));
  if (actionError) throw actionError;
  if (!withinFault) assert.equal(http.errors + streams.errors, 0, `${name} produced errors: ${JSON.stringify(errors)}`);
  else {
    assert(http.peer["gateway-a"] && http.peer["gateway-b"], "both replicas must have received traffic during the failover phase");
    assert(http.completed > concurrency && http.errors < http.completed * .05, "replica loss made ingress unavailable");
    // Work already in flight at the cut can fail. Fresh work must resume after health-check eviction.
    assert(errorStarts.every((time) => gatewayCut.beganAt - timeout <= time && time <= gatewayCut.firstSurvivorResponseAt + 500),
      "client errors continued outside the gateway cut window");
  }
}

async function main() {
  await update("POST", "/api/auth/dev-login", { userId: "pavel" });
  const workload = await publish("production-load", routePath, {
    "/small": "get", "/medium": "get", "/large": "get", "/slow": "get", "/download": "get", "/upload": "post",
  });
  await publish("production-stream", streamPath, { "/events": "get", "/socket": "get" }, true);
  await command("gateway-start");
  const initial = await peers((h) => h.ok, "both gateways ready");
  await eventually(async () => (await canary(ingress, routePath, "v1")) || undefined, "ingress ready");
  milestones.initial = initial;
  await phase("baseline");

  let digest = "";
  await phase("live-config", async () => {
    const activeStreams = await Promise.all(gateways.map((gateway) => openSse(gateway, true)));
    const changedAt = performance.now();
    const streamCompletion = Promise.all(activeStreams.map(async (response) => {
      await checkSse(response);
      return +(performance.now() - changedAt).toFixed(1);
    }));
    const policyActivation = (async () => {
      await setGeneration(workload.id, "v2");
      return Promise.all(gateways.map((gateway) => eventually(async () => {
        await canary(gateway, routePath, "v2");
        return +(performance.now() - changedAt).toFixed(1);
      }, "new policy")));
    })();
    const [updated, streamFinished] = await Promise.all([policyActivation, streamCompletion]);
    assert(updated.every((value, index) => value < streamFinished[index]!), "held streams did not overlap policy activation");

    const publishedAt = performance.now();
    const addedResource = await publish("production-new", newPath, { "/small": "get" });
    const added = await Promise.all(gateways.map((gateway) => eventually(async () => {
      await canary(gateway, newPath, "v1");
      return +(performance.now() - publishedAt).toFixed(1);
    }, "new API")));
    const movedAt = performance.now();
    await update("PUT", `/api/resources/${addedResource.id}/routes`, { environment: "dev", host: "*", basePath: movedPath });
    const moved = await Promise.all(gateways.map((gateway) => eventually(async () => {
      await canary(gateway, movedPath, "v1");
      const previous = await request(gateway, newPath + "/small");
      await previous.body?.cancel();
      assert.equal(previous.status, 404);
      return +(performance.now() - movedAt).toFixed(1);
    }, "relocated API with previous address withdrawn")));
    const current = await peers((h) => h.ok && h.configDigest !== initial[0]!.configDigest, "new digest");
    assert.deepEqual(current.map((h) => h.runId), initial.map((h) => h.runId));
    assert.equal(current[0]!.configDigest, current[1]!.configDigest);
    await canary(ingress, routePath, "v2");
    await canary(ingress, movedPath, "v1");
    digest = current[0]!.configDigest;
    milestones.live = { policyMs: updated, apiMs: added, routeMoveMs: moved, heldSseCompletionMs: streamFinished, peers: current };
  });

  await phase("gateway-loss", async () => {
    gatewayCut.beganAt = performance.now();
    await command("gateway-cut");
    const cutCommandMs = +(performance.now() - gatewayCut.beganAt).toFixed(1);
    const recovered = await eventually(async () => {
      if (await canary(ingress, routePath, "v2") === "gateway-b") {
        gatewayCut.firstSurvivorResponseAt = performance.now();
        return +(gatewayCut.firstSurvivorResponseAt - gatewayCut.beganAt).toFixed(1);
      }
    }, "surviving gateway serves");
    const survivor = await health(gateways[1]);
    assert.equal(survivor.runId, initial[1]!.runId);
    assert.equal(survivor.configDigest, digest);
    milestones.gatewayLoss = { cutCommandMs, firstSurvivorResponseMs: recovered, survivor };
  });

  await phase("control-outage", async () => {
    await command("control-cut");
    const stale = await eventually(async () => {
      const survivor = await health(gateways[1]);
      if (survivor.lastError && survivor.ok && survivor.configDigest === digest) return survivor;
    }, "survivor reports offline control plane");
    await command("gateway-restore");
    const cached = await eventually(async () => {
      const restarted = await health(gateways[0]);
      if (restarted.ok && restarted.servingFromCache && restarted.configDigest === digest) return restarted;
    }, "restarted replica serves cached configuration");
    assert.notEqual(cached.runId, initial[0]!.runId);
    await canary(gateways[0], movedPath, "v1");
    await canary(gateways[0], routePath, "v2");
    milestones.controlOutage = { survivor: stale, restarted: cached };
  });

  await phase("recovery", async () => {
    const at = performance.now();
    await command("control-restore");
    const state = await peers((h) => h.ok && !h.lastError && h.configDigest === digest, "fleet repolls");
    await canary(ingress, movedPath, "v1");
    milestones.recovery = { recoveredMs: +(performance.now() - at).toFixed(1), peers: state };
  });
  const drained = await peers((h) => h.concurrency.inFlight === 0 && h.validation.blockingBytesInUse === 0, "drained gateways");
  for (const peer of drained) {
    assert.equal(peer.concurrency.shedInstance, 0);
    assert.equal(peer.concurrency.shedRoute, 0);
  }
  milestones.drained = drained;
}

try {
  await main();
} catch (error) {
  faults.push(String(error));
  console.error(error);
  process.exitCode = 1;
} finally {
  writeFileSync(resultFile, JSON.stringify({
    startedAt, finishedAt: new Date().toISOString(), bun: Bun.version,
    linux: release(), cpus: cpus().length, memory: totalmem(), concurrency, phases, milestones, faults,
  }, null, 2));
}
