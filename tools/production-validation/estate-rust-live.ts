import assert from "node:assert/strict";
import { Control, type Estate } from "./estate.ts";

const [manifest, portList] = process.argv.slice(2);
assert(manifest && portList, "usage: estate-rust-live.ts MANIFEST GATEWAY_PORTS");
const estate = await Bun.file(manifest).json() as Estate;
const ports = portList.split(",").map(Number);
const api = estate.apis.find(route => route.profile === "headers")!;
const resource = `/api/resources/${api.id}`;
const revisions = `${resource}/revisions`;
const releases = `${resource}/releases`;
const unit = `${resource}/policy/units/headers.response?environment=dev`;
const owner = new Control();
await owner.login("pavel");
const history: {items: {rev: number; environment: string; state: string}[]} =
  await (await owner.request("GET", releases)).json();
const current = history.items.find(release =>
  release.environment === "dev" && ["converged", "converging"].includes(release.state));
assert(current);
const versions: {items: {id: string; rev: number}[]} = await (await owner.request("GET", revisions)).json();
const original = versions.items.find(revision => revision.rev === current.rev)!;
assert(original);
const spec = await (await owner.request("GET", `/api/revisions/${original.id}/spec?format=original`)).json() as
  { paths: Record<string, unknown> };
const { document } = await (await owner.request("GET", `${resource}/policy/effective?environment=dev`)).json();
const headers = document["headers.response"];
assert.equal(headers.set["x-lab-policy"], "estate");
const operation = "/qualification-live";
const marker = crypto.randomUUID();
assert(!(operation in spec.paths));
spec.paths[operation] = { get: { operationId: "qualificationLive", responses: { "200": { description: "Live qualification probe" } } } };
const get = (port: number, path: string) => fetch(`http://127.0.0.1:${port}${path}`, { signal: AbortSignal.timeout(4000) });
type Health = {runId: string; configDigest: string; fullySupportedRoutes: number; requestsTotal: number};
const health = () => Promise.all(ports.map(async port => await (await get(port, "/healthz")).json() as Health));
const initial = await health();
assert(initial.every(state => state.fullySupportedRoutes === estate.apis.length));
const release = (revision: number) => owner.request("POST", releases, { revision, environment: "dev" });
async function converge(status: number, marker: string | null) {
  const start = performance.now();
  while (performance.now() - start < 30_000) {
    const replies = await Promise.all(ports.map(async port => {
      const [ordinary, added] = await Promise.all([get(port, api.path + "/read"), get(port, api.path + operation)]);
      await Promise.all([ordinary.arrayBuffer(), added.arrayBuffer()]);
      assert.equal(ordinary.status, 200);
      assert.equal(ordinary.headers.get("x-lab-policy"), "estate");
      return added.status === status && ordinary.headers.get("x-lab-qualification") === marker
        && (status !== 200 || added.headers.get("x-lab-origin") === "estate");
    }));
    if (replies.every(Boolean)) {
      const state = await health();
      assert(state.every((gateway, i) => gateway.runId === initial[i]!.runId
        && gateway.fullySupportedRoutes === estate.apis.length));
      return { elapsedMs: Math.round(performance.now() - start), gateways: state.map((gateway, i) => ({
        port: ports[i], runId: gateway.runId, configDigest: gateway.configDigest, requestsTotal: gateway.requestsTotal,
      })) };
    }
    await Bun.sleep(125);
  }
  throw new Error(`The ${status} revision state did not converge on both gateways`);
}

await converge(404, null);
let changed;
try {
  const added = await (await owner.request("POST", revisions, { spec })).json() as { rev: number };
  await release(added.rev);
  await owner.request("PUT", unit, { value: { ...headers, set: { ...headers.set, "x-lab-qualification": marker } } });
  changed = await converge(200, marker);
} finally {
  await release(current.rev);
  await owner.request("PUT", unit, { value: headers });
}
const restored = await converge(404, null);
console.log(JSON.stringify({ routes: estate.apis.length, added: 200, restored: 404, changed, rollback: restored }));
