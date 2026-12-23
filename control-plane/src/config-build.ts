import { readSource, type StoredText } from "./revision-source.ts";
import { sha256Hex } from "../../shared/canonical.ts";
import { documentDigest } from "./config-text.ts";
import type { ArtifactRef } from "../../shared/artifact.ts";
import { readBackendPool } from "../../shared/backend.ts";
import { matchingDenyRule, type DenyRule } from "./egress.ts";
import { denyRulesFor } from "./deny-rules.ts";
import {
  CONFIG_VERSION,
  type BackendEntry,
  type ConfigBackend,
  type ConfigBackendTls,
  type ConfigCertificate,
  type ConfigLimits,
  type ConfigOperation,
  type ConfigReferences,
  type ConfigRoute,
  type ConfigSoapOperation,
  type ConfigSubscription,
  type GatewayConfig,
} from "../../shared/config-doc.ts";
import {
  activeDocument,
  parseAppCredentialRef,
  parseOperationUnitKey,
  validateDocument,
  VALIDATE_DEFAULTS,
  type BackendAuthUnit,
  type ErrorFormatUnit,
  type KafkaProduceUnit,
  type PolicyDocument,
  type PreconditionsUnit,
  type ValidateSample,
  type ValidateUnit,
} from "../../shared/policy.ts";
import type { ApiModel, Lifecycle, ResourceKind } from "../../shared/types.ts";
import { RPC_KINDS } from "../../shared/types.ts";
import { decrypt, hashKey } from "./crypto.ts";
import type { DB } from "./db.ts";
import {
  DEFAULT_VALIDATION_CEILINGS,
  DEFAULT_XML_LIMITS,
  resolveSecret,
  type Integrations,
} from "./egress.ts";
import { credentialVault, EMPTY_VAULT, type CredentialVault } from "./credentials.ts";
import { effectiveDocument, resolveApi, resourceUnits } from "./globals.ts";
import { foreignCredentialRefs } from "./policy-authority.ts";
import { settingsFor } from "./settings.ts";
import { liveAnchorsFor } from "./trust-store.ts";
import { isPlatformRef, KAFKA_PROXY_ROLE } from "../../shared/kafka-proxy.ts";

interface RouteRow {
  resource_id: string;
  resource_name: string;
  /** The owning application: the one any `app:` reference on this route has to name (§P1). */
  application_id: string;
  api_version: string;
  kind: string;
  lifecycle: string;
  sunset_at: string | null;
  visibility: string;
  revision_id: string;
  rev: number;
  model: StoredText | null;
  index_json: StoredText | null;
  artifact_digest: string | null;
  host: string;
  base_path: string;
  backend_json: string;
  generated_from: string | null;
  platform_role: string | null;
  kafka_topic: string | null;
}

interface SubscriptionRow {
  id: string;
  product_id: string;
  application_id: string;
  application_name: string;
  product_name: string;
  primary_key_enc: string;
  secondary_key_enc: string | null;
  primary_key_expired_at: string | null;
  secondary_key_expired_at: string | null;
}

export function policyFor(db: DB, resourceId: string, environment: string): PolicyDocument {
  return effectiveDocument(db, resourceId, environment);
}

/**
 * Who may produce to each of a stage's topics through the shared Kafka proxy: the principals of its
 * active WRITE grants, by how they authenticate (kafka-rest-proxy, "The shared proxy produces only
 * for a topic's writers"). A topic with none is absent, and its records are refused. A grant from
 * before principals stands for nothing (kafka-broker.ts, `aclBindingsFor`), so it admits nobody.
 *
 * Read live on every render of the shared proxy's route; schema-025 marks that route whenever a
 * grant changes, so the incremental build renders it again.
 */
export function kafkaWriters(db: DB, environment: string): Record<string, { subjects: string[]; clients: string[] }> {
  const rows = db
    .query<{ topic: string; auth_type: string; principal: string }, [string]>(
      `SELECT t.name AS topic, a.auth_type, a.principal
         FROM kafka_access a JOIN kafka_topic t ON t.id = a.topic_id
        WHERE t.environment = ? AND t.state <> 'deleted' AND a.state = 'active' AND a.operation = 'write'
          AND a.principal IS NOT NULL AND a.auth_type IN ('mtls', 'oauth')
        ORDER BY t.name, a.principal`,
    )
    .all(environment);
  // A prototype-less table: a topic may be named `constructor`, `toString` or `__proto__` (shared/kafka.ts
  // admits them), and a `{}` would answer those names with an inherited property and throw while
  // rendering (review 2026-12-11 §K8). The same reason every map here keyed by a name is one.
  const writers: Record<string, { subjects: string[]; clients: string[] }> = Object.create(null);
  for (const row of rows) {
    const entry = (writers[row.topic] ??= { subjects: [], clients: [] });
    const list = row.auth_type === "mtls" ? entry.subjects : entry.clients;
    if (!list.includes(row.principal)) list.push(row.principal);
  }
  return writers;
}

export function productIdsFor(db: DB, resourceId: string): string[] {
  return db
    .query<{ product_id: string }, [string]>(
      "SELECT product_id FROM product_member WHERE resource_id = ? ORDER BY product_id",
    )
    .all(resourceId)
    .map((r) => r.product_id);
}

/**
 * The default is resolved here, once, and written explicitly into every route — so the data plane
 * never computes a default and the wire contract carries no implicit values (review V3-03).
 * An attached `errorFormat` unit overrides it.
 */
function errorFormatFor(kind: string, model: ApiModel | null, policy: PolicyDocument): ErrorFormatUnit {
  if (policy.errorFormat) return policy.errorFormat;
  if (kind === "soap") return { shape: "soap-fault", soapVersion: model?.soap?.version ?? "1.1" };
  if (RPC_KINDS.includes(kind as ResourceKind)) return { shape: "jsonrpc" };
  return { shape: "problem+json" };
}

/**
 * Design section 5.1's defaults, resolved here rather than in the gateway, and clamped by the
 * admin ceilings of section 11 — so one API's policy cannot commandeer the instance, and a route
 * with **no `validate` unit attached still validates**, which is what "blocking by default" means.
 */
function validateFor(
  kind: string,
  policy: PolicyDocument,
  ceilings: ConfigLimits["validation"],
  instanceXml: ConfigLimits["xml"],
): ValidateUnit {
  const attached = policy.validate ?? {};
  const websocket = policy.passthrough?.websocket === true;
  const rpc = RPC_KINDS.includes(kind as ResourceKind);

  const request = websocket ? "disabled" : (attached.request ?? VALIDATE_DEFAULTS.request);
  const response = attached.response ?? VALIDATE_DEFAULTS.response;

  const bodyCeiling = rpc ? VALIDATE_DEFAULTS.rpcMaxBodyBytes : VALIDATE_DEFAULTS.maxBodyBytes;
  const always = attached.always ?? {};
  const maxBodyBytes = Math.min(always.maxBodyBytes ?? bodyCeiling, ceilings.maxBodyBytes);

  const defaultContentTypes =
    kind === "soap" ? instanceXml.contentTypes : ["application/json", "application/*+json"];

  const resolved: ValidateUnit = {
    request,
    response,
    headers: attached.headers ?? VALIDATE_DEFAULTS.headers,
    body: attached.body ?? VALIDATE_DEFAULTS.body,
    always: {
      contentType: always.contentType ?? defaultContentTypes,
      maxBodyBytes,
      maxDepth: Math.min(always.maxDepth ?? VALIDATE_DEFAULTS.maxDepth, instanceXml.maxDepth),
      json: {
        maxArrayLength: always.json?.maxArrayLength ?? VALIDATE_DEFAULTS.maxArrayLength,
        duplicateKeys: always.json?.duplicateKeys ?? VALIDATE_DEFAULTS.duplicateKeys,
      },
      xml: {
        maxElements: Math.min(
          always.xml?.maxElements ?? VALIDATE_DEFAULTS.maxElements,
          instanceXml.maxElements,
        ),
      },
    },
    ...(attached.downgradeReason ? { downgradeReason: attached.downgradeReason } : {}),
  };

  // Sampling exists only in warning mode, and its rate is clamped from below so a route cannot
  // sample so rarely that the observation means nothing.
  if (request === "warning" || response === "warning") {
    const sample: Partial<ValidateSample> = attached.sample ?? {};
    resolved.sample = {
      alwaysUnderBytes: sample.alwaysUnderBytes ?? VALIDATE_DEFAULTS.alwaysUnderBytes,
      rate: Math.max(sample.rate ?? VALIDATE_DEFAULTS.sampleRate, ceilings.minSampleRate),
      coldStart: sample.coldStart ?? VALIDATE_DEFAULTS.coldStart,
      onFailureEscalateSec: sample.onFailureEscalateSec ?? VALIDATE_DEFAULTS.onFailureEscalateSec,
      key: sample.key ?? ["operation", "subscription"],
    };
  }
  return resolved;
}

function soapIndexFor(model: ApiModel | null): ConfigRoute["soap"] {
  if (!model?.soap) return undefined;
  const operations: ConfigSoapOperation[] = model.operations
    .filter((op) => op.inputElement !== undefined)
    .map((op) => ({
      soapAction: op.soapAction ?? "",
      element: op.inputElement!,
      operationId: op.operationId,
    }))
    .sort((a, b) => a.element.localeCompare(b.element));
  return { version: model.soap.version, operations };
}

/**
 * Design section 5.4: verified by default, and the only way to relax it is an admin-created,
 * dated `tls_exception`. `expiresAt` travels so the instance self-expires on its own clock even
 * with the control plane unreachable and the config served from the fail-static cache.
 *
 * A `backend_url` of NULL covers every backend in the binding's pool; a value covers exactly one.
 * Where several apply, the **narrowest** wins, then the one expiring soonest — an exception should
 * never be broader or longer-lived than somebody asked for.
 *
 * One naming a single backend travels on that pool entry. It used to become the whole route's policy,
 * so an exception for one member switched verification off for the others too (review 2026-12-23, round
 * 2). A pool of one keeps it on the route, where every gateway has always read it; an older gateway
 * ignores an entry's own and verifies, which refuses that backend rather than trusting another.
 */
function backendTlsFor(db: DB, resourceId: string, environment: string, now: string, pool: BackendEntry[]): Pick<ConfigBackend, "pool" | "tls"> {
  const rows = db
    .query<
      {
        id: string;
        backend_url: string | null;
        mode: string;
        pin_thumbprint: string | null;
        reason: string;
        expires_at: string;
      },
      [string, string, string]
    >(
      `SELECT id, backend_url, mode, pin_thumbprint, reason, expires_at
         FROM tls_exception
        WHERE resource_id = ? AND environment = ? AND revoked_at IS NULL AND expires_at > ?
        ORDER BY (backend_url IS NULL), expires_at`,
    )
    .all(resourceId, environment, now);
  const policy = (row: (typeof rows)[number] | undefined): ConfigBackendTls => row === undefined ? { mode: "verify" } : {
    mode: row.mode as ConfigBackendTls["mode"],
    ...(row.pin_thumbprint ? { pinThumbprint: row.pin_thumbprint } : {}),
    expiresAt: row.expires_at,
    exceptionId: row.id,
    reason: row.reason,
  };
  const whole = rows.find((row) => row.backend_url === null);
  const own = (url: string) => rows.find((row) => row.backend_url === url);
  if (pool.length === 1) return { pool, tls: policy(own(pool[0]!.url) ?? whole) };
  return {
    pool: pool.map((entry) => {
      const row = own(entry.url);
      return row ? { ...entry, tls: policy(row) } : entry;
    }),
    tls: policy(whole),
  };
}

/**
 * The one hour in which this route's bodies are written to the access log, or `undefined` for the
 * default — which is never.
 *
 * Same shape as `backendTlsFor` above and for the same reason: the *instant* travels, not a flag, so the
 * gateway closes the window on its own clock. A fleet serving its last config through a
 * control-plane outage stops capturing when the hour is up rather than when it next hears
 * otherwise, which is the property that makes a temporary window actually temporary.
 *
 * The narrowest live window is not a question here the way it is for TLS — a resource has at most
 * one open window per environment, because the endpoint refuses to open a second — but ordering by
 * `expires_at DESC` is still right: if a database somehow holds two, the honest answer is the one
 * a reader of the screen would have been shown.
 */
function logBodiesUntilFor(
  db: DB,
  resourceId: string,
  environment: string,
  now: string,
): string | undefined {
  const row = db
    .query<{ expires_at: string }, [string, string, string]>(
      `SELECT expires_at
         FROM body_capture
        WHERE resource_id = ? AND environment = ? AND revoked_at IS NULL AND expires_at > ?
        ORDER BY expires_at DESC
        LIMIT 1`,
    )
    .get(resourceId, environment, now);
  return row?.expires_at;
}

/**
 * The bundle a route needs before it may serve. `''` is the sentinel for "compiled, and this
 * contract declares no schemas", which is why an empty digest yields no reference.
 *
 * A digest the `artifact` table no longer holds still travels. Dropping it would be a fail-open:
 * the revision says it has a validator, the instance would receive a config referencing none, and
 * `validate: blocking` would then validate nothing while reporting success. Sending it means the
 * instance's fetch 404s and it refuses to activate — loudly, which is the correct direction for a
 * control plane whose own storage has lost a row.
 */
function artifactsFor(db: DB, digest: string | null, resourceKind: string): ArtifactRef[] {
  if (!digest) return [];
  const row = db
    .query<{ digest: string; kind: string; size_bytes: number }, [string]>(
      "SELECT digest, kind, size_bytes FROM artifact WHERE digest = ?",
    )
    .get(digest);
  if (row) {
    return [{ digest: row.digest, kind: row.kind as ArtifactRef["kind"], sizeBytes: row.size_bytes }];
  }
  return [
    {
      digest,
      // Informational only — the instance fetches by digest. Inferred from the variant so the
      // reference is still well formed.
      kind: resourceKind === "soap" ? "xsd-set" : "json-schema",
      sizeBytes: 0,
    },
  ];
}

/**
 * Desired state for one environment, rendered as the wire contract of design section 8.5.
 *
 * Only the single `converged` release per (resource, environment) reaches the fleet, which is
 * what makes "publish" mean something: an edited but unreleased revision is invisible here.
 * Policy, routes and bindings are read live, because they are per-environment state edited in
 * place (design section 6.1) and reach the fleet on the next poll with no release.
 *
 * `targetId` narrows the answer to one gateway. Since v8 an environment may hold several — a
 * managed one in the cloud, an on-premise one — and an API says which of them it is published on;
 * a gateway that was handed the environment's whole route table would serve routes nobody chose to
 * put there, and the selection would be a label rather than a fact. Omitting it asks the other
 * question, "what does this environment serve anywhere", which is what the admin config projection
 * and the readiness checks want.
 */
export function buildRoutes(
  db: DB,
  environment: string,
  limits: ConfigLimits,
  denyRules: DenyRule[],
  targetId?: string,
  at = new Date(),
  // One API's route, for a caller that asks "does this one build" — the reconciler. Every row is
  // built independently of the others, so narrowing the query changes nothing about the answer for
  // that row, and a thousand-route environment no longer builds a thousand to find one.
  resourceId?: string,
  // Optional verification sink. It receives each independently rendered route in wire order.
  verifiedRoute?: (route: ConfigRoute, index: number) => ConfigRoute,
): { routes: ConfigRoute[]; errors: GatewayConfig["errors"] } {
  const rows = routeRows(db, environment, { targetId, resourceIds: resourceId ? [resourceId] : undefined });
  const now = at.toISOString();
  const routes: ConfigRoute[] = [];
  const errors: GatewayConfig["errors"] = [];
  const operationsFor = operationReader();
  for (const row of rows) {
    const rendered = renderRow(db, row, environment, limits, denyRules, now, operationsFor);
    if ("route" in rendered) routes.push(verifiedRoute?.(rendered.route, routes.length) ?? rendered.route);
    else errors.push(rendered.error);
  }
  return { routes, errors };
}

/**
 * What one released route becomes in a document: a route, or the reason it is left out. Exactly
 * one of the two, and a function of the row, its resource's rows, its environment's global policy,
 * the deny rules and the clock — which is what lets the incremental build keep it until one of
 * those moves (`gateway-config-cache.ts`, `schema-022.sql`).
 */
export type RouteRender = { route: ConfigRoute } | { error: GatewayConfig["errors"][number] };

/**
 * The released routes of an environment, in document order. One statement for every caller, so the
 * full build, the incremental build's membership list and its re-renders cannot disagree about
 * which routes exist or in what order they travel.
 *
 * `columns: "ids"` reads only the resource ids — the incremental build's question "which routes,
 * in which order" — and skips the models and operation indexes that make the full read expensive.
 */
function routeRowsSql(columns: "all" | "ids", targetId: boolean, resourceIds: boolean): string {
  const selected =
    columns === "ids"
      ? "r.id AS resource_id"
      : `r.id          AS resource_id,
              r.name        AS resource_name,
              r.application_id,
              r.api_version,
              r.kind,
              r.lifecycle,
              r.sunset_at,
              r.visibility,
              rel.revision_id,
              rev.rev,
              CASE WHEN r.kind IN ('soap', 'a2a', 'mcp') THEN rev.model ELSE NULL END AS model,
              rev.index_json,
              rev.artifact_digest,
              rt.host,
              rt.base_path,
              b.backend_json,
              r.generated_from,
              r.platform_role,
              r.kafka_topic`;
  return `SELECT ${selected}
         FROM release rel
         JOIN resource r   ON r.id   = rel.resource_id
         JOIN revision rev ON rev.id  = rel.revision_id
         JOIN route rt     ON rt.resource_id = r.id AND rt.environment = rel.environment
         JOIN binding b    ON b.resource_id  = r.id AND b.environment  = rel.environment
        WHERE rel.environment = ? AND rel.state = 'converged'
          AND NOT EXISTS (SELECT 1 FROM usage_activity u WHERE u.kind='api' AND u.id=r.id AND u.suspended IS NOT NULL)
          ${
            targetId
              ? `AND EXISTS (SELECT 1 FROM route_gateway rg
                              WHERE rg.resource_id = r.id
                                AND rg.environment = rel.environment
                                AND rg.target_id   = ?)`
              : ""
          }
          ${resourceIds ? "AND r.id IN (SELECT value FROM json_each(?))" : ""}
        ORDER BY rt.base_path, rt.host`;
}

function routeRows(
  db: DB,
  environment: string,
  scope: { targetId?: string; resourceIds?: string[] },
): Iterable<RouteRow> {
  const params = [
    environment,
    ...(scope.targetId ? [scope.targetId] : []),
    ...(scope.resourceIds ? [JSON.stringify(scope.resourceIds)] : []),
  ];
  return db
    .query<RouteRow, string[]>(routeRowsSql("all", Boolean(scope.targetId), Boolean(scope.resourceIds)))
    .iterate(...params);
}

/** The resource ids of the routes a document carries, in the order it carries them. */
export function routeMembers(db: DB, environment: string, targetId?: string): string[] {
  return db
    .query<{ resource_id: string }, string[]>(routeRowsSql("ids", Boolean(targetId), false))
    .all(environment, ...(targetId ? [targetId] : []))
    .map((row) => row.resource_id);
}

/**
 * Render the named routes of an environment — every released one when `resourceIds` is omitted —
 * keyed by resource id. A resource that is not released there has no entry.
 */
export function renderRoutes(
  db: DB,
  environment: string,
  limits: ConfigLimits,
  denyRules: DenyRule[],
  at: Date,
  resourceIds?: string[],
): Map<string, RouteRender> {
  const now = at.toISOString();
  const out = new Map<string, RouteRender>();
  const operationsFor = operationReader();
  for (const row of routeRows(db, environment, { resourceIds })) {
    out.set(row.resource_id, renderRow(db, row, environment, limits, denyRules, now, operationsFor));
  }
  return out;
}

// Versions often have the same operation index. Share only exact decoded
// text in this render. The independent verification build starts empty.
// Bound both the number and input size of entries retained for reuse.
function operationReader() {
  const seen = new Map<string, ConfigOperation[]>();
  let bytes = 0;
  return (stored: StoredText | null): ConfigOperation[] => {
    if (!stored) return [];
    const text = readSource(stored);
    const cached = seen.get(text);
    if (cached) return cached;
    const operations = JSON.parse(text) as ConfigOperation[];
    // Descriptions belong to the catalog. Matching, validation and policy identity use the other fields.
    for (const operation of operations) delete operation.summary;
    const size = Buffer.byteLength(text);
    if (size <= 256 * 1024) {
      if (seen.size >= 256 || bytes + size > 4 * 1024 * 1024) {
        seen.clear();
        bytes = 0;
      }
      seen.set(text, operations);
      bytes += size;
    }
    return operations;
  };
}

function renderRow(
  db: DB,
  row: RouteRow,
  environment: string,
  limits: ConfigLimits,
  denyRules: DenyRule[],
  now: string,
  operationsFor: ReturnType<typeof operationReader>,
): RouteRender {
  {
    // Only a variant whose request path reads the model loads it: a REST model is tens of
    // kilobytes and the operation index it needs is already denormalized onto the revision.
    const model = row.model ? (JSON.parse(readSource(row.model)) as ApiModel) : null;
    // The levels are combined here, once, on the way to the wire. No gateway knows that a rule was
    // global, that another outranked it or that a unit is switched off: it is given what is left.
    const operations = operationsFor(row.index_json);
    const declared = operations.map((op) => ({ id: op.id, method: op.method, template: op.template }));
    const { document: policy } = resolveApi(
      db,
      { id: row.resource_id, kind: row.kind, kafka_topic: row.kafka_topic, platform_role: row.platform_role },
      environment,
      { own: Object.fromEntries(resourceUnits(db, row.resource_id, environment)), operations: declared },
    );

    // A route whose effective document is invalid is OMITTED rather than served. It cannot happen
    // through the API — both writes validate the effective document — but a restored backup or a
    // hand-edited database can produce it, and an API that does not answer is visible while an API
    // answering under a document nobody validated is not (plan `[R4-02]`).
    const problems = validateDocument(policy as Record<string, unknown>, {
      kind: row.kind,
      operations: declared,
      resolved: true,
    });
    if (problems.length > 0) {
      return {
        error: {
          resourceId: row.resource_id,
          resourceName: `${row.resource_name} ${row.api_version}`,
          detail: `effective policy is invalid, so this route is not being served: ${problems.join("; ")}`,
        },
      };
    }

    // §P1 at build time. A route naming another application's credential is not served, and is left out
    // rather than left in with its reference unresolved: the flat `references` map is keyed by the
    // reference text, so another route's legitimate entry for that text would hand this route the owner's
    // secret. The same shape as an invalid document above — visible as an error, never as a route quietly
    // presenting somebody else's password.
    const foreign = foreignCredentialRefs(policy as Record<string, unknown>, row.application_id);
    if (foreign.length > 0) {
      return {
        error: {
          resourceId: row.resource_id,
          resourceName: `${row.resource_name} ${row.api_version}`,
          detail:
            `${foreign[0]!.unit} names ${foreign[0]!.ref}, another application's credential, so this route ` +
            "is not being served. Its owner names only its own credentials.",
        },
      };
    }

    const backend = readBackendPool(JSON.parse(row.backend_json));

    // The second enforcement point for an administrator's deny rules, and the one that makes them
    // mean anything (`egress-governance`). Write-time refusal only governs what is saved next; a
    // rule created today has to reach a route that has been serving for months, and this is where
    // it does — the route is omitted from the document, so every instance stops serving it within
    // one poll. Nothing new travels, so CONFIG_VERSION is untouched.
    //
    // One blocked member takes the whole route out rather than being dropped from the pool.
    // Quietly serving a route with fewer backends changes its capacity and its failover order
    // without anybody asking, and leaves a rule that was meant to stop traffic to a host looking
    // like it did nothing. An API that does not answer is visible; a pool silently one member
    // short is not — the same argument the invalid-document case above makes.
    const blocked = backend.pool
      .map((entry) => ({ entry, rule: matchingDenyRule(entry.url, denyRules, environment) }))
      .find((candidate) => candidate.rule !== null);
    if (blocked?.rule) {
      return {
        error: {
          resourceId: row.resource_id,
          resourceName: `${row.resource_name} ${row.api_version}`,
          detail:
            `backend ${blocked.entry.url} is blocked by the deny rule "${blocked.rule.hostPattern}", ` +
            `so this route is not being served: ${blocked.rule.reason}`,
        },
      };
    }

    const logBodiesUntil = logBodiesUntilFor(db, row.resource_id, environment, now);

    return { route: {
      resourceId: row.resource_id,
      resourceName: row.resource_name,
      apiVersion: row.api_version,
      kind: row.kind as ResourceKind,
      revisionId: row.revision_id,
      rev: row.rev,
      host: row.host,
      basePath: row.base_path,
      lifecycle: row.lifecycle as Lifecycle,
      sunsetAt: row.sunset_at,
      productIds: productIdsFor(db, row.resource_id),
      backend: {
        ...backendTlsFor(db, row.resource_id, environment, now, backend.pool),
        rule: backend.rule,
        ...(backend.clientCertRef ? { clientCertRef: backend.clientCertRef } : {}),
      },
      policy: {
        ...policy,
        ...(row.platform_role === KAFKA_PROXY_ROLE && policy.kafkaProduce
          ? { kafkaProduce: { ...policy.kafkaProduce, writers: kafkaWriters(db, environment) } }
          : {}),
        errorFormat: errorFormatFor(row.kind, model, policy),
        validate: validateFor(row.kind, policy, limits.validation, limits.xml),
      },
      operations,
      ...(logBodiesUntil ? { logBodiesUntil } : {}),
      artifacts: artifactsFor(db, row.artifact_digest, row.kind),
      soap: soapIndexFor(model),
      ...(row.kind === "mcp" && model?.mcp
        ? {
            mcp: {
              protocolVersion: model.mcp.protocolVersion,
              // A generated server (mcp-from-rest) is answered by the gateway from its own identity and
              // tool list, so both travel. The schemas are the same ones its operations validate with.
              ...(row.generated_from
                ? {
                    generated: {
                      serverInfo: model.mcp.serverInfo,
                      tools: model.mcp.tools.map((tool) => ({
                        name: tool.name,
                        ...(tool.title ? { title: tool.title } : {}),
                        ...(tool.description ? { description: tool.description } : {}),
                        inputSchema: tool.inputSchema ?? { type: "object" },
                      })),
                    },
                  }
                : {}),
            },
          }
        : {}),
      ...(row.kind === "a2a" && model?.a2a
        ? {
            a2a: {
              cardPath: `${row.base_path === "/" ? "" : row.base_path}/.well-known/agent-card.json`,
              // Discovery precedes credentials: a listed agent's card is public, an unlisted one's
              // needs the key (plan `[R1-17]`).
              cardPublic: row.visibility === "listed",
              card: model.a2a,
            },
          }
        : {}),
    } };
  }
}

/**
 * `hashKey(decrypt(enc, kek))`, remembered. Every document build used to decrypt every key in its
 * environment, and with the routes no longer rebuilt that is most of what a build does. Exact: a
 * ciphertext is authenticated under one KEK, so one `enc` can only ever decrypt to one key, and a
 * rotated key is a new `enc`. Bounded, because a ciphertext that left the table stays here otherwise.
 */
const keyHashes = new WeakMap<Buffer, Map<string, string>>();
const MAX_REMEMBERED_KEY_HASHES = 300_000;

function keyHashOf(enc: string, kek: Buffer): string {
  let known = keyHashes.get(kek);
  if (!known) keyHashes.set(kek, (known = new Map()));
  let hash = known.get(enc);
  if (hash === undefined) {
    if (known.size >= MAX_REMEMBERED_KEY_HASHES) {
      // Evict a bounded oldest slice without making every environment decrypt again.
      let remaining=10_000;
      for(const ciphertext of known.keys()) {
        known.delete(ciphertext);
        if (!--remaining) break;
      }
    }
    hash = hashKey(decrypt(enc, kek));
    known.set(enc, hash);
  }
  return hash;
}

export function buildSubscriptions(db: DB, kek: Buffer, environment: string): ConfigSubscription[] {
  const rows = db
    .query<SubscriptionRow, [string]>(
      `SELECT s.id, s.product_id, s.application_id,
              a.name AS application_name, p.name AS product_name,
              s.primary_key_enc, s.secondary_key_enc,
              s.primary_key_expired_at, s.secondary_key_expired_at
         FROM subscription s
         JOIN application a ON a.id = s.application_id
         JOIN product p     ON p.id = s.product_id
        WHERE s.environment = ? AND s.state IN ('active','activating')
          AND NOT EXISTS (SELECT 1 FROM usage_activity u WHERE u.kind='subscription' AND u.id=s.id AND u.suspended IS NOT NULL)
        ORDER BY s.id`,
    )
    .all(environment);

  return rows.map((row) => ({
    id: row.id,
    // Hashes, not keys: the data plane only needs the mapping, so plaintext never leaves here.
    //
    // An expired slot is left out, and that is the whole of the enforcement — the gateway has never
    // heard of an expiry and needs no code for it, because a key it was not given is a key it does
    // not know. `key-expiry.ts` decides when; this only reads the mark, so the document stays a
    // function of the database rather than of the database and the clock.
    //
    // Both slots expired leaves the subscription in the document with no keys at all. That is
    // deliberate: the entry is what telemetry, quota and the logs name the caller by, and dropping
    // it would turn a refused call from "this subscription's keys are dead" into an anonymous 401.
    keyHashes: [
      row.primary_key_expired_at === null ? row.primary_key_enc : null,
      row.secondary_key_expired_at === null ? row.secondary_key_enc : null,
    ]
      .filter((v): v is string => typeof v === "string" && v.length > 0)
      .map((enc) => keyHashOf(enc, kek)),
    productId: row.product_id,
    productName: row.product_name,
    applicationId: row.application_id,
    applicationName: row.application_name,
    subscriptionName: `${row.application_name} -> ${row.product_name}`,
  }));
}

/**
 * The client identities the rendered routes reference. The certificate *material* is not here — it
 * travels on the same channel as artifacts, keyed `<id>-<thumbprint>` so a rotation is a new cache
 * entry and activation waits for it (plan `[R2-15]`).
 *
 * Narrowed to `routes` — this gateway's document — rather than to every binding in the
 * environment. This list is also what `GET /api/gateway/certificates/:id` serves from, and that
 * response carries the decrypted private key: an identity bound to a route another gateway serves,
 * or one not released anywhere yet, is not this instance's to fetch.
 */
export function buildCertificates(db: DB, environment: string, routes: ConfigRoute[]): ConfigCertificate[] {
  const named = new Set(routes.flatMap((route) => route.backend.clientCertRef ?? []));
  return db
    .query<{ id: string; name: string; thumbprint: string; not_after: string }, [string]>(
      `SELECT id, name, thumbprint, not_after FROM certificate WHERE environment = ? ORDER BY id`,
    )
    .all(environment)
    .filter((row) => named.has(row.id))
    .map((row) => ({
      id: row.id,
      name: row.name,
      thumbprint: row.thumbprint,
      notAfter: row.not_after,
    }));
}

/** A reference a route names that nothing answers to, and the routes that named it. */
export interface UnresolvedReference {
  ref: string;
  routes: ConfigRoute[];
}

/**
 * Whether `key` is one of the map's own entries. A reference names an entry an administrator wrote, and
 * a name such as `constructor` is not one — an inherited property would otherwise answer it (§K8).
 */
function hasOwn(map: object | undefined, key: string): boolean {
  return map !== undefined && Object.prototype.hasOwnProperty.call(map, key);
}

/**
 * Only the references this environment's routes actually name. An owner writes `issuerRef`; the
 * document carries what it resolves to, and nothing else — so the blast radius is the estate that
 * is configured rather than the whole integrations file (plan `[R1-09]`).
 *
 * Two sources, and which one answers is decided by the reference's own shape rather than by
 * precedence: `app:<application>:<name>` is the owning application's own credential, anything else
 * is an administrator's entry in the integrations file. There is no fallback between them, because
 * a fallback is how an application's deleted credential silently starts resolving to an
 * administrator's entry that happens to share its name.
 *
 * `missing` collects the references that resolved to nothing. They are still left out of the
 * document — the data plane refuses a reference it cannot resolve, which is the correct behaviour —
 * but leaving them out *silently* is what made the failure invisible: the route serves, every
 * request gets a 503, and nothing says which credential is absent. See `buildRoutes`, which turns
 * them into `errors` entries.
 */
export function buildReferences(
  routes: ConfigRoute[],
  integrations: Integrations,
  vault: CredentialVault = EMPTY_VAULT,
  missing: UnresolvedReference[] = [],
  secretForRef = (ref: string) => (hasOwn(integrations.sharedSecrets, ref) ? resolveSecret(integrations, ref) : null),
  /** The application that owns each route, by resource id — the owner an `app:` reference must name. */
  ownerOf: ReadonlyMap<string, string> = new Map(),
): ConfigReferences {
  const issuerRefs = new Set<string>();
  const providerRefs = new Set<string>();
  const hmacRefs = new Set<string>();
  const hashRefs = new Set<string>();
  const secretRefs = new Set<string>();
  /**
   * The application each accepted `app:` reference resolves for. Set only when the naming route's owner
   * is the one the reference names (review 2026-12-11 §P1), so resolution below asks the vault on the
   * owner's behalf and never on anybody else's.
   */
  const resolvesFor = new Map<string, string>();
  /** Who named each reference, so a refusal can say which API stops working and why. */
  const namedBy = new Map<string, ConfigRoute[]>();
  const absent = (ref: string) => missing.push({ ref, routes: namedBy.get(ref) ?? [] });

  for (const route of routes) {
    const named = (into: Set<string>, ref: string) => {
      const parsed = parseAppCredentialRef(ref);
      if (parsed) {
        const owner = ownerOf.get(route.resourceId);
        // A route that names another application's credential resolves to nothing for itself. The
        // reference is not added, so it cannot be answered from the owner's entry either.
        if (owner !== parsed.applicationId) {
          missing.push({ ref, routes: [route] });
          return;
        }
        resolvesFor.set(ref, owner);
      }
      into.add(ref);
      const owners = namedBy.get(ref);
      if (owners) {
        if (!owners.includes(route)) owners.push(route);
      } else {
        namedBy.set(ref, [route]);
      }
    };
    for (const [unitKey, raw] of Object.entries(route.policy)) {
      const unit = parseOperationUnitKey(unitKey)?.unit ?? unitKey;
      const value = raw as Record<string, unknown> | undefined;
      if (!value) continue;
      switch (unit) {
        case "auth.jwt":
        case "auth.introspection":
          if (typeof value.issuerRef === "string") named(issuerRefs, value.issuerRef);
          break;
        case "auth.basic":
          if (typeof value.credentialRef === "string") named(hashRefs, value.credentialRef);
          break;
        case "kafkaProduce": {
          const oauth = (raw as KafkaProduceUnit).oauth;
          if (oauth) named(issuerRefs, oauth.issuerRef);
          break;
        }
        case "preconditions":
          for (const rule of (raw as PreconditionsUnit) ?? []) {
            const ref = rule.requireHeader?.credentialRef;
            if (ref) named(hashRefs, ref);
          }
          break;
        case "backendAuth": {
          const auth = raw as BackendAuthUnit;
          if (auth.type === "basic" || auth.type === "api-key") named(secretRefs, auth.credentialRef);
          if (auth.type === "oauth2-client-credentials") named(providerRefs, auth.tokenProviderRef);
          if (auth.type === "hmac-sa-key-lite") named(hmacRefs, auth.schemeRef);
          break;
        }
        default:
          break;
      }
    }
  }

  const issuers: ConfigReferences["issuers"] = Object.create(null);
  for (const ref of issuerRefs) {
    const def = hasOwn(integrations.issuers, ref) ? integrations.issuers![ref] : undefined;
    if (!def) {
      absent(ref);
      continue;
    }
    const credential = def.credentialRef ? secretForRef(def.credentialRef) : null;
    issuers[ref] = {
      issuer: def.issuer,
      algorithms: def.algorithms,
      ...(def.jwksUrl ? { jwksUrl: def.jwksUrl } : {}),
      ...(def.audienceDefault ? { audienceDefault: def.audienceDefault } : {}),
      ...(def.introspectionUrl ? { introspectionUrl: def.introspectionUrl } : {}),
      ...(credential ? { introspectionCredential: credential } : {}),
    };
  }

  const tokenProviders: ConfigReferences["tokenProviders"] = Object.create(null);
  for (const ref of providerRefs) {
    const def = hasOwn(integrations.tokenProviders, ref) ? integrations.tokenProviders![ref] : undefined;
    if (!def) {
      absent(ref);
      continue;
    }
    const credential = secretForRef(def.credentialRef);
    if (credential === null) {
      absent(ref);
      continue;
    }
    tokenProviders[ref] = {
      tokenUrl: def.tokenUrl,
      grant: def.grant,
      credential,
      ...(def.scope ? { scope: def.scope } : {}),
      ...(def.skewSec === undefined ? {} : { skewSec: def.skewSec }),
    };
  }

  const hmacSchemes: ConfigReferences["hmacSchemes"] = Object.create(null);
  for (const ref of hmacRefs) {
    // The reference's own shape decides which source answers, with no fallback between them. An
    // `app:` reference that resolves to nothing stays unresolved rather than falling through to the
    // file, because falling through is how a deleted credential silently starts presenting an
    // administrator's entry that happens to share its name.
    if (parseAppCredentialRef(ref)) {
      const owned = vault.hmac(ref, resolvesFor.get(ref) ?? "");
      if (owned) hmacSchemes[ref] = owned;
      else absent(ref);
      continue;
    }
    const def = hasOwn(integrations.hmacSchemes, ref) ? integrations.hmacSchemes![ref] : undefined;
    if (!def) {
      absent(ref);
      continue;
    }
    const appId = secretForRef(def.appIdRef);
    const appKey = secretForRef(def.appKeyRef);
    if (appId === null || appKey === null) {
      absent(ref);
      continue;
    }
    hmacSchemes[ref] = { appId, appKey };
  }

  /**
   * The application's own credential (or the portal's, `platform:`), or the administrator's file.
   * Never one standing in for the other.
   */
  const secretFor = (ref: string) =>
    parseAppCredentialRef(ref) || isPlatformRef(ref)
      ? vault.secret(ref, resolvesFor.get(ref) ?? "")
      : secretForRef(ref);

  const secretHashes: Record<string, string> = Object.create(null);
  for (const ref of hashRefs) {
    const value = secretFor(ref);
    if (value === null) absent(ref);
    else secretHashes[ref] = sha256Hex(value);
  }
  const secrets: Record<string, string> = Object.create(null);
  for (const ref of secretRefs) {
    const value = secretFor(ref);
    if (value === null) absent(ref);
    else secrets[ref] = value;
  }

  return { issuers, tokenProviders, hmacSchemes, secretHashes, secrets };
}

export function limitsFor(integrations: Integrations): ConfigLimits {
  return {
    xml: integrations.xml ?? DEFAULT_XML_LIMITS,
    validation: integrations.validationCeilings ?? DEFAULT_VALIDATION_CEILINGS,
  };
}

/**
 * What a build reads out of the control plane's configuration. The whole `CpConfig` satisfies it,
 * which is what every caller passes — `publicUrl` is here because the platform denies its own
 * origin as a backend without an administrator having written that rule down.
 */
export interface BuildInput {
  integrations: Integrations;
  publicUrl: string;
}

export function buildConfig(
  db: DB,
  kek: Buffer,
  environment: string,
  config: BuildInput,
  targetId?: string,
  at = new Date(),
  secretForRef?: (ref: string) => string | null,
  /**
   * Where the routes come from. Omitted, they are rendered from scratch, which is the definition of
   * the document; the cache passes its incremental renderer, whose answer must be identical and is
   * compared against this one (`gateway-config-cache.ts`). Everything after the routes is the same
   * code either way, so the two can only differ in the routes.
   */
  routesFor?: (limits: ConfigLimits, denyRules: DenyRule[]) => { routes: ConfigRoute[]; errors: GatewayConfig["errors"] },
  subscriptionList?: ConfigSubscription[],
): GatewayConfig {
  const { integrations } = config;
  const limits = limitsFor(integrations);
  const denyRules = denyRulesFor(db, config.publicUrl, true);
  const rendered = routesFor
    ? routesFor(limits, denyRules)
    : buildRoutes(db, environment, limits, denyRules, targetId, at);
  // A copy of the errors: the reference check below appends to it, and the incremental renderer's
  // list must not grow on every build that reuses it.
  const { routes } = rendered;
  const errors = [...rendered.errors];
  const subscriptions = subscriptionList ?? buildSubscriptions(db, kek, environment);
  const certificates = buildCertificates(db, environment, routes);

  /*
   * A reference nothing answers to, reported the way an invalid document and a blocked backend
   * already are — and for the same reason `buildRoutes` gives for those: an API that does not
   * answer is visible, and one that answers 503 to every request because a credential is absent is
   * not. The route is left in the document rather than omitted, because the data plane's own
   * refusal is the correct behaviour and carries the reference name to the caller; what was missing
   * was anything on the control plane saying so.
   *
   * The case this exists for is a promotion: credentials are per environment (schema-015) and a
   * promotion carries policy but not secrets, so a `backendAuth` that works in DEV arrives in PROD
   * naming a credential nobody has created there yet.
   */
  const unresolved: UnresolvedReference[] = [];
  // Which application owns each route: the one an `app:` reference on that route must name (§P1).
  const ownerOf = new Map(
    db
      .query<{ id: string; application_id: string }, []>("SELECT id, application_id FROM resource")
      .all()
      .map((row) => [row.id, row.application_id] as const),
  );
  const references = buildReferences(
    routes,
    integrations,
    credentialVault(db, kek, environment),
    unresolved,
    secretForRef,
    ownerOf,
  );
  for (const { ref, routes: named } of unresolved) {
    for (const route of named) {
      errors.push({
        resourceId: route.resourceId,
        resourceName: `${route.resourceName} ${route.apiVersion}`,
        detail:
          `the reference "${ref}" resolves to nothing in ${environment.toUpperCase()}, so every ` +
          "request to this route will be refused with 503 until it is created here or the policy " +
          "stops naming it",
      });
    }
  }

  const body = {
    configVersion: CONFIG_VERSION,
    environment,
    limits,
    // Resolved for *this* gateway. An environment-wide build — nothing polls for one, but the
    // artifact scope check and the config preview both make one — resolves the fleet and
    // environment layers and no gateway layer, which is what "the environment's configuration"
    // means when no gateway has been named.
    settings: settingsFor(db, { environment, targetId: targetId ?? "" }),
    routes,
    subscriptions,
    certificates,
    // Unlike `certificates`, not narrowed to what a route names: an anchor is not referenced by a
    // binding, it is what makes any backend in this environment verify (plan §8.2).
    trustAnchors: liveAnchorsFor(db, environment, at),
    references,
    errors,
  };
  return {
    ...body,
    // `digestOf(body)`, made from the parts so the routes' texts are taken once (`config-text.ts`).
    // A reference build is usually discarded immediately. Avoid retaining its element texts.
    digest: documentDigest(body, routesFor !== undefined),
    generatedAt: at.toISOString(),
  };
}
