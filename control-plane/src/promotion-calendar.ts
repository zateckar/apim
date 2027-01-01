import { digestOf } from "../../shared/canonical.ts";
import { assertEnvironment, getResource, resourceOwner } from "./api/common.ts";
import { writeAudit } from "./audit.ts";
import { can } from "./auth.ts";
import { decrypt, encrypt } from "./crypto.ts";
import { newId } from "./db.ts";
import { emitIntegration } from "./integrations.ts";
import { promoteResource, type PublishInput } from "./operations.ts";
import { assertNotAwaitingPasswordChange, userFor } from "./principals.ts";
import { badRequest, conflict, HttpError, json, notFound, owner, readJson, reauthorize, type App, type Ctx, type Router } from "./router.ts";

interface Schedule {
  id: string;
  resource_id: string;
  application_id: string;
  actor: string;
  due_at: string;
  environment: string;
  fingerprint: string;
  command_enc: string;
  state: string;
  operation_id: string | null;
}

const access = owner("manage scheduled promotions", resourceOwner);
const path = "/api/resources/:id/promotion-schedules";
const graceMs = 15 * 60_000;

function notify(app: App, schedule: Schedule, state: string, actor: string) {
  const { id, resource_id: resource, application_id: publisher, environment, due_at: dueAt } = schedule;
  writeAudit(app.db, { actor, subject: "resource:" + resource, action: "promotion." + state,
    outcome: state === "refused" ? "failed" : "ok", detail: { id, environment, dueAt } });
  const applications = app.db.query<{ application_id: string },string[]>(`SELECT DISTINCT s.application_id
    FROM subscription s JOIN product_member m ON m.product_id=s.product_id
    WHERE m.resource_id=? AND s.environment=? AND s.state='active'`).all(resource, environment);
  const name = app.db.query<{name:string},string[]>("SELECT name FROM resource WHERE id=?").get(resource)?.name;
  for (const recipient of new Set([publisher, ...applications.map(a => a.application_id)])) {
    emitIntegration(app, recipient, "email", "promotion." + state, id + ":" + recipient, {
      environment,
      subject: `Promotion ${state} · ${name} in ${environment.toUpperCase()}`,
      body: `${name} in ${environment} · planned for ${dueAt}. Check Activity for current status.`,
    });
  }
}

function finish(app: App, job: Schedule, state: string, actor: string, operation?: string) {
  const changed = app.db.run(`UPDATE promotion_schedule SET state=?,command_enc=NULL,operation_id=?
    WHERE id=? AND state='pending'`, [state, operation ?? null, job.id]);
  if (changed.changes) notify(app,job,state,actor);
  return !!changed.changes;
}

// A withdrawal also invalidates any review that would promote *from* this stage.
// The caller commits the cancellation, outbox records and ownership or stage change together.
export function cancelSchedules(app: App, resource: string, actor: string, environment?: string) {
  const chain = app.config.promotionChain;
  const pending = app.db.query<Schedule,[string]>(
    "SELECT * FROM promotion_schedule WHERE resource_id=? AND state='pending'").all(resource);
  for (const job of pending) {
    if (!environment || job.environment === environment || chain[chain.indexOf(job.environment)-1] === environment) {
      finish(app,job,"cancelled",actor);
    }
  }
}

export function registerCalendar(router: Router) {
  router.add("GET", path, access, ctx => {
    const environment = assertEnvironment(ctx.app.config, ctx.url.searchParams.get("environment") ?? "");
    const latest = ctx.app.db.query(`SELECT id,state,due_at dueAt,operation_id operationId FROM promotion_schedule
      WHERE resource_id=? AND application_id=? AND environment=? ORDER BY rowid DESC LIMIT 1`)
      .get(ctx.params.id!, resourceOwner(ctx), environment);
    return json({ latest });
  });

  router.add("DELETE", path + "/:schedule", access, ctx => {
    const db = ctx.app.db;
    return db.transaction(() => {
      const job = db.query<Schedule,string[]>("SELECT * FROM promotion_schedule WHERE id=? AND resource_id=? AND application_id=?")
        .get(ctx.params.schedule!, ctx.params.id!, resourceOwner(ctx));
      if (!job) throw notFound("No such promotion");
      if (!finish(ctx.app,job,"cancelled",ctx.user.id)) throw conflict("This schedule has closed");
      return json({cancelled:true});
    })();
  });

  router.add("POST", path, access, async ctx => {
    const body = await readJson<PublishInput & {dueAt?: string}>(ctx, 16384);
    const key = ctx.req.headers.get("idempotency-key");
    if (!key || key.length > 160) throw badRequest("Supply an idempotency key");
    const { dueAt, environment, gateways, backendUrl, reviewDigest } = body ?? {};
    if (typeof environment !== "string" || typeof dueAt !== "string" || !Number.isFinite(Date.parse(dueAt)) ||
        new Date(dueAt).toISOString() !== dueAt || (backendUrl !== undefined && typeof backendUrl !== "string") ||
        (gateways !== undefined && (!Array.isArray(gateways) || gateways.some(g => typeof g !== "string"))) ||
        Object.keys(body).some(k => !["environment","dueAt","gateways","backendUrl","reviewDigest"].includes(k))) {
      throw badRequest("Supply a UTC time, destination and optional backend and gateways");
    }
    const row = getResource(ctx, ctx.params.id!);
    if (row.kafka_topic || row.platform_role || row.lifecycle !== "active") throw conflict("Choose an active standalone API");
    const { app, user } = ctx;
    const request = digestOf({ id: row.id, body });
    const replay = () => {
      const prior = app.db.query<{ id: string; request_digest: string; state: string },string[]>(
        "SELECT id,request_digest,state FROM promotion_schedule WHERE actor=? AND idempotency_key=?").get(user.id,key);
      if (prior && prior.request_digest !== request) throw conflict("Idempotency key already used");
      return prior ? json({ id: prior.id, state: prior.state }, {status:202}) : null;
    };
    const again = replay();
    if (again) return again;
    const delay = Date.parse(dueAt) - Date.now();
    if (delay < 60_000 || delay > 30 * 86400_000) throw badRequest("Choose a time between one minute and 30 days ahead");
    const command = JSON.stringify({environment, gateways, backendUrl, reviewDigest});
    const id = newId("schedule");
    return promoteResource(ctx, row, JSON.parse(command), { idempotencyKey: id, reviewPromotion(fingerprint) {
      reauthorize(ctx);
      const duplicate = replay();
      if (duplicate) return duplicate;
      const inserted = app.db.run(`INSERT OR IGNORE INTO promotion_schedule
        (id,resource_id,application_id,actor,environment,due_at,command_enc,fingerprint,state,idempotency_key,request_digest)
        VALUES(?,?,?,?,?,?,?,?,'pending',?,?)`, [id,row.id,row.application_id,user.id,environment,dueAt,
        encrypt(command,app.kek),fingerprint,key,request]);
      if (!inserted.changes) throw conflict("Cancel the pending promotion before scheduling another");
      notify(app,app.db.query<Schedule,string[]>("SELECT * FROM promotion_schedule WHERE id=?").get(id)!,"scheduled",user.id);
      return json({ id, state: "pending" }, {status:202});
    } });
  });
}

/**
 * When a promotion that met a passing failure is tried again: after as long as it is overdue, from 15 seconds
 * to two minutes, so the wait doubles without a count to keep. Never past the grace period, so the pass that
 * closes it is not put off.
 */
function nextAttempt(job: Schedule, now: number) {
  const due = Date.parse(job.due_at);
  return new Date(Math.min(now + Math.min(Math.max(now - due, 15_000), 120_000), due + graceMs)).toISOString();
}

export async function duePromotions(app: App, now = Date.now()) {
  // What was never tried goes first (NULL sorts first), then what has waited longest. By due time alone, ten that
  // kept failing filled every pass, and the eleventh's grace ended before its first attempt (review 2027-01-01).
  const due = app.db.query<Schedule,[string,string]>(`SELECT * FROM promotion_schedule
    WHERE state='pending' AND due_at<=? AND (next_attempt_at IS NULL OR next_attempt_at<=?)
    ORDER BY next_attempt_at,due_at,id LIMIT 10`)
    .all(new Date(now).toISOString(), new Date(now).toISOString());
  for (const job of due) {
    try {
      const user = userFor(app.db,job.actor);
      if (!user || !can(user,job.application_id) || now - Date.parse(job.due_at) > graceMs) throw conflict("Schedule expired or owner access changed");
      assertNotAwaitingPasswordChange(app,user,path);
      const url = new URL(path.replace(":id",job.resource_id),app.config.publicUrl);
      const ctx: Ctx = { app, user, access, sessionId:null, instance:null, params:{id:job.resource_id},
        req:new Request(url,{method:"POST"}), url, requestId:job.id };
      const row = getResource(ctx,job.resource_id);
      if (row.application_id !== job.application_id || row.lifecycle !== "active") throw conflict("Publisher changed");
      const command = JSON.parse(decrypt(job.command_enc, app.kek));
      await promoteResource(ctx,row,command,{ idempotencyKey: job.id, reviewPromotion(fingerprint, commit) {
        const current = userFor(app.db,job.actor);
        if (!current || !can(current,job.application_id) || current.isAdmin !== user.isAdmin ||
            Math.max(now,Date.now()) - Date.parse(job.due_at) > graceMs || fingerprint !== job.fingerprint) {
          throw conflict("Scheduled promotion needs review");
        }
        assertNotAwaitingPasswordChange(app,current,url.pathname);
        const response = commit();
        const operation = app.db.query<{id:string},string[]>("SELECT id FROM operation WHERE idempotency_key=?")
          .get(job.actor + ":" + job.id);
        if (!operation || !finish(app,job,"queued",job.actor,operation.id)) throw conflict("Schedule already closed");
        return response;
      } });
    } catch (error) {
      // Refused for good only when the answer would be the same on the next pass. A backend's name that
      // did not resolve, or a definition's host that timed out, is asked again until the grace period
      // ends — which is itself a conflict, above — rather than cancelling a planned release over one
      // lost packet (review 2026-12-23, calendar). `retryable` marks a conflict with another operation
      // still on its way, which ends when that one does.
      if (error instanceof HttpError && error.status < 500 && error.status !== 429 && !error.extra.retryable) {
        app.db.transaction(() => finish(app,job,"refused",job.actor))();
      } else {
        app.db.run("UPDATE promotion_schedule SET next_attempt_at=? WHERE id=? AND state='pending'",
          [nextAttempt(job, Math.max(now, Date.now())), job.id]);
        console.warn(`[cp] scheduled promotion ${job.id} will be tried again: ${String(error)}`);
      }
    }
  }
}

export function startCalendar(app: App) {
  let active: Promise<void> | null = null;
  const timer = setInterval(() => {
    if (!active) active = duePromotions(app).catch(() => console.error("Could not check scheduled promotions"))
      .finally(() => { active = null; });
  }, 15000);
  return async () => { clearInterval(timer); await active; };
}
