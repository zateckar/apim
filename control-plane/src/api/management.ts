import { QUALITY_ACTIONS, type Check } from "../../../shared/integrations.ts";
import { registerSimulations } from "../simulation.ts";
import { writeAudit } from "../audit.ts";
import { newId, nowIso } from "../db.ts";
import { integrationPage, latestNotice } from "../integration-map.ts";
import { emitIntegration } from "../integrations.ts";
import { assertNoWithdrawal } from "../withdrawal.ts";
import { admin, badRequest, conflict, forbidden, json, notFound, owner, readJson, Router, type SessionCtx } from "../router.ts";
import { assertEnvironment, getResource } from "./common.ts";

function application(ctx: SessionCtx) {
  const id = ctx.params.applicationId!;
  if (!ctx.app.db.query("SELECT 1 FROM application WHERE id=?").get(id)) throw notFound("No such application");
  return id;
}

function stage(ctx: SessionCtx) {
  return assertEnvironment(ctx.app.config, ctx.url.searchParams.get("environment") ?? "");
}

function page(ctx: SessionCtx, scope: string | null) {
  const number = Number(ctx.url.searchParams.get("page") ?? 0);
  if (!Number.isSafeInteger(number) || number < 0 || number > 1000000) throw badRequest("Invalid page");
  return json(integrationPage(ctx.app, scope, stage(ctx), number));
}

export function registerManagementRoutes(router: Router) {
  registerSimulations(router);
  const root = "/api/management/applications/:applicationId";
  router.add("GET", root + "/integrations", owner("inspect this application's integrations", application),
    ctx => page(ctx, ctx.params.applicationId!));
  router.add("GET", "/api/management/admin/integrations", admin("inspect all integrations"), ctx => page(ctx, null));

  router.add("PUT", "/api/management/admin/quality", admin("configure quality checks"), async ctx => {
    const body = await readJson<{ checks?: Check[] }>(ctx, 4096);
    const checks = body?.checks;
    if (!Array.isArray(checks) || !checks.length || new Set(checks).size !== checks.length ||
        checks.some(k => typeof k !== "string" || !Object.hasOwn(QUALITY_ACTIONS, k))) {
      throw badRequest("Select one or more distinct quality checks");
    }
    const db = ctx.app.db;
    db.transaction(() => {
      db.run("INSERT OR REPLACE INTO quality_profile(id, checks_json) VALUES(1,?)", [JSON.stringify(checks)]);
      writeAudit(db, { actor: ctx.user.id, action: "quality.configure", subject: "quality:platform", outcome: "ok", detail: { checks } });
    })();
    return json({ checks });
  });

  // Application scope is a ceiling even for an administrator. Resolve both objects in the
  // transaction after the body arrives, never from a publisher id supplied in JSON.
  router.add("POST", root + "/resources/:id/migrations", owner("announce this migration", application), async ctx => {
    const body = await readJson<{ successorId?: string; targetDate?: string }>(ctx, 4096);
    const { successorId, targetDate } = body ?? {};
    const environment = stage(ctx);
    const publisher = ctx.params.applicationId!;
    if (typeof successorId !== "string" || !successorId || successorId === ctx.params.id) throw badRequest("Choose a different successor");
    if (typeof targetDate !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(targetDate) ||
      !Number.isFinite(Date.parse(targetDate)) || new Date(targetDate).toISOString().slice(0,10) !== targetDate ||
      targetDate <= nowIso().slice(0,10)) throw badRequest("Choose a future migration date in YYYY-MM-DD");
    const db = ctx.app.db;
    return json(db.transaction(() => {
      const current = getResource(ctx, ctx.params.id!);
      const next = getResource(ctx, successorId);
      if (current.application_id !== publisher || next.application_id !== publisher) throw forbidden("Both resources must belong to this publisher");
      assertNoWithdrawal(db,successorId,environment);
      if (next.lifecycle !== "active" || !db.query(
        "SELECT 1 FROM release WHERE resource_id=? AND environment=? AND state='converged'",
      ).get(successorId, environment)) throw conflict("Choose an active successor released in this environment");
      const last = latestNotice(db, current.id, environment);
      if (last?.successorId === successorId && last.targetDate === targetDate) return { id: last.id, repeated: true };
      const id = newId("migration");
      // Never revive an old announcement if the latest successor is later removed.
      db.run("DELETE FROM migration_notice WHERE resource_id=? AND environment=?", [current.id, environment]);
      db.run(`INSERT INTO migration_notice(id, resource_id, successor_id, environment, publisher, target_date, created_at)
        VALUES(?,?,?,?,?,?,?)`, [id, current.id, successorId, environment, publisher, targetDate, nowIso()]);
      const recipients = db.query<{ application_id: string }, string[]>(`SELECT DISTINCT s.application_id
        FROM subscription s JOIN product_member m ON s.product_id=m.product_id
        WHERE m.resource_id=? AND s.environment=? AND s.state='active'`).all(current.id, environment);
      for (const recipient of recipients) {
        emitIntegration(ctx.app, recipient.application_id, "email", "migration.announced", id + ":" + recipient.application_id, {
          environment,
          subject: `Migration for ${current.name} ${current.api_version} in ${environment}`,
          body: `Move to ${next.name} ${next.api_version} by ${targetDate}. Review the migration in Dashboard → Integrations.`,
        });
      }
      writeAudit(db, { actor: ctx.user.id, action: "migration.announce", subject: "resource:" + current.id,
        outcome: "ok", detail: { id, successorId, environment, targetDate, notified: recipients.length } });
      return { id, notified: recipients.length };
    })());
  });

  router.add("POST", root + "/resources/:id/acknowledgements", owner("acknowledge a migration", application), async ctx => {
    const body = await readJson<{ noticeId?: string }>(ctx, 4096);
    const environment = stage(ctx);
    const consumer = ctx.params.applicationId!;
    const db = ctx.app.db;
    return json(db.transaction(() => {
      const resource = ctx.params.id!;
      const current = latestNotice(db, resource, environment);
      if (!current || current.id !== body?.noticeId) throw conflict("Refresh the current announcement");
      if (!db.query(`SELECT 1 FROM subscription s JOIN product_member m ON m.product_id=s.product_id
        WHERE s.state='active' AND m.resource_id=? AND s.application_id=? AND s.environment=?`)
        .get(resource, consumer, environment)) throw forbidden("An active subscription is required");
      const result = db.run("INSERT OR IGNORE INTO migration_receipt VALUES(?,?,?)", [current.id, consumer, nowIso()]);
      if (result.changes) writeAudit(db, { actor: ctx.user.id, action: "migration.acknowledge", subject: "resource:" + resource,
        outcome: "ok", detail: { id: current.id, consumer, environment } });
      return { acknowledged: true };
    })());
  });
}
