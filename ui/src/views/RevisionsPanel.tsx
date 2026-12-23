import { useState } from "react";
import {
  api,
  type ModelDiff,
  type ReleaseDryRun,
  type RevisionDiff,
  type RevisionList,
  type RevisionRow,
} from "../api";
import {
  ReadNotice,
  Unread,
  Action,
  Panel,
  EmptyState,
  Notice,
  Skeleton,
  StatusChip,
  Term,
  envLabel,
  useAction,
  useAsync,
  useLeaveGuard,
  IconButton,
} from "../components";
import { Download, X } from "../portal/icons";
import type { Permission } from "../lib/capabilities";
import { blockedBecause, first } from "../lib/capabilities";
import { diffChangeChip, releasedInChip } from "../lib/status";
import { formatDateTime } from "../lib/datetime";

/**
 * Revisions (G3, plan §7).
 *
 * The screen exists to answer three questions an owner has at the moment they are about to change a
 * contract other people depend on:
 *
 *  - **what is running where.** Every revision carries where it is live and where it was, so a
 *    rollback target is visible rather than worked out.
 *  - **what changed, and does it break anybody.** The diff is structural — over the normalized
 *    model, so a reformatted upload is "no change" — and **every breaking item names the rule that
 *    fired**. A classifier nobody can interrogate stops being trusted.
 *  - **can I still fix this.** A revision that has never been released is editable in place; one
 *    that has been is not, and the refusal offers the next revision instead.
 */

const RULE_LABEL: Record<string, string> = {
  "operation-removed": "an operation callers use is gone",
  "mcp-tool-removed": "a tool the agent could call is gone",
  "a2a-skill-removed": "a skill the card advertised is gone",
  "method-changed": "the same operation now answers a different method",
  "path-changed": "the same operation now answers a different path",
  "required-added": "a request that used to be accepted is now refused",
  "type-changed": "a value callers send has a different type",
  "enum-value-removed": "a value callers were allowed to send is no longer accepted",
  "path-parameter-removed": "a path parameter callers fill is gone",
  "response-status-removed": "a response callers relied on is no longer promised",
  "response-property-removed": "a field callers read is no longer returned",
  "response-property-retyped": "a field callers read has a different type",
  "soap-element-changed": "the body element that identifies the operation changed",
};

export function RevisionsPanel({
  resourceId,
  chain,
  canEdit,
  environment,
  canPublish,
  onReleased,
  onOpenDefinition,
}: {
  resourceId: string;
  chain: string[];
  canEdit: Permission;
  /**
   * The environment a rollback would target. The workspace is the one place that draws this panel,
   * and the one place a publisher is already choosing an environment; without it the panel reads
   * the history and offers no rollback.
   */
  environment?: string;
  canPublish?: Permission;
  onReleased?: () => void;
  /** Where "there is no definition yet" sends the reader: the tab that imports one. */
  onOpenDefinition?: () => void;
}) {
  const list = useAsync(() => api.get<RevisionList>(`/api/resources/${resourceId}/revisions`), [resourceId], resourceId);
  const [older, setOlder] = useState<RevisionList | null>(null);
  const more = useAction();
  const [compare, setCompare] = useState<{ from: string; to: string } | null>(null);
  const [rollback, setRollback] = useState<RevisionRow | null>(null);

  if (!list.data) return <Unread read={list} rows={5} />;
  const items = [...list.data.items, ...(older?.items ?? [])];
  const cursor = older ? older.nextCursor : list.data.nextCursor;
  // The older pages go too: kept, their rows still said where a revision was before the change.
  function readAgain() {
    setOlder(null);
    list.reload();
  }
  function loadOlder() {
    if (!cursor || more.busy) return;
    void more.run(async () => {
      const page = await api.get<RevisionList>(
        `/api/resources/${resourceId}/revisions?cursor=${encodeURIComponent(cursor)}`,
      );
      const seen = new Set(items.map(item => item.id));
      setOlder({
        ...page,
        items: [...(older?.items ?? []), ...page.items.filter(item => !seen.has(item.id))],
      });
    });
  }

  if (items.length === 0) {
    return (
      <EmptyState
        title="No definition yet"
        detail="A revision is one upload of its contract. Until there is one, there is nothing to route, validate or publish."
        action={
          onOpenDefinition ? (
            <button type="button" className="btn" onClick={onOpenDefinition}>
              Open Definition
            </button>
          ) : null
        }
      />
    );
  }

  return (
    <>
      <ReadNotice read={list} />
      <Panel
        title="Revisions"
        className="revision-history"
        hint="A version has its own public address. A revision records one definition within that version. A release selects a revision for an environment and freezes its definition."
      >
        <table>
          <thead>
            <tr>
              <th>Revision</th>
              <th>Where it runs</th>
              <th>Gateway operations</th>
              <th>Came from</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {items.map((revision, index) => (
              <tr key={revision.id} className={revision.prunedAt ? "row-dim" : ""}>
                <td>
                  {/* The fingerprint was a column of its own: twelve hex characters on every row,
                      which nobody reading this table compares by eye. It is kept as the tooltip for
                      the one person who does. */}
                  <strong title={revision.versionDigest}>rev {revision.rev}</strong>
                  <div className="muted small">
                    {formatDateTime(revision.createdAt)} · {revision.createdBy}
                  </div>
                </td>
                <td>
                  <span className="revision-envs">
                    {chain.map((environment) => {
                      const state = revision.releasedIn[environment] ?? "never";
                      if (state === "never") return null;
                      return (
                        <span key={environment} className="revision-env">
                          <StatusChip chip={releasedInChip(state)} />
                          <span className="muted small">{envLabel(environment)}</span>
                        </span>
                      );
                    })}
                  </span>
                  {Object.keys(revision.releasedIn).length === 0 && (
                    <span className="muted">Never published</span>
                  )}
                </td>
                <td>
                  {revision.operations}
                  {revision.schemaStates["unsupported-schema"] > 0 && (
                    <div className="muted small">
                      {revision.schemaStates["unsupported-schema"]} the gateway cannot validate
                    </div>
                  )}
                  {revision.schemaStates["no-schema"] > 0 && (
                    <div className="muted small">
                      {revision.schemaStates["no-schema"]} declare no schema
                    </div>
                  )}
                </td>
                <td className="muted small">
                  {revision.source}
                  {revision.sourceDetail && <div className="mono small">{revision.sourceDetail}</div>}
                </td>
                <td className="right">
                  <span className="revision-actions">
                    <Compare
                      revision={revision}
                      previous={items[index + 1] ?? null}
                      hasMore={Boolean(cursor)}
                      onCompare={(from) => setCompare({ from, to: revision.id })}
                    />
                    {environment && canPublish && (
                      <RollBack
                        revision={revision}
                        environment={environment}
                        permission={canPublish}
                        onStart={() => setRollback(revision)}
                      />
                    )}
                    <a
                      className="icon-btn action-icon"
                      aria-label={`Download revision ${revision.rev}`}
                      title={`Download revision ${revision.rev}`}
                      href={`/api/revisions/${revision.id}/spec?format=original`}
                      target="_blank"
                      rel="noreferrer"
                    >
                      <span aria-hidden="true"><Download size={18} /></span>
                    </a>
                  </span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        <Notice kind="error">{more.error}</Notice>
        {cursor && (
          <button type="button" className="btn sm" disabled={more.busy} onClick={loadOlder}>
            {more.busy ? "Loading…" : "Load older revisions"}
          </button>
        )}
      </Panel>

      {compare && (
        <DiffCard
          key={`${compare.from}:${compare.to}`}
          from={compare.from}
          to={compare.to}
          revisions={items}
          onClose={() => setCompare(null)}
        />
      )}

      {rollback && environment && (
        <RollBackCard
          key={`${rollback.id}:${environment}`}
          resourceId={resourceId}
          revision={rollback}
          live={list.data.live[environment] ?? null}
          environment={environment}
          onClose={() => setRollback(null)}
          onDone={() => {
            setRollback(null);
            readAgain();
            onReleased?.();
          }}
        />
      )}

      <Correct
        revisions={items}
        canEdit={canEdit}
        onCorrected={() => {
          readAgain();
          setCompare(null);
        }}
      />
    </>
  );
}

function Compare({
  revision,
  previous,
  hasMore,
  onCompare,
}: {
  revision: RevisionRow;
  previous: RevisionRow | null;
  hasMore: boolean;
  onCompare: (from: string) => void;
}) {
  // A pruned revision is a tombstone: the row survives so releases and audit still resolve, and
  // pretending its diff is empty would be the worse answer (design §4.1).
  //
  // The reasons are a few words each because they are drawn under the button, on every row where
  // they apply — a sentence in a tooltip was a reason nobody on a keyboard or a phone ever read.
  const permission = first(
    blockedBecause(!revision.diffable, "Pruned"),
    blockedBecause(previous === null, hasMore ? "Load older revisions to compare" : "First revision"),
    blockedBecause(previous !== null && !previous.diffable, "Previous one pruned"),
  );
  return (
    <Action permission={permission} className="ghost sm" onClick={() => previous && onCompare(previous.id)}>
      Compare
    </Action>
  );
}

/**
 * The rollback control on one row.
 *
 * Offered only for a revision that is **frozen** and **not live here**. An unfrozen draft has
 * never been anywhere, so there is nothing to go back to; the live one is already where it is.
 * Both refusals are on the disabled button rather than hidden, so a publisher looking for the
 * rollback learns why this row is not it.
 */
function RollBack({
  revision,
  environment,
  permission,
  onStart,
}: {
  revision: RevisionRow;
  environment: string;
  permission: Permission;
  onStart: () => void;
}) {
  const state = revision.releasedIn[environment] ?? "never";
  // Short, because they sit under the button on each row they apply to. Who may change this API at
  // all is said once at the top of the workspace, so here it is two words rather than the sentence
  // repeated down the table.
  const allowed = first(
    blockedBecause(!permission.enabled, "Read-only"),
    blockedBecause(state === "live", `Live in ${envLabel(environment)}`),
    // Never released means this would be a first release, which is a promotion, not a rollback.
    blockedBecause(revision.frozenAt === null, "Never released"),
    blockedBecause(!revision.diffable, "Pruned"),
  );
  return (
    <Action permission={allowed} className="ghost sm" onClick={onStart}>
      Roll back
    </Action>
  );
}

/**
 * Rolling back, through the ordinary release path.
 *
 * The dry run first, because a rollback **is** a release and deserves the same plan in front of
 * it: the same gate, the same warnings, and the same confirmation of the plan the publisher was
 * actually shown. A "just put it back" button that skipped that would be the one change in the
 * estate nobody reviewed — and rolling back to a contract that removed an operation is exactly as
 * breaking as rolling forward to one.
 */
function RollBackCard({
  resourceId,
  revision,
  live,
  environment,
  onClose,
  onDone,
}: {
  resourceId: string;
  revision: RevisionRow;
  /** The number of the revision live here now, which may be older than every row loaded. */
  live: number | null;
  environment: string;
  onClose: () => void;
  onDone: () => void;
}) {
  const [dryRunResult, setDryRunResult] = useState<ReleaseDryRun | null>(null);
  const [done, setDone] = useState(false);
  const dryRun = useAction();
  const confirm = useAction();

  return (
    <Panel
      title={`Roll ${envLabel(environment)} back to revision ${revision.rev}`}
      hint="A rollback is a release of an older revision. Nothing is deleted, and the revision that was live stays in this list."
    >
      {done ? (
        <>
          <p>
            {envLabel(environment)} is moving back to revision {revision.rev}. It takes effect as each
            gateway picks the change up; the bell says when it has landed.
          </p>
          <div className="native-actions">
            <button className="btn primary" onClick={onDone}>
              Done
            </button>
          </div>
        </>
      ) : (
        <>
          <p className="muted small">
            {live
              ? `Revision ${live} is live in ${envLabel(environment)} and stays in the history as "was live".`
              : `Nothing is currently live in ${envLabel(environment)}.`}
          </p>
          <Notice kind="error">{dryRun.error ?? confirm.error}</Notice>
          {dryRunResult && <PlanSummary dryRun={dryRunResult} />}
          <div className="native-actions">
            <button className="btn" onClick={onClose}>
              Cancel
            </button>
            {dryRunResult ? (
              <button
                className="btn primary"
                disabled={confirm.busy || dryRunResult.plan.blockers.length > 0}
                onClick={() =>
                  void confirm.run(async () => {
                    await api.post(`/api/resources/${resourceId}/releases`, {
                      revision: revision.rev,
                      environment,
                      // Echoed back, so the control plane can refuse a confirmation whose plan no
                      // longer matches what it would do now — somebody may have released between
                      // the check and the click.
                      planId: dryRunResult.planId,
                    });
                    setDone(true);
                  })
                }
              >
                Confirm the rollback
              </button>
            ) : (
              <button
                className="btn primary"
                disabled={dryRun.busy}
                onClick={() =>
                  void dryRun.run(async () =>
                    setDryRunResult(
                      await api.post<ReleaseDryRun>(`/api/resources/${resourceId}/releases?dryRun=1`, {
                        revision: revision.rev,
                        environment,
                      }),
                    ),
                  )
                }
              >
                Check what this would do
              </button>
            )}
          </div>
        </>
      )}
    </Panel>
  );
}

/**
 * The blockers and warnings live inside `dryRun.plan` — the endpoint's envelope names the plan and
 * its digest alongside it (`shared/promotion.ts`'s `ReleaseDryRun`) — not on the envelope itself.
 * The previous local type here flattened the two, so `plan.warnings`/`plan.blockers` were always
 * undefined and this card never actually showed either.
 */
function PlanSummary({ dryRun }: { dryRun: ReleaseDryRun }) {
  const warnings = dryRun.plan.warnings;
  const blockers = dryRun.plan.blockers;
  const policy = <PlanPolicy plan={dryRun.plan} />;
  if (warnings.length === 0 && blockers.length === 0) {
    return (
      <>
        {policy}
        <p className="muted small">
          Nothing stands in the way. Confirming applies exactly the plan shown here.
        </p>
      </>
    );
  }
  return (
    <>
      {policy}
      {blockers.length > 0 && (
        <Notice kind="error">
          <ul>
            {blockers.map((blocker) => (
              <li key={blocker.code}>{blocker.detail}</li>
            ))}
          </ul>
        </Notice>
      )}
      {warnings.length > 0 && (
        <Notice kind="warn">
          <ul>
            {warnings.map((warning) => (
              <li key={warning}>{warning}</li>
            ))}
          </ul>
        </Notice>
      )}
    </>
  );
}

/**
 * What the release does to the stage's policy, as the plan decided it (`mergePromotedPolicy`). Only
 * the units it changes: a removal in particular is listed here because "a removal never propagates"
 * was the old rule, and a carried unit now goes when its predecessor drops it.
 */
function PlanPolicy({ plan }: { plan: ReleaseDryRun["plan"] }) {
  const lines: Array<[string, string[]]> = [
    [`Arrives from ${plan.from?.toUpperCase() ?? ""}`, plan.policy.create.map((e) => e.unit)],
    [`Updated from ${plan.from?.toUpperCase() ?? ""}`, (plan.policy.update ?? []).map((e) => e.unit)],
    [
      `Removed, because ${plan.from?.toUpperCase() ?? ""} no longer has it`,
      (plan.policy.remove ?? []).map((e) => e.unit),
    ],
  ];
  const shown = lines.filter(([, units]) => units.length > 0);
  if (shown.length === 0) return null;
  return (
    <div className="kv-list">
      {shown.map(([label, units]) => (
        <div className="kv" key={label}>
          <span className="k">{label}</span>
          <span className="v">
            {units.map((unit, index) => (
              <span key={unit}>
                {index > 0 ? ", " : ""}
                <code>{unit}</code>
              </span>
            ))}
          </span>
        </div>
      ))}
    </div>
  );
}

function DiffCard({
  from,
  to,
  revisions,
  onClose,
}: {
  from: string;
  to: string;
  revisions: RevisionRow[];
  onClose: () => void;
}) {
  const [fromId, setFromId] = useState(from);
  const diff = useAsync(
    () => api.get<RevisionDiff>(`/api/revisions/${to}/diff?from=${fromId}`),
    [to, fromId],
    `${to}:${fromId}`,
  );
  const toRev = revisions.find((revision) => revision.id === to);

  return (
    <Panel
      title={`What changed in revision ${toRev?.rev ?? "?"}`}
      hint="Compared as a contract, so a reformatted or converted document shows as no change."
      actions={<IconButton icon={X} label="Close comparison" onClick={onClose} />}
    >
      <div className="row wrap revision-diff-from">
        <div className="field">
          <label htmlFor="diff-from">Compare with</label>
          <select id="diff-from" value={fromId} onChange={(event) => setFromId(event.target.value)}>
            {revisions
              .filter((revision) => revision.id !== to && revision.diffable)
              .map((revision) => (
                <option key={revision.id} value={revision.id}>
                  rev {revision.rev}
                </option>
              ))}
          </select>
        </div>
      </div>

      <ReadNotice read={diff} />
      {!diff.data && !diff.error && <Skeleton rows={4} />}
      {diff.data && <DiffBody diff={diff.data} />}
    </Panel>
  );
}

function DiffBody({ diff }: { diff: ModelDiff }) {
  const { summary } = diff;
  if (summary.added + summary.removed + summary.changed === 0 && diff.metadata.length === 0) {
    return (
      <p className="muted">
        No change to the contract. The upload differs as a file — reformatted, reordered or converted
        — but describes the same contract.
      </p>
    );
  }

  return (
    <>
      <div className="tiles">
        <div className="tile">
          <span className="value">{summary.added}</span>
          <span className="label">Added</span>
        </div>
        <div className="tile">
          <span className="value">{summary.removed}</span>
          <span className="label">Removed</span>
        </div>
        <div className="tile">
          <span className="value">{summary.changed}</span>
          <span className="label">Changed</span>
        </div>
        <div className="tile">
          <span className="value">{summary.breaking}</span>
          <span className="label">Would break callers</span>
        </div>
      </div>

      {summary.breaking > 0 && (
        <Notice kind="warn">
          {summary.breaking} change{summary.breaking === 1 ? "" : "s"} here would break somebody who
          is calling it today. Publishing a new <Term name="version" /> beside this one lets
          them move when they are ready.
        </Notice>
      )}

      {diff.metadata.length > 0 && (
        <ul className="plain small muted">
          {diff.metadata.map((entry) => (
            <li key={entry.field}>
              {entry.field}: {entry.was ?? "—"} → {entry.now ?? "—"}
            </li>
          ))}
        </ul>
      )}

      <table>
        <thead>
          <tr>
            <th>Contract item</th>
            <th>Change</th>
            <th>Why it matters</th>
          </tr>
        </thead>
        <tbody>
          {diff.operations.map((operation) => (
            <tr key={operation.operationId} className={operation.breaking ? "row-bad" : ""}>
              <td>
                <strong>{operation.operationId}</strong>
                {operation.method && (
                  <div className="mono small muted">
                    {operation.method} {operation.path}
                  </div>
                )}
              </td>
              <td>
                <StatusChip chip={diffChangeChip(operation.change, operation.breaking)} />
              </td>
              <td>
                {/* The rule that fired, in words. A classifier nobody can interrogate stops being
                    trusted, and an over-eager one stops being read. */}
                {operation.rule ? (
                  <span title={operation.rule}>{RULE_LABEL[operation.rule] ?? operation.rule}</span>
                ) : (
                  <span className="muted">Nobody calling this today is affected.</span>
                )}
                {operation.tooLargeToDiff && (
                  <div className="muted small">
                    The schemas were too large to compare, so this is not "no change" — it is
                    unknown.
                  </div>
                )}
                {operation.details && operation.details.length > 0 && (
                  <ul className="plain small muted">
                    {operation.details.slice(0, 8).map((detail, index) => (
                      <li key={`${detail.path}-${index}`}>
                        <span className="mono">{detail.path}</span>: {detail.was ?? "—"} →{" "}
                        {detail.now ?? "—"}
                        {detail.breaking && detail.rule && (
                          <> — {RULE_LABEL[detail.rule] ?? detail.rule}</>
                        )}
                      </li>
                    ))}
                    {operation.details.length > 8 && (
                      <li>{operation.details.length - 8} more not shown.</li>
                    )}
                  </ul>
                )}
              </td>
            </tr>
          ))}
          {diff.skills?.map((skill) => (
            <tr key={skill.id} className={skill.breaking ? "row-bad" : ""}>
              <td>
                <strong>{skill.name ?? skill.id}</strong>
                <div className="muted small">skill</div>
              </td>
              <td>
                <StatusChip chip={diffChangeChip(skill.change, skill.breaking)} />
              </td>
              <td>{skill.rule ? (RULE_LABEL[skill.rule] ?? skill.rule) : <span className="muted">—</span>}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}

/**
 * Correcting a draft in place (plan §7.3). Only while unfrozen: once a revision has been released,
 * the contract somebody else is running is not something to edit under them — and the refusal from
 * the server says so and offers the next revision.
 *
 * When nothing can be corrected the panel says why in one line and draws no box to paste into. A
 * disabled textarea the height of a definition, on every API whose revisions have all shipped —
 * which is most of them — was the largest thing on the tab and the one that could do nothing.
 */
function Correct({
  revisions,
  canEdit,
  onCorrected,
}: {
  revisions: RevisionRow[];
  canEdit: Permission;
  onCorrected: () => void;
}) {
  const draft = revisions.find((revision) => revision.editable) ?? null;
  const [spec, setSpec] = useState("");
  const action = useAction();
  // A pasted definition is lost to a tab switch or a navigation like any other edit.
  useLeaveGuard(spec.trim().length > 0, `the corrected definition for revision ${draft?.rev ?? ""}`.trim());

  const permission = first(
    canEdit,
    blockedBecause(
      draft === null,
      "Every revision has been released, so none can be corrected. Save a changed definition to make a new one.",
    ),
  );

  return (
    <Panel
      title="Correct the newest revision"
      hint="Replaces the definition of a revision that has never been released, keeping its number. Anything already published is untouched."
    >
      <Notice kind="error">{action.error}</Notice>
      <Notice kind="ok">{action.message}</Notice>
      {!permission.enabled ? (
        <p className="muted">{permission.reason}</p>
      ) : (
        <>
          <div className="field">
            <label htmlFor="correct-spec">Definition</label>
            <textarea
              id="correct-spec"
              value={spec}
              placeholder="Paste the corrected OpenAPI, WSDL, MCP manifest or Agent Card"
              onChange={(event) => setSpec(event.target.value)}
            />
          </div>
          <div className="native-actions">
            <button
              className="btn"
              disabled={action.busy || spec.trim().length === 0}
              onClick={async () => {
                const ok = await action.run(
                  () => api.put(`/api/revisions/${draft!.id}/spec`, { spec: parse(spec) }),
                  `Revision ${draft!.rev} now carries the definition you pasted.`,
                );
                if (ok) {
                  setSpec("");
                  onCorrected();
                }
              }}
            >
              {action.busy ? "Replacing…" : `Replace revision ${draft!.rev}`}
            </button>
            {spec.trim().length === 0 && <span className="action-reason">Paste a definition first.</span>}
          </div>
        </>
      )}
    </Panel>
  );
}

/** A WSDL is XML and an OpenAPI document is JSON or YAML; the server accepts both as a string. */
function parse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}
