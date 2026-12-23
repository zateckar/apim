/**
 * A REST API from nothing to deleted, through the management API only, served by two gateway replicas
 * in dev behind NGINX `http` and one in test.
 *
 * The tests run in order and share one world: each step starts from the state the last one left,
 * the way an API's life actually goes — publish, consume, change, promote, version, retire, delete.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { upstream, waitFor } from "./harness.ts";
import {
  applied,
  DOMAIN,
  type Key,
  op,
  PREFIX,
  PUBLISHER_APP,
  publish,
  release,
  type RestApi,
  SAMPLE_OPENAPI,
  SUBDOMAIN,
  setUnit,
  startWorld,
  subscribe,
  until,
  type World,
} from "./api.ts";

const ID = { name: "id", in: "path", required: true, schema: { type: "string" } };
const ORDERS_V1 = SAMPLE_OPENAPI("orders", {
  "/orders": { get: op("listOrders"), post: op("createOrder") },
  "/orders/{id}": { get: op("getOrder", { parameters: [ID] }) },
});

let world: World;
const origin = upstream((_request, recorded) =>
  Response.json({ served: "origin-a", path: recorded.path, method: recorded.method }),
);
let api: RestApi;
let key: Key;
let v2Base = "";

const call = (base: string, path: string, init: RequestInit & { key?: string | null } = {}) =>
  fetch(`${base}${path}`, {
    ...init,
    headers: { ...(init.key ? { "x-api-key": init.key } : {}), ...(init.headers as Record<string, string>) },
  });

async function basePathOf(resourceId: string, environment = "dev"): Promise<string> {
  const routes = await world.publisher.get<{ items: Array<{ environment: string; basePath: string }> }>(
    `/api/resources/${resourceId}/routes`,
  );
  const route = routes.items.find((item) => item.environment === environment);
  if (!route) throw new Error(`no ${environment} route for ${resourceId}`);
  return route.basePath;
}

async function setLifecycle(resourceId: string, body: Record<string, unknown>) {
  const current = await world.publisher.request("GET", `/api/resources/${resourceId}`);
  const etag = current.headers.get("etag");
  if (!etag) throw new Error(`no etag on GET /api/resources/${resourceId}`);
  await world.publisher.ok("PATCH", `/api/resources/${resourceId}`, body, [200], { "if-match": etag });
}

beforeAll(async () => {
  world = await startWorld({ replicas: { dev: 2, test: 1 } });
});

afterAll(async () => {
  await world?.stop();
  origin.stop();
});

describe("REST lifecycle", () => {
  test("the operations API publishes idempotently and the fleet acknowledges it", async () => {
    const body = {
      applicationId: PUBLISHER_APP,
      name: "quick",
      kind: "rest",
      apiVersion: "v1",
      domain: DOMAIN,
      subdomain: SUBDOMAIN,
      spec: SAMPLE_OPENAPI("quick", { "/ping": { get: op("ping") } }),
      backendUrl: origin.url,
    };
    const headers = { "idempotency-key": "lifecycle-quick-1" };
    const first = await world.publisher.ok<{ id: string; resourceId: string }>("POST", "/api/publish", body, [202], headers);
    const again = await world.publisher.ok<{ id: string }>("POST", "/api/publish", body, [202], headers);
    expect(again.id).toBe(first.id);

    const done = await waitFor(
      "the publish operation to complete",
      async () => {
        const operation = await world.publisher.get<{ state: string; error: unknown; resourceId: string }>(
          `/api/operations/${first.id}`,
        );
        if (operation.state === "blocked") throw new Error(`operation blocked: ${JSON.stringify(operation.error)}`);
        return operation.state === "complete" && operation;
      },
      { timeoutMs: 30_000 },
    );

    // The operations path attaches the default subscription key, so an anonymous call is refused
    // on every replica and through the front alike — and the route is the one the API reports.
    const base = await basePathOf(done.resourceId);
    for (const url of [world.entry("dev"), ...world.gateways.dev!.map((g) => g.url)]) {
      expect((await call(url, `${base}/ping`)).status).toBe(401);
    }
  });

  test("the step path publishes an API every dev replica serves in full", async () => {
    api = await publish(world, {
      name: "orders",
      spec: ORDERS_V1,
      binding: { urls: [origin.url] },
      policy: { "auth.subscriptionKey": { in: "header", name: "X-Api-Key" } },
    });
    await applied(world);
    for (const gateway of world.gateways.dev!) {
      const health = await gateway.health();
      expect(health.unsupportedRoutes).toBe(0);
      expect(health.unsupportedOperations).toBe(0);
      expect(await gateway.ready()).toBe(true);
    }
  });

  test("anonymous simulation consults the active replica without contacting the backend", async () => {
    const endpoint = `/api/management/applications/${PUBLISHER_APP}/resources/${api.resourceId}/simulations`;
    const before = origin.requests.length;
    const job = await world.publisher.post<{id: string}>(endpoint + "?environment=dev", {
      method: "GET", path: "/orders/42", ip: "192.0.2.1",
    });
    const answer = await waitFor("simulation on a confirmed digest", async () => {
      const result = await world.publisher.get<{pending?: boolean; decision?: string; sources?: Record<string, string>}>(
        endpoint + "/" + job.id + "?environment=dev",
      );
      return result.pending ? undefined : result;
    });
    expect(answer.decision).toBe("subscription");
    // The API's own copy said what the global key rule says, so it was never stored.
    expect(answer.sources?.["auth.subscriptionKey"]).toBe("inherited");
    expect(origin.requests).toHaveLength(before);
  });

  test("a consumer subscribes, is approved, and calls through NGINX and each replica", async () => {
    key = await subscribe(world, api.productId);
    for (const base of [world.entry("dev"), ...world.gateways.dev!.map((g) => g.url)]) {
      const { response, body } = await until(
        `GET /orders/42 through ${base}`,
        () => call(base, `${api.basePath}/orders/42`, { key: key.primaryKey }),
        (r) => r.status === 200,
      );
      expect(response.headers.get("x-request-id")).toBeTruthy();
      expect(JSON.parse(body).path).toEndWith("/orders/42");
    }
  });

  test("a missing or wrong key is refused, and a minted secondary key is served", async () => {
    const base = world.entry("dev");
    expect((await call(base, `${api.basePath}/orders`)).status).toBe(401);
    expect((await call(base, `${api.basePath}/orders`, { key: "not-a-key" })).status).toBe(401);
    // The secondary slot is empty until it is minted: rotation is how a consumer gets one.
    const secondary = await world.consumer.post<{ key: string }>(`/api/subscriptions/${key.subscriptionId}/rotate`, {
      which: "secondary",
    });
    await until("the secondary key", () => call(base, `${api.basePath}/orders`, { key: secondary.key }), (r) => r.status === 200);
    expect((await call(base, `${api.basePath}/orders`, { key: key.primaryKey })).status).toBe(200);
    key = { ...key, secondaryKey: secondary.key };
  });

  test("a path the contract does not declare is not forwarded", async () => {
    const before = origin.requests.length;
    const response = await call(world.entry("dev"), `${api.basePath}/admin`, { key: key.primaryKey });
    expect(response.status).toBe(404);
    expect(origin.requests.length).toBe(before);
  });

  test("a new revision adds an operation only once it is released", async () => {
    const spec = structuredClone(ORDERS_V1) as any;
    spec.paths["/orders/{id}/cancel"] = { post: op("cancelOrder", { parameters: [ID] }) };
    const revision = await world.publisher.post<{ rev: number }>(`/api/resources/${api.resourceId}/revisions`, { spec });
    expect(revision.rev).toBe(2);
    const cancel = () => call(world.entry("dev"), `${api.basePath}/orders/7/cancel`, { method: "POST", key: key.primaryKey });
    expect((await cancel()).status).toBe(404);
    await release(world, api.resourceId, revision.rev, "dev");
    await until("the cancel operation to be served", cancel, (r) => r.status === 200);
  });

  test("a policy change reaches every replica without a release", async () => {
    await setUnit(world, api.resourceId, "headers.response", { set: { "X-Lifecycle": "changed" } });
    for (const gateway of world.gateways.dev!) {
      await until(
        `the response header on ${gateway.name}`,
        () => call(gateway.url, `${api.basePath}/orders`, { key: key.primaryKey }),
        (r) => r.headers.get("x-lifecycle") === "changed",
      );
    }
  });

  test("rolling back to an earlier revision withdraws the operation it added", async () => {
    await release(world, api.resourceId, 1, "dev");
    await until(
      "cancel to be gone after the rollback",
      () => call(world.entry("dev"), `${api.basePath}/orders/7/cancel`, { method: "POST", key: key.primaryKey }),
      (r) => r.status === 404,
    );
    await release(world, api.resourceId, 2, "dev");
    await applied(world);
  });

  test("rotating the primary key retires the old one and serves the new one", async () => {
    const rotated = await world.consumer.post<{ key: string }>(`/api/subscriptions/${key.subscriptionId}/rotate`, {
      which: "primary",
    });
    expect(rotated.key).not.toBe(key.primaryKey);
    const base = world.entry("dev");
    await until("the new key", () => call(base, `${api.basePath}/orders`, { key: rotated.key }), (r) => r.status === 200);
    await until("the old key refused", () => call(base, `${api.basePath}/orders`, { key: key.primaryKey }), (r) => r.status === 401);
    key = { ...key, primaryKey: rotated.key };
  });

  test("promotion to test needs a route and a binding there, then serves test's own subscribers", async () => {
    const { publisher } = world;
    const blocked = await publisher.post<{ plan: { blockers: unknown[] } }>(
      `/api/resources/${api.resourceId}/releases?dryRun=1`,
      { revision: 2, environment: "test" },
    );
    expect(blocked.plan.blockers.length).toBeGreaterThan(0);

    await publisher.put(`/api/resources/${api.resourceId}/routes`, { environment: "test", host: "*", basePath: api.basePath });
    await publisher.put(`/api/resources/${api.resourceId}/binding`, { environment: "test", urls: [origin.url] });
    await release(world, api.resourceId, 2, "test");

    const testKey = await subscribe(world, api.productId, "test");
    const base = world.entry("test");
    await until("test to serve the promoted API", () => call(base, `${api.basePath}/orders/7/cancel`, { method: "POST", key: testKey.primaryKey }), (r) => r.status === 200);
    // Policy carries forward with the promotion.
    expect((await call(base, `${api.basePath}/orders`, { key: testKey.primaryKey })).headers.get("x-lifecycle")).toBe("changed");
    // A dev key is not a test key.
    expect((await call(base, `${api.basePath}/orders`, { key: key.primaryKey })).status).toBe(401);
  });

  test("a second version runs beside the first, and the first is deprecated with a sunset", async () => {
    const v2 = await world.publisher.post<{ id: string }>(`/api/resources/${api.resourceId}/versions`, {
      apiVersion: "v2",
      createRoutes: true,
      copyPolicyFrom: "dev",
    });
    // Versions copy routes on request but never a binding: the second version's backend is a
    // decision, not an inheritance.
    await world.publisher.put(`/api/resources/${v2.id}/binding`, { environment: "dev", urls: [origin.url] });
    await release(world, v2.id, 1, "dev");
    await world.publisher.put(`/api/products/${api.productId}/members`, { resourceIds: [api.resourceId, v2.id] });
    v2Base = await basePathOf(v2.id);
    expect(v2Base).not.toBe(api.basePath);
    await until("v2 to be served", () => call(world.entry("dev"), `${v2Base}/orders`, { key: key.primaryKey }), (r) => r.status === 200);

    const sunset = new Date(Date.now() + 90 * 86_400_000).toISOString();
    await setLifecycle(api.resourceId, { lifecycle: "deprecated", sunsetAt: sunset });
    await applied(world);
    const response = await call(world.entry("dev"), `${api.basePath}/orders`, { key: key.primaryKey });
    expect(response.status).toBe(200);
    expect(response.headers.get("deprecation")).toBe("true");
    expect(new Date(response.headers.get("sunset")!).toDateString()).toBe(new Date(sunset).toDateString());
    // Announced on refusals too (data-plane-gateway, "Announce deprecation ... including refusals").
    expect((await call(world.entry("dev"), `${api.basePath}/orders`)).headers.get("deprecation")).toBe("true");
    // The new version is not deprecated.
    expect((await call(world.entry("dev"), `${v2Base}/orders`, { key: key.primaryKey })).headers.get("deprecation")).toBeNull();
  });

  test("revoking the subscription closes access on every replica", async () => {
    await world.consumer.del(`/api/subscriptions/${key.subscriptionId}`);
    for (const gateway of world.gateways.dev!) {
      await until(
        `revocation on ${gateway.name}`,
        () => call(gateway.url, `${api.basePath}/orders`, { key: key.primaryKey }),
        (r) => r.status === 401,
      );
    }
    // `revoking` becomes `revoked` once every replica has acknowledged; only then is the product
    // free to subscribe to again.
    await waitFor("the subscription to be revoked", async () => {
      const list = await world.consumer.get<{ items: Array<{ id: string; state: string }> }>(
        `/api/subscriptions?product=${api.productId}`,
      );
      return list.items.find((item) => item.id === key.subscriptionId)?.state === "revoked";
    });
    key = await subscribe(world, api.productId);
  });

  test("a retired version still serves its existing subscribers, announcing deprecation", async () => {
    await setLifecycle(api.resourceId, { lifecycle: "retired" });
    await applied(world);
    const response = await call(world.entry("dev"), `${api.basePath}/orders`, { key: key.primaryKey });
    expect(`${response.status} ${response.status === 200 ? "" : await response.text()}`.trim()).toBe("200");
    expect(response.headers.get("deprecation")).toBe("true");
    for (const gateway of world.gateways.dev!) expect(await gateway.ready()).toBe(true);
  });

  test("deleting the API withdraws it from every environment", async () => {
    await world.publisher.ok("DELETE", `/api/resources/${api.resourceId}`, undefined, [204]);
    for (const environment of ["dev", "test"]) {
      await until(
        `the route gone from ${environment}`,
        () => call(world.entry(environment), `${api.basePath}/orders`),
        (r) => r.status === 404,
      );
    }
    // The other version is a resource of its own and stays.
    expect((await call(world.entry("dev"), `${v2Base}/orders`, { key: key.primaryKey })).status).toBe(200);
  });
});
