import { lookup } from "node:dns/promises";
import { readFileSync } from "node:fs";
import {
  canonicalIp,
  internalIpv6Range,
  ipInCidr,
  ipv4ToInt,
  ipv6ToBytes,
  mappedIpv4,
} from "../../shared/net.ts";
import { badRequest } from "./errors.ts";
import { isCanonicalBase64 } from "../../shared/base64.ts";

/**
 * Design section 5.3, as revised in v1.4.0: moving a URL out of policy does not close SSRF, because
 * the owner still writes it and the platform still fetches it. Every owner-supplied URL — backend
 * bindings, spec imports and MCP/A2A discovery alike — passes this check at write time, and
 * redirects are never followed.
 *
 * What changed is which way round the boundary is stated. It used to be an **allowlist** here:
 * every backend host had to be registered in `INTEGRATIONS_FILE` and the control plane restarted.
 * At a self-service estate's size that made registering an API a ticket, and a list that is a
 * ticket is a list nobody reads. Egress is now allowed by default and forbidden two ways:
 *
 *  - `denyCidrs`, still in the file, applied **after** DNS resolution, which nothing clickable can
 *    widen. See `egress-governance`, *Keep the denied ranges in the file*.
 *  - deny **rules**, which an administrator states in the portal with a reason, and which take
 *    effect on routes already running — the config builder omits a route whose backend matches one.
 *
 * `INTEGRATIONS_FILE` is still where every *reference* a policy may name resolves: JWT issuers,
 * OAuth token providers, HMAC schemes and shared secrets. That is what keeps design section 5's
 * promise that no secret an owner writes is stored.
 *
 * Enforced at connection time for every request `boundedFetch` makes (spec imports, MCP and A2A
 * discovery): the name is resolved once, every answer is judged, and the request is sent to the
 * address that was judged (`pinnedRequest`), with the name kept for Host and TLS. A name that does not
 * resolve is refused. Outside this function: the gateway's own connections to a route's backend are
 * dialled by the data plane, which this control-plane check does not run in, and network egress
 * policy is the operator's.
 */

/** A port set. Neither field means every port. */
export interface PortSpec {
  ports?: number[];
  portRange?: [number, number];
}

/**
 * One administrator-stated host the estate does not reach. Held in `egress_deny_rule`, not in the
 * file, because at this estate's size this is the half that changes — and the half whose changes
 * want a reason, an author and an audit line attached.
 */
export interface DenyRule extends PortSpec {
  id: string;
  /** `null` applies to every environment; a name applies to that one only. */
  environment: string | null;
  /** `null` matches both schemes. */
  scheme: "http" | "https" | null;
  /** An exact host, or `*.suffix` — which does not match the bare suffix. */
  hostPattern: string;
  reason: string;
}

/**
 * Design section 5.1's `always` block for XML, as admin ceilings rather than policy: no route
 * setting relaxes them, and the reader refuses DTDs and entities outright.
 */
export interface XmlLimits {
  maxPrefixBytes: number;
  maxDepth: number;
  maxElements: number;
  maxBytes: number;
  contentTypes: string[];
}

/** Both body ceilings are what the shipped ingress lets through (`NGINX_DEFAULTS`): at 8 MiB they cut a route's own
 * larger limit down without a word to its owner. A route that names no limit still takes `VALIDATE_DEFAULTS`. */
export const DEFAULT_XML_LIMITS: XmlLimits = {
  maxPrefixBytes: 8192,
  maxDepth: 32,
  maxElements: 2_000_000,
  maxBytes: 48 * 1024 * 1024,
  contentTypes: ["text/xml", "application/soap+xml"],
};

/** Design section 11: per-route `validate` values are clamped by these, so one API's policy cannot
 * commandeer the instance and payload logging cannot be enabled by a resource owner alone. */
export interface ValidationCeilings {
  maxBodyBytes: number;
  minSampleRate: number;
}

export const DEFAULT_VALIDATION_CEILINGS: ValidationCeilings = {
  maxBodyBytes: 48 * 1024 * 1024,
  minSampleRate: 0.01,
};

/** A vetted token issuer. `issuerRef` in policy resolves to exactly one of these. */
export interface IssuerDef {
  issuer: string;
  jwksUrl?: string;
  algorithms: string[];
  audienceDefault?: string[];
  introspectionUrl?: string;
  /** The client credential the introspection call presents, as HTTP Basic. */
  credentialRef?: string;
}

/** A vetted OAuth2 token endpoint. `tokenProviderRef` in `backendAuth` resolves to one of these. */
export interface TokenProviderDef {
  tokenUrl: string;
  credentialRef: string;
  grant: "client_credentials";
  scope?: string;
  /** Seconds subtracted from `expires_in` before a cached token is considered stale. */
  skewSec?: number;
}

/** `SaKeyLite`'s per-environment application id and key (design section 5.5). */
export interface HmacSchemeDef {
  appIdRef: string;
  appKeyRef: string;
}

/** A named secret. `value` inline for development, `file` for anything real. */
export interface SharedSecretDef {
  value?: string;
  file?: string;
}

export interface Integrations {
  /**
   * IPv4 ranges nothing may reach, applied after resolution. IPv4-only by construction —
   * `shared/net.ts` says so — which is why `checkEgress` refuses an IPv6 literal outright rather
   * than letting it past a range that could never match it.
   */
  denyCidrs: string[];
  xml?: XmlLimits;
  validationCeilings?: ValidationCeilings;
  issuers?: Record<string, IssuerDef>;
  tokenProviders?: Record<string, TokenProviderDef>;
  hmacSchemes?: Record<string, HmacSchemeDef>;
  sharedSecrets?: Record<string, SharedSecretDef>;
  /** Informational: the reverse proxy's client trust bundle, so CN-only's blast radius is recorded. */
  clientCaBundle?: { description?: string; issuers?: string[] };
  tlsExceptionMaxDays?: number;
}

export const DEFAULT_TLS_EXCEPTION_MAX_DAYS = 30;

/**
 * Resolves a `credentialRef` to its value. Called at boot for validation and at config-build time
 * for the values the gateway must present; never from a request path.
 */
export function resolveSecret(integrations: Integrations, ref: string): string | null {
  // An own-property lookup: a ref like `constructor` must not reach Object.prototype
  // (review 2026-12-11 §K8, the same class as the writer table).
  const secrets = integrations.sharedSecrets;
  const entry = secrets && Object.hasOwn(secrets, ref) ? secrets[ref] : undefined;
  if (!entry) return null;
  if (typeof entry.value === "string") return entry.value;
  if (typeof entry.file === "string") {
    try {
      return readFileSync(entry.file, "utf8").trim();
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Design section 11: a wrong or missing value is a startup failure that names the variable, never
 * a silent downgrade. A dangling `credentialRef` is the case that matters — a policy referencing
 * it would otherwise fail at the first request rather than at boot.
 */
export function validateIntegrations(integrations: Integrations, path: string): void {
  const errors: string[] = [];
  const secret = (ref: string | undefined, where: string) => {
    if (ref === undefined) return;
    if (!integrations.sharedSecrets?.[ref]) {
      errors.push(`${where}: credentialRef "${ref}" is not in sharedSecrets`);
      return;
    }
    if (resolveSecret(integrations, ref) === null) {
      errors.push(`${where}: credentialRef "${ref}" resolves to nothing (no value, or an unreadable file)`);
    }
  };

  // The gateway's own rule (data-plane/src/bearer.rs, `endpoint`). It refuses a route that names such an address,
  // and is not ready while it serves a document with one: a mistake in this file took a whole gateway out.
  const provider = (raw: unknown, where: string) => {
    let url: URL | null = null;
    try { url = new URL(String(raw)); } catch { /* Reported below. */ }
    const loopback = url !== null && /^(?:127\.\d+\.\d+\.\d+|\[::1\])$/.test(url.hostname);
    if (!url || url.username || url.password || !(url.protocol === "https:" || (url.protocol === "http:" && loopback))) {
      errors.push(`${where}: expected an https URL without a user name (http only to a loopback address)`);
    }
  };

  for (const [name, issuer] of Object.entries(integrations.issuers ?? {})) {
    if (issuer.jwksUrl) provider(issuer.jwksUrl, `issuers.${name}.jwksUrl`);
    if (issuer.introspectionUrl) provider(issuer.introspectionUrl, `issuers.${name}.introspectionUrl`);
    if (typeof issuer.issuer !== "string" || issuer.issuer.length === 0) {
      errors.push(`issuers.${name}.issuer: expected the iss value tokens carry`);
    }
    if (!issuer.jwksUrl && !issuer.introspectionUrl) {
      errors.push(
        `issuers.${name}: expected a jwksUrl (for auth.jwt), an introspectionUrl ` +
          "(for auth.introspection), or both — an issuer with neither can verify nothing",
      );
    }
    if (!Array.isArray(issuer.algorithms) || issuer.algorithms.length === 0) {
      errors.push(
        `issuers.${name}.algorithms: expected a non-empty allowlist. Without one, a token signed ` +
          "with an algorithm nobody vetted would be accepted.",
      );
    }
    secret(issuer.credentialRef, `issuers.${name}`);
  }
  for (const [name, registered] of Object.entries(integrations.tokenProviders ?? {})) {
    provider(registered.tokenUrl, `tokenProviders.${name}.tokenUrl`);
    if (registered.grant !== "client_credentials") {
      errors.push(`tokenProviders.${name}.grant: only "client_credentials" is implemented`);
    }
    secret(registered.credentialRef, `tokenProviders.${name}`);
  }
  for (const [name, scheme] of Object.entries(integrations.hmacSchemes ?? {})) {
    secret(scheme.appIdRef, `hmacSchemes.${name}.appIdRef`);
    secret(scheme.appKeyRef, `hmacSchemes.${name}.appKeyRef`);
    // The key is decoded before it signs anything, so a value that is not base64 would sign with bytes
    // nobody chose. Refused at startup, naming the variable, as the other wrong values are.
    const key = scheme.appKeyRef === undefined ? null : resolveSecret(integrations, scheme.appKeyRef);
    if (key !== null && !isCanonicalBase64(key)) {
      errors.push(
        `hmacSchemes.${name}.appKeyRef: the value of "${scheme.appKeyRef}" is not base64, and the ` +
          "SA-Key-Lite key is decoded before it signs",
      );
    }
  }
  if (errors.length > 0) {
    throw new Error(`${path}: ${errors.join("; ")}`);
  }
}

function hostMatches(host: string, pattern: string): boolean {
  // `host.` is the same host written in full, and reached the backend the rule names.
  const h = host.toLowerCase().replace(/\.$/, "");
  const p = pattern.toLowerCase();
  if (p.startsWith("*.")) return h.endsWith(p.slice(1)) && h.length > p.length - 1;
  return h === p;
}

function portOf(url: URL): number {
  if (url.port) return Number(url.port);
  return url.protocol === "https:" ? 443 : 80;
}

/** A rule declaring neither `ports` nor `portRange` covers every port. */
function portMatches(spec: PortSpec, port: number): boolean {
  if (!spec.ports && !spec.portRange) return true;
  if (spec.ports?.includes(port)) return true;
  if (spec.portRange && port >= spec.portRange[0] && port <= spec.portRange[1]) return true;
  return false;
}

/**
 * The first rule that forbids this URL, or `null`.
 *
 * `environment` is the one whose gateways would carry the binding. Passing `null` — a spec import or
 * an MCP/A2A discovery fetch, which happen before the definition is an act in any one environment —
 * consults **estate-wide** rules only, because an environment-scoped rule is a statement about that
 * environment's gateways rather than about the platform.
 */
export function matchingDenyRule(
  rawUrl: string,
  rules: DenyRule[],
  environment: string | null,
): DenyRule | null {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  const scheme = url.protocol.slice(0, -1) as "http" | "https";
  const port = portOf(url);
  for (const rule of rules) {
    if (rule.environment !== null && rule.environment !== environment) continue;
    if (rule.scheme !== null && rule.scheme !== scheme) continue;
    if (!hostMatches(url.hostname, rule.hostPattern)) continue;
    if (!portMatches(rule, port)) continue;
    return rule;
  }
  return null;
}

export { ipInCidr, ipv4ToInt } from "../../shared/net.ts";

/**
 * What a URL is checked against. `rules` is omitted at boot deliberately: `OIDC_ISSUER`, `ELK_URL`
 * and the playground targets are set by the operator in the environment, not written by an owner,
 * and running them through an administrator-editable control would let a rule created in the portal
 * brick the next restart (`runtime-configuration`, *An administrator's deny rule cannot prevent a
 * restart*).
 */
export interface EgressScope {
  integrations: Integrations;
  rules?: DenyRule[];
  /** The environment the URL would be used in; `null` consults estate-wide rules only. */
  environment?: string | null;
}

/** Empty array means the URL may be fetched. */
export async function checkEgress(
  rawUrl: string,
  where: string,
  scope: EgressScope,
): Promise<string[]> {
  return (await checkEgressAt(rawUrl, where, scope)).errors;
}

/**
 * What a check decided, and the address a connection has to be made to.
 *
 * `address` is the one address the name resolved to that was checked, and it is what the connection
 * dials (`pinnedRequest`). Checking the answers and then letting the transport resolve the name
 * again is two lookups, and a resolver that answers differently the second time — a rebinding
 * record — walks past every check above (review 2026-12-11 §R5). An IPv4 literal is its own address.
 * `null` exactly when there are errors.
 */
export interface EgressCheck {
  errors: string[];
  address: string | null;
  /** The one error is that the name has no address now, which says nothing about the denied ranges. */
  unresolved?: true;
}

export async function checkEgressAt(
  rawUrl: string,
  where: string,
  scope: EgressScope,
): Promise<EgressCheck> {
  const refuse = (...errors: string[]): EgressCheck => ({ errors, address: null });
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return refuse(`${where}: not a valid absolute URL`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return refuse(`${where}: only http and https are allowed`);
  }
  if (url.username || url.password) {
    return refuse(`${where}: credentials in the URL are not allowed`);
  }
  // `URL` keeps the brackets on an IPv6 literal, which is the only host form that reaches here
  // wearing them. Refused rather than resolved: `denyCidrs` is IPv4-only, so `http://[::1]:9000`
  // would otherwise walk straight past a denied `127.0.0.0/8`.
  if (url.hostname.startsWith("[")) {
    return refuse(
      `${where}: ${url.hostname} is an IPv6 literal, which cannot be checked against the denied ` +
        "ranges — use a hostname, or an IPv4 address",
    );
  }

  const rule = matchingDenyRule(rawUrl, scope.rules ?? [], scope.environment ?? null);
  if (rule) {
    const scopeName = rule.environment === null ? "every environment" : rule.environment;
    return refuse(
      `${where}: ${url.hostname} is blocked by the rule "${rule.hostPattern}" (${scopeName}) — ` +
        `${rule.reason}`,
    );
  }

  const resolved = await resolveChecked(url.hostname, scope.integrations.denyCidrs);
  if (resolved.unresolved) {
    return {
      ...refuse(
        `${where}: ${url.hostname} does not resolve, so its address cannot be checked against the ` +
          "denied ranges",
      ),
      unresolved: true,
    };
  }
  if (resolved.denied) {
    return refuse(
      `${where}: resolves to ${resolved.denied.ip}, inside denied range ${resolved.denied.cidr}`,
    );
  }
  return { errors: [], address: resolved.pinned };
}

/**
 * The request a checked URL is sent as: the same URL with its name replaced by the checked address,
 * and the original name kept where the name is what matters — the `Host` header (which selects the
 * virtual host) and, for `https`, the TLS server name (which the certificate is verified against).
 * Nothing is sent to the name's address that was not checked. Verified against Bun's fetch: a
 * connection to an IP with `tls.serverName` set verifies the certificate against the name, and an
 * IP-only override without it fails certificate verification, so the name cannot be dropped.
 */
export function pinnedRequest(
  rawUrl: string,
  address: string,
): { url: string; host: string; serverName: string | null } {
  const url = new URL(rawUrl);
  const host = url.host;
  const serverName = url.protocol === "https:" ? url.hostname : null;
  // An IPv4 literal is its own address, and an IPv6 one never reaches here (refused above). An IPv6
  // address is bracketed, because `URL` silently keeps the old host when handed a bare one.
  if (ipv4ToInt(url.hostname) === null) {
    url.hostname = address.includes(":") ? `[${address}]` : address;
  }
  return { url: url.toString(), host, serverName };
}

export interface BoundedFetchOptions {
  /**
   * Checked before anything is sent, and the connection made to the address the check judged. `null`
   * skips both, and no caller may pass it: a URL checked once and then fetched by name is the gap §R5 closed.
   */
  egress: { where: string; scope: EgressScope } | null;
  fetchImpl: typeof fetch;
  init?: Omit<RequestInit, "redirect" | "signal">;
  timeoutMs: number;
  /** Who is refused in the redirect message: "`subject` redirected to …". */
  subject: string;
  /** What a request that got no answer at all becomes. Thrown as returned. */
  unreachable: (err: Error) => Error;
}

/**
 * One outbound request to an owner-supplied URL, on design section 5.3's terms: `checkEgressAt`
 * first, the connection made to the address it judged, a redirect refused rather than followed, and a
 * deadline. The spec import, A2A card
 * discovery and the MCP handshake each wrote this out, and three copies of an SSRF boundary are
 * three places for one of them to forget a step. What a non-2xx status means is left to the
 * caller, because it differs: an import refuses it, card discovery tries the next location.
 */
export async function boundedFetch(url: string, options: BoundedFetchOptions): Promise<Response> {
  let target = url;
  let headers = options.init?.headers;
  let tls: Record<string, unknown> | undefined;
  if (options.egress) {
    const check = await checkEgressAt(url, options.egress.where, options.egress.scope);
    if (check.errors.length > 0) throw badRequest(check.errors.join("; "));
    // Connect to the address that was checked, not to whatever the name resolves to when the
    // transport asks (review 2026-12-11 §R5). The name travels with the request as the Host header
    // and, for https, as the server name the certificate is verified against.
    const pin = pinnedRequest(url, check.address!);
    target = pin.url;
    headers = new Headers(headers);
    headers.set("host", pin.host);
    if (pin.serverName) tls = { ...(options.init as { tls?: object } | undefined)?.tls, serverName: pin.serverName };
  }
  let response: Response;
  try {
    response = await options.fetchImpl(target, {
      ...options.init,
      ...(headers !== undefined ? { headers } : {}),
      ...(tls ? { tls } : {}),
      redirect: "manual",
      signal: AbortSignal.timeout(options.timeoutMs),
    } as RequestInit);
  } catch (err) {
    throw options.unreachable(err as Error);
  }
  if (response.status >= 300 && response.status < 400) {
    // Nobody reads it, and an unread body keeps the connection.
    void response.body?.cancel().catch(() => {});
    throw badRequest(
      `${options.subject} redirected to ${response.headers.get("location") ?? "elsewhere"}; ` +
        "redirects are never followed (design section 5.3)",
    );
  }
  return response;
}

/**
 * At most `maxBytes` of a body, and whether there was more; `null` when there is no body at all.
 * The reader is cancelled at the cap, so an endless stream costs `maxBytes` and not the connection.
 */
export async function readCapped(
  response: Response,
  maxBytes: number,
): Promise<{ bytes: Buffer; truncated: boolean } | null> {
  const reader = response.body?.getReader();
  if (!reader) return null;
  const chunks: Uint8Array[] = [];
  let size = 0;
  let truncated = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (size + value.byteLength > maxBytes) {
      chunks.push(value.subarray(0, Math.max(0, maxBytes - size)));
      truncated = true;
      await reader.cancel().catch(() => {});
      break;
    }
    chunks.push(value);
    size += value.byteLength;
  }
  return { bytes: Buffer.concat(chunks), truncated };
}

/**
 * The whole body as text, or a 400. A contract that stopped at the cap would be a different
 * contract, so an import refuses what the playground merely truncates.
 */
export async function readBounded(
  response: Response,
  maxBytes: number,
  what: string,
  tooLarge = `${what} returned more than MAX_SPEC_BYTES (${maxBytes}) bytes`,
): Promise<string> {
  const read = await readCapped(response, maxBytes);
  if (!read) throw badRequest(`${what} returned an empty body`);
  if (read.truncated) throw badRequest(tooLarge);
  return new TextDecoder().decode(read.bytes);
}

/**
 * Every address this name resolves to, checked — **including** the `AAAA` answers.
 *
 * Those used to be filtered out, on the assumption that `denyCidrs` being IPv4-only made them
 * unanswerable. It does not: it makes them *uncheckable against that list*, which is a reason to
 * judge them another way rather than to admit them. A host whose `A` record was public and whose
 * `AAAA` record was `::1` passed this check and was then reached over IPv6, and a host with no `A`
 * record at all passed with no address examined at all. That is the same hole `checkEgress` refuses
 * an IPv6 literal to avoid, one hop behind a name.
 *
 * So each family is judged by the rule that can see it: IPv4 against the operator's `denyCidrs`,
 * IPv6 against the ranges that are internal by definition (`internalIpv6Range`). An IPv4-mapped
 * answer is an IPv4 host and goes through `denyCidrs` like any other. A genuine IPv6 address in no
 * named range is public and allowed, so an ordinary dual-stack backend is unaffected.
 */
/** Every address a name has, in the order the resolver gives them. */
async function systemResolve(hostname: string): Promise<string[]> {
  return (await lookup(hostname, { all: true })).map((r) => r.address);
}

let resolveName: (hostname: string) => Promise<string[]> = systemResolve;

/**
 * Test seam: the resolver every check uses. Tests name hosts that do not exist (`*.example.com` is
 * a documentation name and some hosts a test writes are invented), and the rule under test is what
 * happens to an answer, not whether the sandbox can resolve the name. `null` restores the system
 * resolver. Nothing in the server calls this.
 */
export function setResolverForTests(fn: ((hostname: string) => Promise<string[]>) | null): void {
  resolveName = fn ?? systemResolve;
}

async function resolveChecked(
  hostname: string,
  denyCidrs: string[],
): Promise<{
  denied: { ip: string; cidr: string } | null;
  /** The first address, once every address has been judged; the one a connection dials. */
  pinned: string | null;
  /** No answer at all. Refused: an address nothing checked cannot be admitted (spec §5.3). */
  unresolved: boolean;
}> {
  const addresses: string[] = [];
  if (ipv4ToInt(hostname) !== null) {
    addresses.push(hostname);
  } else {
    try {
      addresses.push(...(await resolveName(hostname)));
    } catch {
      // A name that does not resolve has no address to check, so nothing is admitted for it. The
      // previous reading — "the fetch will fail loudly" — let a name resolve at write time and then
      // not at connection time, which is the gap this function was asked to close (review §R5).
      return { denied: null, pinned: null, unresolved: true };
    }
    if (addresses.length === 0) return { denied: null, pinned: null, unresolved: true };
  }
  for (const address of addresses) {
    const bytes = ipv4ToInt(canonicalIp(address)) === null ? ipv6ToBytes(address) : null;
    // An IPv4 answer, or an IPv6 one that is only an IPv4 address in IPv6 clothing.
    const ip = bytes ? mappedIpv4(bytes) : canonicalIp(address);
    if (ip !== null) {
      for (const cidr of denyCidrs) {
        if (ipInCidr(ip, cidr)) return { denied: { ip, cidr }, pinned: null, unresolved: false };
      }
      continue;
    }
    if (!bytes) {
      // Neither family parsed. The resolver produced something this cannot judge, and admitting an
      // address nothing checked is the failure this function exists to prevent.
      return {
        denied: { ip: address, cidr: "an address this platform cannot parse" },
        pinned: null,
        unresolved: false,
      };
    }
    const range = internalIpv6Range(bytes);
    if (range) return { denied: { ip: address, cidr: range }, pinned: null, unresolved: false };
  }
  // Every address judged and none refused. The first one is what the connection dials; for an IPv4
  // literal that is the literal itself.
  return { denied: null, pinned: addresses[0]!, unresolved: false };
}
