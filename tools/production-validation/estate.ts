import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { POLICY_UNITS } from "../../shared/policy.ts";

const control = process.env.APIM_ESTATE_CONTROL_URL ?? "http://127.0.0.1:19081";
const origin = "http://127.0.0.2:19083";
const soapNs = "urn:lab:enterprise";

export type Profile = "plain" | "disabled" | "warning" | "request" | "both" | "headers" | "cache" | "rules" |
  "slow" | "timeout" | "denied" | "bad" | "unavailable" | "failover" | "stream" | "basic" | "jwt" |
  "introspection" | "mtls" | "credentials" | "subscriber" | "transform" | "kafka";

export interface EstateApi {
  path: string;
  kind: "rest" | "soap";
  profile: Profile;
  operations: number;
  definitionBytes: number;
  id: string;
  units: string[];
}

export interface Estate { apis: EstateApi[]; policyCoverage: Record<string, number>; key?: string }

const jsonSchema = {
  type: "object", required: ["id", "title", "rows"], additionalProperties: false,
  properties: { id: { type: "integer" }, title: { type: "string", maxLength: 128 }, rows: {
    type: "array", maxItems: 4096, items: { type: "object", required: ["id", "message"], additionalProperties: false,
      properties: { id: { type: "integer" }, message: { type: "string", minLength: 1, maxLength: 512 } } },
  } },
};

function rest(operations: number, profile: Profile) {
  const content = { "application/json": { schema: { $ref: "#/components/schemas/Issue" } } };
  const ok = { "200": { description: "OK", content } };
  const paths: Record<string, unknown> = profile === "kafka" ? {
    "/topics/{topic}": { post: { operationId: "produce", parameters: [{ name: "topic", in: "path", required: true, schema: { type: "string" } }],
      requestBody: { required: true, content }, responses: ok } },
  } : {
    "/read": { get: { operationId: "read", responses: ok } },
    "/write": { post: { operationId: "write", requestBody: { required: true, content }, responses: ok } },
  };
  if (profile === "stream") {
    paths["/events"] = { get: { operationId: "events", responses: { "200": { description: "SSE" } } } };
    paths["/socket"] = { get: { operationId: "socket", responses: { "101": { description: "WebSocket" } } } };
  }
  const padding = "Contract documentation for a synthetic issue, workspace, attachment, or audit API. ".repeat(4);
  for (let op = Object.keys(paths).length; op < operations; op++) {
    const resource = ["projects", "issues", "spaces", "pages", "attachments", "permissions", "audit"][op % 7];
    paths[`/${resource}/{id}/action-${op}`] = { get: {
      operationId: `action${op}`, description: padding,
      parameters: [{ name: "id", in: "path", required: true, schema: { type: "integer" } }], responses: ok,
    } };
  }
  return { openapi: "3.0.0", info: { title: "Synthetic enterprise REST", version: "1.0" }, paths, components: { schemas: { Issue: jsonSchema } } };
}

export function wsdl(operations: number, readFields: readonly string[] = ["value"]): string {
  const names = ["Read", ...Array.from({ length: operations - 1 }, (_, index) => `Action${index + 1}`)];
  const declarations = (fields: readonly string[]) => fields.map(field => `<xsd:element name="${field}" type="xsd:string"/>`).join("");
  return `<definitions xmlns="http://schemas.xmlsoap.org/wsdl/" xmlns:soap="http://schemas.xmlsoap.org/wsdl/soap/" xmlns:xsd="http://www.w3.org/2001/XMLSchema" xmlns:tns="${soapNs}" targetNamespace="${soapNs}" name="LabService">
  <types><xsd:schema targetNamespace="${soapNs}" elementFormDefault="qualified">${names.map((name) =>
    ["Request", "Response"].map((suffix) => `<xsd:element name="${name}${suffix}"><xsd:complexType><xsd:sequence>${declarations(name === "Read" ? readFields : ["value"])}</xsd:sequence></xsd:complexType></xsd:element>`).join("")).join("")}</xsd:schema></types>
  ${names.map((name) => `<message name="${name}In"><part name="body" element="tns:${name}Request"/></message><message name="${name}Out"><part name="body" element="tns:${name}Response"/></message>`).join("")}
  <portType name="LabPort">${names.map((name) => `<operation name="${name}"><input message="tns:${name}In"/><output message="tns:${name}Out"/></operation>`).join("")}</portType>
  <binding name="LabBinding" type="tns:LabPort"><soap:binding style="document" transport="http://schemas.xmlsoap.org/soap/http"/>${names.map((name) =>
    `<operation name="${name}"><soap:operation soapAction="${soapNs}:${name}" style="document"/><input><soap:body use="literal"/></input><output><soap:body use="literal"/></output></operation>`).join("")}</binding>
  <service name="LabService"><port name="LabPort" binding="tns:LabBinding"><soap:address location="${origin}/soap"/></port></service></definitions>`;
}

function policies(profile: Profile) {
  const common: Record<string, unknown> = { rewrite: { stripBasePath: true } };
  const modes = { request: "blocking", response: "disabled" };
  const disable = { request: "disabled", response: "disabled", downgradeReason: "Controlled measurement of the validation floor" };
  switch (profile) {
    case "plain": return common;
    case "disabled": return { ...common, validate: disable };
    case "warning": return { ...common, validate: { request: "warning", response: "warning", sample: { rate: 1 }, downgradeReason: "Controlled warning-mode performance comparison" } };
    case "request": return { ...common, validate: modes };
    case "both": return { ...common, validate: { request: "blocking", response: "blocking" } };
    case "headers": return { ...common, "headers.request": { set: { "x-fixture": "${request.id}" } }, "headers.response": { set: { "x-lab-policy": "estate" } }, cors: { origins: ["https://client.test"], methods: ["GET", "POST"], maxAgeSec: 60 } };
    case "cache": return { ...common, cache: { ttlSec: 20, varyBySubscription: true, downstream: "private" }, validate: disable };
    case "rules": return { ...common, ipAllow: ["127.0.0.0/8"], preconditions: [{ requireHeader: { name: "x-fixture", equals: "client" }, deny: { status: 403, reason: "fixture header required" } }], errorFormat: { shape: "problem+json" } };
    case "slow": return { ...common, timeoutMs: 155_000, concurrency: { maxInFlight: 4, per: "instance", retryAfterSec: 1 } };
    case "timeout": return { ...common, timeoutMs: 1_000 };
    case "failover": return { ...common, retries: { attempts: 1, on: ["503", "connect"], idempotentOnly: true }, circuitBreaker: { failures: 4, windowSec: 30, openSec: 5, halfOpenProbes: 1 } };
    case "stream": return { ...common, passthrough: { sse: true, websocket: true, streamIdleTimeoutSec: 4, maxConnectionSec: 10 } };
    case "basic": return { ...common, "auth.basic": { credentialRef: "lab-basic", realm: "synthetic" } };
    case "jwt": return { ...common, "auth.jwt": { issuerRef: "lab" } };
    case "introspection": return { ...common, "auth.introspection": { issuerRef: "lab", cacheTtlSec: 60 } };
    case "mtls": return { ...common, "auth.mtls": { allowedSubjectCns: ["synthetic"], allowedIssuers: ["CN=synthetic CA"] } };
    case "credentials": return { ...common, backendAuth: { type: "api-key", credentialRef: "lab-backend", in: "header", name: "x-lab-backend" } };
    case "subscriber": return { ...common, "auth.subscriptionKey": { in: "header", name: "x-api-key" },
      rateLimit: { calls: 5000, periodSec: 60, per: "instance", by: "subscription", scope: "route", emitHeaders: true },
      quota: { calls: 1_000_000, periodSec: 3600, per: "fleet", by: "subscription", scope: "route", emitHeaders: true } };
    case "transform": return { ...common, transform: { request: "none", response: "soap-to-json" } };
    case "kafka": return { kafkaProduce: { clusterId: "synthetic" }, validate: modes };
    default: return common;
  }
}

function backends(kind: EstateApi["kind"], profile: Profile): string[] {
  if (kind === "soap") return [`${origin}/soap`];
  if (profile === "unavailable") return ["http://127.0.0.2:19084/unavailable"];
  if (profile === "failover") return [`${origin}/bad`, `${origin}/fast`];
  if (profile === "timeout") return [`${origin}/slow`];
  if (["slow", "denied", "bad", "credentials", "kafka"].includes(profile)) return [`${origin}/${profile}`];
  return [`${origin}/fast`];
}

export class Control {
  cookie = "";
  async login(userId: string) {
    const res = await this.request("POST", "/api/auth/dev-login", { userId });
    this.cookie = res.headers.get("set-cookie")!.split(";", 1)[0]!;
  }

  async request(method: string, path: string, body?: unknown) {
    const result = await fetch(control + path, { method, signal: AbortSignal.timeout(90_000),
      headers: { origin: control, cookie: this.cookie, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!result.ok) throw new Error(`${method} ${path} ${result.status}: ${(await result.text()).slice(0, 620)}`);
    return result;
  }
}

async function main() {
  const [output, countText = "1000", actionScript] = process.argv.slice(2);
  assert(output, "usage: estate.ts MANIFEST [COUNT] [LAB_SCRIPT]");
  const count = Number(countText);
  assert(Number.isInteger(count) && count >= 32 && count <= 1000);
  const owner = new Control();
  await owner.login("pavel");
  const special: Profile[] = ["slow", "timeout", "denied", "bad", "unavailable", "failover", "stream", "basic", "jwt", "introspection", "mtls", "credentials", "subscriber", "kafka"];
  const restProfiles: Profile[] = ["plain", "disabled", "warning", "request", "both", "headers", "cache", "rules"];
  const soapProfiles: Profile[] = ["disabled", "warning", "request", "both", "transform"];
  const plans = Array.from({ length: count }, (_, index) => {
    const isSoap = index >= special.length && index % 5 === 4;
    const kind: EstateApi["kind"] = isSoap ? "soap" : "rest";
    const profile = special[index] ?? (isSoap ? soapProfiles[Math.floor(index / 5) % soapProfiles.length]! : restProfiles[index % restProfiles.length]!);
    const operations = profile === "kafka" ? 1 : profile === "stream" ? 4 :
      index < special.length ? 2 : index % 20 >= 17 ? (isSoap ? 96 : 240) : index % 3 === 0 ? (isSoap ? 20 : 32) : 2;
    return { kind, profile, operations, name: `estate-${String(index).padStart(4, "0")}-${profile}` };
  });
  const definitions = new Map<string, ReturnType<typeof rest> | string>();
  const apis = new Array<EstateApi>(count);
  const policyCoverage: Record<string, number> = Object.fromEntries(POLICY_UNITS.map((unit) => [unit, 0]));
  let next = 0;
  let completed = 0;
  await Promise.all(Array.from({ length: 6 }, async () => {
    while (next < count) {
      const index = next++;
      const { name, kind, profile, operations } = plans[index]!;
      const key = `${kind}:${operations}:${profile === "kafka" || profile === "stream" ? profile : "generic"}`;
      const spec = definitions.get(key) ?? (kind === "soap" ? wsdl(operations) : rest(operations, profile));
      definitions.set(key, spec);
      const resource = await owner.request("POST", "/api/resources", { kind, name, applicationId: "application_platform", apiVersion: "v1", domain: "IT", subdomain: "Solution" });
      const { id } = await resource.json() as { id: string };
      const base = `/api/resources/${id}`;
      const path = `/it/solution/${name}`;
      await owner.request("POST", base + "/revisions", { spec });
      await owner.request("PUT", base + "/routes", { environment: "dev", host: "*", basePath: path });
      await owner.request("PUT", base + "/binding", { environment: "dev", urls: backends(kind, profile) });
      const units = Object.entries(policies(profile));
      for (const [unit, value] of units) {
        await owner.request("PUT", `${base}/policy/units/${encodeURIComponent(unit)}`, { value });
        policyCoverage[unit] = (policyCoverage[unit] ?? 0) + 1;
      }
      await owner.request("POST", base + "/releases", { revision: 1, environment: "dev" });
      apis[index] = { id, path, kind, profile, operations, definitionBytes: Buffer.byteLength(typeof spec === "string" ? spec : JSON.stringify(spec)), units: units.map(([unit]) => unit) };
      if (++completed % 50 === 0 || completed === count) console.log(`[estate] published ${completed}/${count}`);
    }
  }));
  const manifest: Estate = { apis, policyCoverage };
  writeFileSync(output, JSON.stringify(manifest, null, 2), { mode: 0o600 });
  if (actionScript) {
    const action = Bun.spawn(["bash", actionScript, "gateway-start"], { stdout: "inherit", stderr: "inherit" });
    assert.equal(await action.exited, 0, "gateway-start failed");
  }
}

if (import.meta.main) await main();
