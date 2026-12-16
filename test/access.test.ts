import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { dispatch, type Access } from "../control-plane/src/router.ts";
import { createRouter } from "../control-plane/src/server.ts";
import { makeCp, ORIGIN, publishApi, startBackend, type TestCp } from "./helpers.ts";

/**
 * The one authorization rule, held against the route table rather than against each handler
 * (auth-and-access, "Enforce one authorization rule on the server, on every request"). Every route
 * says who may call it where it is registered; these tests are what makes that list something a
 * reviewer can read instead of 155 handlers they would have to.
 */

const routes = createRouter().list();
const key = (route: { method: string; pattern: string }) => `${route.method} ${route.pattern}`;
const MUTATING = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/**
 * The routes that change only the caller's own state. A new one is a decision somebody should see
 * in review, so it is written here rather than inferred.
 */
const SELF_ROUTES = [
  "POST /api/auth/password",
  "POST /api/auth/logout",
  "GET /api/my/sessions",
  "DELETE /api/my/sessions/:id",
  "POST /api/my/sessions/revoke-all",
  "GET /api/playground/checks",
  "POST /api/playground/checks",
  "POST /api/playground/checks/:id/run",
  "DELETE /api/playground/checks/:id",
  "GET /api/playground/history",
  "DELETE /api/playground/history/:id",
  "DELETE /api/playground/history",
  // A reader's own read marker on the mail feed (notifications-and-mail, schema-024).
  "POST /api/notifications/read",
  "POST /api/notifications/:id/read",
].sort();

/**
 * Mutating routes any signed-in user may call, each with the reason it is not somebody's to own.
 */
const OPEN_WRITES: Record<string, string> = {
  // Sends one request through a gateway on the caller's behalf. Whether it may is the route's own
  // decision — a key it requires names the subscription, which is checked against the caller — and
  // an API that asks for no key is one its owner published to anybody who can reach it.
  "POST /api/playground": "the route's own authentication decides",
};

function kindOf(access: Access): string {
  return access.kind;
}

describe("every route declares who may call it", () => {
  test("every route is one of the declared forms", () => {
    const kinds = new Set(["public", "instance", "read", "self", "admin", "owner", "owner-in-body"]);
    expect(routes.length).toBeGreaterThan(150);
    for (const route of routes) expect(kinds.has(route.access.kind), key(route)).toBe(true);
  });

  test("a write is an administrator's, an owner's, or the caller's own", () => {
    const open = routes
      .filter((route) => MUTATING.has(route.method) && route.access.kind === "read")
      .map(key)
      .sort();
    expect(open).toEqual(Object.keys(OPEN_WRITES).sort());
  });

  test("the routes that act only on the caller are the ones listed", () => {
    expect(routes.filter((route) => route.access.kind === "self").map(key).sort()).toEqual(SELF_ROUTES);
  });

  test("an administrator-only or owner route says what it guards", () => {
    for (const route of routes) {
      const access = route.access;
      if (access.kind === "admin" || access.kind === "owner" || access.kind === "owner-in-body") {
        expect(access.what.trim().length, key(route)).toBeGreaterThan(0);
      }
    }
  });

  test("a gateway's routes are the gateway's and nobody else's", () => {
    const gateway = routes.filter((route) => route.pattern.startsWith("/api/gateway/"));
    expect(gateway.length).toBeGreaterThan(0);
    for (const route of gateway) expect(kindOf(route.access), key(route)).toBe("instance");
  });
});

/**
 * What declaring the rule buys at the one moment it matters: a body that arrives after the caller's
 * authority moved. `reauthorize` used to refuse on any narrowing, because which part of it a
 * hand-written check had used was not knowable; now it re-evaluates the route's own rule
 * (`formal/Formal/Revocation.lean`).
 */
describe("the declared rule is evaluated again once the body is in", () => {
  let cp: TestCp;
  beforeEach(() => {
    cp = makeCp();
  });
  afterEach(() => {
    cp.close();
  });

  /** A request whose body does not arrive until `release()`. */
  async function held(method: string, path: string, cookie: string, body: unknown) {
    let open!: () => void;
    const gate = new Promise<void>((resolve) => (open = resolve));
    const bytes = new TextEncoder().encode(JSON.stringify(body));
    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        await gate;
        controller.enqueue(bytes);
        controller.close();
      },
    });
    const headers = new Headers({ "content-type": "application/json", origin: ORIGIN, cookie });
    const response = dispatch(
      cp.app,
      cp.router,
      new Request(`${ORIGIN}${path}`, { method, headers, body: stream, duplex: "half" } as RequestInit),
    );
    await Bun.sleep(20);
    return () => {
      open();
      return response;
    };
  }

  async function platformResource(cookie: string, name: string): Promise<string> {
    const response = await cp.call("POST", "/api/resources", {
      cookie,
      body: {
        kind: "rest",
        name,
        applicationId: "application_platform",
        apiVersion: "v1",
        domain: "Sales",
        subdomain: "Orders",
      },
    });
    expect(response.status).toBe(201);
    return ((await response.json()) as { id: string }).id;
  }

  const policyRows = (resourceId: string) =>
    cp.app.db
      .query<{ n: number }, [string]>("SELECT count(*) AS n FROM policy_entry WHERE resource_id = ?")
      .get(resourceId)!.n;

  test("losing a membership the route does not rest on does not refuse the write", async () => {
    const alice = await cp.login("alice");
    expect(
      (await cp.call("PUT", "/api/users/pavel/applications/application_orders", { cookie: alice })).status,
    ).toBe(200);
    const pavel = await cp.login("pavel");
    const resourceId = await platformResource(pavel, "access-unrelated");

    const release = await held("PUT", `/api/resources/${resourceId}/policy/units/cors`, pavel, {
      value: { origins: ["https://example.test"] },
    });
    expect(
      (await cp.call("DELETE", "/api/users/pavel/applications/application_orders", { cookie: alice })).status,
    ).toBe(200);

    expect((await release()).status).toBe(200);
    expect(policyRows(resourceId)).toBe(1);
  });

  test("an API handed to another application while the edit is in flight is not edited", async () => {
    const alice = await cp.login("alice");
    const pavel = await cp.login("pavel");
    const resourceId = await platformResource(pavel, "access-handed-over");

    // Pavel keeps every membership he had; what moves is the object's owner. A check that only
    // asked whether the caller had lost anything let this through.
    const release = await held("PUT", `/api/resources/${resourceId}/policy/units/cors`, pavel, {
      value: { origins: ["https://example.test"] },
    });
    const etag = (await cp.call("GET", `/api/resources/${resourceId}`, { cookie: alice })).headers.get("etag")!;
    const handed = await cp.call("POST", `/api/resources/${resourceId}/owner`, {
      cookie: alice,
      headers: { "if-match": etag },
      body: { applicationId: "application_orders", reason: "reorganisation" },
    });
    expect(handed.status).toBe(200);

    const response = await release();
    expect(response.status).toBe(403);
    expect(((await response.json()) as { code?: string }).code).toBe("authority_changed");
    expect(policyRows(resourceId)).toBe(0);
  });

  test("an owner named in the body is refused before the handler runs", async () => {
    const pavel = await cp.login("pavel");
    const response = await cp.call("POST", "/api/credentials", {
      cookie: pavel,
      body: { environment: "dev", applicationId: "application_orders", name: "not-mine", kind: "basic", principal: "svc", secret: "s3cret-value" },
    });
    expect(response.status).toBe(403);
    expect(await response.text()).toContain("add a credential for this application");
    const rows = cp.app.db.query<{ n: number }, []>("SELECT count(*) AS n FROM app_credential").get()!;
    expect(rows.n).toBe(0);
  });
});

/**
 * "You may read everything" has one exception, and it is how an API is wired. The workspace's
 * `/editor` always redacted the backend pool and the policy for a non-owner; these are the other
 * doors to the same rows, which did not (api-edit-properties, "A non-owner reads the backend or the
 * policy some other way").
 */
describe("how an API is wired is its owner's to read", () => {
  let cp: TestCp;
  let backend: ReturnType<typeof startBackend>;
  beforeEach(() => {
    cp = makeCp();
    backend = startBackend();
  });
  afterEach(() => {
    backend.stop();
    cp.close();
  });

  async function wired() {
    return publishApi(cp, {
      backendUrl: backend.url,
      policy: {
        "auth.subscriptionKey": { in: "header", name: "X-Api-Key", forwardCredentials: false },
        "headers.request": { set: { "X-Internal-Route": "orders-v1" } },
        rateLimit: { calls: 50, periodSec: 60, per: "instance", by: "subscription", scope: "route", emitHeaders: true },
      },
    });
  }

  test("a non-owner sees that a backend exists, not what it is", async () => {
    const api = await wired();
    const clara = await cp.login("clara");

    const asClara = (await (await cp.call("GET", `/api/resources/${api.resourceId}`, { cookie: clara })).json()) as {
      bindings: Array<Record<string, unknown>>;
    };
    expect(asClara.bindings).toEqual([{ environment: "dev", redacted: true }]);
    expect(JSON.stringify(asClara)).not.toContain(backend.url);

    const asOwner = (await (await cp.call("GET", `/api/resources/${api.resourceId}`, { cookie: api.pavel })).json()) as {
      bindings: Array<{ backend: { pool: Array<{ url: string }> } }>;
    };
    expect(asOwner.bindings[0]!.backend.pool[0]!.url).toBe(backend.url);
  });

  test("the read-only reason names the resource by its kind", async () => {
    // "This API belongs to Platform APIs" was what a non-member was told about an A2A agent
    // (ui-review, "wrong noun"): the sentence is the server's, so the noun must be too.
    const api = await wired();
    const clara = await cp.login("clara");
    const reason = async () =>
      ((await (await cp.call("GET", `/api/resources/${api.resourceId}/editor?environment=dev`, { cookie: clara })).json()) as {
        resource: { editReason: string | null };
      }).resource.editReason;
    expect(await reason()).toStartWith("This API belongs to ");
    cp.app.db.run("UPDATE resource SET kind='a2a' WHERE id=?", [api.resourceId]);
    expect(await reason()).toStartWith("This A2A agent belongs to ");
  });

  test("the binding and the stored policy are owner reads", async () => {
    const api = await wired();
    const clara = await cp.login("clara");
    for (const path of [`/binding?environment=dev`, `/policy?environment=dev`]) {
      expect((await cp.call("GET", `/api/resources/${api.resourceId}${path}`, { cookie: clara })).status, path).toBe(403);
      expect((await cp.call("GET", `/api/resources/${api.resourceId}${path}`, { cookie: api.pavel })).status, path).toBe(200);
    }
  });

  test("the effective policy tells a consumer how to call, and nothing about the wiring", async () => {
    const api = await wired();
    const clara = await cp.login("clara");
    const path = `/api/resources/${api.resourceId}/policy/effective?environment=dev`;

    const consumer = (await (await cp.call("GET", path, { cookie: clara })).json()) as {
      document: Record<string, unknown>;
      units: Array<{ unitKey: string }>;
      warnings: string[];
      redacted?: boolean;
    };
    expect(consumer.redacted).toBe(true);
    // What the subscribe wizard, the listing and the subscription page read.
    expect(consumer.document["auth.subscriptionKey"]).toBeDefined();
    expect(consumer.document.rateLimit).toMatchObject({ calls: 50 });
    expect(consumer.document["headers.request"]).toBeUndefined();
    expect(consumer.units.map((unit) => unit.unitKey)).not.toContain("headers.request");
    expect(JSON.stringify(consumer)).not.toContain("X-Internal-Route");
    expect(consumer.warnings).toEqual([]);

    const owner = (await (await cp.call("GET", path, { cookie: api.pavel })).json()) as {
      document: Record<string, unknown>;
      redacted?: boolean;
    };
    expect(owner.redacted).toBeUndefined();
    expect(owner.document["headers.request"]).toEqual({ set: { "X-Internal-Route": "orders-v1" } });
  });
});

describe("the estate's machinery is an administrator's to read", () => {
  let cp: TestCp;
  beforeEach(() => {
    cp = makeCp();
  });
  afterEach(() => {
    cp.close();
  });

  test("a job row and the replica list are refused to a member and served to an administrator", async () => {
    const backend = startBackend();
    try {
      const api = await publishApi(cp, { backendUrl: backend.url, subscribe: false });
      const job = cp.app.db.query<{ id: string }, []>("SELECT id FROM job ORDER BY rowid LIMIT 1").get()!;
      const alice = await cp.login("alice");
      for (const path of [`/api/jobs/${job.id}`, "/api/targets/dev/instances"]) {
        expect((await cp.call("GET", path, { cookie: api.pavel })).status, path).toBe(403);
        expect((await cp.call("GET", path, { cookie: alice })).status, path).toBe(200);
      }
    } finally {
      backend.stop();
    }
  });
});