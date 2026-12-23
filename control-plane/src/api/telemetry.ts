import { completedHoursBefore } from "../metric-retention.ts";
import { compactMetrics, scopedSamples } from "../metric-samples.ts";
import { metricsDb, metricsPartial, queryTraffic } from "../metrics-store.ts";
import { percentile } from "../../../shared/telemetry.ts";
import { emptyTotals, groupBy, summarise, type Row } from "../metric-totals.ts";
export { emptyTotals, fold, groupBy, summarise, type Row, type Totals } from "../metric-totals.ts";
import { admin, badRequest, json, Router, requireUser, type Ctx, type SessionAccess } from "../router.ts";
import { environmentOf } from "./common.ts";

/**
 * Reading telemetry back (plan G4).
 *
 * Two rules that are policy, not implementation detail:
 *  - reads are application-scoped, because traffic volumes are a consumer relationship, not a discovery
 *    surface. The `''` (no-route) bucket is admin-only: it is the estate's 404 traffic and
 *    belongs to nobody.
 *  - every surface reports **three numbers**, never one "errors" figure. A 429 we produced and a
 *    500 the backend produced are different signals (review V1-25).
 */

function sinceOf(ctx: Ctx) {
  const raw = ctx.url.searchParams.get("sinceMin");
  const sinceMin = raw ? Number(raw) : 60;
  if (!Number.isInteger(sinceMin) || sinceMin < 1 || sinceMin > 60 * 24 * 7) {
    throw badRequest("sinceMin: expected an integer between 1 and 10080");
  }
  const now = Date.now();
  return {
    sinceIso: new Date(now - sinceMin * 60_000).toISOString(),
    until: new Date(now + 1).toISOString(),
    sinceMin,
  };
}

// Resolve ownership on the core connection before opening the metrics snapshot.
export function allowedResources(
  ctx: Ctx,
  scope?: readonly string[] | null,
  resourceIds?: readonly string[],
) {
  const user = requireUser(ctx);
  const applications = user.isAdmin
    ? (scope ?? null)
    : user.applications.filter((id) => !scope || scope.includes(id));
  // Cross-store reads never attach the metrics volume to a transaction on the core database.
  const allowed =
    applications === null
      ? (resourceIds ?? null)
      : ctx.app.db
          .query<{ id: string }, string[]>(
            `SELECT id FROM resource WHERE application_id IN (SELECT value FROM json_each(?))
       ${resourceIds ? "AND id IN (SELECT value FROM json_each(?))" : ""}`,
          )
          .all(JSON.stringify(applications), ...(resourceIds ? [JSON.stringify(resourceIds)] : []))
          .map((r) => r.id);
  return allowed;
}

// Offline qualification only. Callers supply small time slices for independent checks.
export function readWindow(
  db: ReturnType<typeof metricsDb>,
  environment: string,
  sinceIso: string,
  untilIso: string | undefined,
  allowed: readonly string[] | null,
  subscribedOnly = false,
): Row[] {
  if (allowed?.length === 0) return [];
  const packed = compactMetrics(db);
  const resources = "resource_id IN (SELECT value FROM json_each(?))";
  const scoped = packed && allowed !== null;
  const filter = scoped ? `series IN (SELECT id FROM metric_series WHERE ${resources})` : resources;
  if (packed && !db.query("SELECT 1 FROM metric_source WHERE environment=? LIMIT 1").get(environment))
    return [];
  const rows = db
    .query<Row, (string | number)[]>(
      `
    SELECT window_start, resource_id, subscription_id, instance_id, outcome, status,
           count, duration_ms_sum, duration_ms_max, bytes_in, bytes_out, buckets_json,
           gateway_buckets_json, backend_ms_sum, backend_count
    FROM ${scoped ? scopedSamples : "telemetry_rollup"}
    WHERE environment=? AND window_start>=? AND window_start<?
      ${allowed === null ? "" : `AND ${filter}`}
    ${subscribedOnly ? "AND subscription_id<>''" : ""}
    ORDER BY window_start DESC${packed ? "" : ", rowid DESC"}`,
    )
    .all(
      environment,
      sinceIso,
      untilIso ?? "9999-12-31T23:59:59.999Z",
      ...(allowed === null ? [] : [JSON.stringify(allowed)]),
    );
  return rows.reverse();
}

/**
 * The estate view is admin-only, and said here rather than only in the sidebar.
 *
 * `allowedResources` scopes rows to the caller's applications, so a member reading these endpoints was
 * never seeing somebody else's *traffic* — but the screen they are for is the estate's, "By
 * gateway" names every replica behind the proxy, and a nav that gates a screen while its API
 * answers anyone is a gate that is not there (finding 2). The member-facing use of this data is
 * the dashboard, which calls `allowedResources` directly and is unaffected.
 */
const estateReader: SessionAccess = admin(
  "estate-wide telemetry is admin-only; your own traffic is on the dashboard",
);

export function registerTelemetryRoutes(router: Router): void {
  router.add("GET", "/api/telemetry/hourly", estateReader, async (ctx) => {
    const environment = environmentOf(ctx);
    const resourceId = ctx.url.searchParams.get("resourceId");
    if (resourceId === null) throw badRequest("resourceId is required");
    const db = metricsDb(ctx.app.db);
    const { telemetryRetentionHours, telemetryHourlyRetentionHours } = ctx.app.config;
    const enabled = compactMetrics(db) && telemetryHourlyRetentionHours > telemetryRetentionHours;
    const since = new Date(Date.now() - telemetryHourlyRetentionHours * 3600000).toISOString();
    const before = enabled ? completedHoursBefore(db) : "";
    const rows = before
      ? db
          .query<Row, (string | number)[]>(
            `
      SELECT hour window_start, outcome, status, count, duration_ms_sum, duration_ms_max,
        bytes_in, bytes_out, buckets_json, gateway_buckets_json, backend_ms_sum, backend_count
      FROM metric_hour WHERE environment=? AND resource_id=? AND hour>=? AND hour<?
      ORDER BY hour DESC`,
          )
          .iterate(environment, resourceId, since, before)
      : [];
    return json({
      environment,
      resourceId,
      enabled,
      since,
      before: before || null,
      truncated: metricsPartial(ctx.app.db),
      items: [...groupBy(rows, (row) => row.window_start)]
        .reverse()
        .map(([windowStart, totals]) => ({ windowStart, ...summarise(totals) })),
    });
  });

  router.add("GET", "/api/telemetry/summary", estateReader, async (ctx) => {
    const environment = environmentOf(ctx);
    const { sinceIso, sinceMin, until } = sinceOf(ctx);
    const {
      totals,
      minutes: perMinute,
      outcomes,
      statuses,
      truncated,
    } = await queryTraffic(ctx.app.db, {
      mode: "summary",
      environments: [environment],
      since: sinceIso,
      until,
      allowed: null,
    });
    return json({
      environment,
      sinceMin,
      totals: summarise(totals),
      series: [...perMinute.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([windowStart, t]) => ({
          windowStart,
          requests: t.requests,
          ok: t.ok,
          gatewayRejections: t.gatewayRejections,
          upstreamErrors: t.upstreamErrors,
          p95Ms: percentile(t.buckets, 0.95),
        })),
      outcomes: [...outcomes.entries()]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .map(([outcome, count]) => ({ outcome, count })),
      statuses: [...statuses.entries()]
        .sort((a, b) => b[1] - a[1] || a[0] - b[0])
        .map(([status, count]) => ({ status, count })),
      truncated,
    });
  });

  router.add("GET", "/api/telemetry/resources", estateReader, async (ctx) => {
    const environment = environmentOf(ctx);
    const { sinceIso, sinceMin, until } = sinceOf(ctx);
    const { groups, truncated } = await queryTraffic(ctx.app.db, {
      mode: "resources",
      environments: [environment],
      since: sinceIso,
      until,
      allowed: null,
    });

    const names = new Map(
      ctx.app.db
        .query<{ id: string; name: string; api_version: string; kind: string }, never[]>(
          "SELECT id, name, api_version, kind FROM resource",
        )
        .all()
        .map((r) => [r.id, r]),
    );

    return json({
      environment,
      sinceMin,
      truncated,
      items: [...groups.entries()]
        .map(([resourceId, totals]) => {
          const resource = names.get(resourceId);
          return {
            resourceId,
            name: resource?.name ?? (resourceId === "" ? "(no route matched)" : "(deleted)"),
            apiVersion: resource?.api_version ?? null,
            kind: resource?.kind ?? null,
            ...summarise(totals),
          };
        })
        .sort((a, b) => b.requests - a.requests || a.resourceId.localeCompare(b.resourceId)),
    });
  });

  router.add("GET", "/api/telemetry/consumers", estateReader, async (ctx) => {
    const environment = environmentOf(ctx);
    const { sinceIso, sinceMin, until } = sinceOf(ctx);
    const { groups, truncated } = await queryTraffic(ctx.app.db, {
      mode: "consumers",
      environments: [environment],
      since: sinceIso,
      until,
      allowed: null,
    });

    const labels = new Map(
      ctx.app.db
        .query<{ id: string; application: string; product: string; application_id: string }, never[]>(
          `SELECT s.id, a.name AS application, p.name AS product, a.id AS application_id
             FROM subscription s
             JOIN application a ON a.id = s.application_id
             JOIN product p     ON p.id = s.product_id`,
        )
        .all()
        .map((r) => [r.id, r]),
    );

    return json({
      environment,
      sinceMin,
      truncated,
      items: [...groups.entries()]
        .map(([subscriptionId, totals]) => {
          const label = labels.get(subscriptionId);
          return {
            subscriptionId,
            application: label?.application ?? "(deleted)",
            product: label?.product ?? "(deleted)",
            applicationId: label?.application_id ?? null,
            ...summarise(totals),
          };
        })
        .sort((a, b) => b.requests - a.requests || a.subscriptionId.localeCompare(b.subscriptionId)),
    });
  });

  router.add("GET", "/api/telemetry/instances", estateReader, async (ctx) => {
    const environment = environmentOf(ctx);
    const { sinceIso, sinceMin, until } = sinceOf(ctx);
    const { groups, truncated } = await queryTraffic(ctx.app.db, {
      mode: "instances",
      environments: [environment],
      since: sinceIso,
      until,
      allowed: null,
    });

    const instances = ctx.app.db
      .query<
        {
          id: string;
          name: string;
          config_digest: string | null;
          last_seen_at: string | null;
          revoked_at: string | null;
          process_json: string | null;
        },
        [string]
      >(
        `SELECT gi.id, gi.name, gi.config_digest, gi.last_seen_at, gi.revoked_at, gi.process_json
           FROM gateway_instance gi JOIN target t ON t.id = gi.target_id
          WHERE t.environment = ? ORDER BY gi.name`,
      )
      .all(environment);

    const total = [...groups.values()].reduce((sum, t) => sum + t.requests, 0);
    return json({
      environment,
      sinceMin,
      truncated,
      items: instances.map((instance) => {
        const totals = groups.get(instance.id) ?? emptyTotals();
        return {
          instanceId: instance.id,
          name: instance.name,
          configDigest: instance.config_digest,
          lastSeenAt: instance.last_seen_at,
          revoked: Boolean(instance.revoked_at),
          process: instance.process_json
            ? (JSON.parse(instance.process_json) as Record<string, unknown>)
            : null,
          share: total === 0 ? 0 : totals.requests / total,
          ...summarise(totals),
        };
      }),
    });
  });
}
