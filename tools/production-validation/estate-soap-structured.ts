import assert from "node:assert/strict";
import { Control, wsdl, type EstateApi } from "./estate.ts";
import { soapAction, structuredFields } from "./estate-soap-fixtures.ts";

const [action, manifest, directory, statePath] = process.argv.slice(2);
assert((action === "apply" || action === "restore") && manifest && directory && statePath,
  "usage: estate-soap-structured.ts apply|restore MANIFEST FIXTURES STATE");
const { apis, oversizedPaths }: { apis: EstateApi[]; oversizedPaths: string[] } = await Bun.file(manifest).json();
const selected = apis.filter(api => oversizedPaths.includes(api.path));
const owner = new Control();
await owner.login("pavel");
const releases = (id: string) => `/api/resources/${id}/releases`;
const revisions = (id: string) => `/api/resources/${id}/revisions`;
const state: Record<string, number> = action === "restore" ? await Bun.file(statePath).json() : {};

if (action === "apply") {
  for (const api of selected) {
    const history: { items: { environment: string; state: string; rev: number }[] } =
      await (await owner.request("GET", releases(api.id))).json();
    const current = history.items.find(release =>
      release.environment === "dev" && (release.state === "converged" || release.state === "converging"));
    assert(current, `missing active dev revision for ${api.path}`);
    state[api.id] = current.rev;
  }
  await Bun.write(statePath, JSON.stringify(state, null, 2));
}

for (const api of selected) {
  let revision = state[api.id];
  if (action === "apply") {
    const result = await owner.request("POST", revisions(api.id), { spec: wsdl(api.operations, structuredFields) });
    revision = (await result.json()).rev;
  }
  assert(revision && Number.isInteger(revision));
  await owner.request("POST", releases(api.id), { revision, environment: "dev" });
}

const fixture = action === "apply" ? "soap-structured-500k" : "soap-500k";
const body = await Bun.file(`${directory}/${fixture}.request.xml`).arrayBuffer();
const ports = [19181, 19182, 19184, 19185, 19186, 19187, 19188, 19189];
await Promise.all(ports.map(async port => {
  const beganAt = Date.now();
  while (Date.now() - beganAt < 45_000) {
    const current = await Promise.all(selected.map(async api => {
      try {
        const reply = await fetch(`http://127.0.0.1:${port}${api.path}?result=${fixture}`, {
          method: "POST", headers: { "content-type": "text/xml", soapaction: soapAction },
          body, signal: AbortSignal.timeout(2000),
        });
        return reply.status === 200 && (await reply.arrayBuffer()).byteLength === body.byteLength;
      } catch {
        return false;
      }
    }));
    if (current.every(Boolean)) return;
    await Bun.sleep(200);
  }
  assert.fail(`structured WSDL ${action} did not converge on ${port}`);
}));
console.log(`${action} verified for ${selected.length} existing SOAP resources on ${ports.length} replicas.`);
