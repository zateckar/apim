import type { App, Ctx } from "./router.ts";
import {
  Router,
  readJson,
  json,
  badRequest,
  notFound,
  conflict,
  owner,
  READ,
  type SessionCtx,
} from "./router.ts";
import { assertCan, assertEnvironment } from "./api/common.ts";
import { type DB, newId, nowIso, retryAt } from "./db.ts";
import { writeAudit } from "./audit.ts";
import { brokerTarget, kafkaAnySimulated, kafkaEventEnvironment } from "./kafka-broker.ts";
import { leanixReal } from "./leanix.ts";

export const MOCK_INTEGRATIONS = [
  "kafka",
  "skonet",
  "email",
  "ldapws",
  "fixme",
  "leanix",
] as const;
export type IntegrationName = (typeof MOCK_INTEGRATIONS)[number];
export interface IntegrationEvent {
  id: string;
  application_id: string;
  integration: IntegrationName;
  kind: string;
  subject: string;
  state: string;
  payload_json: string;
  result_json: string | null;
  attempts: number;
  next_attempt_at: string | null;
  created_at: string;
  updated_at: string;
}

/** Durable native outbox. A transport failure cannot roll back a business decision. */
export function emitIntegration(
  app: App,
  applicationId: string,
  integration: IntegrationName,
  kind: string,
  subject: string,
  payload: unknown,
): string {
  const previous = app.db
    .query<{ id: string }, string[]>(
      "SELECT id FROM integration_event WHERE integration=? AND kind=? AND subject=?",
    )
    .get(integration, kind, subject);
  if (previous) return previous.id;
  const id = newId("evt"),
    at = nowIso();
  app.db.run(
    `INSERT INTO integration_event
    (id,application_id,integration,kind,subject,payload_json,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)`,
    [
      id,
      applicationId,
      integration,
      kind,
      subject,
      JSON.stringify(payload),
      at,
      at,
    ],
  );
  return id;
}

/** Explicitly simulated transport. State/results survive process and browser restarts. */
export function runIntegrationEvents(app: App): void {
  const events = app.db
    .query<IntegrationEvent, [string]>(
      "SELECT * FROM integration_event WHERE kind NOT LIKE 'inactivity.%' AND state IN ('queued','retrying') AND (next_attempt_at IS NULL OR next_attempt_at<=?) ORDER BY created_at,id LIMIT 50",
    )
    .all(nowIso());
  for (const event of events) {
    // A Kafka event of a stage with a real broker is `runKafkaBroker`'s: it needs the network, and
    // marking it delivered here would say the topic exists when no broker was asked.
    if (event.integration === "kafka" && brokerTarget(app, kafkaEventEnvironment(app, event))) continue;
    // Likewise a LeanIX event when the real pathfinder API is configured: `runLeanIx`'s.
    if (event.integration === "leanix" && leanixReal(app)) continue;
    app.db.transaction(() => {
      const payload = JSON.parse(event.payload_json);
      const attempts = event.attempts + 1;
      if (payload.simulateFailures && attempts <= payload.simulateFailures) {
        app.db.run(
          "UPDATE integration_event SET state='retrying',attempts=?,next_attempt_at=?,updated_at=? WHERE id=?",
          [
            attempts,
            retryAt(attempts),
            nowIso(),
            event.id,
          ],
        );
        return;
      }
      const result: Record<string, unknown> = {
        simulated: true,
        reference: `mock-${event.id}`,
      };
      let state = "delivered";
      if (event.integration === "skonet") {
        state = "awaiting-decision";
        result.trackingReference = `SKONET-${event.id}`;
      }
      if (event.integration === "email") {
        result.to = payload.to ?? [`${event.application_id}@mock.invalid`];
        result.subject = payload.subject ?? event.kind;
        result.body =
          payload.body ??
          `Application ${event.application_id}: ${event.kind} for ${event.subject}`;
      }
      if (event.integration === "leanix") {
        const appRow = app.db
          .query<{ name: string }, [string]>(
            "SELECT name FROM application WHERE id=?",
          )
          .get(event.application_id);
        result.applicationName = appRow?.name;
        result.leanixId = `LX-${event.application_id}`;
        result.description = `Simulated business metadata for ${appRow?.name}`;
        result.ownerContact = `${event.application_id}@mock.invalid`;
      }
      if (event.integration === "ldapws") {
        result.contacts = app.db
          .query(
            `SELECT p.id,p.display_name AS name,p.email FROM principal p
          JOIN membership m ON m.user_id=p.id WHERE m.application_id=?`,
          )
          .all(event.application_id);
      }
      if (event.integration === "fixme") {
        state = "completed";
        result.steps = [
          { name: "Inspect environment", state: "complete" },
          { name: "Simulate repair", state: "complete" },
          { name: "Verify simulated recovery", state: "complete" },
        ];
        result.summary =
          "Simulated diagnostics completed. No infrastructure was changed.";
      }
      if (event.integration === "kafka") {
        if (event.kind === "topic.create")
          app.db.run(
            "UPDATE kafka_topic SET state='ready' WHERE id=? AND state='provisioning'",
            [event.subject],
          );
        if (event.kind === "access.grant")
          app.db.run(
            "UPDATE kafka_access SET state='active' WHERE id=? AND state='activating'",
            [event.subject],
          );
        if (event.kind === "access.revoke")
          app.db.run(
            "UPDATE kafka_access SET state='revoked' WHERE id=? AND state='revoking'",
            [event.subject],
          );
      }
      app.db.run(
        "UPDATE integration_event SET state=?,result_json=?,attempts=?,next_attempt_at=NULL,updated_at=? WHERE id=?",
        [state, JSON.stringify(result), attempts, nowIso(), event.id],
      );
    })();
  }
}

/**
 * The business metadata LeanIX holds about an application, as the portal last received it.
 *
 * Read from the outbox rather than from a table of its own: LeanIX owns these values, this portal
 * only quotes them, and a second copy would be a second thing to keep in step. An application the
 * lookup has not answered for yet simply has no entry, and every screen that shows the id degrades
 * to showing nothing — the id is a convenience for a human eye, never something a decision rests on.
 */
export interface ApplicationMetadata {
  leanixId: string | null;
  description: string | null;
  ownerContact: string | null;
  simulated: boolean;
}

export function applicationMetadata(app: App): Map<string, ApplicationMetadata> {
  const out = new Map<string, ApplicationMetadata>();
  const rows = app.db
    .query<{ application_id: string; result_json: string | null }, []>(
      `SELECT application_id, result_json FROM integration_event
        WHERE integration = 'leanix' AND kind = 'metadata' AND state = 'delivered'
        ORDER BY updated_at`,
    )
    .all();
  for (const row of rows) {
    if (!row.result_json) continue;
    try {
      const result = JSON.parse(row.result_json) as Record<string, unknown>;
      out.set(row.application_id, {
        leanixId: typeof result.leanixId === "string" ? result.leanixId : null,
        description: typeof result.description === "string" ? result.description : null,
        ownerContact: typeof result.ownerContact === "string" ? result.ownerContact : null,
        simulated: result.simulated === true,
      });
    } catch {
      // A result we cannot read is the same as no result: the screen shows the application's own
      // name and nothing more.
    }
  }
  return out;
}

/**
 * Ask LeanIX about every application it has not been asked about.
 *
 * Called at boot and whenever an application is created. `emitIntegration` is keyed on
 * (integration, kind, subject), so this is idempotent — an application is looked up once, and the
 * outbox retries the transport on its own if the lookup fails.
 */
export function ensureApplicationMetadata(app: App): void {
  const rows = app.db.query<{ id: string }, []>("SELECT id FROM application").all();
  for (const row of rows) emitIntegration(app, row.id, "leanix", "metadata", row.id, {});
}

/**
 * A request its consumer took back leaves nothing to decide. Its approval is closed with it: left
 * "awaiting decision", it stayed on the publisher's list for ever, and deciding it answered a conflict
 * (review 2026-12-23, approvals). In the transaction that cancels the request.
 */
export function withdrawApproval(db: DB, subject: string): void {
  db.run(
    `UPDATE integration_event SET state='cancelled', next_attempt_at=NULL, updated_at=?
      WHERE integration='skonet' AND subject=? AND state IN ('queued','retrying','awaiting-decision')`,
    [nowIso(), subject],
  );
}

export function requestApproval(
  app: App,
  consumer: string,
  publisher: string,
  subject: string,
  kind: "subscription" | "kafka",
  purpose: string,
): void {
  emitIntegration(app, publisher, "skonet", `${kind}.request`, subject, {
    consumer,
    publisher,
    purpose,
  });
  emitIntegration(app, consumer, "email", `${kind}.requested`, subject, {
    subject: "Access requested",
    body: purpose,
  });
  emitIntegration(app, publisher, "email", `${kind}.approval-needed`, subject, {
    subject: "Approval requested",
    body: purpose,
  });
  emitIntegration(app, consumer, "ldapws", "contacts", consumer, {});
  emitIntegration(app, publisher, "leanix", "metadata", publisher, {});
}

/**
 * What a publisher decides on a Kafka request: the topic, and who is asking for what — the
 * principal the broker will bind the ACL to and every operation of the request, since approving
 * approves them all (kafka-workspace). The request id is its first row's id.
 */
function kafkaApprovalContext(ctx: Ctx, requestId: string) {
  const row = ctx.app.db
    .query<
      { environment: string; name: string; state: string; principal: string | null; authType: string | null },
      [string]
    >(
      "SELECT t.environment,t.name,a.state,a.principal,a.auth_type AS authType FROM kafka_access a JOIN kafka_topic t ON t.id=a.topic_id WHERE a.id=?",
    )
    .get(requestId);
  if (!row) return null;
  const operations = ctx.app.db
    .query<{ operation: string }, [string]>("SELECT operation FROM kafka_access WHERE request_id=? ORDER BY rowid")
    .all(requestId)
    .map((r) => r.operation);
  return { ...row, operations };
}

export function registerIntegrationRoutes(router: Router): void {
  router.add("GET", "/api/integrations", READ, (ctx) => {
    // The newest exchange with each system the reader may see. Of its own, because the exchange list is
    // the newest 500 of all systems and a quiet one is not among them.
    const seen = ctx.user.isAdmin ? "" : ` WHERE application_id IN (${ctx.user.applications.map(() => "?").join(",") || "NULL"})`;
    const last = new Map(
      ctx.app.db
        .query<{ integration: string; state: string; updatedAt: string; retrying: number }, string[]>(
          `SELECT integration, state, updated_at AS updatedAt, max(created_at) AS newest,
                  sum(state='retrying') AS retrying
             FROM integration_event${seen} GROUP BY integration`,
        )
        .all(...(ctx.user.isAdmin ? [] : ctx.user.applications))
        .map((row) => [row.integration, { state: row.state, updatedAt: row.updatedAt, retrying: row.retrying }]),
    );
    return json({
      // `mock` describes the six business integrations below. Log search is listed with them
      // because it is an external system this portal reads, but it carries its own mode: an estate
      // can point at a real ELK cluster while the six are still simulated, and the screen has to
      // be able to say so rather than labelling everything with one word.
      mode: "mock",
      items: [
        ...MOCK_INTEGRATIONS.map((name) => {
          // Kafka is real in the stages that name a REST Proxy (kafka-workspace); it is reported
          // as simulated while any stage still is, with the real ones named.
          if (name === "kafka") {
            const real = ctx.app.config.kafka.environments.filter((e) => brokerTarget(ctx.app, e));
            if (real.length > 0)
              return {
                name,
                mode: (kafkaAnySimulated(ctx.app) ? "mock" : "rest-proxy") as "mock" | "rest-proxy",
                simulated: kafkaAnySimulated(ctx.app),
                direction: "outbound" as const,
                detail: `real broker in ${real.map((e) => e.toUpperCase()).join(" and ")} through its Kafka REST Proxy`,
              };
          }
          if (name === "email" && ctx.app.config.inactivityMail)
            return { name, mode: "mock" as const, simulated: true, direction: "outbound" as const,
              detail: "Inactivity notices use the HTTPS mail relay. Other messages are simulated." };
          if (name === "leanix" && leanixReal(ctx.app))
            return {
              name,
              mode: "pathfinder" as const,
              simulated: false,
              direction: "outbound" as const,
              detail: `application metadata read from LeanIX at ${ctx.app.config.leanix.url}`,
            };
          return { name, mode: "mock" as const, simulated: true, direction: "outbound" as const };
        }),
        {
          name: "elk" as const,
          mode: ctx.app.config.logs.provider,
          simulated: ctx.app.config.logs.provider === "mock",
          direction: "read" as const,
          detail:
            ctx.app.config.logs.provider === "elk"
              ? `index ${ctx.app.config.logs.index}`
              : "simulated log index — no cluster is contacted",
        },
      ].map((item) => ({ ...item, last: last.get(item.name) ?? null })),
    });
  });
  // The optional `?applicationId` narrows to one application's history and is checked in the
  // handler, not declared: every other caller (no `applicationId`) gets their own scope instead,
  // which `owner`/`ownerInBody` have no way to express for a filter that is sometimes absent.
  router.add("GET", "/api/integration-events", READ, (ctx) => {
    const user = ctx.user;
    const applicationId = ctx.url.searchParams.get("applicationId");
    if (applicationId)
      assertCan(
        user,
        applicationId,
        "read this application integration history",
      );
    const scope = applicationId
      ? [applicationId]
      : user.isAdmin
        ? null
        : user.applications;
    // Chosen here and not by the reader, who has only the newest 500 to choose from: a stream of mail
    // pushed an approval still to be decided off the publisher's list.
    const integration = ctx.url.searchParams.get("integration");
    const conditions = [
      ...(scope === null ? [] : [`application_id IN (${scope.map(() => "?").join(",") || "NULL"})`]),
      ...(integration ? ["integration = ?"] : []),
    ];
    const where = conditions.length ? ` WHERE ${conditions.join(" AND ")}` : "";
    const events = ctx.app.db
      .query<IntegrationEvent, string[]>(
        `SELECT * FROM integration_event${where} ORDER BY created_at DESC LIMIT 500`,
      )
      .all(...(scope ?? []), ...(integration ? [integration] : []));
    return json({
      mode: "mock",
      items: events.map((e) => {
        // Approval context comes from the access being decided, including old outbox events
        // whose payload predates it (skonet-integration: review the access being granted).
        const approval = e.integration !== "skonet" ? null : e.kind === "subscription.request"
          ? ctx.app.db.query<{ environment: string; name: string; state: string }, [string]>(
              "SELECT s.environment,p.name,s.state FROM subscription s JOIN product p ON p.id=s.product_id WHERE s.id=?",
            ).get(e.subject)
          : e.kind === "kafka.request" ? kafkaApprovalContext(ctx, e.subject) : null;
        return {
          ...e,
          approval,
          payload: JSON.parse(e.payload_json),
          result: e.result_json ? JSON.parse(e.result_json) : null,
        };
      }),
    });
  });
  router.add(
    "POST",
    "/api/applications/:id/integrations/:integration",
    owner("use this application integration", (ctx: SessionCtx) => ctx.params.id),
    async (ctx) => {
      const user = ctx.user;
      const applicationId = ctx.params.id!;
      const integration = ctx.params.integration as IntegrationName;
      if (!["leanix", "ldapws", "fixme"].includes(integration))
        throw badRequest("expected leanix, ldapws or fixme");
      const body = await readJson<{
        environment?: string;
        simulateFailures?: number;
      }>(ctx);
      if (body.environment) assertEnvironment(ctx.app.config, body.environment);
      const failures = body.simulateFailures ?? 0;
      if (!Number.isInteger(failures) || failures < 0 || failures > 5)
        throw badRequest("simulateFailures: 0–5");
      const id = emitIntegration(
        ctx.app,
        applicationId,
        integration,
        integration === "fixme" ? "diagnose" : "lookup",
        newId("request"),
        { ...body, simulateFailures: failures },
      );
      writeAudit(ctx.app.db, {
        actor: user.id,
        action: `${integration}.request`,
        subject: id,
        outcome: "ok",
        detail: { applicationId, simulated: true },
      });
      return json({ id, state: "queued", simulated: true }, { status: 202 });
    },
  );
  function skonetEventOr404(ctx: Ctx, id: string): IntegrationEvent {
    const event = ctx.app.db
      .query<IntegrationEvent, [string]>("SELECT * FROM integration_event WHERE id=?")
      .get(id);
    if (!event || event.integration !== "skonet") throw notFound("no SkoNET approval request");
    return event;
  }

  router.add(
    "POST",
    "/api/integration-events/:id/decision",
    owner("decide access to this application product", (ctx: SessionCtx) =>
      skonetEventOr404(ctx, ctx.params.id!).application_id,
    ),
    async (ctx) => {
      const user = ctx.user,
        db = ctx.app.db;
      const body = await readJson<{ decision?: string; reason?: string }>(ctx);
      // After the body, so the decision is judged against the event as it is now.
      const event = skonetEventOr404(ctx, ctx.params.id!);
      if (body.decision !== "approved" && body.decision !== "rejected")
        throw badRequest("decision: approved or rejected");
      const decision = body.decision;
      if (event.state === decision)
        return json({ id: event.id, state: decision, simulated: true });
      if (event.state !== "awaiting-decision")
        throw conflict("request is not awaiting a decision");
      db.transaction(() => {
        if (event.kind === "subscription.request") {
          const row = db
            .query<
              { state: string; application_id: string; product_id: string },
              [string]
            >(
              "SELECT state,application_id,product_id FROM subscription WHERE id=?",
            )
            .get(event.subject);
          if (!row || row.state !== "pending")
            throw conflict("subscription is no longer pending");
          const owner = db
            .query<{ application_id: string }, [string]>(
              "SELECT application_id FROM product WHERE id=?",
            )
            .get(row.product_id);
          if (owner?.application_id !== event.application_id)
            throw conflict("product ownership changed");
          db.run(
            // The reason is kept once, on this event's result below, beside the decision it explains.
            "UPDATE subscription SET state=?,decision_by=?,decision_at=? WHERE id=?",
            [
              decision === "approved" ? "activating" : "rejected",
              user.id,
              nowIso(),
              event.subject,
            ],
          );
        } else if (event.kind === "kafka.request") {
          // The subject is the request, which may hold several operations for one principal; they
          // were asked for as one and are decided as one (kafka-workspace). A request written before
          // requests had rows of their own is its one row, whose request id is its own id.
          const rows = db
            .query<{ id: string; application_id: string }, [string]>(
              "SELECT id,application_id FROM kafka_access WHERE request_id=? AND state='pending'",
            )
            .all(event.subject);
          if (rows.length === 0)
            throw conflict("Kafka request is no longer pending");
          for (const row of rows) {
            db.run("UPDATE kafka_access SET state=?,decision_by=? WHERE id=?", [
              decision === "approved" ? "activating" : "rejected",
              user.id,
              row.id,
            ]);
            if (decision === "approved")
              emitIntegration(
                ctx.app,
                row.application_id,
                "kafka",
                "access.grant",
                row.id,
                {},
              );
          }
        } else throw badRequest("unsupported approval process");
        const payload = JSON.parse(event.payload_json);
        db.run(
          "UPDATE integration_event SET state=?,updated_at=?,result_json=? WHERE id=?",
          [
            decision,
            nowIso(),
            JSON.stringify({
              simulated: true,
              decision,
              actor: user.id,
              reason: body.reason ?? "",
            }),
            event.id,
          ],
        );
        emitIntegration(
          ctx.app,
          payload.consumer,
          "email",
          `${event.kind}.${decision}`,
          event.subject,
          { subject: `Access ${decision}`, body: body.reason ?? "" },
        );
        writeAudit(db, {
          actor: user.id,
          action: `approval.${decision}`,
          subject: event.subject,
          outcome: "ok",
          detail: {
            applicationId: event.application_id,
            consumer: payload.consumer,
            simulated: true,
          },
        });
      })();
      return json({ id: event.id, state: decision, simulated: true });
    },
  );
}
