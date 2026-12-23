import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { buildConfig } from "../control-plane/src/config-build.ts";
import { storedRules, writeRules } from "../control-plane/src/globals.ts";
import { runOperations } from "../control-plane/src/operations.ts";
import { UNIT_CATALOGUE, type PolicyUnitKey } from "../shared/policy.ts";
import { FIXTURE_ORIGIN, Normaliser, writeFixture } from "./fixtures.ts";
import { addGlobalRule, globalRules, makeCp, poll, prepareEnvironment, promote, publishApi, startBackend, type TestCp } from "./helpers.ts";
import { KEY, limit, SAMPLE_INTEGRATIONS, VALUES } from "./policy-samples.ts";

/**
 * Global rules through the management API (api-policy-controls). How rules combine is
 * `policy-resolve.test.ts`'s subject; these are about who may do what, what they are told first, and
 * what the gateway is then given.
 */

let cp: TestCp;
let backend: ReturnType<typeof startBackend>;
let alice: string;

beforeEach(async () => {
  cp = makeCp({ integrations: SAMPLE_INTEGRATIONS });
  backend = startBackend();
  alice = await cp.login("alice");
});
afterEach(() => {
  backend.stop();
  cp.close();
});

const api = (name: string, policy: Record<string, unknown> = { "auth.subscriptionKey": KEY }) =>
  publishApi(cp, { backendUrl: backend.url, name, policy, subscribe: false });
const served = async (id: string) => (await poll(cp)).config!.routes.find((route) => route.resourceId === id)?.policy as Record<string, unknown>;
const own = (id: string, unit: string, value: unknown, cookie: string, environment = "dev") =>
  cp.call("PUT", `/api/resources/${id}/policy/units/${unit}?environment=${environment}`, { cookie, body: { value } });
const view = async (id: string, cookie: string, environment = "dev") =>
  (await cp.call("GET", `/api/resources/${id}/policy/effective?environment=${environment}`, { cookie })).json();
const change = (method: string, path: string, body?: unknown, cookie = alice) => cp.call(method, `/api/policy/global${path}`, { cookie, body });
const exempt = (rule: string, id: string, body: Record<string, unknown>, cookie = alice) =>
  change("PUT", `/rules/${rule}/exceptions/${id}`, { reason: "Agreed in INFRA-1", ...body }, cookie);
const detail = async (response: Response) => (await response.json()).detail as string;
const stored = (unit: string) =>
  cp.app.db.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM policy_entry WHERE unit_key = ?").get(unit)!.n;

describe("a global rule applies to every API, and an owner works within it", () => {
  test("it reaches every API without being copied into any, and leaves again", async () => {
    const [one, two] = [await api("alpha"), await api("beta")];
    const rule = await addGlobalRule(cp, "headers.response", { set: { "X-Served-By": "portal" } });
    for (const { resourceId } of [one, two]) expect((await served(resourceId))["headers.response"]).toEqual({ set: { "X-Served-By": "portal" } });
    expect(stored("headers.response")).toBe(0);
    expect((await change("DELETE", `/rules/${rule}`)).status).toBe(200);
    expect((await served(one.resourceId))["headers.response"]).toBeUndefined();
  });

  test("an owner's rule for another header stands beside it; one for the same header is refused by name", async () => {
    const { resourceId, pavel } = await api("headers");
    await addGlobalRule(cp, "headers.request", { set: { "X-User": "portal" } });
    expect((await own(resourceId, "headers.request", { set: { "X-Users": "mine" } }, pavel)).status).toBe(200);
    expect((await served(resourceId))["headers.request"]).toEqual({ set: { "X-User": "portal", "X-Users": "mine" } });

    for (const [cookie, status, way] of [[pavel, 403, "Only an administrator"], [alice, 409, "Add an exception"]] as const) {
      const refused = await own(resourceId, "headers.request", { set: { "x-user": "mine" } }, cookie);
      expect(refused.status).toBe(status);
      const text = await detail(refused);
      expect(text).toContain("header x-user");
      expect(text).toContain("DEV");
      expect(text).toContain(way);
    }
    expect((await served(resourceId))["headers.request"]).toEqual({ set: { "X-User": "portal", "X-Users": "mine" } });
  });

  test("a limit may be tightened and not loosened, unless the administrator says otherwise", async () => {
    const { resourceId, pavel } = await api("limits");
    const rule = await addGlobalRule(cp, "timeoutMs", 5000);
    expect((await own(resourceId, "timeoutMs", 3000, pavel)).status).toBe(200);
    expect((await served(resourceId)).timeoutMs).toBe(3000);
    const looser = await own(resourceId, "timeoutMs", 9000, pavel);
    expect(looser.status).toBe(403);
    expect(await detail(looser)).toContain("stricter");

    expect((await change("PUT", `/rules/${rule}`, { ownerMay: "replace" })).status).toBe(200);
    expect((await own(resourceId, "timeoutMs", 9000, pavel)).status).toBe(200);
    expect((await served(resourceId)).timeoutMs).toBe(9000);

    // Fixed again: what the owner wrote stays stored, does not run, and comes back with the rule gone.
    expect((await change("PUT", `/rules/${rule}`, { ownerMay: "fixed" })).status).toBe(200);
    expect((await served(resourceId)).timeoutMs).toBe(5000);
    expect((await view(resourceId, pavel)).overruled).toMatchObject([{ unit: "timeoutMs", value: 9000, rule }]);
    expect((await globalRules(cp)).find((entry) => entry.id === rule)!.overrules).toBe(1);
    // It must not stop its owner from saving something else.
    expect((await own(resourceId, "cors", { origins: ["https://a.example"] }, pavel)).status).toBe(200);
    expect((await change("DELETE", `/rules/${rule}`)).status).toBe(200);
    expect((await served(resourceId)).timeoutMs).toBe(9000);
  });

  test("an operation's own setting is held to it as well", async () => {
    const { resourceId, pavel } = await api("operations");
    await addGlobalRule(cp, "timeoutMs", 5000);
    const unit = encodeURIComponent('operations["getX"].timeoutMs');
    expect((await own(resourceId, unit, 60_000, pavel)).status).toBe(403);
    expect((await own(resourceId, unit, 2000, pavel)).status).toBe(200);
  });

  test("two limits of different periods are both enforced", async () => {
    const { resourceId, pavel } = await api("both");
    await addGlobalRule(cp, "rateLimit", limit(100));
    expect((await own(resourceId, "rateLimit", limit(1000, 3600), pavel)).status).toBe(200);
    expect((await served(resourceId)).rateLimit).toEqual([limit(100), limit(1000, 3600)]);
  });

  test("an owner can neither list a rule as disabled nor detach it", async () => {
    const { resourceId, pavel } = await api("off");
    await addGlobalRule(cp, "timeoutMs", 5000);
    const off = await own(resourceId, "disabled", ["timeoutMs"], pavel);
    expect(off.status).toBe(403);
    expect(await detail(off)).toContain("exception");
    const gone = await cp.call("DELETE", `/api/resources/${resourceId}/policy/units/timeoutMs`, { cookie: pavel });
    expect(gone.status).toBe(409);
    expect((await served(resourceId)).timeoutMs).toBe(5000);
    // The API's own policy is its owner's to switch off.
    expect((await own(resourceId, "cors", { origins: ["https://a.example"] }, pavel)).status).toBe(200);
    expect((await own(resourceId, "disabled", ["cors"], pavel)).status).toBe(200);
    expect((await served(resourceId)).cors).toBeUndefined();
  });

  test("an owner's own policy may not make a rule impossible to run", async () => {
    const { resourceId, pavel } = await api("impossible");
    await addGlobalRule(cp, "validate", { response: "blocking" }, { ownerMay: "fixed" });
    const refused = await own(resourceId, "passthrough", { sse: true }, pavel);
    expect(refused.status).toBeGreaterThanOrEqual(400);
    expect((await served(resourceId)).validate).toMatchObject({ response: "blocking" });
  });
});

describe("order", () => {
  test("the later of two rules decides what they share, and moving one changes which that is", async () => {
    const { resourceId } = await api("ordered");
    const first = await addGlobalRule(cp, "headers.response", { set: { "X-Env": "first", "X-One": "1" } });
    const second = await addGlobalRule(cp, "headers.response", { set: { "x-env": "second", "X-Two": "2" } });
    expect((await served(resourceId))["headers.response"]).toEqual({ set: { "X-One": "1", "x-env": "second", "X-Two": "2" } });
    const listed = await globalRules(cp);
    expect(listed.find((entry) => entry.id === first)!.shadowed).toMatchObject([{ label: "header X-Env", by: "headers.response" }]);

    const order = [...listed.map((entry) => entry.id).filter((id) => id !== first), first];
    expect((await change("POST", "/order?environment=dev", { rules: order })).status).toBe(200);
    expect(((await served(resourceId))["headers.response"] as { set: Record<string, string> }).set["X-Env"]).toBe("first");
    expect((await globalRules(cp)).map((entry) => entry.id)).toEqual(order);
    // A list from before somebody else's change is refused rather than applied to other rules.
    expect((await change("POST", "/order?environment=dev", { rules: [second] })).status).toBe(409);
  });
});

describe("what an administrator is told, and may still do", () => {
  test("only an administrator, and only valid values with credentials that are not one application's", async () => {
    const { resourceId, pavel } = await api("guard");
    const rule = await addGlobalRule(cp, "timeoutMs", 5000);
    for (const [method, path, body] of [
      ["POST", "/rules?environment=dev", { unit: "timeoutMs", value: 1 }],
      ["PUT", `/rules/${rule}`, { value: 1 }],
      ["DELETE", `/rules/${rule}`, undefined],
      ["POST", "/order?environment=dev", { rules: [] }],
      ["PUT", `/rules/${rule}/exceptions/${resourceId}`, { kind: "off", reason: "mine" }],
      ["POST", "/copy-from?environment=test", { from: "dev" }],
    ] as const) {
      expect([method, path, (await change(method, path, body, pavel)).status]).toEqual([method, path, 403]);
    }
    const add = async (unit: string, value: unknown, more = {}) => {
      const response = await change("POST", "/rules?environment=dev", { unit, value, ...more });
      return [response.status, await detail(response)] as const;
    };
    expect((await add("rateLimit", { calls: 0 }))[0]).toBe(400);
    expect((await add('operations["x"].timeoutMs', 5))[0]).toBe(400);
    expect((await add("auth.jwt", { issuerRef: "nobody" }))[1]).toContain('no token issuer "nobody"');
    expect((await add("auth.basic", { credentialRef: "app:application_orders:partner" }))[1]).toContain("belongs to one application");
    expect((await add("auth.basic", { credentialRef: "platform:kafka-proxy" }))[0]).toBe(400);
    expect((await add("cors", { origins: ["*"] }, { ownerMay: "stricter" }))[1]).toContain("fixed or may be replaced");
  });

  test("every type can be made global and taken off again", async () => {
    const { resourceId } = await api("every");
    const before = JSON.stringify(await served(resourceId));
    for (const { key } of UNIT_CATALOGUE) {
      if (key === "auth.subscriptionKey") continue;
      const id = await addGlobalRule(cp, key, VALUES[key][0]);
      expect(await served(resourceId), key).toBeDefined();
      const removed = await change("DELETE", `/rules/${id}?confirm=1`);
      expect([key, removed.status]).toEqual([key, 200]);
    }
    expect(JSON.stringify(await served(resourceId))).toBe(before);
  });

  test("a credential for every backend is allowed, with a note", async () => {
    const dry = await (await change("POST", "/rules?environment=dev", { unit: "backendAuth", value: { type: "basic", credentialRef: "a" }, dryRun: true })).json();
    expect(dry).toMatchObject({ applied: false, impact: { needsConfirmation: false, notes: [expect.stringContaining("Every backend")] } });
    expect(await globalRules(cp)).toHaveLength(1);
    await addGlobalRule(cp, "backendAuth", { type: "basic", credentialRef: "a" });
  });

  test("a rule that cannot run on an API is skipped there by name, once confirmed", async () => {
    const { resourceId, pavel } = await api("rest-api");
    const body = { unit: "errorFormat", value: { shape: "soap-fault" } };
    const asked = await change("POST", "/rules?environment=dev", body);
    expect(asked.status).toBe(409);
    const problem = await asked.json();
    expect(problem.confirmable).toBe(true);
    expect(problem.impact.skipped).toMatchObject([{ resourceId, unit: "errorFormat" }]);
    expect((await change("POST", "/rules?environment=dev", { ...body, confirm: true })).status).toBe(200);
    expect((await served(resourceId))["auth.subscriptionKey"]).toEqual(KEY);
    expect((await view(resourceId, pavel)).rules.map((entry: { state: string }) => entry.state)).toEqual(["applies", "skipped"]);
    expect((await globalRules(cp))[1]!.skipped).toMatchObject([{ resourceId }]);
    // Something its owner did not cause must not stop them saving.
    expect((await own(resourceId, "timeoutMs", 4000, pavel)).status).toBe(200);
  });

  test("a change that would take an API out of service is refused whatever is confirmed", async () => {
    const { resourceId, pavel } = await api("counted");
    expect((await own(resourceId, "rateLimit", limit(5), pavel)).status).toBe(200);
    const [key] = await globalRules(cp);
    const refused = await change("DELETE", `/rules/${key!.id}?confirm=1`);
    expect(refused.status).toBe(409);
    const problem = await refused.json();
    expect(problem.confirmable).toBeUndefined();
    expect(problem.detail).toContain("counted v1");
    expect(await globalRules(cp)).toHaveLength(1);
  });
});

describe("the subscription key is a global rule like any other", () => {
  test("every environment starts with one, removing it names what opens, and it stays removed", async () => {
    const { resourceId } = await api("keyed");
    for (const environment of cp.app.config.promotionChain) {
      expect(await globalRules(cp, environment)).toMatchObject([{ unit: "auth.subscriptionKey", value: KEY, ownerMay: "fixed" }]);
    }
    const [key] = await globalRules(cp);
    const asked = await change("DELETE", `/rules/${key!.id}`);
    expect(asked.status).toBe(409);
    expect((await asked.json()).impact.callers).toEqual([{ resourceId, resourceName: "keyed v1", how: "open" }]);
    expect((await change("DELETE", `/rules/${key!.id}?confirm=1`)).status).toBe(200);
    expect((await served(resourceId))["auth.subscriptionKey"]).toBeUndefined();
    cp.restart();
    expect(await globalRules(cp)).toEqual([]);
    expect(await globalRules(cp, "test")).toHaveLength(1);
  });

  test("an owner cannot publish without it, or with another", async () => {
    const pavel = await cp.login("pavel");
    const publish = (name: string, policy?: unknown) =>
      cp.call("POST", "/api/publish", {
        cookie: pavel,
        headers: { "idempotency-key": name },
        body: {
          applicationId: "application_platform", name, domain: "IT", subdomain: "Solution", backendUrl: backend.url, policy,
          spec: { openapi: "3.0.0", info: { title: name, version: "1" }, paths: { "/x": { get: { operationId: "x", responses: {} } } } },
        },
      });
    const plain = await publish("plain");
    expect(plain.status).toBe(202);
    runOperations(cp.app);
    expect((await served((await plain.json()).resourceId))["auth.subscriptionKey"]).toEqual(KEY);
    const other = await publish("other", { "auth.subscriptionKey": { in: "query", name: "k" } });
    expect(other.status).toBe(403);
    expect(await detail(other)).toContain("auth.subscriptionKey");
    // The same key spelled differently is the same key, and is not stored.
    expect((await publish("same", { "auth.subscriptionKey": { in: "header", name: "x-api-key", forwardCredentials: false } })).status).toBe(202);
    runOperations(cp.app);
    expect(stored("auth.subscriptionKey")).toBe(0);
  });
});

describe("exceptions", () => {
  test("switch a rule off, or give it another value, for one API and with a reason", async () => {
    const [one, two] = [await api("one"), await api("two")];
    const rule = await addGlobalRule(cp, "timeoutMs", 5000);
    expect((await exempt(rule, one.resourceId, { kind: "value", value: 60_000 })).status).toBe(200);
    expect((await exempt(rule, two.resourceId, { kind: "off" })).status).toBe(200);
    expect([(await served(one.resourceId)).timeoutMs, (await served(two.resourceId)).timeoutMs]).toEqual([60_000, undefined]);

    // The owner works within the exception as within a rule, and reads why it is there.
    expect((await own(one.resourceId, "timeoutMs", 30_000, one.pavel)).status).toBe(200);
    expect((await own(one.resourceId, "timeoutMs", 90_000, one.pavel)).status).toBe(403);
    const shown = await view(one.resourceId, one.pavel);
    expect(shown.rules[1]).toMatchObject({ state: "applies", value: 60_000, exception: { kind: "value", reason: "Agreed in INFRA-1", globalValue: 5000 } });
    expect((await view(two.resourceId, two.pavel)).rules[1].state).toBe("off");
    // Not a consumer's to read.
    expect(JSON.stringify(await view(one.resourceId, await cp.login("clara")))).not.toContain("INFRA-1");

    const report = await (await cp.call("GET", "/api/governance/exceptions", { cookie: alice })).json();
    expect(report.ruleExceptions.sort((a: { kind: string }, b: { kind: string }) => a.kind.localeCompare(b.kind))).toMatchObject([
      { unit: "timeoutMs", kind: "off" },
      { unit: "timeoutMs", kind: "value", environment: "dev", reason: "Agreed in INFRA-1" },
    ]);
    expect((await change("DELETE", `/rules/${rule}/exceptions/${two.resourceId}`)).status).toBe(200);
    expect((await served(two.resourceId)).timeoutMs).toBe(5000);
    expect((await change("DELETE", `/rules/${rule}`)).status).toBe(200);
    expect(cp.app.db.query("SELECT * FROM global_rule_exception").all()).toEqual([]);
  });

  test("need a reason, and confirmation where they open an API", async () => {
    const { resourceId } = await api("opened");
    const [key] = await globalRules(cp);
    expect((await exempt(key!.id, resourceId, { kind: "off", reason: " " })).status).toBe(400);
    const asked = await exempt(key!.id, resourceId, { kind: "off" });
    expect(asked.status).toBe(409);
    expect(await detail(asked)).toContain("without any credential: opened v1");
    expect((await exempt(key!.id, resourceId, { kind: "off", confirm: true })).status).toBe(200);
    expect((await served(resourceId))["auth.subscriptionKey"]).toBeUndefined();
  });
});

describe("environments", () => {
  test("a promotion carries the owner's rules, and the destination's rules decide", async () => {
    const { resourceId, pavel } = await api("carried", { "auth.subscriptionKey": KEY, timeoutMs: 60_000, cors: { origins: ["https://a.example"] } });
    const devRule = await addGlobalRule(cp, "headers.response", { set: { "X-Env": "dev" } });
    expect((await exempt(devRule, resourceId, { kind: "off" })).status).toBe(200);
    await addGlobalRule(cp, "timeoutMs", 5000, { environment: "test" });
    await prepareEnvironment(cp, pavel, resourceId, "test", "/carried", backend.url);

    const preview = await (await cp.call("GET", `/api/resources/${resourceId}/promotion-preview?to=test`, { cookie: pavel })).json();
    expect(preview.policy.overruled).toMatchObject([{ unit: "timeoutMs", rule: "Timeout", why: "limit" }]);
    const { plan, status } = await promote(cp, pavel, resourceId, "test");
    expect([201, 202]).toContain(status);
    expect(plan.plan.blockers).toEqual([]);
    expect(plan.plan.warnings.join()).toContain("does not apply in test");

    const there = await view(resourceId, pavel, "test");
    expect(there.document).toMatchObject({ timeoutMs: 5000, cors: { origins: ["https://a.example"] }, "auth.subscriptionKey": KEY });
    expect(there.document["headers.response"]).toBeUndefined();
    expect(there.own.timeoutMs).toBe(60_000);
    expect((await globalRules(cp, "test")).map((entry) => entry.unit)).toEqual(["auth.subscriptionKey", "timeoutMs"]);
  });

  test("copying rules is explicit, shown first, and leaves the rest alone", async () => {
    await api("copied");
    await addGlobalRule(cp, "timeoutMs", 3000);
    await addGlobalRule(cp, "cors", { origins: ["https://prod.example"] }, { environment: "test" });
    const dry = await (await change("POST", "/copy-from?environment=test", { from: "dev", dryRun: true })).json();
    expect(dry).toMatchObject({ applied: false, changes: [{ unit: "timeoutMs", after: 3000 }] });
    expect(await globalRules(cp, "test")).toHaveLength(2);
    expect((await (await change("POST", "/copy-from?environment=test", { from: "dev" })).json()).applied).toBe(true);
    expect((await globalRules(cp, "test")).map((entry) => entry.unit)).toEqual(["auth.subscriptionKey", "cors", "timeoutMs"]);
    expect((await (await change("POST", "/copy-from?environment=test", { from: "dev" })).json()).changes).toEqual([]);
  });

  test("copying an API's policy between stages copies its own part only", async () => {
    const { resourceId, pavel } = await api("aligned", { "auth.subscriptionKey": KEY, timeoutMs: 4000 });
    await addGlobalRule(cp, "cors", { origins: ["https://dev.example"] });
    const copied = await cp.call("POST", `/api/resources/${resourceId}/policy/copy-from`, {
      cookie: pavel, body: { fromEnvironment: "dev", environment: "test", units: ["timeoutMs", "cors"] },
    });
    expect(copied.status).toBe(200);
    expect((await view(resourceId, pavel, "test")).own).toEqual({ timeoutMs: 4000 });
  });
});

describe("the policy tab", () => {
  const editor = async (id: string, cookie: string) => (await cp.call("GET", `/api/resources/${id}/editor?environment=dev`, { cookie })).json();
  const configure = async (id: string, cookie: string, policy: Record<string, unknown>) => {
    const { resource } = await editor(id, cookie);
    const response = await cp.call("POST", `/api/resources/${id}/configure`, {
      cookie, body: { environment: "dev", domain: "IT", subdomain: "Solution", policy },
      headers: { "idempotency-key": `cfg-${Math.random()}`, "if-match": resource.etag },
    });
    runOperations(cp.app);
    return response;
  };

  test("holds the API's own policy, and says what else applies and from which rule", async () => {
    const { resourceId, pavel } = await api("tab", { "auth.subscriptionKey": KEY, timeoutMs: 4000 });
    const rule = await addGlobalRule(cp, "headers.response", { set: { "X-A": "1" } });
    const loaded = await editor(resourceId, pavel);
    expect(loaded.settings.policy).toEqual({ timeoutMs: 4000 });
    expect(loaded.policy.document).toMatchObject({ timeoutMs: 4000, "headers.response": { set: { "X-A": "1" } } });
    expect(loaded.policy.parts.find((part: { unit: string }) => part.unit === "headers.response")).toMatchObject({ rules: [rule], api: false });
    expect(loaded.policy.parts.find((part: { unit: string }) => part.unit === "timeoutMs")).toMatchObject({ rules: [], api: true });
  });

  test("a save that sends the whole effective document back stores only what is the API's", async () => {
    const { resourceId, pavel } = await api("echo");
    const rule = await addGlobalRule(cp, "timeoutMs", 4000);
    const { document } = await view(resourceId, pavel);
    expect((await configure(resourceId, pavel, { ...document, cors: { origins: ["https://a.example"] } })).status).toBe(202);
    expect([stored("timeoutMs"), stored("auth.subscriptionKey"), stored("cors")]).toEqual([0, 0, 1]);
    // So the next change of the rule still reaches it.
    expect((await change("PUT", `/rules/${rule}`, { value: 6000 })).status).toBe(200);
    expect((await served(resourceId)).timeoutMs).toBe(6000);
    expect((await configure(resourceId, pavel, { timeoutMs: 15_000 })).status).toBe(403);
    // Leaving a rule's unit out is not an attempt to remove it: it was never the API's.
    expect((await configure(resourceId, pavel, {})).status).toBe(202);
    expect((await served(resourceId)).timeoutMs).toBe(6000);
  });
});

test("the downgrade list and the dashboard judge the policy that runs", async () => {
  const downgrade = { request: "warning", downgradeReason: "still learning" };
  const { resourceId } = await api("observing", { "auth.subscriptionKey": KEY, validate: downgrade });
  await api("strict");
  const listed = async () => (await (await cp.call("GET", "/api/validation/downgrades?environment=dev", { cookie: alice })).json()).items;
  expect(await listed()).toMatchObject([{ resourceId, request: "warning", downgradeReason: "still learning", global: false }]);
  const rule = await addGlobalRule(cp, "validate", { request: "blocking" });
  expect(await listed()).toEqual([]);
  await change("DELETE", `/rules/${rule}`);
  await addGlobalRule(cp, "validate", downgrade, { ownerMay: "fixed" });
  expect((await listed()).map((item: { global: boolean }) => item.global)).toContain(true);
  expect(await listed()).toHaveLength(2);
});

/**
 * What no control-plane test can show: that the gateway takes a policy put together from several levels.
 * Each route here carries one, built the way every route is, and the gateway's own test compiles them all
 * (`data-plane-rust/src/tests/policies.rs`).
 */
test("policy_levels.json is what this control plane produces from rules of several levels", async () => {
  const { resourceId } = await publishApi(cp, { backendUrl: FIXTURE_ORIGIN, name: "levels", policy: { "auth.subscriptionKey": KEY }, subscribe: false });
  const [key] = storedRules(cp.app.db, "dev");
  let state = 20_261_223;
  const random = (below: number) => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) & 0x7fffffff;
    return (state >> 8) % below;
  };
  // Without the unit that needs a definition of its own (kafkaProduce) or another kind's answer.
  const units = (Object.keys(VALUES) as PolicyUnitKey[]).filter((unit) => !["kafkaProduce", "errorFormat"].includes(unit));
  const pick = <T>(items: readonly T[]) => items[random(items.length)]!;
  const { digest: _digest, ...template } = buildConfig(cp.app.db, cp.app.kek, "dev", cp.app.config);
  const routes: typeof template.routes = [];
  const references = structuredClone(template.references) as unknown as Record<string, Record<string, unknown>>;
  let lists = 0;
  for (let round = 0; routes.length < 80 && round < 600; round++) {
    // Two limits meet too rarely by chance, and a list of them is a form of its own on the wire.
    const limited = round % 6 === 0 ? pick(["rateLimit", "quota"] as const) : null;
    const values = (unit: PolicyUnitKey, at: number) => (unit === limited ? VALUES[unit][at === 0 ? 0 : 2] : pick(VALUES[unit]));
    writeRules(cp.app.db, "dev", [key!, ...Array.from({ length: 1 + random(5) }, (_, at) => {
      const unit = at === 0 && limited ? limited : pick(units.filter((entry) => entry !== limited));
      return { ...key!, id: `rule_levels_${round}_${at}`, unit, value: values(unit, 0), ownerMay: pick(["fixed", "stricter", "replace"] as const) };
    })]);
    cp.app.db.run("DELETE FROM policy_entry WHERE resource_id = ?", [resourceId]);
    for (let n = 1 + random(4); n > 0; n--) {
      const unit = n === 1 && limited ? limited : pick(units.filter((entry) => entry !== limited));
      const name = ["timeoutMs", "cache", "rateLimit", "quota", "rewrite"].includes(unit) && unit !== limited && random(3) === 0 ? `operations["getX"].${unit}` : unit;
      cp.app.db.run(
        `INSERT OR REPLACE INTO policy_entry (resource_id, environment, unit_key, value_json, origin, updated_by, updated_at)
         VALUES (?, 'dev', ?, ?, 'local', 'test', '2026-12-23T00:00:00Z')`,
        [resourceId, name, JSON.stringify(values(unit, 1))],
      );
    }
    const built = buildConfig(cp.app.db, cp.app.kek, "dev", cp.app.config);
    // An owner's own mistake is refused where it is written, which this test went round.
    const [route] = built.routes;
    if (!route || built.errors.length > 0) continue;
    if (Array.isArray(route.policy.rateLimit) || Array.isArray(route.policy.quota)) lists++;
    const at = String(routes.length).padStart(3, "0");
    routes.push({ ...route, resourceId: `res_levels${at}x`, basePath: `/it/solution/levels-${at}` });
    for (const [kind, held] of Object.entries(built.references)) Object.assign((references[kind] ??= {}), held);
  }
  expect(routes).toHaveLength(80);
  expect(lists).toBeGreaterThan(5);
  await writeFixture(
    "policy_levels",
    new Normaliser().document({ ...template, routes, references } as unknown as Record<string, unknown>),
    "test/global-policy.test.ts",
  );
});
