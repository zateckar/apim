/**
 * Makes a control plane match a plan, through the management API and as an administrator, so every rule
 * the portal enforces is enforced here too.
 *
 * It keeps no record of its own runs. Each object is looked up by what identifies it (an application by
 * id, an API by owner, name and version, a product by name) and is left alone when it already matches.
 * A run that stopped half way is therefore finished by running it again, and a run without `write` says
 * what is missing, which is also how `verify` asks whether everything arrived.
 */
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { canonicalJson } from "../shared/canonical.ts";
import { sameEffect } from "../shared/policy-resolve.ts";
import { pool } from "./azure.ts";
import type { Secrets, Snapshot } from "./export.ts";
import { type ApiPlan, certificateName, type Plan } from "./plan.ts";

export interface Endpoint {
  url: string;
  /** The Origin the control plane expects on a write, when requests go somewhere else than PUBLIC_URL. */
  publicUrl?: string;
  user: string;
  /** Absent signs in through the development bypass, which only a local stack has. */
  password?: string;
}

export class Portal {
  private cookie = "";
  constructor(private readonly endpoint: Endpoint) {}

  static async signIn(endpoint: Endpoint): Promise<Portal> {
    const portal = new Portal(endpoint);
    await portal.login();
    const me = await portal.call("GET", "/api/me");
    if (!(me.isAdmin ?? me.user?.isAdmin)) throw new Error(`${endpoint.user} is not an administrator`);
    return portal;
  }

  private async login() {
    const { user, password } = this.endpoint;
    const reply = password === undefined
      ? await this.send("POST", "/api/auth/dev-login", { userId: user })
      : await this.send("POST", "/api/auth/login", { username: user, password });
    if (!reply.ok) throw new Error(`signing in as ${user}: ${reply.status} ${(await reply.text()).slice(0, 300)}`);
    this.cookie = reply.headers.get("set-cookie")?.split(";")[0] ?? "";
  }

  private send(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
    return fetch(`${this.endpoint.url}${path}`, {
      method,
      headers: {
        origin: this.endpoint.publicUrl ?? this.endpoint.url,
        ...(this.cookie ? { cookie: this.cookie } : {}),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.timeout(180_000),
    });
  }

  async call<T = any>(method: string, path: string, body?: unknown, headers?: Record<string, string>): Promise<T> {
    let reply = await this.send(method, path, body, headers);
    if (reply.status === 401) {
      await this.login();
      reply = await this.send(method, path, body, headers);
    }
    // The control plane says 503 while it rebuilds what a gateway is to run. Only what can be sent twice is.
    const repeatable = method === "GET" || headers?.["idempotency-key"] !== undefined;
    for (let attempt = 1; reply.status === 503 && repeatable && attempt <= 5; attempt++) {
      await reply.body?.cancel();
      await Bun.sleep(300 * attempt);
      reply = await this.send(method, path, body, headers);
    }
    const text = await reply.text();
    if (!reply.ok) {
      let detail = text;
      try {
        detail = JSON.parse(text).detail ?? text;
      } catch {}
      throw new Error(`${method} ${path.split("?")[0]}: ${reply.status} ${detail.slice(0, 600)}`);
    }
    return (text ? JSON.parse(text) : null) as T;
  }

  async all<T = any>(path: string): Promise<T[]> {
    const items: T[] = [];
    let cursor: string | null = null;
    do {
      const page: any = await this.call("GET", `${path}${path.includes("?") ? "&" : "?"}limit=200${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
      items.push(...page.items);
      cursor = page.nextCursor ?? null;
    } while (cursor);
    return items;
  }
}

export interface ApplyOptions {
  /** Without it nothing is changed and the result says what would be. */
  write: boolean;
  snapshot: Snapshot;
  secrets: Secrets | null;
  /** `<name>.crt`, `<name>.key` and, when there is one, `<name>.chain.crt`, by `certificateName`. */
  certificates?: string;
  /** For a rehearsal: every API calls this address instead of its own backend. */
  fakeBackend?: string;
  /** Sends every secret again, for the ones that changed since they were first carried over. */
  refreshSecrets?: boolean;
  waitMs?: number;
  log?: (line: string) => void;
}

export interface ApplyResult {
  created: string[];
  updated: string[];
  unchanged: number;
  failed: string[];
}

export async function apply(portal: Portal, plan: Plan, options: ApplyOptions): Promise<ApplyResult> {
  const { write, snapshot, secrets } = options;
  const log = options.log ?? (() => {});
  const environment = plan.environment;
  const result: ApplyResult = { created: [], updated: [], unchanged: 0, failed: [] };
  const change = async (kind: "created" | "updated", what: string, work: () => Promise<unknown>): Promise<boolean> => {
    try {
      if (write) await work();
      result[kind].push(what);
      return true;
    } catch (err) {
      result.failed.push(`${what}: ${(err as Error).message}`);
      return false;
    }
  };
  const until = async (what: string, check: () => Promise<boolean>) => {
    const deadline = Date.now() + (options.waitMs ?? 120_000);
    while (!(await check())) {
      if (Date.now() > deadline) throw new Error(`${what}: not finished in time. Is a gateway of ${environment} running?`);
      await Bun.sleep(500);
    }
  };

  // -------------------------------------------------------------------- what has to be there first
  const apis = plan.apis.filter((api) => api.ready);
  const credentials = await portal.call("GET", `/api/credentials?environment=${environment}`);
  const missing: string[] = [];
  const gateways = new Set((await portal.call("GET", "/api/gateways")).items?.filter((item: any) => item.environment === environment).map((item: any) => item.name));
  for (const name of new Set(apis.flatMap((api) => api.gateways))) if (!gateways.has(name)) missing.push(`the gateway ${name} in ${environment}`);
  for (const api of apis) {
    const issuer = (api.policy["auth.jwt"] as { issuerRef?: string } | undefined)?.issuerRef;
    if (issuer && !credentials.registered.issuers.includes(issuer)) missing.push(`the issuer ${issuer} in INTEGRATIONS_FILE`);
  }
  const keyRules = (await portal.call("GET", `/api/policy/global?environment=${environment}`)).rules.filter((rule: any) => rule.unit === "auth.subscriptionKey" && rule.enabled);
  if (keyRules.length !== 1) missing.push(`one global rule for the subscription key in ${environment} (there are ${keyRules.length})`);
  if (missing.length) throw new Error(`the control plane is missing:\n  ${[...new Set(missing)].join("\n  ")}`);
  const keyRule = keyRules[0];

  // -------------------------------------------------------------------- applications
  const applications = new Map<string, string>((await portal.call("GET", "/api/applications")).items.map((item: any) => [item.id, item.name.toLowerCase()]));
  const unusable = new Set<string>();
  const wanted = new Set([...apis, ...plan.subscriptions.filter((item) => item.ready)].map((item) => item.applicationId));
  for (const { id, name } of plan.applications) {
    if (!wanted.has(id)) continue;
    const namesake = [...applications].find(([other, called]) => other !== id && called === name.toLowerCase())?.[0];
    if (applications.has(id)) result.unchanged++;
    else if (namesake) {
      // Perhaps the same application and perhaps not, and joining two would hand one the other's APIs.
      result.failed.push(`application ${id}: ${namesake} is already called ${name}. If they are one, say "applications": { "${id}": { "id": "${namesake}" } }`);
      unusable.add(id);
    }
    else if (!(await change("created", `application ${id}`, () => portal.call("POST", "/api/applications", { id, name })))) unusable.add(id);
  }
  log(`applications done`);

  // -------------------------------------------------------------------- secrets and certificates
  const resolve = (text: string) =>
    text.replace(/\{\{([^{}]+)\}\}/g, (_, name: string) => {
      const value = secrets?.namedValues[name.trim()];
      if (value === undefined) throw new Error(`the secret named value ${name} was not exported; run export with --secrets`);
      return value;
    });
  const held = new Map<string, any>(credentials.items.map((item: any) => [item.ref, item]));
  const certificates = new Map<string, any>((await portal.call("GET", `/api/certificates?environment=${environment}`)).items.map((item: any) => [`${item.applicationId}/${item.name}`, item]));
  const blocked = new Set<string>();
  for (const api of apis) {
    if (unusable.has(api.applicationId)) blocked.add(api.source);
    for (const need of api.credentials) {
      const ref = `app:${api.applicationId}:${need.name}`;
      const existing = held.get(ref);
      const body = { environment, applicationId: api.applicationId, name: need.name, kind: need.kind, ...(need.principal ? { principal: need.principal } : {}) };
      if (existing && !options.refreshSecrets) {
        result.unchanged++;
        continue;
      }
      held.set(ref, existing ?? {});
      const done = existing?.id
        ? await change("updated", `credential ${ref}`, () => portal.call("POST", `/api/credentials/${existing.id}/rotate`, { secret: resolve(need.secret), ...(need.principal ? { principal: need.principal } : {}) }))
        : await change("created", `credential ${ref}`, async () => portal.call("POST", "/api/credentials", { ...body, secret: resolve(need.secret), note: "Migrated from Azure API Management" }));
      if (!done) blocked.add(api.source);
    }
    if (api.certificate && !options.fakeBackend) {
      const name = certificateName(api.certificate);
      const at = `${api.applicationId}/${name}`;
      if (certificates.has(at)) continue;
      const file = (suffix: string) => join(options.certificates ?? "", `${name}${suffix}`);
      const done = await change("created", `certificate ${at}`, async () => {
        if (!options.certificates || !existsSync(file(".crt")) || !existsSync(file(".key"))) throw new Error(`put ${name}.crt and ${name}.key in the certificates directory`);
        const made = await portal.call("POST", "/api/certificates", {
          environment,
          applicationId: api.applicationId,
          name,
          certPem: readFileSync(file(".crt"), "utf8"),
          keyPem: readFileSync(file(".key"), "utf8"),
          ...(existsSync(file(".chain.crt")) ? { chainPem: readFileSync(file(".chain.crt"), "utf8") } : {}),
        });
        certificates.set(at, made);
      });
      if (done && !write) certificates.set(at, { id: "(new)" });
      if (!done) blocked.add(api.source);
    }
  }

  // -------------------------------------------------------------------- APIs
  const sources = new Map(snapshot.apis.map((api) => [api.id, api]));
  const existing = new Map<string, any>((await portal.all("/api/resources")).map((item) => [`${item.applicationId}/${item.name}/${item.apiVersion}`, item]));
  const resources = new Map<string, string>();
  const publish = async (api: ApiPlan) => {
    const what = `API ${api.source}`;
    if (blocked.has(api.source)) return void result.failed.push(`${what}: something it needs failed`);
    const backend = {
      ...(options.fakeBackend ? { pool: [{ url: options.fakeBackend }], rule: "failover" } : api.backend!),
      ...(api.certificate && !options.fakeBackend ? { clientCertRef: certificates.get(`${api.applicationId}/${certificateName(api.certificate)}`)?.id } : {}),
    };
    const spec = sources.get(api.source)!.definition!;
    const body: Record<string, unknown> = {
      description: api.description,
      docsUrl: api.docsUrl ?? "",
      domain: api.domain,
      subdomain: api.subdomain,
      basePath: api.basePath,
      host: "*",
      gateways: api.gateways,
      policy: api.policy,
      ...backend,
    };
    const run = async (path: string, extra: Record<string, unknown>, headers: Record<string, string> = {}) => {
      const operation = await portal.call("POST", path, { ...body, ...extra }, { "idempotency-key": `migration:${randomUUID()}`, ...headers });
      resources.set(api.source, operation.resourceId);
      await until(what, async () => {
        const now = await portal.call("GET", `/api/operations/${operation.id}`);
        if (["blocked", "superseded"].includes(now.state)) throw new Error(`the operation is ${now.state}: ${now.error ?? ""}`);
        return now.state === "complete";
      });
    };

    const found = existing.get(`${api.applicationId}/${api.name}/${api.apiVersion}`);
    if (!found) {
      const made = await change("created", what, () =>
        run("/api/publish", { applicationId: api.applicationId, name: api.name, kind: api.kind, apiVersion: api.apiVersion, productName: api.productName, spec }));
      if (!made) return;
    } else {
      resources.set(api.source, found.id);
      let editor: any;
      try {
        editor = await portal.call("GET", `/api/resources/${found.id}/editor?environment=${environment}`);
      } catch (err) {
        return void result.failed.push(`${what}: ${(err as Error).message}`);
      }
      const now = editor.settings;
      if (!now) return void result.failed.push(`${what}: ${api.applicationId}/${api.name} ${api.apiVersion} exists here and is not in ${environment}`);
      const newSpec = editor.definition !== spec;
      const differs = [
        newSpec && "definition",
        now.basePath !== api.basePath && "address",
        canonicalJson(now.gateways) !== canonicalJson(api.gateways) && "gateways",
        canonicalJson(plainBackend(now.backend)) !== canonicalJson(plainBackend(backend)) && "backend",
        !samePolicy(now.policy, api.policy) && "policy",
        (editor.resource.description ?? "") !== api.description && "description",
        (editor.resource.docsUrl ?? null) !== api.docsUrl && "documentation link",
      ].filter(Boolean);
      if (differs.length === 0) result.unchanged++;
      else if (!(await change("updated", `${what} (${differs.join(", ")})`, () =>
        run(`/api/resources/${found.id}/configure`, { environment, clientCertRef: null, ...body, ...(newSpec ? { spec } : {}) }, { "if-match": editor.resource.etag })))) return;
    }

    // How its callers present a key: the environment's rule, unless APIM asked for something else.
    const id = resources.get(api.source);
    const exception = id && keyRule.exceptions.find((entry: any) => entry.resourceId === id);
    const value = api.keyHeader && { in: "header", name: api.keyHeader };
    const matches = value && sameEffect(keyRule.unit, keyRule.value, value);
    const at = `/api/policy/global/rules/${keyRule.id}/exceptions/${id}`;
    if (matches ? !exception : exception && (value ? exception.kind === "value" && sameEffect(keyRule.unit, exception.value, value) : exception.kind === "off")) return;
    await change(exception ? "updated" : "created", `key rule for ${what}`, () =>
      matches
        ? portal.call("DELETE", `${at}?confirm=1`)
        : portal.call("PUT", at, { ...(value ? { kind: "value", value } : { kind: "off" }), reason: "As it was in Azure API Management", confirm: true }));
  };
  let done = 0;
  await pool(apis, 4, async (api) => {
    await publish(api);
    if (++done % 25 === 0) log(`${done} of ${apis.length} APIs`);
  });
  log(`${apis.length} APIs done`);

  // -------------------------------------------------------------------- products
  const products = new Map<string, any>((await portal.all("/api/products")).map((item) => [item.name, item]));
  const broken = new Set<string>();
  const ready = new Map(apis.map((api) => [api.source, api]));
  const needed = new Set(plan.subscriptions.filter((item) => item.ready).map((item) => item.productName));
  for (const product of [
    ...apis.map((api) => ({ name: api.productName, applicationId: api.applicationId, apis: [api.source] })),
    ...plan.products.filter((item) => needed.has(item.name)),
  ]) {
    const members = product.apis.map((api) => resources.get(api));
    if (write && members.some((id) => !id)) {
      broken.add(product.name);
      continue;
    }
    const found = products.get(product.name);
    const own = ready.has(product.apis[0]!) && ready.get(product.apis[0]!)!.productName === product.name;
    if (!found) {
      // Without `write` an API's own product is part of what creating the API would do.
      if (!write && own && !members[0]) continue;
      if (!(await change("created", `product ${product.name}`, async () => products.set(product.name, await portal.call("POST", "/api/products", { name: product.name, applicationId: product.applicationId, resourceIds: members }))))) broken.add(product.name);
    } else if (found.applicationId !== product.applicationId) {
      result.failed.push(`product ${product.name}: it belongs to ${found.applicationId} here`);
      broken.add(product.name);
    } else {
      const has = found.members.map((member: any) => member.id ?? member).sort();
      if (canonicalJson(has) === canonicalJson([...members].sort())) result.unchanged++;
      else if (!(await change("updated", `product ${product.name}`, () => portal.call("PUT", `/api/products/${found.id}/members`, { resourceIds: members, was: has })))) broken.add(product.name);
    }
  }

  // -------------------------------------------------------------------- subscriptions
  const subscriptions = new Map<string, any>((await portal.call("GET", `/api/subscriptions?environment=${environment}`)).items.map((item: any) => [`${item.applicationId}/${item.productId}`, item]));
  const waiting: Array<{ id: string; what: string }> = [];
  const pending: Array<{ id: string; what: string }> = [];
  for (const item of plan.subscriptions.filter((entry) => entry.ready)) {
    const what = `subscription ${item.source}`;
    const product = products.get(item.productName);
    if (broken.has(item.productName) || unusable.has(item.applicationId)) {
      result.failed.push(`${what}: something it needs failed`);
      continue;
    }
    const found = product && subscriptions.get(`${item.applicationId}/${product.id}`);
    if (found && !["pending", "activating", "active"].includes(found.state)) result.failed.push(`${what}: it exists here and is ${found.state}`);
    else if (found?.state === "active" || (found && !item.approved)) result.unchanged++;
    else if (found) (found.state === "pending" ? pending : waiting).push({ id: found.id, what });
    else {
      await change("created", what, async () => {
        const made = await portal.call("POST", "/api/subscriptions", { productId: product.id, applicationId: item.applicationId, environment, purpose: item.purpose });
        if (made.state === "pending" && item.approved) pending.push({ id: made.id, what });
        else if (made.state !== "pending") waiting.push({ id: made.id, what });
      });
    }
  }
  if (write && pending.length) {
    // Approved in APIM already. The list holds the newest 500 requests, so a large estate takes turns.
    const left = new Map(pending.map((entry) => [entry.id, entry.what]));
    try {
      await until("approvals", async () => {
        const events = (await portal.call("GET", "/api/integration-events?integration=skonet")).items.filter((event: any) => event.state === "awaiting-decision" && left.has(event.subject));
        for (const event of events) {
          const what = left.get(event.subject)!;
          left.delete(event.subject);
          try {
            await portal.call("POST", `/api/integration-events/${event.id}/decision`, { decision: "approved" });
            waiting.push({ id: event.subject, what });
          } catch (err) {
            result.failed.push(`${what}: ${(err as Error).message}`);
          }
        }
        return left.size === 0;
      });
    } catch (err) {
      for (const what of left.values()) result.failed.push(`${what}: ${(err as Error).message}`);
    }
  } else if (!write) result.updated.push(...pending.map((entry) => `${entry.what} (approve)`), ...waiting.map((entry) => `${entry.what} (activate)`));
  if (write && waiting.length) {
    const left = new Map(waiting.map((entry) => [entry.id, entry.what]));
    try {
      await until("subscriptions", async () => {
        for (const item of (await portal.call("GET", `/api/subscriptions?environment=${environment}`)).items) if (item.state === "active") left.delete(item.id);
        return left.size === 0;
      });
    } catch (err) {
      for (const what of left.values()) result.failed.push(`${what}: ${(err as Error).message}`);
    }
  }
  return result;
}

const plainBackend = (backend: any) => ({ pool: backend.pool, rule: backend.rule, clientCertRef: backend.clientCertRef ?? null });

/** A unit a global rule already says word for word is not stored on the API, so its absence is no difference. */
function samePolicy(now: Record<string, unknown>, wanted: Record<string, unknown>): boolean {
  const units = new Set([...Object.keys(now), ...Object.keys(wanted)]);
  return [...units].every((unit) => now[unit] !== undefined && wanted[unit] !== undefined && sameEffect(unit, now[unit], wanted[unit]));
}
