import { useState, type ReactNode } from "react";
import type { AffectedApi, RuleImpact } from "../../../shared/global-rules";
import type { OwnerMay } from "../../../shared/policy-resolve";
import type { UnitCatalogueEntry } from "../../../shared/policy";
import { api, type EffectivePolicyView } from "../api";
import {
  Field,
  Link,
  Modal,
  Notice,
  Panel,
  ReadNotice,
  Skeleton,
  StatusChip,
  envLabel,
  useAction,
  useAsync,
} from "../components";
import { formatDateTime } from "../lib/datetime";
import { resourceNoun } from "../lib/routes";
import { appliedRuleChip } from "../lib/status";
import { PolicyIcon, summarize, UnitForm, type CredentialCatalogue } from "./PolicyForm";

/**
 * What the two screens that show global rules share: what a change would do, the dialog that says so
 * before it is made, and the rules as one API meets them (api-policy-controls).
 */

/** The control plane's answer to any change of a rule, its order or an exception. */
export interface RuleAnswer {
  environment: string;
  impact: RuleImpact;
  applied: boolean;
}

/** `dryRun` asks what would happen. `confirm` says the reader has seen that callers are affected. */
export type SendRuleChange = (flags: { dryRun?: true; confirm?: true }) => Promise<RuleAnswer>;

export interface RuleChange {
  title: string;
  /** The button that makes the change. */
  apply: string;
  danger?: boolean;
  intro?: ReactNode;
  send: SendRuleChange;
  done: string;
}

/** `DELETE` carries no body, so its flags go in the address. */
export function ruleFlags(flags: { dryRun?: true; confirm?: true }): string {
  return `${flags.dryRun ? "&dryRun=1" : ""}${flags.confirm ? "&confirm=1" : ""}`;
}

export const OWNER_MAY_LABEL: Record<OwnerMay, string> = {
  fixed: "Owners cannot change it",
  stricter: "Owners may only make it stricter",
  replace: "Owners may use their own value",
};

export const unitTitleOf = (units: ReadonlyArray<{ key: string; title: string }>, key: string): string =>
  units.find((unit) => unit.key === key)?.title ?? key;

/** What each of an API's own policies loses to a global rule, as one sentence per unit for its card. */
export function overruledByUnit(
  overruled: ReadonlyArray<{ unit: string; label: string; ruleUnit: string; why: "fixed" | "limit" }>,
  units: ReadonlyArray<{ key: string; title: string }>,
): Record<string, string> {
  const said: Record<string, string> = {};
  for (const entry of overruled) {
    const what = entry.label && entry.label !== entry.unit ? entry.label : "This value";
    const rule = `the global rule ${unitTitleOf(units, entry.ruleUnit)}`;
    const sentence = entry.why === "limit" ? `${what} is not as strict as ${rule}, so it does not run.` : `${what} is decided by ${rule}, so it does not run.`;
    said[entry.unit] = said[entry.unit] ? `${said[entry.unit]} ${sentence}` : sentence;
  }
  return said;
}

const LISTED = 8;

/** The APIs one line of the report is about, each once, with what is true of that API beside it. */
function Affected({ items }: { items: Array<AffectedApi & { note?: string }> }) {
  return (
    <ul className="units">
      {items.slice(0, LISTED).map((item, index) => (
        <li key={`${item.resourceId}:${index}`}>
          <strong>{item.resourceName}</strong>
          {item.note && <span className="muted"> · {item.note}</span>}
        </li>
      ))}
      {items.length > LISTED && <li className="muted">and {items.length - LISTED} more</li>}
    </ul>
  );
}

const apis = (count: number) => `${count} resource${count === 1 ? "" : "s"}`;
const distinct = (items: AffectedApi[]) => new Set(items.map((item) => item.resourceId)).size;

/** The report, worst first: what refuses the change, what needs a decision, what is good to know. */
export function ImpactReport({
  impact,
  environment,
  units,
}: {
  impact: RuleImpact;
  environment: string;
  units: ReadonlyArray<{ key: string; title: string }>;
}) {
  const env = envLabel(environment);
  const open = impact.callers.filter((entry) => entry.how === "open");
  const changed = impact.callers.filter((entry) => entry.how === "changed");
  return (
    <>
      <p>
        {impact.changed === 0
          ? `None of the ${apis(impact.apis)} in ${env} runs a different policy after this.`
          : `${impact.changed} of ${apis(impact.apis)} in ${env} will run a different policy at the next configuration.`}
      </p>
      {impact.conflicts.length > 0 && (
        <Notice kind="error">
          This cannot be applied: the gateway would refuse the policy of {apis(impact.conflicts.length)}.
          Change the rule, or what {impact.conflicts.length === 1 ? "it sets itself" : "they set themselves"}, first.
          <Affected items={impact.conflicts.map((entry) => ({ ...entry, note: entry.errors.join("; ") }))} />
        </Notice>
      )}
      {open.length > 0 && (
        <Notice kind="warn">
          {apis(open.length)} could be called without any credential.
          <Affected items={open} />
        </Notice>
      )}
      {changed.length > 0 && (
        <Notice kind="warn">
          The callers of {apis(changed.length)} will have to authenticate differently.
          <Affected items={changed} />
        </Notice>
      )}
      {impact.skipped.length > 0 && (
        <Notice kind="warn">
          A rule cannot run on {apis(distinct(impact.skipped))}, so it is left out there.
          <Affected
            items={impact.skipped.map((entry) => ({ ...entry, note: `${unitTitleOf(units, entry.unit)}: ${entry.reason}` }))}
          />
        </Notice>
      )}
      {impact.notes.map((note) => (
        <Notice key={note} kind="warn">{note}</Notice>
      ))}
      {impact.overruled.length > 0 && (
        <Notice kind="info">
          {apis(distinct(impact.overruled))} set something this decides instead. Their own settings are
          kept, and apply again when the rule no longer does.
          <Affected
            items={impact.overruled.map((entry) => ({
              ...entry,
              note: `${entry.label || entry.unit}, by ${unitTitleOf(units, entry.ruleUnit)}${entry.why === "limit" ? " (not strict enough)" : ""}`,
            }))}
          />
        </Notice>
      )}
      {impact.shadowed.length > 0 && (
        <Notice kind="info">
          Another rule already decides part of this:
          <ul className="units">
            {impact.shadowed.map((entry, index) => (
              <li key={index}>
                {entry.label} of {unitTitleOf(units, entry.unit)} loses to{" "}
                {entry.by === null ? "the platform" : `the later rule ${unitTitleOf(units, entry.by)}`}
              </li>
            ))}
          </ul>
        </Notice>
      )}
    </>
  );
}

/**
 * Every change to a rule goes through here: what it would do is read first, and shown beside the
 * button that does it. One rule reaches every API in the environment, so nobody makes one blind.
 *
 * `confirm` is sent only for what was on screen. If the estate moved in between so that callers are
 * now affected, the control plane refuses and says so, and the report is read again.
 */
export function RuleChangeDialog({
  change,
  environment,
  units,
  close,
  applied,
}: {
  change: RuleChange;
  environment: string;
  units: ReadonlyArray<{ key: string; title: string }>;
  close: () => void;
  applied: (message: string) => void;
}) {
  const preview = useAsync(() => change.send({ dryRun: true }), [change], change.title);
  const action = useAction();
  const impact = preview.data?.impact ?? null;
  return (
    <Modal title={change.title} close={close}>
      {change.intro}
      <ReadNotice read={preview} />
      {preview.loading && !impact && <Skeleton rows={3} />}
      {impact && <ImpactReport impact={impact} environment={environment} units={units} />}
      <Notice kind="error">{action.error}</Notice>
      <div className="native-actions">
        <button
          type="button"
          className={`btn ${change.danger ? "danger" : "primary"}`}
          disabled={!impact || preview.loading || action.busy || impact.conflicts.length > 0}
          onClick={async () => {
            const ok = await action.run(() => change.send(impact?.needsConfirmation ? { confirm: true } : {}));
            if (ok) applied(change.done);
            else preview.reload();
          }}
        >
          {change.apply}
        </button>
        <button type="button" className="btn" disabled={action.busy} onClick={close}>
          Cancel
        </button>
      </div>
    </Modal>
  );
}

/**
 * The global rules as this API meets them, above its own policies: they are what the owner's settings
 * have to fit inside, and the reason a setting of theirs may not be running.
 *
 * Drawn from the saved state. An edit that a rule would overrule is refused on Save with the rule named.
 */
export function AppliedRules({
  policy,
  units,
  environment,
  resourceId,
  resourceName,
  isAdmin,
  instances,
  catalogue,
  kind,
  changed,
}: {
  policy: EffectivePolicyView;
  units: UnitCatalogueEntry[];
  environment: string;
  resourceId: string;
  resourceName: string;
  isAdmin: boolean;
  instances: number;
  catalogue: CredentialCatalogue;
  kind: string;
  changed: () => void;
}) {
  const [editing, setEditing] = useState<string | null>(null);
  const [change, setChange] = useState<RuleChange | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const env = envLabel(environment);
  const title = (key: string) => unitTitleOf(units, key);
  const endpoint = (rule: string) =>
    `/api/policy/global/rules/${encodeURIComponent(rule)}/exceptions/${encodeURIComponent(resourceId)}?environment=${environment}`;
  const platform = Object.keys(policy.platform);
  const edited = policy.rules.find((rule) => rule.id === editing);

  return (
    <Panel
      title={`Global rules · ${env}`}
      hint={`Set by an administrator for every resource in ${env}. They come before this ${resourceNoun(kind)}'s own policies.`}
    >
      <Notice kind="ok">{message}</Notice>
      {policy.rules.length === 0 && <p className="muted">There are no global rules in {env}.</p>}
      {policy.rules.map((rule) => (
        <div className="policy-item" key={rule.id}>
          {/* Not the struck-through look of a policy that is off: here the exception and its reason are what to read. */}
          <div className="policy-card">
            <PolicyIcon group={(units.find((unit) => unit.key === rule.unit)?.group ?? "protocol") as UnitCatalogueEntry["group"]} />
            <div className="policy-card-body">
              <div className="policy-card-title" title={rule.unit}>
                {title(rule.unit)} <StatusChip chip={appliedRuleChip(rule.state, rule.exception !== null)} />
              </div>
              <div className="policy-card-summary">
                {[
                  summarize(rule.unit, rule.value),
                  rule.exception
                    ? `${rule.exception.reason} (${rule.exception.createdBy}, ${formatDateTime(rule.exception.createdAt)})`
                    : rule.reason ?? OWNER_MAY_LABEL[rule.ownerMay],
                ].filter(Boolean).join(" · ")}
              </div>
            </div>
            {isAdmin && (
              <div className="policy-card-actions">
                <button
                  type="button"
                  className="btn sm"
                  aria-label={`${rule.exception ? "Change the exception" : "Make an exception"} from ${title(rule.unit)}`}
                  onClick={() => setEditing(rule.id)}
                >
                  {rule.exception ? "Change…" : "Make an exception…"}
                </button>
                {rule.exception && (
                  <button
                    type="button"
                    className="btn sm"
                    aria-label={`End the exception from ${title(rule.unit)}`}
                    onClick={() =>
                      setChange({
                        title: `End the exception from ${title(rule.unit)}?`,
                        apply: "End the exception",
                        intro: <p>{resourceName} follows the global rule again.</p>,
                        send: (flags) => api.del<RuleAnswer>(`${endpoint(rule.id)}${ruleFlags(flags)}`),
                        done: `The exception from ${title(rule.unit)} has ended.`,
                      })
                    }
                  >
                    End…
                  </button>
                )}
              </div>
            )}
          </div>
        </div>
      ))}
      {platform.length > 0 && (
        <p className="muted small">The portal itself sets {platform.map(title).join(", ")} here.</p>
      )}
      {policy.overruled.length > 0 && (
        <Notice kind="warn">
          These settings of this {resourceNoun(kind)} are stored and do not run, because a global rule decides them:
          <ul className="units">
            {policy.overruled.map((entry, index) => (
              <li key={index}>
                <strong>{entry.unit.includes("operations[") ? entry.unit : title(entry.unit)}</strong>
                {entry.label && entry.label !== entry.unit ? ` · ${entry.label}` : ""}:{" "}
                {entry.why === "limit" ? "not as strict as" : "already set by"} {title(entry.ruleUnit)}
              </li>
            ))}
          </ul>
        </Notice>
      )}
      {isAdmin && (
        <p className="muted small">
          The rules are kept on <Link to="/policy">Global policy</Link>.
        </p>
      )}
      {edited && (
        <ExceptionDialog
          rule={edited}
          title={title(edited.unit)}
          resourceName={resourceName}
          instances={instances}
          catalogue={catalogue}
          kind={kind}
          close={() => setEditing(null)}
          // It stays open under the report, so Cancel there goes back to the reason already typed.
          review={(body, off) =>
            setChange({
              title: `Exception from ${title(edited.unit)} for ${resourceName}`,
              apply: "Make the exception",
              danger: off,
              send: (flags) => api.put<RuleAnswer>(endpoint(edited.id), { ...body, ...flags }),
              done: `${resourceName} has an exception from ${title(edited.unit)}.`,
            })
          }
        />
      )}
      {change && (
        <RuleChangeDialog
          change={change}
          environment={environment}
          units={units}
          close={() => setChange(null)}
          applied={(said) => {
            setChange(null);
            setEditing(null);
            setMessage(said);
            changed();
          }}
        />
      )}
    </Panel>
  );
}

/** One rule, one API: off, or another value. The reason is asked because the next administrator will. */
function ExceptionDialog({
  rule,
  title,
  resourceName,
  instances,
  catalogue,
  kind,
  close,
  review,
}: {
  rule: EffectivePolicyView["rules"][number];
  title: string;
  resourceName: string;
  instances: number;
  catalogue: CredentialCatalogue;
  kind: string;
  close: () => void;
  review: (body: { kind: "off" | "value"; value?: unknown; reason: string }, off: boolean) => void;
}) {
  const [how, setHow] = useState<"off" | "value">(rule.exception?.kind ?? "off");
  const [value, setValue] = useState<unknown>(rule.value);
  const [reason, setReason] = useState(rule.exception?.reason ?? "");
  const said = reason.trim();
  return (
    <Modal title={`Exception from ${title}`} close={close}>
      <p className="muted">
        For {resourceName} in this environment only. Its owner cannot change it, and a promotion does not
        carry it.
      </p>
      <Field label={`For ${resourceName}`}>
        <select value={how} onChange={(event) => setHow(event.target.value as "off" | "value")}>
          <option value="off">The rule does not apply</option>
          <option value="value">The rule has another value</option>
        </select>
      </Field>
      {how === "value" && (
        <fieldset className="native-form-grid">
          <UnitForm
            unitKey={rule.unit}
            value={value}
            onChange={setValue}
            instances={instances}
            certificates={[]}
            certificate=""
            onCertificate={() => {}}
            catalogue={catalogue}
            kind={kind}
          />
        </fieldset>
      )}
      <Field label="Reason" hint="Shown to its owner and in the exceptions report.">
        <textarea rows={2} maxLength={500} value={reason} onChange={(event) => setReason(event.target.value)} />
      </Field>
      <div className="native-actions">
        <button
          type="button"
          className="btn primary"
          disabled={!said}
          title={said ? undefined : "Say why this one is different first."}
          onClick={() => review({ kind: how, ...(how === "value" ? { value } : {}), reason: said }, how === "off")}
        >
          Review…
        </button>
        <button type="button" className="btn" onClick={close}>
          Cancel
        </button>
      </div>
    </Modal>
  );
}
