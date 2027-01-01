/**
 * Reads everything the migration needs out of an API Management instance into one snapshot.
 *
 * From the management API and not from the backup, because the backup is encrypted for Azure and only
 * Azure can restore it (README.md, "The backup"). The same export reads the live instance and one the
 * backup was restored into.
 *
 * Every later step works from the snapshot alone, so a rehearsal can be repeated without Azure and two
 * runs over one snapshot plan the same thing. A snapshot holds whatever was written into a policy,
 * passwords included, so it stays under `.data/`, which git ignores.
 */
import { Arm, ArmError, pool } from "./azure.ts";

export interface SourceOperation {
  id: string;
  method: string;
  urlTemplate: string;
  policy: string | null;
}

export interface SourceApi {
  id: string;
  displayName: string;
  description: string;
  path: string;
  /** `http`, `soap`, `websocket`, `graphql`, `mcp`, `a2a`, … */
  type: string;
  apiVersion: string | null;
  versionSet: string | null;
  serviceUrl: string | null;
  subscriptionRequired: boolean;
  keyHeader: string;
  tags: string[];
  operations: SourceOperation[];
  policy: string | null;
  /** The exported OpenAPI or WSDL document. */
  definition: string | null;
}

export interface SourceBackend {
  id: string;
  properties: Record<string, any>;
}

export interface SourceSubscription {
  id: string;
  displayName: string;
  /** `api`, `product`, or `all` for one that opens every API. */
  scope: "api" | "product" | "all";
  target: string | null;
  state: string;
  createdAt: string;
}

export interface Snapshot {
  format: 1;
  takenAt: string;
  service: { id: string; name: string; sku: string; gatewayUrl: string; hostnames: string[] };
  policy: string | null;
  fragments: Record<string, string>;
  apis: SourceApi[];
  versionSets: Record<string, { displayName: string; scheme: string }>;
  products: Array<{ id: string; displayName: string; policy: string | null; apis: string[] }>;
  subscriptions: SourceSubscription[];
  /** By display name, which is what a policy writes in `{{…}}`. `value` is null for a secret. */
  namedValues: Record<string, { id: string; secret: boolean; value: string | null }>;
  backends: SourceBackend[];
  certificates: Array<{ id: string; subject: string; thumbprint: string; expires: string }>;
  gateways: Record<string, string[]>;
  problems: string[];
}

/** Kept in a file of its own, so that planning never has to open it. */
export interface Secrets {
  takenAt: string;
  subscriptions: Record<string, { primary: string | null; secondary: string | null }>;
  namedValues: Record<string, string>;
}

/** The kinds the stable version of the management API does not list. */
const PREVIEW = "2025-09-01-preview";

const last = (id: string | null | undefined) => (id ? id.split("/").at(-1)! : null);
const plain = (id: string) => id.replace(/;rev=\d+$/i, "");

export async function exportSnapshot(
  arm: Arm,
  options: { secrets?: boolean; log?: (line: string) => void; parallel?: number } = {},
): Promise<{ snapshot: Snapshot; secrets: Secrets | null }> {
  const log = options.log ?? (() => {});
  const parallel = options.parallel ?? 8;
  const problems: string[] = [];
  const takenAt = new Date().toISOString();

  /** One unreadable object is recorded and the rest is still read; a refused token stops everything. */
  const attempt = async <T>(what: string, fallback: T, work: () => Promise<T>): Promise<T> => {
    try {
      return await work();
    } catch (err) {
      if (err instanceof ArmError && (err.status === 401 || err.status === 403)) throw err;
      problems.push(`${what}: ${(err as Error).message}`);
      return fallback;
    }
  };
  /** A policy that could not be read is not the same as no policy, so this one is never swallowed. */
  const policy = async (scope: string): Promise<string | null> => {
    const found = await arm.get(`${scope}/policies/policy?format=rawxml`);
    return found?.properties?.value ?? null;
  };

  const service = await arm.get("");
  if (!service) throw new Error("no such API Management service");
  log(`service ${service.name} (${service.sku?.name})`);

  const listed = await arm.list("/apis");
  const known = new Set(listed.map((api) => api.name));
  const newer = await attempt(`APIs only ${PREVIEW} lists`, [] as any[], () => arm.list("/apis", PREVIEW));
  for (const api of newer) if (!known.has(api.name)) listed.push(api);
  const current = listed.filter((api) => api.properties.isCurrent !== false);
  log(`${current.length} APIs`);

  let done = 0;
  const apis = await pool(current, parallel, async (item): Promise<SourceApi> => {
    const p = item.properties;
    const id = plain(item.name);
    const at = `/apis/${encodeURIComponent(id)}`;
    const type = String(p.apiType ?? p.type ?? "http").toLowerCase();
    const contract = type === "http" || type === "soap";
    const operations = contract ? await arm.list(`${at}/operations`) : [];
    const api: SourceApi = {
      id,
      displayName: p.displayName ?? id,
      description: p.description ?? "",
      path: p.path ?? "",
      type,
      apiVersion: p.apiVersion || null,
      versionSet: last(p.apiVersionSetId),
      serviceUrl: p.serviceUrl || null,
      subscriptionRequired: p.subscriptionRequired !== false,
      keyHeader: p.subscriptionKeyParameterNames?.header || "Ocp-Apim-Subscription-Key",
      tags: await attempt(`${id}: tags`, [] as string[], async () =>
        (await arm.list(`${at}/tags`)).map((tag) => tag.properties?.displayName ?? tag.name),
      ),
      operations: await pool(operations, 4, async (operation) => ({
        id: operation.name,
        method: operation.properties.method,
        urlTemplate: operation.properties.urlTemplate,
        policy: await policy(`${at}/operations/${encodeURIComponent(operation.name)}`),
      })),
      policy: contract ? await policy(at) : await attempt(`${id}: policy`, null, () => policy(at)),
      definition: contract
        ? await attempt(`${id}: definition`, null, async () => {
            const format = type === "soap" ? "wsdl-link" : "openapi%2Bjson-link";
            const answer = await arm.get(`${at}?format=${format}&export=true`);
            const link = answer?.value?.link ?? answer?.properties?.value?.link;
            if (!link) throw new Error("the export answered without a link");
            return arm.blob(link);
          })
        : null,
    };
    if (++done % 25 === 0) log(`  ${done} of ${current.length} APIs read`);
    return api;
  });

  const versionSets: Snapshot["versionSets"] = {};
  for (const set of await arm.list("/apiVersionSets")) {
    versionSets[set.name] = { displayName: set.properties.displayName, scheme: set.properties.versioningScheme };
  }

  const products = await pool(await arm.list("/products"), parallel, async (product) => ({
    id: product.name as string,
    displayName: product.properties.displayName as string,
    policy: await policy(`/products/${encodeURIComponent(product.name)}`),
    apis: (await arm.list(`/products/${encodeURIComponent(product.name)}/apis`)).map((api) => plain(api.name)),
  }));

  const subscriptions = (await arm.list("/subscriptions")).map((item): SourceSubscription => {
    const scope = String(item.properties.scope ?? "");
    const api = /\/apis\/([^/]+)$/i.exec(scope)?.[1];
    const product = /\/products\/([^/]+)$/i.exec(scope)?.[1];
    return {
      id: item.name,
      displayName: item.properties.displayName ?? "",
      scope: api ? "api" : product ? "product" : "all",
      target: api ? plain(api) : (product ?? null),
      state: String(item.properties.state).toLowerCase(),
      createdAt: item.properties.createdDate ?? "",
    };
  });
  log(`${products.length} products, ${subscriptions.length} subscriptions`);

  const namedValues: Snapshot["namedValues"] = {};
  for (const item of await arm.list("/namedValues")) {
    const secret = item.properties.secret === true || Boolean(item.properties.keyVault);
    namedValues[item.properties.displayName] = { id: item.name, secret, value: secret ? null : (item.properties.value ?? null) };
  }

  const fragments: Snapshot["fragments"] = {};
  for (const item of await arm.list("/policyFragments")) {
    const full = await arm.get(`/policyFragments/${encodeURIComponent(item.name)}?format=rawxml`);
    fragments[item.name] = full?.properties?.value ?? "";
  }

  const gateways: Snapshot["gateways"] = {};
  const names = ["managed", ...(await arm.list("/gateways")).map((gateway) => gateway.name as string)];
  for (const name of new Set(names)) {
    gateways[name] = (await arm.list(`/gateways/${encodeURIComponent(name)}/apis`)).map((api) => plain(api.name));
  }

  const snapshot: Snapshot = {
    format: 1,
    takenAt,
    service: {
      id: service.id,
      name: service.name,
      sku: service.sku?.name ?? "",
      gatewayUrl: service.properties?.gatewayUrl ?? "",
      hostnames: (service.properties?.hostnameConfigurations ?? []).map((host: any) => host.hostName),
    },
    policy: await policy(""),
    fragments,
    apis: apis.sort((a, b) => (a.id < b.id ? -1 : 1)),
    versionSets,
    products,
    subscriptions,
    namedValues,
    backends: (await arm.list("/backends")).map((item) => ({ id: item.name, properties: item.properties })),
    certificates: (await arm.list("/certificates")).map((item) => ({
      id: item.name,
      subject: item.properties.subject ?? "",
      thumbprint: item.properties.thumbprint ?? "",
      expires: item.properties.expirationDate ?? "",
    })),
    gateways,
    problems,
  };

  if (!options.secrets) return { snapshot, secrets: null };
  const secrets: Secrets = { takenAt, subscriptions: {}, namedValues: {} };
  await pool(subscriptions, parallel, async (item) => {
    const keys = await arm.secret(`/subscriptions/${encodeURIComponent(item.id)}/listSecrets`);
    secrets.subscriptions[item.id] = { primary: keys.primaryKey ?? null, secondary: keys.secondaryKey ?? null };
  });
  await pool(Object.entries(namedValues).filter(([, value]) => value.secret), parallel, async ([name, value]) => {
    await attempt(`named value ${name}`, null, async () => {
      secrets.namedValues[name] = (await arm.secret(`/namedValues/${encodeURIComponent(value.id)}/listValue`)).value;
      return null;
    });
  });
  log(`${Object.keys(secrets.subscriptions).length} pairs of keys, ${Object.keys(secrets.namedValues).length} secret named values`);
  return { snapshot, secrets };
}
