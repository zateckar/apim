import { digestOf } from "../../../shared/canonical.ts";
import { activities, recordAction, restoreActivity, type Activity } from "../inactivity.ts";
import {
  admin,
  badRequest,
  conflict,
  json,
  notFound,
  owner,
  READ,
  readJson,
  type Router,
  type SessionCtx,
} from "../router.ts";
import { nextCursor, pageOf } from "./common.ts";
import { writeAudit } from "../audit.ts";

function current(ctx: SessionCtx, kind: string) {
  const item = activities(ctx.app, Date.now(), "WHERE kind=? AND id=?", [kind, ctx.params.id!])[0];
  if (!item) throw notFound("No current usage record");
  return item;
}

// Bind even unpublished edits to the exact review the administrator saw.
function impact(ctx: SessionCtx, item: Activity) {
  const products = ctx.app.db
    .query<{ name: string; id: string; subscriptions: number }, [string]>(
      `
    SELECT p.name,p.id,count(s.id) AS subscriptions FROM product_member m JOIN product p ON p.id=m.product_id
    LEFT JOIN subscription s ON s.product_id=p.id AND s.state IN ('active','pending','activating')
    WHERE m.resource_id=? GROUP BY p.id ORDER BY p.id`,
    )
    .all(item.id);
  const releases = ctx.app.db
    .query("SELECT id,environment FROM release WHERE resource_id=? AND state='converged' ORDER BY id")
    .all(item.id);
  const revisions = ctx.app.db
    .query<{ rev: number; draft: number }, [string]>(
      "SELECT rev,frozen_at IS NULL AS draft FROM revision WHERE resource_id=? ORDER BY rev",
    )
    .all(item.id);
  return {
    products,
    revisions,
    confirmation: digestOf({
      products,
      releases,
      revisions,
      revisionEpoch: item.revision_epoch,
      notice: item.notice_id,
      id: item.id,
      name: item.name,
      version: item.version,
      owner: item.owner,
      lastUsed: item.last_used,
      deadline: item.deadline,
    }),
  };
}

export function registerInactivityRoutes(router: Router, remove: (ctx: SessionCtx) => Response) {
  router.add(
    "POST",
    "/api/inactivity/targets/:id/review",
    admin("review lost gateway usage"),
    async (ctx) => {
      const body = await readJson<{ incident: string }>(ctx);
      const target = ctx.params.id!;
      return ctx.app.db
        .transaction(() => {
          const db = ctx.app.db;
          if (
            !body?.incident ||
            !db.query("SELECT 1 FROM usage_hold WHERE target_id=? AND incident=?").get(target, body.incident)
          )
            throw conflict("This incident has changed. Refresh Usage.");
          const reset = db.run(
            `UPDATE usage_activity SET since_ms=?,quiet_ms=0,grace_ms=0,through_ms=0,
        check_id=NULL,confirmed_ms=NULL,delivered_ms=NULL,deadline=NULL,notice_id=NULL,final_notice=NULL,
        warned=CASE WHEN suspended IS NOT NULL THEN warned END
        WHERE (kind,id) IN (SELECT kind,id FROM usage_affected WHERE target_id=?)`,
            [Date.now(), target],
          );
          db.run("UPDATE gateway_instance SET observed_since=NULL,usage_checked=0 WHERE target_id=?", [
            target,
          ]);
          db.run("DELETE FROM usage_hold WHERE target_id=?", [target]);
          writeAudit(db, {
            actor: ctx.user.id,
            action: "inactivity.loss-reviewed",
            subject: "target:" + target,
            outcome: "ok",
            detail: { incident: body.incident, reset: reset.changes },
          });
          return json({ reset: reset.changes });
        })
        .immediate();
    },
  );
  router.add("GET", "/api/inactivity", READ, (ctx) => {
    const params = ctx.url.searchParams;
    const page = pageOf(ctx);
    const conditions = ["1"];
    const args: (string | number)[] = [];
    if (!ctx.user.isAdmin) {
      conditions.push("owner IN (SELECT value FROM json_each(?))");
      args.push(JSON.stringify(ctx.user.applications));
    }
    for (const field of ["stage", "kind", "id"]) {
      const value = params.get(field);
      if (value) {
        conditions.push(field + "=?");
        args.push(value);
      }
    }
    const resource = params.get("resource");
    if (resource) {
      conditions.push(`kind='subscription' AND id IN (SELECT s.id FROM product_member m
        JOIN subscription s ON s.product_id=m.product_id WHERE m.resource_id=?)`);
      args.push(resource);
    }
    const search = params.get("q")?.trim();
    if (search) {
      conditions.push(
        "instr(lower(name||' '||coalesce(version,'')||' '||application||' '||owner||' '||environments),lower(?))>0",
      );
      args.push(search);
    }
    const rows = activities(
      ctx.app,
      Date.now(),
      "WHERE " +
        conditions.join(" AND ") +
        `
      ORDER BY CASE stage WHEN 'review' THEN 0 WHEN 'final' THEN 1 WHEN 'warned' THEN 2
        WHEN 'suspended' THEN 3 WHEN 'idle' THEN 4 ELSE 5 END, deadline, name, kind, id LIMIT ? OFFSET ?`,
      [...args, page.limit + 1, page.offset],
      true,
    );
    const policy = ctx.app.config.inactivity;
    return json({
      policy,
      holds: ctx.user.isAdmin
        ? ctx.app.db
            .query(
              `SELECT t.id,t.environment,t.name,h.incident,h.at_ms
        FROM usage_hold h JOIN target t ON t.id=h.target_id ORDER BY h.at_ms`,
            )
            .all()
        : [],
      gaps: ctx.user.isAdmin
        ? ctx.app.db
            .query(
              `SELECT t.environment,t.name AS target,i.name,
        CASE WHEN i.last_seen_at IS NULL OR i.last_seen_at<?1 THEN 'stale' ELSE 'unverified' END AS reason
        FROM gateway_instance i JOIN target t ON t.id=i.target_id
        WHERE i.revoked_at IS NULL AND (i.last_seen_at IS NULL OR i.last_seen_at<?1 OR i.observed_since IS NULL)
        AND EXISTS(SELECT 1 FROM route_gateway g WHERE g.target_id=t.id) ORDER BY t.environment,t.name,i.name`,
            )
            .all(new Date(Date.now() - ctx.app.config.instanceStaleAfterSec * 1000).toISOString())
        : [],
      total: rows[0]?.matched ?? 0,
      nextCursor: rows.length > page.limit ? nextCursor(page, page.limit) : null,
      items: rows.slice(0, page.limit).map((item) => ({
        ...item,
        impact: ctx.user.isAdmin && policy.enabled && item.kind === "api" && item.stage === "review" ? impact(ctx, item) : null,
      })),
    });
  });

  router.add(
    "POST",
    "/api/inactivity/:kind/:id/restore",
    owner("restore access", (ctx) => {
      const table =
        ctx.params.kind === "api" ? "resource" : ctx.params.kind === "subscription" ? "subscription" : null;
      if (!table) throw notFound("Unknown usage item");
      const subject = ctx.app.db
        .query<{ application_id: string }, [string]>("SELECT application_id FROM " + table + " WHERE id=?")
        .get(ctx.params.id!);
      if (!subject) throw notFound("Unknown usage item");
      return subject.application_id;
    }),
    async (ctx) => {
      const body = await readJson<{ notice?: string }>(ctx);
      return ctx.app.db
        .transaction(() => {
          const item = current(ctx, ctx.params.kind!);
          if (!item.warned || item.notice_id !== body?.notice || (!item.suspended && item.stage !== "warned"))
            throw conflict("This notice is no longer current. Refresh Usage.");
          restoreActivity(ctx.app, item, Date.now(), ctx.user.id, item.suspended ? "reactivated" : "kept");
          return json({ restored: true });
        })
        .immediate();
    },
  );

  router.add(
    "POST",
    "/api/inactivity/api/:id/delete",
    admin("confirm deletion of a suspended API"),
    async (ctx) => {
      const body = await readJson<{ name?: string; confirmation?: string }>(ctx);
      return ctx.app.db
        .transaction(() => {
          const item = current(ctx, "api");
          if (!ctx.app.config.inactivity.enabled || item.stage !== "review")
            throw conflict("This API is not eligible for deletion.");
          if (body?.name !== item.name) throw badRequest("Type the current API name to confirm deletion.");
          if (body.confirmation !== impact(ctx, item).confirmation)
            throw conflict("The API or its impact changed. Refresh Usage.");
          recordAction(ctx.app, item, "deleted", ctx.user.id);
          return remove(ctx);
        })
        .immediate();
    },
  );
}
