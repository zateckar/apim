import { canonicalJson } from "../../shared/canonical.ts";
import { DELTA_KEYS, UNDIGESTED_MEMBERS, type ConfigDelta, type DeltaMember } from "../../shared/config-delta.ts";
import type { ConfigLimits, ConfigRoute, GatewayConfig } from "../../shared/config-doc.ts";
import { buildSubscriptions, buildConfig, buildRoutes, renderRoutes, routeMembers, type BuildInput, type RouteRender } from "./config-build.ts";
import { hashOf, textOf } from "./config-text.ts";
import type { DB } from "./db.ts";
import type { DenyRule } from "./egress.ts";
import { resolveSecret } from "./egress.ts";

interface CachedConfig extends ProjectionStamp {
  config: GatewayConfig;
}

export interface ProjectionStamp {
  epoch: number;
  local: number;
  builtAt: number;
  expiresAt: number;
  fileSecrets: Map<string, string | null>;
}

/** One route as it was last rendered, and the window in which that render is still the answer. */
interface CachedRoute {
  render: RouteRender;
  renderedAt: number;
  expiresAt: number;
}

/** What a served document was made of, by part — enough to say what changed since, not the parts. */
interface Fingerprint {
  members: Map<string, string>;
  routes: Map<string, string>;
  subscriptions: Map<string, string>;
}

// Each environment holds one entry per gateway and one environment-wide entry (the health
// projection and convergence check read that one), so three environments of two gateways is nine.
// Eight evicted a live entry on every pass of the job loop and rebuilt it on the next poll.
const MAX_CACHED_TARGETS = 16;

/**
 * How many documents back an instance may be and still be sent a delta. An instance further behind
 * than this — or one holding a document from before this process started — is sent the whole one.
 */
const DELTA_HISTORY = 8;

/**
 * Past this many re-renders the environment's routes are rendered in one read rather than one read
 * each: the cold start, a global policy edit, a deny rule.
 */
const BULK_RENDER_THRESHOLD = 32;

/**
 * A delta that carries more than this share of the elements is not worth its bookkeeping, and the
 * whole document is sent instead.
 */
const DELTA_MAX_SHARE = 0.5;

/**
 * `always` compares every incremental build with a build from scratch and throws on a difference —
 * what every test runs under, so the whole suite is a check that the two agree. `periodic` compares
 * the first build after each interval and, on a difference, reports it, serves the full build and
 * forgets every cached route. `off` exists for a benchmark.
 */
export type VerifyMode = "always" | "periodic" | "off";

export interface CacheOptions {
  verify?: VerifyMode;
  verifyIntervalMs?: number;
}

export interface VerificationState {
  mode: VerifyMode;
  checks: number;
  mismatches: number;
  lastMismatchAt: string | null;
  lastMismatch: string | null;
}

/** When the first of a route's TLS exceptions ends: its own, or one naming a single backend. */
function tlsExpiry({ tls, pool }: GatewayConfig["routes"][number]["backend"]): number {
  return Math.min(...[tls, ...pool.map((entry) => entry.tls)].map((t) => (t?.expiresAt ? Date.parse(t.expiresAt) : Infinity)));
}

function expiryOf(config: GatewayConfig): number {
  let expiresAt = Infinity;
  for (const { logBodiesUntil, backend } of config.routes) {
    if (logBodiesUntil) expiresAt = Math.min(expiresAt, Date.parse(logBodiesUntil));
    expiresAt = Math.min(expiresAt, tlsExpiry(backend));
  }
  for (const anchor of config.trustAnchors) expiresAt = Math.min(expiresAt, Date.parse(anchor.notAfter));
  return expiresAt;
}

/**
 * The instant a route's render stops being the answer on its own. Its only clock-dependent parts are
 * the TLS exception and the body-capture window it selected (`backendTlsFor`, `logBodiesUntilFor`): each is
 * chosen among rows live *now*, so the render holds until the chosen one ends, and a row that ends
 * sooner was not chosen and changes nothing. Rows created, edited or revoked mark the resource.
 */
function routeExpiry(render: RouteRender): number {
  if (!("route" in render)) return Infinity;
  let expiresAt = Infinity;
  const { logBodiesUntil, backend } = render.route;
  if (logBodiesUntil) expiresAt = Math.min(expiresAt, Date.parse(logBodiesUntil));
  return Math.min(expiresAt, tlsExpiry(backend));
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const member of Object.values(value as Record<string, unknown>)) deepFreeze(member);
  }
  return value;
}

/**
 * The gateway documents, built incrementally (incremental-config).
 *
 * Two layers. A *document* is kept until `gateway_config_epoch` moves, as before. A *route* is kept
 * across epochs until a row it is made of changes — the triggers of `schema-022.sql` mark which —
 * or the clock passes the end of what it selected. A build after a write therefore re-renders the
 * routes the write touched and reassembles the rest, instead of rendering a thousand.
 *
 * `buildConfig` from scratch stays the definition. The incremental answer is compared against it:
 * on every build under test, and on the first build of every interval in production, where a
 * difference is logged, counted on `/readyz`, served from the full build and answered by forgetting
 * every cached route. The marks are a hint that comparison checks, not a second source of truth.
 */
export class GatewayConfigCache {
  private epoch: number | undefined;
  private subscriptions = new Map<string,{generation:number; list:GatewayConfig['subscriptions']}>();
  private entries = new Map<string, CachedConfig>();
  /** environment → resource id → its last render. Shared by every gateway of the environment. */
  private routes = new Map<string, Map<string, CachedRoute>>();
  /** The highest `gateway_config_mark.seq` absorbed. `undefined` until the first build. */
  private markSeen: number | undefined;
  /** gateway key → digest → fingerprint, newest last. */
  private history = new Map<string, Map<string, Fingerprint>>();
  /** document key → when it was last compared with a full build. */
  private lastVerifiedAt = new Map<string, number>();
  readonly verification: VerificationState;
  /**
   * What the poll has sent since this process started: documents whole and as deltas, and their
   * bytes. On `/readyz`, so whether deltas are actually being used is an observation, not a belief.
   */
  readonly delivery = { full: 0, fullBytes: 0, delta: 0, deltaBytes: 0 };
  private readonly verifyIntervalMs: number;

  constructor(private db: DB, private kek: Buffer, private input: BuildInput, options: CacheOptions = {}) {
    this.verification = {
      // `CONFIG_VERIFY`; the server passes it, and a cache built without saying is a production one.
      mode: options.verify ?? "periodic",
      checks: 0,
      mismatches: 0,
      lastMismatchAt: null,
      lastMismatch: null,
    };
    this.verifyIntervalMs = options.verifyIntervalMs ?? 10 * 60_000;
  }

  forTarget(environment: string, targetId: string, at = new Date()): GatewayConfig {
    return this.lookup(environment, targetId, at);
  }

  /**
   * The environment-wide document: every route served on any of its gateways, and no gateway layer
   * of settings. Nothing polls for it; the health projection counts from it and the convergence
   * check refuses on its errors. Both used to build it from scratch — the job loop on every pass,
   * for every environment, whether or not anything was waiting — and at a thousand routes that kept
   * the control plane's one event loop busy enough to put half a second on every management call
   * (real-world load run, 2026-12-08).
   */
  forEnvironment(environment: string, at = new Date()): GatewayConfig {
    return this.lookup(environment, undefined, at);
  }

  stamp(environment: string, targetId?: string): ProjectionStamp {
    const {epoch,local,builtAt,expiresAt,fileSecrets} = this.entries.get(JSON.stringify([environment,targetId ?? null]))!;
    return {epoch,local,builtAt,expiresAt,fileSecrets};
  }

  /** Only a private publication cache may inspect tentative rows. It is never a serving cache. */
  static publication(db:DB,kek:Buffer,input:BuildInput,verify:VerifyMode) {
    const cache=new GatewayConfigCache(db,kek,input,{verify:verify==="always"?"always":"off"});
    return (environment:string,targetId?:string)=>{
      if(!db.inTransaction)throw Error("Publication requires a write transaction");
      return cache.lookup(environment,targetId,new Date(),true);
    };
  }

  private lookup(environment: string, targetId: string | undefined, at: Date,tentative=false): GatewayConfig {
    // Never use or populate the shared cache with the possible view of an uncommitted write.
    if (this.db.inTransaction && !tentative) return buildConfig(this.db, this.kek, environment, this.input, targetId, at);
    return this.db.transaction(() => {
      // On a miss, the epoch, the marks and all of the document's inputs must come from the same
      // SQLite snapshot.
      const {epoch,local,subscriptions} = this.db.query<{epoch:number;local:number;subscriptions:number},[string]>(
        "SELECT g.epoch,coalesce(l.epoch,0) local,coalesce(l.subscriptions,0) subscriptions FROM gateway_config_epoch g LEFT JOIN gateway_local_epoch l ON l.environment=? WHERE singleton=1",
      ).get(environment)!;
      if (epoch !== this.epoch) {
        this.entries.clear();
        this.subscriptions.clear();
        this.epoch = epoch;
      }

      const key = JSON.stringify([environment, targetId ?? null]);
      const entry = this.entries.get(key);
      const now = at.getTime();
      const { integrations } = this.input;
      const fileSecrets = new Map<string, string | null>();
      const secretForRef = (ref: string) => {
        if (fileSecrets.has(ref)) return fileSecrets.get(ref)!;
        const value = resolveSecret(integrations, ref);
        const source = integrations.sharedSecrets?.[ref];
        if (typeof source?.file === "string" && typeof source.value !== "string") fileSecrets.set(ref, value);
        return value;
      };
      if (entry && entry.local === local && now >= entry.builtAt && now < entry.expiresAt &&
        [...entry.fileSecrets].every(([ref, value]) => secretForRef(ref) === value)) {
        this.entries.delete(key);
        this.entries.set(key, entry);
        return entry.config;
      }

      // Keep only files the new document actually uses, even if a stale entry referenced more.
      fileSecrets.clear();
      this.absorbMarks();
      let slice = this.subscriptions.get(environment);
      if (!slice || slice.generation !== subscriptions) {
        slice = { generation: subscriptions, list: buildSubscriptions(this.db,this.kek,environment) };
        this.subscriptions.set(environment,slice);
      }
      let config = buildConfig(
        this.db, this.kek, environment, this.input, targetId, at, secretForRef,
        (limits, denyRules) => this.incrementalRoutes(environment, targetId, limits, denyRules, at),
        slice.list,
      );
      config = this.verified(config, environment, targetId, at, secretForRef);
      this.entries.delete(key);
      this.entries.set(key, { config, epoch, local, builtAt: now, expiresAt: expiryOf(config), fileSecrets });
      if (this.entries.size > MAX_CACHED_TARGETS) this.entries.delete(this.entries.keys().next().value!);
      return config;
    })();
  }

  /** Forget the cached routes the marks written since the last build name. */
  private absorbMarks(): void {
    if (this.markSeen === undefined) {
      // Nothing is cached yet, so there is nothing to forget: start from the current high mark.
      const row = this.db.query<{ seq: number | null }, []>("SELECT MAX(seq) AS seq FROM gateway_config_mark").get();
      this.markSeen = row?.seq ?? 0;
      return;
    }
    const marks = this.db
      .query<{ scope: string; seq: number }, [number]>(
        "SELECT scope, seq FROM gateway_config_mark WHERE seq > ? ORDER BY seq",
      )
      .all(this.markSeen);
    for (const { scope, seq } of marks) {
      this.markSeen = Math.max(this.markSeen, seq);
      if (scope === "routes") {
        this.routes.clear();
      } else if (scope.startsWith("environment:")) {
        this.routes.delete(scope.slice("environment:".length));
      } else if (scope.startsWith("resource:")) {
        const id = scope.slice("resource:".length);
        for (const cached of this.routes.values()) cached.delete(id);
      } else {
        // A scope this build does not know is a newer migration's: forgetting everything is the
        // answer that cannot be wrong.
        this.routes.clear();
      }
    }
  }

  /** The document's routes and route errors, reusing every render nothing has touched. */
  private incrementalRoutes(
    environment: string,
    targetId: string | undefined,
    limits: ConfigLimits,
    denyRules: DenyRule[],
    at: Date,
  ): { routes: ConfigRoute[]; errors: GatewayConfig["errors"] } {
    const now = at.getTime();
    const members = routeMembers(this.db, environment, targetId);
    let cached = this.routes.get(environment);
    if (!cached) this.routes.set(environment, (cached = new Map()));
    const usable = (entry: CachedRoute | undefined) =>
      entry !== undefined && now >= entry.renderedAt && now < entry.expiresAt;
    const stale = members.filter((id) => !usable(cached!.get(id)));
    if (stale.length > 0) {
      // A clock earlier than a cached render's is a caller asking about the past (a test, a
      // preview); such a render is made for it and not kept, so it cannot replace the present one.
      const keep = !stale.some((id) => {
        const entry = cached!.get(id);
        return entry !== undefined && now < entry.renderedAt;
      });
      const bulk = stale.length > BULK_RENDER_THRESHOLD;
      const fresh = renderRoutes(this.db, environment, limits, denyRules, at, bulk ? undefined : stale);
      if (!keep) {
        cached = new Map(cached);
      } else if (bulk) {
        // Everything released here was just rendered; whatever else was cached is not released.
        cached.clear();
      }
      for (const [id, render] of fresh) {
        if (this.verification.mode === "always") deepFreeze(render);
        cached.set(id, { render, renderedAt: now, expiresAt: routeExpiry(render) });
      }
    }
    const routes: ConfigRoute[] = [];
    const errors: GatewayConfig["errors"] = [];
    for (const id of members) {
      const entry = cached.get(id);
      if (!entry) {
        // The membership read and the render read the same snapshot with the same statement, so
        // this cannot happen; if it does, the full build is the answer.
        throw new Error(`incremental build lost route ${id} between reads`);
      }
      if ("route" in entry.render) routes.push(entry.render.route);
      else errors.push(entry.render.error);
    }
    return { routes, errors };
  }

  /** The incremental document, or the full one when they differ. See {@link VerifyMode}. */
  private verified(
    config: GatewayConfig,
    environment: string,
    targetId: string | undefined,
    at: Date,
    secretForRef: (ref: string) => string | null,
  ): GatewayConfig {
    const { mode } = this.verification;
    const now = Date.now();
    // Per document, not per process: one interval-wide check would mostly compare whichever
    // document the job loop asks for first, and a gateway's own membership path would go unchecked.
    const key = JSON.stringify([environment, targetId ?? null]);
    if (mode === "off" || (mode === "periodic" && now - (this.lastVerifiedAt.get(key) ?? -Infinity) < this.verifyIntervalMs)) {
      return config;
    }
    this.lastVerifiedAt.set(key, now);
    this.verification.checks += 1;
    // Render independently from SQLite, including policy validation and ordering.
    // Once the new bytes are proven identical, keep just one immutable copy of
    // that route. Retain every differing route for the full fallback and diagnostics.
    const full = buildConfig(
      this.db, this.kek, environment, this.input, targetId, at, secretForRef,
      (limits, denyRules) => buildRoutes(
        this.db, environment, limits, denyRules, targetId, at, undefined,
        (fresh, index) => {
          const candidate = config.routes[index];
          return candidate && canonicalJson(fresh) === textOf(candidate) ? candidate : fresh;
        },
      ),
    );
    if (full.digest === config.digest) return config;

    const detail = describeDifference(full, config);
    const message =
      `incremental gateway document for ${environment}${targetId ? `/${targetId}` : ""} differs from ` +
      `the full build (${config.digest} ≠ ${full.digest}): ${detail}`;
    this.verification.mismatches += 1;
    this.verification.lastMismatchAt = new Date(now).toISOString();
    this.verification.lastMismatch = message;
    // Every other document built this epoch was assembled from the same cached routes, so they go
    // too: otherwise the other gateways keep serving the stale route until the next write.
    this.routes.clear();
    this.entries.clear();
    this.subscriptions.clear();
    this.lastVerifiedAt.clear();
    if (mode === "always") throw new Error(message);
    console.error(`[config] ${message}. Serving the full build and forgetting every cached route.`);
    return full;
  }

  /**
   * The document `config` as a difference from the one `baseDigest` names, if this process served
   * that one to this gateway recently and the difference is worth sending; otherwise `null`, and the
   * caller sends the whole document. See `shared/config-delta.ts` for why that is always safe.
   */
  deltaFor(environment: string, targetId: string, baseDigest: string, config: GatewayConfig, reuseOrder = false): ConfigDelta | null {
    const base = this.history.get(JSON.stringify([environment, targetId]))?.get(baseDigest);
    if (!base || baseDigest === config.digest) return null;
    const members = config as unknown as Record<string, unknown>;
    const set: Record<string, unknown> = {};
    const unset: string[] = [];
    for (const [key, value] of Object.entries(members)) {
      if (UNDIGESTED_MEMBERS.has(key) || key in DELTA_KEYS || value === undefined) continue;
      if (base.members.get(key) !== hashOf(value)) set[key] = value;
    }
    for (const key of base.members.keys()) if (members[key] === undefined) unset.push(key);

    let changed = 0;
    let total = 0;
    const keyed = {} as Record<DeltaMember, { order: string[]; upsert: unknown[]; reuseOrder?: boolean }>;
    for (const member of Object.keys(DELTA_KEYS) as DeltaMember[]) {
      const field = DELTA_KEYS[member];
      const before = base[member];
      const order: string[] = [];
      const upsert: unknown[] = [];
      for (const element of members[member] as Array<Record<string, unknown>>) {
        const id = String(element[field]);
        order.push(id);
        if (before.get(id) !== hashOf(element)) upsert.push(element);
      }
      changed += upsert.length;
      total += order.length;
      // Map iteration preserves the order in which the fingerprint was recorded.
      const unchanged = reuseOrder && before.size === order.length &&
        [...before.keys()].every((id,i)=>order[i]===id);
      keyed[member] = unchanged ? { order: [], reuseOrder:true, upsert } : { order, upsert };
    }
    if (total > 0 && changed > total * DELTA_MAX_SHARE) return null;
    return {
      base: baseDigest,
      digest: config.digest,
      generatedAt: config.generatedAt,
      set,
      unset,
      routes: keyed.routes,
      subscriptions: keyed.subscriptions,
    };
  }

  /**
   * Note that this document was handed to this gateway, so a later delta may be computed from it.
   * Called by the poll for what it serves; the fingerprint reuses the parts' memoised hashes, so
   * remembering a document that shares most routes with the last costs the routes that changed.
   */
  remember(environment: string, targetId: string, config: GatewayConfig): void {
    const key = JSON.stringify([environment, targetId]);
    let past = this.history.get(key);
    if (!past) this.history.set(key, (past = new Map()));
    const known = past.get(config.digest);
    if (known) {
      // Refreshed, so eviction drops the least recently served document, not the oldest built.
      past.delete(config.digest);
      past.set(config.digest, known);
      return;
    }
    const members = config as unknown as Record<string, unknown>;
    const fingerprint: Fingerprint = { members: new Map(), routes: new Map(), subscriptions: new Map() };
    for (const [member, value] of Object.entries(members)) {
      if (UNDIGESTED_MEMBERS.has(member) || member in DELTA_KEYS || value === undefined) continue;
      fingerprint.members.set(member, hashOf(value));
    }
    for (const member of Object.keys(DELTA_KEYS) as DeltaMember[]) {
      const field = DELTA_KEYS[member];
      for (const element of members[member] as Array<Record<string, unknown>>) {
        fingerprint[member].set(String(element[field]), hashOf(element));
      }
    }
    past.set(config.digest, fingerprint);
    while (past.size > DELTA_HISTORY) past.delete(past.keys().next().value!);
  }
}

/** Which parts two documents disagree on, for the log line that reports a verification failure. */
function describeDifference(full: GatewayConfig, incremental: GatewayConfig): string {
  const differing: string[] = [];
  const byId = (routes: ConfigRoute[]) => new Map(routes.map((route) => [route.resourceId, textOf(route)]));
  const want = byId(full.routes);
  const got = byId(incremental.routes);
  for (const [id, text] of want) if (got.get(id) !== text) differing.push(`route ${id}`);
  for (const id of got.keys()) if (!want.has(id)) differing.push(`extra route ${id}`);
  if (full.routes.map((r) => r.resourceId).join() !== incremental.routes.map((r) => r.resourceId).join()) {
    differing.push("route order");
  }
  for (const key of Object.keys(full) as Array<keyof GatewayConfig>) {
    if (key === "routes" || key === "digest" || key === "generatedAt") continue;
    if (textOf(full[key]) !== textOf(incremental[key])) differing.push(key);
  }
  return differing.slice(0, 10).join(", ") + (differing.length > 10 ? `, … ${differing.length - 10} more` : "");
}
