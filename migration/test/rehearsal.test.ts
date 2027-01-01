/**
 * The whole migration against a control plane of this repository and a made-up API Management: export,
 * plan, apply, apply again, carry the keys over. The gateway is the poll protocol without a gateway
 * behind it, which is all the control plane sees of one.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { join } from "node:path";
import { buildConfig } from "../../control-plane/src/config-build.ts";
import { runIntegrationEvents } from "../../control-plane/src/integrations.ts";
import { runOperations } from "../../control-plane/src/operations.ts";
import { makeCp, serveCp, type TestCp } from "../../test/helpers.ts";
import { CONFIG_VERSION } from "../../shared/config-doc.ts";
import { hashSubscriptionKey } from "../../shared/keys.ts";
import { apply, Portal } from "../apply.ts";
import { Arm } from "../azure.ts";
import { exportSnapshot, type Secrets, type Snapshot } from "../export.ts";
import { importKeys, type KeyImport } from "../keys.ts";
import { buildPlan, type Decisions, ingressRewrites, type Plan, readDecisions, report, undecided } from "../plan.ts";
import { probe } from "../verify.ts";
import { fakeAzure, keyOf, SERVICE } from "./source.ts";

let cp: TestCp;
let served: ReturnType<typeof serveCp>;
let portal: Portal;
let polling = true;
let loop: Promise<void>;
let snapshot: Snapshot;
let secrets: Secrets;
let decisions: Decisions;
let plan: Plan;

beforeAll(async () => {
  cp = makeCp();
  served = serveCp(cp);
  loop = (async () => {
    while (polling) {
      runIntegrationEvents(cp.app);
      runOperations(cp.app);
      const { digest } = buildConfig(cp.app.db, cp.app.kek, "dev", cp.app.config);
      for (const instance of cp.instances.filter((item) => item.environment === "dev")) {
        await cp.call("POST", "/api/gateway/poll", {
          headers: { authorization: `Bearer ${instance.token}` },
          body: { wireVersion: CONFIG_VERSION, instance: { name: instance.name, runId: "rehearsal", startedAt: new Date().toISOString(), activeDigest: digest, requestsTotal: 0, process: {} } },
        });
      }
      // Answers 503 when a write overtook it, which the next turn settles.
      await cp.app.projections?.read({ kind: "summary", environment: "dev" }).catch((err) => {
        if (err?.status !== 503) throw err;
      });
      runOperations(cp.app);
      await Bun.sleep(20);
    }
  })();
  portal = await Portal.signIn({ url: served.url, publicUrl: "http://localhost:8080", user: "alice" });
  const gateway = (await portal.call("GET", "/api/gateways")).items.find((item: any) => item.environment === "dev").name;
  decisions = readDecisions({ gateways: { managed: gateway }, applications: { orders: { id: "application_orders" } }, apis: { legacy: { path: "/sales/crm/leads/legacy" } } });
});

afterAll(async () => {
  polling = false;
  await loop;
  served.stop();
  await cp.app.projections?.stop();
  cp.close();
});

test("the export follows every page, writes nothing and gives the token to Azure only", async () => {
  const azure = fakeAzure();
  const arm = new Arm({ service: SERVICE, token: "t", fetch: azure.fetch });
  const result = await exportSnapshot(arm, { secrets: true });
  snapshot = result.snapshot;
  secrets = result.secrets!;
  expect(snapshot.problems).toEqual([]);
  expect(snapshot.apis.map((api) => api.id)).toEqual(["leads-v1", "leads-v2", "legacy", "odd-v1"]);
  expect(snapshot.subscriptions).toHaveLength(7);
  expect(JSON.stringify(snapshot)).not.toContain("the-crm-secret");
  expect(JSON.stringify(snapshot)).not.toContain("primary-key-of");
  expect(azure.seen.filter((call) => call.method !== "GET").every((call) => /\/(listSecrets|listValue)\?/.test(call.url))).toBe(true);
  expect(azure.seen.filter((call) => call.url.startsWith("https://blob.example")).every((call) => call.token === null)).toBe(true);

  const elsewhere = new Arm({ service: SERVICE, token: "t", fetch: fakeAzure("https://elsewhere.example").fetch });
  await expect(elsewhere.list("/apis")).rejects.toThrow("refusing to send the Azure token");
  await expect(arm.secret("/subscriptions/x/regeneratePrimaryKey")).rejects.toThrow("not a read");
});

test("the plan says what is ready, what waits and why", () => {
  const wild = buildPlan(snapshot, decisions).apis.find((item) => item.source === "leads-v2")!;
  expect(wild.findings.map((item) => item.key.split(":")[0])).toEqual(["wildcard"]);
  // What a "definition" in the decisions file does.
  const v2 = snapshot.apis.find((item) => item.id === "leads-v2")!;
  v2.definition = v2.definition!.replace("/*", "/leads");
  plan = buildPlan(snapshot, decisions);
  const api = (id: string) => plan.apis.find((item) => item.source === id)!;
  expect(api("leads-v1")).toMatchObject({ ready: true, applicationId: "crm", name: "leads", apiVersion: "v1", basePath: "/sales/crm/leads/leads/v1", domain: "Sales", subdomain: "Crm/leads", docsUrl: "https://wiki.example/leads", description: "Leads." });
  expect(api("leads-v2")).toMatchObject({ ready: true, basePath: "/sales/crm/leads/leads/v2" });
  expect(api("legacy")).toMatchObject({ ready: true, keyHeader: null, basePath: "/sales/crm/leads/legacy", oldPath: "/old/legacy" });
  expect(api("odd-v1").ready).toBe(false);
  expect(undecided(plan).map((item) => item.source).sort()).toEqual(["5f5f5f", "odd-v1"]);
  expect(ingressRewrites(plan)).toContain('rewrite "^/old/legacy(/.*)?$" "/sales/crm/leads/legacy$1" last;');
  const second = plan.subscriptions.find((item) => item.source.endsWith("2"))!;
  expect(second.productName).toBe("leads-v1-key-2");
  expect(plan.applications.map((item) => item.id)).toEqual(["application_orders", "crm", "parts"]);
  expect(report(plan)).toContain("send-request");

  const key = api("odd-v1").findings.find((item) => item.level === "decide")!.key;
  const accepted = buildPlan(snapshot, readDecisions({ ...decisions, accept: { [key]: "the call was only for logging", "gone:1": "was fixed long ago" } }));
  expect(accepted.apis.find((item) => item.source === "odd-v1")!.ready).toBe(true);
  expect(accepted.notes.join()).toContain("gone:1 matches nothing");
  expect(() => readDecisions({ apis: { a: { ownr: "x" } } })).toThrow("apis.a.ownr");
});

test("applying creates everything once, and a second run changes nothing", async () => {
  const namesake = await apply(portal, buildPlan(snapshot, { ...decisions, applications: {} }), { write: false, snapshot, secrets });
  expect(namesake.failed[0]).toContain('"orders": { "id": "application_orders" }');

  const dry = await apply(portal, plan, { write: false, snapshot, secrets });
  expect(dry.failed).toEqual([]);
  expect((await portal.all("/api/resources")).some((item) => item.name === "leads")).toBe(false);

  const first = await apply(portal, plan, { write: true, snapshot, secrets, waitMs: 30_000 });
  expect(first.failed).toEqual([]);
  expect(first.created).toContain("API leads-v1");
  expect(first.created).toContain("product leads-v1-key-2");

  const again = await apply(portal, plan, { write: true, snapshot, secrets, waitMs: 30_000 });
  expect(again).toMatchObject({ created: [], updated: [], failed: [] });

  const changed = structuredClone(snapshot);
  changed.apis.find((api) => api.id === "leads-v1")!.serviceUrl = "https://moved.example/api";
  const update = await apply(portal, buildPlan(changed, decisions), { write: true, snapshot: changed, secrets, waitMs: 30_000 });
  expect(update).toMatchObject({ created: [], updated: ["API leads-v1 (backend)"], failed: [] });
  expect((await apply(portal, plan, { write: true, snapshot, secrets, waitMs: 30_000 })).updated).toEqual(["API leads-v1 (backend)"]);
}, 120_000);

test("the gateway's document has the old keys, the old header and no secret in a policy", async () => {
  const keys = plan.subscriptions.filter((item) => item.ready && item.approved).map((item): KeyImport => ({
    source: item.source, product: item.productName, applicationId: item.applicationId, environment: "dev",
    primary: secrets.subscriptions[item.source]!.primary!, secondary: secrets.subscriptions[item.source]!.secondary,
  }));
  expect(keys).toHaveLength(4);
  const paths = { dbPath: join(cp.dir, "db.sqlite"), kekPath: join(cp.dir, "kek.key") };
  const twice = keys.map((key, index) => (index === 1 ? { ...key, primary: keys[0]!.primary } : key));
  await expect(importKeys(paths, twice)).rejects.toThrow("also held by");
  expect(await importKeys(paths, keys, { dryRun: true })).toEqual({ imported: 4, unchanged: 0 });
  expect(await importKeys(paths, keys)).toEqual({ imported: 4, unchanged: 0 });
  expect(await importKeys(paths, keys)).toEqual({ imported: 0, unchanged: 4 });

  const config = buildConfig(cp.app.db, cp.app.kek, "dev", cp.app.config) as any;
  const text = JSON.stringify(config);
  for (const key of keys) for (const slot of ["primary", "secondary"]) expect(text).toContain(hashSubscriptionKey(keyOf(key.source, slot)));
  const route = config.routes.find((item: any) => item.basePath === "/sales/crm/leads/leads/v1");
  expect(route.policy["auth.subscriptionKey"]).toMatchObject({ in: "header", name: "Ocp-Apim-Subscription-Key" });
  expect(JSON.stringify(route)).not.toContain("the-crm-secret");
  expect(config.routes.find((item: any) => item.basePath === "/sales/crm/leads/legacy").policy["auth.subscriptionKey"]).toBeUndefined();
});

test("the probe tells a working key from a missing one and leaves out what it cannot tell", async () => {
  const valid = new Set(plan.subscriptions.filter((item) => item.ready).flatMap((item) => Object.values(secrets.subscriptions[item.source]!)));
  const called: string[] = [];
  const result = await probe(plan, secrets, "https://gateway.example", async (url, init) => {
    called.push(url);
    return new Response(null, { status: valid.has(new Headers(init.headers).get("Ocp-Apim-Subscription-Key")) ? 404 : 401 });
  });
  expect(result).toMatchObject({ passed: 10, failed: [], untested: ["legacy"] });
  expect(called.every((url) => /\/leads\/v[12]\/migration-probe/.test(url))).toBe(true);
});
