import type { App } from "./router.ts";
import type { User } from "./auth.ts";
import { badRequest, json, notFound, READ, readJson, Router, SELF } from "./router.ts";
import { assertCan } from "./api/common.ts";
import { nowIso } from "./db.ts";
import { resourceSection } from "../../shared/resource-kind.ts";

/**
 * The notification feed — what happened that you may not have seen.
 *
 * Read from the **email outbox**, not from a second table of its own. Every business event this
 * portal considers worth telling somebody about already emits an email into `integration_event`:
 * an access request, the answer to one, a withdrawal, a deployment that finished. A parallel
 * `notification` table would be a second list of the same facts, free to disagree with the one that
 * was actually sent, and the first bug would be a bell that says something the mailbox does not.
 *
 * So the bell and the mailbox are one query with two renderings. The mailbox shows the message; the
 * bell shows its first line and a link to the screen that acts on it.
 *
 * "Read" is per reader and lives on the control plane (`mail_read_state`, schema-024). It used to
 * live in each browser, which made a message read on a laptop unread on a phone and let a cleared
 * browser mark the whole mailbox unread again. It is still one person's fact rather than the
 * estate's, so the marker is keyed by the reader and nobody else's view changes when it is written.
 *
 * Inactivity events use a real relay. Historical simulated deliveries keep their original marker.
 */

/** The closed vocabulary. A kind the portal has not heard of still renders, as its own subject. */
export type NotificationTone = "ok" | "warn" | "err" | "info";

export interface NotificationItem {
  /** Stable across polls and processes, so "read" survives both. */
  id: string;
  applicationId: string;
  applicationName: string;
  /** The outbox `kind`, verbatim — the UI groups on it, it does not parse it. */
  kind: string;
  /** One line. What happened, to what, where. */
  title: string;
  /** The original message or the delivery result. */
  body: string | null;
  /** Who it went to, once sent. */
  to: string[];
  /** `queued` and `retrying` are "not sent yet"; `delivered` is sent. */
  state: string;
  at: string;
  environment: string | null;
  tone: NotificationTone;
  /** The screen that acts on it, or `null` when there is nothing to do but know. */
  href: string | null;
  /** True when the transport only simulates external delivery. */
  simulated: boolean;
  /** Whether the reader this page was built for has read it (`mail_read_state`). */
  read: boolean;
}

interface Row {
  id: string;
  application_id: string;
  kind: string;
  subject: string;
  state: string;
  payload_json: string;
  result_json: string | null;
  created_at: string;
  updated_at: string;
  is_read: number;
}

/**
 * The most ids one request may mark read. It is the bound the portal itself keeps for the local
 * read state it migrates (`REMEMBER` in the UI), so a browser's whole legacy set fits in one call.
 */
const MAX_IDS = 500;

/** What a subject id turns out to name, once looked up. */
interface Subject {
  what: string;
  environment: string | null;
  href: string | null;
}

/** An operation's kind as a reader says it; the same words as Activity (notifications-and-mail). */
const OPERATION_LABEL: Record<string, string> = {
  publish: "Published",
  configure: "Settings changed",
  promote: "Promoted",
};

/**
 * Titles, by outbox kind. `%s` is the resolved subject.
 *
 * Written out rather than assembled from the kind: `subscription.request.rejected` is not a
 * sentence, and a reader should not have to know that the portal's outbox names events after the
 * skonet request that carried them.
 */
const TITLES: Record<string, { title: string; tone: NotificationTone; act: boolean }> = {
  "subscription.requested": { title: "You requested access to %s", tone: "info", act: false },
  "subscription.approval-needed": { title: "Someone is asking for access to %s", tone: "warn", act: true },
  "subscription.request.approved": { title: "Your access to %s was approved", tone: "ok", act: false },
  "subscription.request.rejected": { title: "Your request for %s was rejected", tone: "err", act: false },
  "subscription.approved": { title: "Access to %s is active", tone: "ok", act: false },
  "subscription.revoked": { title: "Access to %s was revoked", tone: "warn", act: false },
  "kafka.requested": { title: "You requested access to %s", tone: "info", act: false },
  "kafka.approval-needed": { title: "Someone is asking for access to %s", tone: "warn", act: true },
  "kafka.request.approved": { title: "Your access to %s was approved", tone: "ok", act: false },
  "kafka.request.rejected": { title: "Your request for %s was rejected", tone: "err", act: false },
  "operation.complete": { title: "%s", tone: "ok", act: false },
};

/**
 * Resolve the subjects of a page of events in batches rather than one query per row: a mailbox
 * of fifty messages should not be fifty round trips through the query planner.
 */
function subjectsOf(app: App, rows: Row[]): Map<string, Subject> {
  const out = new Map<string, Subject>();
  const ids = [...new Set(rows.map((row) => row.subject))];
  if (ids.length === 0) return out;
  const marks = ids.map(() => "?").join(",");

  // Delivery ids are scoped to one recipient. Retain the original headline in Mail even
  // after a replacement or withdrawal, but link only while this recipient can still act.
  const usage = rows.filter(row => row.kind.startsWith("inactivity."));
  if (usage.length) {
    const current = app.db.query<{notice_id:string;id:string},[string]>(
      "SELECT notice_id,id FROM usage_activity WHERE notice_id IN (SELECT value FROM json_each(?))"
    ).all(JSON.stringify(usage.map(row=>row.id)));
    const ids = new Map(current.map(item=>[item.notice_id,item.id]));
    for (const row of usage) {
      const id = ids.get(row.id);
      if (id) out.set(row.subject,{ what:"",environment:null,href:"/usage?id="+encodeURIComponent(id) });
    }
  }
  const notices = rows.filter(row => row.kind === "migration.announced");
  if (notices.length) {
    const active = app.db.query<{subject: string; environment: string; recipient: string},string[]>(`
      SELECT DISTINCT e.subject, n.environment, e.application_id recipient
      FROM integration_event e
      JOIN migration_notice n ON n.id=substr(e.subject,1,instr(e.subject,':')-1)
      JOIN resource r ON r.id=n.resource_id AND r.application_id=n.publisher
      JOIN resource successor ON successor.id=n.successor_id AND successor.lifecycle='active'
        AND successor.application_id=n.publisher
      JOIN release l ON l.resource_id=successor.id AND l.environment=n.environment AND l.state='converged'
      JOIN product_member m ON m.resource_id=n.resource_id
      JOIN subscription s ON s.product_id=m.product_id AND s.environment=n.environment AND s.state='active'
      WHERE s.application_id=e.application_id AND e.id IN (${notices.map(() => "?").join(",")})`)
      .all(...notices.map(row => row.id));
    for (const row of active) {
      out.set(row.subject, { what: "", environment: row.environment, href: `/${row.recipient}/dashboard` });
    }
  }

  for (const row of app.db
    .query<
      { id: string; product: string; consumer: string; consumer_id: string; environment: string },
      string[]
    >(
      `SELECT s.id, p.name AS product, a.name AS consumer, a.id AS consumer_id, s.environment
         FROM subscription s
         JOIN product p ON p.id = s.product_id
         JOIN application a ON a.id = s.application_id
        WHERE s.id IN (${marks})`,
    )
    .all(...ids)) {
    out.set(row.id, {
      what: `${row.product} in ${row.environment.toUpperCase()}`,
      environment: row.environment,
      // The consumer's own subscription list. The publisher-side rows are re-pointed at the
      // approvals queue below, because reading the request is not what the publisher has to do.
      href: `/${row.consumer_id}/subscriptions`,
    });
  }

  for (const row of app.db
    .query<
      { id: string; kind: string; environment: string; application_id: string; name: string | null; api_version: string | null; resource_id: string | null; resource_kind: string | null },
      string[]
    >(
      `SELECT o.id, o.kind, o.environment, o.application_id, o.resource_id, r.name, r.api_version, r.kind AS resource_kind
         FROM operation o
         LEFT JOIN resource r ON r.id = o.resource_id
        WHERE o.id IN (${marks})`,
    )
    .all(...ids)) {
    // In the words Activity uses for the same row (`operationKindLabel` in the UI) — the bell used
    // to say "publish of checkout v2 finished in DEV", the raw kind, beside a screen that said
    // "Published".
    const label = OPERATION_LABEL[row.kind] ?? row.kind;
    const what = row.name
      ? `${label}: ${row.name} ${row.api_version} is live in ${row.environment.toUpperCase()}`
      : `${label}: live in ${row.environment.toUpperCase()}`;
    out.set(row.id, {
      what,
      environment: row.environment,
      // Under the listing of its kind, the same mapping the portal's links use: an MCP server's
      // notification opened it under APIs (ui-review, "hand-built addresses").
      href: row.resource_id
        ? `/${row.application_id}/${resourceSection(row.resource_kind)}/${row.resource_id}`
        : `/${row.application_id}/activity`,
    });
  }

  for (const row of app.db
    .query<{ id: string; topic: string; environment: string; application_id: string }, string[]>(
      `SELECT ka.id, kt.name AS topic, kt.environment, ka.application_id
         FROM kafka_access ka
         JOIN kafka_topic kt ON kt.id = ka.topic_id
        WHERE ka.id IN (${marks})`,
    )
    .all(...ids)) {
    out.set(row.id, {
      what: `the ${row.topic} topic in ${row.environment.toUpperCase()}`,
      environment: row.environment,
      href: `/${row.application_id}/kafka`,
    });
  }

  return out;
}

/**
 * Which outbox events a caller may read: the email ones, for the applications `scope` names, or for
 * all of them when `scope` is `null` — what an administrator asking for the whole estate means.
 *
 * One clause, shared by the list, the unread count and the marks, so the three cannot disagree
 * about what "everything" is.
 */
function scopeOf(scope: string[] | null): { where: string; params: string[] } {
  if (scope === null) return { where: "integration = 'email'", params: [] };
  return {
    where: `integration = 'email' AND application_id IN (${scope.map(() => "?").join(",") || "NULL"})`,
    params: scope,
  };
}

/**
 * The applications a caller reads: the one the request names (already checked by the caller), or
 * everything they are in, or everything at all for an administrator.
 */
function scopeFor(user: User, applicationId: string | null): string[] | null {
  if (applicationId) return [applicationId];
  return user.isAdmin ? null : user.applications;
}

/**
 * One page of the feed, newest first, for the applications `scope` names. Each item says whether
 * `reader` has read it.
 */
export function notificationsFor(
  app: App,
  scope: string[] | null,
  limit: number,
  reader: string,
): NotificationItem[] {
  const { where, params } = scopeOf(scope);
  const rows = app.db
    .query<Row, string[]>(
      `SELECT id, application_id, kind, subject, state, payload_json, result_json, created_at, updated_at,
              EXISTS (SELECT 1 FROM mail_read_state m
                       WHERE m.principal_id = ? AND m.integration_event_id = integration_event.id) AS is_read
         FROM integration_event
        WHERE ${where}
        ORDER BY created_at DESC, id DESC
        LIMIT ${Math.trunc(limit)}`,
    )
    .all(reader, ...params);

  const names = new Map(
    app.db.query<{ id: string; name: string }, []>("SELECT id, name FROM application").all().map((a) => [a.id, a.name]),
  );
  const subjects = subjectsOf(app, rows);

  return rows.map((row) => {
    const payload = JSON.parse(row.payload_json) as { subject?: string; body?: string; environment?: string };
    const inactivity = row.kind.startsWith("inactivity.");
    const announcement = inactivity || row.kind === "migration.announced" || row.kind.startsWith("promotion.");
    const result = row.result_json ? (JSON.parse(row.result_json) as { simulated?: boolean; to?: string[]; body?: string; subject?: string }) : null;
    const known = TITLES[row.kind];
    const subject = subjects.get(row.subject);
    const what = subject?.what ?? row.subject;
    return {
      id: row.id,
      applicationId: row.application_id,
      applicationName: names.get(row.application_id) ?? row.application_id,
      kind: row.kind,
      // An unknown kind still says something true — the outbox subject line and what it is about —
      // rather than being dropped on the floor for not being in the table above.
      title: announcement ? payload.subject ?? row.kind :
        known ? known.title.replace("%s", what) : `${payload.subject ?? row.kind}: ${what}`,
      body: result?.body ?? payload.body ?? null,
      to: result?.to ?? [],
      state: row.state,
      at: row.created_at,
      environment: subject?.environment ?? (announcement ? payload.environment ?? null : null),
      tone: inactivity ? "warn" : known?.tone ?? "info",
      href: known?.act ? `/${row.application_id}/approvals` : (subject?.href ?? null),
      simulated: result?.simulated ?? !inactivity,
      read: row.is_read === 1,
    };
  });
}

/**
 * How many events in scope `reader` has not read. Counted over the whole scope rather than over the
 * page, so a bell that shows 25 items still says "41 unread" when there are 41.
 */
export function unreadFor(app: App, scope: string[] | null, reader: string): number {
  const { where, params } = scopeOf(scope);
  return (
    app.db
      .query<{ n: number }, string[]>(
        `SELECT COUNT(*) AS n FROM integration_event
          WHERE ${where}
            AND NOT EXISTS (SELECT 1 FROM mail_read_state m
                             WHERE m.principal_id = ? AND m.integration_event_id = integration_event.id)`,
      )
      .get(...params, reader)?.n ?? 0
  );
}

/**
 * Record that `reader` has read some events, and return how many were newly marked.
 *
 * Two selections. `ids` marks exactly those events, and any id outside the reader's scope is
 * silently not written, so a bulk request cannot mark somebody else's mail. Otherwise every event in
 * scope is marked, and `upTo` limits that to events created at or before it — so a message that
 * arrives between the feed being read and the button being pressed stays unread.
 *
 * `INSERT OR IGNORE` keeps a second mark of the same event a no-op, so a repeated request is safe.
 */
export function markRead(
  app: App,
  reader: string,
  scope: string[] | null,
  selection: { ids: string[] } | { upTo: string | null },
): number {
  const { where, params } = scopeOf(scope);
  const now = nowIso();
  if ("ids" in selection) {
    if (selection.ids.length === 0) return 0;
    const marks = selection.ids.map(() => "?").join(",");
    return app.db
      .run(
        `INSERT OR IGNORE INTO mail_read_state (principal_id, integration_event_id, read_at)
         SELECT ?, id, ? FROM integration_event
          WHERE ${where} AND id IN (${marks})`,
        [reader, now, ...params, ...selection.ids],
      ).changes;
  }
  const bound = selection.upTo ? "AND created_at <= ?" : "";
  return app.db
    .run(
      `INSERT OR IGNORE INTO mail_read_state (principal_id, integration_event_id, read_at)
       SELECT ?, id, ? FROM integration_event
        WHERE ${where} ${bound}`,
      [reader, now, ...params, ...(selection.upTo ? [selection.upTo] : [])],
    ).changes;
}

/** Whether an event is in the scope the caller reads. An event outside it does not exist for them. */
function inScope(app: App, scope: string[] | null, id: string): boolean {
  const { where, params } = scopeOf(scope);
  return (
    app.db
      .query<{ n: number }, string[]>(`SELECT COUNT(*) AS n FROM integration_event WHERE ${where} AND id = ?`)
      .get(...params, id)?.n === 1
  );
}

export function registerNotificationRoutes(router: Router): void {
  /**
   * The bell and the mailbox read the same list; only `limit` differs. `applicationId` narrows it
   * to one application, which is what the shell asks for — the bell counts what is unread *here*,
   * not across every application somebody happens to be a member of.
   */
  // `?applicationId` is an optional narrowing, checked in the handler rather than declared: every
  // other caller (no `applicationId`) reads their own scope instead of one named application.
  router.add("GET", "/api/notifications", READ, (ctx) => {
    const user = ctx.user;
    const applicationId = ctx.url.searchParams.get("applicationId");
    if (applicationId) assertCan(user, applicationId, "read this application's notifications");
    const asked = Number(ctx.url.searchParams.get("limit") ?? 50);
    const limit = Number.isFinite(asked) ? Math.min(200, Math.max(1, Math.trunc(asked))) : 50;
    const scope = scopeFor(user, applicationId);
    const items = notificationsFor(ctx.app, scope, limit, user.id);
    return json({
      items,
      unread: unreadFor(ctx.app, scope, user.id),
      // Real deliveries retain their provenance even after enforcement is disabled.
      transport: items.some(item => !item.simulated) ? "mixed" : "simulated",
    });
  });

  /**
   * Mark events read, for the signed-in reader. Two shapes, one route:
   *
   * - `{ ids }` — these events. The migration of a browser's old local read state sends this once.
   * - `{ applicationId?, upTo? }` — everything in scope, or in one application; `upTo` (an ISO time,
   *   normally the newest item the reader has seen) keeps anything that arrived since from being
   *   marked by a click it was not part of.
   *
   * `SELF` is the declared rule — the write changes only the caller's own read state, so there is no
   * owning application to name. The scope is the reader's own: a reader can never write a marker for
   * an event they could not read, and a marker is keyed by the reader, so nobody else's read state
   * is touched either way.
   */
  router.add("POST", "/api/notifications/read", SELF, async (ctx) => {
    const user = ctx.user;
    const body = await readJson<{ ids?: unknown; applicationId?: unknown; upTo?: unknown }>(ctx);
    const applicationId = typeof body.applicationId === "string" && body.applicationId ? body.applicationId : null;
    if (applicationId) assertCan(user, applicationId, "read this application's notifications");
    const scope = scopeFor(user, applicationId);

    if (body.ids !== undefined) {
      if (body.upTo !== undefined) throw badRequest("give ids or upTo, not both");
      if (
        !Array.isArray(body.ids) ||
        body.ids.length > MAX_IDS ||
        !body.ids.every((id) => typeof id === "string" && id.length > 0 && id.length <= 200)
      ) {
        throw badRequest(`ids must be up to ${MAX_IDS} notification ids`);
      }
      return json({ marked: markRead(ctx.app, user.id, scope, { ids: body.ids as string[] }) });
    }

    // Normalised to the form `created_at` is stored in, so the comparison is between like strings.
    let upTo: string | null = null;
    if (body.upTo !== undefined && body.upTo !== null) {
      const time = typeof body.upTo === "string" ? Date.parse(body.upTo) : Number.NaN;
      if (!Number.isFinite(time)) throw badRequest("upTo must be an ISO time");
      upTo = new Date(time).toISOString();
    }
    return json({ marked: markRead(ctx.app, user.id, scope, { upTo }) });
  });

  router.add("POST", "/api/notifications/:id/read", SELF, (ctx) => {
    const user = ctx.user;
    const id = ctx.params.id!;
    // Not in scope is the same answer as not existing: the reader is not told that it is someone
    // else's message.
    if (!inScope(ctx.app, scopeFor(user, null), id)) throw notFound("no such notification for you");
    return json({ marked: markRead(ctx.app, user.id, scopeFor(user, null), { ids: [id] }) });
  });
}
