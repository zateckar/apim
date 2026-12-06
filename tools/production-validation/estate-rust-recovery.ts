import assert from "node:assert/strict";
import { Control, type Estate } from "./estate.ts";

const [action, manifest, gateway, pki] = process.argv.slice(2);
assert(action && manifest && gateway && pki, "usage: estate-rust-recovery.ts ACTION MANIFEST GATEWAY_URL PKI_DIR");
const estate = await Bun.file(manifest).json() as Estate;
const routes = estate.apis.filter(api => api.kind === "rest" && api.profile === "both").slice(0, 2);
assert.equal(estate.apis.length, 1000);
assert.equal(routes.length, 2);
const transports = ["tls", "mtls"];
const probes = async () => Promise.all(routes.map(async (route, index) => {
  const requestId = crypto.randomUUID();
  const response = await fetch(gateway + route.path + "/read", {
    headers: { "x-request-id": requestId }, signal: AbortSignal.timeout(3000),
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("x-request-id"), requestId);
  assert.equal(response.headers.get("x-lab-backend-transport"), transports[index]);
  assert.deepEqual(await response.json(), { id: 1, title: "issue", rows: [] });
  return transports[index]!;
}));

if (action === "prepare" || action === "revoke") {
  const admin = new Control();
  await admin.login("alice");
  if (action === "prepare") {
    await admin.request("POST", "/api/trust/anchors", {
      environment: "dev", name: "rust-cache-qualification", pem: await Bun.file(`${pki}/server-ca.pem`).text(),
    });
    const identity = await (await admin.request("POST", "/api/certificates", {
      environment: "dev", applicationId: "application_platform", name: "rust-cache-qualification",
      certPem: await Bun.file(`${pki}/client.pem`).text(),
      keyPem: await Bun.file(`${pki}/client.key`).text(),
    })).json() as {id: string};
    const state = process.env.APIM_ESTATE_TLS_STATE;
    if (state) await Bun.write(state, JSON.stringify({ client: identity.id }));
    await Promise.all(routes.map((route, index) => admin.request("PUT", `/api/resources/${route.id}/binding`, {
      environment: "dev", urls: [`https://127.0.0.2:${19085 + index}/fast`],
      clientCertRef: index === 1 ? identity.id : undefined,
    })));
  } else {
    const result = await (await admin.request("GET", "/api/targets/dev/instances")).json() as
      {items: {id: string; name: string}[]};
    const instance = result.items.find(item => item.name === "rust-primary-strict");
    assert(instance, "disposable instance is missing");
    await admin.request("DELETE", `/api/instances/${instance.id}`);
  }
} else {
  assert(["online", "cached", "revoked"].includes(action));
  const cached = action === "cached";
  const revoked = action === "revoked";
  const until = performance.now() + 30_000;
  for (;;) {
    const state = await fetch(gateway + "/healthz", { signal: AbortSignal.timeout(3000) })
      .then(reply => reply.json()).catch(() => undefined);
    if (state && (revoked ? state.configDigest === null && !state.ok
      : state.servingFromCache === cached && state.fullySupportedRoutes === estate.apis.length)) {
      if (revoked) {
        const reply: Response = await fetch(gateway + routes[0]!.path + "/read", { signal: AbortSignal.timeout(3000) });
        assert.equal(reply.status, 503);
        await reply.arrayBuffer();
        console.log(JSON.stringify({ action, status: 503, runId: state.runId }));
      } else {
        try {
          const verified = await probes();
          console.log(JSON.stringify({ action, digest: state.configDigest, runId: state.runId, routes: state.fullySupportedRoutes, verified }));
          break;
        } catch (error) {
          if (cached || performance.now() >= until) throw error;
        }
      }
      if (revoked) break;
    }
    if (performance.now() >= until) throw new Error(`The ${action} state did not converge`);
    await Bun.sleep(200);
  }
}
