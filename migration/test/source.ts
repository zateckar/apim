/** A made-up API Management instance. Nothing in it comes from the real one. */
import type { Snapshot, SourceApi } from "../export.ts";

export const sourceApi = (over: Partial<SourceApi> = {}): SourceApi => ({
  id: "leads-v1", displayName: "Leads", description: "", path: "sales/crm/leads/leads", type: "http", apiVersion: "v1",
  versionSet: "leads-versions", serviceUrl: "https://crm.example/api", subscriptionRequired: true,
  keyHeader: "Ocp-Apim-Subscription-Key", tags: ["api-portal-tag-CRM"], operations: [], policy: null,
  definition: JSON.stringify({ openapi: "3.0.1", info: { title: "Leads", version: "1" }, paths: {} }),
  ...over,
});

export const sourceSnapshot = (over: Partial<Snapshot> = {}): Snapshot => ({
  format: 1, takenAt: "2026-12-23T00:00:00.000Z",
  service: { id: "", name: "example", sku: "Developer", gatewayUrl: "", hostnames: [] },
  policy: null, fragments: {}, apis: [], versionSets: { "leads-versions": { displayName: "Leads", scheme: "Segment" } },
  products: [], subscriptions: [], namedValues: {}, backends: [], certificates: [], gateways: { managed: [] }, problems: [],
  ...over,
});

export const SERVICE = "/subscriptions/s/resourceGroups/g/providers/Microsoft.ApiManagement/service/example";

const spec = (paths: Record<string, unknown>) => JSON.stringify({ openapi: "3.0.1", info: { title: "x", version: "1" }, paths });
const answers = { responses: { "200": { description: "ok" } } };

interface FakeApi {
  properties: Record<string, unknown>;
  tags: string[];
  operations: Array<{ name: string; method: string; urlTemplate: string }>;
  policy?: string;
  definition: string;
}

const apis: Record<string, FakeApi> = {
  "leads-v1": {
    properties: { displayName: "Leads", path: "sales/crm/leads/leads", apiVersion: "v1", apiVersionSetId: "/x/leads-versions", serviceUrl: "https://crm.example/api", subscriptionRequired: true, description: "Leads.\n\nWIKI_LINK: https://wiki.example/leads" },
    tags: ["api-portal-tag-CRM", "api-portal-tag-line-7"],
    operations: [{ name: "get-lead", method: "GET", urlTemplate: "/leads/{id}" }],
    policy: `<policies><inbound><base /><rate-limit calls="100" renewal-period="60" /><set-header name="X-Api-Key" exists-action="override"><value>{{crm-key}}</value></set-header></inbound><backend><base /></backend><outbound><base /></outbound><on-error><base /></on-error></policies>`,
    definition: spec({ "/leads/{id}": { get: { operationId: "get-lead", parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }], ...answers } } }),
  },
  "leads-v2": {
    properties: { displayName: "Leads", path: "sales/crm/leads/leads", apiVersion: "v2", apiVersionSetId: "/x/leads-versions", serviceUrl: "https://crm.example/api2", subscriptionRequired: true },
    tags: ["app-CRM"],
    operations: [{ name: "any-get", method: "GET", urlTemplate: "/*" }, { name: "any-post", method: "POST", urlTemplate: "/*" }],
    definition: spec({ "/*": { get: { operationId: "any-get", ...answers }, post: { operationId: "any-post", ...answers } } }),
  },
  legacy: {
    properties: { displayName: "Legacy", path: "old/legacy", serviceUrl: "https://legacy.example", subscriptionRequired: false },
    tags: ["app-CRM"],
    operations: [{ name: "ping", method: "GET", urlTemplate: "/ping" }],
    definition: spec({ "/ping": { get: { operationId: "ping", ...answers } } }),
  },
  "odd-v1": {
    properties: { displayName: "Odd", path: "it/solution/odd", apiVersion: "v1", apiVersionSetId: "/x/odd-versions", serviceUrl: "https://odd.example", subscriptionRequired: true },
    tags: ["app-Parts"],
    operations: [{ name: "ping", method: "GET", urlTemplate: "/ping" }],
    policy: `<policies><inbound><base /><send-request mode="new" response-variable-name="r"><set-url>https://x.example</set-url></send-request></inbound><backend><base /></backend><outbound><base /></outbound><on-error><base /></on-error></policies>`,
    definition: spec({ "/ping": { get: { operationId: "ping", ...answers } } }),
  },
};

const subscription = (name: string, displayName: string, scope: string, createdDate: string, state = "active") => ({ name, properties: { displayName, scope: `${SERVICE}${scope}`, state, createdDate } });
const subscriptions = [
  subscription("parts-leads-v1-00000001", "Parts_leads-v1_Nightly-import", "/apis/leads-v1", "2024-01-01"),
  subscription("parts-leads-v1-00000002", "Parts_leads-v1_Second-client", "/apis/leads-v1", "2024-02-01"),
  subscription("orders-leads-v2-00000003", "Orders_leads-v2_Orders", "/apis/leads-v2", "2024-03-01"),
  subscription("crm-leads-v1-00000004", "CRM_leads-v1_Own-use", "/apis/leads-v1", "2024-03-02"),
  subscription("parts-leads-v2-00000005", "Parts_leads-v2_Waiting", "/apis/leads-v2", "2024-03-03", "submitted"),
  subscription("master", "Built-in all-access subscription", "/", "2020-01-01"),
  subscription("5f5f5f", "Somebody", "/apis/leads-v1", "2021-01-01"),
];

export const keyOf = (id: string, slot: string) => `${slot}-key-of-${id}`;

/** Answers as the management API does, two items to a page, so that following `nextLink` is exercised. */
export function fakeAzure(origin = "https://management.azure.com") {
  const seen: Array<{ method: string; url: string; token: string | null }> = [];
  const policy = (value?: string) => (value ? Response.json({ properties: { value } }) : new Response("{}", { status: 404 }));
  const fetch = async (address: string, init?: RequestInit): Promise<Response> => {
    const url = new URL(address);
    seen.push({ method: init?.method ?? "GET", url: address, token: new Headers(init?.headers).get("authorization") });
    if (url.origin === "https://blob.example") return new Response(apis[url.pathname.slice(1)]!.definition);
    const path = url.pathname.slice(SERVICE.length);
    const list = (items: unknown[]) => {
      const skip = Number(url.searchParams.get("$skip") ?? 0);
      const next = new URL(url);
      next.searchParams.set("$skip", String(skip + 2));
      return Response.json({ value: items.slice(skip, skip + 2), nextLink: skip + 2 < items.length ? next.href.replace(url.origin, origin) : undefined });
    };
    const api = /^\/apis\/([^/]+)(\/.*)?$/.exec(path);
    if (api) {
      const found = apis[api[1]!]!;
      const rest = api[2] ?? "";
      if (rest === "" && url.searchParams.get("export")) return Response.json({ value: { link: `https://blob.example/${api[1]}` } });
      if (rest === "/tags") return list(found.tags.map((name) => ({ name, properties: { displayName: name } })));
      if (rest === "/operations") return list(found.operations.map(({ name, ...properties }) => ({ name, properties })));
      if (rest === "/policies/policy") return policy(found.policy);
      if (rest.startsWith("/operations/")) return policy();
    }
    const keys = /^\/subscriptions\/([^/]+)\/listSecrets$/.exec(path);
    if (keys) return Response.json({ primaryKey: keyOf(keys[1]!, "primary"), secondaryKey: keyOf(keys[1]!, "secondary") });
    switch (path) {
      case "": return Response.json({ id: SERVICE, name: "example", sku: { name: "Developer" }, properties: {} });
      case "/apis": return list(Object.entries(apis).map(([name, value]) => ({ name, properties: value.properties })));
      case "/apiVersionSets": return list(["leads", "odd"].map((name) => ({ name: `${name}-versions`, properties: { displayName: name, versioningScheme: "Segment" } })));
      case "/subscriptions": return list(subscriptions);
      case "/namedValues": return list([{ name: "nv1", properties: { displayName: "crm-key", secret: true } }]);
      case "/namedValues/nv1/listValue": return Response.json({ value: "the-crm-secret" });
      case "/gateways": return list([{ name: "gw-onprem-dev" }]);
      case "/gateways/managed/apis": return list(Object.keys(apis).map((name) => ({ name })));
      case "/policies/policy": return policy();
      default: return list([]);
    }
  };
  return { fetch, seen };
}
