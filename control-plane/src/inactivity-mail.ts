import type { App } from "./router.ts";
import type { IntegrationEvent } from "./integrations.ts";
import { nowIso, retryAt } from "./db.ts";
import { DAY } from "./inactivity.ts";

const running = new WeakSet<App>();

// Separate from the simulated transport. A timed-out POST may have succeeded. The relay
// must deduplicate by event id, and only the still-current notice can start a deadline.
export async function runInactivityMail(
  app: App,
  send: (url: string, options: RequestInit) => Promise<Response> = fetch,
) {
  const { db, config } = app;
  const relay = config.inactivityMail;
  if (!relay || running.has(app)) return;
  // Switched off, the policy says nothing new — but an owner whose API is already suspended is still
  // told, because the suspension outlives the switch (usage-inactivity, "The warning expires without
  // use"; review 2026-12-23).
  // In the query, not in the loop: skipped there, the same fifty rows filled every pass and the notice
  // behind them was never reached (round 2).
  const mayMail = config.inactivity.enabled ? "e.kind LIKE 'inactivity.%'" : "e.kind='inactivity.suspended'";
  running.add(app);
  try {
    const events = db
      .query<IntegrationEvent, [string]>(
        `
      SELECT e.* FROM integration_event e JOIN usage_activity u ON u.notice_id=e.id
      WHERE e.integration='email' AND ${mayMail} AND e.state IN ('queued','retrying')
        AND (u.last_used IS u.warned_last_used OR (u.suspended IS NOT NULL AND u.final_notice IS NULL))
        AND (e.next_attempt_at IS NULL OR e.next_attempt_at<=?) ORDER BY e.created_at,e.id LIMIT 50`,
      )
      .all(nowIso());
    for (const event of events) {
      // Positive evidence can arrive before the cancellation sweep, or during delivery
      // of another item in this batch. Never mail an obsolete warning in that interval.
      if (
        !db
          .query(
            `SELECT 1 FROM usage_activity WHERE notice_id=?
        AND (last_used IS warned_last_used OR (suspended IS NOT NULL AND final_notice IS NULL))`,
          )
          .get(event.id)
      )
        continue;
      const to = db
        .query<{ email: string }, [string]>(
          `
        SELECT DISTINCT trim(p.email) AS email FROM membership m JOIN principal p ON p.id=m.user_id
        WHERE m.application_id=? AND p.disabled_at IS NULL AND trim(p.email)<>'' ORDER BY email`,
        )
        .all(event.application_id)
        .map((row) => row.email)
        .filter((email) => /^[^\s@,;]+@[^\s@,;]+$/.test(email));
      const { subject, body, id, graceDays } = JSON.parse(event.payload_json);
      const message = {
        to,
        subject,
        body: body + "\n\n" + config.publicUrl.replace(/\/$/, "") + "/usage?id=" + encodeURIComponent(id),
      };
      const attempts = event.attempts + 1;
      let accepted = false;
      if (to.length) {
        try {
          const response = await send(relay.url, {
            method: "POST",
            redirect: "error",
            signal: AbortSignal.timeout(10000),
            headers: {
              "content-type": "application/json",
              authorization: "Bearer " + relay.token,
              "idempotency-key": event.id,
            },
            body: JSON.stringify(message),
          });
          accepted = response.ok;
          void response.body?.cancel().catch(() => {});
        } catch {
          /* Do not persist transport errors containing credentials or recipient details. */
        }
      }
      const now = Date.now();
      db.transaction(() => {
        const deadline = graceDays === null ? null : now + graceDays * DAY;
        const date =
          deadline === null
            ? ""
            : "\n" +
              (event.kind === "inactivity.warning" ? "Earliest suspension" : "Earliest deletion review") +
              " on " +
              new Date(deadline).toISOString();
        const result = accepted
          ? { simulated: false, ...message, body: message.body + date }
          : {
              simulated: false,
              error: to.length ? "Mail relay unavailable" : "No enabled member has an email address",
            };
        db.run(
          `UPDATE integration_event SET state=?,attempts=?,result_json=?,next_attempt_at=?,updated_at=? WHERE id=?`,
          [
            accepted ? "delivered" : "retrying",
            attempts,
            JSON.stringify(result),
            accepted ? null : retryAt(attempts),
            new Date(now).toISOString(),
            event.id,
          ],
        );
        if (accepted)
          db.run(
            `UPDATE usage_activity SET delivered_ms=?,deadline=CASE WHEN ? IS NULL THEN deadline ELSE ? END
            WHERE notice_id=? AND delivered_ms IS NULL`,
            [now, graceDays, deadline, event.id],
          );
      }).immediate();
    }
  } finally {
    running.delete(app);
  }
}
