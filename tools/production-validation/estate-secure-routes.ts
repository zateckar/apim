import assert from "node:assert/strict";
import { Control, type Estate, type EstateApi } from "./estate.ts";

const [action, manifest, soapManifest, secureState, output] = process.argv.slice(2);
assert(manifest && soapManifest && secureState && output);
const estate = await Bun.file(manifest).json() as Estate;
const soap = await Bun.file(soapManifest).json() as { apis: EstateApi[]; oversizedPaths: string[] };
const { client } = await Bun.file(secureState).json() as { client: string };
const json = estate.apis.filter(api => api.kind === "rest" && api.profile === "both");
const primary = estate.apis.find(api => api.kind === "rest" && api.profile === "stream");
const secondary = estate.apis.find(api => api.kind === "rest" && api.profile === "disabled");
assert.equal(estate.apis.length, 1000);
assert.equal(json.length, 99);
assert(primary && secondary && soap.oversizedPaths.length >= 2 && (action === "restore" || client));
const streams = [primary, secondary];
let expectedDigest: string | undefined;
const admin = new Control();
const owner = new Control();
await Promise.all([admin.login("alice"), owner.login("pavel")]);

const configure = async (group: EstateApi[], profile: "fast" | "soap", secure: boolean) => {
  for (let offset = 0; offset < group.length; offset += 6) {
    await Promise.all(group.slice(offset, offset + 6).map((api, index) => {
      const mtls = (offset + index) % 2 === 1;
      return admin.request("PUT", `/api/resources/${api.id}/binding`, {
        environment: "dev",
        urls: [secure ? `https://127.0.0.2:${mtls ? 19086 : 19085}/${profile}` : `http://127.0.0.2:19083/${profile}`],
        clientCertRef: secure && mtls ? client : undefined,
      });
    }));
  }
};

const secondaryResource = `/api/resources/${secondary.id}`;
const originalFile = `${output}.original-revision`;
if (action === "configure") {
  const history: { items: { environment: string; state: string; rev: number }[] } =
    await (await owner.request("GET", `${secondaryResource}/releases`)).json();
  const current = history.items.find(release =>
    release.environment === "dev" && (release.state === "converged" || release.state === "converging"));
  assert(current);
  const saved = Bun.file(originalFile);
  const originalRevision = await saved.exists() ? Number(await saved.text()) : current.rev;
  assert(Number.isInteger(originalRevision) && originalRevision > 0);
  if (!await saved.exists()) await Bun.write(originalFile, String(originalRevision));
  if (current.rev === originalRevision) {
    const revisions: { items: { id: string; rev: number }[] } =
      await (await owner.request("GET", `${secondaryResource}/revisions`)).json();
    const previous = revisions.items.find(revision => revision.rev === originalRevision);
    assert(previous);
    const spec = await (await owner.request("GET", `/api/revisions/${previous.id}/spec?format=original`)).json();
    spec.paths["/events"] = { get: { operationId: "events", responses: { "200": { description: "SSE" } } } };
    const revision = (await (await owner.request("POST", `${secondaryResource}/revisions`, { spec })).json()).rev;
    await owner.request("POST", `${secondaryResource}/releases`, { revision, environment: "dev" });
  }
  for (const api of streams) {
    const policy = `/api/resources/${api.id}/policy/units`;
    await owner.request("PUT", `${policy}/validate`, { value: {
      request: "disabled", response: "disabled", downgradeReason: "Bounded binary and SSE streaming qualification",
      always: { contentType: ["application/octet-stream"], maxBodyBytes: 2 * 1024 * 1024 },
    } });
    if (api === primary) await owner.request("DELETE", `${policy}/passthrough`);
  }
  await configure(json, "fast", true);
  await configure(soap.apis, "soap", true);
  await configure(streams, "fast", true);
} else if (action === "restore") {
  await configure(json, "fast", false);
  await configure(soap.apis, "soap", false);
  await configure(streams, "fast", false);
  const primaryPolicy = `/api/resources/${primary.id}/policy/units`;
  await owner.request("PUT", `${primaryPolicy}/passthrough`, { value: {
    sse: true, websocket: true, streamIdleTimeoutSec: 4, maxConnectionSec: 10,
  } });
  await owner.request("DELETE", `${primaryPolicy}/validate`);
  const revision = Number(await Bun.file(originalFile).text());
  assert(Number.isInteger(revision) && revision > 0);
  await owner.request("POST", `${secondaryResource}/releases`, { revision, environment: "dev" });
  await owner.request("PUT", `${secondaryResource}/policy/units/validate`, { value: {
    request: "disabled", response: "disabled", downgradeReason: "Controlled measurement of the validation floor",
  } });
} else if (action === "blocking" || action === "warning" || action === "disabled") {
  const all = [...json, ...soap.apis];
  for (let offset = 0; offset < all.length; offset += 6) {
    await Promise.all(all.slice(offset, offset + 6).map(api =>
      owner.request("PUT", `/api/resources/${api.id}/policy/units/validate`, { value: {
        request: action, response: action,
        ...(action === "blocking" ? {} : { downgradeReason: "Disposable benchmark of validation costs" }),
        ...(action === "warning" ? { sample: {
          rate: 0.1, coldStart: 1, alwaysUnderBytes: 65_536,
          onFailureEscalateSec: 300, key: ["operation", "subscription"],
        }, onSaturated: "skip" } : {}),
        ...(soap.oversizedPaths.includes(api.path) ? { always: { maxBodyBytes: 48 * 1024 * 1024 } } : {}),
      } })));
  }
  const instanceName = process.env.APIM_ESTATE_GATEWAY_NAME;
  if (instanceName) {
    const health = await (await admin.request("GET", "/api/targets/dev/health")).json() as {
      instances: { name: string; gateway: string; revoked: boolean }[];
      gateways: { name: string; configDigest: string }[];
    };
    const instance = health.instances.find(instance => instance.name === instanceName && !instance.revoked);
    expectedDigest = health.gateways.find(gateway => gateway.name === instance?.gateway)?.configDigest;
    assert(expectedDigest, "control plane did not report the gateway's target digest");
  }
} else throw new Error("expected configure, restore, blocking, warning or disabled");

const paths = (apis: EstateApi[]) => apis.map(({ path }, index) =>
  ({ path, transport: index % 2 === 1 ? "mtls" : "tls" }));
await Bun.write(output, JSON.stringify({
  json: paths(json), soap: paths(soap.apis), streams: paths(streams),
  oversized: paths(soap.apis).filter(({ path }) => soap.oversizedPaths.includes(path)),
}, null, 2));
console.log(JSON.stringify({ estate: estate.apis.length, json: json.length, soap: soap.apis.length, streams: streams.length, expectedDigest }));
