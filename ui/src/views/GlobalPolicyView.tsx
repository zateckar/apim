import { formatDateTime } from "../lib/datetime";
import { useState } from "react";
import type { OwnerMay } from "../../../shared/policy-resolve";
import {
  api,
  type DowngradeReport,
  type GlobalPolicyView as GlobalPolicy,
  type Meta,
  type User,
} from "../api";
import {
  ReadNotice,
  Unread,
  Panel,
  EmptyState,
  Field,
  IconButton,
  Link,
  Modal,
  Notice,
  Skeleton,
  StatusChip,
  envLabel,
  useAction,
  useAsync,
  useLeaveGuard,
} from "../components";
import * as I from "../portal/icons";
import { globalRuleChip, schemaStateChip, validationChip } from "../lib/status";
import { resourceAddress } from "../lib/routes";
import {
  OWNER_MAY_LABEL,
  RuleChangeDialog,
  ruleFlags,
  unitTitleOf,
  type RuleAnswer,
  type RuleChange,
} from "../portal/global-rules";
import {
  EMPTY_CATALOGUE,
  PHASES,
  PolicyIcon,
  summarize,
  UnitForm,
  unitsInPhase,
  type CredentialCatalogue,
} from "../portal/PolicyForm";

type Rule = GlobalPolicy["rules"][number];

/** A rule being written: an existing one, or `null` for one that is not stored yet. */
interface Draft {
  rule: Rule | null;
  unit: string;
}

/**
 * One environment's global rules (api-policy-controls): an ordered list, each rule reaching every API
 * there and coming before that API's own policies. Where two rules touch the same thing the later one
 * decides, so the order on the page is the order that counts.
 *
 * One edit here changes an estate rather than a resource, so nothing is written before its effect has
 * been read from the control plane and shown: which APIs change, whose callers are affected, which
 * owner settings stop applying. An API that has to differ gets an exception, made on that API's own
 * page and listed here under the rule.
 *
 * The environment is the shell's: this is an environment-scoped route, and a second switcher on the
 * page was a second place the environment could be chosen and disagree with the first.
 */
export function GlobalPolicyView({
  meta,
  user,
  environment,
}: {
  meta: Meta;
  user: User;
  environment: string;
}) {
  const policy = useAsync(
    () => api.get<GlobalPolicy>(`/api/policy/global?environment=${environment}`),
    [environment],
    environment,
  );
  const downgrades = useAsync(
    () => api.get<DowngradeReport>(`/api/validation/downgrades?environment=${environment}`),
    [environment],
    environment,
  );
  // The names an administrator registered, for the issuer and secret pickers. A refusal leaves the
  // pickers empty rather than the page broken, and says so above the rules.
  const registered = useAsync(
    () => api.get<{ registered: CredentialCatalogue["registered"] }>(`/api/credentials?environment=${environment}`),
    [environment],
    environment,
  );
  const credentials: CredentialCatalogue = registered.data
    ? { ...EMPTY_CATALOGUE, registered: registered.data.registered }
    : EMPTY_CATALOGUE;
  const instances = meta.environments.find((row) => row.environment === environment)?.liveInstances ?? 1;

  if (!policy.data) return <Unread read={policy} rows={4} />;
  const canEdit = policy.data.canEdit && user.isAdmin;
  const env = envLabel(environment);

  return (
    <>
      <ReadNotice read={policy} />
      {!canEdit && (
        <Notice kind="info">
          Only a platform administrator can change global rules, because one edit here changes every resource
          in {env} at once. The current rules are readable here.
        </Notice>
      )}
      {registered.error && (
        <Notice kind="warn">
          The registered credential names could not be read, so the pickers below offer none:{" "}
          {registered.error}
        </Notice>
      )}

      {/* Keyed by environment: without it, switching dev → prod would keep a draft in progress, and
          the next Save would write dev's value to prod. */}
      <Rules
        key={environment}
        meta={meta}
        policy={policy.data}
        canEdit={canEdit}
        instances={instances}
        catalogue={credentials}
        reload={() => {
          policy.reload();
          downgrades.reload();
        }}
      />

      {/* Folded: the linter's findings are worth having and too long to read on every visit
          (ui-review D5). */}
      {policy.data.warnings.length > 0 && (
        <details className="page-aside global-warnings">
          <summary>What these rules leave open in {env} ({policy.data.warnings.length})</summary>
          {policy.data.warnings.map((warning) => (
            <Notice key={warning} kind="warn">{warning}</Notice>
          ))}
        </details>
      )}

      <CopyFrom
        key={`copy:${environment}`}
        meta={meta}
        environment={environment}
        canEdit={canEdit}
        reload={policy.reload}
      />

      <Panel
        title="Validation downgrades"
        hint={`Every resource in ${env} that does not refuse invalid requests, with the reason its owner gave. Downgrading is allowed; being on this list is the price.`}
      >
        <ReadNotice read={downgrades} />
        {!downgrades.data ? (
          !downgrades.error && <Skeleton rows={3} />
        ) : (
          <>
            <table>
              <thead>
                <tr>
                  <th>Resource</th>
                  <th>Request</th>
                  <th>Response</th>
                  <th>Reason</th>
                  <th>Changed</th>
                </tr>
              </thead>
              <tbody>
                {downgrades.data.items.map((row) => (
                  <tr key={`${row.resourceId}:${row.environment}`}>
                    <td>
                      <Link to={resourceAddress({ id: row.resourceId, kind: row.kind })}>{row.resourceName}</Link>{" "}
                      <span className="chip">{row.kind.toUpperCase()}</span>
                    </td>
                    <td><StatusChip chip={validationChip(row.request)} /></td>
                    <td><StatusChip chip={validationChip(row.response)} /></td>
                    <td>{row.downgradeReason ?? <span className="muted">none given</span>}</td>
                    {/* Who and when, both: the spec's reading of a downgrade is a decision somebody
                        made at a time, and a name without a date cannot be followed up. */}
                    <td className="muted small">
                      {row.updatedByName ?? row.updatedBy}
                      <div>{formatDateTime(row.updatedAt)}</div>
                    </td>
                  </tr>
                ))}
                {downgrades.data.items.length === 0 && (
                  <tr>
                    <td colSpan={5} className="muted">
                      No validation downgrades in {env}.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>

            {downgrades.data.unvalidatable.length > 0 && (
              <>
                <h3>Operations that cannot be validated at all</h3>
                {/* Two reasons, each said only when a row has it: the one sentence blamed an unsupported
                    schema for a GET that declares nothing to check (ui-review M, Global policy). */}
                <p className="muted">
                  {downgrades.data.unvalidatable.some((row) => row.schemaState === "no-schema") &&
                    "No schema: the definition declares no message to check, which is usual for a GET. "}
                  {downgrades.data.unvalidatable.some((row) => row.schemaState !== "no-schema") &&
                    "Unsupported schema: it uses a schema keyword or a WSDL construct outside the supported subset. "}
                  Only a change to the definition makes one validated; no policy does.
                </p>
                <ul className="units">
                  {downgrades.data.unvalidatable.map((row) => (
                    <li key={`${row.resourceId}:${row.operationId}`}>
                      <Link to={resourceAddress({ id: row.resourceId })}>{row.resourceName}</Link>{" "}
                      <span className="mono">{row.operationId}</span>{" "}
                      <StatusChip chip={schemaStateChip(row.schemaState)} />
                    </li>
                  ))}
                </ul>
              </>
            )}
          </>
        )}
      </Panel>
    </>
  );
}

/**
 * Whether a draft can be sent, said before Save rather than after.
 *
 * Only what the browser can know for certain: that it is the same *shape* as the unit's default — a
 * number where a number goes, an object where an object goes. The per-unit forms cannot produce
 * anything else; the JSON fallback some units still use can. Everything past that (bounds, field
 * names, the kind rules) is the control plane's, and its refusal is rendered on the same card.
 */
export function unitDraftError(value: unknown, defaultValue: unknown): string | null {
  const shape = (v: unknown) => (v === null ? "null" : Array.isArray(v) ? "list" : typeof v);
  const expected = shape(defaultValue);
  const actual = shape(value);
  if (expected === "null" || expected === "undefined" || expected === actual) return null;
  const said: Record<string, string> = {
    list: "a list ([ … ])",
    object: "an object ({ … })",
    number: "a number",
    boolean: "true or false",
    string: "a string in quotes",
  };
  return `This policy takes ${said[expected] ?? expected}, like its default — this is ${said[actual] ?? actual}.`;
}

function Rules({
  meta,
  policy,
  canEdit,
  instances,
  catalogue,
  reload,
}: {
  meta: Meta;
  policy: GlobalPolicy;
  canEdit: boolean;
  instances: number;
  catalogue: CredentialCatalogue;
  reload: () => void;
}) {
  const { rules, environment } = policy;
  const [adding, setAdding] = useState(false);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [change, setChange] = useState<RuleChange | null>(null);
  const move = useAction();
  const env = envLabel(environment);
  const units = meta.policyUnits;
  const title = (key: string) => unitTitleOf(units, key);
  const address = (id: string) => `/api/policy/global/rules/${encodeURIComponent(id)}?environment=${environment}`;
  const locked = canEdit ? undefined : "Only a platform administrator can change global rules.";

  /**
   * One step earlier or later. Most moves change nothing any API runs, and a dialog that says so after
   * every click would teach people to dismiss it, so only a move with an effect is asked about.
   */
  const reorder = (from: number, to: number) => {
    const next = [...rules];
    next.splice(to, 0, ...next.splice(from, 1));
    const send: RuleChange["send"] = (flags) =>
      api.post<RuleAnswer>(`/api/policy/global/order?environment=${environment}`, { rules: next.map((rule) => rule.id), ...flags });
    void move.run(async () => {
      const { impact } = await send({ dryRun: true });
      if (impact.changed > 0 || impact.needsConfirmation || impact.conflicts.length > 0) {
        setChange({
          title: `Move ${title(rules[from]!.unit)} ${to < from ? "earlier" : "later"}?`,
          apply: "Move it",
          send,
          done: `Moved ${title(rules[from]!.unit)}.`,
        });
        return;
      }
      await send({});
      reload();
    });
  };

  const review = (from: Draft, body: { value: unknown; ownerMay: OwnerMay }) => {
    const { rule, unit } = from;
    setChange({
      title: rule ? `Save ${title(unit)} for ${env}?` : `Add ${title(unit)} to every resource in ${env}?`,
      apply: rule ? "Save the rule" : "Add the rule",
      send: (flags) =>
        rule
          ? api.put<RuleAnswer>(address(rule.id), { ...body, ...flags })
          : api.post<RuleAnswer>(`/api/policy/global/rules?environment=${environment}`, { unit, ...body, ...flags }),
      done: rule ? `Saved ${title(unit)} for ${env}.` : `Added ${title(unit)} to ${env}.`,
    });
  };

  const editor = (from: Draft) => (
    <RuleEditor
      key={from.rule?.id ?? `new:${from.unit}`}
      draft={from}
      title={title(from.unit)}
      description={units.find((unit) => unit.key === from.unit)?.description ?? ""}
      defaultValue={units.find((unit) => unit.key === from.unit)?.defaultValue ?? {}}
      type={policy.types.find((entry) => entry.unit === from.unit)}
      environment={environment}
      instances={instances}
      catalogue={catalogue}
      cancel={() => setDraft(null)}
      review={(body) => review(from, body)}
    />
  );

  return (
    <Panel
      title={`Global rules in ${env}`}
      className="global-policy-units"
      hint={`${rules.length} rule${rules.length === 1 ? "" : "s"} · ${policy.affectedResources} resource${policy.affectedResources === 1 ? "" : "s"} in ${env}`}
      actions={
        <button type="button" className="btn primary sm" disabled={!canEdit || draft !== null} title={locked} onClick={() => setAdding(true)}>
          <I.Plus /> Add a rule
        </button>
      }
    >
      <Notice kind="error">{move.error}</Notice>
      <Notice kind="ok">{move.message}</Notice>
      {rules.length === 0 && draft === null && (
        <EmptyState
          title={`No global rules in ${env}`}
          detail="Every resource runs on its own policies and the platform's defaults."
          action={canEdit ? <button type="button" className="btn primary" onClick={() => setAdding(true)}>Add a rule</button> : undefined}
        />
      )}
      {rules.map((rule, index) => {
        const name = title(rule.unit);
        const open = draft?.rule?.id === rule.id;
        const summary = summarize(rule.unit, rule.value);
        return (
          <div className="policy-item" key={rule.id}>
            <div className={`policy-card${rule.enabled ? "" : " off"}`}>
              <PolicyIcon group={(units.find((unit) => unit.key === rule.unit)?.group ?? "protocol") as never} />
              <div className="policy-card-body">
                <div className="policy-card-title" title={rule.unit}>
                  {index + 1}. {name} <StatusChip chip={globalRuleChip(rule.enabled)} />{" "}
                  {rule.exceptions.length > 0 && (
                    <span className="chip">
                      {rule.exceptions.length} exception{rule.exceptions.length === 1 ? "" : "s"}
                    </span>
                  )}
                </div>
                <div className="policy-card-summary">
                  {summary ? `${summary} · ` : ""}{OWNER_MAY_LABEL[rule.ownerMay]}
                </div>
              </div>
              {/* Disabled rather than hidden for a reader who may not change it, with the reason said
                  once at the top of the page (`platform-administration`, *nothing SHALL be hidden*). */}
              <div className="policy-card-actions">
                <IconButton icon={I.ArrowUp} label={`Move ${name} earlier`} disabled={!canEdit || move.busy || index === 0} onClick={() => reorder(index, index - 1)} />
                <IconButton icon={I.ArrowDown} label={`Move ${name} later`} disabled={!canEdit || move.busy || index === rules.length - 1} onClick={() => reorder(index, index + 1)} />
                <IconButton
                  icon={I.Power}
                  label={`Switch ${rule.enabled ? "off" : "on"} ${name}`}
                  disabled={!canEdit}
                  onClick={() =>
                    setChange({
                      title: `Switch ${rule.enabled ? "off" : "on"} ${name} in ${env}?`,
                      apply: rule.enabled ? "Switch it off" : "Switch it on",
                      danger: rule.enabled,
                      intro: rule.enabled ? <p>The rule and its exceptions are kept, and no gateway is given them.</p> : undefined,
                      send: (flags) => api.put<RuleAnswer>(address(rule.id), { enabled: !rule.enabled, ...flags }),
                      done: `Switched ${rule.enabled ? "off" : "on"} ${name}.`,
                    })
                  }
                />
                <IconButton
                  icon={I.Edit}
                  label={`Edit ${name}`}
                  disabled={!canEdit || (draft !== null && !open)}
                  onClick={() => setDraft(open ? null : { rule, unit: rule.unit })}
                />
                <IconButton
                  icon={I.Trash}
                  label={`Remove ${name}`}
                  disabled={!canEdit}
                  onClick={() =>
                    setChange({
                      title: `Remove ${name} from ${env}?`,
                      apply: "Remove the rule",
                      danger: true,
                      intro: (
                        <p>
                          Each resource goes back to its own setting, or to none. The value
                          {rule.exceptions.length > 0 ? " and the exceptions are" : " is"} not kept: switch the
                          rule off instead to keep {rule.exceptions.length > 0 ? "them" : "it"}.
                        </p>
                      ),
                      send: (flags) => api.del<RuleAnswer>(`/api/policy/global/rules/${encodeURIComponent(rule.id)}?environment=${environment}${ruleFlags(flags)}`),
                      done: `Removed ${name} from ${env}.`,
                    })
                  }
                />
              </div>
            </div>
            {open ? editor(draft!) : <RuleFacts rule={rule} title={title} />}
          </div>
        );
      })}
      {draft && !draft.rule && (
        <div className="policy-item">
          <div className="policy-card">
            <div className="policy-card-body">
              <div className="policy-card-title">{rules.length + 1}. {title(draft.unit)} <span className="chip">not saved</span></div>
            </div>
          </div>
          {editor(draft)}
        </div>
      )}

      {adding && (
        <Modal title="Add a global rule" close={() => setAdding(false)}>
          <p className="muted">
            It is added last, where it decides over the rules before it. Move it earlier if it should not.
          </p>
          {PHASES.map((phase) => {
            const section = unitsInPhase(units as never[], phase.id) as Meta["policyUnits"];
            if (section.length === 0) return null;
            return (
              <div key={phase.id}>
                <div className="policy-section-label">{phase.label} — {phase.note}</div>
                {section.map((unit) => (
                  <button
                    key={unit.key}
                    type="button"
                    className="policy-choice"
                    onClick={() => {
                      setAdding(false);
                      setDraft({ rule: null, unit: unit.key });
                    }}
                  >
                    <PolicyIcon group={unit.group as never} />
                    <span className="policy-choice-copy">
                      <strong>{unit.title}</strong>
                      <span>{unit.description}</span>
                    </span>
                    <span className="policy-choice-arrow" aria-hidden="true"><I.Plus /></span>
                  </button>
                ))}
              </div>
            );
          })}
        </Modal>
      )}
      {change && (
        <RuleChangeDialog
          change={change}
          environment={environment}
          units={units}
          close={() => setChange(null)}
          applied={(said) => {
            setChange(null);
            setDraft(null);
            move.setMessage(said);
            reload();
          }}
        />
      )}
    </Panel>
  );
}

/** Whether the rule does what it says: what it holds down, where it does not reach, and who is excused. */
function RuleFacts({ rule, title }: { rule: Rule; title: (key: string) => string }) {
  return (
    <div className="muted small">
      {rule.shadowed.map((entry, index) => (
        <div key={index}>
          {entry.label}: decided by {entry.by === null ? "the platform" : `the later rule ${title(entry.by)}`} instead.
        </div>
      ))}
      {rule.overrules > 0 && (
        <div>Overrules a setting of {rule.overrules} resource{rule.overrules === 1 ? "" : "s"}.</div>
      )}
      {(rule.exceptions.length > 0 || rule.skipped.length > 0) && (
        <details className="policy-value">
          <summary>Where it is different ({rule.exceptions.length + rule.skipped.length})</summary>
          <ul className="units">
            {rule.exceptions.map((entry) => (
              <li key={entry.resourceId}>
                <Link to={resourceAddress({ id: entry.resourceId })}>{entry.resourceName}</Link>{" "}
                {entry.kind === "off" ? "is excused" : `has ${summarize(rule.unit, entry.value) ?? "another value"}`}: {entry.reason}{" "}
                ({entry.createdByName}, {formatDateTime(entry.createdAt)})
              </li>
            ))}
            {rule.skipped.map((entry) => (
              <li key={`skipped:${entry.resourceId}`}>
                <Link to={resourceAddress({ id: entry.resourceId })}>{entry.resourceName}</Link> cannot run it: {entry.reason}
              </li>
            ))}
          </ul>
        </details>
      )}
      <div>Last changed by {rule.updatedByName} on {formatDateTime(rule.updatedAt)}</div>
    </div>
  );
}

function RuleEditor({
  draft,
  title,
  description,
  defaultValue,
  type,
  environment,
  instances,
  catalogue,
  cancel,
  review,
}: {
  draft: Draft;
  title: string;
  description: string;
  defaultValue: unknown;
  type: GlobalPolicy["types"][number] | undefined;
  environment: string;
  instances: number;
  catalogue: CredentialCatalogue;
  cancel: () => void;
  review: (body: { value: unknown; ownerMay: OwnerMay }) => void;
}) {
  const start = draft.rule?.value ?? defaultValue;
  const startMay = draft.rule?.ownerMay ?? type?.ownerMay ?? "fixed";
  const [value, setValue] = useState<unknown>(start);
  const [ownerMay, setOwnerMay] = useState<OwnerMay>(startMay);
  const draftError = unitDraftError(value, defaultValue);
  const changed = draft.rule === null || JSON.stringify(value) !== JSON.stringify(start) || ownerMay !== startMay;
  // A half-written global rule is the most expensive thing on this page to lose, and the most
  // expensive to save by accident — so leaving asks first, as the per-API editor does
  // (`api-policy-controls`, *Do not lose an unsaved policy edit*).
  useLeaveGuard(changed, `the global rule ${title} in ${envLabel(environment)}`);
  const choices = (["fixed", "stricter", "replace"] as const).filter((entry) => entry !== "stricter" || type?.canBeStricter);
  return (
    <div className="policy-item-open">
      <p className="muted small">{description}</p>
      {/* The per-API workspace's own form for this one policy, so a rate limit is set with the same
          controls on both screens. Only registered credential names are offered: no application's own
          credential can be the whole environment's. */}
      <div className="native-form-grid">
        <UnitForm
          unitKey={draft.unit}
          value={value}
          onChange={setValue}
          instances={instances}
          certificates={[]}
          certificate=""
          onCertificate={() => {}}
          catalogue={catalogue}
        />
      </div>
      <Field label="What a resource's owner may do" hint="An administrator can still make an exception for one resource, on its Policies tab.">
        <select value={ownerMay} onChange={(event) => setOwnerMay(event.target.value as OwnerMay)}>
          {choices.map((entry) => <option key={entry} value={entry}>{OWNER_MAY_LABEL[entry]}</option>)}
        </select>
      </Field>
      {draftError && <span className="field-error">{draftError}</span>}
      <div className="native-actions">
        <button
          type="button"
          className="btn primary sm"
          disabled={Boolean(draftError) || !changed}
          title={changed ? undefined : "Nothing has changed yet."}
          onClick={() => review({ value, ownerMay })}
        >
          Review…
        </button>
        <button type="button" className="btn sm" onClick={cancel}>Cancel</button>
      </div>
    </div>
  );
}

/** Copying an environment's rules forward, shown as a plan before it is applied. */
function CopyFrom({
  meta,
  environment,
  canEdit,
  reload,
}: {
  meta: Meta;
  environment: string;
  canEdit: boolean;
  reload: () => void;
}) {
  const others = meta.chain.filter((name) => name !== environment);
  const [from, setFrom] = useState(others[0] ?? "");
  const [change, setChange] = useState<RuleChange | null>(null);
  const action = useAction();
  if (others.length === 0) return null;
  const env = envLabel(environment);
  type Copied = RuleAnswer & { changes: Array<{ unit: string; before?: unknown; after: unknown }> };

  return (
    <Panel
      title="Copy from another environment"
      hint="Global rules are not promoted with a resource. A copy leaves alone the rules only this environment has, and every exception."
    >
      <Notice kind="error">{action.error}</Notice>
      <Notice kind="ok">{action.message}</Notice>
      <div className="row">
        <Field label="Copy from">
          <select value={from} disabled={action.busy} onChange={(event) => setFrom(event.target.value)}>
            {others.map((name) => (
              <option key={name} value={name}>
                {envLabel(name)}
              </option>
            ))}
          </select>
        </Field>
        <button
          type="button"
          className="btn"
          disabled={!canEdit || action.busy}
          title={canEdit ? undefined : "Only a platform administrator can change global rules."}
          onClick={() => {
            const send = (flags: { dryRun?: true; confirm?: true }) =>
              api.post<Copied>(`/api/policy/global/copy-from?environment=${environment}`, { from, ...flags });
            void action.run(async () => {
              const { changes } = await send({ dryRun: true });
              if (changes.length === 0) {
                action.setMessage(`Nothing to copy: ${env} already has the global rules of ${envLabel(from)}.`);
                return;
              }
              setChange({
                title: `Copy ${changes.length} rule${changes.length === 1 ? "" : "s"} from ${envLabel(from)} to ${env}?`,
                apply: "Copy the rules",
                intro: (
                  <ul className="units">
                    {changes.map((entry, index) => (
                      <li key={index}>
                        <strong>{unitTitleOf(meta.policyUnits, entry.unit)}</strong>{" "}
                        <span className="chip">{entry.before === undefined ? "New here" : "Changes"}</span>{" "}
                        <span className="muted">{summarize(entry.unit, entry.after)}</span>
                      </li>
                    ))}
                  </ul>
                ),
                send,
                done: `Copied ${changes.length} rule${changes.length === 1 ? "" : "s"} from ${envLabel(from)} into ${env}.`,
              });
            });
          }}
        >
          Show what would change…
        </button>
      </div>
      {change && (
        <RuleChangeDialog
          change={change}
          environment={environment}
          units={meta.policyUnits}
          close={() => setChange(null)}
          applied={(said) => {
            setChange(null);
            action.setMessage(said);
            reload();
          }}
        />
      )}
    </Panel>
  );
}
