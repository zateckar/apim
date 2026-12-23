import type { ProjectionStamp } from "./gateway-config-cache.ts";
import { resolveSecret } from "./egress.ts";
import { readProjection, summarize, type Query, type Projection } from "./projection-read.ts";
import { HttpError, reauthorize, type App, type Ctx } from "./router.ts";

type Pending = { resolve: (value: Projection) => void; reject: (reason: Error) => void };
type Entry = Pick<Projection, "summary" | "stamp">;
const key = (environment: string, targetId?: string) => JSON.stringify([environment, targetId]);
const unavailable = () =>
  new HttpError(503, "Unavailable", "Gateway projection is refreshing. Retry shortly.");

// One serial read connection per environment, bounded for custom environment chains.
// Identical concurrent reads share one job. SQLite snapshots never span a worker await.
export class Projections {
  private workers = new Map<number, Worker>();
  private entries = new Map<string, Entry>();
  private requests = new Map<string, Promise<Projection>>();
  private refreshes = new Map<string, Promise<void>>();
  private lanes = new Map<number, Promise<void>>();
  private sequence = 0;
  private pending = new Map<number, Pending & { worker: Worker }>();
  private stopped = false;
  constructor(private app: App) {}
  private current(environment: string, { stamp }: Entry) {
    if (!stamp || Date.now() < stamp.builtAt || Date.now() >= stamp.expiresAt) return false;
    const generation = this.app.db
      .query<{ epoch: number; local: number }, [string]>(
        "SELECT g.epoch,coalesce(l.epoch,0) local FROM gateway_config_epoch g LEFT JOIN gateway_local_epoch l ON l.environment=? WHERE singleton=1",
      )
      .get(environment)!;
    return (
      generation.epoch === stamp.epoch &&
      generation.local === stamp.local &&
      [...stamp.fileSecrets].every(
        ([ref, value]) => resolveSecret(this.app.config.integrations, ref) === value,
      )
    );
  }
  private lane(environment: string) {
    return Math.max(0, this.app.config.promotionChain.indexOf(environment)) % 3;
  }
  private worker(environment: string) {
    const { config, kek } = this.app;
    const lane = this.lane(environment);
    const existing = this.workers.get(lane);
    if (existing) return existing;
    const worker = new Worker(new URL("./projection-worker.ts", import.meta.url).href);
    const failed = () => {
      if (this.workers.get(lane) !== worker) return;
      this.workers.delete(lane);
      for (const [id, p] of this.pending)
        if (p.worker === worker) {
          this.pending.delete(id);
          p.reject(unavailable());
        }
      worker.terminate();
    };
    worker.addEventListener("error", failed);
    worker.addEventListener("close", failed);
    let checks = 0,
      mismatches = 0;
    worker.onmessage = ({ data }: { data: { id: number; result?: Projection; error?: string } }) => {
      const job = this.pending.get(data.id);
      if (!job) return;
      this.pending.delete(data.id);
      if (!data.result) {
        console.error("Projection failed", data.error);
        job.reject(unavailable());
        return;
      }
      const v = data.result.verification!;
      const total = this.app.gatewayConfig.verification;
      total.checks += v.checks - checks;
      total.mismatches += v.mismatches - mismatches;
      if (v.mismatches > mismatches) {
        this.entries.clear();
        total.lastMismatch = v.lastMismatch;
        total.lastMismatchAt = v.lastMismatchAt;
      }
      checks = v.checks;
      mismatches = v.mismatches;
      job.resolve(data.result);
    };
    this.workers.set(lane, worker);
    worker.postMessage({
      init: {
        path: config.dbPath,
        kek: new Uint8Array(kek),
        input: { integrations: config.integrations, publicUrl: config.publicUrl },
        options: { verify: config.configVerify, verifyIntervalMs: config.configVerifyIntervalSec * 1000 },
      },
    });
    return worker;
  }
  private async build(q: Query) {
    for (let attempt = 0; attempt < 2; attempt++) {
      if (this.stopped || this.pending.size >= 512) throw unavailable();
      const worker = this.worker(q.environment);
      const id = ++this.sequence;
      const result = await new Promise<Projection>((resolve, reject) => {
        this.pending.set(id, { worker, resolve, reject });
        worker.postMessage({ id, query: q });
      });
      if (!this.current(q.environment, result)) continue;
      const k = key(q.environment, q.targetId);
      this.entries.delete(k);
      this.entries.set(k, { summary: result.summary, stamp: result.stamp });
      if (this.entries.size > 256) this.entries.delete(this.entries.keys().next().value!);
      return result;
    }
    throw unavailable();
  }
  read(q: Query) {
    const k = JSON.stringify(q);
    let task = this.requests.get(k);
    if (!task) {
      task = this.build(q).finally(() => this.requests.delete(k));
      this.requests.set(k, task);
    }
    return task;
  }
  summary(environment: string, targetId?: string) {
    const entry = this.entries.get(key(environment, targetId));
    if (entry && this.current(environment, entry)) return entry.summary;
    // Do not queue six cold dashboard builds in front of poll and part requests.
    // Yield between summaries and skip a build if a poll already populated it.
    const k = key(environment, targetId);
    if (!this.stopped && !this.refreshes.has(k)) {
      const lane = this.lane(environment);
      const refresh = (this.lanes.get(lane) ?? Promise.resolve())
        .then(async () => {
          if (this.stopped) return;
          const warmed = this.entries.get(k);
          if (!warmed || !this.current(environment, warmed))
            await this.read({ environment, targetId, kind: "summary" });
        })
        .catch(() => {
          /* retry on next observation */
        })
        .finally(() => {
          this.refreshes.delete(k);
          if (this.lanes.get(lane) === refresh) this.lanes.delete(lane);
        });
      this.refreshes.set(k, refresh);
      this.lanes.set(lane, refresh);
    }
    return null;
  }
  async stop() {
    this.stopped = true;
    for (const job of this.pending.values()) job.reject(unavailable());
    this.pending.clear();
    const closing = [...this.workers.values()].map(
      (worker) =>
        new Promise<void>((resolve) => {
          const finish = () => {
            clearTimeout(timer);
            worker.terminate();
            resolve();
          };
          const timer = setTimeout(finish, 5000);
          worker.onmessage = ({ data }) => {
            if (data.id === 0) finish();
          };
          worker.addEventListener("close", () => {
            clearTimeout(timer);
            resolve();
          });
          worker.postMessage({ id: 0 });
        }),
    );
    this.workers.clear();
    await Promise.all(closing);
    this.entries.clear();
  }
}

export function projectionSummary(app: App, environment: string, targetId?: string) {
  if (app.projections) return app.projections.summary(environment, targetId);
  return summarize(
    targetId
      ? app.gatewayConfig.forTarget(environment, targetId)
      : app.gatewayConfig.forEnvironment(environment),
  );
}

export async function project(ctx: Ctx, q: Query) {
  const result = ctx.app.projections
    ? await ctx.app.projections.read(q)
    : readProjection(ctx.app.gatewayConfig, q);
  reauthorize(ctx);
  if (!result.stamp && q.kind === "poll")
    result.stamp = ctx.app.gatewayConfig.stamp(q.environment, q.targetId);
  return result;
}
