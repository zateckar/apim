import { UNIT_CATALOGUE } from "../../../shared/policy.ts";
import { RESOURCE_KINDS } from "../../../shared/types.ts";
import {
  auditCsv,
  auditRows,
  AUDIT_EXPORT_MAX_ROWS,
  decodeAuditPosition,
  encodeAuditPosition,
  type AuditFilter,
  type AuditPosition,
  type AuditRow,
} from "../audit.ts";
import { gatewayUrlsFor } from "../config.ts";
import { nginxFor } from "../nginx.ts";
import type { DB } from "../db.ts";
import { displayNames } from "../principals.ts";
import { admin, badRequest, json, notFound, READ, Router, type Ctx } from "../router.ts";
import { gatewayAddresses, gatewaysIn, instancesFor, publicGatewayUrl } from "./fleet.ts";

export function registerAdminRoutes(router: Router): void {
  /**
   * Everything the portal needs to render, and **session-scoped since v5** `[P1-01]`. It was
   * public because the sign-in screen read the development user list off it — and it carries every
   * gateway URL the playground may use, which is not something to hand an anonymous caller. The
   * sign-in screen now reads `GET /api/auth/providers` instead.
   */
  router.add("GET", "/api/meta", READ, (ctx) => {
    const all = instancesFor(ctx);
    const environments = ctx.app.config.promotionChain.map((environment) => {
      const instances = all.filter((i) => i.environment === environment);
      // Where a consumer calls this environment: the reverse proxy in front of the replicas. It
      // is one address however many replicas there are, and it is the one every URL in the portal
      // is built from.
      const publicUrl = publicGatewayUrl(ctx.app.db, environment);
      const replicas = gatewayUrlsFor(ctx.app.config, environment);
      return {
        environment,
        instances: instances.length,
        // What the UI multiplies a rate limit by: "calls x instances" (design section 5.7).
        liveInstances: instances.filter((i) => !i.stale && !i.revoked).length,
        publicUrl,
        /**
         * Where the playground may send a request here, and what a copyable `curl` addresses
         * (plan §11, review `[P2-07]`). An empty list means the console says the playground is
         * unavailable in this environment and names `TARGETS_FILE`.
         *
         * Individual replica addresses are administration, not documentation: a consumer given one
         * is holding a URL that stops working the next time the fleet is resized, and the proxy
         * exists precisely so nobody has to. So a member is offered the published address only.
         */
        gateways: ctx.user?.isAdmin
          ? replicas
          : publicUrl
            ? [{ label: environment, url: publicUrl }]
            : [],
        /**
         * The gateways an API can be published on here — the localities, not the replicas. Named
         * separately from `gateways` above, which is the playground's list of places to send a
         * request and has meant that since v4; renaming either would have broken the other.
         */
        localities: gatewaysIn(ctx.app.db, environment).map((t) => ({
          name: t.name,
          nginx: nginxFor(ctx.app.config, environment, t.name),
          label: t.label,
          addresses: gatewayAddresses(t),
          paused: Boolean(t.paused),
        })),
      };
    });
    return json({
      environments,
      chain: ctx.app.config.promotionChain,
      // The stages with a Kafka cluster — TEST and PROD — which the Kafka screens walk instead of
      // the chain (kafka-workspace, "Kafka has its own stages").
      kafkaChain: ctx.app.config.kafka.environments,
      kinds: RESOURCE_KINDS,
      policyUnits: UNIT_CATALOGUE,
      publicUrl: ctx.app.config.publicUrl,
      telemetryRetentionHours: ctx.app.config.telemetryRetentionHours,
      authProviders: ctx.app.config.authProviders,
    });
  });

  // ---------------------------------------------------------------- targets and fleet

  router.add("GET", "/api/targets", READ, (ctx) =>
    json({
      items: ctx.app.db
        .query(
          `SELECT id, environment, name, adapter, enforce, paused
             FROM target ORDER BY environment, name`,
        )
        .all(),
    }),
  );

  // The whole row — payload, attempts, the last error verbatim — is the machinery under an
  // operation, not the operation. An owner follows their own work on `/api/operations/:id`, which
  // is owner-scoped; this is the administrator's view of the queue, like the audit log beside it.
  router.add("GET", "/api/jobs/:id", admin("the job queue is admin-only; follow your own work on its operation"), (ctx) => {
    const row = ctx.app.db.query("SELECT * FROM job WHERE id = ?").get(ctx.params.id!);
    if (!row) throw notFound(`no job ${ctx.params.id}`);
    return json(row);
  });

  /**
   * The audit trail, newest first, a page at a time: `?limit=&cursor=` and a `nextCursor`, the shape
   * every list here has. The filters are on the server, because a search of the latest few hundred
   * rows cannot find an event from last spring (platform-administration, *Make audit events easy to
   * scan*). The export below takes the same filters.
   */
  router.add("GET", "/api/audit", admin("the audit log is admin-only"), (ctx) => {
    const limitRaw = ctx.url.searchParams.get("limit");
    const limit = limitRaw ? Number(limitRaw) : 100;
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
      throw badRequest("limit: expected an integer between 1 and 500");
    }
    // One more than the page, so a next page is known to exist without a second query.
    const rows = auditRows(ctx.app.db, auditFilterOf(ctx), { after: auditCursorOf(ctx), limit: limit + 1 });
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    return json({
      items: namedAuditRows(ctx.app.db, page),
      nextCursor: rows.length > limit && last ? encodeAuditPosition(last) : null,
    });
  });

  /**
   * The same filter as a CSV file for an auditor to keep. It is refused above `AUDIT_EXPORT_MAX_ROWS`
   * rather than cut short: a partial export that looks complete is the failure this exists to avoid.
   */
  router.add("GET", "/api/audit/export", admin("the audit log is admin-only"), (ctx) => {
    const rows = auditRows(ctx.app.db, auditFilterOf(ctx), { after: null, limit: AUDIT_EXPORT_MAX_ROWS + 1 });
    if (rows.length > AUDIT_EXPORT_MAX_ROWS) {
      throw badRequest(
        `the filters match more than ${AUDIT_EXPORT_MAX_ROWS} events, and an export is never cut short; ` +
          "narrow the date range or the filters",
      );
    }
    return new Response(auditCsv(namedAuditRows(ctx.app.db, rows)), {
      headers: {
        "content-type": "text/csv; charset=utf-8",
        "content-disposition": `attachment; filename="audit-${new Date().toISOString().slice(0, 10)}.csv"`,
        // An audit extract is a copy of a record; no cache should keep one.
        "cache-control": "no-store",
      },
    });
  });
}

/**
 * The filter a list and its export share, read off the query string. Each value is checked here and
 * refused with a `400` that names the parameter, rather than reaching SQL as whatever was sent.
 */
function auditFilterOf(ctx: Ctx): AuditFilter {
  const params = ctx.url.searchParams;
  const filter: AuditFilter = {};
  const action = textParam(params, "action", 80);
  if (action !== undefined) {
    if (!/^[a-z0-9_.-]+$/.test(action)) {
      throw badRequest("action: expected a code such as subscription.create, or a prefix such as subscription.");
    }
    filter.action = action;
  }
  filter.actor = textParam(params, "actor", 200);
  const subject = textParam(params, "subject", 200);
  if (subject !== undefined) {
    if (!subject.includes(":")) throw badRequest("subject: expected kind:id, for example resource:res_1a2b3c");
    filter.subject = subject;
  }
  filter.text = textParam(params, "q", 200);
  const from = textParam(params, "from", 40);
  if (from !== undefined) filter.from = instantOf(from, "from");
  const to = textParam(params, "to", 40);
  if (to !== undefined) filter.to = instantOf(to, "to");
  // ISO-8601 in one format (`toISOString`), so comparing the strings compares the instants.
  if (filter.from && filter.to && filter.from > filter.to) throw badRequest("from must be on or before to");
  return filter;
}

function textParam(params: URLSearchParams, name: string, max: number): string | undefined {
  const value = params.get(name)?.trim();
  if (!value) return undefined;
  if (value.length > max) throw badRequest(`${name}: at most ${max} characters`);
  return value;
}

/**
 * A bound as an ISO-8601 instant. A bare date is that whole day in UTC, so the range a person types
 * (1 to 31 December) takes in the last day, and `to` runs to the final millisecond of its day. A time
 * without an offset is UTC as well: ECMAScript reads it in the server's own zone, which nobody asked for.
 */
function instantOf(raw: string, field: "from" | "to"): string {
  const day = /^\d{4}-\d{2}-\d{2}$/.test(raw);
  const zoned = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(raw);
  const start = Date.parse(day ? `${raw}T00:00:00.000Z` : zoned ? raw : `${raw}Z`);
  const bound = field === "to" && day ? start + 86_400_000 - 1 : start;
  const date = new Date(bound);
  // 30 February is read as 2 March, which is another range than the one asked for.
  const written = /^\d{4}-\d{2}-\d{2}/.exec(raw)?.[0];
  const midnight = written ? new Date(`${written}T00:00:00.000Z`) : null;
  const real = !midnight || (!Number.isNaN(midnight.getTime()) && midnight.toISOString().startsWith(written!));
  if (Number.isNaN(date.getTime()) || !real) {
    throw badRequest(`${field}: expected an ISO-8601 date or timestamp, for example 2026-12-01`);
  }
  return date.toISOString();
}

function auditCursorOf(ctx: Ctx): AuditPosition | null {
  const raw = ctx.url.searchParams.get("cursor");
  if (!raw) return null;
  const position = decodeAuditPosition(raw);
  if (!position) throw badRequest("cursor: not a valid cursor");
  return position;
}

/**
 * The rows with the two names the screen and the export show beside their ids. An id stopped being
 * readable the moment a principal was not called `alice` `[P2-03]`, so names are resolved here, one
 * query per kind for the page. Anything unresolved comes back as itself — an id whose principal is
 * gone is still the truthful answer to "who did this".
 */
function namedAuditRows(db: DB, rows: AuditRow[]) {
  const names = displayNames(
    db,
    rows.map((row) => row.actor),
  );
  const subjects = subjectNames(
    db,
    rows.map((row) => row.subject),
  );
  return rows.map((row) => ({
    id: row.id,
    at: row.at,
    actor: row.actor,
    actorName: names.get(row.actor) ?? row.actor,
    action: row.action,
    subject: row.subject,
    subjectName: subjects.get(row.subject) ?? null,
    outcome: row.outcome,
    detail: row.detail,
  }));
}

/**
 * The subject's name, for the kinds a reader can go and look at — `platform-administration`,
 * *Make audit events easy to scan*. The same reasoning as `actorName` `[P2-03]`: `resource:res_8f2…`
 * answers "what was changed" for nobody. One query per kind for the page, and a subject whose row is
 * gone (or whose kind has no name, like `environment:prod`) resolves to nothing, so the screen shows
 * the stored id rather than a name that is no longer true.
 */
function subjectNames(db: Parameters<typeof displayNames>[0], subjects: string[]): Map<string, string> {
  const byKind = new Map<string, Set<string>>();
  for (const subject of subjects) {
    const at = subject.indexOf(":");
    if (at <= 0) continue;
    const kind = subject.slice(0, at);
    if (!byKind.has(kind)) byKind.set(kind, new Set());
    byKind.get(kind)!.add(subject.slice(at + 1));
  }
  const out = new Map<string, string>();
  const lookup = (kind: string, sql: (placeholders: string) => string) => {
    const ids = [...(byKind.get(kind) ?? [])];
    if (ids.length === 0) return;
    const rows = db
      .query<{ id: string; name: string }, string[]>(sql(ids.map(() => "?").join(",")))
      .all(...ids);
    for (const row of rows) out.set(`${kind}:${row.id}`, row.name);
  };
  lookup("resource", (p) => `SELECT id, name || ' ' || api_version AS name FROM resource WHERE id IN (${p})`);
  lookup("application", (p) => `SELECT id, name FROM application WHERE id IN (${p})`);
  lookup("product", (p) => `SELECT id, name FROM product WHERE id IN (${p})`);
  const users = [...(byKind.get("user") ?? [])];
  if (users.length > 0) {
    // `displayNames` answers an unknown id with the id itself; only a real name is a name here.
    for (const [id, name] of displayNames(db, users)) if (name !== id) out.set(`user:${id}`, name);
  }
  return out;
}
