import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { makeCp, poll, publishApi, type TestCp } from "./helpers.ts";
import { FIXTURE_DEAD, FIXTURE_ORIGIN, Normaliser, writeFixture } from "./fixtures.ts";

/**
 * The access log, on the control plane's side of the line.
 *
 * What a line carries, what it redacts and where it rotates is the Rust gateway's, and is asserted in
 * `data-plane-rust/src/tests/access_log.rs` against the fixtures this file writes. The moved cases:
 * query and body redaction, the excerpt cap, the W3C trace context, the file rotation and the
 * missing-directory case (`redact_query`, `redact_body`, `Excerpt`, `Log::spawn`), one line per request,
 * no header in a line, the where/who/what fields, trace continuation and trace start, the backend-
 * unreachable line, and the window's redacted bodies, cap and close (`tests/access_log.rs`).
 *
 * What stays here is what the control plane decides: a body-capture window is opened through the
 * endpoint, the document carries it as `logBodiesUntil` on the route, and closing it removes it.
 * Bun-only: the cached log timestamp (`logTimestamp`) was a Bun Date-formatting shortcut and has no
 * counterpart in Rust.
 */

let cp: TestCp;
let published: Awaited<ReturnType<typeof publishApi>>;
let dead: Awaited<ReturnType<typeof publishApi>>;
let validated: Awaited<ReturnType<typeof publishApi>>;

/** The key is a *query* parameter, which is the case redaction has to get right by name. */
const KEY_PARAM = "sk";

/** A request body schema, so a blocking rejection (and its `validation.failed` line) is reachable. */
const ORDERS_SPEC = {
  openapi: "3.0.0",
  info: { title: "orders", version: "1.0.0" },
  paths: {
    "/orders": {
      post: {
        operationId: "createOrder",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["sku", "qty"],
                properties: {
                  sku: { type: "string", pattern: "^[A-Z]{3}-[0-9]{4}$" },
                  qty: { type: "integer", minimum: 1, maximum: 99 },
                },
                additionalProperties: false,
              },
            },
          },
        },
        responses: { "200": { description: "ok" } },
      },
    },
  },
};

/** The fixture's name for the subscription key: a Rust test presents exactly this string. */
const FIXTURE_KEY = "sk_dev_fixture_accesslog";

beforeAll(async () => {
  cp = makeCp();
  // The backend is the placeholder origin: the Rust side points it at its own local origin.
  published = await publishApi(cp, {
    backendUrl: FIXTURE_ORIGIN,
    name: "accesslog",
    basePath: "/accesslog",
    policy: {
      "auth.subscriptionKey": { in: "query", name: KEY_PARAM },
      rewrite: { stripBasePath: true },
    },
  });
  // No subscription and no key: a route whose backend cannot be reached (502 below HTTP).
  dead = await publishApi(cp, { backendUrl: FIXTURE_DEAD, name: "dead", basePath: "/dead", subscribe: false });
  // A request body schema the gateway validates: the blocking-rejection line is written for it.
  await publishApi(cp, {
    backendUrl: FIXTURE_ORIGIN,
    name: "orders",
    basePath: "/orders",
    spec: ORDERS_SPEC,
    subscribe: false,
  });
});

afterAll(() => {
  cp.close();
});

/** Open a body-capture window through the real endpoint, the way the Logs screen does. */
async function openWindow(): Promise<void> {
  const response = await cp.call("POST", "/api/logs/body-capture", {
    cookie: published.pavel,
    body: {
      resourceId: published.resourceId,
      environment: "dev",
      reason: "INC-9902: the create call fails for one consumer and we cannot reproduce it",
    },
  });
  if (response.status !== 201) throw new Error(`open window: ${await response.text()}`);
}

async function closeWindows(): Promise<void> {
  const page = await (await cp.call("GET", "/api/logs/body-capture", { cookie: published.pavel })).json();
  for (const item of page.items) {
    await cp.call("DELETE", `/api/logs/body-capture/${item.id}`, { cookie: published.pavel });
  }
}

/** The route for the published API, as the control plane's document carries it. */
function routeOf(config: { routes: { basePath: string }[] }, basePath: string): Record<string, unknown> {
  const route = config.routes.find((candidate) => candidate.basePath === basePath);
  if (!route) throw new Error(`no route for ${basePath}`);
  return route as Record<string, unknown>;
}

describe("body capture, on the control plane", () => {
  test("an open window is carried on the route as logBodiesUntil, and closing it removes the field", async () => {
    expect(routeOf((await poll(cp)).config!, published.basePath).logBodiesUntil).toBeUndefined();

    await openWindow();
    try {
      const open = routeOf((await poll(cp)).config!, published.basePath);
      expect(typeof open.logBodiesUntil).toBe("string");
      expect(Date.parse(open.logBodiesUntil as string)).toBeGreaterThan(Date.now());
      // The window is the published API's alone: the other routes never carry one.
      expect(routeOf((await poll(cp)).config!, dead.basePath).logBodiesUntil).toBeUndefined();
    } finally {
      await closeWindows();
    }

    expect(routeOf((await poll(cp)).config!, published.basePath).logBodiesUntil).toBeUndefined();
  });
});

describe("the fixtures the Rust gateway loads", () => {
  test("accesslog*.json are what this control plane produces", async () => {
    const norm = new Normaliser();
    norm.key(published.key!, FIXTURE_KEY);

    const document = async () => structuredClone((await poll(cp)).config!) as unknown as Record<string, unknown>;
    // The window is time-bounded, so the fixture pins its end: a deadline in the far future. The
    // gateway compares it with its own clock, and the bun run compares the file byte for byte.
    const pin = (config: Record<string, unknown>) => {
      for (const route of (config.routes as Record<string, unknown>[]) ?? []) {
        if (route.logBodiesUntil !== undefined) route.logBodiesUntil = "2099-01-01T00:00:00.000Z";
      }
      return config;
    };

    await writeFixture("accesslog", norm.document(pin(await document())));

    await openWindow();
    try {
      await writeFixture("accesslog_phase1", norm.document(pin(await document())));
    } finally {
      await closeWindows();
    }
    await writeFixture("accesslog_phase2", norm.document(pin(await document())));

    // The compiled schemas the validated route refers to. A gateway fetches each by its digest and
    // refuses bytes that do not hash to it, so the fixture holds the control plane's bytes exactly.
    const served: Record<string, string> = {};
    for (const route of (await document()).routes as { artifacts: { digest: string }[] }[]) {
      for (const artifact of route.artifacts) {
        const response = await cp.call("GET", `/api/gateway/artifacts/${artifact.digest}`, {
          headers: { authorization: `Bearer ${cp.token}` },
        });
        expect(response.status).toBe(200);
        served[artifact.digest] = await response.text();
      }
    }
    expect(Object.keys(served).length).toBeGreaterThan(0);
    await writeFixture("accesslog_artifacts", served);
  });
});
