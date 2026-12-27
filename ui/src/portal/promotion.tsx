import { useState } from "react";
import type { Session } from "../App";
import { api, type EditorAnswer, type Locality } from "../api";
import { ReadNotice, type Async, Field, Modal, Notice, Skeleton, envLabel, useAction, useAsync, whenLeaving } from "../components";
import { ConsumerImpact } from "./integrations";
import type { Impact } from "../../../shared/integrations";
import { command } from "./client";
import { formatDateTime } from "../lib/datetime";
import { promotionTimeError } from "../lib/form-validation";
import { GatewayPicker } from "./gateway-picker";

/**
 * Promotion into the next environment, and **which of its gateways** the API answers on there.
 *
 * The gateway choice belongs here rather than only on the Properties tab, because a promotion is
 * the first time the API exists in the destination at all: without it the answer was "every gateway
 * that environment has", and the only way to narrow it was to promote onto all of them and then
 * take some away — which is a window during which the API is answering somewhere nobody chose.
 * Gateway names travel by name, not by id, so a locality DEV has and TEST does not is a decision to
 * be made on this screen rather than a silent drop (`resolveGateways`).
 *
 * What it already answers on there is read before the choice is offered. Defaulting to "all" would
 * quietly widen a second promotion into a locality somebody had previously removed it from; the
 * control plane's own default for a re-promotion is the existing binding, and this matches it.
 */
export function PromoteDialog({
  resourceId,
  session: s,
  to,
  basePath,
  unsaved,
  newVersion,
  close,
}: {
  resourceId: string;
  session: Session;
  to: string;
  /** The address it answers on today, for the preview before the destination has a route. */
  basePath: string;
  /** The workspace tabs with edits not saved yet, which a promotion does not carry. */
  unsaved: string[];
  newVersion?: () => void;
  close: () => void;
}) {
  const w = useAction();
  const [due, setDue] = useState("");
  const [incomplete, setIncomplete] = useState(false);
  const dueError = incomplete ? "Complete the date and time or clear the field." : promotionTimeError(due);
  const schedules = `/api/resources/${resourceId}/promotion-schedules`;
  const calendar = useAsync(
    () => api.get<{latest: null | {id: string; state: string; dueAt: string}}>(schedules + "?environment=" + encodeURIComponent(to)),
    [resourceId, to],
    `${resourceId}:${to}`,
  );
  const latest = calendar.data?.latest;
  const pending = latest?.state === "pending";
  const [targetUrl, setTargetUrl] = useState("");
  const [gateways, setGateways] = useState<string[] | null>(null);
  const localities: Locality[] =
    s.meta.environments.find((e) => e.environment === to)?.localities ?? [];
  // What is already there, so a second promotion neither re-asks for a backend it has nor widens a
  // locality choice somebody already narrowed.
  const there = useAsync(
    () => api.get<EditorAnswer>(`/api/resources/${resourceId}/editor?environment=${to}`),
    [resourceId, to],
    `${resourceId}:${to}`,
  );
  const first = there.data ? !there.data.published : false;
  const selected =
    gateways ??
    (there.data?.settings?.gateways?.length
      ? [...there.data.settings.gateways]
      : localities.map((l) => l.name));
  // What the promotion would change in the stage it goes to, read before the publisher confirms it.
  // Promote waits for this read, but when the read fails it stays allowed with a warning: the preview
  // is advice, and the promotion still refuses on its own checks when it is sent.
  const changes = useAsync(
    () => api.get<PromotionPreview>(`/api/resources/${resourceId}/promotion-preview?to=${to}`),
    [resourceId, to],
    `${resourceId}:${to}`,
  );
  const conflicts = changes.data?.nginxConflicts?.filter(c => selected.includes(c.gateway)) ?? [];

  return (
    <Modal title={`Promote to ${envLabel(to)}`} close={close}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          // A date can age out while the dialog is open, including between renders.
          const error = promotionTimeError(due);
          if (error || incomplete) {
            w.setError(error ?? dueError);
            return;
          }
          void w.run(async () => {
            const body = { environment: to, gateways: selected, reviewDigest: changes.data?.reviewDigest ?? undefined, ...(targetUrl ? { backendUrl: targetUrl } : {}) };
            if (due) {
              await command(schedules, { ...body, dueAt: new Date(due).toISOString() });
              setDue("");
              calendar.reload();
              return;
            }
            await command(`/api/resources/${resourceId}/promote`, body);
            close();
            // Through the guard: the workspace may still hold edits the promotion did not carry,
            // and switching environment remounts it on the destination's copy.
            whenLeaving(() => s.setEnvironment(to));
          });
        }}
      >
        <p>
          The saved definition and settings in {envLabel(s.environment)} are copied to{" "}
          {envLabel(to)}. Backends already set in {envLabel(to)} are kept.
        </p>
        {/* Promotion copies what is stored, never what is on screen, and the dialog opened over a
            workspace that could be holding edits without saying so — which read as "promote this"
            and did not promote it. */}
        {unsaved.length > 0 && (
          <Notice kind="warn">
            Unsaved changes on {unsaved.join(", ")} are not promoted. Cancel and save them first if
            they should go to {envLabel(to)}.
          </Notice>
        )}
        <ReadNotice read={there} />
        {there.loading && !there.data ? (
          <Skeleton rows={3} />
        ) : there.error && !there.data ? (
          // Without the target's state the form cannot say whether a backend URL is required or
          // which gateways the API already answers on — it defaulted to "not first" and "every
          // gateway", the very default the comment above rules out. So it does not offer itself.
          null
        ) : (
          <>
            <Field
              label={
                first
                  ? `${envLabel(to)} backend URL (required for the first promotion)`
                  : `${envLabel(to)} backend URL (leave empty to keep the one it has)`
              }
            >
              <input
                type="url"
                required={first}
                value={targetUrl}
                onChange={(e) => setTargetUrl(e.target.value)}
              />
            </Field>
            <GatewayPicker
              admin={s.user.isAdmin}
              localities={localities}
              selected={selected}
              environment={to}
              path={there.data?.settings?.basePath ?? basePath}
              onChange={setGateways}
            />
            {conflicts.map(c => <Notice key={c.detail} kind="error">{c.detail}</Notice>)}
          </>
        )}
        <PromotionChanges
          to={to}
          changes={changes}
          targetUrl={targetUrl}
          gateways={selected}
        />
        {changes.data && changes.data.definition.summary.breaking > 0 && newVersion &&
          <button type="button" className="btn" onClick={newVersion} disabled={w.busy}>Create a separate version</button>}
        <ReadNotice read={calendar} />
        {latest && <p role="status">Last schedule · {formatDateTime(latest.dueAt)} · {latest.state}
          {latest.state === "refused" && " · Check access and the latest preview before scheduling again."}
          {pending && <button className="btn sm" type="button" disabled={w.busy} onClick={() => void w.run(async () => {
            await api.del(schedules + "/" + latest.id);
            calendar.reload();
          })}>Cancel scheduled promotion</button>}
        </p>}
        {!pending && <Field label="Schedule promotion (optional, local time)" error={dueError}
          hint="Leave empty to promote now. Choose a time one minute to 30 days ahead to notify active consumers. Changes to the reviewed plan require a new schedule.">
          <input type="datetime-local" value={due} onChange={e => {
            setIncomplete(e.target.validity.badInput);
            setDue(e.target.value);
            w.setError(null);
          }} />
        </Field>}
        {due && !dueError && <p>Scheduled time · {new Date(due).toISOString().slice(0, 16).replace("T", " ")} UTC</p>}
        <Notice kind="error">{w.error !== dueError ? w.error : null}</Notice>
        <div className="native-actions">
          <button
            className="btn primary"
            disabled={conflicts.length > 0 || !!dueError || w.busy || calendar.loading || pending || (!!due && (!changes.data || !!calendar.error)) || there.loading || !there.data || changes.loading || selected.length === 0}
          >
            {w.busy ? "Saving…" : due ? "Schedule and notify consumers" : `Promote to ${envLabel(to)}`}
          </button>
          <button type="button" className="btn" onClick={close}>
            Cancel
          </button>
        </div>
      </form>
    </Modal>
  );
}

/** `GET /api/resources/:id/promotion-preview` — what promoting would change, as the server computes it. */
interface PromotionPreview {
  nginxConflicts: Array<{ gateway: string; detail: string }>;
  reviewDigest: string | null;
  impact: Impact | null;
  /** The stage the revision is carried from. */
  from: string;
  firstPromotion: boolean;
  rev: { current: number | null; after: number };
  definition: {
    comparable: boolean;
    reason?: string;
    summary: { added: number; removed: number; changed: number; breaking: number };
    operations: Array<{ operationId: string; change: string; breaking: boolean }>;
    metadata: string[];
  };
  policy: {
    added: Array<{ unit: string; title: string }>;
    removed: Array<{ unit: string; title: string }>;
    changed: Array<{ unit: string; title: string }>;
    /** Settings this API brings along that a global rule of the stage decides instead. */
    overruled: Array<{ unit: string; title: string; label: string; rule: string; why: "fixed" | "limit" }>;
  };
  routing: {
    host: { current: string | null; after: string };
    basePath: { current: string | null; after: string };
    backend: { current: string[] | null; after: string[] | null; enteredBelow: boolean };
  };
  gateways: { current: string[] | null };
  differs: boolean;
}

/**
 * "What changes in TEST": the promotion's effect on the stage it goes to, against what that stage
 * serves now (api-versioning-and-stage, "Show what a promotion changes first"). The server answers
 * for the definition, policy and address; the backend URL and the gateways are the dialog's own
 * choices, so they are compared here against what the stage has.
 */
function PromotionChanges({
  to,
  changes,
  targetUrl,
  gateways,
}: {
  to: string;
  changes: Async<PromotionPreview>;
  /** The backend URL typed on this dialog, which replaces the stage's own when given. */
  targetUrl: string;
  /** The gateways the picker has selected, which are where the API will answer. */
  gateways: string[];
}) {
  const name = envLabel(to);
  const heading = <h3>What changes in {name}</h3>;
  if (changes.error) {
    return (
      <section>
        {heading}
        <ReadNotice read={changes} />
        <Notice kind="warn">
          The changes could not be read, so Promote goes ahead without showing them.
        </Notice>
        <button type="button" className="btn" onClick={changes.reload}>
          Try again
        </button>
      </section>
    );
  }
  const preview = changes.data;
  if (!preview) {
    return (
      <section>
        {heading}
        <Skeleton rows={4} />
      </section>
    );
  }

  const { definition: d, policy: p, routing: r } = preview;
  const gatewaysBefore = preview.gateways.current ?? [];
  const sameGateways = sameSet(gateways, gatewaysBefore);
  const nothingElse = !preview.differs && targetUrl === "" && sameGateways;
  const backendBefore = r.backend.current;
  const operationLimit = 8;
  return (
    <section>
      {heading}
      {preview.impact && (
        <details open={d.summary.breaking > 0 || undefined}>
          <summary>Consumer impact in {name}</summary>
          {d.summary.breaking > 0 && <Notice kind="warn">Breaking changes detected. Consider publishing a new version and notifying consumers through Dashboard → Integrations.</Notice>}
          <ConsumerImpact impact={preview.impact} />
        </details>
      )}
      {preview.firstPromotion && (
        <p className="hint">
          This is the first promotion: {name} has never had it, so everything below arrives.
        </p>
      )}
      {nothingElse && (
        <Notice kind="info">
          {preview.rev.current === null || preview.rev.current === preview.rev.after
            ? `Nothing differs: ${name} already serves revision ${preview.rev.after} with this definition, policy, address and gateways. Promoting again changes nothing.`
            : `Nothing differs except the version: ${name} already serves this definition, policy, address and gateways, and promoting moves it from revision ${preview.rev.current} to ${preview.rev.after}.`}
        </Notice>
      )}
      <div className="kv-list">
        <div className="kv">
          <span className="k">Revision</span>
          <span className="v">
            <Moves was={preview.rev.current === null ? null : `revision ${preview.rev.current}`} now={`revision ${preview.rev.after}`} />
          </span>
        </div>
        <div className="kv">
          <span className="k">Definition</span>
          <span className="v">
            {!d.comparable ? (
              <span className="muted">{d.reason}</span>
            ) : d.operations.length === 0 && d.metadata.length === 0 && !preview.firstPromotion ? (
              <span className="muted">No change</span>
            ) : (
              <>
                <span>
                  {d.summary.added} added, {d.summary.removed} removed, {d.summary.changed} changed
                  {d.summary.breaking > 0 && ` (${d.summary.breaking} breaking)`}
                </span>
                <ul className="small">
                  {d.operations.slice(0, operationLimit).map((op) => (
                    <li key={op.operationId}>
                      <span className="mono">{op.operationId}</span> {op.change}
                      {op.breaking && (
                        <>
                          {" "}
                          <span className="chip err small">breaking</span>
                        </>
                      )}
                    </li>
                  ))}
                  {d.operations.length > operationLimit && (
                    <li className="muted">and {d.operations.length - operationLimit} more</li>
                  )}
                </ul>
                {d.metadata.length > 0 && (
                  <span className="muted small">Also changes: {d.metadata.join(", ")}.</span>
                )}
              </>
            )}
          </span>
        </div>
        <div className="kv">
          <span className="k">Policy</span>
          <span className="v">
            {p.added.length + p.changed.length + p.removed.length === 0 ? (
              <span className="muted">No policy change</span>
            ) : (
              <>
                {p.added.length > 0 && <div>Added: {unitTitles(p.added)}</div>}
                {p.changed.length > 0 && <div>Changed: {unitTitles(p.changed)}</div>}
                {p.removed.length > 0 && (
                  <div>
                    Removed: {unitTitles(p.removed)}{" "}
                    <span className="muted small">
                      ({name} drops them because they came from {envLabel(preview.from)}, which no longer
                      has them; a unit set on {name} itself is never removed)
                    </span>
                  </div>
                )}
              </>
            )}
            {p.overruled.length > 0 && (
              <Notice kind="warn">
                {name}'s global rules come first, so these settings are carried and do not run there:
                <ul className="small">
                  {p.overruled.map((entry, index) => (
                    <li key={index}>
                      {entry.title}{entry.label && entry.label !== entry.unit ? ` · ${entry.label}` : ""}:{" "}
                      {entry.why === "limit" ? "not as strict as" : "decided by"} the rule {entry.rule}
                    </li>
                  ))}
                </ul>
              </Notice>
            )}
          </span>
        </div>
        <div className="kv">
          <span className="k">Base path</span>
          <span className="v">
            <Moves was={r.basePath.current} now={r.basePath.after} />
          </span>
        </div>
        <div className="kv">
          <span className="k">Host</span>
          <span className="v">
            <Moves was={r.host.current} now={r.host.after} />
          </span>
        </div>
        <div className="kv">
          <span className="k">Backend</span>
          <span className="v">
            {!r.backend.enteredBelow ? (
              <Moves was={backendBefore?.join(", ") ?? null} now={r.backend.after?.join(", ") ?? null} />
            ) : targetUrl !== "" ? (
              <Moves was={backendBefore?.join(", ") ?? null} now={targetUrl} />
            ) : preview.firstPromotion ? (
              <span className="muted">Set by the backend URL above, which is required</span>
            ) : (
              <span>
                Kept: <span className="mono">{backendBefore?.join(", ") ?? "none set"}</span>
              </span>
            )}
          </span>
        </div>
        <div className="kv">
          <span className="k">Gateways</span>
          <span className="v">
            {preview.gateways.current === null ? (
              <span>
                Answers on <span className="mono">{gateways.join(", ") || "no gateway"}</span> (not
                published there yet)
              </span>
            ) : (
              <Moves was={gatewaysBefore.join(", ")} now={gateways.join(", ")} />
            )}
          </span>
        </div>
      </div>
    </section>
  );
}

/** A value on its way from one thing to another, or just what it is when nothing moves. */
function Moves({ was, now }: { was: string | null; now: string | null }) {
  if (was === now) return <span className="mono">{now ?? "none"}</span>;
  return (
    <span>
      <span className="mono">{was ?? "none yet"}</span> → <span className="mono">{now ?? "none"}</span>
    </span>
  );
}

function unitTitles(units: Array<{ title: string }>): string {
  return units.map((unit) => unit.title).join(", ");
}

/** Order-insensitive equality of two gateway name lists. */
function sameSet(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  const sorted = (list: string[]) => [...list].sort().join("\n");
  return sorted(a) === sorted(b);
}
