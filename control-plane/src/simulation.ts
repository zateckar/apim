import { randomUUID } from "node:crypto";
import { isIP } from "node:net";
import type { GatewayConfig } from "../../shared/config-doc.ts";
import type { PollRequest, PollResponse } from "../../shared/telemetry.ts";
import { getResource, assertEnvironment } from "./api/common.ts";
import { resolvedFor } from "./globals.ts";
import { unitsWithOrigin } from "./promotion.ts";
import { badRequest, conflict, forbidden, json, notFound, owner, readJson, type App, type Router, type SessionCtx } from "./router.ts";

const decisions = new Set(["route", "unsupported", "network", "subscription", "identity", "preconditions", "operation", "partial"]);
interface Job {
  id: string;
  actor: string;
  resource: string;
  publisher: string;
  environment: string;
  expires: number;
  method: string;
  path: string;
  ip: string;
  offered?: { instance: string; digest: string; rev: number; sources: Record<string, string>; at: number };
  decision?: string;
}
const pending = new WeakMap<App, Map<string, Job>>();
function jobs(app: App) {
  let queue = pending.get(app);
  if (!queue) pending.set(app, queue = new Map());
  for (const [id, job] of queue) if (job.expires <= performance.now()) queue.delete(id);
  return queue;
}

function scope(ctx: SessionCtx) {
  const resource = getResource(ctx, ctx.params.id!);
  if (resource.application_id !== ctx.params.applicationId) throw forbidden("Resource belongs to another application");
  if (resource.kind !== "rest") throw badRequest("Choose a REST API");
  return resource.application_id;
}

export function registerSimulations(router: Router) {
  const endpoint = "/api/management/applications/:applicationId/resources/:id/simulations";
  const access = owner("simulate an anonymous request", scope);
  router.add("POST", endpoint, access, async ctx => {
    const input = await readJson<{method: string; path: string; ip: string}>(ctx, 2048);
    const environment = assertEnvironment(ctx.app.config, ctx.url.searchParams.get("environment") ?? "");
    if (typeof input?.method !== "string" || !["GET","POST","PUT","PATCH","HEAD","DELETE"].includes(input.method) ||
        typeof input.path !== "string" || !/^\/[a-zA-Z0-9._~/-]{0,512}$/.test(input.path) ||
        input.path.includes("//") || input.path.split("/").some(part => part === "." || part === "..") ||
        typeof input.ip !== "string" || input.ip.includes("%") || !isIP(input.ip)) {
      throw badRequest("Provide a method, path without parameters or query and a client IP");
    }
    const queue = jobs(ctx.app);
    const actor = ctx.user.id;
    if (queue.size >= 128 || [...queue.values()].filter(j => j.actor === actor && !j.decision).length >= 4) {
      throw conflict("Simulation queue full. Retry in a minute.");
    }
    const id = randomUUID();
    queue.set(id, { id, actor, environment, resource: ctx.params.id!, publisher: scope(ctx),
      expires: performance.now() + 60000, method: input.method, path: input.path, ip: input.ip });
    return json({ id }, { status: 202 });
  });
  router.add("GET", endpoint + "/:job", access, ctx => {
    const job = jobs(ctx.app).get(ctx.params.job!);
    const env = assertEnvironment(ctx.app.config, ctx.url.searchParams.get("environment") ?? "");
    if (!job || job.actor !== ctx.user.id || job.publisher !== scope(ctx) ||
        job.resource !== ctx.params.id || job.environment !== env) throw notFound("Simulation unavailable or expired");
    if (!job.decision || !job.offered) return json({ pending: true });
    const { instance, digest, rev, sources } = job.offered;
    return json({ decision: job.decision, instance, digest, rev, sources });
  });
}

// Never pass through gateway-provided display text, secrets, or arbitrary request headers.
// Results are accepted only from the replica and digest that were offered the job.
export function simulationResources(app: App, environment: string) {
  return [...jobs(app).values()].filter(j => !j.decision && j.environment === environment).map(j => j.resource);
}

export function exchangeSimulation(app: App, instance: string, environment: string, config: Pick<GatewayConfig, "routes"|"digest">,
  result: PollRequest["simulationResult"]): PollResponse["simulation"] | undefined {
  const queue = jobs(app);
  const completed = result && queue.get(result.id);
  if (completed && !completed.decision && completed.environment === environment &&
      completed.offered?.instance === instance && completed.offered.digest === config.digest &&
      result && decisions.has(result.decision)) completed.decision = result.decision;
  for (const job of queue.values()) {
    if (job.decision || job.environment !== environment ||
        (job.offered && performance.now() - job.offered.at < 15000)) continue;
    const route = config.routes.find(r => r.resourceId === job.resource && r.kind === "rest");
    if (!route || !app.db.query("SELECT 1 FROM resource WHERE id=? AND application_id=?").get(job.resource, job.publisher)) continue;
    const units = unitsWithOrigin(app.db, job.resource, environment);
    const { parts } = resolvedFor(app.db, job.resource, environment);
    // Stored and running are different things: a unit a global rule decides came from the rule.
    const sources = Object.fromEntries(Object.keys(route.policy).map(k =>
      [k, parts.some(part => part.unit === k && part.api) ? (units.get(k)?.origin ?? "inherited") : "inherited"]));
    job.offered = { instance, digest: config.digest, rev: route.rev, at: performance.now(), sources };
    return { id: job.id, resource: job.resource, host: route.host, method: job.method, ip: job.ip,
      path: route.basePath.replace(/\/$/, "") + job.path };
  }
}
