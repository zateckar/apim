/**
 * What each policy unit *does*, in a form two rules can be compared by (api-policy-controls, "Compare
 * policy rules by their effect").
 *
 * Global rules and an API's own rules can touch the same thing under different spellings, or from
 * different units: `X-User` and `x-user` are one header, and a `backendAuth` that writes `X-User` meets
 * a `headers.request` that removes it. Comparing whole units as text saw neither, and refused two rules
 * that had nothing to do with each other. So a unit is split into **atoms**, one per thing it touches,
 * and rules meet only where their atoms do.
 *
 * `EFFECTS` has an entry for every unit in the registry — the type says so — so a unit cannot be added
 * without somebody deciding what it touches.
 */
import { canonicalJson } from "./canonical.ts";
import { ipv4ToInt } from "./net.ts";
import type {
  BackendAuthUnit,
  BasicAuthUnit,
  HeaderRulesUnit,
  IntrospectionAuthUnit,
  IpAllowUnit,
  JwtAuthUnit,
  MtlsAuthUnit,
  PolicyUnitKey,
  RewriteUnit,
  SubscriptionKeyUnit,
  TransformUnit,
  ValidateUnit,
} from "./policy.ts";
import { referencedHeadersDeep, referencedQueriesDeep } from "./template.ts";

/** One thing a rule does, to one target. */
export interface Atom {
  /** What it touches, within its unit. Two atoms of one unit with the same target meet. */
  target: string;
  /** The same, for a person: `header X-User`. */
  label: string;
  value: unknown;
  /** The normal form two values are compared by. Equal keys are the same rule however it is spelled. */
  key: string;
  /** What it writes, in names every unit shares, so that units of different types can meet. */
  touches?: string[];
  /** The caller's headers and query parameters its templates read. */
  reads?: string[];
  /** What it takes away from the request. A lower rule's template may not read it back in. */
  hides?: string[];
  /** What it promises to pass on. A lower rule may not write or remove it. */
  keeps?: string[];
  /**
   * The gateway writes it before every other unit that touches the same name, so a later global rule's
   * value lands over it and both can stand. Without this, one header rule would switch off all of CORS.
   * Between global rules only: a preflight is answered before header rules run, so an owner's CORS
   * beside a global rule for one of its headers would answer it with another value than the rule's.
   */
  yields?: true;
  /** Not written in the rule, but what the rule means where it says nothing. */
  implied?: true;
}

export interface UnitEffects {
  /** Given the unit's own value: each entry below names its type, and `EFFECTS` is what pairs them. */
  split(value: unknown): Atom[];
  join(atoms: Atom[]): unknown;
  /** The stricter of two values for one target, or `null` when no request could satisfy both. */
  tighten?(target: string, held: unknown, own: unknown): unknown;
  /** Both apply: two appends to one header. `null` when only one of them can. */
  merge?(first: Atom, second: Atom): Atom | null;
  /** What a global rule of this unit stands for where it says nothing — see `Atom.implied`. */
  implies?(atoms: Atom[]): Atom[];
  /** The target that decides whether this one means anything: a scope belongs to its issuer. */
  anchor?(target: string): string | undefined;
  /** Different targets that still meet: a JSON Pointer and its parent. */
  overlaps?(a: Atom, b: Atom): boolean;
  /** Replaced whole where an owner may replace it: half a token check is not one anybody wrote. */
  whole?: true;
}

// ------------------------------------------------------------------------------ normal form

/** Fields whose absence means `true`; everywhere else in the vocabulary absence means "no" or "none". */
const DEFAULT_TRUE = new Set(["idempotentOnly", "stripBasePath", "copyUnmatchedParams"]);
/** Fields whose absence means a number the gateway fills in. */
const DEFAULT_NUMBER: Record<string, number> = { halfOpenProbes: 1, retryAfterSec: 1, maxBytesPerConnection: 0 };

/** A value with its defaults taken out and its unordered lists sorted, so equal effects compare equal. */
function normal(value: unknown): unknown {
  if (Array.isArray(value)) {
    const items = value.map(normal);
    return items.every((item) => typeof item !== "object") ? [...new Set(items)].sort() : items;
  }
  if (!value || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [name, entry] of Object.entries(value)) {
    if (entry === undefined || entry === null) continue;
    if (Array.isArray(entry) && entry.length === 0) continue;
    if (entry === DEFAULT_TRUE.has(name)) continue;
    if (DEFAULT_NUMBER[name] !== undefined && entry === DEFAULT_NUMBER[name]) continue;
    out[name] = normal(entry);
  }
  return out;
}

export const keyOf = (value: unknown): string => canonicalJson(normal(value) ?? null);

function atom(target: string, label: string, value: unknown, more: Partial<Atom> = {}): Atom {
  const reads = [
    ...referencedHeadersDeep(value).map((name) => `request header ${name}`),
    ...referencedQueriesDeep(value).map((name) => `query ${name}`),
  ];
  return { target, label, value, key: keyOf(value), ...(reads.length > 0 ? { reads } : {}), ...more };
}

const lower = (name: string) => name.toLowerCase();
const strings = (value: unknown): string[] => (Array.isArray(value) ? (value as string[]) : []);
const defined = <T extends Record<string, unknown>>(value: T): T =>
  Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined)) as T;

/** Entries by target, the shape every `join` below starts from. */
const byTarget = (atoms: Atom[]) => new Map(atoms.map((entry) => [entry.target, entry.value]));

/** The members both lists allow, or `null` when there are none. */
function intersect(a: string[], b: string[]): string[] | null {
  const both = a.filter((item) => b.includes(item));
  return both.length > 0 ? both : null;
}

// -------------------------------------------------------------------------- whole-value units

/** A unit that is one decision: two rules of it always meet. */
function single<V>(label: string, more?: (value: V) => Partial<Atom>, tighten?: UnitEffects["tighten"]): UnitEffects {
  return {
    split: (value: V) => [atom("", label, value, more?.(value))],
    join: (atoms) => atoms[0]!.value,
    ...(tighten ? { tighten } : {}),
  };
}

const AUTHORIZATION = "authorization";

type Reader = "key" | "basic" | "jwt" | "introspection";
const READERS: Reader[] = ["key", "basic", "jwt", "introspection"];

/**
 * An authentication unit's header, which is stripped unless forwarded. One header holds one credential,
 * so two units that read it meet, except a token check and introspection: they ask two questions about
 * one token, the gateway asks both, and dropping either would admit callers nobody meant to admit.
 */
function credential(reader: Reader, header: string, forwarded: boolean | undefined, bearer = true): Partial<Atom> {
  const name = `request header ${lower(header)}`;
  const token = (one: Reader) => one === "jwt" || one === "introspection";
  const rivals = READERS.filter((other) => other !== reader && !(token(reader) && token(other)));
  const touches = rivals.map((other) => `credential ${lower(header)} ${[reader, other].sort().join(" ")}`);
  // Introspection reads a Bearer token, so a token under another scheme is another credential.
  if (reader === "introspection" || (reader === "jwt" && !bearer)) touches.push(`credential ${lower(header)} scheme`);
  return { touches, ...(forwarded ? { keeps: [name] } : { hides: [name] }) };
}

function subscriptionKeyEffects(value: SubscriptionKeyUnit): Partial<Atom> {
  // A header name is one name in any case; a query parameter's is not.
  const key = keyOf(value.in === "header" ? { ...value, name: lower(value.name) } : value);
  if (value.in === "header") return { key, ...credential("key", value.name, value.forwardCredentials) };
  const name = `query ${value.name}`;
  return { key, ...(value.forwardCredentials ? { keeps: [name] } : { hides: [name] }) };
}

function backendAuthEffects(value: BackendAuthUnit): Partial<Atom> {
  switch (value.type) {
    case "none":
    case "mtls":
      return {};
    case "api-key":
      return value.in === "header"
        ? { key: keyOf({ ...value, name: lower(value.name) }), touches: [`request header ${lower(value.name)}`] }
        : { touches: [`query ${value.name}`] };
    case "hmac-sa-key-lite":
      return { touches: [`request header ${AUTHORIZATION}`, `request header ${lower(value.dateHeader ?? "x-sa-date")}`] };
    default:
      return { touches: [`request header ${AUTHORIZATION}`] };
  }
}

const CORS_HEADERS = ["allow-origin", "allow-credentials", "expose-headers", "allow-methods", "allow-headers", "max-age"].map(
  (name) => `response header access-control-${name}`,
);

// -------------------------------------------------------------------------------- token checks

const scopeAtoms = (scopes: unknown): Atom[] =>
  strings(scopes).map((scope) => atom(`scope ${scope}`, `required scope ${scope}`, scope));

const tokenAnchor = (target: string) => (target === "issuer" ? undefined : "issuer");

/** The numbers a token check tightens downwards, and the one flag it tightens to "no". */
function tightenToken(target: string, held: unknown, own: unknown): unknown {
  if (target === "audience") return held === null ? null : intersect(held as string[], own as string[]);
  if (target === "forwardCredentials") return held === true && own === true;
  if (target === "clockSkewSec" || target === "cacheTtlSec") return Math.min(held as number, own as number);
  return null;
}

const impliedAtom = (target: string, label: string, value: unknown): Atom => ({ ...atom(target, label, value), implied: true });

const jwt: UnitEffects = {
  whole: true,
  anchor: tokenAnchor,
  split(value: JwtAuthUnit) {
    const header = value.headerName ?? "Authorization";
    const issuer = defined({ issuerRef: value.issuerRef, headerName: value.headerName, scheme: value.scheme });
    const atoms = [
      atom("issuer", "token issuer", issuer, {
        key: keyOf({ issuerRef: value.issuerRef, headerName: lower(header), scheme: lower(value.scheme ?? "Bearer") }),
        ...credential("jwt", header, value.forwardCredentials, lower(value.scheme ?? "Bearer") === "bearer"),
      }),
      ...scopeAtoms(value.requiredScopes),
    ];
    if (value.audience?.length) atoms.push(atom("audience", "token audience", value.audience));
    for (const [operation, scopes] of Object.entries(value.scopeMap ?? {})) {
      for (const scope of scopes) {
        atoms.push(atom(`operation scope ${operation}\n${scope}`, `scope ${scope} for ${operation}`, [operation, scope]));
      }
    }
    if (value.clockSkewSec !== undefined) atoms.push(atom("clockSkewSec", "clock skew", value.clockSkewSec));
    if (value.forwardCredentials !== undefined) {
      atoms.push(atom("forwardCredentials", "forwarding the token", value.forwardCredentials));
    }
    return atoms;
  },
  join(atoms) {
    const at = byTarget(atoms);
    const scopeMap: Record<string, string[]> = {};
    for (const entry of atoms) {
      if (!entry.target.startsWith("operation scope ")) continue;
      const [operation, scope] = entry.value as [string, string];
      (scopeMap[operation] ??= []).push(scope);
    }
    const scopes = atoms.filter((entry) => entry.target.startsWith("scope ")).map((entry) => entry.value as string);
    return defined({
      ...(at.get("issuer") as JwtAuthUnit),
      audience: at.get("audience"),
      requiredScopes: scopes.length > 0 ? scopes : undefined,
      scopeMap: Object.keys(scopeMap).length > 0 ? scopeMap : undefined,
      clockSkewSec: at.get("clockSkewSec"),
      forwardCredentials: at.get("forwardCredentials"),
    });
  },
  tighten: tightenToken,
  implies: () => [
    // No audience means the issuer's own, which an owner's list would widen.
    impliedAtom("audience", "token audience", null),
    impliedAtom("clockSkewSec", "clock skew", 60),
    impliedAtom("forwardCredentials", "forwarding the token", false),
  ],
};

const introspection: UnitEffects = {
  whole: true,
  anchor: tokenAnchor,
  split: (value: IntrospectionAuthUnit) => [
    atom("issuer", "token issuer", value.issuerRef, credential("introspection", AUTHORIZATION, value.forwardCredentials)),
    ...scopeAtoms(value.requiredScopes),
    ...(value.cacheTtlSec === undefined ? [] : [atom("cacheTtlSec", "how long an answer is kept", value.cacheTtlSec)]),
    ...(value.forwardCredentials === undefined
      ? []
      : [atom("forwardCredentials", "forwarding the token", value.forwardCredentials)]),
  ],
  join(atoms) {
    const at = byTarget(atoms);
    const scopes = atoms.filter((entry) => entry.target.startsWith("scope ")).map((entry) => entry.value as string);
    return defined({
      issuerRef: at.get("issuer"),
      cacheTtlSec: at.get("cacheTtlSec"),
      requiredScopes: scopes.length > 0 ? scopes : undefined,
      forwardCredentials: at.get("forwardCredentials"),
    });
  },
  tighten: tightenToken,
  implies: () => [
    impliedAtom("cacheTtlSec", "how long an answer is kept", 60),
    impliedAtom("forwardCredentials", "forwarding the token", false),
  ],
};

const CERTIFICATE_LISTS = {
  allowedIssuers: "allowed certificate issuers",
  allowedSubjectCns: "allowed certificate names",
  allowedSans: "allowed certificate alternative names",
} as const;

const mtls: UnitEffects = {
  whole: true,
  split: (value: MtlsAuthUnit) =>
    (Object.entries(CERTIFICATE_LISTS) as Array<[keyof typeof CERTIFICATE_LISTS, string]>)
      .filter(([field]) => strings(value[field]).length > 0)
      .map(([field, label]) => atom(field, label, value[field])),
  join(atoms) {
    const at = byTarget(atoms);
    // The acknowledgement says that names are checked without an issuer, so it follows from the lists.
    const cnOnly = at.has("allowedSubjectCns") && !at.has("allowedIssuers");
    return { ...Object.fromEntries(at), ...(cnOnly ? { acknowledgeCnOnly: true } : {}) };
  },
  tighten: (_target, held, own) => intersect(held as string[], own as string[]),
};

// --------------------------------------------------------------------------------- addresses

type Range = [network: number, bits: number];

const masked = (address: number, bits: number) => (bits === 0 ? 0 : (address & (0xffffffff << (32 - bits))) >>> 0);
const prefix = (cidr: string): Range => {
  const [address, bits] = cidr.split("/");
  return [masked(ipv4ToInt(address ?? "") ?? 0, Number(bits)), Number(bits)];
};
const written = ([network, bits]: Range) =>
  `${[24, 16, 8, 0].map((shift) => (network >>> shift) & 255).join(".")}/${bits}`;
const contains = ([network, bits]: Range, [inner, innerBits]: Range) =>
  bits <= innerBits && masked(inner, bits) === network;

/** The ranges with those inside another taken out, each reduced to its network. */
function ranges(cidrs: string[]): string[] {
  const all = [...new Set(cidrs.map((cidr) => written(prefix(cidr))))].map(prefix);
  return all
    .filter((range) => !all.some((other) => other !== range && contains(other, range)))
    .map(written)
    .sort();
}

const ipAllow: UnitEffects = {
  split: (value: IpAllowUnit) => [atom("", "allowed addresses", value, { key: keyOf(ranges(value)) })],
  join: (atoms) => atoms[0]!.value,
  tighten(_target, held, own) {
    const both = (held as string[]).flatMap((a) =>
      (own as string[]).flatMap((b) => {
        if (contains(prefix(a), prefix(b))) return [b];
        return contains(prefix(b), prefix(a)) ? [a] : [];
      }),
    );
    return both.length > 0 ? ranges(both) : null;
  },
};

// ------------------------------------------------------------------------- headers and query

const HEADER_ACTIONS = ["set", "append", "skip"] as const;
type HeaderEdit = { name: string; remove?: true; set?: string; append?: string; skip?: string };

function headerRules(direction: "request" | "response"): UnitEffects {
  const joinable = (entry: Atom) => Object.keys(entry.value as object).sort().join() === "append,name" && entry.target !== "set-cookie";
  const edit = (value: HeaderEdit): Atom => {
    const target = lower(value.name);
    const touched = `${direction} header ${target}`;
    return atom(target, `header ${value.name}`, value, {
      key: keyOf({ ...value, name: target }),
      touches: [touched],
      ...(direction === "request" && value.remove && value.set === undefined ? { hides: [touched] } : {}),
    });
  };
  return {
    split(value: HeaderRulesUnit) {
      const edits = new Map<string, HeaderEdit>();
      const at = (name: string) => {
        const target = lower(name);
        if (!edits.has(target)) edits.set(target, { name });
        return edits.get(target)!;
      };
      for (const name of value.remove ?? []) at(name).remove = true;
      for (const action of HEADER_ACTIONS) {
        for (const [name, text] of Object.entries(value[action] ?? {})) at(name)[action] = text;
      }
      return [...edits.values()].map(edit);
    },
    join(atoms) {
      const out: Required<Pick<HeaderRulesUnit, "remove">> & Record<(typeof HEADER_ACTIONS)[number], Record<string, string>> = {
        remove: [], set: {}, append: {}, skip: {},
      };
      for (const { value } of atoms) {
        const entry = value as HeaderEdit;
        if (entry.remove) out.remove.push(entry.name);
        for (const action of HEADER_ACTIONS) if (entry[action] !== undefined) out[action][entry.name] = entry[action];
      }
      return Object.fromEntries(Object.entries(out).filter(([, entry]) => Object.keys(entry).length > 0));
    },
    // Two appends are both wanted, and one header holds a list. `Set-Cookie` is the header that does not.
    merge(first, second) {
      if (!joinable(first) || !joinable(second)) return null;
      const [a, b] = [first.value as HeaderEdit, second.value as HeaderEdit];
      return edit({ name: a.name, append: `${a.append}, ${b.append}` });
    },
  };
}

const rewrite: UnitEffects = {
  split(value: RewriteUnit) {
    const atoms: Atom[] = [];
    if (value.stripBasePath !== undefined) atoms.push(atom("stripBasePath", "removing the base path", value.stripBasePath));
    if (value.path !== undefined) atoms.push(atom("path", "backend path", value.path));
    if (value.copyUnmatchedParams !== undefined) {
      atoms.push(atom("copyUnmatchedParams", "passing on the caller's query", value.copyUnmatchedParams));
    }
    const names = new Set([...(value.query?.remove ?? []), ...Object.keys(value.query?.set ?? {})]);
    for (const name of names) {
      const set = value.query?.set?.[name];
      const remove = value.query?.remove?.includes(name) ? (true as const) : undefined;
      atoms.push(
        atom(`query ${name}`, `query parameter ${name}`, defined({ name, remove, set }), {
          touches: [`query ${name}`],
          ...(remove && set === undefined ? { hides: [`query ${name}`] } : {}),
        }),
      );
    }
    return atoms;
  },
  join(atoms) {
    const at = byTarget(atoms);
    const query = atoms
      .filter((entry) => entry.target.startsWith("query "))
      .map((entry) => entry.value as { name: string; remove?: true; set?: string });
    const remove = query.filter((entry) => entry.remove).map((entry) => entry.name);
    const set = Object.fromEntries(query.filter((entry) => entry.set !== undefined).map((entry) => [entry.name, entry.set]));
    return defined({
      stripBasePath: at.get("stripBasePath"),
      path: at.get("path"),
      copyUnmatchedParams: at.get("copyUnmatchedParams"),
      query:
        query.length > 0
          ? { ...(Object.keys(set).length > 0 ? { set } : {}), ...(remove.length > 0 ? { remove } : {}) }
          : undefined,
    });
  },
};

// --------------------------------------------------------------------------------- the answer

const EDITS = ["rename", "set", "truncate"] as const;
type PointerEdit = { pointer: string; remove?: true; rename?: string; set?: unknown; truncate?: number };

/** Array indexes are one place: removing element 0 changes what element 1 is. */
const place = (pointer: string) => pointer.replace(/\/(?:\d+|-)(?=\/|$)/g, "/#");

/** Every place one pointer's edits read or write: where it is, and where a rename puts it. */
function places(entry: Atom): string[] {
  const { pointer, rename } = entry.value as PointerEdit;
  const renamed = rename?.replaceAll("~", "~0").replaceAll("/", "~1");
  return [place(pointer), ...(renamed === undefined ? [] : [place(pointer.replace(/[^/]*$/, () => renamed))])];
}

const isEdit = (target: string) => target.startsWith("edit ");

const transform: UnitEffects = {
  anchor: (target) => (isEdit(target) ? "part" : undefined),
  split(value: TransformUnit) {
    const atoms: Atom[] = [];
    if (value.response !== undefined) atoms.push(atom("response", "converting the answer", value.response));
    const rule = value.reshape;
    if (rule === undefined) return atoms;
    atoms.push(atom("part", "the part of the answer that is edited", defined({ select: rule.select, onStatus: rule.onStatus })));
    const edits = new Map<string, PointerEdit>();
    const at = (pointer: string) => {
      if (!edits.has(pointer)) edits.set(pointer, { pointer });
      return edits.get(pointer)!;
    };
    for (const pointer of rule.remove ?? []) at(pointer).remove = true;
    for (const field of EDITS) {
      for (const [pointer, entry] of Object.entries(rule[field] ?? {})) (at(pointer) as Record<string, unknown>)[field] = entry;
    }
    for (const entry of edits.values()) {
      // A value set to `false` or `[]` is an edit, so it is compared as written and not as a default.
      atoms.push(atom(`edit ${entry.pointer}`, `answer member ${entry.pointer}`, entry, { key: canonicalJson(entry) }));
    }
    return atoms;
  },
  join(atoms) {
    const at = byTarget(atoms);
    const edits = atoms.filter((entry) => isEdit(entry.target)).map((entry) => entry.value as PointerEdit);
    const reshape: Record<string, unknown> = { ...(at.get("part") as object | undefined) };
    const remove = edits.filter((entry) => entry.remove).map((entry) => entry.pointer);
    if (remove.length > 0) reshape.remove = remove;
    for (const field of EDITS) {
      const entries = edits.filter((entry) => entry[field] !== undefined).map((entry) => [entry.pointer, entry[field]]);
      if (entries.length > 0) reshape[field] = Object.fromEntries(entries);
    }
    return defined({ response: at.get("response"), reshape: at.has("part") && Object.keys(reshape).length > 0 ? reshape : undefined });
  },
  overlaps: (a, b) =>
    isEdit(a.target) &&
    isEdit(b.target) &&
    places(a).some((one) => places(b).some((two) => one === two || one.startsWith(`${two}/`) || two.startsWith(`${one}/`))),
};

// --------------------------------------------------------------------------------- validation

const STRICTNESS = ["disabled", "warning", "blocking"];
/** `always` limits by their path inside the unit; a smaller number is the stricter one. */
const ALWAYS: Record<string, string> = {
  "always.maxBodyBytes": "largest body",
  "always.maxDepth": "deepest nesting",
  "always.json.maxArrayLength": "longest JSON array",
  "always.xml.maxElements": "most XML elements",
};

const inside = (value: unknown, path: string) =>
  path.split(".").reduce<unknown>((held, name) => (held as Record<string, unknown> | undefined)?.[name], value);

function placeInside(out: Record<string, unknown>, path: string, value: unknown): void {
  const names = path.split(".");
  let held = out;
  for (const name of names.slice(0, -1)) held = (held[name] ??= {}) as Record<string, unknown>;
  held[names.at(-1)!] = value;
}

const stateOf = (value: unknown) => (value as { state: string }).state;

const validate: UnitEffects = {
  split(value: ValidateUnit) {
    const atoms: Atom[] = [];
    if (value.request !== undefined) {
      const state = defined({ state: value.request, reason: value.downgradeReason });
      atoms.push(atom("request", "request validation", state, { key: value.request }));
    }
    if (value.response !== undefined) {
      atoms.push(atom("response", "response validation", { state: value.response }, { key: value.response }));
    }
    if (value.headers !== undefined) atoms.push(atom("headers", "validation of headers", value.headers));
    if (value.body !== undefined) atoms.push(atom("body", "validation of the body", value.body));
    if (value.always?.contentType !== undefined) {
      const types = value.always.contentType;
      atoms.push(atom("always.contentType", "accepted content types", types, { key: keyOf(types.map(lower)) }));
    }
    if (value.always?.json?.duplicateKeys !== undefined) {
      atoms.push(atom("always.json.duplicateKeys", "repeated JSON keys", value.always.json.duplicateKeys));
    }
    for (const [path, label] of Object.entries(ALWAYS)) {
      const limit = inside(value, path);
      if (limit !== undefined) atoms.push(atom(path, label, limit));
    }
    if (value.sample !== undefined) atoms.push(atom("sample", "validation sampling", value.sample));
    return atoms;
  },
  join(atoms) {
    const at = byTarget(atoms);
    const out: Record<string, unknown> = {};
    const request = at.get("request") as { state: string; reason?: string } | undefined;
    if (request) {
      out.request = request.state;
      if (request.state !== "blocking" && request.reason !== undefined) out.downgradeReason = request.reason;
    }
    if (at.has("response")) out.response = stateOf(at.get("response"));
    for (const field of ["headers", "body"]) if (at.has(field)) out[field] = at.get(field);
    for (const [target, value] of at) if (target.startsWith("always.")) placeInside(out, target, value);
    // Sampling exists in warning mode only, and either direction may have been made stricter.
    if (at.has("sample") && (out.request === "warning" || out.response === "warning")) out.sample = at.get("sample");
    return out;
  },
  tighten(target, held, own) {
    if (target === "request" || target === "response") {
      return STRICTNESS.indexOf(stateOf(own)) > STRICTNESS.indexOf(stateOf(held)) ? own : held;
    }
    if (target === "headers" || target === "body") return held === true || own === true;
    if (target === "always.json.duplicateKeys") return held === "reject" || own === "reject" ? "reject" : "last-wins";
    if (target === "always.contentType") {
      const mine = strings(own).map(lower);
      const both = strings(held).filter((type) => mine.includes(lower(type)));
      return both.length > 0 ? both : null;
    }
    if (target === "sample") return null;
    return Math.min(held as number, own as number);
  },
  // "Blocking" says that a request is checked, so switching the check of its body off is not a detail
  // the rule left open; nor is checking one request in ten where the rule says each is warned about.
  implies(atoms) {
    const states = atoms.filter((entry) => entry.target === "request" || entry.target === "response").map((entry) => stateOf(entry.value));
    if (!states.some((state) => state !== "disabled")) return [];
    return [
      impliedAtom("headers", "validation of headers", true),
      impliedAtom("body", "validation of the body", true),
      ...(states.includes("warning") ? [impliedAtom("sample", "validation sampling", null)] : []),
    ];
  },
};

// ------------------------------------------------------------------------------------- limits

type CallLimit = { calls: number; periodSec: number; scope: string; emitHeaders?: boolean };

/** A list only where it has to be: one limit is written the way it always was. */
const oneOrMany = <T>(values: T[]): T | T[] => (values.length === 1 ? values[0]! : values);

function callLimit(what: string): UnitEffects {
  const label = ({ periodSec, scope }: CallLimit) => `${what} per ${periodSec} s for each ${scope}`;
  return {
    whole: true,
    split: (value: CallLimit | CallLimit[]) =>
      (Array.isArray(value) ? value : [value]).map((limit) =>
        // The answer's headers are not what is limited, so they do not make two limits differ.
        atom(`${limit.scope} ${limit.periodSec}`, label(limit), limit, { key: String(limit.calls) }),
      ),
    join: (atoms) => oneOrMany(atoms.map((entry) => entry.value)),
    tighten: (_target, held, own) => {
      const [rule, mine] = [held as CallLimit, own as CallLimit];
      return mine.calls < rule.calls ? defined({ ...mine, emitHeaders: mine.emitHeaders ?? rule.emitHeaders }) : rule;
    },
  };
}

const preconditions: UnitEffects = {
  whole: true,
  // Every one of them has to hold, so two never compete: each is its own target.
  split: (value: unknown[]) =>
    value.map((rule) => {
      const { deny: _deny, ...check } = rule as Record<string, unknown>;
      return atom(canonicalJson(rule), `precondition ${Object.keys(check)[0] ?? ""}`.trim(), rule);
    }),
  join: (atoms) => atoms.map((entry) => entry.value),
};

export const EFFECTS: Record<PolicyUnitKey, UnitEffects> = {
  "auth.subscriptionKey": single("subscription key", subscriptionKeyEffects),
  "auth.basic": single("basic authentication", (value: BasicAuthUnit) => ({
    key: keyOf({ ...value, realm: value.realm ?? "api" }),
    ...credential("basic", AUTHORIZATION, value.forwardCredentials),
  })),
  "auth.jwt": jwt,
  "auth.introspection": introspection,
  "auth.mtls": mtls,
  ipAllow,
  cors: single("cross-origin access", () => ({ touches: CORS_HEADERS, yields: true })),
  preconditions,
  validate,
  rewrite,
  "headers.request": headerRules("request"),
  "headers.response": headerRules("response"),
  transform,
  kafkaProduce: single("Kafka produce"),
  cache: single("response cache"),
  rateLimit: callLimit("rate limit"),
  quota: callLimit("quota"),
  timeoutMs: single("timeout", undefined, (_target, held, own) => Math.min(held as number, own as number)),
  retries: single("retries"),
  circuitBreaker: single("circuit breaker"),
  concurrency: single("concurrency limit", undefined, (_target, held, own) =>
    (own as { maxInFlight: number }).maxInFlight < (held as { maxInFlight: number }).maxInFlight ? own : held,
  ),
  backendAuth: single("backend credential", backendAuthEffects),
  passthrough: single("streaming"),
  errorFormat: single("error format"),
};

/** Whether "stricter" means anything for this unit, so an administrator can allow exactly that. */
export function canBeStricter(unit: string): boolean {
  return EFFECTS[unit as PolicyUnitKey]?.tighten !== undefined;
}
