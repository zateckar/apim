/**
 * The management API as an operator's script would use it: who signs in, how an API is published,
 * how a consumer gets a key, how a change is known to have reached the gateways.
 *
 * Users are the development directory's (control-plane/src/principals.ts): `alice` administers,
 * `pavel` owns `application_platform` and publishes, `clara` owns `application_orders` and
 * consumes. There is no separate approver — approving a subscription is an action of the product's
 * owner (integrations.ts).
 */
import { type Client, ControlPlane, Gateway, Nginx, waitFor } from "./harness.ts";

export const PUBLISHER_APP = "application_platform";
export const CONSUMER_APP = "application_orders";
export const DOMAIN = "IT";
export const SUBDOMAIN = "Solution";
export const PREFIX = "/it/solution";

export interface World {
  cp: ControlPlane;
  admin: Client;
  publisher: Client;
  consumer: Client;
  gateways: Record<string, Gateway[]>;
  /** NGINX `http` in front of each environment's first gateway, when nginx is installed. */
  fronts: Record<string, Nginx>;
  /** Where a consumer calls an environment: the front if there is one, else the gateway. */
  entry(environment: string): string;
  stop(): Promise<void>;
}

export interface WorldOptions {
  /** Replicas per environment, e.g. `{ dev: 2, test: 1 }`. Default: one in dev. */
  replicas?: Record<string, number>;
  front?: boolean;
  gatewayEnv?: Record<string, string>;
}

/**
 * Enrol each replica through the admin API (`POST /api/targets/:environment/instances`) and start
 * it with the minted token — the provisioning path a deployment has, rather than a seeded row.
 */
export async function startWorld(options: WorldOptions = {}): Promise<World> {
  const replicas = options.replicas ?? { dev: 1 };
  const nginxEnvironments = options.front !== false && Nginx.available() ? Object.keys(replicas) : [];
  const cp = await ControlPlane.start({ nginxEnvironments });
  const stops: Array<() => Promise<void>> = [() => cp.stop()];
  try {
    const [admin, publisher, consumer] = await Promise.all([
      cp.login("alice"),
      cp.login("pavel"),
      cp.login("clara"),
    ]);
    const gateways: Record<string, Gateway[]> = {};
    const fronts: Record<string, Nginx> = {};
    for (const [environment, count] of Object.entries(replicas)) {
      gateways[environment] = [];
      for (let i = 1; i <= count; i++) {
        const name = `${environment}-${i}`;
        const minted = await admin.post<{ id: string; token: string }>(
          `/api/targets/${environment}/instances`,
          { name },
        );
        const gateway = await Gateway.start(cp, {
          environment,
          name,
          token: minted.token,
          env: options.gatewayEnv,
        });
        stops.push(() => gateway.stop());
        gateways[environment]!.push(gateway);
      }
      if (nginxEnvironments.includes(environment)) {
        const front = await Nginx.start(gateways[environment]![0]!);
        stops.push(() => front.stop());
        fronts[environment] = front;
      }
    }
    return {
      cp,
      admin,
      publisher,
      consumer,
      gateways,
      fronts,
      entry: (environment) => fronts[environment]?.url ?? gateways[environment]![0]!.url,
      async stop() {
        for (const stop of stops.reverse()) await stop().catch(() => {});
      },
    };
  } catch (err) {
    for (const stop of stops.reverse()) await stop().catch(() => {});
    throw err;
  }
}

export interface RestApi {
  resourceId: string;
  name: string;
  basePath: string;
  productId: string;
}

export interface PublishRest {
  name: string;
  kind?: "rest" | "soap" | "mcp" | "a2a";
  apiVersion?: string;
  spec: unknown;
  binding: { urls: string[] } | { pool: Array<{ url: string; weight?: number }>; rule: "failover" | "round-robin" };
  policy?: Record<string, unknown>;
  basePath?: string;
  environment?: string;
  /** False to publish without a product of its own, for APIs that will share one. */
  product?: boolean;
}

/**
 * The step-by-step path — resource, revision, route, binding, policy units, product, release — each
 * call the workspace makes, so a refusal names the step that refused.
 */
export async function publish(world: World, input: PublishRest): Promise<RestApi> {
  const { publisher } = world;
  const environment = input.environment ?? "dev";
  const resource = await publisher.post<{ id: string }>("/api/resources", {
    kind: input.kind ?? "rest",
    name: input.name,
    applicationId: PUBLISHER_APP,
    apiVersion: input.apiVersion ?? "v1",
    domain: DOMAIN,
    subdomain: SUBDOMAIN,
  });
  const id = resource.id;
  const revision = await publisher.post<{ rev: number }>(`/api/resources/${id}/revisions`, { spec: input.spec });
  const basePath = input.basePath ?? `${PREFIX}/${input.name}`;
  await publisher.put(`/api/resources/${id}/routes`, { environment, host: "*", basePath });
  await publisher.put(`/api/resources/${id}/binding`, { environment, ...input.binding });
  for (const [unit, value] of Object.entries(input.policy ?? {})) {
    await setUnit(world, id, unit, value, environment);
  }
  const product =
    input.product === false
      ? { id: "" }
      : await publisher.post<{ id: string }>("/api/products", {
          name: `${input.name}-product`,
          applicationId: PUBLISHER_APP,
          resourceIds: [id],
        });
  await release(world, id, revision.rev, environment);
  return { resourceId: id, name: input.name, basePath, productId: product.id };
}

/** One product over many APIs, so one subscription reaches all of them. */
export async function bundle(world: World, name: string, apis: RestApi[]): Promise<string> {
  const product = await world.publisher.post<{ id: string }>("/api/products", {
    name,
    applicationId: PUBLISHER_APP,
    resourceIds: apis.map((api) => api.resourceId),
  });
  for (const api of apis) api.productId = product.id;
  return product.id;
}

export async function setUnit(world: World, resourceId: string, unit: string, value: unknown, environment = "dev") {
  // The key is a global rule of every environment, which only an administrator can make an exception to.
  const actor = unit === "auth.subscriptionKey" ? world.admin : world.publisher;
  return actor.put(
    `/api/resources/${resourceId}/policy/units/${encodeURIComponent(unit)}?environment=${environment}`,
    { value },
  );
}

/** A release, through the dry-run plan the UI shows for anything past the first link. */
export async function release(world: World, resourceId: string, revision: number, environment: string) {
  const { publisher } = world;
  let planId: string | undefined;
  if (environment !== "dev") {
    const dry = await publisher.post<{ planId: string; plan: { blockers: unknown[] } }>(
      `/api/resources/${resourceId}/releases?dryRun=1`,
      { revision, environment },
    );
    if (dry.plan.blockers.length) throw new Error(`release blocked: ${JSON.stringify(dry.plan.blockers)}`);
    planId = dry.planId;
  }
  const result = await publisher.post<{ state: string; releaseId: string }>(
    `/api/resources/${resourceId}/releases`,
    { revision, environment, planId },
  );
  return result;
}

/**
 * Every replica of the environment reports the digest the control plane last built. Read from the
 * gateways' own /healthz rather than from the control plane's `inSync`, so a gateway that activated
 * a document but refuses part of it still counts as having it — the assertion that follows is then
 * about what it does with it.
 */
export async function applied(world: World, environment = "dev") {
  return waitFor(`${environment} gateways to apply the current configuration`, async () => {
    const target = await world.admin.get<{ configDigest: string }>(`/api/targets/${environment}/health`);
    const replicas = await Promise.all((world.gateways[environment] ?? []).map((gateway) => gateway.health()));
    return replicas.every((health) => health.configDigest === target.configDigest) && target.configDigest;
  });
}

export interface Key {
  subscriptionId: string;
  primaryKey: string;
  secondaryKey: string;
}

/** Subscribe as the consumer, approve as the product's owner, wait for the fleet, reveal the keys. */
export async function subscribe(world: World, productId: string, environment = "dev"): Promise<Key> {
  const { consumer, publisher } = world;
  const subscription = await consumer.post<{ id: string; state: string }>("/api/subscriptions", {
    productId,
    applicationId: CONSUMER_APP,
    environment,
    purpose: "Lifecycle suite consumer",
  });
  if (subscription.state === "pending") {
    const event = await waitFor("the subscription's approval request", async () => {
      const events = await publisher.get<{ items: Array<{ id: string; integration: string; kind: string; subject: string; state: string }> }>(
        "/api/integration-events",
      );
      return events.items.find(
        (item) => item.integration === "skonet" && item.subject === subscription.id && item.state === "awaiting-decision",
      );
    });
    await publisher.post(`/api/integration-events/${event.id}/decision`, { decision: "approved" });
  }
  await waitFor("the subscription to become active", async () => {
    // Include the last observed state if convergence stalls. No key material is logged.
    const list = await consumer.get<{ items: Array<{ id: string; state: string }> }>(
      `/api/subscriptions?product=${productId}&application=${CONSUMER_APP}&environment=${environment}`,
    );
    const state = list.items.find((item) => item.id === subscription.id)?.state;
    if (state !== "active") throw new Error(`subscription state ${state ?? "absent"}`);
    return true;
  });
  const keys = await consumer.post<{ primaryKey: string; secondaryKey: string }>(
    `/api/subscriptions/${subscription.id}/reveal`,
  );
  return { subscriptionId: subscription.id, ...keys };
}

/** Call a path until the answer is the one expected: how a change is known to have arrived. */
export async function until(
  what: string,
  call: () => Promise<Response>,
  accept: (response: Response, body: string) => boolean,
  timeoutMs = 20_000,
): Promise<{ response: Response; body: string }> {
  let last = "";
  try {
    return await waitFor(
      what,
      async () => {
        const response = await call();
        const body = await response.text();
        last = `${response.status} ${body.slice(0, 300)}`;
        return accept(response, body) && { response, body };
      },
      { timeoutMs, intervalMs: 200 },
    );
  } catch (err) {
    throw new Error(`${(err as Error).message}; last answer: ${last}`);
  }
}

export const SAMPLE_OPENAPI = (title: string, paths: Record<string, unknown>) => ({
  openapi: "3.0.3",
  info: { title, version: "1.0.0" },
  paths,
});

export const op = (operationId: string, extra: Record<string, unknown> = {}) => ({
  operationId,
  responses: { "200": { description: "ok" } },
  ...extra,
});
