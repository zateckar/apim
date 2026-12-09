/**
 * Gateway management from the control plane, through the management API alone.
 *
 *   bun realworld/gw.ts provision   # the `edge` gateway, and a token minted for every replica
 *   bun realworld/gw.ts verify      # fleet, revocation, settings, telemetry, logs, certificates,
 *                                   # trust anchors, and auth.mtls on the gateway's own TLS ingress
 *
 * `provision` is the deployment's own path: the deploy script starts each replica container with the
 * token this writes to RW_SECRETS/<name>, so no replica exists that was not enrolled through
 * `POST /api/targets/:environment/instances`.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { CONFIG_VERSION } from "../shared/config-doc.ts";
import { ApiError, endpointFromEnv, waitFor, type Client } from "./client.ts";
import { admin, ENVIRONMENTS, loadState, person, PKI, saveState, STATE_FILE, subscribeOne } from "./estate.ts";
import { KEY_HEADER, PUBLISHER_APP } from "./profiles.ts";

const SECRETS = process.env.RW_SECRETS ?? ".data/rw-secrets";
const EDGE = process.env.RW_EDGE_URL ?? "https://localhost:8443";
const GATEWAY = process.env.RW_GATEWAY_URL ?? "https://localhost/dev";
const CA = readFileSync(process.env.RW_CA_FILE ?? `${PKI}/ca.pem`, "utf8");
const PUBLIC_EDGE = process.env.RW_EDGE_PUBLIC_URL ?? "https://epsilon.northeurope.cloudapp.azure.com:8443";

/** Replicas by gateway: the deploy script starts one container per name. */
export const REPLICAS: Array<{ environment: string; gateway: string; name: string }> = [
  { environment: "dev", gateway: "managed", name: "dev-1" },
  { environment: "dev", gateway: "managed", name: "dev-2" },
  { environment: "dev", gateway: "managed", name: "dev-3" },
  { environment: "dev", gateway: "edge", name: "edge-1" },
  { environment: "test", gateway: "managed", name: "test-1" },
  { environment: "prod", gateway: "managed", name: "prod-1" },
];

async function provision() {
  const root = await admin();
  mkdirSync(SECRETS, { recursive: true });
  const gateways = await root.get<{ items: Array<{ environment: string; name: string }> }>("/api/gateways");
  if (!gateways.items.some((g) => g.environment === "dev" && g.name === "edge")) {
    await root.post("/api/gateways", { environment: "dev", name: "edge", label: "Direct TLS ingress", publicUrl: PUBLIC_EDGE });
    console.log("[provision] created dev/edge");
  }
  for (const replica of REPLICAS) {
    const file = `${SECRETS}/${replica.name}`;
    if (existsSync(file)) continue;
    const live = (await root.get<{ items: Array<{ id: string; name: string; revoked: boolean; gateway?: string }> }>(`/api/targets/${replica.environment}/instances`)).items;
    for (const old of live.filter((i) => i.name === replica.name && !i.revoked)) await root.del(`/api/instances/${old.id}`);
    const minted = await root.post<{ token: string }>(`/api/targets/${replica.environment}/instances`, { name: replica.name, gateway: replica.gateway });
    writeFileSync(file, minted.token, { mode: 0o600 });
    console.log(`[provision] minted ${replica.environment}/${replica.gateway}/${replica.name}`);
  }
}

interface Check {
  name: string;
  ok: boolean;
  detail: string;
}

const tlsFetch = (url: string, init: RequestInit & { cert?: string; key?: string } = {}) => {
  const { cert, key, ...rest } = init;
  return fetch(url, { ...rest, signal: AbortSignal.timeout(20_000), // @ts-ignore Bun's fetch extension
    tls: { ca: CA, ...(cert ? { cert, key } : {}) } });
};

async function verify() {
  const root = await admin();
  const state = loadState();
  const publisher = await person(state, "rw-publisher");
  const checks: Check[] = [];
  const check = async (name: string, work: () => Promise<string>) => {
    try {
      checks.push({ name, ok: true, detail: await work() });
    } catch (err) {
      checks.push({ name, ok: false, detail: (err as Error).message.slice(0, 600) });
    }
    const last = checks[checks.length - 1]!;
    console.log(`${last.ok ? "PASS" : "FAIL"}  ${name}: ${last.detail}`);
  };
  const expect = (cond: unknown, message: string) => {
    if (!cond) throw new Error(message);
  };

  await check("fleet: every replica enrolled, live and on its gateway's digest", async () => {
    const gateways = await root.get<{ items: Array<{ environment: string; name: string; liveReplicas: number; replicas: number; published: number }> }>("/api/gateways");
    const lines: string[] = [];
    for (const g of gateways.items) lines.push(`${g.environment}/${g.name} ${g.liveReplicas}/${g.replicas} live, ${g.published} APIs`);
    for (const environment of ENVIRONMENTS) {
      const health = await root.get<any>(`/api/targets/${environment}/health`);
      const live = (health.instances ?? []).filter((i: any) => !i.stale && !i.revoked);
      const behind = live.filter((i: any) => !i.inSync && i.configDigest !== health.configDigest);
      expect(behind.length === 0 || health.inSync, `${environment}: ${behind.map((i: any) => i.name).join(", ")} behind`);
    }
    const expected = new Map<string, number>();
    for (const r of REPLICAS) expected.set(`${r.environment}/${r.gateway}`, (expected.get(`${r.environment}/${r.gateway}`) ?? 0) + 1);
    for (const [key, n] of expected) {
      const g = gateways.items.find((x) => `${x.environment}/${x.name}` === key);
      expect(g && g.liveReplicas >= n, `${key}: ${g?.liveReplicas ?? 0} live, expected ${n}`);
    }
    return lines.join("; ");
  });

  await check("provisioning: a minted token polls; once revoked it is refused at the next poll", async () => {
    const minted = await root.post<{ id: string; token: string }>("/api/targets/dev/instances", { name: `probe-${Date.now().toString(36).slice(-6)}`, gateway: "managed" });
    const poll = () =>
      fetch(`${endpointFromEnv().url}/api/gateway/poll`, {
        method: "POST",
        headers: { authorization: `Bearer ${minted.token}`, "content-type": "application/json" },
        body: JSON.stringify({ wireVersion: CONFIG_VERSION, instance: { runId: "rw-probe", activeDigest: null } }),
        // @ts-ignore
        tls: { ca: CA },
      });
    const first = await poll();
    const doc = (await first.json()) as { config?: { routes?: unknown[] } };
    expect(first.status === 200, `poll with a fresh token → ${first.status}`);
    await root.del(`/api/instances/${minted.id}`);
    const second = await poll();
    expect(second.status === 401, `poll after revocation → ${second.status}`);
    return `fresh token served ${doc.config?.routes?.length ?? 0} routes; revoked token → ${second.status}`;
  });

  await check("settings: an out-of-range value is refused with the bound named", async () => {
    const reply = await root.request("PATCH", "/api/gateway-settings", { scope: "fleet", scopeId: "", values: { maxConcurrentRequests: 0 } });
    expect(reply.status === 400, `→ ${reply.status}`);
    return reply.text.slice(0, 160);
  });

  await check("settings: a gateway-scope override reaches that gateway and no other", async () => {
    const settings = await root.get<{ gateways: Array<{ id: string; environment: string; name: string }> }>("/api/gateway-settings");
    const edge = settings.gateways.find((g) => g.environment === "dev" && g.name === "edge");
    expect(edge, "no dev/edge in the settings view");
    const api = state.apis.find((a) => a.profile === "rest-plain" && !a.gone && a.productId)!;
    const key = state.keys[api.productId!]!.dev!.primaryKey;
    const viaEdge = () => tlsFetch(`${EDGE}${api.basePath}/fast`, { headers: { [KEY_HEADER]: key } });
    const viaManaged = () => tlsFetch(`${GATEWAY}${api.basePath}/fast`, { headers: { [KEY_HEADER]: key } });
    const t0 = Date.now();
    await root.patch("/api/gateway-settings", { scope: "gateway", scopeId: edge!.id, values: { serverTiming: true } });
    try {
      await waitFor("Server-Timing on the edge", async () => (await viaEdge()).headers.has("server-timing"), { timeoutMs: 60_000 });
      const ms = Date.now() - t0;
      const managed = await viaManaged();
      expect(!managed.headers.has("server-timing"), "the managed gateway also sends Server-Timing");
      return `edge sent Server-Timing after ${ms} ms; managed did not`;
    } finally {
      await root.patch("/api/gateway-settings", { scope: "gateway", scopeId: edge!.id, values: { serverTiming: null } });
    }
  });

  await check("TLS: the fleet view shows the edge replica's handshakes by key exchange", async () => {
    // Made here, so the count cannot be zero for want of traffic: one handshake through the edge.
    await (await tlsFetch(`${EDGE}/healthz`)).arrayBuffer();
    const fleet = await waitFor("edge-1's handshakes in the fleet view", async () => {
      const health = await root.get<{ instances: Array<{ name: string; process?: { tlsHandshakes?: { completed: Record<string, number>; failed: number } } }> }>(
        "/api/targets/dev/health",
      );
      const edge = health.instances.find((i) => i.name === "edge-1");
      const total = Object.values(edge?.process?.tlsHandshakes?.completed ?? {}).reduce((a, b) => a + b, 0);
      return total > 0 && health;
    }, { timeoutMs: 30_000 });
    const edge = fleet.instances.find((i) => i.name === "edge-1")!;
    const managed = fleet.instances.find((i) => i.name === "dev-1");
    // Behind NGINX the handshake is NGINX's: a replica without direct TLS reports nothing.
    expect(!managed?.process?.tlsHandshakes, "dev-1 reported handshakes it never terminated");
    return `edge-1 ${JSON.stringify(edge.process!.tlsHandshakes)}; dev-1 none`;
  });

  await check("telemetry: per-environment, per-API and per-replica figures after load", async () => {
    const summary = await root.get<any>("/api/telemetry/summary?environment=dev");
    const resources = await root.get<any>("/api/telemetry/resources?environment=dev");
    const instances = await root.get<any>("/api/telemetry/instances?environment=dev");
    const consumers = await root.get<any>("/api/telemetry/consumers?environment=dev");
    const count = (x: any) => (Array.isArray(x?.items) ? x.items.length : Array.isArray(x) ? x.length : 0);
    expect(count(resources) > 0, `no per-API telemetry: ${JSON.stringify(resources).slice(0, 200)}`);
    expect(count(instances) > 0, `no per-replica telemetry: ${JSON.stringify(instances).slice(0, 200)}`);
    return `summary ${JSON.stringify(summary).slice(0, 220)}; ${count(resources)} APIs, ${count(instances)} replicas, ${count(consumers)} consumers`;
  });

  await check("logs: the log search answers for the estate", async () => {
    const logs = await root.get<any>("/api/logs?environment=dev&limit=20");
    const items = logs.items ?? logs.hits ?? [];
    return `${items.length} rows; simulated=${JSON.stringify(logs.simulated ?? logs.provider ?? null)}`;
  });

  await check("trust: the estate CA is an anchor in every environment, and a duplicate is refused", async () => {
    // The trust store is read one environment at a time; each answer also says where else the same
    // certificate is live.
    let total = 0;
    for (const environment of ENVIRONMENTS) {
      const anchors = await root.get<{ items: Array<{ name: string; alsoLiveIn: string[] }> }>(`/api/trust/anchors?environment=${environment}`);
      const ca = anchors.items.find((a) => a.name === "rw-ca");
      expect(ca, `no rw-ca in ${environment}`);
      expect(ca!.alsoLiveIn.length === ENVIRONMENTS.length - 1, `rw-ca in ${environment} says it is also live in ${ca!.alsoLiveIn.join(",")}`);
      total += anchors.items.length;
    }
    const dup = await root.request("POST", "/api/trust/anchors", { environment: "dev", name: "rw-ca-again", pem: readFileSync(`${PKI}/ca.pem`, "utf8") });
    expect(dup.status === 409, `duplicate anchor → ${dup.status}`);
    return `${total} anchors across ${ENVIRONMENTS.length} environments; duplicate → 409`;
  });

  await check("certificates: renewal in place keeps the id, changes the thumbprint, extends expiry", async () => {
    const id = state.certificates.dev!;
    const before = (await publisher.get<{ items: Array<{ id: string; thumbprint: string; notAfter: string }> }>("/api/certificates")).items.find((c) => c.id === id)!;
    const stranger = await publisher.request("POST", `/api/certificates/${id}/renew`, { certPem: readFileSync(`${PKI}/consumer-client.pem`, "utf8"), keyPem: readFileSync(`${PKI}/consumer-client.key`, "utf8") });
    // 409, not 400: the file is a valid certificate, it is the substitution of an identity that is
    // refused (control-plane/src/api/trust.ts, "a different subject").
    expect(stranger.status === 409 && stranger.text.includes("same identity"), `renewal with another subject → ${stranger.status}`);
    const renewal = await publisher.request("POST", `/api/certificates/${id}/renew`, {
      certPem: readFileSync(`${PKI}/backend-client-renewed.pem`, "utf8"),
      keyPem: readFileSync(`${PKI}/backend-client-renewed.key`, "utf8"),
    });
    // The renewal file is fixed, so a second `verify` on the same estate offers what the first one
    // installed, and the control plane rightly refuses a renewal that changes nothing.
    const already = renewal.status === 409 && renewal.text.includes("already installed");
    expect(renewal.status === 200 || already, `renewal → ${renewal.status} ${renewal.text.slice(0, 200)}`);
    const renewed = already ? before : (JSON.parse(renewal.text) as { thumbprint: string; notAfter: string; id: string });
    if (!already) {
      expect(renewed.thumbprint !== before.thumbprint, "thumbprint unchanged");
      expect(Date.parse(renewed.notAfter) > Date.parse(before.notAfter), "expiry not later");
    }
    const bound = await publisher.request("DELETE", `/api/certificates/${id}`);
    expect(bound.status === 409, `deleting a bound certificate → ${bound.status}`);
    // The mTLS backends keep answering through the renewal: the gateway fetches the new material.
    const api = state.apis.find((a) => a.profile === "rest-backend-mtls" && !a.gone && a.productId)!;
    const key = state.keys[api.productId!]!.dev!.primaryKey;
    const served = await tlsFetch(`${GATEWAY}${api.basePath}/mtls-only`, { headers: { [KEY_HEADER]: key } });
    expect(served.status === 200 && served.headers.get("x-rw-transport") === "mtls", `mTLS backend after renewal → ${served.status} ${served.headers.get("x-rw-transport")}`);
    const renewedText = already
      ? `already renewed by an earlier run (thumbprint ${before.thumbprint.slice(0, 12)}…, expiry ${before.notAfter})`
      : `thumbprint ${before.thumbprint.slice(0, 12)}… → ${renewed.thumbprint.slice(0, 12)}…, expiry ${before.notAfter} → ${renewed.notAfter}`;
    return `${renewedText}; delete while bound → 409`;
  });

  await check("ingress mTLS: auth.mtls on the edge gateway admits the allowed subject only", async () => {
    let api = state.apis.find((a) => a.name === "rw-edge-mtls");
    if (!api) {
      const op = await publisher.post<{ operationId?: string; id?: string; resourceId?: string }>(
        "/api/publish",
        {
          applicationId: PUBLISHER_APP,
          name: "rw-edge-mtls",
          kind: "rest",
          apiVersion: "v1",
          domain: "IT",
          subdomain: "Solution",
          environment: "dev",
          gateways: ["edge"],
          spec: { openapi: "3.0.3", info: { title: "edge mtls", version: "1" }, paths: { "/fast": { get: { operationId: "fast", responses: { "200": { description: "ok" } } } } } },
          backendUrl: process.env.RW_ORIGIN_A ?? "http://rw-origin-a:19083",
          basePath: "/it/solution/rw-edge-mtls/v1",
          policy: { rewrite: { stripBasePath: true }, "auth.mtls": { allowedSubjectCns: ["rw-consumer"], allowedIssuers: ["CN=apim realworld CA"] } },
        },
        { "idempotency-key": "rw-edge-mtls-1" },
      );
      const opId = op.operationId ?? op.id!;
      const done = await waitFor("the publish operation to complete", async () => {
        const o = await publisher.get<{ state: string; resourceId?: string; error?: string }>(`/api/operations/${opId}`);
        if (o.state === "failed") throw new Error(`operation failed: ${o.error}`);
        return o.state === "complete" && o;
      }, { timeoutMs: 180_000, intervalMs: 1000 });
      api = { index: -1, id: done.resourceId ?? op.resourceId ?? "", name: "rw-edge-mtls", profile: "edge-mtls", kind: "rest", basePath: "/it/solution/rw-edge-mtls/v1", operations: 1, released: { dev: 1 }, gone: true };
      state.apis.push(api);
      saveState(state);
    }
    // The publish API attaches a subscription key by default, so the caller holds both, as a real
    // consumer would: a key from a subscription, and the client certificate the route asks for.
    if (!api.productId) {
      // Idempotent across reruns: a run that stopped after creating the product left it behind.
      const created = await publisher.request("POST", "/api/products", { name: "rw-edge-mtls", applicationId: PUBLISHER_APP, resourceIds: [api.id] });
      const product = created.status === 409
        ? (await publisher.get<{ items: Array<{ id: string; name: string }> }>("/api/products?limit=200")).items.find((p) => p.name === "rw-edge-mtls")!
        : (created.body as { id: string });
      expect(product?.id, `POST /api/products → ${created.status} ${created.text.slice(0, 160)}`);
      api.productId = product.id;
      state.products.push({ id: product.id, name: "rw-edge-mtls", apis: [api.id] });
      saveState(state);
    }
    if (!state.keys[api.productId]?.dev) {
      const consumer = await person(state, "rw-consumer");
      state.keys[api.productId] = { ...state.keys[api.productId], dev: await subscribeOne(publisher, consumer, api.productId, "dev") };
      saveState(state);
    }
    const key = { [KEY_HEADER]: state.keys[api.productId]!.dev!.primaryKey };
    const url = `${EDGE}${api.basePath}/fast`;
    const pem = (name: string) => ({ cert: readFileSync(`${PKI}/${name}.pem`, "utf8"), key: readFileSync(`${PKI}/${name}.key`, "utf8"), headers: key });
    const allowed = await waitFor("the edge to serve the mTLS API", async () => {
      const r = await tlsFetch(url, pem("consumer-client"));
      return r.status === 200 && r;
    }, { timeoutMs: 60_000 });
    const stranger = await tlsFetch(url, pem("stranger-client"));
    const none = await tlsFetch(url, { headers: key });
    const managed = await tlsFetch(`${GATEWAY}${api.basePath}/fast`, { headers: key });
    expect(stranger.status === 403 || stranger.status === 401, `a disallowed subject → ${stranger.status}`);
    expect(none.status === 401 || none.status === 403, `no client certificate → ${none.status}`);
    expect(managed.status === 404, `published only on edge, but the managed gateway answered ${managed.status}`);
    return `rw-consumer → ${allowed.status}, rw-stranger → ${stranger.status}, no cert → ${none.status}, managed gateway → ${managed.status}`;
  });

  const failed = checks.filter((c) => !c.ok);
  // Beside the state file: inside the harness container that is the mounted state directory.
  writeFileSync(process.env.RW_GW_REPORT ?? `${dirname(STATE_FILE)}/rw-gw-report.json`, JSON.stringify(checks, null, 1));
  console.log(`\n[gw] ${checks.length - failed.length}/${checks.length} checks passed`);
  void ApiError;
  void ({} as Client);
  if (failed.length) process.exitCode = 1;
}

/**
 * The edge gateway's key exchange, set as an administrator sets it: a gateway-scope override of the
 * `tlsKeyExchange` setting, or `inherit` to clear it. Returns once edge-1 reports the policy on its
 * own `/healthz`, so `tls-check.sh` never tests a listener that has not yet taken the change.
 */
async function keyExchange(policy: string) {
  const root = await admin();
  const settings = await root.get<{ gateways: Array<{ id: string; environment: string; name: string }> }>("/api/gateway-settings");
  const edge = settings.gateways.find((g) => g.environment === "dev" && g.name === "edge");
  if (!edge) throw new Error("no dev/edge gateway; run provision");
  const t0 = Date.now();
  await root.patch("/api/gateway-settings", {
    scope: "gateway",
    scopeId: edge.id,
    values: { tlsKeyExchange: policy === "inherit" ? null : policy },
  });
  const want = policy === "inherit" ? "hybrid-preferred" : policy;
  // Converged the way Health Status says so: edge-1 reports the digest of its gateway's current
  // document, which carries the setting. Read from the control plane rather than over TLS from the
  // edge, which under hybrid-only would depend on this client offering ML-KEM.
  await waitFor(`edge-1 on ${want}`, async () => {
    const health = await root.get<{
      gateways: Array<{ name: string; configDigest: string }>;
      instances: Array<{ name: string; configDigest: string | null; revoked: boolean }>;
    }>("/api/targets/dev/health");
    const current = health.gateways.find((g) => g.name === "edge")?.configDigest;
    const replica = health.instances.find((i) => i.name === "edge-1" && !i.revoked);
    return Boolean(current) && replica?.configDigest === current;
  }, { timeoutMs: 60_000 });
  console.log(`[kx] edge-1 on ${want} ${Date.now() - t0} ms after the write, without a restart`);
}

if (import.meta.main) {
  const phase = process.argv[2];
  if (phase === "provision") await provision();
  else if (phase === "verify") await verify();
  else if (phase === "kx") await keyExchange(process.argv[3] ?? "");
  else throw new Error("usage: gw.ts provision|verify|kx <hybrid-preferred|hybrid-only|classical|inherit>");
}
