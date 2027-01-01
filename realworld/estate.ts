/**
 * Build the real-world estate through the management API, as its people would.
 *
 *   bun realworld/estate.ts setup      # applications, accounts, trust anchors, certificates, credentials
 *   bun realworld/estate.ts publish    # the APIs in dev, step by step, by the publisher
 *   bun realworld/estate.ts subscribe  # products, and the consumer's subscriptions to each
 *   bun realworld/estate.ts all
 *   bun realworld/estate.ts beside     # begins another estate, RW_STATE and RW_NAMES, with the people and secrets of the one in the file named after it
 *   bun realworld/estate.ts edge       # beside it, the kinds of edge-profiles.ts, for a load with RW_EDGE_RPS; or the one kind named after it
 *
 * Every phase is idempotent against the state file (RW_STATE, default .data/rw-state.json): a run
 * that dies halfway resumes where it stopped instead of publishing the same names into conflicts.
 *
 * The administrator is the deployment's bootstrap account (RW_ADMIN_USER / RW_ADMIN_PASSWORD). The
 * publisher and the consumer are local accounts it creates, which sign in, change the password they
 * were given, and from then on act only through what their application memberships allow — so the
 * one authorization rule is exercised by every call rather than bypassed by an admin session.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { randomBytes, X509Certificate } from "node:crypto";
import { domainPrefix } from "../shared/domains.ts";
import { ApiError, Client, endpointFromEnv, percentile, pool, waitFor } from "./client.ts";
import { EDGE_PLAN } from "./edge-profiles.ts";
import { keyValue, optionsIn } from "./options.ts";
import { serverOf } from "./servers.ts";
import {
  CONSUMER_APP,
  DOMAINS,
  KEY_HEADER,
  operationsFor,
  PROFILES,
  PUBLISHER_APP,
  placed,
  restSpec,
  TOTAL,
  type BuildContext,
  type Kind,
} from "./profiles.ts";

export const STATE_FILE = process.env.RW_STATE ?? ".data/rw-state.json";
/** What every API's name begins with: another estate beside this one, for a second driver, has `rw-h` and a state file of its own. */
const NAMES = process.env.RW_NAMES ?? "rw-";
export const PKI = process.env.RW_PKI ?? ".data/rw-pki";
export const ENVIRONMENTS = (process.env.RW_ENVIRONMENTS ?? "dev,test,prod").split(",");

export interface EstateApi {
  index: number;
  id: string;
  name: string;
  profile: string;
  kind: Kind;
  basePath: string;
  operations: number;
  productId?: string;
  /** Environments it is released in, with the revision. */
  released: Record<string, number>;
  /** The policy options (options.ts) of an API that has some; the churn exchanges those of a `combo`. */
  units?: string[];
  /** Set while a `combo`'s units are being exchanged, and left set when that failed half-way: nothing is known of its answers until the next exchange. */
  unsettled?: boolean;
  /** Set when the churn deleted or retired it: the load driver stops calling it. */
  gone?: boolean;
}

export interface State {
  passwords: Record<string, string>;
  certificates: Record<string, string>;
  credentials: Record<string, string>;
  basicSecret?: string;
  apis: EstateApi[];
  products: Array<{ id: string; name: string; apis: string[] }>;
  /** productId → environment → keys. */
  keys: Record<string, Record<string, { subscriptionId: string; primaryKey: string; secondaryKey: string }>>;
  /** A second consumer's subscriptions, by productId, in dev: what is one's must never reach the other. */
  partner?: Record<string, { subscriptionId: string; primaryKey: string; secondaryKey: string }>;
  timings: Record<string, { n: number; p50: number; p95: number; max: number }>;
  phases: Record<string, number>;
}

export function loadState(): State {
  if (existsSync(STATE_FILE)) return JSON.parse(readFileSync(STATE_FILE, "utf8"));
  return { passwords: {}, certificates: {}, credentials: {}, apis: [], products: [], keys: {}, timings: {}, phases: {} };
}

export function saveState(state: State) {
  writeFileSync(STATE_FILE, JSON.stringify(state, null, 1), { mode: 0o600 });
}

const endpoint = endpointFromEnv();

/**
 * The bootstrap administrator. Its first sign-in must replace the password that came through the
 * environment (auth-local.ts, `ensureBootstrapAdmin`), so the replacement is kept beside the
 * original as `<file>.current` and used from then on.
 */
export async function admin(): Promise<Client> {
  const user = process.env.RW_ADMIN_USER ?? "rwadmin";
  const file = process.env.RW_ADMIN_PASSWORD_FILE ?? ".data/rw-admin-password";
  const current = existsSync(`${file}.current`) ? readFileSync(`${file}.current`, "utf8").trim() : null;
  const password = process.env.RW_ADMIN_PASSWORD ?? current ?? readFileSync(file, "utf8").trim();
  const client = new Client(endpoint, user, password);
  const { mustChange } = await client.login();
  if (mustChange) {
    const chosen = `Rw-${randomBytes(15).toString("base64url")}-A`;
    await client.changePassword(chosen);
    writeFileSync(`${file}.current`, chosen, { mode: 0o600 });
  }
  return client;
}

/** A person's client, signing in with the password the state file remembers for them. */
export async function person(state: State, username: string): Promise<Client> {
  const password = state.passwords[username];
  if (!password) throw new Error(`no password recorded for ${username}; run setup first`);
  return Client.signIn(endpoint, username, password);
}

const conflictOk = async <T>(work: () => Promise<T>): Promise<T | null> => {
  try {
    return await work();
  } catch (err) {
    if (err instanceof ApiError && err.status === 409) return null;
    throw err;
  }
};

// ------------------------------------------------------------------------------------------- setup

const PEOPLE: Array<{ username: string; displayName: string; role: string; applications: string[] }> = [
  { username: "rw-publisher", displayName: "Real-world publisher", role: "member", applications: [PUBLISHER_APP] },
  { username: "rw-partner", displayName: "Real-world second publisher", role: "member", applications: ["rw_partner"] },
  { username: "rw-consumer", displayName: "Real-world consumer", role: "member", applications: [CONSUMER_APP] },
];

async function setup(state: State) {
  const root = await admin();
  for (const [id, name] of [[PUBLISHER_APP, "RW Platform"], ["rw_partner", "RW Partner"], [CONSUMER_APP, "RW Consumer"]] as const) {
    await conflictOk(() => root.post("/api/applications", { id, name }));
  }
  const users = (await root.get<{ items: Array<{ id: string; username: string }> }>("/api/users")).items;
  for (const spec of PEOPLE) {
    let user = users.find((u) => u.username === spec.username);
    if (!user) {
      const initial = `Rw-${randomBytes(9).toString("base64url")}-1`;
      user = await root.post("/api/users", { username: spec.username, displayName: spec.displayName, email: `${spec.username}@rw.example`, role: spec.role, password: initial });
      // The forced change at first sign-in, as the person themselves.
      const self = await Client.signIn(endpoint, spec.username, initial);
      const chosen = `Rw-${randomBytes(12).toString("base64url")}-2`;
      await self.changePassword(chosen);
      state.passwords[spec.username] = chosen;
      saveState(state);
    }
    for (const app of spec.applications) await root.put(`/api/users/${user!.id}/applications/${app}`);
  }

  // The estate's CA, so a gateway verifies the TLS backends with nothing switched off.
  const ca = readFileSync(`${PKI}/ca.pem`, "utf8");
  for (const environment of ENVIRONMENTS) {
    await conflictOk(() => root.post("/api/trust/anchors", { environment, name: "rw-ca", pem: ca }));
  }

  const publisher = await person(state, "rw-publisher");
  const certPem = readFileSync(`${PKI}/backend-client.pem`, "utf8");
  const keyPem = readFileSync(`${PKI}/backend-client.key`, "utf8");
  const existingCerts = (await publisher.get<{ items: Array<{ id: string; name: string; environment: string; applicationId: string }> }>("/api/certificates")).items;
  state.basicSecret ??= `rw-pass-${randomBytes(6).toString("hex")}`;
  for (const environment of ENVIRONMENTS) {
    const existing = existingCerts.find((c) => c.name === "rw-backend-client" && c.environment === environment && c.applicationId === PUBLISHER_APP);
    state.certificates[environment] =
      existing?.id ??
      (await publisher.post<{ id: string }>("/api/certificates", { environment, applicationId: PUBLISHER_APP, name: "rw-backend-client", certPem, keyPem })).id;
    for (const [name, kind, principal, secret] of [
      ["rw-basic", "basic", "rw-user", state.basicSecret],
      ["rw-backend", "secret", null, process.env.RW_BACKEND_KEY ?? "rw-backend-secret"],
    ] as const) {
      const created = await conflictOk(() => publisher.post<{ id: string }>("/api/credentials", { environment, applicationId: PUBLISHER_APP, name, kind, principal, secret }));
      if (created) state.credentials[`${environment}:${name}`] = created.id;
    }
  }
  saveState(state);
  console.log(`[setup] applications, ${PEOPLE.length} accounts, trust anchors, certificates and credentials in ${ENVIRONMENTS.join(", ")}`);
}

// ----------------------------------------------------------------------------------------- publish

/** The estate's plan: which profile, kind, domain and size the i-th API has. Stable across runs. */
export function plan() {
  const out: Array<{ index: number; name: string; profile: (typeof PROFILES)[number]; domain: [string, string | null]; operations: number }> = [];
  let index = 0;
  // Interleaved rather than grouped, so a run cut short still holds every profile.
  const remaining = PROFILES.map((p) => p.count);
  while (out.length < TOTAL) {
    for (let p = 0; p < PROFILES.length; p++) {
      if (remaining[p]! <= 0) continue;
      remaining[p]!--;
      const profile = PROFILES[p]!;
      out.push({
        index,
        name: `${NAMES}${String(index).padStart(4, "0")}-${profile.name}`,
        profile,
        domain: DOMAINS[index % DOMAINS.length]!,
        operations: operationsFor(index, profile.kind),
      });
      index++;
    }
  }
  return out;
}

export function context(state: State, environment: string): BuildContext {
  return { environment, clientCertId: state.certificates[environment] ?? "" };
}

export async function setUnits(client: Client, id: string, environment: string, policy: Record<string, unknown>) {
  for (const [unit, value] of Object.entries(policy)) {
    await client.put(`/api/resources/${id}/policy/units/${encodeURIComponent(unit)}?environment=${environment}`, { value });
  }
}

type StoredUnits = Array<{ unitKey: string; value: unknown }>;
export const unitsAt = async (client: Client, id: string) => (await client.get<{ units: StoredUnits }>(`/api/resources/${id}/policy?environment=dev`)).units;
/** Gives an API exactly this policy in dev, beside its subscription key. What goes, goes first: two sets may each stand, and not one's unit with the other's. */
export async function replaceUnits(client: Client, id: string, policy: Record<string, unknown>) {
  const same = (unit: string, value: unknown) => Bun.deepEquals(policy[unit], value);
  const there = await unitsAt(client, id);
  // The list of what is switched off names units, so it goes before them.
  for (const { unitKey, value } of there.sort((a) => (a.unitKey === "disabled" ? -1 : 0))) {
    if (unitKey !== "auth.subscriptionKey" && !same(unitKey, value)) await client.del(`/api/resources/${id}/policy/units/${encodeURIComponent(unitKey)}?environment=dev`);
  }
  await setUnits(client, id, "dev", Object.fromEntries(Object.entries(policy).filter(([unit, value]) => !there.some((u) => u.unitKey === unit && same(unit, u.value)))));
}

export async function release(client: Client, id: string, revision: number, environment: string) {
  let planId: string | undefined;
  if (environment !== ENVIRONMENTS[0]) {
    const dry = await client.post<{ planId: string; plan: { blockers: unknown[] } }>(`/api/resources/${id}/releases?dryRun=1`, { revision, environment });
    if (dry.plan.blockers.length) throw new Error(`release of ${id} r${revision} to ${environment} blocked: ${JSON.stringify(dry.plan.blockers)}`);
    planId = dry.planId;
  }
  return client.post<{ state: string; releaseId: string }>(`/api/resources/${id}/releases`, { revision, environment, planId });
}

/** By the function that writes it, as APIs of one profile may differ in it; the numbered ones by how large they are. */
const specCache = new Map<unknown, unknown>();

export async function publishOne(client: Client, state: State, item: ReturnType<typeof plan>[number] & { nth?: number }): Promise<EstateApi> {
  const { profile, name, domain, operations } = item;
  const environment = ENVIRONMENTS[0]!;
  const [dom, sub] = domain;
  const resource = await client.post<{ id: string }>("/api/resources", {
    // The source of a generated MCP server is a REST API; the server itself is created by the
    // generation call, not here.
    kind: profile.generateFrom ? "rest" : profile.kind,
    name: profile.generateFrom ? `${name}-src` : name,
    applicationId: PUBLISHER_APP,
    apiVersion: "v1",
    domain: dom,
    ...(sub ? { subdomain: sub } : {}),
  });
  let id = resource.id;
  let revision: { rev: number };
  if (profile.generateFrom) {
    // mcp-from-rest: the resource just created is the REST source; the MCP server is generated from
    // its revision, and it is the server that gets the route, the binding and the release.
    await client.post(`/api/resources/${id}/revisions`, { spec: restSpec("Real-world items REST", 14) });
    const server = await client.post<{ id: string; revision: { rev: number } }>(`/api/resources/${id}/mcp-servers`, {
      name,
      operationIds: profile.generateFrom,
    });
    id = server.id;
    revision = server.revision;
  } else {
    const cacheKey = operations || !profile.definition ? `${profile.kind}:${operations}:${profile.definition ? profile.name : "rest"}` : profile.definition;
    let definition = specCache.get(cacheKey) as Record<string, unknown> | undefined;
    if (!definition) {
      definition = profile.definition ? profile.definition(operations) : { spec: restSpec("Real-world enterprise REST", operations) };
      specCache.set(cacheKey, definition);
    }
    revision = await client.post<{ rev: number }>(`/api/resources/${id}/revisions`, definition);
  }
  const basePath = `${domainPrefix(dom, sub)}/${name}/v1`;
  await client.put(`/api/resources/${id}/routes`, { environment, host: "*", basePath });
  const ctx = context(state, environment);
  await client.put(`/api/resources/${id}/binding`, { environment, ...placed(name, profile, profile.binding(ctx, item.nth)) });
  await setUnits(client, id, environment, { "auth.subscriptionKey": { in: "header", name: KEY_HEADER }, ...profile.policy(ctx, item.nth) });
  await release(client, id, revision.rev, environment);
  return {
    index: item.index, id, name, profile: profile.name, kind: profile.kind, basePath, operations, released: { [environment]: revision.rev },
    ...(profile.options ? { units: profile.options(item.nth ?? 0) } : {}),
  };
}

async function publish(state: State) {
  const publisher = await person(state, "rw-publisher");
  const done = new Set(state.apis.map((a) => a.name));
  const features = (process.env.RW_FEATURES ?? "").split(",");
  const todo = plan()
    .filter((item) => !done.has(item.name) && (!item.profile.feature || features.includes(item.profile.feature)))
    .slice(0, Number(process.env.RW_COUNT ?? TOTAL));
  const started = Date.now();
  let completed = 0;
  const failures: string[] = [];
  await pool(todo, Number(process.env.RW_WORKERS ?? 6), async (item) => {
    try {
      state.apis.push(await publishOne(publisher, state, item));
    } catch (err) {
      failures.push(`${item.name}: ${(err as Error).message}`);
    }
    if (++completed % 50 === 0 || completed === todo.length) {
      saveState(state);
      const rate = completed / ((Date.now() - started) / 1000);
      console.log(`[publish] ${state.apis.length}/${TOTAL} (${rate.toFixed(2)} APIs/s, ${failures.length} failed)`);
    }
  });
  state.apis.sort((a, b) => a.index - b.index);
  state.phases.publishSec = Math.round((Date.now() - started) / 1000);
  record(state, publisher);
  saveState(state);
  if (failures.length) console.log(`[publish] failures (${failures.length}):\n  ${failures.slice(0, 40).join("\n  ")}`);
}

// --------------------------------------------------------------------------------------- subscribe

async function subscribe(state: State, environment = ENVIRONMENTS[0]!) {
  const publisher = await person(state, "rw-publisher");
  const consumer = await person(state, "rw-consumer");
  // Products of up to 25 APIs, each within one profile, so a subscription's key opens a coherent set.
  const unbundled = state.apis.filter((a) => !a.productId && !a.gone);
  const byProfile = new Map<string, EstateApi[]>();
  for (const api of unbundled) byProfile.set(api.profile, [...(byProfile.get(api.profile) ?? []), api]);
  for (const [profile, apis] of byProfile) {
    for (let i = 0; i < apis.length; i += 25) {
      const chunk = apis.slice(i, i + 25);
      const name = `${NAMES}${profile}-${state.products.length}`;
      const product = await publisher.post<{ id: string }>("/api/products", { name, applicationId: PUBLISHER_APP, resourceIds: chunk.map((a) => a.id) });
      state.products.push({ id: product.id, name, apis: chunk.map((a) => a.id) });
      for (const api of chunk) api.productId = product.id;
    }
  }
  saveState(state);
  const started = Date.now();
  await pool(state.products, 4, async (product) => {
    if (state.keys[product.id]?.[environment]) return;
    state.keys[product.id] = { ...state.keys[product.id], [environment]: await subscribeOne(publisher, consumer, product.id, environment) };
  });
  state.phases[`subscribe-${environment}Sec`] = Math.round((Date.now() - started) / 1000);
  record(state, publisher, consumer);
  saveState(state);
  console.log(`[subscribe] ${state.products.length} products, subscribed in ${environment}`);
}

export async function subscribeOne(publisher: Client, consumer: Client, productId: string, environment: string, application = CONSUMER_APP) {
  const mine = async () => (await consumer.get<{ items: Array<{ id: string; state: string }> }>(`/api/subscriptions?product=${productId}&application=${application}&environment=${environment}`)).items;
  // A run that died while it waited left its request behind.
  const subscription = (await conflictOk(() => consumer.post<{ id: string; state: string }>("/api/subscriptions", {
    productId,
    applicationId: application,
    environment,
    purpose: "Real-world estate consumer",
  }))) ?? (await mine()).find((s) => ["pending", "approved", "active", "applying", "waiting-for-gateways"].includes(s.state));
  if (!subscription) throw new Error(`no subscription to ${productId} in ${environment}, and none can be requested`);
  if (subscription.state === "pending") {
    const event = await waitFor("the subscription's approval request", async () => {
      const events = await publisher.get<{ items: Array<{ id: string; integration: string; subject: string; state: string }> }>("/api/integration-events");
      return events.items.find((e) => e.integration === "skonet" && e.subject === subscription.id && e.state === "awaiting-decision");
    });
    await publisher.post(`/api/integration-events/${event.id}/decision`, { decision: "approved" });
  }
  await waitFor("the subscription to become active", async () => {
    return (await mine()).find((s) => s.id === subscription.id)?.state === "active";
  }, { timeoutMs: 120_000 });
  const keys = await consumer.post<{ primaryKey: string; secondaryKey: string }>(`/api/subscriptions/${subscription.id}/reveal`);
  return { subscriptionId: subscription.id, ...keys };
}

type Exception = { id: string; resourceId: string; environment: string; live: boolean; expiresInDays: number };
export const exceptionsOf = async (root: Client, id: string) => (await root.get<{ items: Exception[] }>("/api/trust/exceptions")).items.filter((e) => e.resourceId === id && e.environment === "dev" && e.live);
/** What is relaxed for an API in front of one of servers.ts, where anything is. */
export function relaxed(api: EstateApi): { mode: string; pinThumbprint?: string } | undefined {
  const wanted = ["server", "exception"].includes(api.profile) ? serverOf(api.units?.[0])?.except : undefined;
  return wanted && { mode: wanted.mode, ...(wanted.cert ? { pinThumbprint: new X509Certificate(readFileSync(`${PKI}/servers/${wanted.cert}.pem`)).fingerprint256 } : {}) };
}
/** Gives an API in front of one of servers.ts the exception from verifying its backend that it is there to show, or a new one where the last ends within `days`. */
export async function except(root: Client, api: EstateApi, days = 15) {
  const wanted = relaxed(api);
  if (!wanted) return;
  const there = await exceptionsOf(root, api.id);
  if (there.some((e) => e.expiresInDays > days)) return;
  await root.post("/api/trust/exceptions", { resourceId: api.id, environment: "dev", ...wanted, reason: "the soak shows what an exception lets through", days: 30 });
  for (const { id } of there) await root.del(`/api/trust/exceptions/${id}`);
}

/** The APIs the edge cases and the wider steady load need, beside the numbered 1310; one that is there gets its policy again. */
async function edge(state: State, only = process.argv[3]) {
  const items = EDGE_PLAN.filter((item) => !only || item.profile.name === only);
  const publisher = await person(state, "rw-publisher");
  const root = await admin();
  const { rules } = await root.get<{ rules: Array<{ id: string; unit: string; exceptions: Array<{ resourceId: string; value?: unknown }> }> }>("/api/policy/global?environment=dev");
  const keyRule = rules.find((rule) => rule.unit === "auth.subscriptionKey");
  /** Where the key is, is the administrator's to say, so another place takes an exception from the rule for all. */
  const placeKey = async (api: EstateApi) => {
    // Its option is the name of a server (servers.ts), which says nothing of the key.
    if (serverOf(api.units?.[0])) return except(root, api);
    const value = keyValue(api.units ?? []);
    if (!value || (value as { name: string; forwardCredentials?: boolean }).name === KEY_HEADER && !(value as { forwardCredentials?: boolean }).forwardCredentials) return;
    if (!keyRule) throw new Error("no rule for every API says where the subscription key is");
    if (keyRule.exceptions.some((e) => e.resourceId === api.id && Bun.deepEquals(e.value, value))) return;
    await root.put(`/api/policy/global/rules/${keyRule.id}/exceptions/${api.id}?environment=dev`, { kind: "value", value, reason: "the soak tries every place a key can be in", confirm: true });
  };
  const failures: string[] = [];
  await pool(items, 4, async (item) => {
    try {
      const there = state.apis.find((a) => a.name === item.name);
      if (there?.gone) return;
      // The churn draws the options of a `combo`, so those are its own as long as this knows them all.
      if (there && item.profile.name === "combo" && optionsIn(await unitsAt(publisher, there.id))) return;
      if (there) {
        const ctx = context(state, "dev");
        await replaceUnits(publisher, there.id, item.profile.policy(ctx, item.nth));
        if (item.profile.options) { there.units = item.profile.options(item.nth); delete there.unsettled; await publisher.put(`/api/resources/${there.id}/binding`, { environment: "dev", ...placed(there.name, item.profile, item.profile.binding(ctx, item.nth)) }); await placeKey(there); }
        return;
      }
      const api = await publishOne(publisher, state, item);
      state.apis.push(api);
      await placeKey(api);
      saveState(state);
    } catch (err) {
      failures.push(`${item.name}: ${(err as Error).message}`);
    }
  });
  await subscribe(state);
  const partner = await person(state, "rw-partner");
  state.partner ??= {};
  for (const api of state.apis.filter((a) => a.profile === "cache" && !a.gone)) {
    state.partner[api.productId!] ??= await subscribeOne(publisher, partner, api.productId!, "dev", "rw_partner");
  }
  saveState(state);
  console.log(`[edge] ${items.length - failures.length} of ${items.length} APIs${failures.length ? `; failed:\n  ${failures.join("\n  ")}` : ""}`);
  if (failures.length) process.exitCode = 1;
}

/** Every API's backends where `placed` has them, in dev: once, after RW_ORIGIN_PEERS or the rule has changed. Nothing of the state is written, so the driver may run. */
async function backends(state: State) {
  const publisher = await person(state, "rw-publisher");
  const ctx = context(state, "dev");
  const counts: Record<string, number> = {}, failures: string[] = [];
  await pool(state.apis.filter((a) => !a.gone && a.released.dev), 4, async (api) => {
    const item = EDGE_PLAN.find((i) => i.name === api.name);
    const profile = item?.profile ?? PROFILES.find((p) => p.name === api.profile);
    if (!profile) return;
    try {
      const binding = placed(api.name, profile, profile.binding(ctx, item?.nth));
      await publisher.put(`/api/resources/${api.id}/binding`, { environment: "dev", ...binding });
      const { urls = [], pool: members = [] } = binding as { urls?: string[]; pool?: Array<{ url: string }> };
      for (const url of [...urls, ...members.map((m) => m.url)]) { const { hostname } = new URL(url); counts[hostname] = (counts[hostname] ?? 0) + 1; }
    } catch (err) {
      failures.push(`${api.name}: ${(err as Error).message}`);
    }
  });
  console.log(`[backends] ${JSON.stringify(counts)}${failures.length ? `; failed:\n  ${failures.join("\n  ")}` : ""}`);
  if (failures.length) process.exitCode = 1;
}

/** Wait until every live replica of the environment serves the digest the control plane built. */
export async function converged(client: Client, environment: string, timeoutMs = 600_000) {
  const started = Date.now();
  const health = await waitFor(`${environment} to converge`, async () => {
    const h = await client.get<{ inSync?: boolean; configDigest: string; instances?: Array<{ configDigest?: string; stale?: boolean; revoked?: boolean }> }>(`/api/targets/${environment}/health`);
    // `inSync` asks each replica about its own gateway's document. Comparing every replica with the
    // environment-wide digest, as this did, can never succeed once one gateway (the edge) carries a
    // route the others do not.
    return h.inSync === true && h;
  }, { timeoutMs, intervalMs: 1000 });
  return { ms: Date.now() - started, digest: health.configDigest };
}

function record(state: State, ...clients: Client[]) {
  for (const client of clients) {
    for (const [shape, values] of client.timings) {
      const prior = state.timings[shape];
      const n = (prior?.n ?? 0) + values.length;
      state.timings[shape] = { n, p50: Math.round(percentile(values, 50)), p95: Math.round(percentile(values, 95)), max: Math.round(Math.max(...values, prior?.max ?? 0)) };
    }
    client.timings.clear();
  }
}

if (import.meta.main) {
  const phase = process.argv[2] ?? "all";
  const state = loadState();
  if (phase === "beside") {
    const { passwords, certificates, credentials, basicSecret } = JSON.parse(readFileSync(process.argv[3]!, "utf8")) as State;
    Object.assign(state, { passwords, certificates, credentials, basicSecret });
    saveState(state);
  }
  if (phase === "setup" || phase === "all") await setup(state);
  if (phase === "publish" || phase === "all") await publish(state);
  if (phase === "subscribe" || phase === "all") await subscribe(state);
  if (phase === "edge") await edge(state);
  if (phase === "backends") await backends(state);
  if (phase === "converge" || phase === "all") {
    const root = await admin();
    console.log(`[converge] dev`, await converged(root, "dev"));
  }
  const slow = Object.entries(state.timings).sort((a, b) => b[1].p95 - a[1].p95).slice(0, 12);
  console.log("[timings] slowest management calls by p95 (ms):");
  for (const [shape, t] of slow) console.log(`  ${shape.padEnd(60)} n=${t.n} p50=${t.p50} p95=${t.p95} max=${t.max}`);
}
