import { expect, setSystemTime, test } from "bun:test";
import {
  makeCp,
  MINI_SPEC,
  poll,
  publishApi,
  prepareEnvironment,
  promote,
  setFleetSettings,
  type TestCp,
} from "./helpers.ts";
import { activities, DAY, runInactivity } from "../control-plane/src/inactivity.ts";
import { notificationsFor } from "../control-plane/src/notifications.ts";
import type { TelemetrySeries } from "../shared/telemetry.ts";
import { coverage, history, sweep, handoff, checkedSweep } from "./inactivity-fixtures.ts";

const backendUrl = "http://example.test";
const day = (n: number) => Date.now() + n * DAY;

const minute = () => Math.floor(Date.now() / 60000) * 60000;
const empty = () => ({ completeBeforeMs: minute(), droppedSeries: 0, droppedWindows: 0, windows: [] });
const sequences = new WeakMap<TestCp, Map<string, number>>();
function batch(cp: TestCp, token = cp.token, run = "run_test", check = 0) {
  if (!sequences.has(cp)) sequences.set(cp, new Map());
  const seqs = sequences.get(cp)!;
  const seq = (seqs.get(token + run) ?? 0) + 1;
  seqs.set(token + run, seq);
  return { seq, check, more: false, lost: false, calls: [] };
}
async function confirmFleet(cp: TestCp) {
  const target = cp.app.db
    .query<{ id: string }, []>("SELECT id FROM target WHERE environment='dev' ORDER BY name")
    .get()!;
  const digest = cp.app.gatewayConfig.forTarget("dev", target.id).digest;
  for (const i of cp.instances.filter((i) => i.environment === "dev"))
    expect(
      (
        await poll(cp, {
          token: i.token,
          activeDigest: digest,
          usage: batch(cp, i.token),
          telemetry: empty(),
        })
      ).payload?.unchanged,
    ).toBe(true);
  return digest;
}

function series(
  resourceId: string,
  subscriptionId: string,
  outcome: TelemetrySeries["outcome"] = "ok",
): TelemetrySeries {
  return {
    resourceId,
    subscriptionId,
    outcome,
    count: 1,
    status: 200,
    bytesIn: 1,
    bytesOut: 1,
    durationMsMax: 1,
    durationMsSum: 1,
    buckets: [],
    gatewayBuckets: [],
    backendMsSum: 0,
    backendCount: 0,
  };
}

test("poll activity survives retention and replay, and separates a product from its members", async () => {
  const cp = makeCp();
  try {
    const a = await publishApi(cp, { backendUrl, basePath: "/a" });
    const b = await publishApi(cp, { backendUrl, basePath: "/b", subscribe: false });
    cp.app.db.run("INSERT INTO product_member(product_id,resource_id) VALUES(?,?)", [
      a.productId,
      b.resourceId,
    ]);
    const now = Date.now();
    const send = (at: number, series: TelemetrySeries[], droppedSeries = 0) =>
      poll(cp, {
        activeDigest: "live",
        telemetry: {
          droppedSeries,
          droppedWindows: 0,
          windows: [{ windowStart: new Date(at).toISOString(), series }],
        },
      });
    const at = now - 120000;
    expect(
      (
        await send(at, [
          series(a.resourceId, a.subscriptionId!, "cache-hit"),
          series(b.resourceId, "", "bad-key"),
        ])
      ).response.status,
    ).toBe(200);
    await send(at - 60000, [series(a.resourceId, a.subscriptionId!)]);
    cp.app.telemetry.flushNow();
    cp.app.db.run("DELETE FROM telemetry_rollup");
    cp.restart();
    const row = (id: string) => activities(cp.app, Date.now(), "WHERE id=?", [id])[0]!;
    expect(row(a.resourceId).last_used).toBe(at);
    expect(row(a.subscriptionId!).last_used).toBe(at);
    expect(row(b.resourceId).last_used).toBeNull();
    await send(at + 1000, [series(b.resourceId, "", "upstream-error")]);
    expect(row(b.resourceId).last_used).toBe(at + 1000);
    expect(row(a.subscriptionId!).last_used).toBe(at);
    expect(row(a.resourceId).observed).toBeNull();
    await confirmFleet(cp);
    expect(row(a.resourceId).observed).not.toBeNull();
    setFleetSettings(cp, { telemetry: false });
    await send(at, []);
    expect(row(a.resourceId).observed).toBeNull();
  } finally {
    cp.close();
  }
});

test("observation only, recipient scope, deadlines, config removal and independent recovery", async () => {
  const cp = makeCp();
  try {
    const a = await publishApi(cp, { backendUrl });
    const { app } = cp;
    const admin = await cp.login("alice");
    const list = async (cookie: string) =>
      (await (await cp.call("GET", "/api/inactivity", { cookie })).json()).items;
    expect(app.config.inactivity).toEqual({
      enabled: false,
      idleDays: 180,
      warningDays: 30,
      suspendedDays: 90,
      finalDays: 30,
    });
    expect(await list(a.pavel)).toHaveLength(1);
    expect(await list(a.clara)).toHaveLength(1);
    expect(await list(admin)).toHaveLength(2);
    expect(sweep(cp, day(178))).toBe(0);
    app.config.inactivity.enabled = true;
    expect(runInactivity(app, day(182))).toBe(0); // stale
    expect(sweep(cp, day(179))).toBe(0);
    expect(sweep(cp, day(180) + 1000)).toBe(2);
    expect(sweep(cp, day(209))).toBe(0);
    const mail = notificationsFor(app, ["application_orders"], 20, "clara").filter(
      (m) => m.kind === "inactivity.warning",
    );
    expect(mail).toHaveLength(1);
    expect(mail[0]!.href).toBe("/usage?id=" + a.subscriptionId);
    expect(mail[0]!.title).toContain(a.name);
    const before = (await poll(cp)).config!;
    expect(before.routes).toHaveLength(1);
    expect(before.subscriptions).toHaveLength(1);
    coverage(cp, day(211), day(-1));
    expect(sweep(cp, day(211))).toBe(2);
    const suspended = (await poll(cp)).config!;
    expect(suspended.routes).toHaveLength(0);
    expect(suspended.subscriptions).toHaveLength(0);
    const restore = async (cookie: string, kind: string, id: string, notice: string) =>
      cp.call("POST", "/api/inactivity/" + kind + "/" + id + "/restore", { cookie, body: { notice } });
    const grant = (await list(a.clara))[0];
    const api = (await list(a.pavel))[0];
    expect(grant.stage).toBe("suspended");
    expect((await restore(a.pavel, "subscription", grant.id, grant.notice_id)).status).toBe(403);
    expect((await restore(a.clara, "api", api.id, api.notice_id)).status).toBe(403);
    app.config.inactivity.enabled = false;
    expect((await restore(a.pavel, "api", api.id, api.notice_id)).status).toBe(200);
    const partial = (await poll(cp)).config!;
    expect(partial.routes).toHaveLength(1);
    expect(partial.subscriptions).toHaveLength(0);
    expect((await restore(a.clara, "subscription", grant.id, grant.notice_id)).status).toBe(200);
    expect((await restore(a.clara, "subscription", grant.id, grant.notice_id)).status).toBe(409);
    expect((await poll(cp)).config!.digest).toBe(before.digest);
  } finally {
    cp.close();
  }
});

test("a late sweep gives full notice and only the current admin confirmation deletes a version", async () => {
  const cp = makeCp();
  try {
    const a = await publishApi(cp, { backendUrl });
    const { app } = cp;
    const admin = await cp.login("alice");
    app.config.inactivity.enabled = true;
    sweep(cp, day(181));
    sweep(cp, day(212));
    sweep(cp, day(213));
    sweep(cp, day(301));
    const find = () => activities(app, Date.now(), "WHERE kind='api'")[0]!;
    expect(find().final_notice).toBeNull();
    sweep(cp, day(340));
    expect(find().deadline! - find().final_notice!).toBe(30 * DAY);
    expect(activities(app, day(400), "WHERE kind='subscription'")[0]!.stage).toBe("suspended");
    expect(runInactivity(app, day(400))).toBe(0);
    const remove = (cookie: string, name: string, confirmation: string) =>
      cp.call("POST", "/api/inactivity/api/" + a.resourceId + "/delete", {
        cookie,
        body: { name, confirmation },
      });
    expect((await cp.call("DELETE", "/api/resources/" + a.resourceId, { cookie: admin })).status).toBe(409);
    expect((await remove(admin, a.name, "")).status).toBe(409);
    app.db.run("UPDATE usage_activity SET deadline=? WHERE kind='api'", [day(-1)]);
    coverage(cp, Date.now(), day(-400));
    const review = async () =>
      (await (await cp.call("GET", "/api/inactivity?stage=review", { cookie: admin })).json()).items[0]
        .impact;
    const page = await (await cp.call("GET", "/api/inactivity?stage=review", { cookie: admin })).json();
    const confirmation = page.items[0].impact.confirmation;
    expect((await remove(a.pavel, a.name, confirmation)).status).toBe(403);
    expect((await remove(admin, "wrong", confirmation)).status).toBe(400);
    expect((await remove(admin, a.name, "stale")).status).toBe(409);
    expect(
      (
        await cp.call("POST", "/api/resources/" + a.resourceId + "/revisions", {
          cookie: a.pavel,
          body: { spec: { ...MINI_SPEC, info: { title: "draft", version: "2" } } },
        })
      ).status,
    ).toBe(201);
    coverage(cp, Date.now(), day(-400));
    expect((await remove(admin, a.name, confirmation)).status).toBe(409);
    const fresh = await review();
    expect(fresh.revisions).toHaveLength(2);
    app.db.run("UPDATE revision SET original=original||' ' WHERE resource_id=? AND rev=2", [a.resourceId]);
    coverage(cp, Date.now(), day(-400));
    expect((await remove(admin, a.name, fresh.confirmation)).status).toBe(409);
    const ready = await review();
    app.db.run("UPDATE gateway_instance SET last_seen_at=NULL");
    expect((await remove(admin, a.name, ready.confirmation)).status).toBe(409);
    coverage(cp, Date.now(), day(-400));
    expect((await remove(admin, a.name, ready.confirmation)).status).toBe(204);
    expect(find()).toBeUndefined();
    expect(activities(app, Date.now(), "WHERE kind='subscription'")[0]!.stage).toBe("suspended");
  } finally {
    cp.close();
  }
});

test("warning is atomic with the outbox, then use and Keep active cancel independently", async () => {
  const cp = makeCp();
  try {
    const a = await publishApi(cp, { backendUrl });
    const { app } = cp;
    app.config.inactivity.enabled = true;
    const start = day(-182);
    app.db.run("UPDATE release SET released_at=?", [new Date(start).toISOString()]);
    app.db.run("UPDATE usage_activity SET since_ms=?", [start]);
    history(cp, start);
    app.db
      .run(`CREATE TRIGGER reject_notice BEFORE INSERT ON integration_event WHEN NEW.kind='inactivity.warning'
      BEGIN SELECT RAISE(ABORT,'mail unavailable'); END`);
    expect(() => runInactivity(app)).toThrow("mail unavailable");
    expect(app.db.query("SELECT 1 FROM usage_activity WHERE warned IS NOT NULL").get()).toBeNull();
    app.db.run("DROP TRIGGER reject_notice");
    expect(runInactivity(app)).toBe(2);
    const warning = activities(app, Date.now(), "WHERE kind='subscription'")[0]!;
    const keep = await cp.call("POST", "/api/inactivity/subscription/" + warning.id + "/restore", {
      cookie: a.clara,
      body: { notice: warning.notice_id },
    });
    expect(keep.status).toBe(200);
    expect(app.db.query("SELECT warned FROM usage_activity WHERE kind='subscription'").get()).toEqual({
      warned: null,
    });
    await poll(cp, {
      activeDigest: "live",
      telemetry: {
        droppedSeries: 0,
        droppedWindows: 0,
        windows: [{ windowStart: new Date(day(-1)).toISOString(), series: [series(a.resourceId, "")] }],
      },
    });
    expect(sweep(cp, day(32))).toBe(1);
    expect(activities(app, day(32), "WHERE kind='api'")[0]).toMatchObject({ stage: "used", warned: null });
    expect(
      notificationsFor(app, ["application_platform"], 20, "pavel").find(
        (n) => n.kind === "inactivity.warning",
      )!.href,
    ).toBeNull();
    expect((await poll(cp)).config!.routes).toHaveLength(1);
  } finally {
    cp.close();
  }
});

test("late use blocks final review and a revoked grant cannot be restored", async () => {
  const cp = makeCp();
  try {
    const a = await publishApi(cp, { backendUrl });
    cp.app.config.inactivity.enabled = true;
    sweep(cp, day(181));
    sweep(cp, day(212));
    const grant = activities(cp.app, day(212), "WHERE kind='subscription'")[0]!;
    cp.app.db.run("UPDATE usage_activity SET last_used=? WHERE kind='api'", [day(210)]);
    expect(sweep(cp, day(400))).toBe(0);
    expect(activities(cp.app, day(400), "WHERE kind='api'")[0]!.stage).toBe("late-use");
    expect((await cp.call("DELETE", "/api/subscriptions/" + grant.id, { cookie: a.pavel })).ok).toBe(true);
    expect(
      (
        await cp.call("POST", "/api/inactivity/subscription/" + grant.id + "/restore", {
          cookie: a.clara,
          body: { notice: grant.notice_id },
        })
      ).status,
    ).toBe(404);
    expect((await poll(cp)).config!.subscriptions).toHaveLength(0);
  } finally {
    cp.close();
  }
});

test("chart drops do not interrupt dedicated observation", async () => {
  const cp = makeCp();
  try {
    const a = await publishApi(cp, { backendUrl });
    const admin = await cp.login("alice");
    const { app } = cp;
    const ago = day(-182);
    const digest = await confirmFleet(cp);
    history(cp, ago);
    runInactivity(app);
    const unused = await (
      await cp.call("GET", "/api/inactivity?stage=idle&limit=1", { cookie: admin })
    ).json();
    expect(unused.items).toHaveLength(1);
    expect(unused.total).toBe(2);
    expect(unused.nextCursor).toBeTruthy();
    const linked = await (
      await cp.call("GET", "/api/inactivity?resource=" + a.resourceId, { cookie: admin })
    ).json();
    expect(linked.items.map((row: { id: string }) => row.id)).toEqual([a.subscriptionId]);
    const lossAt = minute() + 65000;
    setSystemTime(lossAt);
    coverage(cp, lossAt - 1000);
    await poll(cp, { activeDigest: digest, usage: batch(cp), telemetry: { ...empty(), droppedSeries: 1 } });
    app.config.inactivity.enabled = true;
    expect(runInactivity(app)).toBe(2);
    expect(
      activities(app, Date.now(), "").every(
        (item) => item.stage === "warned" && item.verified_ms >= 182 * DAY,
      ),
    ).toBe(true);
  } finally {
    setSystemTime();
    cp.close();
  }
});

test("a call in another environment protects the API but cannot protect the development key", async () => {
  const cp = makeCp();
  try {
    const a = await publishApi(cp, { backendUrl });
    await prepareEnvironment(cp, a.pavel, a.resourceId, "test", "/test-usage", backendUrl);
    const promotion = await promote(cp, a.pavel, a.resourceId, "test");
    expect(promotion.status).toBeLessThan(300);
    const other = cp.instances.find((i) => i.environment === "test")!;
    const at = day(-1);
    const response = await poll(cp, {
      token: other.token,
      activeDigest: "live",
      telemetry: {
        droppedSeries: 0,
        droppedWindows: 0,
        windows: [
          { windowStart: new Date(at).toISOString(), series: [series(a.resourceId, a.subscriptionId!)] },
        ],
      },
    });
    expect(response.response.ok).toBe(true);
    const rows = activities(cp.app, Date.now(), "");
    expect(rows.find((r) => r.kind === "api")).toMatchObject({
      stage: "used",
      environments: "dev, test",
      last_used: at,
    });
    expect(rows.find((r) => r.kind === "subscription")).toMatchObject({
      environments: "dev",
      last_used: null,
    });
  } finally {
    cp.close();
  }
});

test("use of one member preserves the consumer key when the other API is suspended", async () => {
  const cp = makeCp();
  try {
    const a = await publishApi(cp, { backendUrl, basePath: "/in-use" });
    const b = await publishApi(cp, { backendUrl, basePath: "/idle", subscribe: false });
    const { app } = cp;
    app.db.run("INSERT INTO product_member(product_id,resource_id) VALUES(?,?)", [a.productId, b.resourceId]);
    const start = day(-192);
    await poll(cp, {
      activeDigest: "live",
      telemetry: {
        droppedSeries: 0,
        droppedWindows: 0,
        windows: [
          { windowStart: new Date(day(-1)).toISOString(), series: [series(a.resourceId, a.subscriptionId!)] },
        ],
      },
    });
    history(cp, start);
    app.config.inactivity.enabled = true;
    expect(runInactivity(app)).toBe(1);
    handoff(cp, Date.now());
    expect(sweep(cp, day(31))).toBe(1);
    const after = (await poll(cp)).config!;
    expect(after.routes.map((r) => r.resourceId)).toEqual([a.resourceId]);
    expect(after.subscriptions.map((s) => s.id)).toEqual([a.subscriptionId!]);
    expect((await cp.call("GET", "/api/catalog/" + b.resourceId, { cookie: a.clara })).status).toBe(404);
  } finally {
    cp.close();
  }
});

test("179 days survive control-plane and rolling restarts, loss, heartbeat gaps and re-release", async () => {
  const cp = makeCp();
  try {
    const a = await publishApi(cp, { backendUrl });
    const digest = await confirmFleet(cp);
    const start = minute() - 179 * DAY;
    history(cp, start);
    coverage(cp, minute(), start);
    runInactivity(cp.app, minute());
    cp.restart();
    const { app } = cp;
    const items = () => activities(app, Date.now(), "");
    const preserved = () => expect(items().map((i) => i.verified_ms)).toEqual([179 * DAY, 179 * DAY]);
    await poll(cp, {
      activeDigest: digest,
      runId: "restarted",
      usage: batch(cp, cp.token, "restarted"),
      telemetry: empty(),
    });
    preserved();
    const lost = { ...empty(), droppedSeries: 1 };
    await poll(cp, {
      activeDigest: digest,
      runId: "restarted",
      usage: batch(cp, cp.token, "restarted"),
      telemetry: lost,
    });
    preserved();
    app.db.run("UPDATE gateway_instance SET last_seen_at=?", [new Date(Date.now() - 31000).toISOString()]);
    await poll(cp, {
      activeDigest: digest,
      runId: "restarted",
      usage: batch(cp, cp.token, "restarted"),
      telemetry: lost,
    });
    preserved();
    const result = await cp.call("POST", "/api/resources/" + a.resourceId + "/releases", {
      cookie: a.pavel,
      body: { revision: 1, environment: "dev" },
    });
    expect(result.status).toBe(202);
    await confirmFleet(cp);
    preserved();
    app.config.inactivity.enabled = true;
    const resumed = Date.now();
    coverage(cp, resumed + DAY - 1, resumed);
    expect(runInactivity(app, resumed + DAY - 1)).toBe(0);
    expect(sweep(cp, resumed + DAY)).toBe(2);
    const notices = items().map((i) => i.notice_id);
    await poll(cp, {
      activeDigest: digest,
      runId: "rolling",
      usage: batch(cp, cp.token, "rolling"),
      telemetry: empty(),
    });
    runInactivity(app);
    expect(items().map((i) => i.notice_id)).toEqual(notices);
    expect(items().every((i) => i.stage === "warned")).toBe(true);
  } finally {
    cp.close();
  }
});

test("retiring a blind replica cannot confer 240 days from the surviving peer", async () => {
  const cp = makeCp();
  try {
    await publishApi(cp, { backendUrl });
    const { app } = cp;
    const admin = await cp.login("alice");
    const digest = await confirmFleet(cp);
    history(cp, day(-240));
    const other = cp.instances.find((i) => i.environment === "dev" && i.token !== cp.token)!;
    await poll(cp, {
      token: other.token,
      activeDigest: digest,
      activationBlocked: "unable to activate",
      usage: batch(cp, other.token),
      telemetry: empty(),
    });
    app.config.inactivity.enabled = true;
    expect(runInactivity(app)).toBe(0);
    expect((await cp.call("DELETE", "/api/instances/" + other.id, { cookie: admin })).ok).toBe(true);
    expect(runInactivity(app)).toBe(0);
    await poll(cp, { activeDigest: digest, usage: batch(cp), telemetry: empty() });
    expect(runInactivity(app)).toBe(0);
    expect(activities(app, Date.now(), "").every((i) => i.verified_ms === 0 && !i.warned)).toBe(true);
  } finally {
    cp.close();
  }
});

test("undrained reports and stale digests hold the warning until delayed use cancels it", async () => {
  const cp = makeCp();
  try {
    const a = await publishApi(cp, { backendUrl });
    const digest = await confirmFleet(cp);
    const { app } = cp;
    app.config.inactivity.enabled = true;
    history(cp, day(-240));
    expect(sweep(cp, day(-31))).toBe(2);
    coverage(cp, Date.now());
    await poll(cp, { activeDigest: "old", usage: batch(cp), telemetry: empty() });
    expect(runInactivity(app)).toBe(0);
    await confirmFleet(cp);
    coverage(cp, Date.now(), day(-240));
    await poll(cp, {
      activeDigest: digest,
      usage: { ...batch(cp), more: true },
      telemetry: { ...empty(), completeBeforeMs: null },
    });
    expect(runInactivity(app)).toBe(0);
    expect(activities(app, Date.now(), "").every((i) => i.stage === "warned" && i.checked === -1)).toBe(true);
    const windowStart = new Date(minute() - 180000).toISOString();
    const reply = await poll(cp, {
      activeDigest: digest,
      telemetry: {
        ...empty(),
        windows: [{ windowStart, series: [series(a.resourceId, a.subscriptionId!)] }],
      },
    });
    // Seen at once, acknowledged when stored.
    expect(reply.payload?.acceptedWindows).toEqual([]);
    expect(runInactivity(app)).toBe(2);
    expect(
      activities(app, Date.now(), "").every((i) => i.stage === "used" && !i.suspended && !i.warned),
    ).toBe(true);
    expect((await poll(cp)).config!.routes).toHaveLength(1);
  } finally {
    cp.close();
  }
});

test("suspension retention starts with fresh acknowledgement from every current replica", async () => {
  const cp = makeCp();
  try {
    await publishApi(cp, { backendUrl });
    const { app } = cp;
    const old = await confirmFleet(cp);
    app.config.inactivity.enabled = true;
    history(cp, day(-380));
    sweep(cp, day(-198));
    sweep(cp, day(-166));
    const row = () => activities(app, Date.now(), "WHERE kind='api'")[0]!;
    expect(row().suspended).toBeTruthy();
    expect(runInactivity(app)).toBe(0);
    expect(row().confirmed_ms).toBeNull();
    const changed = await poll(cp, { activeDigest: old, telemetry: empty() });
    expect(changed.config!.routes).toHaveLength(0);
    await poll(cp, { activeDigest: changed.payload!.digest, telemetry: empty() });
    expect(runInactivity(app)).toBe(0);
    await confirmFleet(cp);
    expect(sweep(cp, day(1))).toBe(1);
    expect(row().deadline! - row().confirmed_ms!).toBe(90 * DAY);
    expect(runInactivity(app, day(160))).toBe(0);
    expect(row().final_notice).toBeNull();
    expect(sweep(cp, day(161))).toBe(1);
    expect(row().deadline! - row().final_notice!).toBe(30 * DAY);
    expect(activities(app, day(200), "WHERE kind='api'")[0]!.stage).toBe("final");
  } finally {
    cp.close();
  }
});

test("real relay gates grace, retries idempotently and never uses the simulated transport", async () => {
  const { runInactivityMail } = await import("../control-plane/src/inactivity-mail.ts");
  const { runIntegrationEvents } = await import("../control-plane/src/integrations.ts");
  const { loadConfig } = await import("../control-plane/src/config.ts");
  const cp = makeCp();
  try {
    await publishApi(cp, { backendUrl });
    const { app } = cp;
    const policy = { ...app.config.inactivity, enabled: true };
    expect(() =>
      loadConfig({ authProviders: ["dev"], inactivity: policy, inactivityMail: undefined }),
    ).toThrow("INACTIVITY_MAIL_URL");
    expect(() =>
      loadConfig({
        authProviders: ["dev"],
        inactivity: policy,
        inactivityMail: { url: "http://example.test", token: "test" },
      }),
    ).toThrow("HTTPS");
    app.config.inactivityMail = { url: "https://mail.example.test", token: "test" };
    app.config.inactivity = policy;
    app.db.run("UPDATE principal SET email=id||'@example.test'");
    history(cp, day(-241));
    coverage(cp, day(-60));
    expect(runInactivity(app, day(-60))).toBe(2);
    runIntegrationEvents(app);
    const attempts: string[] = [];
    const send = async (url: string, options: RequestInit) => {
      const headers = new Headers(options.headers);
      const message = JSON.parse(String(options.body));
      expect(url).toBe("https://mail.example.test");
      expect(headers.get("authorization")).toBe("Bearer test");
      expect(message.to.length).toBeGreaterThan(0);
      expect(message.body).toContain("/usage?id=");
      attempts.push(headers.get("idempotency-key")!);
      return new Response(null, { status: attempts.length <= 2 ? 503 : 202 });
    };
    await runInactivityMail(app, send);
    expect(attempts).toHaveLength(2);
    coverage(cp, Date.now());
    expect(runInactivity(app)).toBe(0);
    expect(activities(app, Date.now(), "").every((i) => !i.deadline && !i.suspended)).toBe(true);
    app.db.run("UPDATE integration_event SET next_attempt_at=NULL WHERE kind='inactivity.warning'");
    app.config.inactivity.enabled = false;
    await runInactivityMail(app, send);
    expect(attempts).toHaveLength(2);
    app.config.inactivity.enabled = true;
    await runInactivityMail(app, send);
    expect(attempts.slice(2)).toEqual(attempts.slice(0, 2));
    expect(activities(app, Date.now(), "").every((i) => i.deadline! - i.delivered_ms! === 30 * DAY)).toBe(
      true,
    );
    expect(
      notificationsFor(app, ["application_orders"], 20, "clara").find((n) => n.kind === "inactivity.warning"),
    ).toMatchObject({
      simulated: false,
      state: "delivered",
    });
    expect(runInactivity(app)).toBe(0);
  } finally {
    cp.close();
  }
});

test("weekly rolling deployments reach warning and suspension with a full grace period", async () => {
  const cp = makeCp();
  try {
    await publishApi(cp, { backendUrl });
    const { app } = cp;
    app.config.inactivity.enabled = true;
    const start = minute() + 60000;
    setSystemTime(start);
    const digest = await confirmFleet(cp);
    const replicas = cp.instances.filter((i) => i.environment === "dev");
    const runs = replicas.map(() => "run_test");
    const rows = () => activities(app, Date.now(), "ORDER BY kind");
    const transitions: number[] = [];
    for (let week = 1; week <= 31; week++) {
      const now = start + week * 7 * DAY;
      setSystemTime(now);
      // Compress the healthy intervening heartbeats. The final poll and each change of
      // process identity go through the authenticated route, including the actual digest.
      app.db.run("UPDATE gateway_instance SET last_seen_at=?", [new Date(now - 5000).toISOString()]);
      for (const [i, replica] of replicas.entries()) {
        const reply = await poll(cp, {
          token: replica.token,
          runId: runs[i],
          usage: batch(cp, replica.token, runs[i]),
          activeDigest: digest,
          telemetry: empty(),
        });
        expect(reply.payload?.unchanged).toBe(true);
      }
      let moved = runInactivity(app);
      if (rows().some((r) => r.check_id)) {
        for (const [i, replica] of replicas.entries()) {
          const ask = await poll(cp, {
            token: replica.token,
            runId: runs[i],
            activeDigest: digest,
            usage: batch(cp, replica.token, runs[i]),
          });
          await poll(cp, {
            token: replica.token,
            runId: runs[i],
            activeDigest: digest,
            usage: batch(cp, replica.token, runs[i], ask.payload!.usageCheck),
          });
        }
        moved += runInactivity(app);
      }
      if (moved) {
        transitions.push(week * 7);
        handoff(cp, now);
      }
      if (rows().every((r) => r.suspended)) break;
      const n = week % replicas.length;
      const notices = rows().map((r) => r.notice_id);
      runs[n] = "replacement-" + week;
      setSystemTime(now + 5000);
      await poll(cp, {
        token: replicas[n]!.token,
        activeDigest: digest,
        runId: runs[n],
        usage: batch(cp, replicas[n]!.token, runs[n]),
        telemetry: empty(),
      });
      runInactivity(app);
      expect(rows().map((r) => r.notice_id)).toEqual(notices);
    }
    expect(transitions).toEqual([182, 217]);
    expect(rows().map((r) => r.stage)).toEqual(["suspended", "suspended"]);
    expect(rows().every((r) => r.suspended! - r.warned! >= 30 * DAY)).toBe(true);
  } finally {
    setSystemTime();
    cp.close();
  }
});

test("a two-hour reporting outage pauses a pending warning and preserves earlier grace", async () => {
  const cp = makeCp();
  try {
    await publishApi(cp, { backendUrl });
    const { app } = cp;
    app.config.inactivity.enabled = true;
    const began = day(-31);
    history(cp, began - 181 * DAY);
    expect(sweep(cp, began)).toBe(2);
    const pausedAt = began + 29 * DAY;
    expect(sweep(cp, pausedAt)).toBe(0);
    const resumed = pausedAt + 7200000;
    expect(runInactivity(app, resumed)).toBe(0);
    coverage(cp, resumed, resumed);
    expect(sweep(cp, began + 30 * DAY + 120000)).toBe(0);
    expect(activities(app, resumed + DAY, "").every((i) => i.stage === "warned")).toBe(true);
    expect(sweep(cp, resumed + DAY + 120000)).toBe(2);
    expect(activities(app, resumed + DAY + 120000, "").every((i) => i.stage === "suspended")).toBe(true);
  } finally {
    cp.close();
  }
});

test("no recipients and a superseded delivery cannot authorize enforcement", async () => {
  const { runInactivityMail } = await import("../control-plane/src/inactivity-mail.ts");
  const cp = makeCp();
  try {
    const a = await publishApi(cp, { backendUrl, subscribe: false });
    const { app } = cp;
    app.config.inactivity.enabled = true;
    app.config.inactivityMail = { url: "https://mail.example.test", token: "test" };
    history(cp, day(-181));
    expect(runInactivity(app)).toBe(1);
    const current = () => activities(app, Date.now(), "WHERE kind='api'")[0]!;
    const notice = current().notice_id;
    app.db.run("UPDATE principal SET email=NULL");
    let calls = 0;
    let restoreStatus = 0;
    const send = async () => {
      calls++;
      restoreStatus = (
        await cp.call("POST", "/api/inactivity/api/" + a.resourceId + "/restore", {
          cookie: a.pavel,
          body: { notice },
        })
      ).status;
      return new Response(null, { status: 202 });
    };
    await runInactivityMail(app, send);
    expect(calls).toBe(0);
    expect(current().deadline).toBeNull();
    app.db.run("UPDATE principal SET email=id||'@example.test'");
    app.db.run("UPDATE integration_event SET next_attempt_at=NULL WHERE id=?", [notice]);
    await runInactivityMail(app, send);
    expect(calls).toBe(1);
    expect(restoreStatus).toBe(200);
    expect(current()).toMatchObject({ deadline: null, delivered_ms: null, warned: null, notice_id: null });
  } finally {
    cp.close();
  }
});

test("schema 40 upgrade keeps last use and suspension but retires simulated deadlines", async () => {
  const { Database } = await import("bun:sqlite");
  const { MIGRATIONS, migrate } = await import("../control-plane/src/db.ts");
  const db = new Database(":memory:");
  try {
    for (const { version, file } of MIGRATIONS) {
      if (version > 40) break;
      db.exec(await Bun.file(new URL("../control-plane/migrations/" + file, import.meta.url)).text());
      db.run("INSERT INTO schema_version VALUES(?,datetime('now'))", [version]);
    }
    db.run(`INSERT INTO usage_activity(kind,id,last_used,warned,suspended,final_notice,deadline,notice_id) VALUES
      ('api','review',1000,100000,200000,300000,400000,'old'),
      ('subscription','warning',2000,110000,NULL,NULL,210000,'simulated')`);
    migrate(db);
    const rows = db.query("SELECT * FROM usage_activity ORDER BY kind").all();
    expect(rows[0]).toMatchObject({
      last_used: 1000,
      warned_last_used: 1000,
      suspended: 200000,
      quiet_ms: 0,
      confirmed_ms: null,
      final_notice: null,
      deadline: null,
      notice_id: null,
    });
    expect(rows[1]).toMatchObject({
      last_used: 2000,
      warned: null,
      quiet_ms: 0,
      deadline: null,
      notice_id: null,
      delivered_ms: null,
    });
  } finally {
    db.close();
  }
});

test("failed final mail blocks review, then the owner receives the full grace before admin approval", async () => {
  const { runInactivityMail } = await import("../control-plane/src/inactivity-mail.ts");
  const cp = makeCp();
  try {
    await publishApi(cp, { backendUrl });
    const { app } = cp;
    app.config.inactivity.enabled = true;
    app.config.inactivityMail = { url: "https://mail.example.test", token: "test" };
    app.db.run("UPDATE principal SET email=id||'@example.test'");
    history(cp, day(-181));
    const at = minute() + 60000;
    let status = 202;
    const send = async () => new Response(null, { status });
    const step = async (t: number) => {
      setSystemTime(t);
      coverage(cp, t);
      checkedSweep(cp, t);
      await runInactivityMail(app, send);
    };
    const api = () => activities(app, Date.now(), "WHERE kind='api'")[0]!;
    await step(at);
    expect(api().deadline).toBe(at + 30 * DAY);
    await step(at + 31 * DAY);
    expect(api().confirmed_ms).toBeNull();
    await step(at + 32 * DAY);
    expect(api().deadline).toBe(at + 122 * DAY);
    status = 503;
    await step(at + 122 * DAY);
    expect(api()).toMatchObject({ stage: "final", deadline: null, delivered_ms: null });
    const notice = api().notice_id;
    await step(at + 160 * DAY);
    expect(api()).toMatchObject({ stage: "final", deadline: null, notice_id: notice });
    status = 202;
    await step(at + 161 * DAY);
    expect(api().deadline).toBe(at + 191 * DAY);
    await step(at + 191 * DAY - 1);
    expect(api().stage).toBe("final");
    await step(at + 191 * DAY);
    expect(api().stage).toBe("review");
    expect(activities(app, Date.now(), "WHERE kind='subscription'")[0]!.stage).toBe("suspended");
  } finally {
    setSystemTime();
    cp.close();
  }
});

test("every replica must answer the post-grace check and an open-minute admission cancels both removals", async () => {
  const cp = makeCp();
  try {
    const a = await publishApi(cp, { backendUrl });
    const digest = await confirmFleet(cp);
    const { app } = cp;
    app.config.inactivity.enabled = true;
    history(cp, day(-240));
    sweep(cp, day(-31));
    coverage(cp, Date.now());
    expect(runInactivity(app)).toBe(0);
    const rows = () => activities(app, Date.now(), "");
    expect(rows().every((r) => r.check_id === 1 && !r.suspended)).toBe(true);
    const replicas = cp.instances.filter((i) => i.environment === "dev");
    expect(replicas.length).toBeGreaterThan(1);
    for (const { token } of replicas) {
      const reply = await poll(cp, { token, activeDigest: digest, usage: batch(cp, token) });
      expect(reply.payload?.usageCheck).toBe(1);
      if (token !== cp.token)
        await poll(cp, { token, activeDigest: digest, usage: batch(cp, token, "run_test", 1) });
    }
    expect(runInactivity(app)).toBe(0);
    expect(rows().every((r) => !r.suspended)).toBe(true);
    const usage = {
      ...batch(cp, cp.token, "run_test", 1),
      calls: [{ api: a.resourceId, subscription: a.subscriptionId!, product: a.productId }],
    };
    const reply = await poll(cp, {
      activeDigest: digest,
      usage,
      telemetry: { ...empty(), droppedSeries: 999, completeBeforeMs: null },
    });
    expect(reply.payload?.usageAck).toBe(usage.seq);
    expect(runInactivity(app)).toBe(2);
    const before = rows().map((r) => r.last_used);
    expect(rows().every((r) => r.stage === "used" && !r.warned && !r.suspended && !r.check_id)).toBe(true);
    cp.restart();
    await poll(cp, { activeDigest: digest, usage });
    expect(activities(cp.app, Date.now(), "").map((r) => r.last_used)).toEqual(before);
  } finally {
    cp.close();
  }
});

test("a delayed admission protects the original grant after the product drops one of two members", async () => {
  const cp = makeCp();
  try {
    const a = await publishApi(cp, { backendUrl, basePath: "/original" });
    const b = await publishApi(cp, { backendUrl, basePath: "/remaining", subscribe: false });
    const edit = async (resourceIds: string[]) =>
      expect(
        (
          await cp.call("PUT", "/api/products/" + a.productId + "/members", {
            cookie: a.pavel,
            body: { resourceIds },
          })
        ).ok,
      ).toBe(true);
    await edit([a.resourceId, b.resourceId]);
    const digest = await confirmFleet(cp);
    cp.app.config.inactivity.enabled = true;
    history(cp, day(-240));
    sweep(cp, day(-31));
    coverage(cp, Date.now());
    await edit([b.resourceId]);
    const calls = [{ api: a.resourceId, subscription: a.subscriptionId!, product: a.productId }];
    await poll(cp, { activeDigest: digest, usage: { ...batch(cp), calls } });
    sweep(cp, Date.now());
    const row = (id: string) => activities(cp.app, Date.now(), "WHERE id=?", [id])[0]!;
    expect(row(a.resourceId).stage).toBe("used");
    expect(row(a.subscriptionId!).stage).toBe("used");
    expect(row(b.resourceId).stage).toBe("suspended");
    cp.app.db.run("DELETE FROM route_gateway WHERE resource_id=?", [b.resourceId]);
    await poll(cp, { activeDigest: digest, usage: { ...batch(cp), calls: [{ api: b.resourceId }] } });
    expect(row(b.resourceId).last_used).toBeTruthy();
  } finally {
    cp.close();
  }
});

test("a credible late admission reverses workflow overlays without regranting a revoked key", async () => {
  const cp = makeCp();
  try {
    const a = await publishApi(cp, { backendUrl });
    const digest = await confirmFleet(cp);
    const { app } = cp;
    app.config.inactivity.enabled = true;
    history(cp, day(-240));
    sweep(cp, day(-40));
    sweep(cp, day(-8));
    expect(activities(app, Date.now(), "").every((r) => !!r.suspended)).toBe(true);
    const calls = [{ api: a.resourceId, subscription: a.subscriptionId!, product: a.productId }];
    const send = () => poll(cp, { activeDigest: digest, usage: { ...batch(cp), calls } });
    expect((await send()).payload?.unchanged).toBe(true);
    expect(
      activities(app, Date.now(), "").every((r) => !r.suspended && !r.warned && r.stage === "used"),
    ).toBe(true);
    expect((await cp.call("DELETE", "/api/subscriptions/" + a.subscriptionId, { cookie: a.pavel })).ok).toBe(
      true,
    );
    await send();
    expect(activities(app, Date.now(), "WHERE kind='subscription'")).toHaveLength(0);
    expect((await poll(cp)).config!.subscriptions).toHaveLength(0);
  } finally {
    cp.close();
  }
});

test("dedicated evidence loss outlives healthy polls until scoped admin review starts fresh observation", async () => {
  const cp = makeCp();
  try {
    const a = await publishApi(cp, { backendUrl });
    const digest = await confirmFleet(cp);
    const { app } = cp;
    app.config.inactivity.enabled = true;
    history(cp, day(-240));
    sweep(cp, day(-40));
    await poll(cp, { activeDigest: digest, usage: { ...batch(cp), lost: true } });
    await confirmFleet(cp);
    expect(sweep(cp, Date.now())).toBe(0);
    const cookie = await cp.login("alice");
    const page = async (cookie: string) => (await cp.call("GET", "/api/inactivity", { cookie })).json();
    const hold = (await page(cookie)).holds[0];
    expect(hold.incident).toBeTruthy();
    expect((await page(a.pavel)).holds).toEqual([]);
    const review = (cookie: string, incident: string) =>
      cp.call("POST", "/api/inactivity/targets/" + hold.id + "/review", { cookie, body: { incident } });
    expect((await review(a.pavel, hold.incident)).status).toBe(403);
    expect((await review(cookie, "old")).status).toBe(409);
    expect((await review(cookie, hold.incident)).ok).toBe(true);
    expect((await review(cookie, hold.incident)).status).toBe(409);
    await confirmFleet(cp);
    expect(
      activities(app, Date.now(), "").every((r) => !r.warned && !r.suspended && r.verified_ms < 1000),
    ).toBe(true);
    app.db.run("UPDATE gateway_instance SET last_seen_at=?", [new Date(day(-1)).toISOString()]);
    expect((await page(cookie)).gaps.some((g: { reason: string }) => g.reason === "stale")).toBe(true);
  } finally {
    cp.close();
  }
});

test("skew, chart overflow, partial minutes at sweep and unrelated digest changes still accrue quiet time", async () => {
  const cp = makeCp();
  try {
    const a = await publishApi(cp, { backendUrl, basePath: "/quiet" });
    const b = await publishApi(cp, { backendUrl, basePath: "/changing", subscribe: false });
    const start = minute() + 59500;
    setSystemTime(start);
    const replicas = cp.instances.filter((i) => i.environment === "dev");
    const { app } = cp;
    let digest = await confirmFleet(cp);
    const target = app.db
      .query<{ id: string }, []>("SELECT id FROM target WHERE environment='dev' ORDER BY name")
      .get()!;
    for (let n = 0; n < 20; n++) {
      const t = start + 60000 * n;
      setSystemTime(t + 1000);
      const change = await cp.call("PUT", "/api/products/" + a.productId + "/members", {
        cookie: a.pavel,
        body: { resourceIds: n % 2 ? [a.resourceId] : [a.resourceId, b.resourceId] },
      });
      expect(change.ok).toBe(true);
      const next = app.gatewayConfig.forTarget("dev", target.id).digest;
      expect(next).not.toBe(digest);
      for (const offset of [
        1000, 1250, 6000, 11000, 16000, 21000, 26000, 31000, 36000, 41000, 46000, 51000, 56000, 60000,
      ]) {
        setSystemTime(t + offset);
        for (const { token } of replicas) {
          const result = await poll(cp, {
            token,
            activeDigest: offset === 1000 ? digest : next,
            usage: batch(cp, token),
            telemetry: {
              ...empty(),
              droppedSeries: n + 1,
              completeBeforeMs: offset === 60000 ? minute() + 60000 : offset === 1000 ? null : minute(),
            },
          });
          expect(result.response.ok).toBe(true);
        }
        if (offset === 1000) runInactivity(app);
      }
      digest = next;
    }
    const checkpoint = app.db
      .query<{ quiet_ms: number }, [string]>("SELECT quiet_ms FROM usage_activity WHERE id=?")
      .get(a.resourceId)!;
    expect(checkpoint.quiet_ms).toBeGreaterThanOrEqual(19 * 60000);
    expect(activities(app, Date.now(), "WHERE id=?", [a.resourceId])[0]!.verified_ms).toBe(20 * 60000);
  } finally {
    setSystemTime();
    cp.close();
  }
}, 30000);

test("short processes checkpoint the shared healthy interval before the next timer sweep", async () => {
  const cp = makeCp();
  try {
    await publishApi(cp, { backendUrl });
    const start = Date.now() + 1000;
    setSystemTime(start);
    const digest = await confirmFleet(cp);
    setSystemTime(start + 15000);
    await confirmFleet(cp);
    setSystemTime(start + 20000);
    await poll(cp, { activeDigest: digest, runId: "short", usage: batch(cp, cp.token, "short") });
    expect(activities(cp.app, Date.now(), "").map((r) => r.verified_ms)).toEqual([15000, 15000]);
  } finally {
    setSystemTime();
    cp.close();
  }
});

test("legacy charts cannot prove silence and a preflight cannot reset dedicated evidence", async () => {
  const cp = makeCp();
  try {
    const a = await publishApi(cp, { backendUrl });
    const digest = await confirmFleet(cp);
    const telemetry = {
      ...empty(),
      windows: [
        {
          windowStart: new Date(minute() - 60000).toISOString(),
          series: [{ ...series(a.resourceId, ""), status: 204 }],
        },
      ],
    };
    await poll(cp, { activeDigest: digest, telemetry });
    expect(activities(cp.app, Date.now(), "WHERE kind='api'")[0]).toMatchObject({
      last_used: null,
      observed: null,
    });
    await poll(cp, { activeDigest: digest, telemetry, usage: batch(cp) });
    expect(activities(cp.app, Date.now(), "WHERE kind='api'")[0]!.last_used).toBeNull();
  } finally {
    cp.close();
  }
});

test("late evidence cannot re-publish a withdrawn version or count an unrelated product", async () => {
  const cp = makeCp();
  try {
    const a = await publishApi(cp, { backendUrl });
    const digest = await confirmFleet(cp);
    cp.app.config.inactivity.enabled = true;
    history(cp, day(-240));
    sweep(cp, day(-40));
    sweep(cp, day(-8));
    expect(
      (
        await cp.call("DELETE", "/api/resources/" + a.resourceId + "/releases?environment=dev", {
          cookie: a.pavel,
        })
      ).ok,
    ).toBe(true);
    await poll(cp, {
      activeDigest: digest,
      usage: {
        ...batch(cp),
        calls: [{ api: a.resourceId, subscription: a.subscriptionId!, product: "another" }],
      },
    });
    const rows = activities(cp.app, Date.now(), "");
    expect(rows.find((r) => r.kind === "subscription")?.last_used).toBeNull();
    expect(rows.find((r) => r.kind === "api")?.stage).toBe("late-use");
    expect((await poll(cp)).config!.routes).toHaveLength(0);
  } finally {
    cp.close();
  }
});

test("failed restoration commits the late receipt and keeps the deletion hold", async () => {
  const cp = makeCp();
  try {
    const a = await publishApi(cp, { backendUrl, subscribe: false });
    const digest = await confirmFleet(cp);
    const { app } = cp;
    app.config.inactivity.enabled = true;
    history(cp, day(-240));
    sweep(cp, day(-40));
    sweep(cp, day(-8));
    app.db.run(`CREATE TRIGGER reject_restore AFTER UPDATE OF suspended ON usage_activity
      WHEN OLD.suspended IS NOT NULL AND NEW.suspended IS NULL BEGIN SELECT RAISE(ABORT,'publication rejected'); END`);
    const usage = { ...batch(cp), calls: [{ api: a.resourceId }] };
    const reply = await poll(cp, { activeDigest: digest, usage });
    expect(reply.payload?.usageAck).toBe(usage.seq);
    expect(reply.config?.routes).toHaveLength(0);
    expect(sweep(cp, day(500))).toBe(0);
    expect(activities(app, day(500), "WHERE id=?", [a.resourceId])[0]?.stage).toBe("late-use");
  } finally {
    cp.close();
  }
});

test("a missing sequence creates an incident and an uncommitted report receives no acknowledgement", async () => {
  const cp = makeCp();
  try {
    const a = await publishApi(cp, { backendUrl });
    const digest = await confirmFleet(cp);
    const { app } = cp;
    const usage = { ...batch(cp), calls: [{ api: a.resourceId }] };
    app.db.run(`CREATE TRIGGER fail_receipt BEFORE UPDATE OF last_used ON usage_activity
      BEGIN SELECT RAISE(ABORT,'cannot commit receipt'); END`);
    const failed = await poll(cp, { activeDigest: digest, usage });
    expect(failed.response.ok).toBe(false);
    expect(failed.payload).toBeNull();
    app.db.run("DROP TRIGGER fail_receipt");
    const reply = await poll(cp, { activeDigest: digest, usage });
    expect(reply.payload?.usageAck).toBe(usage.seq);
    expect(activities(app, Date.now(), "WHERE id=?", [a.resourceId])[0]!.last_used).toBeTruthy();
    await poll(cp, { activeDigest: digest, usage: { ...usage, seq: usage.seq + 2, calls: [] } });
    expect(app.db.query("SELECT 1 FROM usage_hold").get()).toBeTruthy();
  } finally {
    cp.close();
  }
});
