/**
 * The closed template-variable set of design section 5.6: substitution only, no arithmetic, no
 * function calls, no user-defined variables. An unknown `${...}` is a write-time validation
 * error, never an empty render.
 *
 * Four families are *prefixed* rather than enumerated, because their tail is data the contract
 * supplies rather than something this list can know: `path.<name>` comes from the matched
 * operation's template, `query.<name>` and `header.<name>` from the request, and `jwt.claim.<name>`
 * from the token. The prefix is still closed — `${anything.else}` is rejected at write time.
 *
 * `header.<name>` is the inbound request's header as the caller sent it, before any header rule ran,
 * with repeated values joined by ", " as the preconditions read them; absent is empty. It exists for the migrated policies that built a backend query or header out of
 * a caller's header (the token endpoints' `String.Format(…, Headers.GetValueOrDefault(…))`), which
 * otherwise needed code. It is data, never a credential: a header an authentication unit consumes
 * may not be named, because copying it would forward what that unit deliberately strips
 * (`validateDocument`), and a framing header is no more readable than writable.
 */
export const TEMPLATE_VARS = [
  "subscription.id",
  "subscription.name",
  "application.id",
  "application.name",
  "product.id",
  "product.name",
  "resource.name",
  "revision.rev",
  "environment",
  "route.basePath",
  "operation.id",
  "operation.method",
  "operation.template",
  "request.id",
  "trace.id",
  "client.ip",
  "jwt.sub",
  "cert.subject.cn",
  "cert.issuer",
  "cert.thumbprint",
  "now.iso8601",
  "now.rfc1123",
  "now.epoch",
] as const;

/** Families whose tail is contract- or request-supplied. */
export const TEMPLATE_PREFIXES = ["path.", "query.", "header.", "jwt.claim."] as const;

const PLACEHOLDER = /\$\{([^}]*)\}/g;
const KNOWN = new Set<string>(TEMPLATE_VARS);
/** RFC 9110's token, the same set `HEADER_NAME` in policy.ts accepts. */
const HEADER_TOKEN = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/;

function isKnown(name: string): boolean {
  if (KNOWN.has(name)) return true;
  if (name.startsWith("header.")) return HEADER_TOKEN.test(name.slice("header.".length));
  return TEMPLATE_PREFIXES.some((prefix) => name.startsWith(prefix) && name.length > prefix.length);
}

/**
 * Every request header a value reads through `${header.<name>}`, lowercased — header names are
 * case-insensitive, so `${header.Grant_Type}` and `${header.grant_type}` are one header.
 */
export function referencedHeadersDeep(value: unknown): string[] {
  if (typeof value === "string") {
    return referencedVars(value)
      .filter((name) => name.startsWith("header.") && name.length > "header.".length)
      .map((name) => name.slice("header.".length).toLowerCase());
  }
  if (Array.isArray(value)) return value.flatMap(referencedHeadersDeep);
  if (value && typeof value === "object") return Object.values(value).flatMap(referencedHeadersDeep);
  return [];
}

/**
 * Every query parameter a value reads through `${query.<name>}`, named as written. Query names are
 * case-sensitive, so unlike `referencedHeadersDeep` nothing is folded.
 */
export function referencedQueriesDeep(value: unknown): string[] {
  if (typeof value === "string") {
    return referencedVars(value)
      .filter((name) => name.startsWith("query.") && name.length > "query.".length)
      .map((name) => name.slice("query.".length));
  }
  if (Array.isArray(value)) return value.flatMap(referencedQueriesDeep);
  if (value && typeof value === "object") return Object.values(value).flatMap(referencedQueriesDeep);
  return [];
}

/** Every `${...}` used in a string, in order of appearance. */
export function referencedVars(input: string): string[] {
  const found: string[] = [];
  for (const match of input.matchAll(PLACEHOLDER)) found.push(match[1]!.trim());
  return found;
}

/** Validation errors for one string. Empty array means it renders. */
export function templateErrors(input: string, where: string): string[] {
  return referencedVars(input)
    .filter((name) => !isKnown(name))
    .map(
      (name) =>
        `${where}: unknown template variable \${${name}} (design section 5.6's set is closed: ` +
        `${TEMPLATE_VARS.join(", ")}, plus ${TEMPLATE_PREFIXES.map((p) => `${p}<name>`).join(", ")})`,
    );
}

/** Walks any JSON value and validates every string it contains. */
export function templateErrorsDeep(value: unknown, where: string): string[] {
  if (typeof value === "string") return templateErrors(value, where);
  if (Array.isArray(value)) return value.flatMap((v, i) => templateErrorsDeep(v, `${where}[${i}]`));
  if (value && typeof value === "object") {
    // The names as well: the gateway renders those too.
    return Object.entries(value as Record<string, unknown>).flatMap(([k, v]) => [
      ...templateErrors(k, `${where} name`),
      ...templateErrorsDeep(v, `${where}.${k}`),
    ]);
  }
  return [];
}
