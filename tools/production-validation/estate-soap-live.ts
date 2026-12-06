import assert from "node:assert/strict";
import { Control, type EstateApi } from "./estate.ts";
import { soapAction } from "./estate-soap-fixtures.ts";

const [manifest, fixtureDirectory, output] = process.argv.slice(2);
assert(manifest && fixtureDirectory && output, "usage: estate-soap-live.ts MANIFEST FIXTURES OUTPUT");
const { apis }: { apis: EstateApi[] } = await Bun.file(manifest).json();
const api = apis[0]!;
const body = await Bun.file(`${fixtureDirectory}/soap-500k.request.xml`).arrayBuffer();
const ports = [19181, 19182, 19184, 19185, 19186, 19187, 19188, 19189];
const owner = new Control();
await owner.login("pavel");
const resource = `/api/resources/${api.id}`;
const unit = "headers.response";
const policy: { units: { unitKey: string; value: { set?: Record<string, string> } }[] } =
  await (await owner.request("GET", resource + "/policy?environment=dev")).json();
const saved = policy.units.find(item => item.unitKey === unit)?.value;
const target = `${resource}/policy/units/${unit}?environment=dev`;
const marker = `x-lab-soap-policy-${crypto.randomUUID().slice(0, 8)}`;

async function observe(port: number) {
  const endpoint = `http://127.0.0.1:${port}`;
  const [health, probe] = await Promise.all([
    fetch(endpoint + "/healthz", { signal: AbortSignal.timeout(3000) }),
    fetch(endpoint + api.path + "?result=soap-500k", {
      method: "POST", headers: { "content-type": "text/xml", soapaction: soapAction },
      body, signal: AbortSignal.timeout(3000),
    }),
  ]);
  const { configDigest, runId, routes, supportedRoutes } = await health.json();
  assert.equal(health.status, 200);
  assert.equal(routes, 1000);
  if (probe.status !== 200) assert.fail(`Unexpected probe status ${probe.status} ${await probe.text()}`);
  assert.equal((await probe.arrayBuffer()).byteLength, body.byteLength);
  return { port, runId, configDigest, supportedRoutes, marker: probe.headers.get(marker) };
}

const original = await Promise.all(ports.map(observe));
async function converge(expected: string | null, beganAt: number, restoring: boolean) {
  return Promise.all(ports.map(async (port, index) => {
    while (Date.now() - beganAt < 30_000) {
      const state = await observe(port).catch(() => undefined);
      if (state && state.marker === expected
          && ((state.configDigest === original[index]!.configDigest) === restoring)) {
        assert.equal(state.runId, original[index]!.runId);
        return { ...state, convergenceMs: Date.now() - beganAt };
      }
      await Bun.sleep(125);
    }
    throw new Error(`Policy did not converge on ${port}`);
  }));
}

let changed;
let restored;
const beganAt = Date.now();
try {
  await owner.request("PUT", target, { value: { ...saved, set: { ...saved?.set, [marker]: "reloaded" } } });
  changed = await converge("reloaded", beganAt, false);
} finally {
  const restoreAt = Date.now();
  await owner.request(saved ? "PUT" : "DELETE", target, saved ? { value: saved } : undefined);
  restored = await converge(null, restoreAt, true);
}
const result = { beganAt: new Date(beganAt).toISOString(), apiPath: api.path, original, changed, restored };
await Bun.write(output, JSON.stringify(result, null, 2));
console.log(JSON.stringify(result));
