import {
  activeDocument,
  parseAppCredentialRef,
  validateDocument,
  validateUnit,
  type PolicyOperation,
} from "../../shared/policy.ts";
import type { GlobalRule, Overruled, ResolvedPolicy, SkippedRule } from "../../shared/policy-resolve.ts";
import { isPlatformRef, platformUnitsFor } from "../../shared/kafka-proxy.ts";
import { badRequest, conflict, forbidden, type App, type HttpError } from "./router.ts";
import { nginxErrors } from "./nginx.ts";
import { credentialRefsIn } from "./credentials.ts";
import { globalRulesFor, resolveApi, unitTitle, type ApiIdentity } from "./globals.ts";

/**
 * The one place that decides whether an API's own policy may be written.
 *
 * Every path that changes what an API stores about itself calls `authorizePolicy`: a publish, a
 * configure, a promotion, the per-unit writer and its deletion, a copy between stages and the release
 * planner. The config renderer checks the same thing it can check without an actor — which application
 * a credential belongs to — with `foreignCredentialRefs`.
 *
 * What the API stores is judged against what the environment's global rules leave open:
 *
 *  - a setting a global rule outranks is refused, and the refusal names the rule and the field. It
 *    would otherwise be saved and never run;
 *  - a write may not switch a global rule off by making it impossible to run on the API;
 *  - `disabled` names the API's own units. A global rule is switched off by an administrator's exception;
 *  - a `platform:` reference is written only by the platform (`namesPlatformRef`);
 *  - a route names only its own application's credentials (review 2026-12-11 §P1);
 *  - the document the gateway will be given validates.
 *
 * Only what the write moves is judged by the first three. A setting that was overruled before — a rule
 * was added after it, or a promotion carried it — must not stop its owner from changing a timeout.
 */

export interface PolicyActor {
  isAdmin: boolean;
}

export interface PolicyChange {
  api: ApiIdentity;
  /** The application that owns the API — the only one whose credentials its policy may name. */
  ownerApplicationId: string;
  environment: string;
  gateways: string[];
  operations: PolicyOperation[];
  /** The units this write leaves the API with. */
  own: Record<string, unknown>;
  /** The units it has now, or `null` for an API this environment has not seen. */
  before: Record<string, unknown> | null;
  /**
   * The units a promotion carries, which nobody typed here. One that a rule of this stage outranks is
   * stored and listed for whoever confirms the promotion, not refused (api-versioning-and-stage).
   */
  carried?: Record<string, unknown>;
}

/**
 * A refusal names the status to answer with: 403 for who may change what, 409 where an administrator
 * has another way to do it, 400 for what is invalid.
 */
export interface PolicyRefusal {
  status: 400 | 403 | 409;
  detail: string;
}

/** The refusal as the error a route answers with. */
export function refused({ status, detail }: PolicyRefusal): HttpError {
  return status === 403 ? forbidden(detail) : status === 409 ? conflict(detail) : badRequest(detail);
}

const spell = (value: unknown) => {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return text.length > 80 ? `${text.slice(0, 77)}…` : text;
};

/** The settings in `after` that a global rule outranks and that were not outranked, as they are, before. */
function newlyOverruled(after: ResolvedPolicy, before: ResolvedPolicy | null): Overruled[] {
  const key = (entry: Overruled) => JSON.stringify([entry.unit, entry.target, entry.value]);
  const known = new Set(before?.overruled.map(key));
  return after.overruled.filter((entry) => !known.has(key(entry)));
}

/**
 * The global rules an API's own units keep from running on it. A rule that cannot run on this kind of
 * API whatever its owner writes is no owner's doing, so it is not one of them.
 */
export function newlySkipped(after: ResolvedPolicy, ...allowed: ResolvedPolicy[]): SkippedRule[] {
  return after.skipped.filter((entry) => !allowed.some((other) => other.skipped.some((known) => known.rule === entry.rule)));
}

/** One sentence per overruled setting: which, by what, and what the reader can do about it. */
function overruledRefusal(environment: string, entry: Overruled, isAdmin: boolean): string {
  const rule = `the global rule “${unitTitle(entry.ruleUnit)}” of ${environment.toUpperCase()}`;
  const what = entry.label && entry.label !== entry.unit ? `${entry.unit}: ${entry.label}` : entry.unit;
  return (
    `${what}: ${rule} ${entry.why === "limit" ? `allows only a stricter value than its own here, not ${spell(entry.value)}` : "already decides this"}. ` +
    (isAdmin ? "Add an exception for this API to the rule, or change the rule on Global policy" : "Only an administrator can make an exception for this API")
  );
}

/**
 * The first refusal for a write, or `null` when the write may stand. An administrator is held to the
 * same rules as an owner, because a value stored under a rule that outranks it does nothing for them
 * either: what they have and an owner has not is the exception, and the refusal points at it.
 */
export function authorizePolicy(app: App, actor: PolicyActor, change: PolicyChange): PolicyRefusal | null {
  const { db } = app;
  const { api, environment, operations } = change;
  const platform = platformUnitsFor(api) ?? {};
  const own = Object.fromEntries(Object.entries(change.own).filter(([unit, value]) => value !== undefined && platform[unit] === undefined));
  const refuse = (status: PolicyRefusal["status"], detail: string): PolicyRefusal => ({ status, detail });
  const theirs = actor.isAdmin ? 409 : 403;

  for (const [unit, value] of Object.entries(own)) {
    if (namesPlatformRef(value)) {
      return refuse(
        403,
        `${unit}: a "platform:" reference is the portal's own credential and only the portal ` +
          "writes one, on the APIs it generates",
      );
    }
  }
  // Each value as it is stored: one that a rule outranks is not in the document checked below, and it
  // has to be valid on the day the rule goes.
  const invalid = Object.entries(own).flatMap(([unit, value]) => validateUnit(unit, value));
  if (invalid.length > 0) return refuse(400, invalid.join("; "));

  const [foreign] = foreignCredentialRefs(own, change.ownerApplicationId);
  if (foreign) {
    return refuse(
      400,
      `${foreign.unit}: ${foreign.ref} is another application's credential. A route may name ` +
        "only its own application's credentials",
    );
  }
  const unknown = unknownIntegrationRefs(app, own, change.before ?? {});
  if (unknown.length > 0) return refuse(400, unknown.join("; "));

  const rules = globalRulesFor(db, api.id, environment);
  const resolve = (units: Record<string, unknown>) => resolveApi(db, api, environment, { own: units, rules, operations });
  const after = resolve(own);
  const before = change.before ? resolve(change.before) : null;

  const switchedOff = (units: Record<string, unknown>) => (Array.isArray(units.disabled) ? (units.disabled as string[]) : []);
  const named = switchedOff(own).filter(
    (unit) => own[unit] === undefined && rules.some((rule) => rule.unit === unit) && !switchedOff(change.before ?? {}).includes(unit),
  );
  if (named.length > 0) {
    return refuse(
      theirs,
      `disabled: ${named.join(", ")} is a global rule of ${environment.toUpperCase()}, and this list switches off ` +
        "only the API's own policies. An administrator switches a global rule off for one API with an exception",
    );
  }
  const [overruled] = newlyOverruled(after, change.carried ? resolve(change.carried) : before);
  if (overruled) return refuse(theirs, overruledRefusal(environment, overruled, actor.isAdmin));

  const [skipped] = newlySkipped(after, resolve({}), ...(before ? [before] : []));
  if (skipped) {
    return refuse(
      theirs,
      `the global rule “${unitTitle(skipped.unit)}” of ${environment.toUpperCase()} could no longer run on this API: ${skipped.reason}`,
    );
  }

  const errors = validateDocument(after.document as Record<string, unknown>, { kind: api.kind, operations, resolved: true });
  if (!errors.length) errors.push(...nginxErrors(app.config, environment, change.gateways, api.kind, after.document));
  return errors.length > 0 ? refuse(400, errors.join("; ")) : null;
}

/** Why a value may not be a global rule's or an exception's, or nothing when it may. */
export function globalValueErrors(app: App, rule: Pick<GlobalRule, "unit" | "value">, exceptionFor?: string): string[] {
  const errors = validateUnit(rule.unit, rule.value);
  if (errors.length > 0) return errors;
  if (namesPlatformRef(rule.value)) {
    return [`${rule.unit}: a "platform:" reference is the portal's own credential and only the portal writes one`];
  }
  // The environment's rules reach every application's APIs, and an application's credential only its own.
  for (const ref of credentialRefsIn(rule.value)) {
    const parsed = parseAppCredentialRef(ref);
    if (parsed && parsed.applicationId !== exceptionFor) {
      return [
        exceptionFor === undefined
          ? `${rule.unit}: ${ref} belongs to one application. A global rule names a credential from the integrations file`
          : `${rule.unit}: ${ref} is another application's credential`,
      ];
    }
  }
  return unknownIntegrationRefs(app, { [rule.unit]: rule.value }, {});
}

/**
 * Each issuer and token provider this write names that the integrations file does not have. Both are an
 * administrator's entries (app-credentials), so a name that is not there now is a typing error or a
 * missing entry, and the route would answer every request with 503 (review 2026-12-23, references).
 *
 * Only what the write moves is judged. An entry removed from the file later is reported on the fleet;
 * it must not stop an owner from changing a timeout.
 */
function unknownIntegrationRefs(app: App, own: Record<string, unknown>, served: Record<string, unknown>): string[] {
  const { issuers, tokenProviders } = app.config.integrations;
  const known = (map: object | undefined, ref: string) => map !== undefined && Object.prototype.hasOwnProperty.call(map, ref);
  const out: string[] = [];
  const visit = (unit: string, value: unknown): void => {
    if (!value || typeof value !== "object") return;
    for (const [name, entry] of Object.entries(value)) {
      if (typeof entry !== "string") visit(unit, entry);
      else if (name === "issuerRef" && !known(issuers, entry))
        out.push(`${unit}.issuerRef: there is no token issuer "${entry}" in the integrations file`);
      else if (name === "tokenProviderRef" && !known(tokenProviders, entry))
        out.push(`${unit}.tokenProviderRef: there is no token provider "${entry}" in the integrations file`);
    }
  };
  for (const [unit, value] of Object.entries(activeDocument(own))) {
    if (JSON.stringify(served[unit]) !== JSON.stringify(value)) visit(unit, value);
  }
  return out;
}

/**
 * Each `app:` reference in a document that names a credential some other application owns. The
 * document is taken as the gateway would read it: a disabled unit is not served, so it is not checked.
 */
export function foreignCredentialRefs(
  doc: Record<string, unknown>,
  ownerApplicationId: string,
): Array<{ unit: string; ref: string }> {
  const out: Array<{ unit: string; ref: string }> = [];
  const served = activeDocument(doc);
  for (const [unit, value] of Object.entries(served)) {
    for (const ref of credentialRefsIn(value)) {
      const parsed = parseAppCredentialRef(ref);
      if (parsed && parsed.applicationId !== ownerApplicationId) out.push({ unit, ref });
    }
  }
  return out;
}

/**
 * Whether a unit value names a `platform:` reference in any of its reference fields — every `…Ref` key
 * the vocabulary has. The keys rather than any string, so a header whose value happens to start
 * `platform:` is not a reference and is not refused. Re-exported by `operations.ts`, which callers use.
 */
export function namesPlatformRef(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(namesPlatformRef);
  if (!value || typeof value !== "object") return false;
  return Object.entries(value as Record<string, unknown>).some(([name, entry]) =>
    name.endsWith("Ref") && typeof entry === "string" ? isPlatformRef(entry) : namesPlatformRef(entry),
  );
}
