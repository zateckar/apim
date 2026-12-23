/**
 * The gateway config document — the only contract between the two planes (design section 8.5).
 * The control plane owns desired state; this document is the projection the data plane serves
 * from. It is versioned: an instance refuses a `configVersion` it does not understand and keeps
 * serving what it already has.
 */
import type { ArtifactRef } from "./artifact.ts";
import type { GatewaySettings } from "./gateway-settings.ts";
import type { PolicyDocument } from "./policy.ts";
import type { A2aBinding, Lifecycle, ResourceKind, RestCall } from "./types.ts";

/** A tool a generated MCP server advertises: what `tools/list` answers, exactly. */
export interface ConfigTool {
  name: string;
  title?: string;
  description?: string;
  inputSchema: Record<string, unknown>;
}

/**
 * v3 added: the effective policy document (the environment's global rules and the resource's
 * own units, resolved), an operation index, artifact references, a backend pool with a
 * load-balancing rule and a resolved TLS mode, and the MCP/A2A projections.
 *
 * v4 adds `trustAnchors` — the environment's trust store, which is what makes G4 an environment
 * decision rather than a per-process one. An instance speaking 3 is refused, keeps serving from its
 * cache, and reports the refusal as `activationBlocked` (plan §10).
 *
 * v5 adds `logBodiesUntil` — a per-route, time-boxed instruction to capture bodies in the access
 * log. It travels in the document rather than being configured on the gateway for the same reason
 * every other decision does: an operator who could turn body capture on by editing an environment
 * variable on one instance would have turned it on somewhere nobody can see, for as long as
 * nobody notices.
 *
 * v6 adds `settings` — the gateway's own operational knobs, resolved per gateway from the fleet,
 * environment and gateway layers (`shared/gateway-settings.ts`). They were environment variables on
 * each container until now, which made a fleet's configuration the union of N compose files and
 * drift between them invisible; the argument for moving them is exactly the one v5 makes above,
 * applied to capacity rather than to body capture. `limits` stays a separate block because it comes
 * from `INTEGRATIONS_FILE` rather than from the database; the two should converge.
 *
 * v7 adds the generated MCP server (mcp-from-rest): `ConfigOperation.rest`, the HTTP request a tool
 * call becomes, and `ConfigRoute.mcp.generated`, the server's identity and tool list, which the gateway
 * answers `initialize` and `tools/list` from. An instance that spoke 6 would serve such a route as a
 * passthrough — forwarding the JSON-RPC call to the REST backend — which is a wrong answer rather than
 * a refusal, so the change cannot be made compatibly and the version has to move.
 *
 * v8 adds the policy forms the migrated estate's expressions became: the `${header.<name>}` template
 * family, `auth.subscriptionKey.scheme`, `operations["<id>"].rewrite` and `transform.reshape`. Three of
 * them an instance speaking 7 would refuse by name, which is safe; the template it would render as an
 * empty string and send on — a backend called with `grant_type=` instead of the caller's grant — which
 * is a wrong answer rather than a refusal, and so the version moves.
 */
export const CONFIG_VERSION = 8;
// Optional poll envelope only. Older gateways still consume the same v8 document.
export const DIAGNOSTIC_POLL_VERSION = 9;

/**
 * The most of any one body that reaches an access-log line, while `logBodiesUntil` is open.
 *
 * Here rather than in the gateway because both planes state it: the gateway enforces it on every
 * captured body, and the control plane tells whoever opens a window what they are about to get. A
 * number the portal promised and the gateway did not honour would be worse than no number, so
 * there is one.
 *
 * 8 KiB is enough of a body to see the shape of a request that went wrong, and small enough that a
 * capture window cannot turn the log index into a copy of the traffic.
 */
export const MAX_LOGGED_BODY_BYTES = 8 * 1024;

export interface ConfigSoapOperation {
  /** May legitimately be `""` — see ApiOperation.soapAction. */
  soapAction: string;
  /** `{namespace}LocalName` of the body's first child. */
  element: string;
  operationId: string;
}

/**
 * Routing and selection only, never schemas. Design section 8.7 keeps compiled validators on a
 * separate channel; this index is small, and it is what SOAPAction agreement, per-operation policy
 * and validation all resolve against.
 */
export interface ConfigOperation {
  id: string;
  method: string;
  /** Path template as declared, relative to the route's base path. */
  template: string;
  /** SOAP: `{ns}Local` of the body's first child. */
  element?: string;
  soapAction?: string;
  /** MCP tool or A2A method — the selector for a single-endpoint variant. */
  selector?: string;
  summary?: string;
  /**
   * A generated MCP tool's REST request (mcp-from-rest). Present only on a tool call of a generated
   * server; the gateway sends the arguments here, and no other operation carries it.
   */
  rest?: RestCall;
  /** Why this operation is or is not validated (plan `[R1-14]`, `[R1-15]`). */
  schemaState: "ok" | "no-schema" | "unsupported-schema";
}

export interface BackendEntry {
  url: string;
  /** 1–10, expanded into the round-robin rotation. */
  weight?: number;
  /** An exception for this backend alone, in a pool of several. Absent, the route's `tls` applies. */
  tls?: ConfigBackendTls;
}

/**
 * Design section 5.4: verified by default, and the only way to relax it is an admin-created,
 * dated `tls_exception`. `expiresAt` travels so the instance stops honouring it on its own clock
 * even with the control plane unreachable — without that, fail-static config would hold an
 * exception open through an outage.
 */
export interface ConfigBackendTls {
  mode: "verify" | "pin" | "skip-hostname" | "insecure";
  pinThumbprint?: string;
  expiresAt?: string;
  exceptionId?: string;
  reason?: string;
}

export interface ConfigBackend {
  pool: BackendEntry[];
  rule: "round-robin" | "failover";
  /** A `certificate` id, fetched over the instance channel (design section 8.7). */
  clientCertRef?: string;
  tls: ConfigBackendTls;
}

export interface ConfigRoute {
  resourceId: string;
  resourceName: string;
  /** Consumer-visible version. Two versions are two resources, two routes (plan section 8). */
  apiVersion: string;
  kind: ResourceKind;
  revisionId: string;
  rev: number;
  /** `*` matches any host. */
  host: string;
  basePath: string;
  /** Global across the chain: design section 6.1's per-environment tier does not include it. */
  lifecycle: Lifecycle;
  sunsetAt: string | null;
  productIds: string[];
  backend: ConfigBackend;
  /** The EFFECTIVE document: every level resolved, so the gateway never learns there were levels. */
  policy: PolicyDocument;
  operations: ConfigOperation[];
  /** Compiled validators to fetch before this config may be activated (design section 8.7). */
  artifacts: ArtifactRef[];
  /**
   * Capture request and response bodies in this route's access-log lines until this instant
   * (ISO-8601), then stop. Absent means the ordinary state: no bodies, ever.
   *
   * The instant travels rather than a flag, for the reason `ConfigBackendTls.expiresAt` does: the
   * instance stops on its own clock, so a control-plane outage cannot leave a debugging window
   * open indefinitely on a fleet nobody can reach.
   */
  logBodiesUntil?: string;
  soap?: { version: "1.1" | "1.2"; operations: ConfigSoapOperation[] };
  mcp?: {
    protocolVersion: string;
    /**
     * Present on a generated MCP server (mcp-from-rest). The gateway answers `initialize` and
     * `tools/list` itself from this, and turns each `tools/call` into the REST request its operation
     * carries. A passthrough server has no such block: its manifest is the upstream's to answer.
     */
    generated?: {
      serverInfo: { name: string; version?: string };
      tools: ConfigTool[];
    };
  };
  a2a?: { cardPath: string; cardPublic: boolean; card: A2aBinding };
}

export interface ConfigSubscription {
  id: string;
  /** sha256 of each active key. Plaintext keys never leave the control plane. */
  keyHashes: string[];
  productId: string;
  productName: string;
  applicationId: string;
  applicationName: string;
  /** `<application> -> <product>`, what ${subscription.name} renders to. */
  subscriptionName: string;
}

/**
 * Design section 5.1's `always` block, as admin ceilings. They travel in the config document
 * rather than being configured on the gateway, so there is one place that defines them and no
 * way for the two planes to drift apart on what "too deep" means.
 */
export interface ConfigLimits {
  xml: {
    maxPrefixBytes: number;
    maxDepth: number;
    maxElements: number;
    maxBytes: number;
    contentTypes: string[];
  };
  /** Per-route `validate` values are clamped to these (design section 11). */
  validation: {
    maxBodyBytes: number;
    minSampleRate: number;
  };
}

/** A client identity the gateway may present to a backend; the key is fetched separately. */
export interface ConfigCertificate {
  id: string;
  name: string;
  thumbprint: string;
  notAfter: string;
}

/**
 * A certificate authority this environment trusts (design section 5.4 rung 1, plan §8.2). The PEM
 * travels inline: a CA certificate is 1–2 KiB, so the artifact channel — which exists because
 * schemas reach megabytes — would buy activation-gating complexity for nothing.
 *
 * `notAfter` travels for the same reason `ConfigBackendTls.expiresAt` does: the instance drops an
 * expired anchor on its own clock, so fail-static config cannot keep a dead CA alive through a
 * control-plane outage.
 */
export interface ConfigTrustAnchor {
  id: string;
  name: string;
  thumbprint: string;
  notAfter: string;
  pem: string;
}

/**
 * The admin-registered references a policy may name (design section 5.3, 5.5). An owner writes
 * `issuerRef: "vwidp-dev"`; what that resolves to is here, and only for the references this
 * environment's routes actually use — so the blast radius of the document is the estate that is
 * actually configured, not the whole integrations file.
 */
export interface ConfigIssuer {
  issuer: string;
  jwksUrl?: string;
  algorithms: string[];
  audienceDefault?: string[];
  introspectionUrl?: string;
  /** `user:pass` for the introspection call. Present only when introspection is in use. */
  introspectionCredential?: string;
}

export interface ConfigTokenProvider {
  tokenUrl: string;
  grant: "client_credentials";
  scope?: string;
  skewSec?: number;
  /** `client_id:client_secret`. The gateway must present it, so a hash would not do. */
  credential: string;
}

export interface ConfigReferences {
  issuers: Record<string, ConfigIssuer>;
  tokenProviders: Record<string, ConfigTokenProvider>;
  /** `appId` and `appKey` for a `hmac-sa-key-lite` scheme, per environment (design section 5.5). */
  hmacSchemes: Record<string, { appId: string; appKey: string }>;
  /**
   * sha256 of a shared secret, for the comparisons the gateway only has to *check*: `auth.basic`
   * and `requireHeader.credentialRef`. A hash is enough there, so a hash is what travels
   * (plan `[R1-09]`).
   */
  secretHashes: Record<string, string>;
  /** Plaintext, and only for the references the gateway must *present* to a backend. */
  secrets: Record<string, string>;
}

export interface GatewayConfig {
  configVersion: number;
  environment: string;
  digest: string;
  generatedAt: string;
  limits: ConfigLimits;
  /**
   * v6: this gateway's operational settings, already resolved. The layers they were resolved from
   * do not travel — the instance is handed values, never a precedence rule to apply, which is what
   * keeps "the data plane never decides anything" true of its own configuration too.
   */
  settings: GatewaySettings;
  routes: ConfigRoute[];
  subscriptions: ConfigSubscription[];
  certificates: ConfigCertificate[];
  /** v4/G4: the environment's trust store, live anchors only. Empty for an estate with none. */
  trustAnchors: ConfigTrustAnchor[];
  references: ConfigReferences;
  /**
   * Routes that could not be rendered, and why. A route whose effective policy document is
   * invalid is **omitted** rather than served: an API that does not answer is visible, an API
   * answering under a document nobody validated is not (plan `[R4-02]`).
   */
  errors: Array<{ resourceId: string; resourceName: string; detail: string }>;
}
