import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import type { Estate } from "./estate.ts";

const [manifest, output, lab] = process.argv.slice(2);
assert(manifest && output && lab, "usage: estate-faults.ts MANIFEST OUTPUT LAB_SCRIPT");
const estate = JSON.parse(readFileSync(manifest, "utf8")) as Estate;
const portA = 19181;
const portB = 19182;
const ingress = 19080;
const api = estate.apis.find(route => route.profile === "headers");
assert(api);
const path = api.path + "/read";
const url = (port: number, path: string) => `http://127.0.0.1:${port}${path}`;

async function eventually<T>(probe: () => Promise<T | undefined>, description: string, ms = 60_000): Promise<T> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const result = await probe().catch(() => undefined);
    if (result !== undefined) return result;
    await Bun.sleep(100);
  }
  throw new Error(description);
}

async function health(port: number) {
  const result = await fetch(url(port, "/healthz"), { signal: AbortSignal.timeout(1000) });
  return result.json() as Promise<{
    ok: boolean; configDigest: string; runId: string; servingFromCache: boolean;
    lastError: string | null; lastPollAt: string | null; stale: boolean; routes: number;
  }>;
}

async function order(action: string) {
  const run = Bun.spawn(["bash", lab!, action], { stdout: "inherit", stderr: "inherit" });
  assert.equal(await run.exited, 0, `${action} failed`);
}

async function call(port: number) {
  const reply = await fetch(url(port, path), { signal: AbortSignal.timeout(5000) });
  const bytes = (await reply.arrayBuffer()).byteLength;
  assert.equal(reply.status, 200);
  assert.equal(reply.headers.get("x-lab-policy"), "estate");
  assert(bytes > 0);
  return reply.headers.get("x-lab-replica");
}

const before = await Promise.all([health(portA), health(portB)]);
assert(before.every(state => state.ok && state.routes === estate.apis.length));
assert.equal(before[0]!.configDigest, before[1]!.configDigest);
const digest = before[0]!.configDigest;
let running = true;
let cutAt = 0;
let confirmedCutAt = 0;
let aRestored = true;
let controlRestored = true;
let phase = "both";
const milestones: Record<string, unknown> = {};
const beganAt = Date.now();
const phases: Record<string, { a: number; b: number; errors: number }> = {};
const errors: Array<{ phase: string; beganAt: number; finishedAt: number; error: string }> = [];
const tasks = Array.from({ length: 48 }, async () => {
  while (running) {
    const at = Date.now();
    const name = phase;
    const counts = phases[name] ??= { a: 0, b: 0, errors: 0 };
    try {
      const replica = await call(ingress);
      if (replica === "gateway-a") counts.a++;
      else if (replica === "gateway-b") counts.b++;
      else throw new Error(`unexpected ingress replica ${replica}`);
    } catch (error) {
      counts.errors++;
      if (errors.length < 4096) errors.push({ phase: name, beganAt: at, finishedAt: Date.now(), error: String(error) });
    }
  }
});

try {
  await Bun.sleep(5000);
  assert(phases.both?.a && phases.both.b);
  phase = "gatewayCut";
  cutAt = Date.now();
  aRestored = false;
  await order("gateway-cut");
  confirmedCutAt = Date.now();
  const firstB = await eventually(async () => await call(ingress) === "gateway-b" ? Date.now() : undefined, "ingress did not reach gateway B");
  const survivor = await health(portB);
  assert.equal(survivor.runId, before[1]!.runId);
  assert.equal(survivor.configDigest, digest);
  milestones.gatewayCut = { commandMs: confirmedCutAt - cutAt, firstVerifiedSurvivorMs: firstB - cutAt, survivor };
  await Bun.sleep(7000);

  phase = "controlOutage";
  controlRestored = false;
  await order("control-cut");
  const offline = await eventually(async () => {
    const current = await health(portB);
    return current.ok && current.lastError && current.configDigest === digest ? current : undefined;
  }, "gateway B did not report an offline control plane");
  const restoreAt = Date.now();
  await order("gateway-restore");
  aRestored = true;
  const started = await eventually(async () => {
    const current = await health(portA);
    return current.ok && current.servingFromCache && current.configDigest === digest ? current : undefined;
  }, "gateway A did not start from its persistent cache");
  assert.notEqual(started.runId, before[0]!.runId);
  await call(portA);
  milestones.controlOutage = { offline, started, startedFromCacheMs: Date.now() - restoreAt };
  await Bun.sleep(8000);
  assert(phases.controlOutage?.a && phases.controlOutage.b);

  phase = "recovery";
  const recoveryAt = Date.now();
  await order("control-restore");
  controlRestored = true;
  const recovered = await eventually(async () => {
    const states = await Promise.all([health(portA), health(portB)]);
    return states.every(state => state.ok && state.configDigest === digest && !state.lastError &&
      !state.stale && state.lastPollAt && Date.parse(state.lastPollAt) >= recoveryAt)
      ? states : undefined;
  }, "both gateways did not return to live polling");
  milestones.recovery = { ms: Date.now() - recoveryAt, recovered };
  await Bun.sleep(5000);
  assert(phases.recovery?.a && phases.recovery.b);
} finally {
  running = false;
  await Promise.all(tasks);
  writeFileSync(output, JSON.stringify({ beganAt: new Date(beganAt).toISOString(), finishedAt: new Date().toISOString(), cutAt, confirmedCutAt, digest, phases, milestones, errors }, null, 2));
  if (!controlRestored) await order("control-restore");
  if (!aRestored) await order("gateway-restore");
}

assert(errors.length < 4096, "too many failures to attribute");
assert(errors.every(error => error.beganAt >= cutAt - 5000 && error.beganAt <= confirmedCutAt + 1000), "ingress failed outside the replica cut window");
console.log(JSON.stringify({ phases, milestones }));
