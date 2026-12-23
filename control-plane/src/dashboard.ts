import {queryTraffic} from "./metrics-store.ts";
import { percentile } from "../../shared/telemetry.ts";
import { START_HERE_CODES, type AttentionRow } from "../../shared/attention.ts";
import {
  consumerAttention,
  consumerSubscriptions,
  consumerSubscriptionCount,
  ownerAttention,
  platformAttention,
  quotaFor,
  scopeFor,
  startHere,
  subscriptionLabel,
  type ConfigError,
  type Scope,
} from "./attention.ts";
import { healthFor } from "./api/fleet.ts";
import { policyFacts } from "./globals.ts";
import {
  allowedResources,
  summarise,
  type Totals,
} from "./api/telemetry.ts";
import { errorRate } from "./metric-totals.ts";
import { requireUser, type Ctx } from "./router.ts";

/**
 * `GET /api/dashboard` (G2, plan §6).
 *
 * One endpoint with a block per hat, because the alternative — five endpoints a screen fans out to
 * — is five chances for two numbers on one page to disagree about what "now" means.
 *
 * Rules the shape obeys, each of which is a decision rather than an implementation detail:
 *
 *  - **three numbers, never one.** `ok`, `gatewayRejections` and `upstreamErrors`, with `errorRate`
 *    defined beside them: a 429 the gateway produced and a 500 the backend produced are different
 *    signals and a single "errors" figure hides which one is happening.
 *  - **`previous` is null rather than wrong.** A trend needs twice the window inside retention;
 *    when it is not there the field is null, `trendAvailable` says so, and the UI omits the delta.
 *  - **every list is bounded** with a truncation count beside it `[P1-13]`.
 *  - **`hats` describes data, not navigation** `[P1-26]`: an application that owns nothing still has the
 *    "publish an API" screen, or it could never publish its first one.
 */

/** ≤ 50 rows per attention block, ≤ 10 top APIs, ≤ 50 subscriptions listed (plan §6.1). */
const MAX_ATTENTION = 50;
const MAX_TOP_APIS = 10;
const MAX_SUBSCRIPTIONS_LISTED = 50;

export interface DashboardQuery {
  environment: string;
  sinceMin: number;
  applicationId?: string;
}

function bounded(rows: AttentionRow[]): { attention: AttentionRow[]; attentionTruncated: number } {
  // The three start-here codes are produced only into `startHere`. Asserted here rather than
  // trusted, because a rule that leaked one would put "publish your first API" on an application with
  // fifty `[P2-09]`.
  const usable = rows.filter((row) => !START_HERE_CODES.includes(row.code));
  return {
    attention: usable.slice(0, MAX_ATTENTION),
    attentionTruncated: Math.max(0, usable.length - MAX_ATTENTION),
  };
}

export async function buildDashboard(ctx: Ctx, query: DashboardQuery) {
  const user = requireUser(ctx);
  const app = ctx.app;
  const now = Date.now();
  const scope: Scope = { ...scopeFor(app, user, query.environment), now, configErrors: new Map() };
  // dashboard-health: the selected application's figures must match the lists they open.
  if (query.applicationId) scope.applications = [query.applicationId];

  // The platform block first: it builds each environment's config document, and seeding the
  // memo from it is what stops `config-error` rebuilding the same document a second time.
  const platform = platformBlock(ctx, scope);

  const traffic = await trafficFor(ctx, scope, query.sinceMin, now);
  const owner = {
    apis: apiCounts(ctx, scope),
    traffic: traffic.summary,
    topApis: traffic.topApis,
    ...bounded(ownerAttention(app, scope)),
  };

  const subscriptions = consumerSubscriptions(app, scope, false, MAX_SUBSCRIPTIONS_LISTED);
  const consumer = {
    applications: applications(ctx, scope),
    subscriptions: subscriptions.map((subscription) => {
      const quota = quotaFor(app, subscription, now);
      return {
        id: subscription.id,
        name: subscriptionLabel(subscription),
        environment: subscription.environment,
        state: subscription.state,
        productId: subscription.product_id,
        // "No quota" is a different statement from "0 of 0" (plan §6.2), so the limit stays null
        // and the UI says so in words.
        quota: quota.limit === null ? null : quota,
        // The older of the keys that still work, each by its own date: `key_rotated_at` is written by
        // a rotation of either, so it made the untouched one look new (`attention.ts` has the same rule).
        keyAgeDays: Math.floor((now - Math.min(...liveKeyDates(subscription))) / 86_400_000),
        keyRotatedAt: subscription.key_rotated_at,
      };
    }),
    subscriptionsTruncated: subscriptions.length < MAX_SUBSCRIPTIONS_LISTED
      ? 0 : consumerSubscriptionCount(app, scope) - subscriptions.length,
    ...bounded(consumerAttention(app, scope)),
  };

  const hats: string[] = [];
  if (owner.apis.total > 0) hats.push("owner");
  if (subscriptions.length > 0) hats.push("consumer");
  if (user.isAdmin) hats.push("platform");

  return {
    generatedAt: new Date(now).toISOString(),
    environment: query.environment,
    sinceMin: query.sinceMin,
    // False exactly when `previous` is null, so one meaning has one field `[P2-11]`.
    trendAvailable: traffic.trendAvailable,
    hats,
    owner,
    consumer,
    platform,
    startHere: startHere(app, user, scope),
  };
}

/** When each key a caller can still use was minted; the subscription's own date when none is left. */
function liveKeyDates(s: ReturnType<typeof consumerSubscriptions>[number]): number[] {
  const dates: number[] = [];
  if (s.primary_key_expired_at === null) dates.push(Date.parse(s.primary_key_at ?? s.created_at));
  if (s.has_secondary !== 0 && s.secondary_key_expired_at === null) dates.push(Date.parse(s.secondary_key_at ?? s.created_at));
  return dates.length > 0 ? dates : [Date.parse(s.key_rotated_at ?? s.created_at)];
}

// --------------------------------------------------------------------------- owner

function apiCounts(ctx: Ctx, scope: Scope) {
  const applications = scope.applications;
  if (applications !== null && applications.length === 0) {
    return { total: 0, byLifecycle: {}, liveByEnvironment: {} };
  }
  const where = applications === null ? "" : ` WHERE application_id IN (${applications.map(() => "?").join(", ")})`;
  const args = (applications ?? []) as string[];

  const byLifecycle: Record<string, number> = {};
  let total = 0;
  for (const row of ctx.app.db
    .query<{ lifecycle: string; n: number }, string[]>(
      `SELECT lifecycle, COUNT(*) AS n FROM resource${where} GROUP BY lifecycle`,
    )
    .all(...args)) {
    byLifecycle[row.lifecycle] = row.n;
    total += row.n;
  }

  const liveByEnvironment: Record<string, number> = {};
  for (const environment of scope.environments) liveByEnvironment[environment] = 0;
  const applicationJoin = applications === null ? "" : ` AND r.application_id IN (${applications.map(() => "?").join(", ")})`;
  for (const row of ctx.app.db
    .query<{ environment: string; n: number }, string[]>(
      `SELECT rel.environment, COUNT(*) AS n
         FROM release rel JOIN resource r ON r.id = rel.resource_id
        WHERE rel.state = 'converged'
          AND rel.environment IN (${scope.environments.map(() => "?").join(", ")})${applicationJoin}
        GROUP BY rel.environment`,
    )
    .all(...scope.environments, ...args)) {
    liveByEnvironment[row.environment] = row.n;
  }

  return { total, byLifecycle, liveByEnvironment };
}

/**
 * Traffic, the series, and the same window one step back. Read through `queryTraffic`, the function
 * `/api/telemetry/*` already uses, so the dashboard and the traffic screen cannot disagree.
 */
async function trafficFor(ctx: Ctx, scope: Scope, sinceMin: number, now: number) {
  const sinceIso = new Date(now - sinceMin * 60_000).toISOString();
  const previousSinceIso = new Date(now - 2 * sinceMin * 60_000).toISOString();
  const retentionMin = ctx.app.config.telemetryRetentionHours * 60;
  const trendAvailable = 2 * sinceMin <= retentionMin;

  const {totals,previous,minutes:perMinute,groups:byResource,truncated}=await queryTraffic(ctx.app.db,{
    environments:scope.environments,mode:"dashboard",top:MAX_TOP_APIS,since:sinceIso,until:new Date(now+1).toISOString(),
    previous:trendAvailable?previousSinceIso:undefined,allowed:allowedResources(ctx,scope.applications)
  });
  const names = new Map(
    ctx.app.db
      .query<{ id: string; name: string; api_version: string; kind: string }, [string]>(
        "SELECT id, name, api_version, kind FROM resource WHERE id IN (SELECT value FROM json_each(?))",
      )
      .all(JSON.stringify([...byResource.keys()]))
      .map((row) => [row.id, row]),
  );

  return {
    trendAvailable:trendAvailable&&!truncated,
    summary: {
      ...summarise(totals),
      truncated,
      series: [...perMinute.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([windowStart, group]: [string, Totals]) => ({
          windowStart,
          requests: group.requests,
          ok: group.ok,
          gatewayRejections: group.gatewayRejections,
          upstreamErrors: group.upstreamErrors,
          p95Ms: percentile(group.buckets, 0.95),
        })),
      // Null rather than a number computed over a window retention cannot cover.
      previous: trendAvailable && !truncated ? summarise(previous) : null,
    },
    topApis: [...byResource.entries()]
      .map(([resourceId, group]) => {
        const resource = names.get(resourceId);
        return {
          resourceId,
          // So the row's drill-down opens it under its own listing (ui-review, "hand-built addresses").
          kind: resource?.kind ?? null,
          // The `''` bucket is the estate's 404 traffic; `queryTraffic` only shows it to an admin.
          name: resource
            ? `${resource.name} ${resource.api_version}`
            : resourceId === ""
              ? "(no route matched)"
              : "(deleted)",
          requests: group.requests,
          ok: group.ok,
          gatewayRejections: group.gatewayRejections,
          upstreamErrors: group.upstreamErrors,
          errorRate: errorRate(group),
          p95Ms: percentile(group.buckets, 0.95),
        };
      })
      .sort((a, b) => b.requests - a.requests || a.resourceId.localeCompare(b.resourceId))
      .slice(0, MAX_TOP_APIS),
  };
}

// --------------------------------------------------------------------------- consumer

function applications(ctx: Ctx, scope: Scope) {
  const applications = scope.applications;
  if (applications !== null && applications.length === 0) return [];
  const where = applications === null ? "" : ` WHERE a.id IN (${applications.map(() => "?").join(", ")})`;
  return ctx.app.db
    .query<{ id: string; name: string; application_id: string; subscriptions: number }, string[]>(
      `SELECT a.id, a.name, a.id AS application_id,
              (SELECT COUNT(*) FROM subscription s
                WHERE s.application_id = a.id AND s.state = 'active') AS subscriptions
         FROM application a${where}
        ORDER BY a.name LIMIT ${MAX_SUBSCRIPTIONS_LISTED}`,
    )
    .all(...((applications ?? []) as string[]))
    .map((row) => ({
      id: row.id,
      name: row.name,
      applicationId: row.application_id,
      subscriptions: row.subscriptions,
    }));
}

// --------------------------------------------------------------------------- per-API health

/**
 * The points in a row's sparkline, which is the window cut into equal slices. Twenty-four is one
 * point an hour over the default day: enough to show a spike's shape, few enough that a row of
 * sparklines is still a row rather than a chart.
 */
export const HEALTH_SPARK_POINTS = 24;

/** The window a list row describes when the reader has not asked for another (workspace-api-catalog). */
export const HEALTH_DEFAULT_SINCE_MIN = 24 * 60;

export interface ResourceHealthQuery {
  resourceIds?: string[];
  applicationId: string;
  environment: string;
  sinceMin: number;
}

/**
 * Health for every API one application publishes, in one answer, for the APIs list (workspace-api-
 * catalog, "Show each API's health beside its name").
 *
 * One request rather than one per row, because a list of forty APIs asking forty questions is the
 * slow screen the dashboard's single endpoint was written to avoid. It is `queryTraffic` underneath, as
 * the dashboard's `topApis` is, so a row and the dashboard cannot disagree about one API's traffic.
 *
 * Every API the application publishes is in `items`, including the ones with no traffic, so the
 * list can say "no traffic" beside each of them rather than leaving a row blank. The refused share
 * and the failed share are separate figures for the reason the dashboard gives: a 429 and a 500 are
 * different news, and a combined "errors" share hides which one the owner has to act on.
 *
 * `visible` is false when the caller may not read this application's traffic. The telemetry scope
 * (`queryTraffic`) then returns nothing for it, so every figure is zero — and `visible` says that is the
 * scope speaking, not the API being quiet.
 */
export async function buildResourceHealth(ctx: Ctx, query: ResourceHealthQuery) {
  const user = requireUser(ctx);
  const now = Date.now();
  const sinceMs = now - query.sinceMin * 60_000;
  const sliceMs = (query.sinceMin * 60_000) / HEALTH_SPARK_POINTS;

  const apis = ctx.app.db
    .query<{ id: string; name: string; api_version: string; kind: string }, string[]>(
      `SELECT id, name, api_version, kind FROM resource WHERE application_id = ?
       ${query.resourceIds ? "AND id IN (SELECT value FROM json_each(?))" : ""}
       ORDER BY name, api_version`,
    )
    .all(query.applicationId, ...(query.resourceIds ? [JSON.stringify(query.resourceIds)] : []));

  const {groups:totals,series,truncated}=await queryTraffic(ctx.app.db,{
    mode:"health",environments:[query.environment],since:new Date(sinceMs).toISOString(),until:new Date(now+1).toISOString(),
    allowed:allowedResources(ctx,[query.applicationId],query.resourceIds),
    spark:{sinceMs,sliceMs,size:HEALTH_SPARK_POINTS},
  });
  return {
    applicationId: query.applicationId,
    environment: query.environment,
    sinceMin: query.sinceMin,
    sparkPoints: HEALTH_SPARK_POINTS,
    visible: user.isAdmin || user.applications.includes(query.applicationId),
    truncated,
    items: apis.map((api) => {
      const group = totals.get(api.id);
      const requests = group?.requests ?? 0;
      const refused = group?.gatewayRejections ?? 0;
      const failed = group?.upstreamErrors ?? 0;
      return {
        resourceId: api.id,
        name: api.name,
        apiVersion: api.api_version,
        kind: api.kind,
        requests,
        gatewayRejections: refused,
        upstreamErrors: failed,
        // Null rather than 0%: with no traffic there is no share, and 0% would read as healthy.
        gatewayRejectedShare: requests === 0 ? null : refused / requests,
        upstreamFailedShare: requests === 0 ? null : failed / requests,
        series: series.get(api.id) ?? zeroSeries(),
      };
    }),
  };
}

function zeroSeries(): number[] {
  return new Array<number>(HEALTH_SPARK_POINTS).fill(0);
}

// --------------------------------------------------------------------------- platform

function platformBlock(ctx: Ctx, scope: Scope) {
  const user = requireUser(ctx);
  const now = scope.now ?? Date.now();
  const soon = new Date(now + 30 * 86_400_000).toISOString();
  const nowIso = new Date(now).toISOString();

  const environments = scope.environments.map((environment) => {
    const health = healthFor(ctx, environment);
    if (health) {
      // Seeding the memo here is what stops `config-error` rebuilding this document again.
      scope.configErrors?.set(environment, health.errors as ConfigError[]);
    }
    const anchors = ctx.app.db
      .query<{ live: number; expiring: number }, [string, string, string]>(
        `SELECT COUNT(*) AS live,
                SUM(CASE WHEN not_after <= ? THEN 1 ELSE 0 END) AS expiring
           FROM trust_anchor
          WHERE environment = ? AND removed_at IS NULL AND not_after > ?`,
      )
      .get(soon, environment, nowIso)!;
    const activeTlsExceptions = ctx.app.db
      .query<{ n: number }, [string, string]>(
        `SELECT COUNT(*) AS n FROM tls_exception
          WHERE environment = ? AND revoked_at IS NULL AND expires_at > ?`,
      )
      .get(environment, nowIso)!.n;

    return {
      environment,
      hasTarget: health !== null,
      instances: health?.instances.length ?? 0,
      live: health?.liveInstances ?? 0,
      inSync: health?.inSync ?? false,
      projectionPending: health?.projectionPending ?? false,
      generatedAt: health?.generatedAt ?? null,
      configDigest: health?.configDigest ?? null,
      activeTlsExceptions,
      trustAnchors: anchors.live,
      expiringAnchors: anchors.expiring ?? 0,
      configErrors: health?.configErrors ?? 0,
    };
  });

  return {
    environments,
    ...bounded(platformAttention(ctx.app, scope, { jobs: user.isAdmin })),
    // Absent rather than empty for a non-admin: an empty block reads as "nothing is wrong".
    admin: user.isAdmin ? adminCounts(ctx) : null,
  };
}

function adminCounts(ctx: Ctx) {
  const one = (sql: string, args: string[] = []) =>
    ctx.app.db.query<{ n: number }, string[]>(sql).get(...args)!.n;
  return {
    failedJobs: one("SELECT COUNT(*) AS n FROM job WHERE state = 'failed'"),
    staleReleases: one("SELECT COUNT(*) AS n FROM release WHERE state IN ('failed', 'stale')"),
    downgrades: ctx.app.config.promotionChain.reduce(
      (sum, environment) => sum + [...policyFacts(ctx.app.db, environment).values()].filter((facts) => facts.downgraded).length,
      0,
    ),
  };
}
