import { browserStorage } from "./lib/storage";
import { clearPlaygroundHistory } from "./lib/kafka";
import type { AttentionRow } from "../../shared/attention.ts";
import type { BlockedRoute } from "../../shared/deny-rules.ts";
import type { ModelDiff } from "../../shared/diff.ts";
import type { SettingDef, SettingScope, SettingSource, SettingValue } from "../../shared/gateway-settings.ts";
import type { NginxLimits } from "../../shared/nginx.ts";
import type { OwnerMay } from "../../shared/policy-resolve.ts";
import type { UnitCatalogueEntry } from "../../shared/policy.ts";
import type { HistogramBucket, LogEntry } from "../../shared/logs.ts";
import type { FormOperation, FormSubscription, PlaygroundGateway } from "../../shared/playground.ts";
import type { IntegrationEventState, Lifecycle, OperationState, ResourceKind, SubscriptionState } from "../../shared/types.ts";

/*
 * The server's own declarations, re-exported under the names the screens already import from here.
 * A shape the control plane declares as a named type is imported rather than copied: a copy is a
 * second place for a field to go missing, and `ReleasePlan` had already drifted when this was done.
 * What is still declared below is what the control plane builds as an anonymous object literal.
 */
export type { AttentionRow, BlockedRoute, ModelDiff };
export type { SettingDef, SettingScope, SettingSource, SettingValue };
export type { ValidationCounters } from "../../shared/telemetry.ts";
export type { PolicyPlanEntry as PlanEntry, ReleaseDryRun, ReleasePlan } from "../../shared/promotion.ts";
export type { FormOperation, FormParameter, FormSubscription, PlaygroundGateway } from "../../shared/playground.ts";
export type { LogEntry };
export type { HistogramBucket as LogBucket };
export type {
  ComponentStatus,
  EnvironmentRollup,
  EnvironmentVerdict,
  HealthItem,
  HealthSnapshot,
  SyntheticsBucket,
  SyntheticsMonitor,
  SyntheticsSnapshot,
} from "../../shared/health.ts";

/**
 * One place that talks to the control plane. The session cookie is httpOnly, so there is no
 * token handling here; the browser adds `Origin` on writes, which is what the CSRF check reads.
 */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly title: string,
    readonly detail: string,
    /**
     * The whole `problem+json` body. The control plane spreads an `extra` into it — `fix`,
     * `conflictsWith`, `missing` — and those are the difference between a sentence naming the
     * remedy and a control that goes there.
     */
    readonly problem: Record<string, unknown> = {},
  ) {
    super(detail || title);
  }
}

/** Where the control plane says this refusal is fixed, when it says so (`extra.fix`). */
export interface Fix {
  screen: string;
  resourceId?: string;
  environment?: string;
}

export function fixOf(err: unknown): Fix | null {
  if (!(err instanceof ApiError)) return null;
  const fix = err.problem.fix;
  if (!fix || typeof fix !== "object") return null;
  const screen = (fix as Record<string, unknown>).screen;
  return typeof screen === "string" ? ({ ...fix } as Fix) : null;
}

/**
 * The two refusals that mean this browser no longer has a session: `no_session`, which the router
 * answers when a session has passed either bound or been revoked, and `session_expired`, which the
 * OIDC claims refresh answers when the identity provider has ended its own. `auth-oidc.ts` has said
 * since v5 that the SPA "knows what to do with that code"; until now it did not, and an expiry
 * arrived as `401 Unauthorized: sign in first` on whichever screen happened to be polling.
 *
 * `bad_credentials` is deliberately not on the list — a 401 from the sign-in form is an answer, not
 * an expiry, and treating it as one would re-render the screen the user is already on. Neither is
 * the 503 `auth_backend_unavailable`: a provider outage must not sign the whole estate out.
 */
const SESSION_LOST_CODES = new Set(["no_session", "session_expired"]);

export function isSessionLost(err: unknown): boolean {
  return (
    err instanceof ApiError && err.status === 401 && SESSION_LOST_CODES.has(String(err.problem.code))
  );
}

const sessionLostListeners = new Set<() => void>();

/**
 * Told when a request comes back saying the session is gone. `App` is the only subscriber: it
 * renders the sign-in screen in place of the portal, which unmounts every screen — and with them
 * the tickers that would otherwise keep the storm of 401s going behind it.
 */
export function onSessionLost(listener: () => void): () => void {
  sessionLostListeners.add(listener);
  return () => {
    sessionLostListeners.delete(listener);
  };
}

/** What a status means when neither HTTP/2 nor the body says so. */
const STATUS_TITLE: Record<number, string> = {
  502: "Bad Gateway",
  503: "Service Unavailable",
  504: "Gateway Timeout",
};

/** A `problem+json` body, as far as this client reads it. */
type Problem = { title?: string; detail?: string; code?: string; [field: string]: unknown };

/**
 * A refused response as an error, and the one place that notices the session has gone.
 *
 * Every client goes through it: `portal/client.ts` had a reading of its own, so a write after the
 * session ended showed a 401 beside its button instead of the sign-in screen, and a proxy's error
 * page failed as a JSON syntax error that hid the status (review 2026-12-23, Low).
 *
 * A body that is not a problem document was not written by the control plane. Its text is kept when
 * it is a sentence and dropped when it is a page: the Health screen printed a proxy's whole HTML
 * document in its banner during the outage it exists for (§H8).
 */
export function refusal(response: Pick<Response, "status" | "statusText">, text: string): ApiError {
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  // Whatever the body was, only the fields a refusal reads are taken from it; anything else stays in `problem`.
  const problem = (data && typeof data === "object" ? data : {}) as Problem;
  const plain = data === null && text.trim() !== "" && text.length <= 300 && !text.trim().startsWith("<");
  const error = new ApiError(
    response.status,
    problem.title ?? (response.statusText || STATUS_TITLE[response.status] || "Request failed"),
    problem.detail ?? (plain ? text.trim() : "The answer carried no explanation. It may have come from a proxy in front of the portal."),
    problem,
  );
  // Announced before it is thrown, so the caller's own `catch` still runs and still renders the
  // refusal it was written to render. Nothing here decides what happens next; `App` does.
  if (isSessionLost(error)) for (const listener of sessionLostListeners) listener();
  return error;
}

async function request<T>(
  method: string,
  path: string,
  options: { body?: unknown; ifMatch?: string; raw?: boolean } = {},
): Promise<T> {
  const headers: Record<string, string> = {};
  if (options.body !== undefined) headers["content-type"] = "application/json";
  if (options.ifMatch) headers["if-match"] = options.ifMatch;

  const response = await fetch(path, {
    method,
    headers,
    credentials: "same-origin",
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });

  if (response.status === 204) return undefined as T;
  const text = await response.text();
  if (!response.ok) throw refusal(response, text);
  if (options.raw) return text as unknown as T;
  return answer(response, text) as T;
}

/** A successful answer's body. One that is not JSON was not the control plane's, so it is a failure. */
export function answer(response: Pick<Response, "status">, text: string): unknown {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    throw new ApiError(response.status, "Unreadable answer", "The answer was not from the control plane. A proxy in front of the portal may have replaced it.");
  }
}

export const api = {
  get: <T,>(path: string) => request<T>("GET", path),
  getText: (path: string) => request<string>("GET", path, { raw: true }),
  post: <T,>(path: string, body?: unknown) => request<T>("POST", path, { body }),
  put: <T,>(path: string, body?: unknown, ifMatch?: string) => request<T>("PUT", path, { body, ifMatch }),
  patch: <T,>(path: string, body: unknown, ifMatch?: string) =>
    request<T>("PATCH", path, { body, ifMatch }),
  del: <T,>(path: string) => request<T>("DELETE", path),
};

/** Both the portal and the forced password change screen end the same session. */
export async function signOut() {
  clearPlaygroundHistory(browserStorage());
  return api.post<{ endSessionUrl?: string }>("/api/auth/logout");
}

// ------------------------------------------------------------------ shapes we read

export interface User {
  id: string;
  name: string;
  roles: string[];
  applications: string[];
  isAdmin: boolean;
  /** v5: which directory authenticated this person, and what they are called in it. */
  provider?: string;
  username?: string;
  email?: string | null;
  /** Where the admin flag came from, so a screen can explain a demotion that changes nothing. */
  adminFrom?: "local" | "idp" | "both" | null;
}

export interface Meta {
  environments: Array<{
    environment: string;
    instances: number;
    liveInstances: number;
    /**
     * The gateway's published hostname — the reverse proxy in front of the replicas, and the only
     * gateway address a consumer is ever given. `null` until an administrator sets one.
     */
    publicUrl?: string | null;
    gateways?: Array<{ label: string; url: string }>;
    /**
     * The gateways an API can be published on here — the localities, not the replicas. Named
     * apart from `gateways` above, which is the playground's list of places to send a request and
     * has meant that since v4.
     */
    localities?: Locality[];
  }>;
  chain: string[];
  /** The stages with a Kafka cluster, in chain order — TEST and PROD; there is no DEV one. */
  kafkaChain: string[];
  kinds: string[];
  /** The closed policy vocabulary, served rather than bundled (`UNIT_CATALOGUE` in `shared/policy.ts`). */
  policyUnits: UnitCatalogueEntry[];
  authProviders: string[];
  publicUrl: string;
  telemetryRetentionHours: number;
}

// ------------------------------------------------------------------ v5: who you are

/**
 * `GET /api/auth/providers` — the whole pre-session surface, and deliberately tiny. Until v5 the
 * sign-in screen read the development user list off `/api/meta`, which is why that endpoint was
 * public — and it carries every gateway URL the playground may use.
 */
export interface AuthProviders {
  providers: string[];
  oidc: { label: string } | null;
  devUsers: Array<{ id: string; name: string; role: string; applications: string[] }>;
  passwordMinLength: number;
}

export interface ApplicationMembership {
  applicationId: string;
  applicationName: string;
  /** `idp` came from a token's group claim; `local` was granted in this portal. */
  source: "idp" | "local";
  grantedBy: string | null;
  grantedByName?: string | null;
  grantedAt: string | null;
  sourceGroup: string | null;
}

/** `GET /api/me`. Answers for an anonymous caller too, with `user: null` and no 401. */
export interface Me {
  user: User | null;
  applications?: ApplicationMembership[];
  mustChangePassword?: boolean;
  /** No refresh token, so the roles on screen are the ones from sign-in until the next one. */
  claimsStale?: boolean;
  /** Groups the token carried that map to no application — the Applications screen offers to create them. */
  unmappedGroups?: string[];
  /** The token carried no groups at all: a claim-path problem, not a missing-application one. */
  noGroupsInToken?: boolean;
}

export interface SessionView {
  id: string;
  provider: string;
  createdAt: string;
  lastSeenAt: string | null;
  expiresAt: string;
  userAgent: string | null;
  current: boolean;
}

export interface DirectoryUser {
  id: string;
  provider: string;
  username: string;
  email: string | null;
  displayName: string;
  role: "member" | "admin";
  /** What applies, which is the OR of the role set here and the one the token last carried. */
  effectiveRole: "member" | "admin";
  adminFrom: "local" | "idp" | "both" | null;
  disabled: boolean;
  mustChangePassword: boolean;
  /** Null for anybody who is not a local account: there is no password here to have or to lack. */
  hasPassword: boolean | null;
  lockedUntil: string | null;
  createdAt: string;
  createdBy: string;
  lastLoginAt: string | null;
  applications: number;
}

export interface DirectoryUserDetail extends DirectoryUser {
  memberships: ApplicationMembership[];
  sessions: SessionView[];
  note?: string | null;
}

export interface ApplicationRow {
  id: string;
  name: string;
  mine: boolean;
  members: number;
  /** Admin-only: which identity provider group grants this application. */
  sourceGroup?: string | null;
}

export interface ApplicationDetail {
  id: string;
  name: string;
  sourceGroup?: string | null;
  owns: { resources: number; products: number; subscriptions: number; certificates: number; processes: number };
  members: Array<{
    userId: string;
    displayName: string;
    source: "idp" | "local";
    grantedBy: string | null;
    grantedByName: string | null;
    grantedAt: string | null;
  }>;
}

export interface Resource {
  suspended?: boolean;
  kafkaTopic?: string | null;
  id: string;
  kind: string;
  name: string;
  applicationId: string;
  apiVersion: string;
  /** `<application>/<name>` — the version family this resource is a member of. */
  family: string;
  lifecycle: string;
  sunsetAt: string | null;
  updatedAt: string;
  etag: string;
  capabilities: string[];
  // The Catalog's metadata, on the resource it describes (goal G6). `visibility` also decides
  // whether an A2A agent's card is served publicly, so it is not only presentation.
  summary: string | null;
  description: string | null;
  tags: string[];
  docsUrl: string | null;
  icon: string | null;
  visibility: string;
  /** Where an MCP server or A2A agent was discovered from — the URL `regenerate` re-reads. */
  discoveryUrl: string | null;
  /** Environments currently serving this version. Present on the list, absent on the detail. */
  liveIn?: string[];
}

export interface Revision {
  id: string;
  rev: number;
  version_digest: string;
  original_format: string;
  frozen_at: string | null;
  created_by: string;
  created_at: string;
}

export interface Release {
  id: string;
  environment: string;
  state: string;
  reason: string | null;
  rev: number;
  released_by: string;
  released_at: string;
}

// PlanEntry (as PolicyPlanEntry) and ReleasePlan are the server's own declarations, imported at the
// top of this file from `shared/promotion.ts` — the UI's copy had drifted (no `resourceId`,
// `revisionId`, `skipChain`), which is exactly the defect a shared type prevents.

// ------------------------------------------------------------------ telemetry (plan G4)

export interface TelemetryTotals {
  requests: number;
  ok: number;
  gatewayRejections: number;
  upstreamErrors: number;
  /** Requests a gateway counted without their outcome, past its cap on series. */
  unclassified: number;
  /** Over the requests whose outcome is known; null when there are requests and none is. */
  errorRate: number | null;
  bytesIn: number;
  bytesOut: number;
  avgMs: number | null;
  maxMs: number;
  p50Ms: number | null;
  p95Ms: number | null;
  p99Ms: number | null;
  /**
   * What the gateway itself added, as against `p50Ms`/`p95Ms`/`p99Ms`, which are what the caller
   * waited for. `duration − backend` subtracted per request on the instance and bucketed there, so
   * these are percentiles of the difference rather than a difference of percentiles.
   */
  gatewayP50Ms: number | null;
  gatewayP95Ms: number | null;
  gatewayP99Ms: number | null;
  /** How many of `requests` carry that attribution — see the note on the screen. */
  gatewayAttributed: number;
  avgBackendMs: number | null;
  backendCount: number;
  approximate: boolean;
}

export interface TelemetrySummary {
  environment: string;
  sinceMin: number;
  totals: TelemetryTotals;
  series: Array<{
    windowStart: string;
    requests: number;
    ok: number;
    gatewayRejections: number;
    upstreamErrors: number;
    p95Ms: number | null;
  }>;
  outcomes: Array<{ outcome: string; count: number }>;
  statuses: Array<{ status: number; count: number }>;
  truncated: boolean;
}

export interface TelemetryResourceRow extends TelemetryTotals {
  resourceId: string;
  name: string;
  apiVersion: string | null;
  kind: string | null;
}

export interface TelemetryConsumerRow extends TelemetryTotals {
  subscriptionId: string;
  application: string;
  product: string;
}

export interface TelemetryInstanceRow extends TelemetryTotals {
  instanceId: string;
  name: string;
  configDigest: string | null;
  lastSeenAt: string | null;
  revoked: boolean;
  share: number;
  process: {
    rssBytes?: number;
    cpuUserMs?: number;
    uptimeSec?: number;
    requestsTotal?: number;
    droppedSeries?: number;
    droppedWindows?: number;
  } | null;
}

export interface EnvironmentsView {
  chain: string[];
  items: Array<{
    environment: string;
    hasTarget: boolean;
    enforce: boolean;
    paused: boolean;
    instances: number;
    liveInstances: number;
    maxInstances: number;
    publicUrl: string | null;
    label: string | null;
    /** Every gateway an API in this environment can be published on. */
    gateways: Locality[];
  }>;
}

/** `GET /api/gateways` — the admin screen that adds, publishes and removes a gateway. */
/** One address a gateway answers on, and who can reach it. */
export interface GatewayAddress {
  network: "internet" | "intranet";
  url: string;
}

/** A gateway an API can be published on: one environment, one locality, one or two addresses. */
export interface Locality {
  nginx?: NginxLimits | null;
  name: string;
  label: string | null;
  addresses: GatewayAddress[];
  paused: boolean;
}

export interface GatewayRow {
  nginx?: NginxLimits | null;
  environment: string;
  name: string;
  id: string;
  adapter: string;
  label: string | null;
  publicUrl: string | null;
  intranetUrl: string | null;
  addresses: GatewayAddress[];
  enforce: boolean;
  paused: boolean;
  replicas: number;
  liveReplicas: number;
  maxReplicas: number;
  /** How many APIs are published on it — what makes removing one a decision rather than a click. */
  published: number;
}

// ------------------------------------------------------------------ gateway settings

// `SettingScope`, `SettingValue`, `SettingDef` and `SettingSource` are `shared/gateway-settings.ts`'s
// own declarations, imported at the top of this file — the label and one-line purpose on a
// `SettingDef` are already that module's, for the reason a route's title comes from `lib/routes.ts`.

export interface GatewaySettingsModel {
  defs: Record<string, SettingDef>;
  scopes: SettingScope[];
  environments: string[];
  gateways: Array<{
    id: string;
    environment: string;
    name: string;
    label: string | null;
  }>;
  overrides: Array<{
    scope: SettingScope;
    scopeId: string;
    key: string;
    value: SettingValue;
    setAt: string;
    setBy: string;
  }>;
  /** What each layer resolves to, so inheritance is rendered without a call per gateway. */
  effective: {
    fleet: Record<string, SettingSource>;
    environments: Record<string, Record<string, SettingSource>>;
    gateways: Record<string, Record<string, SettingSource>>;
  };
}

export interface Product {
  id: string;
  name: string;
  applicationId: string;
  members: Array<{ id: string; name: string; kind?: string; kafkaTopic?: string | null; apiVersion?: string }>;
  capabilities: string[];
}

export interface Application {
  id: string;
  name: string;
  applicationId: string;
  capabilities: string[];
}

export interface SubscriptionKey {
  which: "primary" | "secondary";
  /** Null when the slot is empty. A key that does not exist has no age and no deadline. */
  mintedAt: string | null;
  ageDays: number | null;
  /** Projected, not promised: the estate's policy may be changed and the date moves with it. */
  expiresAt: string | null;
  /** Recorded, unlike `expiresAt` — this one is a thing that happened. */
  expiredAt: string | null;
  status: "absent" | "ok" | "ageing" | "expired";
}

export interface Subscription {
  suspended?: boolean;
  id: string;
  productId: string;
  applicationId: string;
  environment: string;
  /** One of the seven `SUBSCRIPTION_STATES`, so `subscriptionChip` is total over it. */
  state: SubscriptionState;
  applicationName?: string;
  productName?: string;
  /** What the consumer said they need it for, when they asked — the publisher approves against it. */
  purpose?: string | null;
  createdAt?: string | null;
  /** When either key was last rotated — "when was this last touched", not "how old is the key". */
  keyRotatedAt: string | null;
  /**
   * The two slots, each with its own age and deadline.
   *
   * Two entries, always, so the secondary's absence is a state rather than a missing row: a
   * subscription has a secondary only once somebody has rotated into it, and `status: "absent"` is
   * how the screen knows to offer minting one rather than showing an age of zero.
   */
  keys?: SubscriptionKey[];
  /**
   * Which side of it you are. A subscription has two, and the same row means "our application
   * calls their product" to one application and the reverse to the other — so a list that did not say
   * which would be a list of rows nobody can read.
   */
  viewerIs?: "consumer" | "publisher" | "other";
  /** `read`+`delete` for a publisher: they may end it, and may not reach into it for the keys. */
  capabilities?: string[];
}

// ------------------------------------------------------------------ the Catalog (goal G6)

export interface MarketCard {
  id: string;
  kind: string;
  name: string;
  title: string;
  apiVersion: string;
  icon: string | null;
  summary: string | null;
  tags: string[];
  /** Null for a row published before the taxonomy existed; the catalog files those under Other. */
  domain: string | null;
  subdomain: string | null;
  applicationId: string;
  lifecycle: string;
  visibility: string;
  environments: string[];
  /** Visible to the caller only because they own it. The card says so rather than implying it. */
  unpublished: boolean;
  /** The Kafka topic this API produces to, when it was generated from one (kafka-rest-proxy). */
  kafkaTopic?: string | null;
  operationCount: number;
  subscriberCount: number;
  subscribed: boolean;
  products: Array<{ id: string; name: string; lifecycle: string; summary: string | null }>;
  updatedAt: string;
}

export interface MarketListingDetail extends MarketCard {
  description: string | null;
  docsUrl: string | null;
  operations: Array<{
    id: string;
    name: string;
    title?: string;
    method?: string;
    path?: string;
    summary: string | null;
    soapAction?: string;
    inputSchema?: Record<string, unknown> | null;
    tags?: string[];
    examples?: string[];
  }>;
  endpoints: Array<{
    environment: string;
    host: string;
    basePath: string;
    live: boolean;
    /** Every address it answers at here — one per address of every gateway it is published on. */
    urls: Array<{
      gateway: string;
      label: string | null;
      network: "internet" | "intranet";
      url: string;
    }>;
  }>;
  example: { environment: string; language: string; text: string } | null;
  versions: Array<{ id: string; api_version: string; lifecycle: string }>;
  traffic: Array<{ windowStart: string; requests: number }>;
  mcp?: { protocolVersion: string; serverInfo: { name: string; version?: string } };
  a2a?: {
    protocolVersion: string;
    skills: Array<{ id: string; name: string; description?: string; tags: string[] }>;
    capabilities: Record<string, boolean>;
    cardPath: string;
  };
}

export interface MarketFacets {
  kinds: Array<{ value: string; count: number }>;
  tags: Array<{ value: string; count: number }>;
  applications: Array<{ value: string; count: number }>;
  environments: Array<{ value: string; count: number }>;
  /**
   * Every domain in the taxonomy, in taxonomy order, whether or not anything is filed under it —
   * plus `other` last for what predates the taxonomy. Topics are counted separately because they
   * are the same estate but a different kind of thing to subscribe to.
   */
  domains: Array<{ value: string; count: number; topics: number }>;
  total: number;
  /** The facet counts are over a bounded scan, so they can be a floor rather than a total. */
  truncated: boolean;
}

export interface SubscriptionUsage {
  id: string;
  state: string;
  environment: string;
  windows: Array<{
    scopeKind: string;
    scopeId: string;
    periodSec: number;
    windowStart: string;
    used: number;
    limit?: number;
    resetsInSec: number;
  }>;
  rejections: Record<string, number>;
  note: string;
}

// ------------------------------------------------------------------ global rules

export interface GlobalPolicyView {
  environment: string;
  /** In order: where two of them set the same thing, the later one decides. */
  rules: Array<{
    id: string;
    unit: string;
    value: unknown;
    ownerMay: OwnerMay;
    enabled: boolean;
    /** The display name, resolved by the control plane — a member cannot read the directory. */
    updatedByName: string;
    updatedAt: string;
    /** How many APIs have a setting of their own that this rule holds down. */
    overrules: number;
    skipped: Array<{ resourceId: string; resourceName: string; reason: string }>;
    /** The parts a later rule decides instead; `by` is its policy type, or `null` for the platform. */
    shadowed: Array<{ label: string; by: string | null }>;
    exceptions: Array<{
      resourceId: string;
      resourceName: string;
      kind: "off" | "value";
      value?: unknown;
      reason: string;
      createdByName: string;
      createdAt: string;
    }>;
  }>;
  affectedResources: number;
  types: Array<{ unit: string; canBeStricter: boolean; ownerMay: OwnerMay }>;
  warnings: string[];
  canEdit: boolean;
}

/** One API's policy: the document that runs, and which rule or owner each part of it came from. */
export interface EffectivePolicyView {
  environment: string;
  document: Record<string, unknown>;
  disabled: string[];
  own: Record<string, unknown>;
  rules: Array<{
    id: string;
    unit: string;
    value: unknown;
    ownerMay: OwnerMay;
    state: "applies" | "off" | "skipped" | "covered";
    exception: { kind: "off" | "value"; reason: string; createdBy: string; createdAt: string; globalValue: unknown } | null;
    reason: string | null;
  }>;
  /** The API's own settings that are stored and do not run, because a global rule decides them. */
  overruled: Array<{ unit: string; label: string; value: unknown; rule: string; ruleUnit: string; why: "fixed" | "limit" }>;
  platform: Record<string, unknown>;
  warnings: string[];
  /**
   * The caller does not own the API, so only the units a consumer acts on are here — how to
   * authenticate and how much may be called — and `warnings` is empty.
   */
  redacted?: true;
}

/** One limit, or several where the environment and the API each set one. All of them apply. */
export interface CallLimit {
  calls: number;
  periodSec: number;
  scope?: string;
}

export function callLimits(document: Record<string, unknown> | null | undefined, unit: "rateLimit" | "quota"): CallLimit[] {
  const value = document?.[unit];
  return value === undefined || value === null ? [] : ((Array.isArray(value) ? value : [value]) as CallLimit[]);
}

// ------------------------------------------------------------------ trust (design section 5.4)

export interface CertificateRow {
  id: string;
  applicationId: string;
  name: string;
  thumbprint: string;
  subject: string;
  issuer: string;
  notBefore: string;
  notAfter: string;
  usage: string;
  createdBy: string;
  createdAt: string;
  expiresInDays: number;
  expired: boolean;
  usedBy: Array<{ resourceId: string; resourceName: string; environment: string }>;
}

export interface TlsExceptionRow {
  id: string;
  resourceId: string;
  resourceName: string;
  environment: string;
  backendUrl: string | null;
  mode: string;
  pinThumbprint: string | null;
  reason: string;
  createdBy: string;
  /** The display name, resolved by the control plane — a member cannot read the directory. */
  createdByName?: string;
  createdAt: string;
  expiresAt: string;
  revokedAt: string | null;
  live: boolean;
  expiresInDays: number;
}

// `BlockedRoute` is `shared/deny-rules.ts`'s own declaration, imported at the top of this file.

export interface DenyRuleRow {
  id: string;
  /** `null` applies to every environment. */
  environment: string | null;
  /** `null` matches both schemes. */
  scheme: "http" | "https" | null;
  hostPattern: string;
  ports?: number[];
  portRange?: [number, number];
  reason: string;
  createdBy: string;
  /** The display name, resolved by the control plane — a member cannot read the directory. */
  createdByName?: string;
  createdAt: string;
  blocking: BlockedRoute[];
}

/** The rule the platform states about its own address. Listed, never removable. */
export type PlatformDenyRule = Omit<DenyRuleRow, "createdBy" | "createdAt">;

export interface DenyRuleList {
  items: DenyRuleRow[];
  platformRules: PlatformDenyRule[];
  maxRules: number;
}

export interface GovernanceReport {
  denyRules: Array<{
    id: string;
    environment: string | null;
    scheme: "http" | "https" | null;
    hostPattern: string;
    reason: string;
    platform: boolean;
    blocking: BlockedRoute[];
  }>;
  blockedRoutes: Array<BlockedRoute & { hostPattern: string; reason: string }>;
  tlsExceptions: Array<{
    id: string;
    resourceId: string;
    resourceName: string;
    environment: string;
    backendUrl: string;
    mode: string;
    reason: string;
    createdBy: string;
    /** The display name, resolved by the control plane — a member cannot read the directory. */
    createdByName?: string;
    expiresAt: string;
    expiresInDays: number;
  }>;
  cnOnlyRoutes: Array<{ resourceId: string; resourceName: string; environment: string }>;
  /** The APIs an administrator excused from a global rule, or gave another value. */
  ruleExceptions: Array<{
    ruleId: string;
    unit: string;
    kind: "off" | "value";
    environment: string;
    resourceId: string;
    resourceName: string;
    reason: string;
    createdByName: string;
    createdAt: string;
  }>;
  clientCaBundle: { description?: string; issuers?: string[] } | null;
}

export interface FleetHealth {
  environment: string;
  adapter: string;
  enforce: boolean;
  paused: boolean;
  configDigest: string;
  routes: number;
  subscriptions: number;
  liveInstances: number;
  /** Replicas that are not revoked, and how many of those are behind or not reporting. */
  expectedInstances: number;
  behindInstances: number;
  publicUrl: string | null;
  label: string | null;
  inSync: boolean;
  staleAfterSec: number;
  instances: Array<{
    id: string;
    name: string;
    environment: string;
    /** Which of the environment's gateways this replica belongs to. */
    gateway: string;
    targetId: string;
    configDigest: string | null;
    lastSeenAt: string | null;
    revoked: boolean;
    stale: boolean;
    /** Whatever the instance last reported: process gauges, `activationBlocked`, `validation`. */
    process: Record<string, unknown> | null;
  }>;
  /** Per locality, because that is where a disagreement between replicas actually lives. */
  gateways: Array<{
    name: string;
    label: string | null;
    addresses: GatewayAddress[];
    paused: boolean;
    configDigest: string;
    routes: number;
    replicas: number;
    liveReplicas: number;
    expectedReplicas: number;
    behindReplicas: number;
    inSync: boolean;
    behind: string[];
  }>;
}

// `ValidationCounters` is `shared/telemetry.ts`'s own declaration, imported at the top of this file.

export interface DowngradeReport {
  items: Array<{
    resourceId: string;
    resourceName: string;
    kind: string;
    environment: string;
    request: string;
    response: string;
    downgradeReason: string | null;
    updatedBy: string;
    /** The display name, resolved by the control plane — a member cannot read the directory. */
    updatedByName?: string;
    updatedAt: string;
  }>;
  /** Operations no state can validate — an unsupported keyword or an unimplemented WSDL construct. */
  unvalidatable: Array<{
    resourceId: string;
    resourceName: string;
    operationId: string;
    schemaState: string;
  }>;
}

// ------------------------------------------------------------------ the dashboard (goal G2)

/**
 * `GET /api/dashboard`. One block per hat, from one request, so two numbers on one page cannot
 * disagree about what "now" means (plan §6.1). `AttentionRow` is imported from `shared/` rather
 * than re-declared: the control plane's closed vocabulary is the contract, and a second copy of it
 * here is a second place for a code to go missing.
 */
export interface DashboardTraffic {
  requests: number;
  ok: number;
  gatewayRejections: number;
  upstreamErrors: number;
  unclassified: number;
  errorRate: number | null;
  bytesIn: number;
  bytesOut: number;
  avgMs: number | null;
  maxMs: number;
  p50Ms: number | null;
  p95Ms: number | null;
  p99Ms: number | null;
  gatewayP50Ms: number | null;
  gatewayP95Ms: number | null;
  gatewayP99Ms: number | null;
  gatewayAttributed: number;
  avgBackendMs: number | null;
  backendCount: number;
  approximate: boolean;
  truncated: boolean;
  series: Array<{
    windowStart: string;
    requests: number;
    ok: number;
    gatewayRejections: number;
    upstreamErrors: number;
    p95Ms: number | null;
  }>;
  /** Null when retention cannot cover two windows — never a number computed over a short one. */
  previous: TelemetryTotals | null;
}

export interface DashboardQuota {
  limit: number | null;
  used: number;
  fraction: number | null;
  resetsInSec: number | null;
  periodSec: number | null;
}

/** `GET /api/dashboard/resources` — one row per API the application publishes (workspace-api-catalog). */
export interface ResourceHealth {
  applicationId: string;
  environment: string;
  sinceMin: number;
  sparkPoints: number;
  /** False when the caller may not read this application's traffic; the zeros are the scope's, not the APIs'. */
  visible: boolean;
  truncated: boolean;
  items: Array<{
    resourceId: string;
    name: string;
    apiVersion: string;
    kind: string;
    requests: number;
    gatewayRejections: number;
    upstreamErrors: number;
    /** Null when there is no traffic: a share of nothing is not 0%. */
    gatewayRejectedShare: number | null;
    upstreamFailedShare: number | null;
    series: number[];
  }>;
}

export interface Dashboard {
  generatedAt: string;
  environment: string;
  sinceMin: number;
  /** False exactly when `owner.traffic.previous` is null, so one meaning has one field. */
  trendAvailable: boolean;
  /** Which blocks have data — not which screens exist (`[P1-26]`). */
  hats: string[];
  owner: {
    apis: {
      total: number;
      byLifecycle: Record<string, number>;
      liveByEnvironment: Record<string, number>;
    };
    traffic: DashboardTraffic;
    topApis: Array<{
      resourceId: string;
      kind?: string | null;
      name: string;
      requests: number;
      ok: number;
      gatewayRejections: number;
      upstreamErrors: number;
      errorRate: number | null;
      p95Ms: number | null;
    }>;
    attention: AttentionRow[];
    attentionTruncated: number;
  };
  consumer: {
    applications: Array<{ id: string; name: string; applicationId: string; subscriptions: number }>;
    subscriptions: Array<{
      id: string;
      name: string;
      environment: string;
      state: string;
      productId: string;
      /** Null when this subscription has no quota — a different statement from "0 of 0". */
      quota: DashboardQuota | null;
      keyAgeDays: number;
      keyRotatedAt: string | null;
    }>;
    subscriptionsTruncated: number;
    attention: AttentionRow[];
    attentionTruncated: number;
  };
  platform: {
    environments: Array<{
      environment: string;
      hasTarget: boolean;
      instances: number;
      live: number;
      inSync: boolean;
      configDigest: string | null;
      activeTlsExceptions: number;
      trustAnchors: number;
      expiringAnchors: number;
      configErrors: number;
    }>;
    attention: AttentionRow[];
    attentionTruncated: number;
    /** Null for a non-admin: absent rather than empty, which would read as "nothing is wrong". */
    admin: { failedJobs: number; staleReleases: number; downgrades: number } | null;
  };
  /** Present only on an estate this application has not started using yet. */
  startHere: AttentionRow[] | null;
}

// ------------------------------------------------------------------ the playground (goal G1)

export interface PlaygroundEntry {
  name: string;
  value: string;
  enabled?: boolean;
}

export interface PlaygroundResponse {
  request: {
    method: string;
    path: string;
    query: string;
    /** The key is never in here, by construction on the server (plan §5.2). */
    headers: Record<string, string>;
    gateway: PlaygroundGateway;
    keyKind: "primary" | "secondary" | "none";
    subscriptionId: string | null;
    droppedHeaders: string[];
    warnings: string[];
  };
  response: {
    status: number | null;
    statusText: string | null;
    durationMs: number;
    headers: Record<string, string>;
    body: string | null;
    encoding: "utf-8" | "base64";
    truncated: boolean;
    bytes: number;
    /** A transport outcome — no response at all — rather than a status. Shown, not thrown. */
    error: string | null;
  };
  note: string;
}

export interface PlaygroundHistoryEntry {
  id: string;
  environment: string;
  subscriptionId: string | null;
  keyKind: string;
  operationId: string | null;
  method: string;
  path: string;
  query: PlaygroundEntry[];
  headers: Record<string, string>;
  body: string | null;
  gateway: string;
  status: number | null;
  statusText: string | null;
  durationMs: number | null;
  responseHeaders: Record<string, string> | null;
  responsePreview: string | null;
  responseEncoding: string | null;
  responseTruncated: boolean;
  error: string | null;
  createdAt: string;
  /** Whether it can be loaded back into the form, and why not. */
  replayable: boolean;
  reason: string | null;
}

export interface PlaygroundHistory {
  resourceId: string;
  items: PlaygroundHistoryEntry[];
  retentionDays: number;
  cap: number;
}

// `FormParameter`, `FormOperation` and `PlaygroundGateway` are `shared/playground.ts`'s own
// declarations, imported at the top of this file — that module also has `FormSubscription`, which
// `PlaygroundForm.subscriptions` below uses in place of its former hand-copied inline shape.

/**
 * `GET /api/playground/form`. Everything the console needs to draw the form, resolved from the
 * revision this environment is actually serving — so an operation it offers is one the send will
 * accept, and a refusal here is the refusal the send would have given.
 */
export interface PlaygroundForm {
  resourceId: string;
  resourceName: string;
  apiVersion: string;
  kind: string;
  environment: string;
  rev: number;
  host: string;
  basePath: string;
  /**
   * Every address this API answers at in this environment, best first: the published hostnames of
   * the gateways it is on, then the individual replicas behind them. `label` is what the send
   * names, and the console shows the whole URL it composes rather than a bare path.
   */
  gateways: PlaygroundGateway[];
  /** Null when this route accepts anonymous traffic — a fact worth seeing, not an omission. */
  key: { in: string; name: string } | null;
  subscriptions: FormSubscription[];
  /** A key is required and the caller's applications hold none: the one control is "subscribe". */
  needsSubscription: boolean;
  operations: FormOperation[];
  agentCard: { path: string } | null;
  streaming: { kind: string; command: string } | null;
  warnings: string[];
  limits: {
    maxBodyBytes: number;
    maxResponseBytes: number;
    timeoutMs: number;
    ratePerMin: number;
    historyPerResource: number;
    historyRetentionDays: number;
  };
  note: string;
}

// ------------------------------------------------------------------ revisions (goal G3)

export interface RevisionRow {
  id: string;
  rev: number;
  versionDigest: string;
  originalFormat: string;
  originalBytes: number;
  artifactDigest: string | null;
  operations: number;
  schemaStates: { ok: number; "no-schema": number; "unsupported-schema": number };
  frozenAt: string | null;
  prunedAt: string | null;
  /** `upload` | `url` | `discovery` | `copied` | `corrected`. */
  source: string;
  sourceDetail: string | null;
  createdBy: string;
  createdAt: string;
  releasedIn: Record<string, "live" | "previously" | "never">;
  /** What may be done with it, so the screen does not re-derive the same three rules. */
  editable: boolean;
  diffable: boolean;
}

export interface RevisionList {
  /** The number of the revision live in each environment, on whichever page it is. */
  live: Record<string, number>;
  resourceId: string;
  items: RevisionRow[];
  nextCursor: string | null;
}

export interface RevisionDiff extends ModelDiff {
  from: { id: string; rev: number; resourceId: string; versionDigest: string };
  to: { id: string; rev: number; resourceId: string; versionDigest: string };
}

// ------------------------------------------------------------------ trust anchors (goal G4)

export interface TrustAnchorRow {
  id: string;
  environment: string;
  name: string;
  subject: string;
  issuer: string;
  thumbprint: string;
  notBefore: string;
  notAfter: string;
  expiresInDays: number;
  expired: boolean;
  live: boolean;
  /** Null when a stored anchor no longer parses — the list still renders, saying what it can. */
  selfSigned: boolean | null;
  keyAlgorithm: string | null;
  addedBy: string;
  addedAt: string;
  removedAt: string | null;
  /** Where the same certificate is live already, so "copy to TEST" is an informed decision. */
  alsoLiveIn: string[];
}

export interface TrustAnchorCopy {
  fromEnvironment: string;
  environment: string;
  copy: Array<{ id: string; name: string; subject: string; thumbprint: string; notAfter: string }>;
  skipped: Array<{ id: string; reason: string }>;
  applied: boolean;
  created?: string[];
}

export interface TrustAnchorList {
  environment: string;
  maxAnchors: number;
  items: TrustAnchorRow[];
  note: string;
}

export interface TrustAnchorPreview {
  subject: string;
  issuer: string;
  thumbprint: string;
  notBefore: string;
  notAfter: string;
  expiresInDays: number;
  ca: boolean;
  selfSigned: boolean;
  keyAlgorithm: string;
}

// --------------------------------------------------------------------------- request logs (ELK)

// `LogEntry` is `shared/logs.ts`'s own declaration, imported at the top of this file. The control
// plane does not store these — it reads them from the log index, and `provider`/`simulated` on the
// envelope below say which index answered. Every screen that shows them has to show that too:
// simulated traffic that looks like observation is worse than none.

export interface LogWindow {
  from: string;
  to: string;
}

/**
 * An hour in which one API's request and response bodies are written into its log lines as well.
 *
 * Off by default and never longer than `maxMinutes`, because a body is the one part of a call that
 * carries whatever the caller put in it. The row survives the window — `revokedAt` is set rather
 * than the row being deleted — so the screen can show that bodies *were* captured, when, and on
 * whose word.
 */
export interface BodyCaptureWindow {
  id: string;
  resourceId: string;
  resourceName: string;
  applicationId: string;
  environment: string;
  reason: string;
  openedBy: string;
  openedAt: string;
  expiresAt: string;
  revokedAt: string | null;
  live: boolean;
  /** Zero once the window is spent, never negative — so a countdown cannot run backwards. */
  remainingSec: number;
}

export interface BodyCapturePage {
  items: BodyCaptureWindow[];
  /** The longest window the control plane will open, and the cap on each captured body. */
  maxMinutes: number;
  maxBytes: number;
}

export interface LogPage {
  items: LogEntry[];
  total: number;
  /** The index caps how deep it will count; past the cap `total` is a floor rather than a count. */
  totalIsLowerBound: boolean;
  simulated: boolean;
  /** Some shards of the index failed inside a 200; the rows are what the healthy ones held. */
  partial: string | null;
  provider: "elk" | "mock";
  window: LogWindow;
  nextCursor: string | null;
}

// `LogBucket` (`HistogramBucket` in `shared/logs.ts`) is re-exported above under the name this
// screen already imports.

export interface LogHistogram {
  buckets: HistogramBucket[];
  intervalSec: number;
  simulated: boolean;
  partial: string | null;
  provider: "elk" | "mock";
  window: LogWindow;
}

// ------------------------------------------------------------------ the health screen

// `ComponentStatus`, `HealthItem`, `EnvironmentVerdict`, `EnvironmentRollup`, `HealthSnapshot`,
// `SyntheticsBucket`, `SyntheticsMonitor` and `SyntheticsSnapshot` are `shared/health.ts`'s own
// declarations, re-exported above under the names these screens already import.

// ------------------------------------------------------------------ the workspace, activity and approvals

/** `GET /api/resources/:id/editor`. Everything an API workspace is drawn from (operations.ts). */
export interface EditorAnswer {
  resource: {
    id: string;
    name: string;
    kind: ResourceKind;
    applicationId: string;
    applicationName: string;
    apiVersion: string;
    suspended: boolean;
    description: string | null;
    docsUrl: string | null;
    domain: string | null;
    subdomain: string | null;
    /** The topic a Kafka HTTP proxy is generated from; set, the workspace is the proxy's page. */
    kafkaTopic: string | null;
    platformRole: string | null;
    etag: string;
    canEdit: boolean;
    /** One sentence on why `canEdit` is false; null when it is true. */
    editReason: string | null;
  };
  environment: string;
  /** Null until the API is published in this environment. */
  settings: EditorSettings | null;
  published: boolean;
  /** The Kafka stages this proxy is published in, for its stage switcher. */
  stages: string[];
  kafka: { topic: string; topicId: string | null; certificateValid: boolean } | null;
  /** Null until published, and redacted for a reader who does not own the API. */
  policy: EffectivePolicyView | null;
  /** The saved definition text; null when no revision is served here. */
  definition: string | null;
  validation: Array<{ id: string; method: string; template: string; selector?: string; schemaState: string }>;
  products: Array<{ id: string; name: string; lifecycle: string }>;
  versions: Array<{ id: string; apiVersion: string; lifecycle: Lifecycle }>;
}

/**
 * The served configuration of one API in one environment. A reader who does not own the API gets
 * only the address and the gateways: `backend`, `policy` and `redacted` say which of the rest is held back.
 */
export interface EditorSettings {
  host: string;
  basePath: string;
  gateways: string[];
  backend?: {
    pool: Array<{ url: string; weight?: number }>;
    rule?: string;
    clientCertRef?: string | null;
  };
  policy?: Record<string, unknown>;
  redacted?: true;
}

/** `GET /api/operations`: one change in the activity list, as `operationView` answers it. */
export interface OperationView {
  id: string;
  applicationId: string;
  actor: string;
  kind: string;
  resourceId: string;
  /** Null when the resource has been deleted since the change was made. */
  resourceName?: string | null;
  resourceKind: string | null;
  environment: string;
  state: OperationState;
  error: string | null;
  attempts: number;
  createdAt: string;
  updatedAt: string;
  result: unknown;
}

/** `GET /api/credentials`: one credential the application holds in an environment (credentials.ts). */
export interface CredentialRow {
  id: string;
  applicationId: string;
  environment: string;
  name: string;
  kind: string;
  principal: string | null;
  note: string | null;
  ref: string;
  createdBy: string;
  createdAt: string;
  rotatedAt: string | null;
  /** Where the credential is named: one entry per policy unit that refers to it. */
  usedBy: Array<{ resourceId: string | null; resourceName: string; unitKey: string }>;
}

/** `GET /api/integration-events`: one event, with the access request it decides when it is SkoNET's (integrations.ts). */
export interface IntegrationEventView {
  id: string;
  application_id: string;
  integration: string;
  kind: string;
  subject: string;
  state: IntegrationEventState;
  attempts: number;
  created_at: string;
  updated_at: string;
  approval: {
    environment: string;
    name: string;
    state: SubscriptionState;
    principal?: string | null;
    authType?: string | null;
    operations?: string[];
  } | null;
  payload: { consumer?: string; purpose?: string | null; [field: string]: unknown };
  result: unknown;
}
