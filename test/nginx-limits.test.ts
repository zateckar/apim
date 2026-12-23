import { afterEach, beforeEach, expect, test } from "bun:test";
import { join } from "node:path";
import { readTargets } from "../control-plane/src/config.ts";
import { runOperations } from "../control-plane/src/operations.ts";
import { duePromotions } from "../control-plane/src/promotion-calendar.ts";
import { NGINX_DEFAULTS } from "../shared/nginx.ts";
import { addGlobalRule, makeCp, MINI_SPEC, prepareEnvironment, promote, publishApi, type TestCp } from "./helpers.ts";

let cp: TestCp;
let cookie: string;
const backendUrl = "http://127.0.0.1:9998";
const stream = (seconds: number) => ({
  passthrough: { sse: true, streamIdleTimeoutSec: seconds, maxConnectionSec: 3600 },
});
const target = (env: string) => cp.app.config.targets.find(t => t.environment === env)!;

beforeEach(async () => {
  cp = makeCp();
  cookie = await cp.login("pavel");
  target("test").config.nginx = {};
});
afterEach(() => cp.close());

function command(path: string, body: Record<string, unknown>, headers: Record<string, string> = {}) {
  return cp.call("POST", path, { cookie, headers: { "idempotency-key": crypto.randomUUID(), ...headers }, body });
}

function publish(policy: Record<string, unknown>, gateways?: string[]) {
  return command("/api/publish", {
    name: "events", kind: "rest", applicationId: "application_platform", apiVersion: "v1",
    domain: "IT", subdomain: "Solution", environment: "dev", backendUrl, productName: "events-product",
    spec: MINI_SPEC, policy, gateways,
  });
}

test("the declared defaults match the estate edge and lifecycle NGINX settings", async () => {
  for (const file of ["realworld/edge-nginx.conf", "config/ingress/nginx.conf.template", "lifecycle/harness.ts"]) {
    const text = await Bun.file(join(import.meta.dir, "..", file)).text();
    expect(text).toContain(`client_max_body_size ${NGINX_DEFAULTS.clientMaxBodyBytes / 1048576}m;`);
    expect(text).toContain(`client_body_timeout ${NGINX_DEFAULTS.clientBodyTimeoutSec}s;`);
    expect(text).toContain(`proxy_read_timeout ${NGINX_DEFAULTS.proxyReadTimeoutSec}s;`);
    expect(text).toContain(`proxy_send_timeout ${NGINX_DEFAULTS.proxySendTimeoutSec}s;`);
    expect(text).toContain("proxy_request_buffering off;");
    expect(text).not.toMatch(/proxy_ignore_headers[^;]*X-Accel-Buffering/i);
  }
});

test("malformed declarations fail at boot and partial declarations appear in publisher metadata", async () => {
  const file = join(cp.dir, "targets.json");
  for (const nginx of [true, null, [], { read: 10 }, { proxyReadTimeoutSec: 0 },
    { proxyReadTimeoutSec: 0.5 }, { clientMaxBodyBytes: "48m" }, { proxySendTimeoutSec: -1 }]) {
    await Bun.write(file, JSON.stringify({ targets: [{ ...target("test"), config: { nginx } }] }));
    expect(() => readTargets(file)).toThrow(/targets.json.*test\/local.*config.nginx/);
  }
  target("test").config.nginx = { proxyReadTimeoutSec: 200 };
  const meta = await (await cp.call("GET", "/api/meta", { cookie })).json();
  const gateway = (env: string) => meta.environments.find((e: any) => e.environment === env).localities[0];
  expect(gateway("test").nginx).toEqual({ ...NGINX_DEFAULTS, proxyReadTimeoutSec: 200 });
  expect(gateway("dev").nginx).toBeNull();
});

test("publish and configure check only selected gateways before queuing any changes", async () => {
  const added = await cp.call("POST", "/api/gateways", {
    cookie: await cp.login("alice"), body: { environment: "dev", name: "edge" },
  });
  expect(added.status).toBe(201);
  const refused = await publish(stream(600));
  expect(refused.status).toBe(400);
  expect((await refused.json()).detail).toMatch(/dev\/edge NGINX.*streamIdleTimeoutSec.*600.*proxy_read_timeout.*250/);
  expect(cp.app.db.query("SELECT id FROM resource WHERE name='events'").get()).toBeNull();
  const accepted = await publish(stream(600), ["local"]);
  expect(accepted.status).toBe(202);
  const path = "/api/resources/" + (await accepted.json()).resourceId;
  runOperations(cp.app);
  const current = await cp.call("GET", path, { cookie });
  const moved = await command(path + "/configure", { environment: "dev", gateways: ["edge"] },
    { "if-match": current.headers.get("etag")! });
  expect(moved.status).toBe(400);
  expect((await moved.json()).detail).toContain("dev/edge NGINX");
});

test("explicit body cap is checked before clamping, equality and long active streams are allowed", async () => {
  target("dev").config.nginx = {};
  const body = (maxBodyBytes: number) => ({ validate: { always: { maxBodyBytes } } });
  const refused = await publish(body(50331649));
  expect(refused.status).toBe(400);
  expect((await refused.json()).detail).toMatch(/maxBodyBytes.*50331649.*client_max_body_size.*50331648/);
  expect((await publish({ ...body(50331648), ...stream(250) })).status).toBe(202);
});

test("timeouts use milliseconds and operation scope, ignoring disabled units and upload timers", async () => {
  target("dev").config.nginx = { proxyReadTimeoutSec: 100, proxySendTimeoutSec: 10, clientBodyTimeoutSec: 20 };
  const key = 'operations["getPet"].timeoutMs';
  const fallback = await publish({});
  expect((await fallback.json()).detail).toMatch(/timeoutMs.*120000.*proxy_read_timeout.*100/);
  const policy = { timeoutMs: 100000, [key]: 100001 };
  const refused = await publish(policy);
  expect(refused.status).toBe(400);
  expect((await refused.json()).detail).toContain(key);
  expect((await publish({ ...policy, ...stream(500), disabled: [key, "passthrough"] })).status).toBe(202);
});

test("promotion preview, schedule, confirmation and release planning enforce the destination merge", async () => {
  const api = await publishApi(cp, { backendUrl, subscribe: false, policy: stream(600) });
  const path = "/api/resources/" + api.resourceId;
  const preview = await (await cp.call("GET", path + "/promotion-preview?to=test", { cookie })).json();
  expect(preview.nginxConflicts[0].detail).toContain("test/local NGINX");
  const body = { environment: "test", backendUrl, reviewDigest: preview.reviewDigest };
  expect((await command(path + "/promote", body)).status).toBe(400);
  const dueAt = new Date(Date.now() + 120000).toISOString();
  expect((await command(path + "/promotion-schedules", { ...body, dueAt })).status).toBe(400);
  await prepareEnvironment(cp, cookie, api.resourceId, "test", "/target", backendUrl);
  const blocked = await promote(cp, cookie, api.resourceId, "test");
  expect(blocked.status).toBe(409);
  expect(blocked.plan.plan.blockers).toContainEqual({
    code: "invalid-merge", detail: expect.stringContaining("test/local NGINX"),
  });
  const local = await cp.call("PUT", path + "/policy/units/passthrough?environment=test", {
    cookie, body: { value: stream(30).passthrough },
  });
  expect(local.status).toBe(200);
  expect((await promote(cp, cookie, api.resourceId, "test")).status).toBe(202);
  const copied = await command(path + "/policy/copy-from", {
    fromEnvironment: "dev", environment: "test", units: ["passthrough"],
  });
  expect(copied.status).toBe(409);
  expect((await copied.json()).detail).toContain("proxy_read_timeout");
});

test("a tighter front at scheduled execution refuses the previously reviewed promotion", async () => {
  const api = await publishApi(cp, { backendUrl, subscribe: false, policy: stream(240) });
  const path = "/api/resources/" + api.resourceId;
  const preview = await (await cp.call("GET", path + "/promotion-preview?to=test", { cookie })).json();
  const due = Date.now() + 120000;
  const response = await command(path + "/promotion-schedules", {
    environment: "test", backendUrl, reviewDigest: preview.reviewDigest, dueAt: new Date(due).toISOString(),
  });
  expect(response.status).toBe(202);
  target("test").config.nginx = { proxyReadTimeoutSec: 200 };
  await duePromotions(cp.app, due);
  const history = await cp.call("GET", path + "/promotion-schedules?environment=test", { cookie });
  expect((await history.json()).latest.state).toBe("refused");
});

test("a tighter front between queue and activation rolls back placements and releases", async () => {
  const response = await publish(stream(600));
  expect(response.status).toBe(202);
  const { id, resourceId } = await response.json();
  target("dev").config.nginx = {};
  runOperations(cp.app);
  expect(cp.app.db.query("SELECT state,error FROM operation WHERE id=?").get(id)).toEqual({
    state: "retrying", error: expect.stringContaining("proxy_read_timeout"),
  });
  for (const table of ["release", "route_gateway", "policy_entry"])
    expect(cp.app.db.query(`SELECT 1 FROM ${table} WHERE resource_id=?`).get(resourceId)).toBeNull();
});

test("a failed reconfiguration keeps the prior live release, its gateways and its policy", async () => {
  const api = await publishApi(cp, { backendUrl, subscribe: false, policy: stream(30) });
  const path = "/api/resources/" + api.resourceId;
  const read = () => cp.app.db.query(`
    SELECT l.id, g.target_id, p.value_json FROM release l
    JOIN route_gateway g USING(resource_id, environment)
    JOIN policy_entry p USING(resource_id, environment)
    WHERE l.state='converged' AND l.resource_id=? AND p.unit_key='passthrough'
  `).all(api.resourceId);
  const before = read();
  expect(before).toHaveLength(1);
  const current = await cp.call("GET", path, { cookie });
  const queued = await command(path + "/configure", { environment: "dev", policy: stream(600) },
    { "if-match": current.headers.get("etag")! });
  expect(queued.status).toBe(202);
  const id = (await queued.json()).id;
  target("dev").config.nginx = {};
  runOperations(cp.app);
  expect(cp.app.db.query("SELECT error FROM operation WHERE id=?").get(id)).toEqual({
    error: expect.stringContaining("proxy_read_timeout"),
  });
  expect(read()).toEqual(before);
});

test("removing a local timeout cannot expose an incompatible inherited value", async () => {
  const api = await publishApi(cp, { backendUrl, subscribe: false, policy: { timeoutMs: 20000 } });
  target("dev").config.nginx = { proxyReadTimeoutSec: 160 };
  await addGlobalRule(cp, "timeoutMs", 180000);
  const path = "/api/resources/" + api.resourceId + "/policy/units/timeoutMs";
  const removed = await cp.call("DELETE", path, { cookie: await cp.login("alice") });
  expect(removed.status).toBe(409);
  expect((await removed.json()).detail).toContain("proxy_read_timeout");
});

test("unit edits and inherited global timeouts cannot bypass checks on live placements", async () => {
  target("dev").config.nginx = { proxyReadTimeoutSec: 150 };
  const api = await publishApi(cp, { backendUrl, subscribe: false });
  const path = "/api/resources/" + api.resourceId + "/policy/units/passthrough";
  const edit = await cp.call("PUT", path, { cookie, body: { value: { websocket: true, streamIdleTimeoutSec: 151 } } });
  expect(edit.status).toBe(400);
  expect((await edit.json()).detail).toContain("proxy_read_timeout");
  const global = await cp.call("POST", "/api/policy/global/rules", {
    cookie: await cp.login("alice"), body: { unit: "timeoutMs", value: 150001, confirm: true },
  });
  expect(global.status).toBe(409);
  expect((await global.json()).detail).toContain("proxy_read_timeout");
});
