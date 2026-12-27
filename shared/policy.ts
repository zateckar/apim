/**
 * The policy vocabulary (design section 5): a closed, declarative JSON vocabulary, not a
 * programming language. No expressions, no XML, no `send-request`, and no URL an owner writes is
 * fetched — backends live in `binding`, and the two references that resolve to something with a URL
 * in it (`issuerRef`, `tokenProviderRef`) resolve through the admin-registered `INTEGRATIONS_FILE`.
 * The references that are purely secret (`credentialRef`, `schemeRef`) resolve through that file
 * *or* through the owning application's own credentials, which it manages itself in the portal —
 * see `parseAppCredentialRef` below. A password is not a trust decision; an issuer is.
 *
 * A **unit** is the smallest thing that can independently exist or be absent; everything beneath a
 * unit is its values and moves as one piece. That is what makes the per-unit promotion merge
 * (§6.3) expressible: half a `rateLimit` is never merged.
 *
 * One definition, used by both planes: the control plane validates on write, the data plane
 * interprets. Unknown unit keys and unknown fields are rejected, so nothing passes through unread.
 */
import { referencedHeadersDeep, referencedQueriesDeep, templateErrorsDeep } from "./template.ts";

/*
 * The unit lists — `POLICY_UNITS`, `OPERATION_OVERRIDABLE`, `AUTH_UNITS`,
 * `UNIT_CATALOGUE` — and `validateUnit`'s dispatch are all derived from one registry, `UNITS`, at
 * the end of this file. It sits there rather than here because its defaults read constants
 * (`DEFAULT_TIMEOUT_MS`) declared further down.
 */

const OPERATION_KEY = /^operations\["([A-Za-z0-9._:/{}-]{1,120})"\]\.(.+)$/;

/** `operations["getPet"].rateLimit` → `{ operationId: "getPet", unit: "rateLimit" }`, or null. */
export function parseOperationUnitKey(
  unitKey: string,
): { operationId: string; unit: string } | null {
  const match = OPERATION_KEY.exec(unitKey);
  if (!match) return null;
  return { operationId: match[1]!, unit: match[2]! };
}

export function operationUnitKey(operationId: string, unit: string): string {
  return `operations["${operationId}"].${unit}`;
}

/**
 * Configured, but not running.
 *
 * `disabled` is a reserved key holding the unit keys the document carries but the gateway must
 * not apply. It exists because turning a policy off and losing its configuration are different
 * things: an operator suppressing a rate limit during an incident wants the numbers back
 * afterwards, and deleting the unit is how they get lost. The alternative — a flag inside every
 * unit's own value — would put the same field in twenty-one validators and let each of them
 * disagree about it.
 *
 * It is subtracted in the control plane, in `activeDocument`, so a disabled unit never reaches
 * the wire at all and no gateway has to know the concept exists.
 */
export const DISABLED_KEY = "disabled";

/** The unit keys a document switches off, ignoring anything it does not actually carry. */
export function disabledUnits(doc: Record<string, unknown>): string[] {
  const raw = doc[DISABLED_KEY];
  if (!Array.isArray(raw)) return [];
  return raw.filter((key): key is string => typeof key === "string" && doc[key] !== undefined);
}

/**
 * The document as the gateway will see it: the reserved key gone, and every unit it names gone
 * with it. Everything that renders, counts or cross-checks a document reads this rather than the
 * stored one, so "off" cannot mean one thing on a screen and another at the gateway.
 */
export function activeDocument<T extends Record<string, unknown>>(doc: T): T {
  const off = disabledUnits(doc);
  if (off.length === 0 && doc[DISABLED_KEY] === undefined) return doc;
  // Built without them rather than deleted from: a `delete` leaves every document that passed here without a
  // fixed shape, and the compiled control plane then reads all of them the slow way (typed-code).
  const left = new Set([DISABLED_KEY, ...off]);
  return Object.fromEntries(Object.entries(doc).filter(([key]) => !left.has(key))) as T;
}

// ---------------------------------------------------------------------------- unit value types

export interface SubscriptionKeyUnit {
  in: "header" | "query";
  name: string;
  /**
   * The header value is `<scheme> <key>` rather than the bare key — `Authorization: Bearer <key>`,
   * the form OpenAI-style clients send and the predecessor estate translated by hand into a key
   * header with a policy expression. Only `Bearer`, only on a header; matched case-insensitively.
   */
  scheme?: "Bearer";
  /** Design section 5: defaults to false — the key never reaches the backend unless opted in. */
  forwardCredentials?: boolean;
}

export interface BasicAuthUnit {
  /** An application's own credential or `INTEGRATIONS_FILE.sharedSecrets`; never the secret. */
  credentialRef: string;
  realm?: string;
  forwardCredentials?: boolean;
}

export interface JwtAuthUnit {
  /** Resolves to a vetted issuer: JWKS URL, allowed algorithms, default audience. */
  issuerRef: string;
  headerName?: string;
  scheme?: string;
  audience?: string[];
  requiredScopes?: string[];
  /**
   * Per-operation scope requirements, keyed by operation id or by the design's `"GET /orders"`
   * form. Checked at pipeline step 11, where the operation is known `[R3-14]`.
   */
  scopeMap?: Record<string, string[]>;
  clockSkewSec?: number;
  forwardCredentials?: boolean;
}

export interface IntrospectionAuthUnit {
  issuerRef: string;
  cacheTtlSec?: number;
  requiredScopes?: string[];
  forwardCredentials?: boolean;
}

export interface MtlsAuthUnit {
  allowedIssuers?: string[];
  allowedSubjectCns?: string[];
  allowedSans?: string[];
  /**
   * Design section 5.6: CN alone is a weaker identity check than CN pinned to an issuer, and the
   * boundary sits at the reverse proxy's client-CA bundle. Required by schema, so CN-only cannot
   * happen by omission, and such routes appear in the governance report.
   */
  acknowledgeCnOnly?: boolean;
}

export type IpAllowUnit = string[];

export interface CorsUnit {
  origins: string[];
  methods?: string[];
  headers?: string[];
  exposeHeaders?: string[];
  credentials?: boolean;
  maxAgeSec?: number;
}

export interface RequireHeaderCheck {
  name: string;
  present?: true;
  equals?: string;
  pattern?: string;
  /** Constant-time comparison against a shared secret resolved by name (design section 5.6). */
  credentialRef?: string;
}

export interface RequireQueryCheck {
  name: string;
  present?: true;
  equals?: string;
  pattern?: string;
}

export interface RequireClientCertCheck {
  issuers?: string[];
  subjectCns?: string[];
  sans?: string[];
}

export interface RequireOperationCheck {
  methods: string[];
}

export interface PreconditionRule {
  requireHeader?: RequireHeaderCheck;
  requireQuery?: RequireQueryCheck;
  requireClientCert?: RequireClientCertCheck;
  requireOperation?: RequireOperationCheck;
  deny: {
    status: number;
    reason: string;
    headers?: Record<string, string>;
    body?: unknown;
  };
}

export type PreconditionsUnit = PreconditionRule[];

export type ValidationState = "blocking" | "warning" | "disabled";

export interface ValidateAlways {
  contentType?: string[];
  maxBodyBytes?: number;
  maxDepth?: number;
  json?: { maxArrayLength?: number; duplicateKeys?: "reject" | "last-wins" };
  xml?: { maxElements?: number };
}

export interface ValidateSample {
  alwaysUnderBytes?: number;
  rate: number;
  coldStart?: number;
  onFailureEscalateSec?: number;
  key?: Array<"operation" | "subscription">;
}

export interface ValidateUnit {
  request?: ValidationState;
  response?: ValidationState;
  /** Required by schema whenever `request` is not `blocking` (design section 5.1). */
  downgradeReason?: string;
  headers?: boolean;
  body?: boolean;
  always?: ValidateAlways;
  /** Warning mode only: sampling plus rejecting would make the same payload succeed by luck. */
  sample?: ValidateSample;
}

export interface RewriteUnit {
  stripBasePath?: boolean;
  /** A template over the matched operation's path parameters, e.g. `/{vin}/description`. */
  path?: string;
  copyUnmatchedParams?: boolean;
  query?: { set?: Record<string, string>; remove?: string[] };
}

export interface HeaderRulesUnit {
  remove?: string[];
  set?: Record<string, string>;
  append?: Record<string, string>;
  skip?: Record<string, string>;
}

export interface TransformUnit {
  /** Deviation D21: only `none`. Generating XML from an XSD is a writer, not a reader. */
  request?: "none";
  response?: "none" | "soap-to-json";
  /** Declarative edits of a JSON answer, after `response` — see `ReshapeRule`. */
  reshape?: ReshapeRule;
}

/**
 * A JSON answer edited without a language (api-policy-controls, "Reshape a JSON response"). It is
 * what the predecessor's `set-body` expressions did with response code — pick one element out of an
 * envelope, stamp constants into it, shorten a field, rename another — as data.
 *
 * Every target is an RFC 6901 JSON Pointer. They run in a fixed order — `select`, then `remove`,
 * `rename`, `set`, `truncate` — and every pointer after `select` is relative to what it chose. An
 * edit whose target is absent changes nothing; a body that is not JSON, or whose `select` names
 * nothing, is sent as it was read. `onStatus` defaults to every 2xx, because an error body is the
 * backend's account of a failure rather than the contract this reshapes.
 */
export interface ReshapeRule {
  onStatus?: number[];
  select?: string;
  remove?: string[];
  rename?: Record<string, string>;
  set?: Record<string, unknown>;
  /** Pointer → most characters the string keeps (Unicode scalar values, not bytes). */
  truncate?: Record<string, number>;
}

/** The most edits one reshape may carry; the gateway refuses more (json_reshape.rs). */
export const MAX_RESHAPE_EDITS = 64;

/**
 * Turns `POST <base>/topics/{topic}` into a Confluent REST Proxy v3 produce call (api-policy-controls,
 * "Produce to Kafka through the Confluent REST Proxy"). It exists for the platform's shared Kafka
 * proxy API, whose backend *is* a REST Proxy: every per-topic API calls that one route, and the
 * gateway rather than each caller speaks the proxy's record envelope.
 *
 * Only the cluster id is configurable. The path, the method and the envelope are the v3 contract,
 * not choices, and the topic comes from the matched operation's `{topic}` path parameter — so
 * nothing an owner writes here names an address the gateway will call.
 */
export interface KafkaProduceUnit {
  clusterId: string;
  /**
   * The stage's identity provider, for a topic whose writers authenticate with OAuth: a bearer
   * token the caller sends is checked against it as `auth.jwt` checks one, and its principal claim
   * (`sub` unless named, as Kafka's own) has to be one of the topic's WRITE grants' client ids. An
   * administrator's reference, like any `issuerRef`.
   */
  oauth?: { issuerRef: string; audience?: string[]; principalClaim?: string };
  /**
   * Per topic, its active WRITE grants' principals — DNs and client ids. Written by the
   * configuration build from the grants (kafka-rest-proxy, "The shared proxy produces only for a
   * topic's writers"), never by anybody: refused in a stored document.
   */
  writers?: Record<string, { subjects: string[]; clients: string[] }>;
}

/** A REST Proxy cluster id: what the v3 API puts in `/v3/clusters/<id>/…`. */
const KAFKA_CLUSTER_ID = /^[A-Za-z0-9._-]+$/;

export interface CacheUnit {
  ttlSec: number;
  vary?: string[];
  varyBySubscription?: boolean;
  mustRevalidate?: boolean;
  downstream?: "public" | "private" | "none";
  maxBodyBytes?: number;
}

export interface RateLimitUnit {
  calls: number;
  periodSec: number;
  per: "instance";
  by: "subscription";
  scope: "route" | "product";
  emitHeaders?: boolean;
}

export interface QuotaUnit {
  calls: number;
  periodSec: number;
  /** Design section 5.7: a per-instance monthly quota is not a quota. */
  per: "fleet";
  by: "subscription";
  scope: "route" | "product";
  emitHeaders?: boolean;
}

export interface RetriesUnit {
  attempts: number;
  on: Array<"502" | "503" | "504" | "timeout" | "connect">;
  idempotentOnly?: boolean;
}

export interface CircuitBreakerUnit {
  failures: number;
  windowSec: number;
  openSec: number;
  halfOpenProbes?: number;
}

/**
 * How every gateway rejection is rendered. The *default* is resolved once, at config-build time,
 * from the resource kind and (for SOAP) the WSDL's version, and written explicitly into every
 * route's document — so the data plane never computes a default (review V3-03).
 */
export interface ErrorFormatUnit {
  shape: "problem+json" | "soap-fault" | "jsonrpc";
  soapVersion?: "1.1" | "1.2";
}

/**
 * A bulkhead: the most upstream calls this route may have in flight on one instance.
 *
 * `timeoutMs` bounds how long one request may wait; it does not bound how many may be waiting.
 * Those are different failures. In-flight work settles at roughly `arrival rate × timeout`, so at
 * 500 rps against a hung backend with a 30 s timeout that is 15,000 parked requests, each holding
 * two sockets, on a process measured comfortable at about a thousand. Nothing about the *other*
 * routes is wrong, and all of them go down with it.
 *
 * So: a ceiling per route, and shed at the ceiling rather than queue. Per instance, like
 * `rateLimit`, so the fleet ceiling is `maxInFlight × instances`.
 */
export interface ConcurrencyUnit {
  maxInFlight: number;
  per: "instance";
  /** `Retry-After` on the 503. Zero is valid and means "immediately". */
  retryAfterSec?: number;
}

export type BackendAuthUnit =
  | { type: "none" }
  | { type: "basic"; credentialRef: string }
  | { type: "api-key"; credentialRef: string; in: "header" | "query"; name: string }
  | {
      type: "oauth2-client-credentials";
      tokenProviderRef: string;
      scope?: string;
      invalidateOnStatus?: number[];
    }
  | {
      type: "hmac-sa-key-lite";
      schemeRef: string;
      dateHeader?: string;
      serviceShortcut: string;
    }
  | { type: "mtls" };

export interface PassthroughUnit {
  websocket?: boolean;
  sse?: boolean;
  streamIdleTimeoutSec?: number;
  maxConnectionSec?: number;
  maxConcurrentConnections?: number;
  /** 0 means unbounded, which is the design's own default. */
  maxBytesPerConnection?: number;
}

export interface PolicyDocument {
  "auth.subscriptionKey"?: SubscriptionKeyUnit;
  "auth.basic"?: BasicAuthUnit;
  "auth.jwt"?: JwtAuthUnit;
  "auth.introspection"?: IntrospectionAuthUnit;
  "auth.mtls"?: MtlsAuthUnit;
  ipAllow?: IpAllowUnit;
  cors?: CorsUnit;
  preconditions?: PreconditionsUnit;
  validate?: ValidateUnit;
  rewrite?: RewriteUnit;
  "headers.request"?: HeaderRulesUnit;
  "headers.response"?: HeaderRulesUnit;
  transform?: TransformUnit;
  kafkaProduce?: KafkaProduceUnit;
  cache?: CacheUnit;
  rateLimit?: RateLimitUnit;
  quota?: QuotaUnit;
  timeoutMs?: number;
  retries?: RetriesUnit;
  circuitBreaker?: CircuitBreakerUnit;
  concurrency?: ConcurrencyUnit;
  backendAuth?: BackendAuthUnit;
  passthrough?: PassthroughUnit;
  errorFormat?: ErrorFormatUnit;
  /** `operations["<id>"].<unit>` — a per-operation override is its own unit (design section 5). */
  [operationUnit: string]: unknown;
}

/**
 * The default is **120 s because that is what the APIM this platform replaces enforced**, and a
 * migrated API whose timeout is not restated has to behave the way it behaved before. It is not a
 * recommendation: a route that knows its backend should set its own, and most should set a much
 * smaller one.
 *
 * The ceiling is 240 s **to accommodate legacy backends** — synchronous batch and mainframe-fronting
 * services whose slowest legitimate call runs into minutes and which cannot be made to answer
 * faster or to answer asynchronously. It is deliberately only twice the default rather than open:
 * `timeoutMs` bounds the whole upstream exchange, and a waiting request is a *held* request — a
 * client socket, an upstream socket and a slot, kept for the full timeout when a backend stops
 * answering. `lintDocument` does that arithmetic on every route with no `concurrency` unit, and at
 * these values the warning it prints is worth acting on rather than reading past: attach a
 * concurrency ceiling to any route that raises its timeout, so one slow backend sheds instead of
 * consuming the instance every other API on the gateway is sharing.
 *
 * A call that legitimately runs longer than four minutes is not a request-response call. The
 * streaming lane is where it belongs: `passthrough.maxConnectionSec` allows 86 400 s, and
 * `timeoutMs` does not bound a passthrough stream.
 */
export const DEFAULT_TIMEOUT_MS = 120_000;
export const MAX_TIMEOUT_MS = 240_000;
/** A new streaming unit leaves ten seconds before the supplied NGINX read timeout. */
export const STREAM_IDLE_PRESET_SEC = 240;
/** Deviation D8: JS RegExp backtracks where design section 5.6 assumed RE2. */
export const MAX_PATTERN_LENGTH = 200;
/** The ceiling a single route may claim of one instance. Above it, use more instances. */
export const MAX_ROUTE_IN_FLIGHT = 100_000;

/** Design section 5.1's defaults, resolved once at config-build time and written explicitly. */
export const VALIDATE_DEFAULTS = {
  request: "blocking" as ValidationState,
  response: "disabled" as ValidationState,
  headers: true,
  body: true,
  maxBodyBytes: 1024 * 1024,
  rpcMaxBodyBytes: 256 * 1024,
  maxDepth: 32,
  maxArrayLength: 10_000,
  duplicateKeys: "reject" as const,
  maxElements: 100_000,
  sampleRate: 0.1,
  coldStart: 20,
  onFailureEscalateSec: 300,
  alwaysUnderBytes: 65_536,
};

const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/;

/**
 * The framing and encoding headers no policy may write, read or name. The hop's own framing (the
 * connection, its length, its encoding and its upgrade) is the gateway's to set: a rule that touched
 * it would let the backend read a different message from the one this gateway validated, which is
 * the request-smuggling class. The gateway's `parse_header` refuses the same names (data-plane
 * config.rs), so a route carrying one would be refused at activation; refusing it here means the
 * publish never succeeds instead. `content-type` and `x-request-id` are not on the list: Bun forwards
 * and reads both, and so does the gateway.
 */
export const FRAMING_HEADERS: readonly string[] = [
  "connection",
  "content-encoding",
  "content-length",
  "host",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
];

/** Why a header name a policy names is refused, or `null` when it may stand. */
function headerNameProblem(name: string, invalid: string): string | null {
  if (!HEADER_NAME.test(name)) return invalid;
  if (FRAMING_HEADERS.includes(name.toLowerCase())) {
    return "is a framing or encoding header, which no policy may name";
  }
  return null;
}
const REF_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/**
 * `app:<applicationId>:<name>` — a credential the owning application keeps itself, per environment,
 * rather than one an administrator registered in `INTEGRATIONS_FILE`.
 *
 * The application id is *in* the reference rather than implied by the resource that names it,
 * because `references.secrets` in the configuration document is one flat map keyed by this string
 * and two applications are each entitled to a credential called `backend`. Implying the owner would
 * have collided them into one entry, silently, and one of the two APIs would have presented the
 * other's password.
 *
 * Only the references that are purely secret take this form. `issuerRef` and `tokenProviderRef`
 * carry a URL the gateway fetches, so they stay administrator-registered — an owner writing one
 * would be an owner choosing what this estate believes, or where it sends a client secret.
 */
const APP_CREDENTIAL_REF = /^app:([a-z0-9][a-z0-9_-]{0,63}):([a-z0-9][a-z0-9-]{1,60})$/;

/** `{ applicationId, name }` for an application-owned reference, or `null` for any other. */
export function parseAppCredentialRef(
  ref: string,
): { applicationId: string; name: string } | null {
  const match = APP_CREDENTIAL_REF.exec(ref);
  return match ? { applicationId: match[1]!, name: match[2]! } : null;
}

const HTTP_METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "TRACE"];

// ---------------------------------------------------------------------------- helpers

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function unknownKeys(value: Record<string, unknown>, allowed: string[], where: string): string[] {
  return Object.keys(value)
    .filter((k) => !allowed.includes(k))
    .map((k) => `${where}: unknown field "${k}" (allowed: ${allowed.join(", ")})`);
}

function isInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value);
}

function intField(
  value: unknown,
  where: string,
  min: number,
  max: number,
  errors: string[],
): void {
  if (value === undefined) return;
  if (!isInt(value) || value < min || value > max) {
    errors.push(`${where}: expected an integer between ${min} and ${max}`);
  }
}

function boolField(value: unknown, where: string, errors: string[]): void {
  if (value !== undefined && typeof value !== "boolean") errors.push(`${where}: expected a boolean`);
}

/**
 * A reference only an administrator may register: `issuerRef`, `tokenProviderRef`. Both resolve to
 * something with a URL in it, which is the line this platform draws — an owner never writes an
 * address the gateway will call.
 */
function refField(value: unknown, where: string, errors: string[]): void {
  if (typeof value !== "string" || !REF_NAME.test(value)) {
    errors.push(
      `${where}: expected the name of an entry in INTEGRATIONS_FILE (1-64 characters, letters, digits, . _ -)`,
    );
  }
}

/**
 * A reference to something that is only a secret, which either side may own: an administrator's
 * entry in `INTEGRATIONS_FILE`, or `app:<applicationId>:<name>` for one the owning application
 * keeps itself. Whether the named credential *exists* is decided where the reference is resolved —
 * here the question is only whether it is a reference at all.
 */
/**
 * The portal's own credential, `platform:<name>` — today only `platform:kafka-proxy`, the platform
 * application's key to the shared Kafka proxy. Accepted by the shape check so the API the portal
 * generates validates like any other; *who* may write one is the control plane's decision, not the
 * vocabulary's, and it refuses it on every API but the ones it generates (kafka-rest-proxy).
 */
const PLATFORM_REF = /^platform:[a-z0-9][a-z0-9-]{0,40}$/;

function credentialRefField(value: unknown, where: string, errors: string[]): void {
  if (
    typeof value !== "string" ||
    (!REF_NAME.test(value) && !APP_CREDENTIAL_REF.test(value) && !PLATFORM_REF.test(value))
  ) {
    errors.push(
      `${where}: expected one of this application's own credentials ` +
        `("app:<application>:<name>") or the name of an entry in INTEGRATIONS_FILE ` +
        "(1-64 characters, letters, digits, . _ -)",
    );
  }
}

function stringArrayField(
  value: unknown,
  where: string,
  errors: string[],
  each?: (item: string, index: number) => string | null,
): void {
  if (value === undefined) return;
  if (!Array.isArray(value)) {
    errors.push(`${where}: expected an array of strings`);
    return;
  }
  value.forEach((item, index) => {
    if (typeof item !== "string") {
      errors.push(`${where}[${index}]: expected a string`);
      return;
    }
    const message = each?.(item, index);
    if (message) errors.push(`${where}[${index}]: ${message}`);
  });
}

function stringMap(value: unknown, where: string, errors: string[]): void {
  if (!isPlainObject(value)) {
    errors.push(`${where}: expected an object of header name to value`);
    return;
  }
  for (const [name, v] of Object.entries(value)) {
    const problem = headerNameProblem(name, "is not a valid header name");
    if (problem) errors.push(`${where}: "${name}" ${problem}`);
    if (typeof v !== "string") errors.push(`${where}.${name}: expected a string`);
  }
  errors.push(...templateErrorsDeep(value, where));
}

// ------------------------------------------------------------------- the pattern linter (D8)

function hasQuantifierOrAlternation(body: string): boolean {
  let inClass = false;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]!;
    if (ch === "\\") {
      i++;
      continue;
    }
    if (inClass) {
      if (ch === "]") inClass = false;
      continue;
    }
    if (ch === "[") {
      inClass = true;
      continue;
    }
    if (ch === "*" || ch === "+" || ch === "{" || ch === "|") return true;
  }
  return false;
}

function hasNestedQuantifier(pattern: string): boolean {
  const stack: number[] = [];
  let inClass = false;
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (ch === "\\") {
      i++;
      continue;
    }
    if (inClass) {
      if (ch === "]") inClass = false;
      continue;
    }
    if (ch === "[") {
      inClass = true;
      continue;
    }
    if (ch === "(") {
      stack.push(i);
      continue;
    }
    if (ch === ")") {
      const start = stack.pop();
      if (start === undefined) continue;
      const next = pattern[i + 1];
      if (next === "*" || next === "+" || next === "{") {
        if (hasQuantifierOrAlternation(pattern.slice(start + 1, i))) return true;
      }
    }
  }
  return false;
}

/** What the gateway's `pattern.rs` accepts: `MAX_PROGRAM`, the steps with counted repetitions written out. */
const MAX_WRITTEN_PATTERN = 10_000;

/**
 * A pattern's size with its repetitions written out, never less than the gateway counts. A pattern over
 * its bound matches nothing there, so every value was refused for a contract that had published cleanly
 * (review 2026-12-23, round 3).
 */
function writtenSize(pattern: string): number {
  const groups: Array<{ total: number; last: number }> = [{ total: 1, last: 0 }];
  const atom = (size: number) => {
    const group = groups.at(-1)!;
    group.total += group.last;
    group.last = size;
  };
  const tokens = /\\[pPu]\{[^}]*\}|\\.|\[(?:\\.|[^\]\\])*\]|\((?:\?(?::|<[^>]*>))?|\{(\d+)(?:,(\d*))?\}|[\s\S]/g;
  for (const match of pattern.matchAll(tokens)) {
    const token = match[0];
    const group = groups.at(-1)!;
    if (token.startsWith("(")) groups.push({ total: 0, last: 0 });
    else if (token === ")" && groups.length > 1) {
      groups.pop();
      atom(group.total + group.last);
    } else if (token === "|") atom(2);
    else if (token === "*" || token === "+") group.last = 2 * group.last + 2;
    else if (token === "?") group.last += 1;
    else if (match[1] !== undefined) {
      const least = Number(match[1]);
      const open = match[2] === "";
      group.last = Math.max(least, Number(match[2] || 0)) * (group.last + 1) + (open ? group.last + 2 : 0);
    } else atom(1);
  }
  return groups.reduce((sum, group) => sum + group.total + group.last, 0);
}

/**
 * Design section 5.6 relies on RE2, which cannot backtrack. Bun has no RE2, and the value being
 * matched is caller-controlled, so a pattern like `(a+)+$` would be a CPU denial of service
 * against the whole event loop. Constructs that make catastrophic backtracking possible are
 * rejected at write time instead.
 */
export function lintPattern(pattern: string, where = "pattern"): string[] {
  const errors: string[] = [];
  if (pattern.length > MAX_PATTERN_LENGTH) {
    errors.push(`${where}: longer than ${MAX_PATTERN_LENGTH} characters`);
  }
  if (/\\[1-9]/.test(pattern) || /\\k</.test(pattern)) {
    errors.push(`${where}: backreferences are not allowed (they force backtracking)`);
  }
  if (/\(\?<?[=!]/.test(pattern)) {
    errors.push(`${where}: lookahead and lookbehind are not allowed (they force backtracking)`);
  }
  if (hasNestedQuantifier(pattern)) {
    errors.push(
      `${where}: a quantifier applied to a group that itself repeats or alternates is not allowed ` +
        `(catastrophic backtracking, e.g. "(a+)+")`,
    );
  }
  for (const m of pattern.matchAll(/\{(\d+)(?:,(\d*))?\}/g)) {
    const lo = Number(m[1]);
    const hi = m[2] === undefined || m[2] === "" ? lo : Number(m[2]);
    if (lo > 1000 || hi > 1000) errors.push(`${where}: repetition bounds above 1000 are not allowed`);
  }
  if (errors.length === 0 && writtenSize(pattern) > MAX_WRITTEN_PATTERN) {
    errors.push(
      `${where}: its repetitions add up to more than ${MAX_WRITTEN_PATTERN} steps, which the gateway does not run`,
    );
  }
  try {
    new RegExp(pattern);
  } catch (err) {
    errors.push(`${where}: not a valid regular expression (${(err as Error).message})`);
  }
  return errors;
}

/** `10.0.0.0/8` and friends, checked at write time so the gateway never parses a bad CIDR. */
function cidrError(value: string): string | null {
  // Held to the form the gateway parses: `Number("")` is 0, so `10.0.0.1/` was saved as a range that
  // holds everybody, and the gateway then refused the document it was in (review 2026-12-23, slice 5).
  const [ip, bits, ...rest] = value.split("/");
  if (!ip || bits === undefined || rest.length > 0) return 'expected "<ipv4>/<bits>"';
  const octets = ip.split(".");
  if (octets.length !== 4) return "expected an IPv4 address";
  for (const octet of octets) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(octet) || Number(octet) > 255) return `"${octet}" is not an octet`;
  }
  if (!/^(?:0|[1-9]\d?)$/.test(bits) || Number(bits) > 32) return "expected a prefix length 0-32";
  return null;
}

// ---------------------------------------------------------------------------- unit validation

function validateSubscriptionKey(value: unknown): string[] {
  const errors: string[] = [];
  if (!isPlainObject(value)) return ["auth.subscriptionKey: expected an object"];
  errors.push(...unknownKeys(value, ["in", "name", "scheme", "forwardCredentials"], "auth.subscriptionKey"));
  if (value.in !== "header" && value.in !== "query") {
    errors.push('auth.subscriptionKey.in: expected "header" or "query"');
  }
  if (value.scheme !== undefined) {
    if (value.scheme !== "Bearer") errors.push('auth.subscriptionKey.scheme: only "Bearer" is implemented');
    else if (value.in !== "header") errors.push("auth.subscriptionKey.scheme: only applies to a key sent in a header");
  }
  if (typeof value.name !== "string" || value.name.length === 0) {
    errors.push("auth.subscriptionKey.name: expected a non-empty string");
  } else if (value.in === "header") {
    const problem = headerNameProblem(value.name, "is not a valid header name");
    if (problem) errors.push(`auth.subscriptionKey.name: "${value.name}" ${problem}`);
  }
  boolField(value.forwardCredentials, "auth.subscriptionKey.forwardCredentials", errors);
  return errors;
}

function validateBasic(value: unknown): string[] {
  const errors: string[] = [];
  if (!isPlainObject(value)) return ["auth.basic: expected an object"];
  errors.push(...unknownKeys(value, ["credentialRef", "realm", "forwardCredentials"], "auth.basic"));
  credentialRefField(value.credentialRef, "auth.basic.credentialRef", errors);
  if (value.realm !== undefined && typeof value.realm !== "string") {
    errors.push("auth.basic.realm: expected a string");
  }
  boolField(value.forwardCredentials, "auth.basic.forwardCredentials", errors);
  return errors;
}

function validateJwt(value: unknown): string[] {
  const errors: string[] = [];
  if (!isPlainObject(value)) return ["auth.jwt: expected an object"];
  errors.push(
    ...unknownKeys(
      value,
      [
        "issuerRef",
        "headerName",
        "scheme",
        "audience",
        "requiredScopes",
        "scopeMap",
        "clockSkewSec",
        "forwardCredentials",
      ],
      "auth.jwt",
    ),
  );
  refField(value.issuerRef, "auth.jwt.issuerRef", errors);
  if (value.headerName !== undefined) {
    const problem =
      typeof value.headerName !== "string"
        ? "expected a valid header name"
        : headerNameProblem(value.headerName, "expected a valid header name");
    if (problem) errors.push(`auth.jwt.headerName: ${problem}`);
  }
  if (value.scheme !== undefined && typeof value.scheme !== "string") {
    errors.push("auth.jwt.scheme: expected a string");
  }
  stringArrayField(value.audience, "auth.jwt.audience", errors);
  stringArrayField(value.requiredScopes, "auth.jwt.requiredScopes", errors);
  if (value.scopeMap !== undefined) {
    if (!isPlainObject(value.scopeMap)) {
      errors.push("auth.jwt.scopeMap: expected an object of operation to required scopes");
    } else {
      for (const [key, scopes] of Object.entries(value.scopeMap)) {
        stringArrayField(scopes, `auth.jwt.scopeMap.${key}`, errors);
      }
    }
  }
  intField(value.clockSkewSec, "auth.jwt.clockSkewSec", 0, 300, errors);
  boolField(value.forwardCredentials, "auth.jwt.forwardCredentials", errors);
  return errors;
}

function validateIntrospection(value: unknown): string[] {
  const errors: string[] = [];
  if (!isPlainObject(value)) return ["auth.introspection: expected an object"];
  errors.push(
    ...unknownKeys(
      value,
      ["issuerRef", "cacheTtlSec", "requiredScopes", "forwardCredentials"],
      "auth.introspection",
    ),
  );
  refField(value.issuerRef, "auth.introspection.issuerRef", errors);
  intField(value.cacheTtlSec, "auth.introspection.cacheTtlSec", 0, 3600, errors);
  stringArrayField(value.requiredScopes, "auth.introspection.requiredScopes", errors);
  boolField(value.forwardCredentials, "auth.introspection.forwardCredentials", errors);
  return errors;
}

function validateMtls(value: unknown): string[] {
  const errors: string[] = [];
  if (!isPlainObject(value)) return ["auth.mtls: expected an object"];
  errors.push(
    ...unknownKeys(
      value,
      ["allowedIssuers", "allowedSubjectCns", "allowedSans", "acknowledgeCnOnly"],
      "auth.mtls",
    ),
  );
  stringArrayField(value.allowedIssuers, "auth.mtls.allowedIssuers", errors);
  stringArrayField(value.allowedSubjectCns, "auth.mtls.allowedSubjectCns", errors);
  stringArrayField(value.allowedSans, "auth.mtls.allowedSans", errors);
  boolField(value.acknowledgeCnOnly, "auth.mtls.acknowledgeCnOnly", errors);

  const hasIssuer = Array.isArray(value.allowedIssuers) && value.allowedIssuers.length > 0;
  const hasCn = Array.isArray(value.allowedSubjectCns) && value.allowedSubjectCns.length > 0;
  const hasSan = Array.isArray(value.allowedSans) && value.allowedSans.length > 0;
  if (!hasIssuer && !hasCn && !hasSan) {
    errors.push(
      "auth.mtls: expected at least one of allowedIssuers, allowedSubjectCns or allowedSans — " +
        "a unit that accepts every certificate the proxy verified is not an authentication policy",
    );
  }
  // Design section 5.6: CN-only cannot happen by omission.
  if (hasCn && !hasIssuer && value.acknowledgeCnOnly !== true) {
    errors.push(
      'auth.mtls: allowedSubjectCns without allowedIssuers requires "acknowledgeCnOnly": true. ' +
        "CN alone means anyone holding a certificate with that CN from any CA the reverse proxy " +
        "trusts for client authentication.", // design section 5.6
    );
  }
  return errors;
}

function validateIpAllow(value: unknown): string[] {
  const errors: string[] = [];
  if (!Array.isArray(value) || value.length === 0) {
    return ["ipAllow: expected a non-empty array of CIDR ranges"];
  }
  if (value.length > 64) errors.push("ipAllow: at most 64 ranges");
  stringArrayField(value, "ipAllow", errors, (item) => cidrError(item));
  return errors;
}

function validateCors(value: unknown): string[] {
  const errors: string[] = [];
  if (!isPlainObject(value)) return ["cors: expected an object"];
  errors.push(
    ...unknownKeys(
      value,
      ["origins", "methods", "headers", "exposeHeaders", "credentials", "maxAgeSec"],
      "cors",
    ),
  );
  if (!Array.isArray(value.origins) || value.origins.length === 0) {
    errors.push('cors.origins: expected a non-empty array of origins, or ["*"]');
  } else {
    stringArrayField(value.origins, "cors.origins", errors, (item) => {
      if (item === "*") return null;
      try {
        const url = new URL(item);
        return url.origin === item ? null : `expected an origin like https://app.example (no path)`;
      } catch {
        return "expected an origin like https://app.example";
      }
    });
  }
  stringArrayField(value.methods, "cors.methods", errors, (item) =>
    HTTP_METHODS.includes(item.toUpperCase()) ? null : `"${item}" is not an HTTP method`,
  );
  stringArrayField(value.headers, "cors.headers", errors, (item) =>
    HEADER_NAME.test(item) ? null : "is not a valid header name",
  );
  stringArrayField(value.exposeHeaders, "cors.exposeHeaders", errors, (item) =>
    HEADER_NAME.test(item) ? null : "is not a valid header name",
  );
  boolField(value.credentials, "cors.credentials", errors);
  intField(value.maxAgeSec, "cors.maxAgeSec", 0, 86_400, errors);
  // A wildcard origin with credentials is refused by every browser; refusing it here says why.
  if (value.credentials === true && Array.isArray(value.origins) && value.origins.includes("*")) {
    errors.push(
      'cors: credentials cannot be combined with the "*" origin — browsers refuse the pair, so the ' +
        "route would appear configured and never work. List the origins instead.",
    );
  }
  return errors;
}

function validateCheck(rule: Record<string, unknown>, where: string, errors: string[]): void {
  const checks = ["requireHeader", "requireQuery", "requireClientCert", "requireOperation"].filter(
    (k) => rule[k] !== undefined,
  );
  if (checks.length !== 1) {
    errors.push(
      `${where}: expected exactly one check of requireHeader, requireQuery, requireClientCert or ` +
        `requireOperation (found ${checks.length === 0 ? "none" : checks.join(", ")})`,
    );
    return;
  }

  if (rule.requireHeader !== undefined || rule.requireQuery !== undefined) {
    const isHeader = rule.requireHeader !== undefined;
    const check = (isHeader ? rule.requireHeader : rule.requireQuery) as unknown;
    const label = `${where}.${isHeader ? "requireHeader" : "requireQuery"}`;
    if (!isPlainObject(check)) {
      errors.push(`${label}: expected an object`);
      return;
    }
    const allowed = isHeader
      ? ["name", "present", "equals", "pattern", "credentialRef"]
      : ["name", "present", "equals", "pattern"];
    errors.push(...unknownKeys(check, allowed, label));
    if (typeof check.name !== "string" || (isHeader && !HEADER_NAME.test(check.name))) {
      errors.push(`${label}.name: expected a valid ${isHeader ? "header" : "query parameter"} name`);
    }
    const modes = allowed.slice(1).filter((k) => check[k] !== undefined);
    if (modes.length !== 1) {
      errors.push(
        `${label}: expected exactly one of ${allowed.slice(1).join(", ")} (found ${
          modes.length === 0 ? "none" : modes.join(", ")
        })`,
      );
    }
    if (check.present !== undefined && check.present !== true) {
      errors.push(`${label}.present: expected true`);
    }
    if (check.equals !== undefined && typeof check.equals !== "string") {
      errors.push(`${label}.equals: expected a string`);
    }
    if (check.credentialRef !== undefined) credentialRefField(check.credentialRef, `${label}.credentialRef`, errors);
    if (check.pattern !== undefined) {
      if (typeof check.pattern !== "string") errors.push(`${label}.pattern: expected a string`);
      else errors.push(...lintPattern(check.pattern, `${label}.pattern`));
    }
    return;
  }

  if (rule.requireClientCert !== undefined) {
    const check = rule.requireClientCert;
    const label = `${where}.requireClientCert`;
    if (!isPlainObject(check)) {
      errors.push(`${label}: expected an object`);
      return;
    }
    errors.push(...unknownKeys(check, ["issuers", "subjectCns", "sans"], label));
    stringArrayField(check.issuers, `${label}.issuers`, errors);
    stringArrayField(check.subjectCns, `${label}.subjectCns`, errors);
    stringArrayField(check.sans, `${label}.sans`, errors);
    if (
      !Array.isArray(check.issuers) &&
      !Array.isArray(check.subjectCns) &&
      !Array.isArray(check.sans)
    ) {
      errors.push(`${label}: expected at least one of issuers, subjectCns or sans`);
    }
    return;
  }

  const check = rule.requireOperation;
  const label = `${where}.requireOperation`;
  if (!isPlainObject(check)) {
    errors.push(`${label}: expected an object`);
    return;
  }
  errors.push(...unknownKeys(check, ["methods"], label));
  if (!Array.isArray(check.methods) || check.methods.length === 0) {
    errors.push(`${label}.methods: expected a non-empty array of HTTP methods`);
  } else {
    stringArrayField(check.methods, `${label}.methods`, errors, (item) =>
      HTTP_METHODS.includes(item.toUpperCase()) ? null : `"${item}" is not an HTTP method`,
    );
  }
}

function validatePreconditions(value: unknown): string[] {
  const errors: string[] = [];
  if (!Array.isArray(value)) return ["preconditions: expected an array of rules"];
  if (value.length === 0) errors.push("preconditions: expected at least one rule");
  if (value.length > 20) errors.push("preconditions: at most 20 rules");
  value.forEach((rule, i) => {
    const where = `preconditions[${i}]`;
    if (!isPlainObject(rule)) {
      errors.push(`${where}: expected an object`);
      return;
    }
    errors.push(
      ...unknownKeys(
        rule,
        ["requireHeader", "requireQuery", "requireClientCert", "requireOperation", "deny"],
        where,
      ),
    );
    validateCheck(rule, where, errors);

    const deny = rule.deny;
    if (!isPlainObject(deny)) {
      errors.push(`${where}.deny: expected an object`);
      return;
    }
    errors.push(...unknownKeys(deny, ["status", "reason", "headers", "body"], `${where}.deny`));
    if (!isInt(deny.status) || deny.status < 400 || deny.status > 599) {
      errors.push(`${where}.deny.status: expected an integer between 400 and 599`);
    }
    if (typeof deny.reason !== "string" || deny.reason.length === 0) {
      errors.push(`${where}.deny.reason: expected a non-empty string`);
    }
    if (deny.headers !== undefined) stringMap(deny.headers, `${where}.deny.headers`, errors);
    if (deny.body !== undefined) {
      if (typeof deny.body !== "string" && !isPlainObject(deny.body) && !Array.isArray(deny.body)) {
        errors.push(`${where}.deny.body: expected a JSON object, array or string`);
      }
      errors.push(...templateErrorsDeep(deny.body, `${where}.deny.body`));
    }
    errors.push(...templateErrorsDeep(deny.reason, `${where}.deny.reason`));
  });
  return errors;
}

const STATES = ["blocking", "warning", "disabled"];

function validateValidate(value: unknown, opts: { operationScoped?: boolean } = {}): string[] {
  const errors: string[] = [];
  if (!isPlainObject(value)) return ["validate: expected an object"];
  errors.push(
    ...unknownKeys(
      value,
      [
        "request",
        "response",
        "downgradeReason",
        "headers",
        "body",
        "always",
        "sample",
      ],
      "validate",
    ),
  );
  for (const direction of ["request", "response"] as const) {
    if (value[direction] !== undefined && !STATES.includes(value[direction] as string)) {
      errors.push(`validate.${direction}: expected blocking, warning or disabled`);
    }
  }
  boolField(value.headers, "validate.headers", errors);
  boolField(value.body, "validate.body", errors);

  const request = (value.request as string | undefined) ?? VALIDATE_DEFAULTS.request;
  if (request !== "blocking") {
    if (typeof value.downgradeReason !== "string" || value.downgradeReason.trim().length < 8) {
      errors.push(
        "validate.downgradeReason: required whenever request is not blocking, and long enough to " +
          "be a reason. It is recorded in the audit log and listed in the governance report.", // design section 5.1
      );
    }
  } else if (value.downgradeReason !== undefined) {
    errors.push("validate.downgradeReason: only applies when request is not blocking");
  }

  if (value.always !== undefined) {
    if (opts.operationScoped) {
      errors.push(
        "validate.always: is route-level only. It is enforced at pipeline step 3, before the " +
          "operation is known at step 11, so a per-operation value could not be applied [R2-02].",
      );
    }
    if (!isPlainObject(value.always)) errors.push("validate.always: expected an object");
    else {
      const always = value.always;
      errors.push(
        ...unknownKeys(always, ["contentType", "maxBodyBytes", "maxDepth", "json", "xml"], "validate.always"),
      );
      stringArrayField(always.contentType, "validate.always.contentType", errors, (item) =>
        /^[a-z0-9.+-]+\/[a-z0-9.+*-]+$/i.test(item) ? null : "expected a media type",
      );
      intField(always.maxBodyBytes, "validate.always.maxBodyBytes", 1, 1024 * 1024 * 1024, errors);
      intField(always.maxDepth, "validate.always.maxDepth", 1, 512, errors);
      if (always.json !== undefined) {
        if (!isPlainObject(always.json)) errors.push("validate.always.json: expected an object");
        else {
          errors.push(
            ...unknownKeys(always.json, ["maxArrayLength", "duplicateKeys"], "validate.always.json"),
          );
          intField(always.json.maxArrayLength, "validate.always.json.maxArrayLength", 1, 10_000_000, errors);
          if (
            always.json.duplicateKeys !== undefined &&
            always.json.duplicateKeys !== "reject" &&
            always.json.duplicateKeys !== "last-wins"
          ) {
            errors.push('validate.always.json.duplicateKeys: expected "reject" or "last-wins"');
          }
        }
      }
      if (always.xml !== undefined) {
        if (!isPlainObject(always.xml)) errors.push("validate.always.xml: expected an object");
        else {
          errors.push(...unknownKeys(always.xml, ["maxElements"], "validate.always.xml"));
          intField(always.xml.maxElements, "validate.always.xml.maxElements", 1, 10_000_000, errors);
        }
      }
    }
  }

  if (value.sample !== undefined) {
    const response = (value.response as string | undefined) ?? VALIDATE_DEFAULTS.response;
    if (request === "blocking" && response === "blocking") {
      errors.push(
        "validate.sample: sampling exists only in warning mode. Sampling plus rejecting would make " +
          "the same payload succeed or fail depending on where a counter landed.", // design section 5.1
      );
    }
    if (!isPlainObject(value.sample)) errors.push("validate.sample: expected an object");
    else {
      const sample = value.sample;
      errors.push(
        ...unknownKeys(
          sample,
          ["alwaysUnderBytes", "rate", "coldStart", "onFailureEscalateSec", "key"],
          "validate.sample",
        ),
      );
      if (typeof sample.rate !== "number" || sample.rate <= 0 || sample.rate > 1) {
        errors.push("validate.sample.rate: expected a number greater than 0 and at most 1");
      }
      intField(sample.alwaysUnderBytes, "validate.sample.alwaysUnderBytes", 0, 16 * 1024 * 1024, errors);
      intField(sample.coldStart, "validate.sample.coldStart", 0, 10_000, errors);
      intField(sample.onFailureEscalateSec, "validate.sample.onFailureEscalateSec", 0, 86_400, errors);
      stringArrayField(sample.key, "validate.sample.key", errors, (item) =>
        item === "operation" || item === "subscription" ? null : 'expected "operation" or "subscription"',
      );
    }
  }

  return errors;
}

function validateRewrite(value: unknown): string[] {
  const errors: string[] = [];
  if (!isPlainObject(value)) return ["rewrite: expected an object"];
  errors.push(...unknownKeys(value, ["stripBasePath", "path", "copyUnmatchedParams", "query"], "rewrite"));
  boolField(value.stripBasePath, "rewrite.stripBasePath", errors);
  boolField(value.copyUnmatchedParams, "rewrite.copyUnmatchedParams", errors);
  if (value.path !== undefined) {
    if (typeof value.path !== "string" || !value.path.startsWith("/")) {
      errors.push('rewrite.path: expected a path template starting with "/"');
    } else if (/[?#]/.test(value.path)) {
      errors.push("rewrite.path: must not contain a query string or fragment; use rewrite.query");
    }
  }
  if (value.query !== undefined) {
    if (!isPlainObject(value.query)) errors.push("rewrite.query: expected an object");
    else {
      errors.push(...unknownKeys(value.query, ["set", "remove"], "rewrite.query"));
      if (value.query.set !== undefined) {
        if (!isPlainObject(value.query.set)) errors.push("rewrite.query.set: expected an object");
        else {
          for (const [name, v] of Object.entries(value.query.set)) {
            if (typeof v !== "string") errors.push(`rewrite.query.set.${name}: expected a string`);
          }
          errors.push(...templateErrorsDeep(value.query.set, "rewrite.query.set"));
        }
      }
      stringArrayField(value.query.remove, "rewrite.query.remove", errors);
    }
  }
  return errors;
}

function validateHeaderRules(value: unknown, unit: string): string[] {
  const errors: string[] = [];
  if (!isPlainObject(value)) return [`${unit}: expected an object`];
  errors.push(...unknownKeys(value, ["remove", "set", "append", "skip"], unit));
  if (value.remove !== undefined) {
    stringArrayField(value.remove, `${unit}.remove`, errors, (item) =>
      headerNameProblem(item, "expected a valid header name"),
    );
  }
  for (const action of ["set", "append", "skip"] as const) {
    if (value[action] !== undefined) stringMap(value[action], `${unit}.${action}`, errors);
  }
  // One header under two spellings is one header, and the gateway refuses a route that edits it twice.
  for (const action of ["set", "append", "skip"] as const) {
    const seen = new Set<string>();
    for (const name of Object.keys((value[action] ?? {}) as object)) {
      if (seen.has(name.toLowerCase())) errors.push(`${unit}.${action}: "${name}" is named twice; header names have no case`);
      seen.add(name.toLowerCase());
    }
  }
  return errors;
}

function validateTransform(value: unknown): string[] {
  const errors: string[] = [];
  if (!isPlainObject(value)) return ["transform: expected an object"];
  errors.push(...unknownKeys(value, ["request", "response", "reshape"], "transform"));
  if (value.request !== undefined && value.request !== "none") {
    errors.push(
      'transform.request: only "none" is implemented. Turning JSON into a SOAP ' + // deviation D21
        "envelope requires generating XML from the XSD — a writer, not a reader.",
    );
  }
  if (value.response !== undefined && value.response !== "none" && value.response !== "soap-to-json") {
    errors.push('transform.response: expected "none" or "soap-to-json"');
  }
  if (value.reshape !== undefined) validateReshape(value.reshape, "transform.reshape", errors);
  return errors;
}

function jsonPointerProblem(pointer: string, member: boolean): string | null {
  if (pointer === "") return member ? "names the whole body, which has no parent to hold a member" : null;
  if (!pointer.startsWith("/")) return 'expected a JSON Pointer starting with "/" (RFC 6901)';
  if (/~[^01]|~$/.test(pointer)) return 'a "~" must be written "~0", and a "/" inside a name "~1"';
  return null;
}

function validateReshape(value: unknown, where: string, errors: string[]): void {
  if (!isPlainObject(value)) {
    errors.push(`${where}: expected an object`);
    return;
  }
  errors.push(...unknownKeys(value, ["onStatus", "select", "remove", "rename", "set", "truncate"], where));
  if (value.onStatus !== undefined) {
    if (!Array.isArray(value.onStatus) || value.onStatus.length === 0) {
      errors.push(`${where}.onStatus: expected a non-empty array of status codes`);
    } else {
      value.onStatus.forEach((status, index) => {
        if (!isInt(status) || status < 100 || status > 599) {
          errors.push(`${where}.onStatus[${index}]: expected an HTTP status between 100 and 599`);
        }
      });
    }
  }
  if (value.select !== undefined) {
    const problem = typeof value.select === "string" ? jsonPointerProblem(value.select, false) : "expected a string";
    if (problem) errors.push(`${where}.select: ${problem}`);
  }
  stringArrayField(value.remove, `${where}.remove`, errors, (item) => jsonPointerProblem(item, true));
  let edits = Array.isArray(value.remove) ? value.remove.length : 0;
  for (const field of ["rename", "set", "truncate"] as const) {
    const map = value[field];
    if (map === undefined) continue;
    if (!isPlainObject(map)) {
      errors.push(`${where}.${field}: expected an object keyed by JSON Pointer`);
      continue;
    }
    for (const [pointer, entry] of Object.entries(map)) {
      edits++;
      const problem = jsonPointerProblem(pointer, true);
      if (problem) errors.push(`${where}.${field}["${pointer}"]: ${problem}`);
      if (field === "rename" && (typeof entry !== "string" || entry.length === 0)) {
        errors.push(`${where}.rename["${pointer}"]: expected the member's new name`);
      }
      if (field === "truncate" && (!isInt(entry) || entry < 0 || entry > 1_000_000)) {
        errors.push(`${where}.truncate["${pointer}"]: expected the most characters to keep, 0-1000000`);
      }
    }
  }
  if (edits > MAX_RESHAPE_EDITS) errors.push(`${where}: at most ${MAX_RESHAPE_EDITS} edits`);
  if (edits === 0 && value.select === undefined) {
    errors.push(`${where}: expected select or at least one edit — an empty reshape changes nothing and reads as if it did`);
  }
}

function validateKafkaProduce(value: unknown): string[] {
  const errors: string[] = [];
  if (!isPlainObject(value)) return ["kafkaProduce: expected an object"];
  errors.push(...unknownKeys(value, ["clusterId", "oauth"], "kafkaProduce"));
  if (value.oauth !== undefined) {
    const oauth = value.oauth;
    if (!isPlainObject(oauth)) errors.push("kafkaProduce.oauth: expected an object");
    else {
      errors.push(...unknownKeys(oauth, ["issuerRef", "audience", "principalClaim"], "kafkaProduce.oauth"));
      refField(oauth.issuerRef, "kafkaProduce.oauth.issuerRef", errors);
      if (oauth.audience !== undefined && (!Array.isArray(oauth.audience) || oauth.audience.some((a) => typeof a !== "string" || !a)))
        errors.push("kafkaProduce.oauth.audience: expected a list of audiences");
      if (oauth.principalClaim !== undefined && (typeof oauth.principalClaim !== "string" || !oauth.principalClaim))
        errors.push("kafkaProduce.oauth.principalClaim: expected a claim name");
    }
  }
  const id = value.clusterId;
  if (typeof id !== "string" || id.length < 1 || id.length > 255 || !KAFKA_CLUSTER_ID.test(id)) {
    errors.push("kafkaProduce.clusterId: expected the REST Proxy's cluster id (1-255 characters, letters, digits, . _ -)");
  }
  return errors;
}

function validateCache(value: unknown): string[] {
  const errors: string[] = [];
  if (!isPlainObject(value)) return ["cache: expected an object"];
  errors.push(
    ...unknownKeys(
      value,
      ["ttlSec", "vary", "varyBySubscription", "mustRevalidate", "downstream", "maxBodyBytes"],
      "cache",
    ),
  );
  if (!isInt(value.ttlSec) || value.ttlSec < 1 || value.ttlSec > 86_400) {
    errors.push("cache.ttlSec: expected an integer between 1 and 86400");
  }
  stringArrayField(value.vary, "cache.vary", errors, (item) =>
    HEADER_NAME.test(item) ? null : "expected a valid header name",
  );
  boolField(value.varyBySubscription, "cache.varyBySubscription", errors);
  boolField(value.mustRevalidate, "cache.mustRevalidate", errors);
  if (
    value.downstream !== undefined &&
    !["public", "private", "none"].includes(value.downstream as string)
  ) {
    errors.push('cache.downstream: expected "public", "private" or "none"');
  }
  intField(value.maxBodyBytes, "cache.maxBodyBytes", 1, 32 * 1024 * 1024, errors);
  return errors;
}

function validateRateLimit(value: unknown): string[] {
  const errors: string[] = [];
  if (!isPlainObject(value)) return ["rateLimit: expected an object"];
  errors.push(
    ...unknownKeys(value, ["calls", "periodSec", "per", "by", "scope", "emitHeaders"], "rateLimit"),
  );
  if (!isInt(value.calls) || value.calls < 1) errors.push("rateLimit.calls: expected an integer >= 1");
  intField(value.periodSec, "rateLimit.periodSec", 1, 86_400, errors);
  if (value.periodSec === undefined) errors.push("rateLimit.periodSec: required");
  if (value.per !== "instance") {
    errors.push('rateLimit.per: only "instance" is implemented'); // design section 5.7
  }
  if (value.by !== "subscription") errors.push('rateLimit.by: only "subscription" is implemented');
  if (value.scope !== "route" && value.scope !== "product") {
    errors.push('rateLimit.scope: expected "route" or "product"');
  }
  boolField(value.emitHeaders, "rateLimit.emitHeaders", errors);
  return errors;
}

function validateQuota(value: unknown): string[] {
  const errors: string[] = [];
  if (!isPlainObject(value)) return ["quota: expected an object"];
  errors.push(
    ...unknownKeys(value, ["calls", "periodSec", "per", "by", "scope", "emitHeaders"], "quota"),
  );
  if (!isInt(value.calls) || value.calls < 1) errors.push("quota.calls: expected an integer >= 1");
  intField(value.periodSec, "quota.periodSec", 60, 366 * 86_400, errors);
  if (value.periodSec === undefined) errors.push("quota.periodSec: required (at least 60 seconds)");
  if (value.per !== "fleet") {
    errors.push(
      'quota.per: only "fleet" is implemented — a per-instance monthly quota is not a quota', // design section 5.7
    );
  }
  if (value.by !== "subscription") errors.push('quota.by: only "subscription" is implemented');
  if (value.scope !== "route" && value.scope !== "product") {
    errors.push('quota.scope: expected "route" or "product"');
  }
  boolField(value.emitHeaders, "quota.emitHeaders", errors);
  return errors;
}

function validateTimeout(value: unknown): string[] {
  if (!isInt(value) || value < 1 || value > MAX_TIMEOUT_MS) {
    return [`timeoutMs: expected an integer between 1 and ${MAX_TIMEOUT_MS}`];
  }
  return [];
}

const RETRY_ON = ["502", "503", "504", "timeout", "connect"];

function validateRetries(value: unknown): string[] {
  const errors: string[] = [];
  if (!isPlainObject(value)) return ["retries: expected an object"];
  errors.push(...unknownKeys(value, ["attempts", "on", "idempotentOnly"], "retries"));
  if (!isInt(value.attempts) || value.attempts < 1 || value.attempts > 5) {
    errors.push("retries.attempts: expected an integer between 1 and 5 (additional attempts)");
  }
  if (!Array.isArray(value.on) || value.on.length === 0) {
    errors.push(`retries.on: expected a non-empty array of ${RETRY_ON.join(", ")}`);
  } else {
    stringArrayField(value.on, "retries.on", errors, (item) =>
      RETRY_ON.includes(item) ? null : `expected one of ${RETRY_ON.join(", ")}`,
    );
  }
  boolField(value.idempotentOnly, "retries.idempotentOnly", errors);
  // The gateway never replays a write (gateway-qualification, "a write SHALL NOT be
  // replayed"), and refused the whole route when told to. Refused here instead, where the publisher
  // sees why, rather than accepted and turned into a 503 for every caller.
  if (value.idempotentOnly === false) {
    errors.push("retries.idempotentOnly: the gateway never retries a request that may have changed state; leave it true");
  }
  return errors;
}

function validateCircuitBreaker(value: unknown): string[] {
  const errors: string[] = [];
  if (!isPlainObject(value)) return ["circuitBreaker: expected an object"];
  errors.push(
    ...unknownKeys(value, ["failures", "windowSec", "openSec", "halfOpenProbes"], "circuitBreaker"),
  );
  if (!isInt(value.failures) || value.failures < 1) {
    errors.push("circuitBreaker.failures: expected an integer >= 1");
  }
  intField(value.windowSec, "circuitBreaker.windowSec", 1, 3600, errors);
  if (value.windowSec === undefined) errors.push("circuitBreaker.windowSec: required");
  intField(value.openSec, "circuitBreaker.openSec", 1, 3600, errors);
  if (value.openSec === undefined) errors.push("circuitBreaker.openSec: required");
  intField(value.halfOpenProbes, "circuitBreaker.halfOpenProbes", 1, 100, errors);
  return errors;
}

function validateConcurrency(value: unknown): string[] {
  const errors: string[] = [];
  if (!isPlainObject(value)) return ["concurrency: expected an object"];
  errors.push(...unknownKeys(value, ["maxInFlight", "per", "retryAfterSec"], "concurrency"));
  if (!isInt(value.maxInFlight) || value.maxInFlight < 1 || value.maxInFlight > MAX_ROUTE_IN_FLIGHT) {
    errors.push(`concurrency.maxInFlight: expected an integer between 1 and ${MAX_ROUTE_IN_FLIGHT}`);
  }
  if (value.per !== "instance") {
    errors.push(
      'concurrency.per: only "instance" is implemented — the fleet ceiling is maxInFlight x instances',
    );
  }
  intField(value.retryAfterSec, "concurrency.retryAfterSec", 0, 3600, errors);
  return errors;
}

const BACKEND_AUTH_TYPES = [
  "none",
  "basic",
  "api-key",
  "oauth2-client-credentials",
  "hmac-sa-key-lite",
  "mtls",
];

function validateBackendAuth(value: unknown): string[] {
  const errors: string[] = [];
  if (!isPlainObject(value)) return ["backendAuth: expected an object"];
  const type = value.type;
  if (typeof type !== "string" || !BACKEND_AUTH_TYPES.includes(type)) {
    return [`backendAuth.type: expected one of ${BACKEND_AUTH_TYPES.join(", ")}`];
  }
  switch (type) {
    case "none":
    case "mtls":
      errors.push(...unknownKeys(value, ["type"], "backendAuth"));
      break;
    case "basic":
      errors.push(...unknownKeys(value, ["type", "credentialRef"], "backendAuth"));
      credentialRefField(value.credentialRef, "backendAuth.credentialRef", errors);
      break;
    case "api-key":
      errors.push(...unknownKeys(value, ["type", "credentialRef", "in", "name"], "backendAuth"));
      credentialRefField(value.credentialRef, "backendAuth.credentialRef", errors);
      if (value.in !== "header" && value.in !== "query") {
        errors.push('backendAuth.in: expected "header" or "query"');
      }
      if (typeof value.name !== "string" || value.name.length === 0) {
        errors.push("backendAuth.name: expected a non-empty string");
      } else if (value.in === "header") {
        const problem = headerNameProblem(value.name, "is not a valid header name");
        if (problem) errors.push(`backendAuth.name: "${value.name}" ${problem}`);
      }
      break;
    case "oauth2-client-credentials":
      errors.push(
        ...unknownKeys(value, ["type", "tokenProviderRef", "scope", "invalidateOnStatus"], "backendAuth"),
      );
      refField(value.tokenProviderRef, "backendAuth.tokenProviderRef", errors);
      if (value.scope !== undefined && typeof value.scope !== "string") {
        errors.push("backendAuth.scope: expected a string");
      }
      if (value.invalidateOnStatus !== undefined) {
        if (!Array.isArray(value.invalidateOnStatus)) {
          errors.push("backendAuth.invalidateOnStatus: expected an array of status codes");
        } else {
          value.invalidateOnStatus.forEach((status, index) => {
            if (!isInt(status) || status < 400 || status > 599) {
              errors.push(`backendAuth.invalidateOnStatus[${index}]: expected a 4xx or 5xx status`);
            }
          });
        }
      }
      break;
    case "hmac-sa-key-lite":
      errors.push(
        ...unknownKeys(value, ["type", "schemeRef", "dateHeader", "serviceShortcut"], "backendAuth"),
      );
      credentialRefField(value.schemeRef, "backendAuth.schemeRef", errors);
      if (value.dateHeader !== undefined) {
        const problem =
          typeof value.dateHeader !== "string"
            ? "expected a valid header name"
            : headerNameProblem(value.dateHeader, "expected a valid header name");
        if (problem) errors.push(`backendAuth.dateHeader: ${problem}`);
      }
      if (typeof value.serviceShortcut !== "string" || value.serviceShortcut.length === 0) {
        errors.push("backendAuth.serviceShortcut: expected a non-empty string");
      }
      break;
  }
  return errors;
}

function validatePassthrough(value: unknown): string[] {
  const errors: string[] = [];
  if (!isPlainObject(value)) return ["passthrough: expected an object"];
  errors.push(
    ...unknownKeys(
      value,
      [
        "websocket",
        "sse",
        "streamIdleTimeoutSec",
        "maxConnectionSec",
        "maxConcurrentConnections",
        "maxBytesPerConnection",
      ],
      "passthrough",
    ),
  );
  boolField(value.websocket, "passthrough.websocket", errors);
  boolField(value.sse, "passthrough.sse", errors);
  intField(value.streamIdleTimeoutSec, "passthrough.streamIdleTimeoutSec", 1, 86_400, errors);
  intField(value.maxConnectionSec, "passthrough.maxConnectionSec", 1, 86_400, errors);
  intField(value.maxConcurrentConnections, "passthrough.maxConcurrentConnections", 1, 100_000, errors);
  intField(value.maxBytesPerConnection, "passthrough.maxBytesPerConnection", 0, 1024 ** 4, errors);
  if (value.websocket !== true && value.sse !== true) {
    errors.push(
      "passthrough: expected websocket or sse to be true — an attached unit that enables neither " +
        "changes nothing and reads as if it did",
    );
  }
  return errors;
}

function validateErrorFormat(value: unknown): string[] {
  const errors: string[] = [];
  if (!isPlainObject(value)) return ["errorFormat: expected an object"];
  errors.push(...unknownKeys(value, ["shape", "soapVersion"], "errorFormat"));
  if (!["problem+json", "soap-fault", "jsonrpc"].includes(value.shape as string)) {
    errors.push('errorFormat.shape: expected "problem+json", "soap-fault" or "jsonrpc"');
  }
  if (value.soapVersion !== undefined && value.soapVersion !== "1.1" && value.soapVersion !== "1.2") {
    errors.push('errorFormat.soapVersion: expected "1.1" or "1.2"');
  }
  if (value.shape !== "soap-fault" && value.soapVersion !== undefined) {
    errors.push("errorFormat.soapVersion: only applies when shape is soap-fault");
  }
  return errors;
}

/** Validates one unit's value. Returns human-readable errors; empty means valid. */
export function validateUnit(unitKey: string, value: unknown): string[] {
  const scoped = parseOperationUnitKey(unitKey);
  if (scoped) {
    if (!OPERATION_OVERRIDABLE.includes(scoped.unit)) {
      return [
        `${unitKey}: only ${OPERATION_OVERRIDABLE.join(", ")} may be overridden per operation. ` +
          "Route authentication has already run by the time the operation is known (pipeline step " +
          "11), so an auth override could only re-authenticate or loosen the route; per-operation " +
          "authorization is auth.jwt.scopeMap.",
      ];
    }
    if (scoped.unit === "validate") return validateValidate(value, { operationScoped: true });
    return validateUnit(scoped.unit, value);
  }

  if (unitKey === DISABLED_KEY) return validateDisabled(value);
  // `hasOwn`, not `in`: the registry is a plain object, and "toString" is not a policy unit.
  if (Object.hasOwn(UNITS, unitKey)) return UNITS[unitKey as PolicyUnitKey].validate(value);
  return [
    `unknown policy unit "${unitKey}" (the vocabulary is closed; known units: ` +
      `${POLICY_UNITS.join(", ")}, and operations["<id>"].{${OPERATION_OVERRIDABLE.join("|")}})`,
  ];
}

/**
 * `disabled` names units, and only units this vocabulary has. Naming a unit the document does not
 * carry is allowed and ignored: a promotion can drop a unit while leaving the list that mentioned
 * it, and refusing the whole document over a dangling name would block the promotion rather than
 * the mistake.
 */
function validateDisabled(value: unknown): string[] {
  if (!Array.isArray(value)) return [`${DISABLED_KEY}: expected an array of policy unit keys`];
  const errors: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") {
      errors.push(`${DISABLED_KEY}: expected an array of policy unit keys`);
      continue;
    }
    if (entry === DISABLED_KEY) {
      errors.push(`${DISABLED_KEY}: cannot disable itself`);
      continue;
    }
    if (!(POLICY_UNITS as readonly string[]).includes(entry) && !parseOperationUnitKey(entry)) {
      errors.push(`${DISABLED_KEY}: "${entry}" is not a policy unit`);
    }
  }
  return errors;
}

export interface DocumentOptions {
  kind?: string;
  /**
   * The document is what `resolvePolicy` made of every level, which may hold several rate limits or
   * quotas where one per level was stored. Nobody writes a list, so a stored document may not have one.
   */
  resolved?: boolean;
  /**
   * The operations the API declares, when the caller knows them. A `kafkaProduce` route is checked
   * against them: the gateway produces every operation's body to the topic named in its path, so each
   * one must be a POST with a `{topic}` segment. Refused here so the gateway never has to answer 500
   * for a route the control plane wrote (api-policy-controls, "The route's contract has no topic").
   */
  operations?: PolicyOperation[];
}

/** The routing facts of one declared operation that a unit's cross-checks read. */
export interface PolicyOperation {
  id: string;
  method: string;
  template: string;
}

/**
 * The routing facts of a revision's stored operation index. An index that is absent or unreadable
 * declares nothing to check against, so it yields none — the allowance an index compiled before the
 * index existed has always had.
 */
export function operationsFromIndex(indexJson: string | null | undefined): PolicyOperation[] {
  if (!indexJson) return [];
  try {
    return (JSON.parse(indexJson) as PolicyOperation[]).map((op) => ({
      id: op.id,
      method: op.method,
      template: op.template,
    }));
  } catch {
    return [];
  }
}

/**
 * Validates the assembled document, however it was produced (design section 5): authored, edited,
 * merged during a promotion, or resolved against the environment's global rules. Per-unit validity is
 * not enough — cross-unit constraints hold too.
 */
export function validateDocument(
  stored: Record<string, unknown>,
  opts: DocumentOptions = {},
): string[] {
  const errors: string[] = [];
  // Every unit's own value is checked as *stored*, disabled ones included: switching a policy off
  // is not licence to leave nonsense in it, and the value has to be valid on the day it is
  // switched back on.
  for (const [key, value] of Object.entries(stored)) {
    const limits = opts.resolved && (key === "rateLimit" || key === "quota") && Array.isArray(value) ? value : [value];
    for (const entry of limits) errors.push(...validateUnit(key, entry));
  }
  // The cross-unit rules are about what actually runs, so they read the document the gateway will
  // be given. A disabled rateLimit does not count against anything, and must not demand a
  // subscription key on its behalf.
  const doc = activeDocument(stored);

  // Only auth.subscriptionKey resolves to a subscription, and that is what these count against.
  const counted = (["rateLimit", "quota"] as const).filter((unit) => doc[unit] !== undefined);
  if (counted.length > 0 && doc["auth.subscriptionKey"] === undefined) {
    errors.push(
      `${counted.join(" and ")} count by "subscription", and only auth.subscriptionKey resolves to ` +
        "one, so it must be attached on the same route (directly or from a global rule)",
    );
  }

  // Every attached auth unit must pass (the gateway checks them in turn and the first refusal
  // answers), and a request carries one Authorization value. auth.basic wants it to say Basic;
  // auth.introspection, and auth.jwt on its default header, want Bearer. Beside each other no request
  // can satisfy both, and the route refuses every caller while looking configured. The real-world
  // combination run published both and got a 401 for every call (realworld/combos.ts, 2026-12-09).
  // The same one-header rule for a subscription key read from Authorization — the migrated
  // "`Authorization: Bearer <key>`" form. Beside another Authorization reader no request satisfies both.
  const keyUnit = doc["auth.subscriptionKey"] as SubscriptionKeyUnit | undefined;
  if (keyUnit?.in === "header" && String(keyUnit.name).toLowerCase() === "authorization") {
    const others = [
      doc["auth.basic"] !== undefined ? "auth.basic" : null,
      jwtOnAuthorization(doc) ? "auth.jwt" : null,
      doc["auth.introspection"] !== undefined ? "auth.introspection" : null,
    ].filter((unit): unit is string => unit !== null);
    for (const other of others) {
      errors.push(
        `auth.subscriptionKey and ${other} both read the Authorization header, and a request carries ` +
          `only one, so no caller could pass both: attach only one of them`,
      );
    }
  }

  // `${header.<name>}` reads the caller's header as sent. A header an authentication unit consumes is
  // stripped before the backend sees it unless that unit forwards it, and a template copying it
  // elsewhere would undo the strip without saying so — `forwardCredentials` is the one switch for
  // that. A framing header is no more readable than writable (`FRAMING_HEADERS`).
  const credentials = credentialHeaders(doc);
  for (const [key, value] of Object.entries(doc)) {
    for (const name of new Set(referencedHeadersDeep(value))) {
      if (FRAMING_HEADERS.includes(name)) {
        errors.push(`${key}: \${header.${name}} names a framing or encoding header, which no policy may read`);
      } else if (credentials.has(name)) {
        errors.push(
          `${key}: \${header.${name}} reads the credential ${credentials.get(name)} consumes. Set ` +
            `forwardCredentials on that unit to pass it on; a template may not copy it`,
        );
      }
    }
  }

  // The same rule for the query (review 2026-12-11 §P-T). A subscription key carried in the query is
  // taken out of the request before a template reads it, unless its unit forwards it, so
  // `${query.<key>}` would copy the very value the strip removed. Refused when saved, not left to
  // render as an empty string at the gateway.
  const queryKey = doc["auth.subscriptionKey"] as SubscriptionKeyUnit | undefined;
  if (queryKey?.in === "query" && typeof queryKey.name === "string" && queryKey.forwardCredentials !== true) {
    for (const [key, value] of Object.entries(doc)) {
      if (referencedQueriesDeep(value).includes(queryKey.name)) {
        errors.push(
          `${key}: \${query.${queryKey.name}} reads the subscription key's query parameter, which is taken ` +
            "out of the request. Set forwardCredentials on auth.subscriptionKey to pass it on; a template may not copy it",
        );
      }
    }
  }

  if (doc["auth.basic"] !== undefined) {
    if (jwtOnAuthorization(doc)) {
      errors.push(
        "auth.basic and auth.jwt both read the Authorization header, and a request carries only one, so " +
          "no caller could pass both: give auth.jwt its own headerName, or attach only one of them",
      );
    }
    if (doc["auth.introspection"] !== undefined) {
      errors.push(
        "auth.basic and auth.introspection both read the Authorization header, and a request carries " +
          "only one, so no caller could pass both: attach only one of them",
      );
    }
  }

  const errorFormat = doc.errorFormat as ErrorFormatUnit | undefined;
  if (errorFormat && opts.kind !== undefined) {
    if (errorFormat.shape === "soap-fault" && opts.kind !== "soap") {
      errors.push(`errorFormat.shape: soap-fault is only valid on a soap API (this one is "${opts.kind}")`);
    }
    if (errorFormat.shape === "jsonrpc" && opts.kind !== "mcp" && opts.kind !== "a2a") {
      errors.push(
        `errorFormat.shape: jsonrpc is only valid on an mcp or a2a API (this one is "${opts.kind}")`,
      );
    }
  }

  // Design section 5.8's exclusion table, as config errors rather than silent no-ops.
  const passthrough = doc.passthrough as PassthroughUnit | undefined;
  const transform = doc.transform as TransformUnit | undefined;
  // A cache unit on any operation counts as a cache on the route: a hit would replay a stored body in
  // place of a live stream, whichever operation the stream came from.
  const cached = doc.cache !== undefined || Object.keys(doc).some((key) => parseOperationUnitKey(key)?.unit === "cache");
  // An upgrade is a REST contract. On mcp and a2a the GET that would upgrade is not a declared method,
  // and after the upgrade no JSON-RPC message is checked against the declared selectors; on soap the
  // upgrade GET is never an operation, so the route could not upgrade at all. The gateway refuses the same.
  if (passthrough?.websocket && opts.kind !== undefined && opts.kind !== "rest") {
    errors.push(
      `passthrough.websocket: only a rest API can be upgraded (this one is "${opts.kind}"), because the ` +
        "upgrade is a REST operation and nothing checks the messages after it",
    );
  }
  // The route's validation and any one operation's own. The gateway streams whatever operation asked, so
  // an operation's unit would promise a check that never runs.
  const validating = (side: "request" | "response") =>
    Object.entries(doc)
      .filter(([key]) => key === "validate" || parseOperationUnitKey(key)?.unit === "validate")
      .map(([key, value]) => ({ key, mode: (value as ValidateUnit | null)?.[side] ?? "disabled" }))
      .filter(({ mode }) => mode !== "disabled");
  if (passthrough?.websocket) {
    for (const { key, mode } of validating("request")) {
      errors.push(
        `passthrough.websocket with ${key}.request "${mode}": after the upgrade there is no complete ` +
          "message to validate, so request validation must be disabled",
      );
    }
    if (transform && (transform.request ?? "none") !== "none") {
      errors.push("passthrough.websocket: transform.request must be none");
    }
    if (transform && (transform.response ?? "none") !== "none") {
      errors.push("passthrough.websocket: transform.response must be none");
    }
    if (cached) errors.push("passthrough.websocket: cache cannot be attached");
  }
  if (passthrough?.sse) {
    for (const { key, mode } of validating("response")) {
      errors.push(
        `passthrough.sse with ${key}.response "${mode}": response validation would have to buffer the ` +
          "stream, so it must be disabled",
      );
    }
    if (transform && (transform.response ?? "none") !== "none") {
      errors.push("passthrough.sse: transform.response must be none");
    }
    if (cached) errors.push("passthrough.sse: cache cannot be attached");
  }

  // A reshape buffers the answer, so it cannot sit on a stream; and an RPC answer is the protocol's
  // envelope, which an edit would break. The gateway refuses both (config.rs `transform_unit`).
  if (transform?.reshape !== undefined) {
    if (passthrough?.websocket || passthrough?.sse) {
      errors.push("transform.reshape: a streamed answer is never read whole, so it cannot be reshaped");
    }
    if (opts.kind !== undefined && opts.kind !== "rest" && opts.kind !== "soap") {
      errors.push(`transform.reshape: only a rest or soap API's answer can be reshaped (this one is "${opts.kind}")`);
    }
  }

  if (transform?.response === "soap-to-json" && opts.kind !== undefined && opts.kind !== "soap") {
    errors.push(`transform.response: soap-to-json is only valid on a soap API (this one is "${opts.kind}")`);
  }

  // kafkaProduce writes the upstream path, method and body itself, from the REST Proxy's v3
  // contract. A rewrite or a transform beside it would be a second author of the same request, and
  // one of them would be silently ignored — so the combination is refused rather than ordered.
  if (doc.kafkaProduce !== undefined) {
    for (const other of ["rewrite", "transform"] as const) {
      if (doc[other] !== undefined) {
        errors.push(
          `kafkaProduce and ${other} cannot both be attached: kafkaProduce owns the upstream path ` +
            `and body (the REST Proxy's produce call), so a ${other} on the same route would never apply`,
        );
      }
    }
    for (const key of Object.keys(doc)) {
      if (parseOperationUnitKey(key)?.unit === "rewrite") {
        errors.push(`kafkaProduce and ${key} cannot both be attached: kafkaProduce owns the upstream path`);
      }
    }
    if (opts.kind !== undefined && opts.kind !== "rest") {
      errors.push(`kafkaProduce: only valid on a rest API (this one is "${opts.kind}")`);
    }
    // The topic is the operation's `{topic}` path segment (kafka-rest-proxy). An operation without
    // one has nowhere to write its record, so the route would answer for a configuration the
    // control plane should never have saved. Checked here, where the contract is known, rather
    // than at the gateway, which can only refuse it.
    for (const operation of opts.operations ?? []) {
      const hasTopic = operation.template.split("/").includes("{topic}");
      if (operation.method.toUpperCase() !== "POST" || !hasTopic) {
        errors.push(
          `kafkaProduce: every operation must be POST with a {topic} path parameter, which names the ` +
            `topic its record is written to; "${operation.id}" is ${operation.method.toUpperCase()} ${operation.template}`,
        );
      }
    }
  }

  for (const key of Object.keys(doc)) {
    const scoped = parseOperationUnitKey(key);
    if ((scoped?.unit === "rateLimit" || scoped?.unit === "quota") && doc["auth.subscriptionKey"] === undefined) {
      errors.push(`${key}: counts by subscription, so auth.subscriptionKey must be attached on the route`);
    }
  }
  return errors;
}

function jwtOnAuthorization(doc: Record<string, unknown>): boolean {
  // The unit's own shape is another check's to refuse; this one only must not fall over it.
  const jwt = doc["auth.jwt"];
  return isPlainObject(jwt) && String(jwt.headerName ?? "Authorization").toLowerCase() === "authorization";
}

/**
 * Lowercased header name → the unit that reads a credential from it and strips it, on this
 * document. A unit that forwards its credential has already decided the backend may see it, so its
 * header is not listed.
 */
function credentialHeaders(doc: Record<string, unknown>): Map<string, string> {
  const found = new Map<string, string>();
  const strips = (unit: unknown) =>
    isPlainObject(unit) && unit.forwardCredentials !== true;
  const key = doc["auth.subscriptionKey"] as SubscriptionKeyUnit | undefined;
  if (key?.in === "header" && typeof key.name === "string" && strips(key)) {
    found.set(key.name.toLowerCase(), "auth.subscriptionKey");
  }
  if (strips(doc["auth.basic"])) found.set("authorization", "auth.basic");
  if (strips(doc["auth.introspection"])) found.set("authorization", "auth.introspection");
  const jwt = doc["auth.jwt"] as JwtAuthUnit | undefined;
  if (jwt !== undefined && strips(jwt)) found.set(String(jwt.headerName ?? "Authorization").toLowerCase(), "auth.jwt");
  return found;
}

/**
 * Advisory findings about a document that is nonetheless *valid*. Never blocks a write — every one
 * of them is a judgement that depends on traffic the control plane cannot see.
 */
export function lintDocument(
  doc: Record<string, unknown>,
  opts: { environment?: string; kind?: string } = {},
): string[] {
  const warnings: string[] = [];
  const concurrency = doc.concurrency as ConcurrencyUnit | undefined;
  const timeoutMs = typeof doc.timeoutMs === "number" ? doc.timeoutMs : DEFAULT_TIMEOUT_MS;
  const stated = doc.timeoutMs === undefined ? `the default ${DEFAULT_TIMEOUT_MS} ms` : `${timeoutMs} ms`;

  if (concurrency === undefined) {
    const seconds = Math.round(timeoutMs / 1000);
    warnings.push(
      `No concurrency limit. With a timeout of ${stated}, a backend that stops answering parks ` +
        `roughly one request per arriving request for ${seconds}s — at 200 calls a second that is ` +
        `${(200 * timeoutMs) / 1000} requests held at once on every instance, each holding two ` +
        `sockets. Attach "Concurrency limit" to shed at a ceiling instead, and the rest of this ` +
        `gateway keeps working when this backend does not.`,
    );
  }
  const authAttached = AUTH_UNITS.some((unit) => doc[unit] !== undefined);
  if (concurrency !== undefined && !authAttached) {
    warnings.push(
      "This route sheds at a concurrency ceiling but is open, so any caller can consume the " +
        "ceiling. A subscription key makes the traffic attributable.",
    );
  }

  const validate = doc.validate as ValidateUnit | undefined;
  if (validate && (validate.request ?? VALIDATE_DEFAULTS.request) !== "blocking") {
    warnings.push(
      `Request validation is "${validate.request}", which never rejects. It is an observation, not ` +
        "a gateway-enforced control, and this route appears in GET /api/validation/downgrades.",
    );
  }

  const cache = doc.cache as CacheUnit | undefined;
  if (cache && doc["auth.subscriptionKey"] !== undefined && cache.varyBySubscription !== true) {
    warnings.push(
      "This route caches without varying by subscription, so one consumer's response can be served " +
        "to another. Right for public reference data, wrong for anything else.",
    );
  }

  // A template that reads a caller's header (`${header.<name>}`) makes the gateway bypass its cache for the
  // route, because the cache key holds only the declared vary headers (review 2026-12-11 follow-up).
  if (cache && /\$\{\s*header\./.test(JSON.stringify(doc))) {
    warnings.push(
      "A policy template reads a caller's header, so the gateway never answers this route from its " +
        "cache. Remove the template or the cache unit.",
    );
  }

  // The gateway bypasses its cache for a request carrying Authorization or a verified client
  // certificate, and for a forwarded subscription key (data-plane-gateway, "An exchange requires
  // private handling…"). Beside a unit that demands one of those on every accepted request, the
  // cache never answers — silently, which is how the combination run found it (2026-12-09).
  if (cache) {
    const subscriptionKey = doc["auth.subscriptionKey"] as SubscriptionKeyUnit | undefined;
    const keyInAuthorization =
      subscriptionKey?.in === "header" && String(subscriptionKey.name).toLowerCase() === "authorization";
    const why = keyInAuthorization
      ? "auth.subscriptionKey reads the key from Authorization, so every accepted request carries it"
      : doc["auth.basic"] !== undefined
      ? "auth.basic makes every accepted request carry Authorization"
      : doc["auth.introspection"] !== undefined
        ? "auth.introspection makes every accepted request carry Authorization"
        : jwtOnAuthorization(doc)
          ? "auth.jwt on the Authorization header makes every accepted request carry it"
          : doc["auth.mtls"] !== undefined
            ? "auth.mtls makes every accepted request carry a client certificate"
            : subscriptionKey?.forwardCredentials
              ? "auth.subscriptionKey forwards the caller's key to the backend"
              : null;
    if (why) {
      warnings.push(
        `This route's cache will never answer: ${why}, and the gateway does not cache a private ` +
          "exchange. Remove the cache, or authenticate with something the cache can serve.",
      );
    }
  }

  const jwt = doc["auth.jwt"] as JwtAuthUnit | undefined;
  if (jwt && (!jwt.audience || jwt.audience.length === 0)) {
    warnings.push(
      "auth.jwt has no audience, so any token that issuer signs is accepted — including one minted " +
        "for a different application. Set an audience or record why not.",
    );
  }

  const mtls = doc["auth.mtls"] as MtlsAuthUnit | undefined;
  if (mtls?.acknowledgeCnOnly) {
    warnings.push(
      "This route identifies callers by certificate CN alone. The control that matters is the " +
        "breadth of the reverse proxy's client-CA bundle; the route is listed in " +
        "GET /api/governance/exceptions.",
    );
  }

  const retries = doc.retries as RetriesUnit | undefined;
  const breaker = doc.circuitBreaker as CircuitBreakerUnit | undefined;
  if (retries && breaker === undefined) {
    warnings.push(
      "Retries without a circuit breaker multiply load on a backend that is already failing. " +
        "Attach a circuit breaker so a sick backend is taken out rather than retried into.",
    );
  }
  if (isPlainObject(retries) && Array.isArray(retries.on) && retries.on.includes("timeout")) {
    warnings.push(
      "`retries.on` names `timeout`, which never causes a retry: every attempt shares the route's " +
        "`timeoutMs`, so an attempt that timed out has left no time for another. A timeout still " +
        "counts against the circuit breaker.",
    );
  }
  if (breaker && retries === undefined) {
    // The rule is in plan section 8.3: a failure is a connection error, a timeout, or a 5xx that
    // `retries.on` names. Without a `retries` unit no status is named, so a backend answering 503
    // forever never opens this breaker — which is the opposite of what attaching one looks like it
    // does. Said here rather than left to be discovered from an incident.
    warnings.push(
      "This circuit breaker will only ever open on connection errors and timeouts. A 5xx counts " +
        "as a failure when `retries.on` names it, and no retries unit is attached — so a backend " +
        "returning 503 will not trip it. Add `retries` (attempts may be 1) naming the statuses " +
        "that should count.",
    );
  }

  void opts;
  return warnings;
}

/** What a unit is *about*: the policy editor's category icon. */
export type PolicyUnitGroup = "identity" | "traffic" | "shape" | "backend" | "protocol";

/**
 * *When* a unit happens, as the policy editor sections its page: on the request before the backend
 * is called, in how the call to the backend is made, or on the response on its way back.
 */
export const POLICY_PHASES = ["inbound", "upstream", "outbound"] as const;
export type PolicyPhase = (typeof POLICY_PHASES)[number];

/**
 * Everything the platform decides about one unit, declared once.
 *
 * Adding `kafkaProduce` (commit 60f1a8a) meant editing a unit list, the
 * catalogue entry, the validator switch and the editor's own list
 * of units by pipeline phase — hand-kept lists in two files that nothing held equal. Each is
 * now a field here, and every list the rest of the system reads is derived from this one table.
 */
interface UnitSpec {
  title: string;
  group: PolicyUnitGroup;
  /**
   * Where the editor files the unit. A unit that straddles the boundary is filed where it is
   * decided: `validate` and `cache` are inbound even though both also touch the response, because
   * that is where the request either continues or does not.
   */
  phase: PolicyPhase;
  /**
   * Its position within `phase` on the editor page, which is the order the gateway runs them — a
   * list sorted alphabetically, or by when each unit was added, would teach the reader something
   * false about their own route. Spaced by ten so a new unit slots in without renumbering.
   */
  order: number;
  description: string;
  defaultValue: unknown;
  /** Which variants offer this unit. Absent means every kind. */
  appliesToKinds?: string[];
  /**
   * A per-operation override may carry it (plan `[R2-04]`). `OPERATION_OVERRIDABLE` lists these in
   * the registry's order; the pre-registry literal had its own, but only error messages ever read
   * the order, and a second ordering to keep in step is what the registry exists to remove.
   */
  overridable?: true;
  /** It authenticates the caller: "this route authenticates nobody" is asked of these (plan §6.3). */
  auth?: true;
  /**
   * The caller's side of the contract: how to present a credential and how much may be called.
   * These are what a consumer is shown of another application's policy. The rest name the owner's
   * credentials, certificates, header rules and upstream behaviour, which are how the API is wired,
   * not what it promises (api-edit-properties, "A per-environment detail is hidden from a
   * non-owner").
   */
  consumer?: true;
  /** The unit's own value check; the cross-unit rules are `validateDocument`'s. */
  validate: (value: unknown) => string[];
}

/**
 * The registry. Its insertion order is `POLICY_UNITS`' order, and so the order every derived list
 * and the validator's "known units" message are in; the editor's order is `phase` then `order`.
 */
const UNITS = {
  "auth.subscriptionKey": {
    title: "Subscription key",
    group: "identity",
    phase: "inbound",
    order: 10,
    description:
      "Attached means a subscription key is required on this route. Absent means the route is open. " +
      'With scheme "Bearer" the key is read from a header sent as "Bearer <key>", such as Authorization.',
    defaultValue: { in: "header", name: "X-Api-Key", forwardCredentials: false },
    auth: true,
    consumer: true,
    validate: validateSubscriptionKey,
  },
  "auth.basic": {
    title: "Basic authentication",
    group: "identity",
    phase: "inbound",
    order: 20,
    description:
      "HTTP Basic against one of this application's own credentials, or one an administrator " +
      "registered. The comparison is constant-time; the secret is never written into the policy.",
    defaultValue: { credentialRef: "", realm: "api" },
    auth: true,
    consumer: true,
    validate: validateBasic,
  },
  "auth.jwt": {
    title: "JWT",
    group: "identity",
    phase: "inbound",
    order: 30,
    description:
      "Verifies a bearer token against an admin-registered issuer's JWKS, with the algorithm " +
      "allowlist, audience and scopes that issuer declares. scopeMap adds per-operation scopes.",
    defaultValue: { issuerRef: "", headerName: "Authorization", scheme: "Bearer", audience: [] },
    auth: true,
    consumer: true,
    validate: validateJwt,
  },
  "auth.introspection": {
    title: "Token introspection",
    group: "identity",
    phase: "inbound",
    order: 40,
    description:
      "RFC 7662 introspection against an admin-registered issuer, with a per-instance cache whose " +
      "TTL bounds revocation lag.",
    defaultValue: { issuerRef: "", cacheTtlSec: 60 },
    auth: true,
    consumer: true,
    validate: validateIntrospection,
  },
  "auth.mtls": {
    title: "Client certificate",
    group: "identity",
    phase: "inbound",
    order: 50,
    description:
      "Reads the verified client certificate the reverse proxy passes in headers. The gateway " +
      "refuses to activate a config using this without a trusted-proxy boundary configured.",
    defaultValue: { allowedIssuers: [], allowedSubjectCns: [] },
    auth: true,
    consumer: true,
    validate: validateMtls,
  },
  ipAllow: {
    title: "IP allowlist",
    group: "identity",
    phase: "inbound",
    order: 60,
    description:
      "CIDR ranges the effective client IP must fall inside. Behind a proxy that is the rightmost " +
      "untrusted address in X-Forwarded-For, not the proxy's own.",
    defaultValue: ["10.0.0.0/8"],
    validate: validateIpAllow,
  },
  cors: {
    title: "CORS",
    group: "shape",
    phase: "inbound",
    order: 80,
    description:
      "Preflight and response headers. The headers are added to every response including the " +
      "gateway's own rejections, so a browser sees a 401 rather than an opaque CORS failure.",
    defaultValue: { origins: ["https://portal.example"], methods: ["GET"], maxAgeSec: 600 },
    validate: validateCors,
  },
  preconditions: {
    title: "Preconditions",
    group: "identity",
    phase: "inbound",
    order: 70,
    description:
      // Design section 5.2, step 10.
      "Ordered requirements on the request, checked after authentication and the limits. The first one a request fails refuses it.",
    defaultValue: [
      {
        requireHeader: { name: "X-Request-Origin", equals: "skoda-portal" },
        deny: {
          status: 403,
          reason: "Forbidden - missing or invalid X-Request-Origin header",
          body: { statusCode: 403, message: "Forbidden - missing or invalid X-Request-Origin header" },
        },
      },
    ],
    validate: validatePreconditions,
  },
  validate: {
    title: "Validation",
    group: "shape",
    phase: "inbound",
    order: 130,
    description:
      "Request and response validation against this API's own definition. Blocking by default — " +
      "this is the one unit whose absence is not 'off', it is 'at the defaults'. Downgrading " +
      "requires a reason and is listed in the governance report. Only JSON and SOAP bodies are checked: " +
      "an upload or a form is forwarded as it is, once its content type is among the accepted ones.",
    defaultValue: { request: "blocking", response: "disabled" },
    overridable: true,
    validate: (value) => validateValidate(value),
  },
  rewrite: {
    title: "Rewrite",
    group: "shape",
    phase: "inbound",
    order: 140,
    description:
      "Strip the base path, rewrite the path from the matched operation's parameters, and set or " +
      "remove query parameters. An operation may carry its own, which replaces the route's whole.",
    defaultValue: { stripBasePath: true },
    // Per operation because a migrated token service sends each of its operations to a different
    // backend path with a different query (`choose` on `context.Operation.UrlTemplate` around one
    // `rewrite-uri` each). The upstream URL is built after the operation is matched, so nothing
    // already decided has to be undone — unlike authentication (see `validateUnit`).
    overridable: true,
    validate: validateRewrite,
  },
  "headers.request": {
    title: "Request headers",
    group: "shape",
    phase: "inbound",
    order: 160,
    // The four actions are named for what they do to the header, not for the JSON key that stores
    // them: "remove, then set, then append, then skip" read as a sequence of steps rather than as
    // a choice, and nobody could tell `set` from `append` from `skip` without the pipeline source.
    description:
      "Remove a header, overwrite it, append alongside it, or set it only when it is missing. " +
      "Values may use ${...} template variables.",
    defaultValue: { set: { "X-Subscription-Name": "${subscription.name}" } },
    validate: (value) => validateHeaderRules(value, "headers.request"),
  },
  "headers.response": {
    title: "Response headers",
    group: "shape",
    phase: "outbound",
    order: 10,
    description:
      "The same four actions — remove, overwrite, append, set if missing — applied to the " +
      "response on its way out.",
    defaultValue: { set: { "X-Served-By": "integration-portal" } },
    validate: (value) => validateHeaderRules(value, "headers.response"),
  },
  transform: {
    title: "Transform",
    group: "shape",
    phase: "inbound",
    order: 170,
    description:
      // Deviation D21.
      "Convert a SOAP response body to JSON, and reshape a JSON answer: select part of it, then " +
      "remove, rename, set and shorten members by JSON Pointer. A JSON request is not turned into " +
      "SOAP: that would mean writing XML from the XSD, which the gateway does not do.",
    defaultValue: { reshape: { select: "/data/0" } },
    appliesToKinds: ["rest", "soap"],
    validate: validateTransform,
  },
  kafkaProduce: {
    title: "Kafka produce",
    group: "backend",
    // Where rewrite runs, and in its place: it writes the upstream path and body.
    phase: "inbound",
    order: 150,
    description:
      "Sends the request body to a Kafka topic through a Confluent REST Proxy. The topic is taken " +
      "from the path, the JSON body becomes the record's value, and the proxy's answer is passed " +
      "back as it is. Replaces Rewrite and Transform on the same API.",
    defaultValue: { clusterId: "" },
    appliesToKinds: ["rest"],
    validate: validateKafkaProduce,
  },
  cache: {
    title: "Response cache",
    group: "traffic",
    phase: "inbound",
    order: 120,
    description:
      "Per instance, in memory, bounded, keyed under the active config digest so activating a new " +
      "config empties it. GET and HEAD only.",
    defaultValue: { ttlSec: 60, varyBySubscription: true, downstream: "private" },
    overridable: true,
    validate: validateCache,
  },
  rateLimit: {
    title: "Rate limit",
    group: "traffic",
    phase: "inbound",
    order: 90,
    description:
      // Design section 5.7.
      "A fixed window of calls per subscription, counted by each gateway on its own — so with N " +
      "gateways running, up to N times the limit gets through in total.",
    defaultValue: {
      calls: 5,
      periodSec: 60,
      per: "instance",
      by: "subscription",
      scope: "route",
      emitHeaders: true,
    },
    overridable: true,
    consumer: true,
    validate: validateRateLimit,
  },
  quota: {
    title: "Quota",
    group: "traffic",
    phase: "inbound",
    order: 100,
    description:
      "Counted across every gateway in the environment. Each gateway adds up its own calls and " +
      "reports them every few seconds, so a caller can go over by at most a few seconds of traffic.",
    defaultValue: {
      calls: 100_000,
      periodSec: 2_592_000,
      per: "fleet",
      by: "subscription",
      scope: "product",
      emitHeaders: true,
    },
    overridable: true,
    consumer: true,
    validate: validateQuota,
  },
  timeoutMs: {
    title: "Timeout",
    group: "backend",
    phase: "upstream",
    order: 20,
    description:
      "Milliseconds for the whole upstream exchange, retries included — so attempts do not " +
      "multiply what a caller waits.",
    defaultValue: DEFAULT_TIMEOUT_MS,
    overridable: true,
    validate: validateTimeout,
  },
  retries: {
    title: "Retries",
    group: "backend",
    phase: "upstream",
    order: 30,
    description:
      "Additional attempts, each on the next backend in the pool. A request whose body was already " +
      "streamed cannot be retried, so this applies with no body or with a buffered one.",
    // No "timeout": attempts share one deadline, so a timed-out attempt leaves no time for another.
    // The value is still accepted, and inert, so documents that carry it keep their route.
    defaultValue: { attempts: 1, on: ["502", "503", "504", "connect"], idempotentOnly: true },
    validate: validateRetries,
  },
  circuitBreaker: {
    title: "Circuit breaker",
    group: "backend",
    phase: "upstream",
    order: 40,
    description:
      "Per instance, per backend. A backend that fails repeatedly is taken out and probed back in " +
      "after openSec, so one gateway's connectivity fault does not take the backend away from the others.",
    defaultValue: { failures: 5, windowSec: 60, openSec: 30, halfOpenProbes: 1 },
    validate: validateCircuitBreaker,
  },
  concurrency: {
    title: "Concurrency limit",
    group: "backend",
    phase: "inbound",
    order: 110,
    description:
      "The most requests this route may have in flight to its backends on one instance. Past it, " +
      "requests are shed with 503 and Retry-After instead of queueing. This is what stops one " +
      "slow backend from consuming the whole gateway.",
    defaultValue: { maxInFlight: 64, per: "instance", retryAfterSec: 1 },
    validate: validateConcurrency,
  },
  backendAuth: {
    title: "Backend credential",
    group: "backend",
    phase: "upstream",
    order: 10,
    description:
      "A named scheme, selected by name; the gateway implements it. Credentials come from this " +
      "application's own; anything with a URL behind it stays administrator-registered, so no " +
      "owner writes an address the gateway will call.",
    defaultValue: { type: "none" },
    validate: validateBackendAuth,
  },
  passthrough: {
    title: "Streaming",
    group: "protocol",
    phase: "upstream",
    order: 50,
    description:
      "WebSocket and SSE. The upgrade runs the whole request-side pipeline; after it, bytes are " +
      "copied and bounded in bytes and seconds, never per message.",
    defaultValue: {
      sse: true,
      streamIdleTimeoutSec: STREAM_IDLE_PRESET_SEC,
      maxConnectionSec: 3600,
      maxConcurrentConnections: 50,
    },
    validate: validatePassthrough,
  },
  errorFormat: {
    title: "Error format",
    group: "protocol",
    phase: "outbound",
    order: 20,
    description:
      "How a gateway rejection is rendered. The default is derived from the variant; attach this " +
      "unit only to override it.",
    defaultValue: { shape: "problem+json" },
    validate: validateErrorFormat,
  },
} satisfies Record<string, UnitSpec>;

export type PolicyUnitKey = keyof typeof UNITS;

const ENTRIES = Object.entries(UNITS) as Array<[PolicyUnitKey, UnitSpec]>;
const keysWhere = (test: (spec: UnitSpec) => boolean): PolicyUnitKey[] =>
  ENTRIES.filter(([, spec]) => test(spec)).map(([key]) => key);

/** Every unit in the vocabulary. Anything else in a document is refused. */
export const POLICY_UNITS: readonly PolicyUnitKey[] = keysWhere(() => true);

/** The units a per-operation override may carry (plan `[R2-04]`) — see `UnitSpec.overridable`. */
export const OPERATION_OVERRIDABLE: readonly string[] = keysWhere((spec) => spec.overridable === true);

/** Exported because "this route authenticates nobody" is asked in three places (plan §6.3). */
export const AUTH_UNITS: string[] = keysWhere((spec) => spec.auth === true);

/** What a non-owner is shown of an API's effective policy — see `UnitSpec.consumer`. */
export const CONSUMER_UNITS: readonly string[] = keysWhere((spec) => spec.consumer === true);

/** A consumer unit, or a per-operation override of one: a limit on one operation is still a limit. */
export function isConsumerUnit(unitKey: string): boolean {
  return CONSUMER_UNITS.includes(parseOperationUnitKey(unitKey)?.unit ?? unitKey);
}

/** One unit as the policy editor sees it: the registry entry without the parts only a plane runs. */
export type UnitCatalogueEntry = { key: PolicyUnitKey } & Omit<UnitSpec, "validate" | "overridable" | "auth" | "consumer">;

/**
 * Drives the policy editor in the UI (served as `meta.policyUnits`), so the form and the
 * validator cannot disagree — and, since `phase` and `order` came here from the editor's own
 * list, neither can where a unit sits on the page.
 */
export const UNIT_CATALOGUE: UnitCatalogueEntry[] = ENTRIES.map(
  ([key, { validate: _validate, overridable: _overridable, auth: _auth, consumer: _consumer, ...entry }]) => ({ key, ...entry }),
);
