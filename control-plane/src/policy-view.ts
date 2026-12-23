import { activeDocument, disabledUnits, isConsumerUnit, lintDocument } from "../../shared/policy.ts";
import type { Overruled, OwnerMay, PolicyPart, ResolvedPolicy, SkippedRule } from "../../shared/policy-resolve.ts";
import { platformUnitsFor } from "../../shared/kafka-proxy.ts";
import type { DB } from "./db.ts";
import { displayNames } from "./principals.ts";
import { exceptionsOf, resolveApi, storedRules, withExceptions, type ApiIdentity } from "./globals.ts";

/**
 * One API's policy as a screen shows it: the document that runs, and for each part of it the rule or
 * the owner it came from (api-policy-controls, "Show where each part of an API's policy comes from").
 * The question it answers is "why is this API rate limited", asked on the API's own page.
 */
export interface AppliedRule {
  id: string;
  unit: string;
  /** The value here: an exception's own, where the rule has one for this API. */
  value: unknown;
  ownerMay: OwnerMay;
  /**
   * `applies`; `off`, by an exception; `skipped`, because it cannot run on this API; `covered`, when a
   * higher or later rule, or the owner where they may replace it, decides everything it would have.
   */
  state: "applies" | "off" | "skipped" | "covered";
  exception: { kind: "off" | "value"; reason: string; createdBy: string; createdAt: string; globalValue: unknown } | null;
  reason: string | null;
}

export interface PolicyView {
  document: Record<string, unknown>;
  disabled: string[];
  own: Record<string, unknown>;
  rules: AppliedRule[];
  parts: PolicyPart[];
  overruled: Overruled[];
  skipped: SkippedRule[];
  /** The units the platform sets on this API, which nobody edits. */
  platform: Record<string, unknown>;
  warnings: string[];
  redacted?: true;
}

export function policyView(db: DB, api: ApiIdentity & { id: string }, environment: string, own: Record<string, unknown>): PolicyView {
  const stored = storedRules(db, environment).filter((rule) => rule.enabled);
  const exceptions = exceptionsOf(db, api.id, environment);
  const rules = withExceptions(stored, exceptions);
  const policy: ResolvedPolicy = resolveApi(db, api, environment, { own, rules });
  const names = displayNames(db, exceptions.map((entry) => entry.createdBy));
  const platform = platformUnitsFor(api) ?? {};
  const mine = Object.fromEntries(Object.entries(own).filter(([unit]) => platform[unit] === undefined));
  return {
    document: policy.document as Record<string, unknown>,
    // "Off" and "never configured" look the same in the document and are not the same fact.
    disabled: disabledUnits(mine).filter((unit) => mine[unit] !== undefined),
    own: mine,
    rules: stored.map((rule) => {
      const exception = exceptions.find((entry) => entry.rule === rule.id);
      const skipped = policy.skipped.find((entry) => entry.rule === rule.id);
      return {
        id: rule.id,
        unit: rule.unit,
        value: exception?.kind === "value" ? exception.value : rule.value,
        ownerMay: rule.ownerMay,
        state:
          exception?.kind === "off"
            ? ("off" as const)
            : skipped
              ? ("skipped" as const)
              : policy.parts.some((part) => part.rules.includes(rule.id))
                ? ("applies" as const)
                : ("covered" as const),
        exception: exception
          ? {
              kind: exception.kind,
              reason: exception.reason,
              createdBy: names.get(exception.createdBy) ?? exception.createdBy,
              createdAt: exception.createdAt,
              globalValue: rule.value,
            }
          : null,
        reason: skipped?.reason ?? null,
      };
    }),
    parts: policy.parts,
    overruled: policy.overruled,
    skipped: policy.skipped,
    platform,
    warnings: lintDocument(activeDocument(policy.document as Record<string, unknown>), { environment }),
  };
}

/**
 * What anybody may read of it. The subscribe wizard, the listing and the subscription page all ask
 * what calling this API takes, but only its owner may see how it is wired: the rest of the document
 * names credentials, certificates, header rules and upstream behaviour (api-edit-properties, "A
 * per-environment detail is hidden from a non-owner").
 */
export function consumerView(view: PolicyView): PolicyView {
  const only = (units: Record<string, unknown>) => Object.fromEntries(Object.entries(units).filter(([unit]) => isConsumerUnit(unit)));
  return {
    document: only(view.document),
    disabled: view.disabled.filter(isConsumerUnit),
    own: only(view.own),
    // Without the reasons: an administrator wrote those to the owner.
    rules: view.rules.filter((rule) => isConsumerUnit(rule.unit)).map((rule) => ({ ...rule, exception: null, reason: null })),
    parts: view.parts.filter((part) => isConsumerUnit(part.unit)),
    overruled: [],
    skipped: [],
    platform: only(view.platform),
    warnings: [],
    redacted: true,
  };
}
