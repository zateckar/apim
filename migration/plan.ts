/**
 * Decides, from a snapshot and the decisions file, what the migration will create. It talks to nothing,
 * so it can be run as often as somebody changes a decision, and `apply` does exactly what it says.
 *
 * The naming rules are the previous portal's (`integration-portal`: catalog.ts, slug.ts,
 * subscriptionId.ts), because that is the only place an owner or a consumer is recorded: APIM itself
 * knows neither.
 */
import { DOMAINS, domainError, domainPrefix, slugify, slugifyPath } from "../shared/domains.ts";
import { normalizeBasePath } from "../shared/routing.ts";
import type { Snapshot, SourceApi, SourceSubscription } from "./export.ts";
import { type CredentialNeed, digest, type Finding, finding, translateApi, type Translation } from "./translate.ts";

export interface Decisions {
  environment: string;
  /** APIM gateway → gateway here. */
  gateways: Record<string, string>;
  /** `openid-config` address (or issuer) → the entry's name in INTEGRATIONS_FILE. */
  issuers: Record<string, string>;
  /** By slug. Adds an application that owns nothing, or gives one its name or another id here. */
  applications: Record<string, { id?: string; name?: string }>;
  /** Finding key → why it is all right. */
  accept: Record<string, string>;
  apis: Record<string, ApiDecision>;
  products: Record<string, { skip?: string; name?: string; owner?: string }>;
  subscriptions: Record<string, { skip?: string; application?: string }>;
}

export interface ApiDecision {
  skip?: string;
  owner?: string;
  name?: string;
  version?: string;
  domain?: string;
  subdomain?: string;
  /** The whole new address. The old one is then forwarded by the ingress. */
  path?: string;
  backendUrl?: string;
  /** A file beside the decisions file with the contract to publish instead of the exported one. */
  definition?: string;
  /** Units to use instead of the translated ones; null takes one out. */
  policy?: Record<string, unknown>;
}

export interface ApiPlan {
  source: string;
  ready: boolean;
  skip?: string;
  applicationId: string;
  name: string;
  kind: "rest" | "soap";
  apiVersion: string;
  productName: string;
  description: string;
  docsUrl: string | null;
  domain: string;
  subdomain: string | null;
  basePath: string;
  oldPath: string;
  gateways: string[];
  backend: Translation["backend"];
  certificate: string | null;
  policy: Record<string, unknown>;
  /** The header its callers send the key in, or null for an API that needs none. */
  keyHeader: string | null;
  credentials: CredentialNeed[];
  findings: Finding[];
}

export interface SubscriptionPlan {
  source: string;
  ready: boolean;
  skip?: string;
  applicationId: string;
  productName: string;
  purpose: string;
  /** False for a request nobody has approved yet, which stays a request. */
  approved: boolean;
  findings: Finding[];
}

export interface Plan {
  source: { service: string; takenAt: string };
  environment: string;
  applications: Array<{ id: string; name: string }>;
  apis: ApiPlan[];
  /** Products `apply` creates itself. An API's own product is created with the API. */
  products: Array<{ name: string; applicationId: string; apis: string[] }>;
  subscriptions: SubscriptionPlan[];
  /** Decisions that match nothing any more, and what the export could not read. */
  notes: string[];
}

const NAME = /^[a-z0-9][a-z0-9-]{1,60}$/;

const FIELDS: Record<string, string[]> = {
  "": ["$comment", "environment", "gateways", "issuers", "applications", "accept", "apis", "products", "subscriptions"],
  apis: ["skip", "owner", "name", "version", "domain", "subdomain", "path", "backendUrl", "definition", "policy"],
  products: ["skip", "name", "owner"],
  subscriptions: ["skip", "application"],
  applications: ["id", "name"],
};

/** A misspelt field would be a decision nobody made, so it is refused. */
export function readDecisions(raw: any): Decisions {
  const unknown = Object.keys(raw).filter((key) => !FIELDS[""]!.includes(key));
  for (const group of ["apis", "products", "subscriptions", "applications"]) {
    for (const [id, entry] of Object.entries(raw[group] ?? {})) {
      unknown.push(...Object.keys(entry as object).filter((key) => !FIELDS[group]!.includes(key)).map((key) => `${group}.${id}.${key}`));
    }
  }
  if (unknown.length) throw new Error(`the decisions file has unknown fields: ${unknown.join(", ")}`);
  const empty = Object.entries((raw.accept ?? {}) as Record<string, unknown>).filter(([, why]) => typeof why !== "string" || why.trim().length < 8);
  if (empty.length) throw new Error(`accept: say why, in at least 8 characters: ${empty.map(([key]) => key).join(", ")}`);
  return { environment: "dev", gateways: {}, issuers: {}, applications: {}, accept: {}, apis: {}, products: {}, subscriptions: {}, ...raw };
}

/** `api-portal-tag-CRM` and `app-CRM` → `CRM`. Null for the tags that do not name an owner. */
export function ownerOfTag(tag: string): string | null {
  if (/^api-portal-(tag-line|subscription)-/i.test(tag)) return null;
  return /^(?:api-portal-tag|app)-(.+)$/i.exec(tag.trim())?.[1] ?? null;
}

function versionOf(api: SourceApi): string | null {
  if (!api.apiVersion) return "v1";
  const number = /^v?([1-9]\d*)(?:\.0+)*$/i.exec(api.apiVersion)?.[1];
  return number ? `v${number}` : null;
}

function familyOf(api: SourceApi, snapshot: Snapshot): string {
  const set = api.versionSet && snapshot.versionSets[api.versionSet];
  if (set) return slugify(set.displayName);
  const environment = /-(?:prod|test|dev|stage|stg|qa|uat)$/i;
  return slugify(api.id.replace(environment, "").replace(/-v\d+(?:[.-]\w+)*$/i, "").replace(environment, ""));
}

/** The longest domain and sub-domain the path starts with, spelt exactly as the taxonomy spells them. */
export function taxonomyOf(path: string): { domain: string; subdomain: string | null } | null {
  const found = DOMAINS.flatMap((domain) => [null, ...domain.subdomains].map((subdomain) => ({ domain: domain.name, subdomain })))
    .filter(({ domain, subdomain }) => path.startsWith(`${domainPrefix(domain, subdomain)}/`))
    .sort((a, b) => domainPrefix(b.domain, b.subdomain).length - domainPrefix(a.domain, a.subdomain).length);
  return found[0] ?? null;
}

/** Who holds a subscription, by the previous portal's own rules, against the applications known here. */
export function consumerOf(item: SourceSubscription, known: ReadonlySet<string>): { slug: string; name: string; certain: boolean } | null {
  for (const raw of [item.displayName, item.id]) {
    const value = raw.replace(/^(?:api-portal-tag|app)-/i, "");
    const head = value.split("_")[0]!;
    for (const candidate of [value, head]) {
      if (known.has(slugify(candidate))) return { slug: slugify(candidate), name: candidate, certain: true };
    }
    const slug = slugify(value);
    const longest = [...known].filter((app) => slug.startsWith(`${app}-`)).sort((a, b) => b.length - a.length)[0];
    if (longest) return { slug: longest, name: longest, certain: true };
  }
  // Its own id starts with the application and its name does too: an application that only consumes.
  const parts = item.displayName.split("_");
  const head = slugify(parts[0]!);
  if (parts.length >= 3 && head && slugify(item.id).startsWith(`${head}-`)) return { slug: head, name: parts[0]!, certain: false };
  return null;
}

function purposeOf(item: SourceSubscription): string {
  const parts = item.displayName.replace(/^(?:api-portal-tag|app)-/i, "").split("_");
  const purpose = (parts.length >= 3 ? parts.slice(2).join("_") : (parts[1] ?? "")).trim();
  return (purpose.length >= 3 ? purpose : `Migrated from API Management: ${item.displayName || item.id}`).slice(0, 500);
}

export function buildPlan(snapshot: Snapshot, decisions: Decisions): Plan {
  const used = new Set<string>();
  const accepted = (item: Finding) => {
    if (!decisions.accept[item.key]) return false;
    used.add(item.key);
    return true;
  };
  const settled = (findings: Finding[]) => findings.map((item) => (item.level === "decide" && accepted(item) ? { ...item, level: "review" as const, message: `${item.message} (accepted: ${decisions.accept[item.key]})` } : item));
  const open = (findings: Finding[]) => findings.some((item) => item.level === "decide");
  const notes = snapshot.problems.map((problem) => `the export could not read ${problem}`);

  // -------------------------------------------------------------------------------- applications
  const applications = new Map<string, { id: string; name: string }>();
  const application = (slug: string, name: string) => {
    const decided = decisions.applications[slug];
    const entry = applications.get(slug) ?? { id: decided?.id ?? slug, name: decided?.name ?? name };
    applications.set(slug, entry);
    return entry.id;
  };
  const owners = new Map<string, string>();
  for (const api of snapshot.apis) for (const tag of api.tags) {
    const name = ownerOfTag(tag);
    if (name && slugify(name) && !owners.has(slugify(name))) owners.set(slugify(name), name);
  }
  const known = new Set([...owners.keys(), ...Object.keys(decisions.applications)]);
  const applicationProblem = (id: string) => (!/^[a-z0-9][a-z0-9_-]{1,47}$/.test(id) || id === "platform" ? `"${id}" cannot be an application's id here; give it another under "applications"` : null);

  // -------------------------------------------------------------------------------- APIs
  const apis: ApiPlan[] = [];
  const productNames = new Set<string>();
  const taken = new Map<string, string>();
  for (const api of snapshot.apis) {
    const decided = decisions.apis[api.id] ?? {};
    const where = `API ${api.id}`;
    const findings: Finding[] = [];
    const decide = (code: string, message: string) => findings.push(finding("decide", code, where, message));

    const tagged = [...new Set(api.tags.map(ownerOfTag).filter((name) => name !== null).map(slugify))];
    const owner = decided.owner ?? (tagged.length === 1 ? tagged[0]! : "");
    if (!owner) decide("owner", tagged.length ? `several applications own it: ${tagged.join(", ")}` : "no tag says which application owns it");

    const versionSet = api.versionSet ? snapshot.versionSets[api.versionSet] : undefined;
    if (api.apiVersion && versionSet && versionSet.scheme !== "Segment") {
      decide("version-scheme", `callers choose the version by ${versionSet.scheme}, and here it is part of the address`);
    }
    const version = decided.version ?? versionOf(api);
    if (!version || !/^v[1-9][0-9]{0,30}$/.test(version)) decide("version", `the version "${version ?? api.apiVersion}" is not v followed by a number`);
    const name = decided.name ?? familyOf(api, snapshot);
    if (!NAME.test(name)) decide("name", `"${name}" is not a name of 2-61 lower-case letters, digits and hyphens`);

    const oldPath = `/${[api.path.replace(/^\/+|\/+$/g, ""), versionSet?.scheme === "Segment" ? api.apiVersion : null].filter(Boolean).join("/")}`;
    const basePath = decided.path ?? oldPath;
    const taxonomy = decided.domain ? { domain: decided.domain, subdomain: decided.subdomain ?? null } : taxonomyOf(`${basePath}/`);
    if (!taxonomy) decide("path", `${basePath} is not under a domain; give it a "path" that is, and the ingress forwards the old one`);
    else {
      const wrong = domainError(taxonomy.domain, taxonomy.subdomain) ?? (`${basePath}/`.startsWith(`${domainPrefix(taxonomy.domain, taxonomy.subdomain)}/`) ? null : `${basePath} is not under ${domainPrefix(taxonomy.domain, taxonomy.subdomain)}`);
      if (wrong) decide("path", wrong);
    }
    for (const error of normalizeBasePath(basePath).errors) decide("path", error);
    if (/^\/kafka-proxy(\/|$)/.test(basePath)) decide("kafka", "a Kafka proxy: the portal makes these from the topic, so create the topic instead and skip this");

    const gateways = Object.entries(snapshot.gateways).filter(([, ids]) => ids.includes(api.id)).map(([gateway]) => gateway);
    if (gateways.length === 0) decide("gateway", "it is on no gateway, so nobody can call it");
    for (const gateway of gateways) if (!decisions.gateways[gateway]) decide("gateway", `the gateway ${gateway} has no counterpart in "gateways"`);

    if (!["http", "soap"].includes(api.type)) decide("kind", `${api.type} APIs are published by hand in the portal, which asks the server what it offers`);
    else if (!api.definition) decide("definition", "the export has no definition for it");

    const applicationId = owner ? application(owner, owners.get(owner) ?? owner) : "";
    const idProblem = applicationId && applicationProblem(applicationId);
    if (idProblem) decide("application", idProblem);

    const translation = translateApi(decided.backendUrl ? { ...api, serviceUrl: decided.backendUrl } : api, snapshot, {
      applicationId: applicationId || "unowned",
      issuers: decisions.issuers,
      units: decided.policy,
    });
    if (decided.backendUrl) translation.backend = { pool: [{ url: decided.backendUrl }], rule: "failover" };
    if (["http", "soap"].includes(api.type)) findings.push(...translation.findings);

    // One product per version: a subscription to one API opened that version and no other.
    let productName = `${name}-${version}`;
    if (productNames.has(productName)) productName = `${productName}-${applicationId}`;
    productNames.add(productName);
    if (!NAME.test(productName) && NAME.test(name)) decide("name", `its product would be called "${productName}", which is too long; give it a shorter "name"`);

    if (!decided.skip) {
      for (const [what, identity] of [["name and version", `${applicationId}/${name}/${version}`], ["address", basePath]] as const) {
        const other = taken.get(`${what} ${identity}`);
        if (other) decide("duplicate", `${other} has the same ${what} (${identity})`);
        else taken.set(`${what} ${identity}`, api.id);
      }
    }
    const wiki = [...api.description.matchAll(/WIKI_LINK:\s*(https?:\/\/\S+)/gi)][0]?.[1] ?? null;
    const all = settled(findings);
    apis.push({
      source: api.id,
      ready: !decided.skip && !open(all),
      ...(decided.skip ? { skip: decided.skip } : {}),
      applicationId,
      name,
      kind: api.type === "soap" ? "soap" : "rest",
      apiVersion: version ?? "",
      productName,
      description: api.description.replace(/WIKI_LINK:\s*(https?:\/\/\S+)?/gi, "").trim(),
      docsUrl: wiki,
      domain: taxonomy?.domain ?? "",
      subdomain: taxonomy?.subdomain ?? null,
      basePath,
      oldPath,
      gateways: [...new Set(gateways.map((gateway) => decisions.gateways[gateway]).filter((gateway) => gateway !== undefined))].sort(),
      backend: translation.backend,
      certificate: translation.certificate,
      policy: translation.policy,
      keyHeader: api.subscriptionRequired ? api.keyHeader : null,
      credentials: translation.credentials,
      findings: all,
    });
  }
  const byId = new Map(apis.map((api) => [api.source, api]));

  // -------------------------------------------------------------------------------- subscriptions
  const products: Plan["products"] = [];
  /** An APIM product becomes a product here the first time a live subscription needs it. */
  const bundle = (id: string, findings: Finding[]): { name: string; applicationId: string; apis: string[] } | null => {
    const source = snapshot.products.find((product) => product.id === id);
    const where = `product ${id}`;
    if (!source) {
      findings.push(finding("decide", "product", where, "the product was deleted"));
      return null;
    }
    const members = source.apis.map((api) => byId.get(api)).filter((api) => api !== undefined && !api.skip) as ApiPlan[];
    const owned = new Set(members.map((api) => api.applicationId));
    if (members.length === 0) findings.push(finding("decide", "product", where, "it has no API that is being migrated"));
    if (owned.size > 1) findings.push(finding("decide", "product-owners", where, `its APIs belong to ${[...owned].join(", ")}; a product here holds one application's, and one key cannot open two products`));
    // Compared as text: a product with a policy of its own applied it to that product's subscribers only.
    const bare = (source.policy ?? "").replace(/<!--[\s\S]*?-->/g, "").replace(/<\/?(policies|inbound|backend|outbound|on-error|base)\s*\/?>/g, "").trim();
    if (bare) findings.push(finding("decide", "product-policy", where, "the product has a policy of its own, and policies here belong to an API", source.policy!));
    const name = decisions.products[id]?.name ?? slugify(source.displayName);
    if (!NAME.test(name)) findings.push(finding("decide", "product", where, `"${name}" is not a product name; give it one`));
    return { name: productNames.has(name) ? `${name}-product` : name, applicationId: decisions.products[id]?.owner ?? [...owned][0] ?? "", apis: members.map((api) => api.source) };
  };

  const held = new Set<string>();
  const subscriptions: SubscriptionPlan[] = [];
  const ended = ["cancelled", "rejected", "expired"];
  for (const item of [...snapshot.subscriptions].sort((a, b) => (`${a.createdAt} ${a.id}` < `${b.createdAt} ${b.id}` ? -1 : 1))) {
    if (ended.includes(item.state)) continue;
    const decided = decisions.subscriptions[item.id] ?? {};
    const where = `subscription ${item.id}`;
    const findings: Finding[] = [];
    let skip = decided.skip ?? (item.target && item.scope === "product" ? decisions.products[item.target]?.skip : undefined);
    if (item.state === "suspended") skip ??= "suspended in API Management, so its keys do not work there either";
    if (item.id === "master") skip ??= "API Management's own all-access key";

    const consumer = decided.application ? { slug: decided.application, name: decided.application, certain: true } : consumerOf(item, known);
    if (!consumer) findings.push(finding("decide", "consumer", where, `no known application holds it ("${item.displayName}"); name one under "subscriptions"`));
    else if (!consumer.certain) findings.push(finding("review", "consumer", where, `${consumer.name} owns no API; it is created as an application that only consumes`));

    let target: { name: string; applicationId: string; apis: string[] } | null = null;
    if (item.scope === "all") findings.push(finding("decide", "all-apis", where, "one key for every API, which has no counterpart; subscribe its holder to the products it calls"));
    else if (item.scope === "api") {
      const api = byId.get(item.target!);
      if (!api) findings.push(finding("decide", "deleted-api", where, `the API ${item.target} no longer exists`));
      else {
        target = { name: api.productName, applicationId: api.applicationId, apis: [api.source] };
        if (api.skip) skip ??= `its API is not migrated: ${api.skip}`;
      }
    } else if (!skip) target = bundle(item.target!, findings);

    const applicationId = consumer && !skip ? application(consumer.slug, owners.get(consumer.slug) ?? consumer.name) : "";
    const idProblem = applicationId && applicationProblem(applicationId);
    if (idProblem) findings.push(finding("decide", "application", where, idProblem));

    let productName = target?.name ?? "";
    if (target && applicationId && !skip) {
      // An application may hold one subscription to a product, and APIM let it hold several to one API.
      // Each has keys somebody uses, so each further one gets a product of its own over the same APIs.
      for (let n = 2; held.has(`${applicationId} ${productName}`); n++) productName = `${target.name}-key-${n}`;
      if (productName !== target.name) findings.push(finding("review", "second-subscription", where, `the application already holds one to the same API, so these keys get the extra product ${productName}`));
      held.add(`${applicationId} ${productName}`);
      const own = item.scope === "api" && productName === target.name;
      if (!own && !products.some((product) => product.name === productName)) products.push({ ...target, name: productName });
    }
    const all = settled(findings);
    const waits = target?.apis.filter((api) => !byId.get(api)!.ready) ?? [];
    subscriptions.push({
      source: item.id,
      ready: !skip && !open(all) && waits.length === 0,
      ...(skip ? { skip } : {}),
      applicationId,
      productName,
      purpose: purposeOf(item),
      approved: item.state !== "submitted",
      findings: waits.length && !skip ? [...all, finding("review", "waits", where, `waits for ${waits.join(", ")}`)] : all,
    });
  }

  for (const key of Object.keys(decisions.accept)) if (!used.has(key)) notes.push(`accept: ${key} matches nothing any more; the source changed or it was fixed`);
  for (const id of Object.keys(decisions.apis)) if (!byId.has(id)) notes.push(`apis: ${id} is not in the snapshot`);
  for (const id of Object.keys(decisions.subscriptions)) if (!snapshot.subscriptions.some((item) => item.id === id)) notes.push(`subscriptions: ${id} is not in the snapshot`);
  const names = new Map<string, string>();
  for (const { id, name } of applications.values()) {
    const other = names.get(name.toLowerCase());
    if (other) notes.push(`applications: ${other} and ${id} are both called ${name}; give one another name`);
    names.set(name.toLowerCase(), id);
  }
  return {
    source: { service: snapshot.service.name, takenAt: snapshot.takenAt },
    environment: decisions.environment,
    applications: [...applications.values()].sort((a, b) => (a.id < b.id ? -1 : 1)),
    apis,
    products,
    subscriptions,
    notes,
  };
}

/** Whether anything still waits for a decision: the final run refuses to start while this is not empty. */
export const undecided = (plan: Plan) => [...plan.apis, ...plan.subscriptions].filter((item) => !item.ready && !item.skip);

/** Old addresses forwarded to new ones, for the gateway's `server` block in the ingress. */
export function ingressRewrites(plan: Plan): string {
  const moved = plan.apis.filter((api) => api.ready && api.basePath !== api.oldPath).sort((a, b) => b.oldPath.length - a.oldPath.length);
  const quote = (path: string) => path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return [
    "# Generated by migration/: addresses that moved. Goes into the gateway's server block, before its locations.",
    ...moved.map((api) => `rewrite "^${quote(api.oldPath)}(/.*)?$" "${api.basePath}$1" last;`),
    "",
  ].join("\n");
}

export function report(plan: Plan): string {
  const lines: string[] = [];
  const groups = new Map<string, { item: Finding; where: Set<string> }>();
  for (const owner of [...plan.apis, ...plan.subscriptions]) {
    if (owner.skip) continue;
    for (const item of owner.findings) {
      const group = groups.get(item.key) ?? { item, where: new Set() };
      group.where.add(owner.source);
      groups.set(item.key, group);
    }
  }
  const count = (items: Array<{ ready: boolean; skip?: string }>) =>
    `${items.filter((item) => item.ready).length} ready, ${items.filter((item) => !item.ready && !item.skip).length} waiting, ${items.filter((item) => item.skip).length} skipped`;
  lines.push(
    `# Migration plan: ${plan.source.service} → ${plan.environment}`,
    "",
    `Snapshot of ${plan.source.takenAt}. This file quotes policies and can hold secrets: keep it where it is.`,
    "",
    `- APIs: ${count(plan.apis)}`,
    `- Subscriptions: ${count(plan.subscriptions)}`,
    `- Applications: ${plan.applications.length}; products beside the APIs' own: ${plan.products.length}`,
    `- Addresses that move: ${plan.apis.filter((api) => api.ready && api.basePath !== api.oldPath).length}`,
    "",
  );
  if (plan.notes.length) lines.push("## Notes", "", ...plan.notes.map((note) => `- ${note}`), "");
  for (const [level, title] of [["decide", "To decide"], ["review", "To read"]] as const) {
    const items = [...groups.values()].filter((group) => group.item.level === level).sort((a, b) => b.where.size - a.where.size || (a.item.key < b.item.key ? -1 : 1));
    lines.push(`## ${title} (${items.length})`, "");
    for (const { item, where } of items) {
      lines.push(`### \`${item.key}\` ${item.where}`, "", item.message, "");
      if (where.size > 1) lines.push(`Affects ${where.size}: ${[...where].slice(0, 12).join(", ")}${where.size > 12 ? ", …" : ""}`, "");
      if (item.source) lines.push("```xml", item.source.slice(0, 4000), "```", "");
    }
  }
  const certificates = [...new Set(plan.apis.filter((api) => api.ready && api.certificate).map((api) => `${api.certificate} (${api.applicationId})`))];
  if (certificates.length) lines.push("## Client certificates to supply", "", ...certificates.map((item) => `- ${item}`), "");
  const skipped = [...plan.apis, ...plan.subscriptions].filter((item) => item.skip);
  if (skipped.length) lines.push("## Skipped", "", ...skipped.map((item) => `- ${item.source}: ${item.skip}`), "");
  return lines.join("\n");
}

export const certificateName = (id: string) => (NAME.test(slugify(id)) ? slugify(id) : `certificate-${digest(id)}`);
export { slugifyPath };
