import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { makeCp, MINI_SPEC, publishApi, type TestCp } from "./helpers.ts";
import { notificationsFor } from "../control-plane/src/notifications.ts";
import { emitIntegration, runIntegrationEvents } from "../control-plane/src/integrations.ts";

/**
 * The notification feed, which is the email outbox read as a mailbox.
 *
 * The property that matters most is that it invents nothing: every item corresponds to a message
 * the portal composed about a real decision. The second is that it says what the message is *about*
 * — a feed of opaque `sub_…` ids is a feed nobody reads twice.
 */
let cp: TestCp;

beforeEach(() => {
  cp = makeCp();
});
afterEach(() => {
  cp.close();
});

async function call(method: string, path: string, user: string, body?: unknown, headers: Record<string, string> = {}) {
  return cp.call(method, path, { cookie: await cp.login(user), body, headers });
}

/**
 * Publish an API owned by the platform application and put it in a product of its own, live in
 * DEV — a product with nothing live in it cannot be subscribed to, so the fixture has to go all the
 * way through rather than stopping at a queued operation.
 */
async function publish(name: string) {
  const published = await publishApi(cp, {
    name,
    backendUrl: "http://127.0.0.1:9999",
    // The consumer side is what this file is about, so the fixture must not subscribe for us.
    subscribe: false,
  });
  return { productId: published.productId, resourceId: published.resourceId };
}

/** Clara's application asks the platform application for access, which puts mail on both sides. */
async function requestAccess(productId: string) {
  const response = await call("POST", "/api/subscriptions", "clara", {
    productId,
    applicationId: "application_orders",
    environment: "dev",
    purpose: "Reading the catalogue nightly.",
  });
  expect(response.status).toBe(201);
  return response.json();
}

function feed(applicationId: string, reader = "clara") {
  return notificationsFor(cp.app, [applicationId], 50, reader);
}

describe("the notification feed", () => {
  test("is empty for an application nothing has happened to", () => {
    expect(feed("application_platform")).toEqual([]);
  });

  test("an access request puts one item on each side, each saying what it is about", async () => {
    const { productId } = await publish("feed-api");
    await requestAccess(productId);

    const consumer = feed("application_orders");
    const publisher = feed("application_platform");

    expect(consumer.map((item) => item.kind)).toContain("subscription.requested");
    expect(publisher.map((item) => item.kind)).toContain("subscription.approval-needed");

    // Not the raw subscription id: the product and the environment, which is what a reader knows.
    const asked = consumer.find((item) => item.kind === "subscription.requested")!;
    expect(asked.title).toBe("You requested access to feed-api-product in DEV");
    expect(asked.environment).toBe("dev");

    // The publisher's row is the one with something to do, so it is toned as such and points at
    // the queue rather than at a read-only record of the request.
    const waiting = publisher.find((item) => item.kind === "subscription.approval-needed")!;
    expect(waiting.tone).toBe("warn");
    expect(waiting.href).toBe("/application_platform/approvals");
  });

  test("an unsent message says so, and a sent one carries its addressee and body", async () => {
    const { productId } = await publish("sent-api");
    await requestAccess(productId);

    let asked = feed("application_orders").find((i) => i.kind === "subscription.requested")!;
    expect(asked.state).toBe("queued");
    expect(asked.to).toEqual([]);

    runIntegrationEvents(cp.app);

    asked = feed("application_orders").find((i) => i.kind === "subscription.requested")!;
    expect(asked.state).toBe("delivered");
    expect(asked.to.length).toBeGreaterThan(0);
    expect(asked.body).toBe("Reading the catalogue nightly.");
    // The transport is simulated in this phase and every item says so, on every surface.
    expect(asked.simulated).toBe(true);
  });

  test("the answer to a request reaches the side that asked", async () => {
    const { productId } = await publish("decided-api");
    await requestAccess(productId);
    runIntegrationEvents(cp.app);

    const waiting = cp.app.db
      .query<{ id: string }, []>(
        "SELECT id FROM integration_event WHERE integration='skonet' AND state='awaiting-decision'",
      )
      .get()!;
    const decided = await call("POST", `/api/integration-events/${waiting.id}/decision`, "pavel", {
      decision: "approved",
      reason: "They are on the same programme.",
    });
    expect(decided.status).toBe(200);

    const consumer = feed("application_orders");
    const answer = consumer.find((item) => item.kind === "subscription.request.approved")!;
    expect(answer.title).toBe("Your access to decided-api-product in DEV was approved");
    expect(answer.tone).toBe("ok");
  });

  test("a finished deployment names the API and the environment it landed in", async () => {
    // The portal's publish *command*, which is what creates an operation — the REST fixture above
    // writes the same rows without one, and an operation is what this item is about.
    const queued = await call(
      "POST",
      "/api/publish",
      "pavel",
      {
        applicationId: "application_platform",
        name: "deployed-api",
        productName: "deployed-api-product",
        backendUrl: "http://127.0.0.1:9999",
        domain: "IT",
        subdomain: "Solution",
        spec: MINI_SPEC,
      },
      { "idempotency-key": "deployed-api" },
    );
    expect(queued.status).toBe(202);
    const operation = cp.app.db
      .query<{ id: string; application_id: string; resource_id: string }, []>(
        "SELECT id,application_id,resource_id FROM operation ORDER BY rowid DESC LIMIT 1",
      )
      .get()!;
    // The completion mail is emitted by the operation runner once the gateways have acknowledged.
    // Emitting it directly keeps this test about the feed rather than about the fleet protocol,
    // which `native-workflows.test.ts` already drives end to end.
    emitIntegration(cp.app, operation.application_id, "email", "operation.complete", operation.id, {
      subject: "publish complete in DEV",
    });

    const item = feed("application_platform").find((i) => i.kind === "operation.complete")!;
    expect(item.title).toContain("deployed-api");
    expect(item.title).toContain("DEV");
    expect(item.href).toBe(`/application_platform/apis/${operation.resource_id}`);

    // The same item about an A2A agent opens it under A2A Agents, not under APIs: the link was
    // written `/apis/…` for every kind (ui-review, "hand-built addresses").
    cp.app.db.run("UPDATE resource SET kind='a2a' WHERE id=?", [operation.resource_id]);
    const agent = feed("application_platform").find((i) => i.kind === "operation.complete")!;
    expect(agent.href).toBe(`/application_platform/a2a/${operation.resource_id}`);
  });

  test("newest first, and the limit is the number of items not the number of queries", async () => {
    const { productId } = await publish("many-api");
    await requestAccess(productId);
    runIntegrationEvents(cp.app);
    const items = notificationsFor(cp.app, null, 1, "alice");
    expect(items.length).toBe(1);
    const all = notificationsFor(cp.app, null, 50, "alice");
    for (let i = 1; i < all.length; i++) {
      expect(all[i - 1]!.at >= all[i]!.at).toBe(true);
    }
  });

  test("over HTTP a member sees their own applications and cannot ask for somebody else's", async () => {
    const { productId } = await publish("scoped-api");
    await requestAccess(productId);

    const mine = await call("GET", "/api/notifications?applicationId=application_orders", "clara");
    expect(mine.status).toBe(200);
    const body = await mine.json();
    expect(body.transport).toBe("simulated");
    expect(body.items.length).toBeGreaterThan(0);

    const theirs = await call("GET", "/api/notifications?applicationId=application_platform", "clara");
    expect(theirs.status).toBe(403);

    // Without an application, a member gets exactly the applications they are in — the publisher's
    // side of the same request is not among them.
    const everything = await (await call("GET", "/api/notifications", "clara")).json();
    expect(
      everything.items.every((item: { applicationId: string }) => item.applicationId === "application_orders"),
    ).toBe(true);
  });
});

/**
 * Read state is the reader's, and it lives on the control plane (`mail_read_state`, schema-024).
 *
 * What matters: a mark is written for the person who made it and for nobody else; nobody can mark an
 * event they could not read, by id or in bulk; "everything" is bounded by a time when the caller
 * says so; and the mark survives a restart, which a browser's localStorage could never promise.
 */
describe("read state, per reader", () => {
  /** A request for access: one unread item for the consumer and one approval waiting for the publisher. */
  async function requestedAccess() {
    const { productId } = await publish("read-api");
    await requestAccess(productId);
    runIntegrationEvents(cp.app);
  }

  async function listed(path: string, user: string) {
    const response = await call("GET", path, user);
    expect(response.status).toBe(200);
    return response.json();
  }

  test("a message is unread until its reader marks it, and the mark is theirs alone", async () => {
    await requestedAccess();
    const before = await listed("/api/notifications?applicationId=application_orders", "clara");
    expect(before.unread).toBeGreaterThan(0);
    expect(before.items.every((item: { read: boolean }) => item.read === false)).toBe(true);
    const target = before.items[0].id as string;

    const marked = await call("POST", `/api/notifications/${target}/read`, "clara");
    expect(marked.status).toBe(200);
    expect((await marked.json()).marked).toBe(1);

    const after = await listed("/api/notifications?applicationId=application_orders", "clara");
    expect(after.items.find((item: { id: string }) => item.id === target).read).toBe(true);
    expect(after.unread).toBe(before.unread - 1);

    // The administrator reads the same message through the whole estate and it is still unread for
    // her: a mark is a fact about the reader, not about the event.
    const alice = await listed("/api/notifications", "alice");
    expect(alice.items.find((item: { id: string }) => item.id === target).read).toBe(false);
  });

  test("one user cannot mark another's message, by id or in bulk", async () => {
    await requestedAccess();
    // The publisher's side is in application_platform, which Clara is not in.
    const pavel = await listed("/api/notifications?applicationId=application_platform", "pavel");
    const theirs = pavel.items.find((item: { kind: string }) => item.kind === "subscription.approval-needed");
    expect(theirs).toBeDefined();

    const byId = await call("POST", `/api/notifications/${theirs.id}/read`, "clara");
    expect(byId.status).toBe(404);

    const bulk = await call("POST", "/api/notifications/read", "clara", { ids: [theirs.id] });
    expect(bulk.status).toBe(200);
    expect((await bulk.json()).marked).toBe(0);

    const scoped = await call("POST", "/api/notifications/read", "clara", {
      applicationId: "application_platform",
    });
    expect(scoped.status).toBe(403);

    // Clara marking everything she can see does not reach across into the publisher's mail.
    await call("POST", "/api/notifications/read", "clara", {});
    const stillUnread = await listed("/api/notifications?applicationId=application_platform", "pavel");
    expect(stillUnread.items.find((item: { id: string }) => item.id === theirs.id).read).toBe(false);
  });

  test("marking everything read up to a time leaves anything newer unread", async () => {
    await requestedAccess();
    const longAgo = new Date(Date.now() - 60_000).toISOString();
    const early = await call("POST", "/api/notifications/read", "clara", {
      applicationId: "application_orders",
      upTo: longAgo,
    });
    expect((await early.json()).marked).toBe(0);

    const later = await call("POST", "/api/notifications/read", "clara", {
      applicationId: "application_orders",
      upTo: new Date(Date.now() + 60_000).toISOString(),
    });
    expect((await later.json()).marked).toBeGreaterThan(0);
    expect((await listed("/api/notifications?applicationId=application_orders", "clara")).unread).toBe(0);
  });

  test("the unread count covers the whole scope, not the page the bell asked for", async () => {
    await requestedAccess();
    emitIntegration(cp.app, "application_orders", "email", "operation.complete", "operation_extra_1", { subject: "one" });
    emitIntegration(cp.app, "application_orders", "email", "operation.complete", "operation_extra_2", { subject: "two" });

    const page = await listed("/api/notifications?applicationId=application_orders&limit=1", "clara");
    expect(page.items).toHaveLength(1);
    expect(page.unread).toBeGreaterThanOrEqual(3);
  });

  test("a bulk mark of ids is repeatable, and counts only what it newly marked", async () => {
    await requestedAccess();
    const listing = await listed("/api/notifications?applicationId=application_orders", "clara");
    const ids = listing.items.map((item: { id: string }) => item.id);

    const first = await call("POST", "/api/notifications/read", "clara", { ids });
    expect((await first.json()).marked).toBe(ids.length);
    const second = await call("POST", "/api/notifications/read", "clara", { ids });
    expect((await second.json()).marked).toBe(0);
    expect((await listed("/api/notifications?applicationId=application_orders", "clara")).unread).toBe(0);
  });

  test("a malformed request is refused before anything is written", async () => {
    await requestedAccess();
    const notAList = await call("POST", "/api/notifications/read", "clara", { ids: "x" });
    expect(notAList.status).toBe(400);
    const tooMany = await call("POST", "/api/notifications/read", "clara", {
      ids: Array.from({ length: 501 }, (_, i) => `notification_${i}`),
    });
    expect(tooMany.status).toBe(400);
    const badTime = await call("POST", "/api/notifications/read", "clara", { upTo: "yesterday-ish" });
    expect(badTime.status).toBe(400);
    const both = await call("POST", "/api/notifications/read", "clara", { ids: [], upTo: new Date().toISOString() });
    expect(both.status).toBe(400);

    const rows = cp.app.db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM mail_read_state").get();
    expect(rows?.n).toBe(0);
  });

  test("a mark survives a restart of the control plane", async () => {
    await requestedAccess();
    const target = (await listed("/api/notifications?applicationId=application_orders", "clara")).items[0].id;
    expect((await call("POST", `/api/notifications/${target}/read`, "clara")).status).toBe(200);

    cp.restart();

    const again = await listed("/api/notifications?applicationId=application_orders", "clara");
    expect(again.items.find((item: { id: string }) => item.id === target).read).toBe(true);
  });
});

