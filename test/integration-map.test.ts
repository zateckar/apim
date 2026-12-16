import { expect, test } from "bun:test";
import { makeCp, poll, publishApi } from "./helpers.ts";
import type { IntegrationPage } from "../shared/integrations.ts";

const estate = "/api/management/admin/integrations?environment=dev";
const publisher = "/api/management/applications/application_platform";
const consumer = "/api/management/applications/application_orders";
const map = "/integrations?environment=dev";

test("the management scope is an upper bound and advisory checks are audited", async () => {
  const cp = makeCp();
  try {
    const { pavel, clara, resourceId, key, subscriptionId } = await publishApi(cp, { backendUrl: "https://example.com/private" });
    const admin = await cp.login("alice");
    const get = (cookie: string, path: string) => cp.call("GET", path, { cookie });
    expect((await get(pavel, estate)).status).toBe(403);
    expect((await get(clara, publisher + map)).status).toBe(403);
    expect((await get(admin, estate)).status).toBe(200);
    const objectives = "/api/management/admin/objectives?environment=dev&candidateWire=9999";
    expect((await get(pavel, objectives)).status).toBe(403);
    const metrics = await (await get(admin, objectives)).json();
    expect(metrics.upgrade.issues).toContain("Unsupported wire version");
    expect(metrics.upgrade.ready).toBe(false);
    expect(metrics.traffic.availability).toBeNull();
    expect(metrics.objectives[0].met).toBeNull();
    const monitoring = objectives + "&format=prometheus";
    expect((await get(pavel, monitoring)).status).toBe(403);
    const exportText = await (await get(admin, monitoring)).text();
    expect(exportText).toContain('apim_objective_met{environment="dev",objective="availability",unit="percent"} NaN');
    expect(exportText).toContain('objective="pending_revocations",unit="count"} 1');
    expect((await get(pavel, publisher + map + "&page=-1")).status).toBe(400);
    const profile = "/api/management/admin/quality";
    const set = (cookie: string, checks: string[]) => cp.call("PUT", profile, { cookie, body: { checks } });
    expect((await set(pavel, ["policy"])).status).toBe(403);
    expect((await set(admin, ["__proto__"])).status).toBe(400);
    expect((await set(admin, ["documentation","reliability"])).status).toBe(200);
    cp.restart();
    const page = await (await get(pavel, publisher + map)).json() as IntegrationPage;
    const owned = page.resources.find(r => r.id === resourceId)!;
    expect(owned.quality).toEqual({ passed: 0, total: 2, findings: ["documentation"], unknown: ["reliability"] });
    expect(owned.origins).toEqual(["https://example.com"]);
    expect(owned.consumers[0]?.requests).toBeNull();
    for (const [env, resource, sub, count] of [
      ["dev", resourceId, subscriptionId!, 7], ["test", resourceId, subscriptionId!, 13],
      ["dev", "other", subscriptionId!, 19], ["dev", resourceId, "another", 23],
    ] as const) {
      cp.app.db.run(`INSERT INTO telemetry_rollup (environment, instance_id, run_id, window_start, resource_id,
        subscription_id, outcome, status, count, duration_ms_sum, duration_ms_max, bytes_in, bytes_out, buckets_json)
        SELECT ?, id, 'scope-test', ?, ?, ?, 'ok', 200, ?, 1, 1, 0, 0, '[]' FROM gateway_instance LIMIT 1`,
        [env, new Date(Date.now() - 60000).toISOString(), resource, sub, count]);
    }
    const updated = await (await get(pavel, publisher + map)).json() as IntegrationPage;
    expect(updated.resources.find(r => r.id === resourceId)!.consumers[0]?.requests).toBe(7);
    expect(JSON.stringify(page)).not.toContain(key!);
    expect(JSON.stringify(page)).not.toContain("/private");
    const viewed = await (await get(clara, consumer + map)).json() as IntegrationPage;
    const outside = viewed.resources.find(r => r.id === resourceId)!;
    expect(outside.managed).toBe(false);
    expect(outside.origins).toEqual([]);
    expect(outside.quality).toBeNull();
    expect(cp.app.db.query("SELECT action FROM audit WHERE action='quality.configure'").all()).toHaveLength(1);
  } finally { cp.close(); }
});

test("migration notices deduplicate mail, scope receipts to active consumers, and confer no access", async () => {
  const cp = makeCp();
  try {
    const { pavel, clara, resourceId } = await publishApi(cp, { backendUrl: "https://example.com" });
    const next = await publishApi(cp, { backendUrl: "https://example.com", subscribe: false });
    const root = "/resources/" + resourceId;
    const post = (cookie: string, path: string, body: unknown) => cp.call("POST", path + "?environment=dev", { cookie, body });
    const path = publisher + root + "/migrations";
    const target = { successorId: next.resourceId, targetDate: "2099-01-02" };
    expect((await post(clara, path, target)).status).toBe(403);
    expect((await post(await cp.login("alice"), consumer + root + "/migrations", target)).status).toBe(403);
    expect((await post(pavel, path, { ...target, targetDate: "2099-02-31" })).status).toBe(400);
    const notice = await (await post(pavel, path, target)).json();
    expect(notice.notified).toBe(1);
    const mail = async () => {
      const feed = await (await cp.call("GET", "/api/notifications?applicationId=application_orders", {cookie:clara})).json();
      return feed.items.filter((item: {kind:string}) => item.kind === "migration.announced");
    };
    const [message] = await mail();
    expect(message).toMatchObject({ environment: "dev", href: "/application_orders/dashboard" });
    expect(message.title).not.toContain(notice.id);
    expect((await (await post(pavel, path, target)).json()).repeated).toBe(true);
    expect(cp.app.db.query("SELECT id FROM integration_event WHERE kind='migration.announced'").all()).toHaveLength(1);
    const ack = consumer + root + "/acknowledgements";
    expect((await post(clara, ack, { noticeId: "stale" })).status).toBe(409);
    expect((await post(clara, ack, { noticeId: notice.id })).status).toBe(200);
    const read = async () => {
      const page = await (await cp.call("GET", publisher + map, { cookie: pavel })).json() as IntegrationPage;
      return page.resources.find(r => r.id === resourceId)!.consumers[0]!;
    };
    expect(await read()).toMatchObject({ acknowledged: true, successorAccess: false });
    const replacement = await (await post(pavel, path, { ...target, targetDate: "2099-01-03" })).json();
    expect((await mail()).find((m: {id:string}) => m.id === message.id).href).toBeNull();
    expect((await read()).acknowledged).toBe(false);
    expect(cp.app.db.query("SELECT * FROM migration_notice").all()).toHaveLength(1);
    expect(cp.app.db.query("SELECT * FROM audit WHERE action='migration.announce'").all()).toHaveLength(2);
    expect((await cp.call("DELETE", `/api/resources/${next.resourceId}/releases?environment=dev`, {cookie:pavel})).status).toBe(202);
    expect((await post(clara, ack, { noticeId: replacement.id })).status).toBe(409);
    expect((await mail()).every((m: {href:string|null}) => m.href === null)).toBe(true);
  } finally { cp.close(); }
});

test("simulation is owner and actor scoped, v8 stays unchanged and v9 delivers only fixed decisions", async () => {
  const cp = makeCp();
  try {
    const { pavel, clara, resourceId } = await publishApi(cp, { backendUrl: "https://example.com" });
    const path = publisher + "/resources/" + resourceId + "/simulations";
    const submit = (cookie: string, suffix: string) => cp.call("POST", path + "?environment=dev", {
      cookie, body: { method: "GET", path: suffix, ip: "192.0.2.1" },
    });
    expect((await submit(clara, "/pets")).status).toBe(403);
    expect((await submit(pavel, "/pets?secret=hidden")).status).toBe(400);
    const res = await submit(pavel, "/pets");
    expect(res.status).toBe(202);
    const { id } = await res.json();
    const read = (cookie: string) => cp.call("GET", path + "/" + id + "?environment=dev", { cookie });
    expect((await read(await cp.login("alice"))).status).toBe(404);
    const initial = await poll(cp);
    const digest = initial.payload!.digest;
    const legacy = await poll(cp, { activeDigest: digest });
    expect(legacy.payload!.wireVersion).toBe(8);
    expect(legacy.payload!.simulation).toBeUndefined();
    const next = (decision?: string, activationBlocked?: string) => poll(cp, { rawBody: JSON.stringify({
      wireVersion: 8, acceptsPollVersion: 9, instance: { runId: "test", activeDigest: digest, activationBlocked },
      simulationResult: decision ? { id, decision } : undefined,
    }) });
    expect((await next(undefined, "partial coverage")).payload!.simulation).toBeUndefined();
    const reply = (await next()).payload!;
    expect(reply.wireVersion).toBe(9);
    expect(reply.simulation?.id).toBe(id);
    await next("subscription", "partial coverage");
    expect(await (await read(pavel)).json()).toEqual({ pending: true });
    await next("arbitrary text");
    expect(await (await read(pavel)).json()).toEqual({ pending: true });
    await next("subscription");
    expect(await (await read(pavel)).json()).toMatchObject({ decision: "subscription", digest });
    const admin = await cp.login("alice");
    const change = (cookie: string, mode: string, revision: number) => cp.call("PUT",
      "/api/management/admin/poll-rollout?environment=dev", { cookie, body: { mode, revision } });
    expect((await change(pavel,"paused",0)).status).toBe(403);
    expect((await change(admin,"paused",0)).status).toBe(200);
    expect((await next()).payload!.wireVersion).toBe(9);
    expect((await change(admin,"rollback",0)).status).toBe(409);
    expect((await change(admin,"rollback",1)).status).toBe(200);
    cp.restart();
    expect((await next()).payload!.wireVersion).toBe(8);
    expect(cp.app.db.query("SELECT action FROM audit WHERE action='gateway.rollout'").all()).toHaveLength(2);
  } finally { cp.close(); }
});
