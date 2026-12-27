import { readSource, readIndex, type StoredText } from "./revision-source.ts";
import { API_VERSION_PATTERN, RESOURCE_KINDS } from "../../shared/types.ts";
import type { ConfigOperation } from "../../shared/config-doc.ts";
import type { App, Ctx } from "./router.ts";
import {
  Router,
  requireUser,
  readJson,
  json,
  badRequest,
  conflict,
  forbidden,
  notFound,
  owner,
  ownerInBody,
  READ,
} from "./router.ts";
import { can } from "./auth.ts";
import {
  assertCan,
  assertClientCertificate,
  assertEnvironment,
  assertName,
  getResource,
  etagOf,
  assertIfMatch,
  readDocsUrl,
  resourceOwner,
  type ResourceRow,
} from "./api/common.ts";
import { assertNotGenerated, revisionSource, writeRevision } from "./api/resources.ts";
import { reauthorize } from "./router.ts";
import { restorePlan } from "./restore-plan.ts";
import { assertNoWithdrawal, cancelOperation } from "./withdrawal.ts";
import { timeline } from "./api/activity.ts";
import { activationBlockedIn } from "./api/fleet.ts";
import { newId, nowIso, retryAt, type DB } from "./db.ts";
import { operationsFromIndex, type PolicyOperation } from "../../shared/policy.ts";
import { withoutRepeats } from "../../shared/policy-resolve.ts";
import { globalRulesFor, resourceUnits, type ApiIdentity } from "./globals.ts";
import { authorizePolicy, refused } from "./policy-authority.ts";
import { consumerView, policyView } from "./policy-view.ts";
import { domainError, domainPrefix, publishedPath } from "../../shared/domains.ts";
import { normalizeBasePath, normalizeHost } from "../../shared/routing.ts";
import { checkEgress } from "./egress.ts";
import {projectionSummary} from "./projections.ts";
import {publication} from "./publication.ts";
import { egressScope } from "./deny-rules.ts";
import { assertIdentityOverHttps, readPool, type PoolInput } from "./backend-pool.ts";
import {
  boundGatewayNames,
  gatewaysIn,
  publishedUrlsFor,
  resolveGateways,
} from "./api/fleet.ts";
import { writeAudit } from "./audit.ts";
import { reindexResource } from "./search.ts";
import { emitIntegration } from "./integrations.ts";
import { digestOf } from "../../shared/canonical.ts";
import { resourceNoun } from "../../shared/resource-kind.ts";
import { isKafkaProxyPath, KAFKA_PROXY_PATH_PREFIX, KAFKA_PROXY_ROLE, platformUnitsFor } from "../../shared/kafka-proxy.ts";
import { certificateUsable, ensurePlatformSubscription, topicApiBinding } from "./kafka-proxy.ts";
import { mergePromotedPolicy, sourceUnits, unitsWithOrigin } from "./promotion.ts";

interface Snapshot {
  revisionId: string;
  host: string;
  basePath: string;
  backend: Record<string, unknown>;
  /**
   * The API's own units and nothing else. What the environment's global rules and the platform add is
   * read when the document is built, so a rule changed while this waits in the queue is the one applied.
   */
  policy: Record<string, unknown>;
  /**
   * Gateway *names*, not target ids. A snapshot travels along the promotion chain, and "published
   * on `managed` and `onprem`" has to still mean something in the next environment — a DEV target
   * id means nothing there. Optional so a snapshot written before v8 still parses; the reconciler
   * reads it as "every gateway this environment has".
   */
  gateways?: string[];
  sourceOperationId?: string;
  sourceEnvironment?: string;
  /**
   * The stage a promotion carried units from. Which units are carried is `seededUnits`; those are
   * written `origin = 'seeded'`, so the next promotion updates or removes them, and every other unit
   * is written `'local'`. Absent on a publish, a configure and a promotion that sent its own document.
   */
  seededFrom?: string;
  /**
   * The units `mergePromotedPolicy` left `seeded`. A promotion queued before the per-unit merge has
   * `seededFrom` without this, and its units are all seeded, as they were then.
   */
  seededUnits?: string[];
  requestDigest?: string;
}
interface OperationRow {
  id: string;
  application_id: string;
  actor: string;
  kind: string;
  resource_id: string;
  resource_name?: string;
  resource_kind?: string | null;
  environment: string;
  state: string;
  input_json: string;
  result_json: string | null;
  error: string | null;
  attempts: number;
  created_at: string;
  updated_at: string;
}
export interface PublishInput extends PoolInput {
  /** Optional for legacy immediate promotions. Required by the calendar. */
  reviewDigest?: string;
  /** New version only. The saved sibling whose catalog metadata to copy. */
  sourceResourceId?: string;
  applicationId?: string;
  name?: string;
  kind?: string;
  apiVersion?: string;
  productId?: string;
  productName?: string;
  description?: string;
  /**
   * The one external documentation link — the team wiki page, usually. Catalog metadata rather
   * than routing: it never reaches a gateway, it is the deep link the portal offers next to the
   * description. Absent leaves whatever the resource has; `null` or `""` clears it.
   */
  docsUrl?: string | null;
  spec?: unknown;
  specUrl?: string;
  discoverUrl?: string;
  backendUrl?: string;
  basePath?: string;
  host?: string;
  clientCertRef?: string | null;
  policy?: Record<string, unknown>;
  environment?: string;
  /** The taxonomy. Required on publish; on configure, absent means "leave it as it is". */
  domain?: string;
  subdomain?: string | null;
  /**
   * Which of the environment's gateways this API answers on, by name. Absent means every gateway
   * the environment has today — the answer a one-gateway estate would give anyway, and the one a
   * caller who has never heard of localities means.
   */
  gateways?: string[];
}

/** Where a resource sits in the catalogue's taxonomy, as stored on the resource row. */
interface Taxonomy {
  domain: string | null;
  subdomain: string | null;
}

/**
 * The taxonomy a write is asking for, refusing anything the closed list does not offer.
 *
 * `current` is what the resource already has, so a form that does not send the fields (the policy
 * tab, the definition tab) does not silently un-classify an API. A resource published before
 * domains existed has `domain: null`; that is tolerated on read and refused here, so the next save
 * is where it gets classified rather than the next deploy being where it breaks.
 */
function readTaxonomy(body: PublishInput, current: Taxonomy, required: boolean): Taxonomy {
  const domain = body.domain !== undefined ? body.domain : current.domain;
  const subdomain = body.subdomain !== undefined ? body.subdomain : current.subdomain;
  if (!domain && !required) return { domain: null, subdomain: null };
  const error = domainError(domain, subdomain);
  if (error) throw badRequest(error);
  return { domain: domain!, subdomain: subdomain || null };
}
function env(ctx: Ctx, value?: string): string {
  return assertEnvironment(ctx.app.config, value ?? ctx.app.config.promotionChain[0]!);
}
/**
 * How a caller other than the three routes below drives the spine (kafka-rest-proxy). The Kafka
 * endpoints publish, configure and promote APIs the platform generates, and they have to do it
 * through exactly these functions: a second path to a release is a second set of rules about what
 * a release may contain.
 */
export interface SpineOptions {
  /** The calendar either records the reviewed plan or checks it again inside the enqueue transaction. */
  reviewPromotion?: (fingerprint: string, commit: () => Response) => Response;
  /**
   * The idempotency key when the request that caused this operation is not itself the command — a
   * topic's schema edit that regenerates its API. Such a caller has no `Idempotency-Key` of its own
   * to give, and its retry is the edit's, so a fresh one per call is correct.
   */
  idempotencyKey?: string;
  /** Set only by the platform's own regeneration: the definition and backend are its to change. */
  generated?: boolean;
  /** Columns a platform-created resource is born with (publish only). */
  columns?: { kafka_topic?: string; platform_role?: string; visibility?: "listed" | "unlisted" };
  /**
   * The stage a platform-created resource is first published in (publish only). Unset, the chain's
   * first. A topic's API starts where its topic does — Kafka's first stage, TEST — because there is
   * no DEV cluster for it to produce to (kafka-rest-proxy, "A topic's owner creates its API").
   */
  environment?: string;
}

function key(ctx: Ctx, options?: SpineOptions): string {
  if (options?.idempotencyKey) return `${requireUser(ctx).id}:${options.idempotencyKey}`;
  const value = ctx.req.headers.get("idempotency-key");
  if (!value || value.length > 160)
    throw badRequest("Idempotency-Key is required (up to 160 characters)");
  return `${requireUser(ctx).id}:${value}`;
}
// A definition fetch or backend check can outlive a session or membership. An administrator
// who is also a member may still satisfy the owner rule after losing policy privileges.
function confirmAuthority(ctx: Ctx, publisher: string, reviewedAsAdmin: boolean) {
  if (!ctx.sessionId) return; // The calendar rechecks its actor at dispatch.
  reauthorize(ctx);
  assertCan(ctx.user, publisher, "apply this change");
  if (reviewedAsAdmin && !ctx.user?.isAdmin) throw forbidden("Administrator access changed during validation");
}

function repeated(ctx: Ctx, requestDigest: string, options?: SpineOptions): Response | null {
  const row = ctx.app.db
    .query<OperationRow, [string]>(
      "SELECT * FROM operation WHERE idempotency_key=?",
    )
    .get(key(ctx, options));
  if (!row) return null;
  if (JSON.parse(row.input_json).requestDigest !== requestDigest)
    throw conflict("Idempotency-Key was already used for a different command");
  return json(operationView(row), { status: 202 });
}
function operationView(row: OperationRow) {
  return {
    id: row.id,
    applicationId: row.application_id,
    actor: row.actor,
    kind: row.kind,
    resourceId: row.resource_id,
    resourceName: row.resource_name,
    // So a row's link opens the resource under its own kind's listing (ui-review, "hand-built
    // addresses"): an MCP server's change linked to `/apis/…` and lit APIs in the sidebar.
    resourceKind: row.resource_kind ?? null,
    environment: row.environment,
    state: row.state,
    error: row.error,
    attempts: row.attempts,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    result: row.result_json ? JSON.parse(row.result_json) : null,
  };
}
function queue(
  ctx: Ctx,
  applicationId: string,
  resourceId: string,
  environment: string,
  kind: string,
  snapshot: Snapshot,
  options?: SpineOptions,
): Response {
  const id = newId("op"),
    at = nowIso(),
    actor = requireUser(ctx).id;
  ctx.app.db.run(
    `INSERT INTO operation (id,application_id,actor,kind,resource_id,environment,input_json,created_at,updated_at,idempotency_key)
  VALUES (?,?,?,?,?,?,?,?,?,?)`,
    [
      id,
      applicationId,
      actor,
      kind,
      resourceId,
      environment,
      JSON.stringify(snapshot),
      at,
      at,
      key(ctx, options),
    ],
  );
  // Frozen when the command is accepted, not when it is applied — the same moment a release
  // freezes it in `promotion.ts`. What somebody asked to publish is what gets published: a
  // correction landing while the operation waits its turn would otherwise ship a definition
  // nobody confirmed (design section 4; `formal/Formal/Revision.lean`).
  ctx.app.db.run("UPDATE revision SET frozen_at = COALESCE(frozen_at, ?) WHERE id = ?", [
    at,
    snapshot.revisionId,
  ]);
  writeAudit(ctx.app.db, {
    actor,
    action: `api.${kind}`,
    subject: `resource:${resourceId}`,
    outcome: "ok",
    detail: { applicationId, environment, operationId: id },
  });
  return json(
    { id, applicationId, resourceId, environment, kind, state: "queued" },
    { status: 202 },
  );
}
/** The routing facts a spec declares, as the policy cross-checks read them. */
function operationsOfModel(model: { operations: Array<{ operationId: string; method: string; path: string }> }): PolicyOperation[] {
  return model.operations.map((op) => ({ id: op.operationId, method: op.method, template: op.path }));
}

/** The operation index a revision was compiled to, or null when it has none. */
function revisionIndexOf(db: DB, revisionId: string): string | null {
  return readIndex(
    db
      .query<{ index_json: StoredText | null }, [string]>("SELECT index_json FROM revision WHERE id = ?")
      .get(revisionId)?.index_json ?? null
  );
}

async function settings(
  ctx: Ctx,
  body: PublishInput,
  kind: string,
  environment: string,
  taxonomy: Taxonomy,
  apiVersion: string,
  /** The API itself. A generated one has a topic, which decides where it may live and what the platform sets. */
  api: ApiIdentity,
  operations: PolicyOperation[],
  defaults?: Snapshot,
  /** A promotion's: the units it carries, and what this stage has now. Otherwise `defaults` is what it has. */
  promotion?: { carried: Record<string, unknown>; before: Record<string, unknown> | null },
): Promise<Omit<Snapshot, "revisionId">> {
  const h = normalizeHost(body.host ?? defaults?.host ?? "*");
  // The domain is the first segment of the address, not a label filed beside it, so the default
  // path is derived from the taxonomy and an explicit one has to live underneath it. Anything
  // else and two APIs in different domains could answer on the same URL, and the catalog's
  // grouping would stop being a fact about the estate.
  const prefix = taxonomy.domain ? domainPrefix(taxonomy.domain, taxonomy.subdomain) : null;
  const fallback = taxonomy.domain
    ? publishedPath({
        domain: taxonomy.domain,
        subdomain: taxonomy.subdomain,
        name: body.name ?? "",
        apiVersion,
      })
    : `/${body.name}`;
  const p = normalizeBasePath(body.basePath ?? defaults?.basePath ?? fallback);
  if (h.errors.length || p.errors.length)
    throw badRequest([...h.errors, ...p.errors].join("; "));
  // A topic's API lives in the platform's Kafka proxy space, not under its domain — its address is
  // derived from the topic, not chosen (kafka-rest-proxy, "A topic's owner creates its API"). Nobody
  // else publishes there, so a `/kafka-proxy/…` address always means a Kafka proxy.
  if (api.kafka_topic) {
    if (!isKafkaProxyPath(p.basePath) && !defaults)
      throw badRequest(`basePath: a topic's API is published under ${KAFKA_PROXY_PATH_PREFIX}`);
  } else if (isKafkaProxyPath(p.basePath)) {
    throw badRequest(`basePath: ${KAFKA_PROXY_PATH_PREFIX} is where the portal publishes each Kafka topic's HTTP proxy`);
  } else if (prefix && p.basePath !== prefix && !p.basePath.startsWith(`${prefix}/`)) {
    throw badRequest(
      `basePath: "${p.basePath}" is not under "${prefix}", which is where ${taxonomy.domain}` +
        `${taxonomy.subdomain ? ` / ${taxonomy.subdomain}` : ""} publishes`,
    );
  }
  let backend = defaults?.backend;
  // A pool and a single URL are the same field said two ways: `backendUrl` is the one-member
  // shorthand the publish and promotion forms send, `pool`/`rule` is what the properties form
  // sends once there is more than one. Both land on the reader the binding endpoint uses, so a
  // pool cannot mean one thing here and another there.
  const read = await readPool(body, egressScope(ctx.app.db, ctx.app.config, environment));
  if (read) {
    backend = {
      ...read,
      ...(defaults?.backend.clientCertRef
        ? { clientCertRef: defaults.backend.clientCertRef }
        : {}),
    };
  } else if (body.backendUrl !== undefined) {
    const errors = await checkEgress(
      body.backendUrl,
      "backendUrl",
      egressScope(ctx.app.db, ctx.app.config, environment),
    );
    if (errors.length) throw badRequest(errors.join("; "));
    backend = {
      pool: [{ url: body.backendUrl }],
      rule: "failover",
      ...(defaults?.backend.clientCertRef
        ? { clientCertRef: defaults.backend.clientCertRef }
        : {}),
    };
  }
  if (!backend)
    throw badRequest(`backendUrl is required for ${environment.toUpperCase()}`);
  // Set to nothing rather than deleted: it is stored as JSON either way, and a deletion here makes the
  // compiler treat every object of the program as one that may lose a field (typed-code).
  if (body.clientCertRef !== undefined) backend = { ...backend, clientCertRef: body.clientCertRef || undefined };
  if (backend.clientCertRef) {
    assertClientCertificate(ctx, String(backend.clientCertRef), environment, body.applicationId ?? "");
    assertIdentityOverHttps(backend.pool as ReadonlyArray<{ url: string }>, String(backend.clientCertRef));
  }
  // The API's own units, whatever the caller sent back beside them: the platform's are never stored, and
  // a value a global rule already gives the API is inherited. A client that loaded the whole effective
  // document and returned it would otherwise detach the API from every rule it repeated.
  const platform = platformUnitsFor(api) ?? {};
  const policy = withoutRepeats(
    Object.fromEntries(
      Object.entries(body.policy ?? defaults?.policy ?? {}).filter(([unit, value]) => value !== undefined && platform[unit] === undefined),
    ),
    globalRulesFor(ctx.app.db, api.id, environment),
  );
  // Judged once, by the function the per-unit writer, the copy and the release planner also ask.
  const gateways = readGateways(ctx, environment, body.gateways ?? defaults?.gateways);
  const refusal = authorizePolicy(
    ctx.app,
    { isAdmin: Boolean(ctx.user?.isAdmin) },
    {
      api,
      ownerApplicationId: body.applicationId ?? "",
      environment,
      gateways,
      operations,
      own: policy,
      before: promotion ? promotion.before : (defaults?.policy ?? null),
      carried: body.policy === undefined ? promotion?.carried : undefined,
    },
  );
  if (refusal) throw refused(refusal);
  return {
    host: h.host,
    basePath: p.basePath,
    backend,
    policy,
    gateways,
  };
}


/**
 * Which gateways this API answers on in this environment.
 *
 * Absent means all of them, because that is what publishing meant before an environment could
 * hold more than one and it is what somebody who has not thought about localities intends. An
 * explicit empty list is refused rather than quietly widened: "published on no gateway" is an API
 * with an address nobody can reach, and the person who ticked every box off should be told so
 * here rather than discover it from a 404.
 */
function readGateways(
  ctx: Ctx,
  environment: string,
  requested: string[] | undefined,
): string[] {
  const available = gatewaysIn(ctx.app.db, environment);
  if (available.length === 0) {
    throw badRequest(
      `${environment.toUpperCase()} has no gateway to publish on; an administrator adds one on ` +
        "the Gateways screen",
    );
  }
  if (requested === undefined) return available.map((t) => t.name);
  if (!Array.isArray(requested)) throw badRequest("gateways: expected an array of gateway names");
  const names = [...new Set(requested.map((n) => String(n).trim()).filter(Boolean))];
  if (names.length === 0) {
    throw badRequest(
      `gateways: an API must be published on at least one gateway (${environment.toUpperCase()} ` +
        `has ${available.map((t) => t.name).join(", ")})`,
    );
  }
  const unknown = names.filter((n) => !available.some((t) => t.name === n));
  if (unknown.length > 0) {
    throw badRequest(
      `gateways: ${environment.toUpperCase()} has no gateway named ` +
        `${unknown.map((n) => `"${n}"`).join(", ")} (it has ` +
        `${available.map((t) => t.name).join(", ")})`,
    );
  }
  // Sorted so the same selection always produces the same snapshot, and an idempotency digest
  // over it cannot depend on the order the checkboxes were ticked in.
  return names.sort();
}
/**
 * The stages of the chain this resource exists in at all.
 *
 * Defined as "`currentSnapshot` returns something", and computed by calling it, because the
 * workspace's own `published` flag is that same expression for one environment — a second rule
 * here would let the environment switcher offer a stage the panel then says the API is not in, or
 * refuse one it is. Cheap enough to ask per stage: a chain is three entries and each answer is a
 * handful of indexed lookups on one screen's load.
 */
function environmentsOf(ctx: Ctx, id: string): string[] {
  return ctx.app.config.promotionChain.filter(
    (environment) => currentSnapshot(ctx, id, environment) !== null,
  );
}
/** The newest change to this stage that is not applied yet, which the next one starts from. */
function pendingOperation(db: DB, id: string, environment: string): OperationRow | null {
  return db
    .query<OperationRow, string[]>(
      "SELECT * FROM operation WHERE resource_id=? AND environment=? AND state IN ('queued','retrying','blocked') ORDER BY rowid DESC LIMIT 1",
    )
    .get(id, environment);
}
export function currentSnapshot(
  ctx: Ctx,
  id: string,
  environment: string,
): Snapshot | null {
  const pending = pendingOperation(ctx.app.db, id, environment);
  if (pending) return JSON.parse(pending.input_json);
  const release = ctx.app.db
    .query<{ revision_id: string }, string[]>(
      "SELECT revision_id FROM release WHERE resource_id=? AND environment=? AND state='converged'",
    )
    .get(id, environment);
  const route = ctx.app.db
    .query<{ host: string; base_path: string }, string[]>(
      "SELECT * FROM route WHERE resource_id=? AND environment=?",
    )
    .get(id, environment);
  const binding = ctx.app.db
    .query<{ backend_json: string }, string[]>(
      "SELECT backend_json FROM binding WHERE resource_id=? AND environment=?",
    )
    .get(id, environment);
  if (!release || !route || !binding) return null;
  return {
    revisionId: release.revision_id,
    host: route.host,
    basePath: route.base_path,
    backend: JSON.parse(binding.backend_json),
    policy: Object.fromEntries(resourceUnits(ctx.app.db, id, environment)),
    // Read back from the binding rows rather than remembered, so a configure that says nothing
    // about gateways leaves the API exactly where it is answering.
    gateways: boundGatewayNames(ctx.app.db, id, environment),
  };
}
function assertRouteFree(
  ctx: Ctx,
  id: string,
  environment: string,
  host: string,
  basePath: string,
) {
  const other = ctx.app.db
    .query<{ resource_id: string }, string[]>(
      "SELECT resource_id FROM route WHERE environment=? AND host=? AND base_path=? AND resource_id<>?",
    )
    .get(environment, host, basePath, id);
  if (other)
    throw conflict(
      "another API already uses this path in the target environment",
    );
  const pending = ctx.app.db
    .query<OperationRow, [string]>(
      "SELECT * FROM operation WHERE environment=? AND state IN ('queued','retrying','blocked')",
    )
    .all(environment);
  if (
    pending.some(
      (o) =>
        o.resource_id !== id &&
        JSON.parse(o.input_json).host === host &&
        JSON.parse(o.input_json).basePath === basePath,
    )
  )
    throw conflict("another pending API already reserves this path", { retryable: true });
}
/**
 * The product one API is sold in when nobody said which.
 *
 * Per *API*, not per version: `checkout v2` joins the product `checkout v1` made, because two
 * contracts for one business capability are one thing to subscribe to and a consumer who had to
 * re-request access at every version increment would rightly ask why.
 *
 * Product names are unique across the estate, so the API's name is only available if nobody else
 * has taken it — the application's own slug is the tie-break, and a counter after that, because a
 * publish that failed on somebody else's naming is a publish that failed for no reason the
 * publisher can see or fix.
 */
export function ownProductFor(db: DB, applicationId: string, apiName: string): string {
  // Where this API is already sold, whatever that product ended up called. Looking the name up
  // instead would miss a first version that had to take the tie-break name, and would miss one a
  // publisher deliberately folded into a larger bundle — in both cases the later version belongs
  // with the earlier one rather than in a new product of its own.
  const already = db
    .query<{ id: string }, [string, string]>(
      `SELECT p.id FROM product p
         JOIN product_member pm ON pm.product_id = p.id
         JOIN resource r ON r.id = pm.resource_id
        WHERE p.application_id = ? AND p.lifecycle = 'active' AND r.application_id = p.application_id
          AND r.name = ?
        ORDER BY p.rowid LIMIT 1`,
    )
    .get(applicationId, apiName);
  if (already) return already.id;

  const slug = applicationId.replace(/^application[_-]/, "").replace(/[^a-z0-9-]/g, "-");
  const taken = (name: string) => db.query("SELECT id FROM product WHERE name=?").get(name) !== null;
  let name = apiName;
  if (taken(name)) name = `${apiName}-${slug}`.slice(0, 61);
  for (let n = 2; taken(name); n++) name = `${apiName}-${slug}-${n}`.slice(0, 61);

  const id = newId("prod");
  db.run("INSERT INTO product(id,name,application_id,lifecycle) VALUES (?,?,?,'active')", [
    id,
    name,
    applicationId,
  ]);
  return id;
}

/** `POST /api/publish`: a new resource, its first revision and product, queued in the first stage. */
export async function publishResource(
  ctx: Ctx,
  body: PublishInput,
  options?: SpineOptions,
): Promise<Response> {
  const user = requireUser(ctx);
  const requestDigest = digestOf({ path: ctx.url.pathname, body });
  const again = repeated(ctx, requestDigest, options);
  if (again) return again;
  const applicationId = body.applicationId ?? "";
  assertCan(user, applicationId, "publish for this application");
  if (
    !ctx.app.db
      .query("SELECT id FROM application WHERE id=?")
      .get(applicationId)
  )
    throw notFound("application not found");
  const kind = body.kind ?? "rest",
    version = body.apiVersion ?? "v1",
    environment = options?.environment ?? ctx.app.config.promotionChain[0]!;
  assertEnvironment(ctx.app.config, environment);
  if (!(RESOURCE_KINDS as readonly string[]).includes(kind))
    throw badRequest(`kind: ${RESOURCE_KINDS.join(", ")}`);
  assertName(body.name);
  if (!API_VERSION_PATTERN.test(version))
    throw badRequest("apiVersion: use v followed by a positive integer, for example v1 or v2 (maximum 32 characters)");
  // A product is no longer something the publisher has to have decided. Naming one is still
  // accepted, and choosing an existing one still is, but the common case — one API, sold on its
  // own — makes its own. Requiring it meant every first publish stopped to invent a bundle for a
  // bundle of one, and the answer people gave was the API's name anyway.
  if (body.productName) assertName(body.productName, "productName");
  // Required on a new API, with no "unclassified" escape: a catalog you cannot browse by domain
  // is a list, and one API without a domain is enough to make the grouping incomplete.
  const taxonomy = readTaxonomy(body, { domain: null, subdomain: null }, true);
  const reviewedAsAdmin = user.isAdmin;
  const source = await revisionSource(ctx, { kind }, body);
  const config = await settings(
    ctx,
    body,
    kind,
    environment,
    taxonomy,
    version,
    { id: null, kind, kafka_topic: options?.columns?.kafka_topic, platform_role: options?.columns?.platform_role },
    operationsOfModel(source.model),
  );
  return ctx.app.db.transaction(() => {
    confirmAuthority(ctx, applicationId, reviewedAsAdmin);
    const duplicate = repeated(ctx, requestDigest, options);
    if (duplicate) return duplicate;
    const id = newId("res"),
      at = nowIso();
    assertRouteFree(ctx, id, environment, config.host, config.basePath);
    if (
      ctx.app.db
        .query(
          "SELECT id FROM resource WHERE application_id=? AND name=? AND api_version=?",
        )
        .get(applicationId, body.name!, version)
    )
      throw conflict("API name and version already exist");
    // Resolve the exact sibling inside the transaction. An owner may branch from an older
    // version, and neither a newer sibling nor the workspace draft is its saved metadata.
    let sibling: ResourceRow | null = null;
    if (body.sourceResourceId !== undefined) {
      if (typeof body.sourceResourceId === "string") {
        sibling = ctx.app.db
          .query<ResourceRow, [string, string, string, string]>(
            "SELECT * FROM resource WHERE id=? AND application_id=? AND name=? AND kind=?",
          )
          .get(body.sourceResourceId, applicationId, body.name!, kind);
      }
      if (!sibling) throw badRequest("sourceResourceId must identify a version of this resource in this application");
    }
    let productId = body.productId;
    if (productId) {
      const p = ctx.app.db
        .query<{ application_id: string; lifecycle: string }, [string]>(
          "SELECT application_id,lifecycle FROM product WHERE id=?",
        )
        .get(productId);
      if (
        !p ||
        p.application_id !== applicationId ||
        p.lifecycle !== "active"
      )
        throw badRequest(
          "choose an active product owned by this application",
        );
    } else if (body.productName) {
      productId = newId("prod");
      if (
        ctx.app.db
          .query("SELECT id FROM product WHERE name=?")
          .get(body.productName)
      )
        throw conflict("product name already exists");
      ctx.app.db.run(
        "INSERT INTO product(id,name,application_id,lifecycle) VALUES (?,?,?,'active')",
        [productId, body.productName, applicationId],
      );
    } else {
      productId = ownProductFor(ctx.app.db, applicationId, body.name!);
    }
    ctx.app.db.run(
      `INSERT INTO resource(id,kind,name,application_id,api_version,lifecycle,
          summary,description,tags_json,docs_url,icon,domain,subdomain,created_at,updated_at,kafka_topic,platform_role,visibility)
    VALUES (?,?,?,?,?,'active',?,?,?,?,?,?,?,?,?,?,?,?)`,
      [
        id,
        kind,
        body.name!,
        applicationId,
        version,
        sibling?.summary ?? null,
        sibling ? sibling.description : body.description ?? "",
        sibling?.tags_json ?? "[]",
        sibling ? sibling.docs_url : readDocsUrl(body.docsUrl) ?? null,
        sibling?.icon ?? null,
        taxonomy.domain,
        taxonomy.subdomain,
        at,
        at,
        options?.columns?.kafka_topic ?? null,
        options?.columns?.platform_role ?? null,
        options?.columns?.visibility ?? "listed",
      ],
    );
    writeRevision(ctx, getResource(ctx, id), source, "revision.create");
    const revision = ctx.app.db
      .query<{ id: string }, [string]>(
        "SELECT id FROM revision WHERE resource_id=? ORDER BY rev DESC LIMIT 1",
      )
      .get(id)!;
    ctx.app.db.run(
      "INSERT INTO product_member(product_id,resource_id) VALUES (?,?)",
      [productId, id],
    );
    arrived(ctx.app, getResource(ctx, id), environment);
    return queue(ctx, applicationId, id, environment, "publish", {
      ...config,
      revisionId: revision.id,
      requestDigest,
    }, options);
  })();
}

/**
 * `POST /api/resources/:id/configure`: the next snapshot of an API already in this stage.
 *
 * A topic's API (kafka-rest-proxy) refuses a new definition, a new backend and a new certificate
 * from anybody but the platform's own regeneration: all three are derived from the topic and the
 * shared proxy, and an edit here would be undone — or worse, not undone — by the next change there.
 * Its policy is the owner's like any API's, less the units the platform sets (`platformUnitsFor`).
 */
export async function configureResource(
  ctx: Ctx,
  row: ResourceRow,
  body: PublishInput,
  options?: SpineOptions,
): Promise<Response> {
  assertCan(ctx.user, row.application_id, "configure this API");
  const reviewedAsAdmin = Boolean(ctx.user?.isAdmin);
  const environment = env(ctx, body.environment);
  const requestDigest = digestOf({ path: ctx.url.pathname, body });
  const again = repeated(ctx, requestDigest, options);
  if (again) return again;
  // The platform's own regeneration follows a change on the topic, not an edit of this API, so the
  // caller has no ETag of the resource to present and is not racing anybody who does.
  if (!options?.generated) assertIfMatch(ctx, row);
  if (row.kafka_topic && !options?.generated) {
    if (body.spec !== undefined || body.specUrl || body.discoverUrl)
      throw conflict(
        `This API is generated from the Kafka topic ${row.kafka_topic}. Change the topic's schema ` +
          "on Kafka topics and the definition follows.",
      );
    if (body.basePath !== undefined && body.basePath !== currentSnapshot(ctx, row.id, environment)?.basePath)
      throw conflict(
        `This API's address is derived from the Kafka topic ${row.kafka_topic}; it stays where the portal put it.`,
      );
    if (body.backendUrl !== undefined || body.pool !== undefined || body.urls !== undefined || body.clientCertRef !== undefined)
      throw conflict(
        `This API's backend is the shared Kafka proxy and its certificate is the topic's. Change ` +
          `the certificate on the Kafka topic ${row.kafka_topic}.`,
      );
  }
  // A generated server's definition follows its REST API (mcp-from-rest). Its backend, policy and
  // gateways are still the publisher's to configure, so only a new definition is refused here.
  if (body.spec !== undefined || body.specUrl || body.discoverUrl) {
    assertNotGenerated(row, "a generated definition cannot be replaced");
  }
  const previous = currentSnapshot(ctx, row.id, environment);
  if (!previous)
    throw conflict("publish or promote to this environment first");
  const builtOn = pendingOperation(ctx.app.db, row.id, environment)?.id;
  assertNoWithdrawal(ctx.app.db, row.id, environment);
  // Required from here on, including for a row published before domains existed: the save that
  // classifies it is also the save that moves its path, so both happen at once or neither does.
  const taxonomy = readTaxonomy(
    body,
    { domain: row.domain, subdomain: row.subdomain },
    true,
  );
  // The new definition, when this save carries one, is read before the policy is checked: the policy
  // is checked against the operations it will have, which a new definition may change.
  const source =
    body.spec !== undefined || body.specUrl || body.discoverUrl
      ? await revisionSource(ctx, row, body)
      : null;
  const config = await settings(
    ctx,
    { ...body, applicationId: row.application_id, name: row.name },
    row.kind,
    environment,
    taxonomy,
    row.api_version,
    row,
    source ? operationsOfModel(source.model) : operationsFromIndex(revisionIndexOf(ctx.app.db, previous.revisionId)),
    previous,
  );
  return ctx.app.db.transaction(() => {
    confirmAuthority(ctx, row.application_id, reviewedAsAdmin);
    const current = getResource(ctx, row.id);
    if (current.application_id !== row.application_id) throw conflict("The publisher has changed");
    const duplicate = repeated(ctx, requestDigest, options);
    if (duplicate) return duplicate;
    if (!options?.generated) assertIfMatch(ctx, current);
    assertNoWithdrawal(ctx.app.db, row.id, environment);
    if (!currentSnapshot(ctx, row.id, environment)) throw conflict("This stage was withdrawn");
    // Given up while this one was being read: queued now, it would bring the cancelled change back.
    if (builtOn && ctx.app.db.query("SELECT 1 FROM operation WHERE id=? AND state='superseded'").get(builtOn))
      throw conflict("The change this one was built on was cancelled. Refresh and try again");
    assertRouteFree(ctx, row.id, environment, config.host, config.basePath);
    let revisionId = previous.revisionId;
    if (source) {
      writeRevision(ctx, getResource(ctx, row.id), source, "revision.create");
      revisionId = ctx.app.db
        .query<{ id: string }, [string]>(
          "SELECT id FROM revision WHERE resource_id=? ORDER BY rev DESC LIMIT 1",
        )
        .get(row.id)!.id;
    }
    // `docsUrl` absent means the caller's form does not carry the field (the policy tab, the
    // definition tab) — not that the link should go. Sending `""` is how it is cleared.
    const docsUrl = readDocsUrl(body.docsUrl);
    ctx.app.db.run(
      "UPDATE resource SET updated_at=?,description=COALESCE(?,description),docs_url=?,domain=?,subdomain=? WHERE id=?",
      [
        nowIso(),
        body.description ?? null,
        docsUrl === undefined ? row.docs_url : docsUrl,
        taxonomy.domain,
        taxonomy.subdomain,
        row.id,
      ],
    );
    reindexResource(ctx.app.db, row.id);
    return queue(ctx, row.application_id, row.id, environment, "configure", {
      ...config,
      revisionId,
      requestDigest,
    }, options);
  })();
}

function confirmPlan(reviewed: unknown, current: string) {
  if (reviewed !== current) throw conflict("Configuration changed. Refresh the preview and confirm again.");
}

export function promotionFingerprint(ctx: Ctx, id: string, from: string, to: string) {
  const db = ctx.app.db;
  assertNoWithdrawal(db,id,from);
  assertNoWithdrawal(db,id,to);
  return digestOf({
    resource: getResource(ctx,id),
    stages: [from,to].map(stage => {
      const snapshot = currentSnapshot(ctx,id,stage);
      const revision = snapshot && db.query("SELECT version_digest,pruned_at FROM revision WHERE id=?").get(snapshot.revisionId);
      return {stage, snapshot, revision, local:[...unitsWithOrigin(db,id,stage)], rules:globalRulesFor(db,id,stage)};
    }),
  });
}

/**
 * `POST /api/resources/:id/promote`: the previous stage's snapshot, carried one stage on.
 *
 * A topic's API is not given a backend or a certificate by whoever promotes it: both are the
 * target stage's own — that stage's shared proxy and that stage's topic of the same name — and the
 * promotion is refused, saying which is missing, until both exist (kafka-rest-proxy, "A topic's
 * API is promoted to where its topic is").
 */
export async function promoteResource(
  ctx: Ctx,
  row: ResourceRow,
  requested: PublishInput,
  options?: SpineOptions,
): Promise<Response> {
  assertCan(ctx.user, row.application_id, "promote this API");
  const reviewedAsAdmin = Boolean(ctx.user?.isAdmin);
  const environment = env(ctx, requested.environment);
  const requestDigest = digestOf({ path: ctx.url.pathname, body: requested });
  const again = repeated(ctx, requestDigest, options);
  if (again && options?.reviewPromotion) throw conflict("Scheduled command key already used");
  if (again) return again;
  const index = ctx.app.config.promotionChain.indexOf(environment);
  if (index < 1) throw badRequest("promote to TEST or PROD");
  const body = row.kafka_topic
    ? { ...requested, ...topicApiBinding(ctx.app.db, row, environment) }
    : requested;
  const sourceEnvironment = ctx.app.config.promotionChain[index - 1]!;
  const source = currentSnapshot(ctx, row.id, sourceEnvironment);
  if (!source)
    throw conflict(`publish to ${sourceEnvironment.toUpperCase()} first`);
  const sourceOp = ctx.app.db
    .query<{ id: string }, string[]>(
      "SELECT id FROM operation WHERE resource_id=? AND environment=? AND state<>'superseded' ORDER BY rowid DESC LIMIT 1",
    )
    .get(row.id, sourceEnvironment);
  const target = currentSnapshot(ctx, row.id, environment);
  /**
   * Per unit, by the same rule the release plan applies (`mergePromotedPolicy`): a unit set on this
   * stage is kept, a unit a promotion carried follows the source — new value, or gone when the source
   * dropped it — and a unit only the source has arrives. It used to be all or nothing: the source's
   * whole document, or this stage's whole document as soon as it had one unit of its own, so a unit
   * added upstream never arrived and a removal upstream did here but not on the release path. The
   * source is read off its snapshot, which a pending operation has not written to rows yet.
   */
  const merge = mergePromotedPolicy(
    sourceUnits(ctx.app.db, row.id, sourceEnvironment, source.policy),
    unitsWithOrigin(ctx.app.db, row.id, environment),
    sourceEnvironment,
    environment,
  );
  const carried = Object.fromEntries([...merge.units].map(([unit, entry]) => [unit, entry.value]));
  const defaults = {
    ...source,
    backend: target?.backend ?? {},
    host: target?.host ?? source.host,
    basePath: target?.basePath ?? source.basePath,
    policy: carried,
    // Where it is already answering here, if anywhere. Not carried over from the source: the
    // gateway names may not line up across environments, and a promotion into a locality this
    // environment does not have is a decision, not a default.
    gateways: target?.gateways,
  };
  if (!target && !body.backendUrl && !body.urls)
    throw badRequest(
      `backendUrl is required for the first promotion to ${environment.toUpperCase()}`,
    );
  // A promotion carries the taxonomy the resource already has: the domain belongs to the API,
  // not to one environment's route, so it is never re-asked here and never differs across the
  // chain. A row published before domains existed promotes unchanged rather than being blocked
  // — it gets classified on its next edit, which is where the path can move safely.
  const reviewState = () => promotionFingerprint(ctx, row.id, sourceEnvironment, environment);
  const reviewed = reviewState();
  if (requested.reviewDigest !== undefined || options?.reviewPromotion) confirmPlan(requested.reviewDigest, reviewed);
  const config = await settings(
    ctx,
    { ...body, applicationId: row.application_id, name: row.name },
    row.kind,
    environment,
    { domain: row.domain, subdomain: row.subdomain },
    row.api_version,
    row,
    operationsFromIndex(revisionIndexOf(ctx.app.db, source.revisionId)),
    defaults,
    { carried, before: target?.policy ?? null },
  );
  return ctx.app.db.transaction(() => {
    confirmAuthority(ctx, row.application_id, reviewedAsAdmin);
    const duplicate = repeated(ctx, requestDigest, options);
    if (duplicate && options?.reviewPromotion) throw conflict("Scheduled command key already used");
    if (duplicate) return duplicate;
    confirmPlan(reviewed, reviewState());
    assertRouteFree(ctx, row.id, environment, config.host, config.basePath);
    const commit = () => {
      arrived(ctx.app, row, environment);
      return queue(ctx, row.application_id, row.id, environment, "promote", {
        ...config,
        revisionId: source.revisionId,
        // Unless the caller sent a document, which is then this stage's own.
        ...(body.policy !== undefined
          ? {}
          : {
              seededFrom: sourceEnvironment,
              seededUnits: [...merge.units].filter(([, entry]) => entry.origin === "seeded").map(([unit]) => unit),
            }),
        sourceEnvironment,
        sourceOperationId: sourceOp?.id,
        requestDigest,
      }, options);
    };
    if (!options?.reviewPromotion) return commit();
    return options.reviewPromotion(digestOf({ reviewed, config, requestDigest, source: sourceOp?.id ?? null }), commit);
  })();
}

/**
 * What has to exist beside a resource the moment it reaches a stage. Only the shared Kafka proxy
 * has anything: the platform's own subscription to it there, whose key every topic's API in that
 * stage presents. Written in the same transaction as the operation, so there is never a moment when
 * the proxy is on its way to a stage and the key that reaches it is not (kafka-rest-proxy).
 */
function arrived(app: App, row: ResourceRow, environment: string): void {
  if (row.platform_role === KAFKA_PROXY_ROLE) ensurePlatformSubscription(app, row.id, environment);
}

/** The owner resolver for `GET /api/operations/:id` — an operation names its application directly. */
function operationOwner(ctx: Ctx): string {
  const row = ctx.app.db
    .query<{ application_id: string }, [string]>("SELECT application_id FROM operation WHERE id=?")
    .get(ctx.params.id!);
  if (!row) throw notFound("operation not found");
  return row.application_id;
}

/**
 * `POST /api/publish`'s own rule: the application it publishes for, named in the body. `publishResource`
 * itself still asserts the same thing (it is also the spine `kafka-rest-proxy` publishes through, which
 * has no route of its own to declare a rule on) — the redundancy is accepted rather than trusted away.
 */
const publishOwner = ownerInBody<PublishInput>(
  "publish for this application",
  (body) => body.applicationId,
  { maxBytes: (config) => config.maxSpecBytes + 32768 },
);

export function registerOperationRoutes(router: Router) {
  router.add("GET", "/api/operations", READ, (ctx) => {
    const user = ctx.user,
      applicationId = ctx.url.searchParams.get("applicationId");
    // Narrower than the route's own `READ`: filtering to one application is itself something only
    // that application's members (or an admin) may ask for, so it stays a check in the handler.
    if (applicationId)
      assertCan(user, applicationId, "read this application activity");
    const scope = applicationId
      ? [applicationId]
      : user.isAdmin
        ? null
        : user.applications;
    const where =
      scope === null
        ? ""
        : ` WHERE o.application_id IN (${scope.map(() => "?").join(",") || "NULL"})`;
    const rows = ctx.app.db
      .query<OperationRow, string[]>(
        `SELECT o.*,r.name AS resource_name,r.kind AS resource_kind FROM operation o LEFT JOIN resource r ON r.id=o.resource_id${where} ORDER BY o.rowid DESC LIMIT 500`,
      )
      .all(...(scope ?? []));
    return json({ items: rows.map(operationView) });
  });
  router.add("POST", "/api/operations/:id/restore", owner("restore operating limits", operationOwner), async ctx => {
    const body = await readJson<{ digest?: string; preview?: boolean }>(ctx, 4096);
    const preview = body?.preview === true;
    const digest = body?.digest;
    if (!preview && typeof digest !== "string") throw badRequest("Preview the restore and confirm its digest");
    const requestDigest = digestOf({ path: ctx.url.pathname, digest: digest ?? null });
    if (!preview) {
      const existing = repeated(ctx, requestDigest);
      if (existing) return existing;
    }
    const plan = restorePlan(ctx);
    const { row, snapshot } = plan;
    const environment = assertEnvironment(ctx.app.config, plan.preview.environment);
    if (!preview) {
      if (!plan.preview.changes.length) throw conflict("Refresh the restore preview");
      confirmPlan(digest, plan.preview.digest);
      assertIfMatch(ctx, row);
    }
    const reviewedAsAdmin = ctx.user.isAdmin;
    const config = await settings(ctx, { ...plan.body, applicationId: row.application_id, name: row.name },
      row.kind, environment, { domain: row.domain, subdomain: row.subdomain }, row.api_version,
      row, operationsFromIndex(revisionIndexOf(ctx.app.db, snapshot.revisionId)), snapshot);
    return ctx.app.db.transaction(() => {
      confirmAuthority(ctx, row.application_id, reviewedAsAdmin);
      if (!preview) {
        const duplicate = repeated(ctx, requestDigest);
        if (duplicate) return duplicate;
      }
      const refreshed = restorePlan(ctx);
      confirmPlan(plan.preview.digest, refreshed.preview.digest);
      assertRouteFree(ctx, row.id, environment, config.host, config.basePath);
      if (preview) return json(plan.preview);
      assertIfMatch(ctx, refreshed.row);
      ctx.app.db.run("UPDATE resource SET updated_at=? WHERE id=?", [nowIso(), row.id]);
      const response = queue(ctx, row.application_id, row.id, environment, "configure", {
        ...config, revisionId: snapshot.revisionId, requestDigest,
      });
      writeAudit(ctx.app.db, { actor: ctx.user.id, action: "configuration.restore", subject: "resource:" + row.id,
        outcome: "ok", detail: { source: ctx.params.id, environment, units: plan.preview.changes.map(c => c.unit) } });
      return response;
    })();
  });
  router.add("GET", "/api/operations/:id/timeline", owner("read this operation history", operationOwner), ctx => json(timeline(ctx)));
  router.add("GET", "/api/operations/:id", owner("read this operation", operationOwner), (ctx) => {
    const row = ctx.app.db
      .query<OperationRow, [string]>("SELECT * FROM operation WHERE id=?")
      .get(ctx.params.id!);
    if (!row) throw notFound("operation not found");
    return json(operationView(row));
  });
  router.add("POST", "/api/operations/:id/cancel", owner("cancel this operation", operationOwner), (ctx) =>
    ctx.app.db.transaction(() => {
      const read = () => ctx.app.db.query<OperationRow, [string]>("SELECT * FROM operation WHERE id=?").get(ctx.params.id!);
      const row = read();
      if (!row) throw notFound("operation not found");
      const cancelled = cancelOperation(ctx.app.db, row.id, ctx.user.id);
      if (cancelled.length === 0) {
        throw conflict(
          row.state === "superseded" ? "This change was already cancelled or replaced" : "This change is already applied and cannot be cancelled",
        );
      }
      writeAudit(ctx.app.db, {
        actor: ctx.user.id,
        action: "operation.cancel",
        subject: "resource:" + row.resource_id,
        outcome: "ok",
        detail: { operationId: row.id, kind: row.kind, environment: row.environment, was: row.state, cancelled },
      });
      return json({ ...operationView(read()!), cancelled });
    })(),
  );
  router.add("POST", "/api/publish", publishOwner, async (ctx) =>
    publishResource(ctx, await readJson<PublishInput>(ctx, ctx.app.config.maxSpecBytes + 32768)),
  );
  /**
   * Where this resource exists, independent of which environment is selected.
   *
   * Its own read rather than a field on the editor payload: the shell draws the environment
   * switcher, and the switcher must not change shape when the environment changes — so the one
   * question it asks is keyed by the resource alone and is not re-asked on every switch.
   */
  router.add("GET", "/api/resources/:id/environments", READ, (ctx) => {
    const row = getResource(ctx, ctx.params.id!);
    return json({ environments: environmentsOf(ctx, row.id) });
  });
  router.add("GET", "/api/resources/:id/editor", READ, (ctx) => {
    const row = getResource(ctx, ctx.params.id!),
      environment = env(
        ctx,
        ctx.url.searchParams.get("environment") ?? undefined,
      );
    const snapshot = currentSnapshot(ctx, row.id, environment);
    const canEdit = can(ctx.user, row.application_id);
    const revision = snapshot
      ? ctx.app.db
          .query<{ original: string | Uint8Array; index_json: StoredText | null }, [string]>(
            "SELECT original, index_json FROM revision WHERE id=?",
          )
          .get(snapshot.revisionId)
      : null;
    const definition = revision ? readSource(revision.original) : null;
    // Whether each operation of the definition in force is validated, and when not, why
    // (api-edit-properties, "Show the operations the definition declares"). The index already
    // carries it — computed once, when the revision was compiled — so this is a read, not a
    // recompile. Routing fields only; the schemas stay in the artifact.
    let validation: Array<{ id: string; method: string; template: string; selector?: string; schemaState: string }> = [];
    try {
      validation = (JSON.parse(readIndex(revision?.index_json) ?? "[]") as ConfigOperation[]).map((op) => ({
        id: op.id,
        method: op.method,
        template: op.template,
        ...(op.selector ? { selector: op.selector } : {}),
        schemaState: op.schemaState,
      }));
    } catch {
      validation = [];
    }
    const owner = ctx.app.db
      .query<{ name: string }, [string]>("SELECT name FROM application WHERE id=?")
      .get(row.application_id);
    return json({
      resource: {
        id: row.id,
        name: row.name,
        kind: row.kind,
        applicationId: row.application_id,
        applicationName: owner?.name ?? row.application_id,
        apiVersion: row.api_version,
        suspended: !!ctx.app.db.query("SELECT 1 FROM usage_activity WHERE kind='api' AND id=? AND suspended IS NOT NULL").get(row.id),
        description: row.description,
        /** The one external documentation link, so the workspace can offer it as a header action. */
        docsUrl: row.docs_url ?? null,
        domain: row.domain ?? null,
        subdomain: row.subdomain ?? null,
        /**
         * The Kafka topic this API is generated from, or the platform role it plays
         * (kafka-rest-proxy) — so the workspace can say which of its parts are the platform's to
         * change before the owner edits one and is refused.
         */
        kafkaTopic: row.kafka_topic ?? null,
        platformRole: row.platform_role ?? null,
        etag: etagOf(row),
        canEdit,
        // One sentence saying why, rather than controls that vanish (finding 8). Present for
        // everybody so the screen never has to decide whether to render a reason it does not have.
        editReason: canEdit
          ? null
          : // In the resource's own noun: an A2A agent was told "This API belongs to …" (ui-review).
            `This ${resourceNoun(row.kind, Boolean(row.kafka_topic))} belongs to ${owner?.name ?? row.application_id}. You can read it here; ` +
            "only somebody in that application can change it.",
      },
      environment,
      // A non-owner sees what the API *is*, never how it is wired: backend addresses are internal
      // topology and the policy document names credentials, certificates and header rules
      // (finding 3). `published` keeps the one bit the workspace actually needs from `settings` —
      // whether this environment has it at all — without the rest.
      settings: snapshot
        ? canEdit
          ? {
              host: snapshot.host,
              basePath: snapshot.basePath,
              backend: snapshot.backend,
              policy: snapshot.policy,
              gateways: snapshot.gateways ?? [],
            }
          : {
              host: snapshot.host,
              basePath: snapshot.basePath,
              // Which gateways it answers on is not topology: it is half of the address, and
              // every URL on this screen is built from it.
              gateways: snapshot.gateways ?? [],
              redacted: true,
            }
        : null,
      /** Where it actually answers here: one entry per address of every gateway it is on. */
      urls: publishedUrlsFor(ctx.app.db, row.id, environment),
      published: Boolean(snapshot),
      /** Every stage it answers in, so a Kafka proxy's page can offer only those (kafka-rest-proxy). */
      stages: ctx.app.config.promotionChain.filter((stage) => stage === environment ? Boolean(snapshot) : Boolean(currentSnapshot(ctx, row.id, stage))),
      /**
       * A topic's API's topic in this stage, and whether the certificate it produces with is still
       * usable — without one it cannot reach the shared proxy at all, which the proxy page says
       * before anything else (kafka-rest-proxy, "The proxy's own page").
       */
      kafka: row.kafka_topic
        ? (() => {
            const topic = ctx.app.db
              .query<{ id: string; certificate_id: string | null; application_id: string; environment: string }, [string, string, string]>(
                "SELECT id, certificate_id, application_id, environment FROM kafka_topic WHERE application_id = ? AND name = ? AND environment = ? AND state <> 'deleted'",
              )
              .get(row.application_id, row.kafka_topic, environment);
            return {
              topic: row.kafka_topic,
              topicId: topic?.id ?? null,
              certificateValid: topic ? certificateUsable(ctx.app.db, topic.certificate_id, topic) === true : false,
            };
          })()
        : null,
      /**
       * What runs here and where each part of it came from: the global rules that apply, the owner's
       * settings one of them outranks, and the exceptions. `settings.policy` is the API's own part only.
       */
      policy: snapshot
        ? canEdit
          ? policyView(ctx.app.db, row, environment, snapshot.policy)
          : consumerView(policyView(ctx.app.db, row, environment, snapshot.policy))
        : null,
      definition,
      validation,
      products: ctx.app.db
        .query(
          "SELECT p.id,p.name,p.lifecycle FROM product p JOIN product_member pm ON pm.product_id=p.id WHERE pm.resource_id=? ORDER BY p.name,p.id",
        )
        .all(row.id),
      // Every version of this API, so the workspace can offer the switcher and the next identifier
      // without a second round trip. Siblings are the rows sharing an application and a name.
      versions: ctx.app.db
        .query(
          "SELECT id,api_version AS apiVersion,lifecycle FROM resource WHERE application_id=? AND name=? ORDER BY api_version",
        )
        .all(row.application_id, row.name),
    });
  });
  router.add(
    "POST",
    "/api/resources/:id/configure",
    owner("configure this API", resourceOwner),
    async (ctx) => {
      const body = await readJson<PublishInput>(ctx, ctx.app.config.maxSpecBytes + 32768);
      return configureResource(ctx, getResource(ctx, ctx.params.id!), body);
    },
  );
  router.add(
    "POST",
    "/api/resources/:id/promote",
    owner("promote this API", resourceOwner),
    async (ctx) => {
      const body = await readJson<PublishInput>(ctx);
      return promoteResource(ctx, getResource(ctx, ctx.params.id!), body);
    },
  );
}

/**
 * A current complete configuration must be acknowledged by every instance that could still be
 * serving it — each against its own gateway's document, because two gateways in one environment
 * serve different subsets of it and comparing both to the union would say "behind" forever.
 *
 * A gateway that is merely *offline* still counts, and that is deliberate: reporting an operation
 * complete while one gateway has not taken the change is a claim about a gateway nobody has heard
 * from, and a consumer told an API is live would get a 404 from it. It stays visibly pending
 * instead, and the returning instance converges it with no resubmission — `native-workflows`
 * covers exactly that.
 *
 * What does *not* count is a replica that has been silent long enough to be gone rather than
 * restarting. That distinction was missing, and its absence is a bug with a long reach: an
 * operation reaches `complete`, a subscription reaches `active`, and — the one people notice — a
 * withdrawn subscription reaches `revoked` only through here. A container replaced during a
 * redeploy, or a gateway process killed rather than drained, leaves a row with `revoked_at IS NULL`
 * and a `last_seen_at` that never advances again. Every one of those three transitions then waits
 * on it forever, with no timeout on the far side and nothing on any screen saying which replica is
 * being waited for, until an administrator revokes the dead token by hand.
 *
 * So the rule has three cases rather than two:
 *
 *  - **Never seen** — a token was minted and nothing has used it. It does not count: it serves
 *    nobody, and what it fetches first is the current document. It used to count, as "expected
 *    imminently", and a gateway that could not reach the portal (2026-12-27, a firewall) then held
 *    every change in its environment for as long as nobody took its token back. What that rule was
 *    for, a publish completing before its gateway ever read it, `required` below refuses by itself.
 *  - **Seen recently** — including "offline" by the 30-second display threshold. It counts. A
 *    rolling restart passes through here and must not abandon the fleet mid-flight.
 *  - **Silent beyond `INSTANCE_ABANDONED_AFTER_SEC`** — it is not restarting, it is gone. It does
 *    not count. It is serving nobody, so it is not honouring the key being withdrawn either, and
 *    it will fetch the current document if it ever returns, because that is the only thing it
 *    fetches.
 *
 * The threshold is an order of magnitude above the staleness one on purpose: staleness answers "is
 * this replica healthy right now" for a screen, and reusing it here would abandon a fleet during
 * any restart slower than half a minute.
 *
 * The other half of the same trouble is a whole gateway that stays away. Whatever is on it waits
 * for it, truthfully; what was never on it does not (`Fleet.applied`, and `runOperations`). A
 * withdrawn key is the exception and waits for all of them: a gateway cut off from the portal keeps
 * serving what it has, that key included.
 *
 * No instance left after that filter is still false. An environment with nothing serving it has not
 * converged on anything; it is an environment that is down.
 *
 * And a counted replica has applied the change only if it also reports no `activationBlocked`
 * (review 2026-12-11 §Q1, `control-plane-surface` "Report whether the fleet has applied..."). The
 * digest alone said the replica was handed the document; the block says it is not serving it whole.
 */
export function fleetApplied(app: App, environment: string): boolean {
  return fleetState(app, environment).whole;
}

interface Fleet {
  /** Every gateway of the environment that has or had something published on it runs its current document. */
  whole: boolean;
  /** The gateways that do, by id: each has a replica that reported lately, and none that disagrees. */
  applied: Set<string>;
}

function fleetState(app: App, environment: string): Fleet {
  const none = { whole: false, applied: new Set<string>() };
  if (projectionSummary(app,environment)?.errors.length !== 0) {
    return none;
  }
  const targets = gatewaysIn(app.db, environment);
  // Each gateway's own document, the one its replicas poll — for a single gateway too. The
  // environment-wide build used to stand in for it there, which differs as soon as that gateway has
  // a setting of its own: the replica's digest never matched and the environment never converged.
  const digests = new Map(
    targets.map((t) => [t.id, projectionSummary(app,environment,t.id)?.digest]),
  );
  if([...digests.values()].includes(undefined))return none;
  const freshAfter = Date.now() - app.config.instanceStaleAfterSec * 1000;
  const required = app.db.query<{ target_id: string }, [string,string]>(
    "SELECT DISTINCT target_id FROM route_gateway WHERE environment=? UNION SELECT target_id FROM gateway_retirement WHERE environment=?",
  ).all(environment, environment);
  const abandonedBefore = Date.now() - app.config.instanceAbandonedAfterSec * 1000;
  const counted = app.db
    .query<
      {
        target_id: string;
        config_digest: string | null;
        last_seen_at: string | null;
        process_json: string | null;
      },
      [string]
    >(
      `SELECT gi.target_id,gi.config_digest,gi.last_seen_at,gi.process_json FROM gateway_instance gi JOIN target t ON t.id=gi.target_id WHERE t.environment=? AND gi.revoked_at IS NULL`,
    )
    .all(environment)
    // `digests.has` drops the orphan too: a replica whose gateway has since been deleted belongs to
    // no document this environment still builds, so there is nothing it could be running.
    .filter(
      (i) =>
        digests.has(i.target_id) &&
        i.last_seen_at !== null && Date.parse(i.last_seen_at) >= abandonedBefore,
    );
  // Two facts, asked separately (review 2026-12-11 §Q1). The digest says the replica was handed the
  // current document; the block says whether it is serving it whole. A replica with the digest and a
  // coverage block is running a partial snapshot, and an operation that promises the change reached
  // the fleet must not complete on it — the gateway's own `/readyz` answers 503 for that replica.
  const behind = new Set(counted
    .filter((i) => i.config_digest !== digests.get(i.target_id) || activationBlockedIn(i.process_json) !== null)
    .map((i) => i.target_id));
  const applied = new Set(counted
    .filter((i) => !behind.has(i.target_id) && Date.parse(i.last_seen_at!) >= freshAfter)
    .map((i) => i.target_id));
  return {
    whole: counted.length > 0 && behind.size === 0 && required.every(({target_id}) => applied.has(target_id)),
    applied,
  };
}

/**
 * Whether the gateways this operation changed have it: the ones its API was on and the ones it is on,
 * written down when it was applied. One deleted since is not waited for. With none of them left, or
 * for an operation applied before they were written down, it is the whole environment.
 */
function reachedItsGateways(operation: OperationRow, fleet: Fleet, existing: Set<string>): boolean {
  const { gateways } = JSON.parse(operation.result_json ?? "{}") as { gateways?: string[] };
  const mine = (gateways ?? []).filter((id) => existing.has(id));
  return fleet.whole || (mine.length > 0 && mine.every((id) => fleet.applied.has(id)));
}
export function runOperations(app: App): void {
  const db = app.db;
  // Select eligible heads before limiting the batch. Thirty followers waiting for the
  // same acknowledgement otherwise keep every later resource out of the runner forever.
  // Finish reading before the first write and keep the guards in the apply transaction.
  const candidates = db.query<OperationRow, [string]>(`
    SELECT o.* FROM operation o
    WHERE o.state IN ('queued','retrying','blocked') AND (o.next_attempt_at IS NULL OR o.next_attempt_at<=?)
      AND NOT EXISTS (SELECT 1 FROM operation earlier
        WHERE earlier.resource_id=o.resource_id AND earlier.environment=o.environment
          AND earlier.rowid<o.rowid AND earlier.state NOT IN ('complete','superseded'))
      AND (json_extract(o.input_json,'$.sourceOperationId') IS NULL OR EXISTS (
        SELECT 1 FROM operation parent WHERE parent.id=json_extract(o.input_json,'$.sourceOperationId')
          AND parent.state='complete'))
    ORDER BY o.rowid`);
  const pending: OperationRow[] = [];
  const unconfirmedSources = new Set<string>();
  for (const candidate of candidates.iterate(nowIso())) {
    const { sourceEnvironment, sourceOperationId } = JSON.parse(candidate.input_json) as Snapshot;
    if (sourceEnvironment && !sourceOperationId &&
        (unconfirmedSources.has(sourceEnvironment) || !fleetApplied(app, sourceEnvironment))) {
      unconfirmedSources.add(sourceEnvironment);
      continue;
    }
    pending.push(candidate);
    if (pending.length === 30) break;
  }
  for (const operation of pending) {
    try {
      const snapshot = JSON.parse(operation.input_json) as Snapshot;
      // Do expensive projection work before opening the write transaction. There is
      // no await between the check and the write. Reject a concurrent external commit
      // by comparing SQLite's per-connection data_version in the transaction snapshot.
      const source = snapshot.sourceOperationId ? undefined : snapshot.sourceEnvironment;
      const version = () => db.query<{data_version:number},[]>("PRAGMA data_version").get()!.data_version;
      const observed = source ? version() : undefined;
      if (source && !fleetApplied(app,source)) continue;
      publication(app,operation.environment,({validate,environmentConfig}) => {
        if (source && version()!==observed) return;
        // Preserve captured promotions: a source operation cannot be skipped while a child waits for it.
        const earlier = db
          .query<{ id: string }, string[]>(
            "SELECT id FROM operation WHERE resource_id=? AND environment=? AND rowid<(SELECT rowid FROM operation WHERE id=?) AND state NOT IN ('complete','superseded') LIMIT 1",
          )
          .get(operation.resource_id, operation.environment, operation.id);
        if (earlier) return;
        if (snapshot.sourceOperationId) {
          const parent = db
            .query<{ state: string }, [string]>(
              "SELECT state FROM operation WHERE id=?",
            )
            .get(snapshot.sourceOperationId);
          if (parent?.state !== "complete") return;
        }
        // Which gateways this operation puts the API on. Names, resolved here rather than at
        // request time, because the row it writes has to be the one that exists now — a gateway
        // could have been removed while the operation sat in the queue.
        const chosen = snapshot.gateways
          ? resolveGateways(db, operation.environment, snapshot.gateways)
          : {
              ids: gatewaysIn(db, operation.environment).map((t) => t.id),
              missing: [] as string[],
            };
        if (chosen.missing.length > 0)
          throw new Error(
            `${operation.environment.toUpperCase()} has no gateway named ` +
              `${chosen.missing.map((n) => `"${n}"`).join(", ")}.`,
          );
        if (chosen.ids.length === 0)
          throw new Error(
            "Environment has no gateway to publish on; deployment will resume automatically.",
          );
        const targets = db
          .query<{ id: string; paused: number }, string[]>(
            `SELECT id,paused FROM target WHERE environment=? AND id IN (${chosen.ids
              .map(() => "?")
              .join(",")})`,
          )
          .all(operation.environment, ...chosen.ids);
        // Every chosen gateway has to be able to take it. Deploying to the half that is running
        // would leave the API answering in one locality and not the other, which is the one state
        // "published on both" must never quietly mean.
        if (targets.length === 0 || targets.some((t) => t.paused))
          throw new Error(
            "Environment is unavailable; deployment will resume automatically.",
          );
        const target = targets[0]!;
        db.run(
          "INSERT INTO route(resource_id,environment,host,base_path) VALUES (?,?,?,?) ON CONFLICT(resource_id,environment) DO UPDATE SET host=excluded.host,base_path=excluded.base_path",
          [
            operation.resource_id,
            operation.environment,
            snapshot.host,
            snapshot.basePath,
          ],
        );
        const placedBefore = db
          .query<{ target_id: string }, [string, string]>("SELECT target_id FROM route_gateway WHERE resource_id=? AND environment=?")
          .all(operation.resource_id!, operation.environment)
          .map((g) => g.target_id);
        const gateways = [...new Set([...placedBefore, ...chosen.ids])];
        // Replaced wholesale rather than merged: the snapshot is the whole answer to "where does
        // this answer", so a gateway dropped from the selection has to stop being told about it.
        db.run("DELETE FROM route_gateway WHERE resource_id=? AND environment=?", [
          operation.resource_id,
          operation.environment,
        ]);
        for (const id of chosen.ids)
          db.run(
            "INSERT INTO route_gateway(resource_id,environment,target_id) VALUES (?,?,?)",
            [operation.resource_id, operation.environment, id],
          );
        db.run(
          "INSERT INTO binding(resource_id,environment,backend_json) VALUES (?,?,?) ON CONFLICT(resource_id,environment) DO UPDATE SET backend_json=excluded.backend_json",
          [
            operation.resource_id,
            operation.environment,
            JSON.stringify(snapshot.backend),
          ],
        );
        // Read before the rows are replaced: a carried unit that a configure or a promotion writes
        // back unchanged is still the carried one, and stays `seeded` so the next promotion can
        // update it. Writing every unit of a configure `local` turned a whole stage's policy into
        // its own the first time anybody saved it, and nothing would follow upstream again.
        const before = unitsWithOrigin(db, operation.resource_id, operation.environment);
        const originOf = (unit: string, value: unknown): [string, string | null] => {
          const was = before.get(unit);
          const unchanged = was?.origin === "seeded" && digestOf(was.value) === digestOf(value);
          if (snapshot.seededFrom && (snapshot.seededUnits?.includes(unit) ?? true)) {
            return ["seeded", unchanged ? was!.seededFrom : snapshot.seededFrom];
          }
          if (!snapshot.seededFrom && unchanged) return ["seeded", was!.seededFrom];
          return ["local", null];
        };
        db.run(
          "DELETE FROM policy_entry WHERE resource_id=? AND environment=?",
          [operation.resource_id, operation.environment],
        );
        for (const [unit, value] of Object.entries(snapshot.policy)) {
          const [origin, seededFrom] = originOf(unit, value);
          db.run(
            "INSERT INTO policy_entry(resource_id,environment,unit_key,value_json,origin,seeded_from_env,updated_by,updated_at) VALUES (?,?,?,?,?,?,?,?)",
            [
              operation.resource_id,
              operation.environment,
              unit,
              JSON.stringify(value),
              origin,
              seededFrom,
              operation.actor,
              nowIso(),
            ],
          );
        }
        const revision = db
          .query<{ version_digest: string }, [string]>(
            "SELECT version_digest FROM revision WHERE id=?",
          )
          .get(snapshot.revisionId);
        if (!revision) throw new Error("Definition is unavailable.");
        db.run(
          "UPDATE release SET state='superseded' WHERE resource_id=? AND environment=? AND state='converged'",
          [operation.resource_id, operation.environment],
        );
        const releaseId = newId("rel");
        db.run(
          "INSERT INTO release(id,resource_id,revision_id,environment,state,version_digest,released_by,released_at) VALUES (?,?,?,?,'converged',?,?,?)",
          [
            releaseId,
            operation.resource_id,
            snapshot.revisionId,
            operation.environment,
            revision.version_digest,
            operation.actor,
            nowIso(),
          ],
        );
        db.run(
          "UPDATE revision SET frozen_at=COALESCE(frozen_at,?) WHERE id=?",
          [nowIso(), snapshot.revisionId],
        );
        const config=environmentConfig();
        if (!config.routes.some(r=>r.resourceId===operation.resource_id) || config.errors.length)
          throw new Error("Configuration could not be activated: "+JSON.stringify(config.errors));
        validate(operation.resource_id!);
        db.run(
          "UPDATE operation SET state='waiting-for-gateways',error=NULL,result_json=?,updated_at=? WHERE id=?",
          [
            JSON.stringify({ releaseId, configDigest: config.digest, gateways }),
            nowIso(),
            operation.id,
          ],
        );
      });
    } catch (error) {
      const attempts = operation.attempts + 1;
      db.run(
        "UPDATE operation SET state=?,attempts=?,error=?,next_attempt_at=?,updated_at=? WHERE id=?",
        [
          attempts >= 5 ? "blocked" : "retrying",
          attempts,
          (error as Error).message,
          retryAt(attempts),
          nowIso(),
          operation.id,
        ],
      );
    }
  }
  // Ask the fleet only where a row is waiting on its answer. With none, the transaction below
  // changes nothing, so skipping it is the same step the formal model's `converge` takes over an
  // empty selection — and it keeps an idle job loop from reading every environment's documents.
  const waiting = new Set(
    db
      .query<{ environment: string }, []>(
        `SELECT environment FROM operation WHERE state='waiting-for-gateways'
         UNION SELECT environment FROM gateway_retirement
         UNION SELECT environment FROM subscription WHERE state IN ('activating','revoking')`,
      )
      .all()
      .map((r) => r.environment),
  );
  for (const environment of app.config.promotionChain) {
    if (!waiting.has(environment)) continue;
    const fleet = fleetState(app, environment);
    if (!fleet.whole && fleet.applied.size === 0) continue;
    const existing = new Set(gatewaysIn(db, environment).map((t) => t.id));
    db.transaction(() => {
      if (fleet.whole) db.run("DELETE FROM gateway_retirement WHERE environment=?", [environment]);
      const done = db
        .query<OperationRow, [string]>(
          "SELECT * FROM operation WHERE environment=? AND state='waiting-for-gateways'",
        )
        .all(environment)
        .filter((o) => reachedItsGateways(o, fleet, existing));
      for (const o of done) {
        db.run(
          "UPDATE operation SET state='complete',updated_at=? WHERE id=?",
          [nowIso(), o.id],
        );
        emitIntegration(
          app,
          o.application_id,
          "email",
          "operation.complete",
          o.id,
          { subject: `${o.kind} complete in ${environment.toUpperCase()}` },
        );
      }
      if (!fleet.whole) {
        // A new key is needed only where its product's APIs are.
        db.run(
          `WITH placed AS (SELECT m.product_id, g.target_id FROM product_member m
             JOIN route_gateway g ON g.resource_id=m.resource_id AND g.environment=?1)
           UPDATE subscription SET state='active' WHERE environment=?1 AND state='activating'
             AND product_id IN (SELECT product_id FROM placed)
             AND product_id NOT IN (SELECT product_id FROM placed WHERE target_id NOT IN (SELECT value FROM json_each(?2)))`,
          [environment, JSON.stringify([...fleet.applied])],
        );
        return;
      }
      db.run(
        "UPDATE subscription SET state='active' WHERE environment=? AND state='activating'",
        [environment],
      );
      // Everywhere, not only where the product is: see `fleetApplied`.
      db.run(
        "UPDATE subscription SET state='revoked' WHERE environment=? AND state='revoking'",
        [environment],
      );
    })();
  }
}
