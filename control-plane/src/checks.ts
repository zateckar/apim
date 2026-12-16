import { evaluate, validExpectations, type CheckOutcome, type SavedCheck } from "../../shared/checks.ts";
import { writeAudit } from "./audit.ts";
import { decrypt, encrypt } from "./crypto.ts";
import { newId, nowIso } from "./db.ts";
import { composeCall, forwardCall, takeRateSlot } from "./playground.ts";
import { assertNotAwaitingPasswordChange, userFor } from "./principals.ts";
import { badRequest, conflict, forbidden, json, notFound, readJson, Router, SELF, type App } from "./router.ts";
import { assertEnvironment, getResource } from "./api/common.ts";

interface Stored {
  id: string;
  actor: string;
  resource_id: string;
  publisher: string;
  subscription_id: string | null;
  operation_id: string;
  environment: string;
  collection: string;
  name: string;
  expected_enc: string;
  schedule: SavedCheck["schedule"];
  promotion_id: string | null;
  next_at: string;
  last_json: string | null;
}

function view(app: App, row: Stored): SavedCheck {
  const values = JSON.parse(decrypt(row.expected_enc, app.kek));
  // Checks created before path parameters held just the expectations.
  const { expected, pathParams } = values.expected ? values : {expected: values, pathParams: {}};
  return { id: row.id, collection: row.collection, name: row.name, operationId: row.operation_id,
    environment: row.environment, schedule: row.schedule, expected, pathParams,
    last: row.last_json ? JSON.parse(row.last_json) : null };
}

function compose(app: App, row: Stored) {
  const user = userFor(app.db, row.actor);
  if (!user) throw forbidden("The check owner is disabled");
  assertNotAwaitingPasswordChange(app, user, "/api/playground/checks");
  if (!app.db.query("SELECT 1 FROM resource WHERE id=? AND application_id=?").get(row.resource_id, row.publisher)) {
    throw conflict("The publisher has changed");
  }
  // An automated call never borrows the administrator's ability to act for other applications.
  const pathParams = Object.assign(Object.create(null), view(app,row).pathParams);
  const call = composeCall(app, { ...user, isAdmin: false }, { resourceId: row.resource_id,
    operationId: row.operation_id, subscriptionId: row.subscription_id, environment: row.environment, pathParams });
  const placeholders = new Set(Array.from((call.operation?.template ?? "").matchAll(/\{([^}]+)\}/g), m => m[1]!));
  if (Object.keys(pathParams).some(k => !placeholders.has(k))) throw badRequest("Supply only current path parameters");
  if (!["GET","HEAD"].includes(call.method) || call.body !== null || call.route.kind !== "rest") {
    throw badRequest("Automated checks require a body-free REST GET or HEAD");
  }
  return call;
}

async function execute(app: App, row: Stored): Promise<CheckOutcome> {
  const result: CheckOutcome = { at: nowIso(), status: null, durationMs: null, failures: [] };
  try {
    const call = compose(app, row);
    if (takeRateSlot(app, row.actor) !== null) result.failures.push("Playground rate limit");
    else {
      const expected = view(app, row).expected;
      const response = await forwardCall(app, call);
      result.status = response.status;
      result.durationMs = response.durationMs;
      result.failures = response.error ? ["Transport failure"] : evaluate(expected, response.status,
        response.responseHeaders, response.encoding === "utf-8" ? response.bodyText : null, response.truncated);
    }
  } catch {
    // A refusal before a gateway response must never satisfy an expected HTTP refusal.
    result.failures.push("Check current access, gateway and operation");
  }
  app.db.transaction(() => {
    app.db.run("UPDATE saved_check SET last_json=? WHERE id=? AND (last_json IS NULL OR json_extract(last_json,'$.at')<=?)",
      [JSON.stringify(result), row.id, result.at]);
    writeAudit(app.db, { actor: row.actor, subject: "check:" + row.id, action: "check.run",
      outcome: result.failures.length ? "failed" : "ok", detail: { status: result.status, environment: row.environment } });
  })();
  return result;
}

function lastPromotion(app: App, resource: string, environment: string) {
  return app.db.query<{id: string},string[]>(`SELECT id FROM operation WHERE resource_id=? AND environment=?
    AND state='complete' AND kind='promote' ORDER BY rowid DESC LIMIT 1`).get(resource,environment)?.id ?? null;
}

export function registerChecks(router: Router) {
  const root = "/api/playground/checks";
  router.add("GET", root, SELF, ctx => {
    const rows = ctx.app.db.query<Stored,string[]>("SELECT * FROM saved_check WHERE actor=? AND resource_id=? ORDER BY collection,name,environment")
      .all(ctx.user.id, ctx.url.searchParams.get("resourceId") ?? "");
    return json({ items: rows.map(r => view(ctx.app,r)) });
  });
  router.add("POST", root, SELF, async ctx => {
    const input = await readJson<Record<string,unknown>>(ctx,8192);
    const { resourceId, environment, operationId, subscriptionId, name, collection, schedule, expected, pathParams = {} } = input ?? {};
    if (!pathParams || typeof pathParams !== "object" || Array.isArray(pathParams) || Object.keys(pathParams).length > 32 ||
        Object.entries(pathParams).some(([k,v]) => !/^[a-zA-Z0-9_-]{1,80}$/.test(k) || typeof v !== "string" ||
          !/^[a-zA-Z0-9_.~-]{1,128}$/.test(v) || v === "." || v === "..")) {
      throw badRequest("Use non-sensitive sample IDs with URL-safe letters, numbers, dots, underscores, hyphens or tildes");
    }
    if (typeof resourceId !== "string" || typeof operationId !== "string" || typeof environment !== "string"
      || (subscriptionId != null && typeof subscriptionId !== "string") || !validExpectations(expected)
      || typeof name !== "string" || !name.trim() || name.length > 80 || typeof collection !== "string"
      || !collection.trim() || collection.length > 80 || !["manual","hourly","promotion"].includes(String(schedule))
      || typeof schedule !== "string" || Object.keys(input).some(k => !["resourceId","environment","operationId","subscriptionId","name","collection","schedule","expected","pathParams"].includes(k))) {
      throw badRequest("Supply a collection, name, operation, schedule and valid expectations only");
    }
    const { app, user } = ctx;
    const resource = getResource(ctx,resourceId);
    assertEnvironment(app.config,environment);
    const row: Stored = { id: newId("check"), actor: user.id, resource_id: resource.id, publisher: resource.application_id,
      subscription_id: subscriptionId ?? null, operation_id: operationId, environment, name: name.trim(), collection: collection.trim(),
      schedule: schedule as Stored["schedule"], expected_enc: encrypt(JSON.stringify({expected, pathParams}),app.kek),
      next_at: new Date(Date.now() + (schedule === "hourly" ? 3600000 : 60000)).toISOString(),
      promotion_id: lastPromotion(app, resourceId, environment), last_json: null };
    compose(app,row);
    app.db.transaction(() => {
      if (app.db.query("SELECT id FROM saved_check WHERE actor=? LIMIT 1 OFFSET 99").get(user.id)) throw conflict("Limit of 100 saved checks");
      const change = app.db.run(`INSERT OR IGNORE INTO saved_check
        (id,actor,resource_id,publisher,subscription_id,environment,operation_id,collection,name,schedule,expected_enc,next_at,promotion_id)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,[row.id,row.actor,row.resource_id,row.publisher,row.subscription_id,environment,
        operationId,row.collection,row.name,schedule,row.expected_enc,row.next_at,row.promotion_id]);
      if (!change.changes) throw conflict("Choose a distinct name within this collection and environment");
      writeAudit(app.db,{actor:user.id,action:"check.save",subject:"check:"+row.id,outcome:"ok",detail:{ resourceId,environment,schedule }});
    })();
    return json(view(app,row), { status: 201 });
  });
  router.add("POST", root + "/:id/run", SELF, async ctx => {
    const check = ctx.app.db.query<Stored,string[]>("SELECT * FROM saved_check WHERE id=? AND actor=?").get(ctx.params.id!,ctx.user.id);
    if (!check) throw notFound("No such check");
    return json(await execute(ctx.app,check));
  });
  router.add("DELETE", root + "/:id", SELF, ctx => {
    ctx.app.db.transaction(() => {
      const result = ctx.app.db.run("DELETE FROM saved_check WHERE id=? AND actor=?", [ctx.params.id!,ctx.user.id]);
      if (!result.changes) throw notFound("No such check");
      writeAudit(ctx.app.db,{actor:ctx.user.id,action:"check.delete",subject:"check:"+ctx.params.id,outcome:"ok"});
    })();
    return json({ deleted: true });
  });
}

/** Claim before sending. A crash can skip a sample, but cannot replay a due sample twice. */
export async function dueChecks(app: App, now = Date.now()) {
  const at = new Date(now).toISOString();
  const due = app.db.query<Stored,[string]>("SELECT * FROM saved_check WHERE schedule<>'manual' AND next_at<=? ORDER BY next_at,id LIMIT 10").all(at);
  for (const row of due) {
    const promotion = lastPromotion(app,row.resource_id,row.environment);
    const next = new Date(now + (row.schedule === "hourly" ? 3600000 : 60000)).toISOString();
    const claimed = app.db.run("UPDATE saved_check SET next_at=?,promotion_id=? WHERE id=? AND next_at=?",
      [next,promotion,row.id,row.next_at]);
    if (claimed.changes && (row.schedule === "hourly" || (promotion && row.promotion_id !== promotion))) await execute(app,row);
  }
}

export function startChecks(app: App) {
  let running: Promise<void> | null = null;
  const timer = setInterval(() => {
    if (!running) running = dueChecks(app).catch(() => console.error("Could not run saved checks")).finally(() => { running = null; });
  }, 15000);
  return async () => { clearInterval(timer); await running; };
}
