import assert from "node:assert/strict";
import { Control, type Estate, type Profile } from "./estate.ts";

const [manifest, output] = process.argv.slice(2);
assert(manifest && output, "usage: estate-candidate-outcomes.ts MANIFEST OUTPUT");
const { apis }: Estate = await Bun.file(manifest).json();
assert.equal(apis.length, 1000);
const ingress = 19084;
const peers = [19181, 19182, 19184, 19185, 19186, 19187, 19188, 19189];
const route = (profile: Profile) => {
  const api = apis.find(api => api.profile === profile);
  assert(api, `missing ${profile} route`);
  return api;
};

async function exchange(profile: Profile, expected: number, timeout: number, port = ingress, query = "") {
  const id = crypto.randomUUID();
  const begin = performance.now();
  const response = await fetch(`http://127.0.0.1:${port}${route(profile).path}/read${query}`, {
    headers: { "x-request-id": id }, signal: AbortSignal.timeout(timeout),
  });
  const body = await response.text();
  assert.equal(response.status, expected, `${profile} on port ${port} returned ${body.slice(0, 256)}`);
  assert.equal(response.headers.get("x-request-id"), id, `${profile} lost the gateway request ID`);
  if (expected === 200) assert.equal(typeof JSON.parse(body).id, "number");
  if (profile === "denied") assert.equal(body, "origin forbidden");
  if (profile === "bad") assert.equal(body, "origin error");
  return { profile, port, status: response.status, elapsedMs: performance.now() - begin, responseBytes: Buffer.byteLength(body) };
}

const measured = await Promise.all([
  exchange("denied", 403, 4000), exchange("bad", 503, 4000), exchange("unavailable", 502, 4000),
  exchange("timeout", 504, 5000), exchange("basic", 503, 4000),
]);
assert(measured.find(sample => sample.profile === "timeout")!.elapsedMs >= 850);

const control = new Control();
await control.login("pavel");
const resource = `/api/resources/${route("slow").id}`;
const current: { units: { unitKey: string; value: unknown }[] } =
  await (await control.request("GET", resource + "/policy?environment=dev")).json();
const concurrency = current.units.find(unit => unit.unitKey === "concurrency");
assert(concurrency, "slow route must begin with the original concurrency policy");
const policy = resource + "/policy/units/concurrency?environment=dev";
const states = async () => Promise.all(peers.map(async port => {
  const { ok, routes, configDigest, runId } =
    await (await fetch(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(2000) })).json();
  assert(ok && routes === 1000 && configDigest && runId);
  return { port, configDigest, runId };
}));
const original = await states();

async function converge(expected: number, restored: boolean) {
  const end = Date.now() + 30_000;
  for (;;) {
    try {
      const state = await states();
      assert(state.every((peer, i) => peer.runId === original[i]!.runId
        && (peer.configDigest === original[i]!.configDigest) === restored));
      await Promise.all(peers.map(port => exchange("slow", expected, 3000, port, "?rehearsal=1")));
      return state;
    } catch (error) {
      if (Date.now() >= end) throw error;
      await Bun.sleep(200);
    }
  }
}

let updated;
let restored;
try {
  await control.request("DELETE", policy);
  updated = await converge(200, false);
  const slow = await exchange("slow", 200, 165_000);
  assert(slow.elapsedMs >= 119_000, "the origin did not exercise the 120 second path");
  measured.push(slow);
} finally {
  await control.request("PUT", policy, { value: concurrency.value });
  restored = await converge(503, true);
}
const result = { measured, original, updated, restored };
await Bun.write(output, JSON.stringify(result, null, 2));
console.log(JSON.stringify({ measured, restored: restored.length }));
