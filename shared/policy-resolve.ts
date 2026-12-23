/**
 * One API's policy, from the rules of every level that apply to it (api-policy-controls, "Resolve
 * policy rules by level, then by order").
 *
 * The levels, highest first: what the platform forces on the APIs it generates, the environment's
 * global rules, the API's own rules. Within the global level a later rule wins over an earlier one.
 * Rules meet only where they touch the same thing (`policy-effects.ts`); everything else simply
 * applies. An operation's own settings are the API's rules too, and meet the global ones the same way.
 *
 * A pure function of its input, and the only one that combines levels: a save, a promotion's plan, a
 * preview, a screen and the configuration build all read this answer, so none can disagree with what
 * the gateway is given.
 */
import { canBeStricter, EFFECTS, type Atom } from "./policy-effects.ts";
import {
  activeDocument,
  parseOperationUnitKey,
  validateDocument,
  validateUnit,
  type PolicyDocument,
  type PolicyOperation,
  type PolicyUnitKey,
} from "./policy.ts";

/** What an owner may do about a global rule: nothing, tighten it, or use a value of their own. */
export const OWNER_MAY = ["fixed", "stricter", "replace"] as const;
export type OwnerMay = (typeof OWNER_MAY)[number];

/** One global rule as it applies to one API: an administrator's exception is already in `value`. */
export interface GlobalRule {
  id: string;
  unit: string;
  value: unknown;
  ownerMay: OwnerMay;
}

/** Tightening leaves the administrator's requirement intact, so it is allowed until they say otherwise. */
export function defaultOwnerMay(unit: string): OwnerMay {
  return canBeStricter(unit) ? "stricter" : "fixed";
}

/** Where one part of the document came from. `rules` is empty when no global rule had a say in it. */
export interface PolicyPart {
  unit: string;
  label: string;
  rules: string[];
  api: boolean;
  platform: boolean;
}

/** One of the API's own settings that a global rule outranks. It stays stored, and does not apply. */
export interface Overruled {
  /** The API's own unit key: `timeoutMs`, or `operations["getPet"].timeoutMs`. */
  unit: string;
  target: string;
  label: string;
  value: unknown;
  rule: string;
  ruleUnit: string;
  /** `limit`: the rule may be made stricter, and this is not. `fixed`: it may not be changed at all. */
  why: "fixed" | "limit";
}

/** A global rule, or one part of it, that a later global rule or the platform outranks. */
export interface Shadowed {
  rule: string;
  label: string;
  /** The later rule, or `null` for the platform. */
  by: string | null;
}

/** A global rule that cannot run on this API. */
export interface SkippedRule {
  rule: string;
  unit: string;
  reason: string;
}

export interface ResolvedPolicy {
  /** What the gateway is given: nothing disabled in it, nothing overruled in it. */
  document: PolicyDocument;
  parts: PolicyPart[];
  overruled: Overruled[];
  shadowed: Shadowed[];
  skipped: SkippedRule[];
}

export interface PolicyLevels {
  platform?: Record<string, unknown>;
  /** In the administrator's order: a later rule wins over an earlier one. */
  global: GlobalRule[];
  own: Record<string, unknown>;
  kind?: string;
  operations?: PolicyOperation[];
}

/** An atom with where it stands: its unit, who wrote it, and what an owner may do about it. */
interface Placed extends Atom {
  unit: PolicyUnitKey;
  order: number;
  rules: string[];
  api: boolean;
  platform: boolean;
  ownerMay: OwnerMay;
}

const effectsOf = (unit: string) => EFFECTS[unit as PolicyUnitKey];
const known = (unit: string) => Object.hasOwn(EFFECTS, unit);
const meet = (a: string[] | undefined, b: string[] | undefined) => a?.some((name) => b?.includes(name)) ?? false;

/** The same thing in the same unit, or two spellings of one place. */
const sameTarget = (a: Placed, unit: string, b: Atom) => a.unit === unit && a.target === b.target;

/** Two atoms that touch the same thing without being the same setting. */
function collides(a: Placed, unit: string, b: Atom): boolean {
  if (sameTarget(a, unit, b)) return false;
  return meet(a.touches, b.touches) || (a.unit === unit && (effectsOf(unit).overlaps?.(a, b) ?? false));
}

/** Everything about one unit that a lower atom depends on: the issuer a scope belongs to. */
function anchorConflict(placed: Placed[], unit: PolicyUnitKey, atoms: Atom[], target: string): Placed | undefined {
  const anchor = effectsOf(unit).anchor?.(target) ?? target;
  const mine = atoms.find((entry) => entry.target === anchor);
  const held = placed.find((entry) => entry.unit === unit && entry.target === anchor);
  return mine && held && anchor !== target && mine.key !== held.key ? held : undefined;
}

const joinPlaced = (unit: PolicyUnitKey, atoms: Placed[]) =>
  effectsOf(unit).join(atoms.filter((entry) => !entry.implied).sort((a, b) => a.order - b.order));

/** The API's own atoms start after every global one, so a list keeps the administrator's part first. */
const OWN_ORDER = 1_000_000;

/** Resolves the levels without asking whether each global rule can run on this API. */
function combine(levels: PolicyLevels): Omit<ResolvedPolicy, "skipped"> {
  const platform = levels.platform ?? {};
  const own = activeDocument(levels.own);
  const shadowed: Shadowed[] = [];
  const overruled: Overruled[] = [];
  let placed: Placed[] = [];

  for (const [unit, value] of Object.entries(platform)) {
    for (const entry of effectsOf(unit).split(value)) {
      placed.push({ ...entry, unit: unit as PolicyUnitKey, order: -1, rules: [], api: false, platform: true, ownerMay: "fixed" });
    }
  }

  // Last to first: what is already placed is what a rule loses to.
  for (const [index, rule] of [...levels.global.entries()].reverse()) {
    const unit = rule.unit as PolicyUnitKey;
    const effects = effectsOf(unit);
    const atoms = effects.split(rule.value);
    const above = [...placed];
    const lost = new Map<string, Placed>();
    atoms.forEach((entry, position) => {
      const shadow = (by: Placed) => {
        lost.set(entry.target, by);
        shadowed.push({ rule: rule.id, label: entry.label, by: by.rules[0] ?? null });
      };
      const forced = platform[unit] !== undefined ? above.find((held) => held.unit === unit) : undefined;
      const anchor =
        forced ?? lost.get(effects.anchor?.(entry.target) ?? "\n") ?? anchorConflict(above, unit, atoms, entry.target);
      if (anchor) return shadow(anchor);
      const held = above.find((other) => sameTarget(other, unit, entry));
      const merged = held && effects.merge?.(entry, held);
      if (held && merged) {
        placed = placed.map((other) =>
          other === held
            ? {
                ...held,
                ...merged,
                order: index * 1000 + position,
                rules: [rule.id, ...held.rules],
                // One header carries both now, so an owner may replace it only where both rules say so.
                ownerMay: held.ownerMay === rule.ownerMay ? rule.ownerMay : "fixed",
              }
            : other,
        );
        return;
      }
      // Said twice is said once, unless the two differ in what an owner may do about it: the later decides.
      if (held) return held.key === entry.key && held.ownerMay === rule.ownerMay ? undefined : shadow(held);
      const other = entry.yields ? undefined : above.find((candidate) => collides(candidate, unit, entry));
      if (other) return shadow(other);
      placed.push({
        ...entry, unit, order: index * 1000 + position, rules: [rule.id], api: false, platform: false, ownerMay: rule.ownerMay,
      });
    });
  }
  // What the global rules mean where they say nothing. After all of them, so that one rule's silence
  // never outranks what another says.
  for (const unit of new Set(placed.filter((entry) => !entry.platform).map((entry) => entry.unit))) {
    const atoms = placed.filter((entry) => entry.unit === unit);
    for (const entry of effectsOf(unit).implies?.(atoms) ?? []) {
      if (!atoms.some((held) => held.target === entry.target)) placed.push({ ...atoms[0]!, touches: [], reads: [], hides: [], keeps: [], ...entry });
    }
  }
  const global = [...placed];

  /** Places one of the API's own values over `base`, which is what the levels above it hold. */
  const placeOwn = (key: string, unit: PolicyUnitKey, value: unknown, base: Placed[]): Placed[] => {
    const effects = effectsOf(unit);
    const atoms = effects.split(value);
    let out = base;
    // An anchor that loses takes what hangs on it along: a scope without its issuer checks nothing.
    const lost = new Map<string, Placed>();
    if (effects.whole) out = out.filter((entry) => entry.unit !== unit || entry.ownerMay !== "replace");
    atoms.forEach((entry, position) => {
      const mine: Placed = {
        ...entry, unit, order: OWN_ORDER + position, rules: [], api: true, platform: false, ownerMay: "fixed",
      };
      const loses = (to: Placed, why: Overruled["why"]) => {
        if (why === "fixed") lost.set(entry.target, to);
        overruled.push({
          unit: key, target: entry.target, label: entry.label, value: entry.value, rule: to.rules[0]!, ruleUnit: to.unit, why,
        });
      };
      const gave = lost.get(effects.anchor?.(entry.target) ?? "\n");
      if (gave) return loses(gave, "fixed");
      const above = out.filter((other) => !other.api || other.rules.length > 0);
      const anchor = anchorConflict(above, unit, atoms, entry.target);
      const others = [
        ...(anchor ? [anchor] : []),
        ...above.filter(
          (other) => collides(other, unit, entry) || meet(other.hides, entry.reads) || meet(other.keeps, entry.touches),
        ),
      ];
      const fixed = others.find((other) => other.ownerMay !== "replace");
      if (fixed) return fixed.platform ? undefined : loses(fixed, "fixed");
      const held = above.find((other) => sameTarget(other, unit, entry));
      if (held && held.key !== entry.key && held.ownerMay !== "replace") {
        const merged = effects.merge?.(held, entry);
        const tightened =
          !merged && held.ownerMay === "stricter" ? (effects.tighten?.(entry.target, held.value, entry.value) ?? null) : null;
        if (!merged && tightened === null) return loses(held, "fixed");
        const next = merged ?? remake(unit, entry, tightened);
        if (!merged && next.key !== entry.key) loses(held, "limit");
        if (next.key === held.key) return;
        out = out.map((other) => (other === held ? { ...held, ...next, implied: undefined, api: true } : other));
        return;
      }
      if (held && held.key === entry.key && held.ownerMay !== "replace") return;
      // Nothing above objects: what an owner may replace makes way, with the parts that hung on it.
      const gone = new Set([...others, ...(held ? [held] : [])]);
      out = out.filter(
        (other) => !gone.has(other) && !(anchor && other.unit === unit && effects.anchor?.(other.target) === anchor.target),
      );
      out = [...out, mine];
    });
    // The rule this value was to replace stays when the value itself cannot stand.
    return effects.whole && lost.size > 0 && !out.some((entry) => entry.unit === unit) ? base : out;
  };

  const document: Record<string, unknown> = {};
  const parts: PolicyPart[] = [];
  const scoped: Array<[key: string, operation: { operationId: string; unit: string }, value: unknown]> = [];
  for (const [key, value] of Object.entries(own)) {
    // An undefined value is no unit: a key the caller set to nothing is absent, not a unit with no value.
    if (value === undefined || platform[key] !== undefined) continue;
    const operation = parseOperationUnitKey(key);
    const unit = operation?.unit ?? key;
    if (!readable(unit, value)) document[key] = value;
    else if (operation) scoped.push([key, operation, value]);
    else placed = placeOwn(key, key as PolicyUnitKey, value, placed);
  }

  const note = (key: string, atoms: Placed[]) => {
    for (const { label, rules, api, platform: forced } of atoms) parts.push({ unit: key, label, rules, api, platform: forced });
  };
  for (const unit of Object.keys(EFFECTS) as PolicyUnitKey[]) {
    const atoms = placed.filter((entry) => entry.unit === unit && !entry.implied);
    if (atoms.length === 0) continue;
    document[unit] = verbatim(levels, own, unit, atoms) ?? joinPlaced(unit, atoms);
    note(unit, atoms);
  }
  for (const [key, operation, value] of scoped) {
    const unit = operation.unit as PolicyUnitKey;
    // The gateway enforces an operation's limit beside the route's, so neither can loosen the other.
    if (unit === "rateLimit" || unit === "quota") {
      document[key] = value;
      parts.push({ unit: key, label: effectsOf(unit).split(value)[0]!.label, rules: [], api: true, platform: false });
      continue;
    }
    const base = global.filter((entry) => entry.unit !== unit || !entry.target.startsWith("always."));
    const atoms = placeOwn(key, unit, value, base).filter((entry) => entry.unit === unit && !entry.implied);
    if (atoms.length === 0) continue;
    const untouched = atoms.every((entry) => entry.api && entry.rules.length === 0) && atoms.length === effectsOf(unit).split(value).length;
    document[key] = untouched ? value : joinPlaced(unit, atoms);
    note(key, atoms);
  }
  return { document: document as PolicyDocument, parts, overruled, shadowed };
}

/**
 * Whether a stored value has the shape its unit is split by. One that has not is passed through as it
 * is, for the gateway to refuse that one route: a save refuses it, so only an old row can hold one.
 */
function readable(unit: string, value: unknown): boolean {
  if (!known(unit)) return false;
  try {
    return effectsOf(unit).split(value).length > 0 || Object.keys(value as object).length === 0;
  } catch {
    return false;
  }
}

/** The atom a tightened value makes: split again, so its key and what it hides follow the new value. */
function remake(unit: PolicyUnitKey, own: Atom, value: unknown): Atom {
  const probe = effectsOf(unit);
  if (own.target === "") return probe.split(value)[0]!;
  const again = probe.split(probe.join([{ ...own, value }])).find((entry) => entry.target === own.target);
  return again ?? { ...own, value, key: JSON.stringify(value) };
}

/**
 * The value as somebody wrote it, when one rule wrote the whole unit. A document that combines nothing
 * is then the one that was stored, so introducing the levels moved no digest that had no reason to move.
 */
function verbatim(levels: PolicyLevels, own: Record<string, unknown>, unit: PolicyUnitKey, atoms: Placed[]): unknown {
  const [first] = atoms;
  if (!atoms.every((entry) => entry.api === first!.api && entry.platform === first!.platform && entry.rules.join() === first!.rules.join())) {
    return undefined;
  }
  const value = first!.platform
    ? levels.platform?.[unit]
    : first!.api
      ? first!.rules.length === 0 ? own[unit] : undefined
      : first!.rules.length === 1 ? levels.global.find((rule) => rule.id === first!.rules[0])?.value : undefined;
  if (value === undefined) return undefined;
  const written = effectsOf(unit).split(value);
  return written.length === atoms.length && written.every((entry) => atoms.some((held) => held.target === entry.target && held.key === entry.key))
    ? value
    : undefined;
}

/**
 * The policy one API runs. A global rule that cannot run on it — a SOAP fault format on a REST API, a
 * limit counted per subscription on an API that asks for no key — is left out and named in `skipped`,
 * because a document with it in would be refused by the gateway and take the whole API down.
 *
 * Whether a caller may *bring about* a skip is not decided here: `newlySkipped` in the control plane
 * refuses an owner's save that would switch a global rule off this way.
 */
export function resolvePolicy(asked: PolicyLevels): ResolvedPolicy {
  // A rule is checked when it is saved, so only a row from elsewhere is unreadable. It costs that rule
  // and not the environment, whose every route is built from this list.
  const unreadable = asked.global.filter((rule) => !readable(rule.unit, rule.value));
  const levels = unreadable.length === 0 ? asked : { ...asked, global: asked.global.filter((rule) => !unreadable.includes(rule)) };
  const result = resolveReadable(levels);
  if (unreadable.length === 0) return result;
  const lost = unreadable.map((rule) => ({ rule: rule.id, unit: rule.unit, reason: `${rule.unit}: the stored value cannot be read` }));
  return { ...result, skipped: [...result.skipped, ...lost] };
}

function resolveReadable(levels: PolicyLevels): ResolvedPolicy {
  const options = { kind: levels.kind, operations: levels.operations, resolved: true };
  const problems = (document: Record<string, unknown>) => validateDocument(document, options);
  const all = combine(levels);
  if (levels.global.length === 0 || problems(all.document).length === 0) return { ...all, skipped: [] };

  // Something does not fit. Rules are taken in one at a time, and one that brings a problem of its own
  // is left out. Again while that makes progress, since a limit fits once the key rule after it is in.
  const taken = new Set<string>();
  const reasons = new Map<string, string>();
  let result = combine({ ...levels, global: [] });
  let standing = new Set(problems(result.document));
  for (let moved = true; moved; ) {
    moved = false;
    for (const rule of levels.global) {
      if (taken.has(rule.id)) continue;
      const attempt = combine({ ...levels, global: levels.global.filter((entry) => taken.has(entry.id) || entry === rule) });
      const found = problems(attempt.document);
      const fresh = found.filter((problem) => !standing.has(problem));
      if (fresh.length > 0) {
        reasons.set(rule.id, fresh[0]!);
        continue;
      }
      taken.add(rule.id);
      result = attempt;
      standing = new Set(found);
      moved = true;
    }
  }
  return {
    ...result,
    skipped: levels.global
      .filter((rule) => !taken.has(rule.id))
      .map((rule) => ({ rule: rule.id, unit: rule.unit, reason: reasons.get(rule.id)! })),
  };
}

/** Whether two values of one unit do the same thing, however each is written. */
export function sameEffect(unit: string, a: unknown, b: unknown): boolean {
  const base = parseOperationUnitKey(unit)?.unit ?? unit;
  if (!known(base)) return JSON.stringify(a) === JSON.stringify(b);
  const [first, second] = [effectsOf(base).split(a), effectsOf(base).split(b)];
  return first.length === second.length && first.every((entry) => second.some((other) => other.target === entry.target && other.key === entry.key));
}

/** The API's own units without those a global rule already says word for word, so nothing is stored twice. */
export function withoutRepeats(own: Record<string, unknown>, global: GlobalRule[]): Record<string, unknown> {
  const off = Array.isArray(own.disabled) ? (own.disabled as string[]) : [];
  return Object.fromEntries(
    Object.entries(own).filter(
      ([unit, value]) =>
        // A value that is not one of the unit's is kept, for the check that refuses it to find.
        off.includes(unit) ||
        !global.some((rule) => rule.unit === unit && validateUnit(unit, value).length === 0 && sameEffect(unit, rule.value, value)),
    ),
  );
}
