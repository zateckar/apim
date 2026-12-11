import { randomBytes } from "node:crypto";
import {
  Router,
  readJson,
  json,
  badRequest,
  notFound,
  conflict,
  owner,
  ownerInBody,
  READ,
  reauthorize,
  type Ctx,
  type SessionCtx,
} from "./router.ts";
import { can } from "./auth.ts";
import { newId, nowIso, type DB } from "./db.ts";
import { emitIntegration, requestApproval } from "./integrations.ts";
import { writeAudit } from "./audit.ts";
import { domainError } from "../../shared/domains.ts";
import { TOPIC_SCHEMA_TYPES, topicApiBlockers, topicApiDefinition } from "../../shared/kafka-proxy.ts";
import {
  PLAYGROUND_MAX_HEADERS,
  PLAYGROUND_MAX_MESSAGES,
  PLAYGROUND_MAX_VALUE,
  TOPIC_AUTH_TYPES,
  TOPIC_COMPATIBILITIES,
  TOPIC_LIMITS,
  TOPIC_NAME_PATTERN,
  TOPIC_OPERATIONS,
  TOPIC_SIZES,
  TOPIC_SIZE_RULES,
  MIB,
  buildTopicName,
  capacityError,
  footprintBytes,
  retentionLimitBytes,
  segmentBytesFor,
  sizeLimitError,
  type TopicShape,
  displayNameError,
  dnMatches,
  groupIdFor,
  principalError,
  schemaCheck,
  topicFamily,
  topicVersion,
  versionError,
  wikiLinkError,
  type TopicOperation,
} from "../../shared/kafka.ts";
import { certificateUsable, parseSchema, topicApiOf, type TopicRow } from "./kafka-proxy.ts";
import { configureResource, currentSnapshot } from "./operations.ts";
import { getResource } from "./api/common.ts";
import { HttpError } from "./errors.ts";
import {
  BrokerError,
  brokerTarget,
  kafkaAnySimulated,
  kafkaSimulated,
  registrySchemaOf,
  SchemaRegistry,
  subjectOf,
} from "./kafka-broker.ts";
import { kafkaCapacity } from "./kafka-capacity.ts";
import {
  KafkaWireError,
  classifySocketError,
  oauthToken,
  produceMessage,
  readMessages,
  withWireSlot,
  type WireAuth,
  type WireTarget,
} from "./kafka-wire.ts";
import { decrypt } from "./crypto.ts";
import { caBundleFor } from "./trust-store.ts";

type Topic = TopicRow;

interface AccessRow {
  id: string;
  topic_id: string;
  application_id: string;
  purpose: string;
  state: string;
  requested_by: string;
  decision_by: string | null;
  created_at: string;
  principal: string | null;
  auth_type: string | null;
  operation: string;
  group_id: string | null;
  request_id: string | null;
  /** 1 when this DESCRIBE or DELETE came with its parent in its request (migration 29). */
  companion: number;
}

/** The columns a topic's navigation needs — its versions and stages — and nothing of its schema or API. */
type TopicHead = Pick<Topic, "id" | "name" | "environment" | "state" | "application_id" | "display_name">;

const LIVE = "('pending','activating','active','revoking')";

/** What a topic is produced with: its schema, how the registry holds it to its past, and its certificate. */
interface ContractInput {
  schemaType?: string | null;
  /** The definition as text, of any of the three types. */
  schemaDefinition?: string | null;
  /** A JSON topic's schema as an object — kept for the API clients written before any type had text. */
  schema?: unknown;
  compatibility?: string | null;
  certificateId?: string | null;
}
type Contract = Pick<TopicRow, "schema_type" | "schema_json" | "schema_text" | "compatibility" | "certificate_id">;

/**
 * The schema, compatibility and certificate a write is asking for, on top of what the topic has
 * (kafka-workspace, "A topic carries a schema of its type"). Absent keeps a field; `null` clears it.
 *
 * Every type carries its definition now. A JSON topic's is stored as JSON because it is also the
 * request body of the topic's HTTP API (kafka-rest-proxy) and the compiler reads it as an object;
 * an Avro or Protobuf topic's is stored as the text that was written, because that is what a
 * registry is handed. The check is `schemaCheck`, the one the wizard runs before Next.
 */
function readContract(
  db: Ctx["app"]["db"],
  topic: Pick<TopicRow, "application_id" | "environment" | "name"> & Partial<Contract>,
  body: ContractInput,
): Contract {
  let schemaType = topic.schema_type ?? null;
  const typeChanged = body.schemaType !== undefined && (body.schemaType || null) !== schemaType;
  if (body.schemaType !== undefined) {
    schemaType = body.schemaType || null;
    if (schemaType && !(TOPIC_SCHEMA_TYPES as readonly string[]).includes(schemaType))
      throw badRequest(`schemaType: one of ${TOPIC_SCHEMA_TYPES.join(", ")}`);
  }

  let text: string | null | undefined;
  if (body.schemaDefinition !== undefined) text = body.schemaDefinition || null;
  else if (body.schema !== undefined)
    text =
      body.schema === null || body.schema === ""
        ? null
        : typeof body.schema === "string"
          ? body.schema
          : JSON.stringify(body.schema);

  let schemaJson = topic.schema_json ?? null;
  let schemaText = topic.schema_text ?? null;
  // A new type with no new definition leaves nothing behind: the old definition was another
  // language's, and keeping it would be a JSON Schema filed under PROTOBUF.
  if (typeChanged && text === undefined) {
    schemaJson = null;
    schemaText = null;
  }
  if (text !== undefined) {
    if (text === null) {
      schemaJson = null;
      schemaText = null;
    } else {
      if (!schemaType) throw badRequest("schemaType: a definition needs its type — json, avro or protobuf");
      const check = schemaCheck(schemaType, text, topic.name);
      if (check.level === "error") throw badRequest(check.message);
      schemaJson = schemaType === "json" ? JSON.stringify(JSON.parse(text)) : null;
      schemaText = schemaType === "json" ? null : text;
    }
  }

  let compatibility = topic.compatibility ?? null;
  if (body.compatibility !== undefined) {
    compatibility = body.compatibility || null;
    if (compatibility && !(TOPIC_COMPATIBILITIES as readonly string[]).includes(compatibility))
      throw badRequest(`compatibility: one of ${TOPIC_COMPATIBILITIES.join(", ")}, or empty for the registry's default`);
  }

  let certificateId = topic.certificate_id ?? null;
  if (body.certificateId !== undefined) {
    certificateId = body.certificateId || null;
    if (certificateId && !certificateUsable(db, certificateId, topic))
      throw badRequest(
        `certificateId: choose a certificate of this topic's application in ` +
          `${topic.environment.toUpperCase()} that has not expired`,
      );
  }
  return {
    schema_type: schemaType,
    schema_json: schemaJson,
    schema_text: schemaText,
    compatibility,
    certificate_id: certificateId,
  };
}

/**
 * The definition as the editor shows it, whichever column holds it. `parsed` is the JSON column's one
 * parse, passed in so a row's schema is parsed once for a whole list (review 2026-12-11 §K12).
 */
function definitionOf(t: Pick<TopicRow, "schema_json" | "schema_text">, parsed: unknown): string | null {
  if (t.schema_json) return parsed === undefined ? t.schema_json : JSON.stringify(parsed, null, 2);
  return t.schema_text;
}

/** A JSON column's value, or `undefined` when it is empty or does not parse. */
function jsonOf(raw: string | null): unknown {
  if (!raw) return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

function intIn(value: unknown, field: keyof typeof TOPIC_LIMITS, label: string): number {
  const { min, max } = TOPIC_LIMITS[field];
  if (!Number.isInteger(value) || (value as number) < min || (value as number) > max)
    throw badRequest(`${label}: ${min}–${max}`);
  return value as number;
}

/**
 * The size budget and the cluster's room for it (kafka-workspace, "Topic size limits and cluster
 * capacity gate"): a shape outside the budget is `400 kafka-limit`, and `added` bytes the cluster
 * has no room for — or anything bigger than size S while its free space cannot be read — is
 * `400 kafka-capacity`. A simulated stage has no disks, so only the budget applies there.
 */
async function assertSize(ctx: Ctx, environment: string, shape: TopicShape, added: number): Promise<void> {
  const limit = sizeLimitError(shape);
  if (limit) throw badRequest(limit, { code: "kafka-limit" });
  if (added <= 0 || kafkaSimulated(ctx.app, environment)) return;
  const { capacity } = await kafkaCapacity(ctx.app, environment);
  const problem = capacityError(shape, added, capacity);
  if (problem) throw badRequest(problem, { code: "kafka-capacity" });
}

/** A `retentionBytes` from a body: a whole number of bytes, or absent. */
function retentionBytesOf(value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Number.isInteger(value)) throw badRequest("retentionBytes: a whole number of bytes", { code: "kafka-limit" });
  return value as number;
}

function applicationNames(ctx: Ctx): Map<string, string> {
  return new Map(
    ctx.app.db
      .query<{ id: string; name: string }, []>("SELECT id, name FROM application")
      .all()
      .map((row) => [row.id, row.name]),
  );
}

/** Consumers per topic row: the applications holding a live READ, which is what "consumer" means on a broker. */
function consumerCounts(ctx: Ctx): Map<string, number> {
  return new Map(
    ctx.app.db
      .query<{ topic_id: string; n: number }, []>(
        `SELECT topic_id, COUNT(DISTINCT application_id) AS n FROM kafka_access
          WHERE operation = 'read' AND state IN ('activating','active') GROUP BY topic_id`,
      )
      .all()
      .map((row) => [row.topic_id, row.n]),
  );
}

/**
 * Topics as the portal reads them — the rows, in camel case where the screens read them, and each
 * one's API. Built for a whole list at once (review 2026-12-11 §K12): the API each topic is generated
 * into comes from one query, not one per row, and each row's schema is parsed once and serialized
 * once. The API's publication is still asked per topic that has an API, since it is the operation
 * spine's own answer.
 */
function topicViews(ctx: Ctx, rows: readonly Topic[], names: Map<string, string>, consumers: Map<string, number>) {
  const apis = new Map<string, string>();
  for (const api of ctx.app.db
    .query<{ id: string; application_id: string; name: string }, []>(
      "SELECT id, application_id, kafka_topic AS name FROM resource WHERE kafka_topic IS NOT NULL AND lifecycle <> 'retired' ORDER BY created_at",
    )
    .all()) {
    // The first by creation, as `topicApiOf` picks it for one topic.
    const key = `${api.application_id}\u0000${api.name}`;
    if (!apis.has(key)) apis.set(key, api.id);
  }
  return rows.map((t) => {
    const apiId = apis.get(`${t.application_id}\u0000${t.name}`) ?? null;
    const parsed = jsonOf(t.schema_json);
    const schema = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
    return {
      ...t,
      applicationId: t.application_id,
      applicationName: names.get(t.application_id) ?? t.application_id,
      canEdit: can(ctx.user, t.application_id),
      displayName: t.display_name || t.name,
      version: topicVersion(t.name),
      family: topicFamily(t.name),
      replication: t.replication,
      retentionDays: t.retention_days,
      minInsyncReplicas: t.min_insync_replicas,
      // The cap and its segment; `null` for a topic from before the rule, which keeps the broker's.
      retentionBytes: t.retention_bytes,
      segmentBytes: t.retention_bytes === null ? null : segmentBytesFor(t.retention_bytes),
      schemaType: t.schema_type,
      schema,
      schemaDefinition: definitionOf(t, parsed),
      schemaVersion: t.schema_version,
      compatibility: t.compatibility,
      // The registry's subject for a record's value — TopicNameStrategy, the one every client defaults to.
      subject: `${t.name}-value`,
      wikiLink: t.wiki_link,
      certificateId: t.certificate_id,
      consumers: consumers.get(t.id) ?? 0,
      createdAt: t.created_at,
      apiResourceId: apiId,
      apiPublished: apiId ? currentSnapshot(ctx, apiId, t.environment) !== null : false,
      // The same facts `topicFacts` gathers, from the schema already parsed above.
      apiBlockers: topicApiBlockers({
        state: t.state,
        schemaType: t.schema_type,
        schema,
        certificateId: t.certificate_id,
        certificateValid: certificateUsable(ctx.app.db, t.certificate_id, t),
      }),
      // Per row: one stage can be pointed at a real cluster while the other is still simulated.
      simulated: kafkaSimulated(ctx.app, t.environment),
    };
  });
}

function topic(ctx: Ctx): Topic {
  const t = ctx.app.db.query<Topic, [string]>("SELECT * FROM kafka_topic WHERE id=?").get(ctx.params.id!);
  if (!t) throw notFound("topic not found");
  return t;
}

/**
 * One configuration of a topic at a time. A PATCH writes every column back, and between reading
 * the row and writing it there is an `await` it cannot drop — the configure of the topic's API,
 * queued before the row changes so a schema the compiler refuses leaves both as they were. Two
 * edits overlapping there each wrote back what they had read: one silently reverted the other,
 * partitions went down past the rule that forbids it, and two different schemas were published as
 * the same `schema_version` (`formal/Formal/StaleWrite.lean`). Refusing the second at the write
 * would leave its API configure queued with the topic unchanged, so the edits are serialised
 * instead; the control plane is one process (README, "a single writer"), so a map is the lock.
 */
const configuring = new Map<string, Promise<unknown>>();

async function oneAtATime<T>(topicId: string, work: () => Promise<T>): Promise<T> {
  const before = configuring.get(topicId) ?? Promise.resolve();
  const mine = before.catch(() => {}).then(work);
  const settled = mine.catch(() => {});
  configuring.set(topicId, settled);
  try {
    return await mine;
  } finally {
    if (configuring.get(topicId) === settled) configuring.delete(topicId);
  }
}

/** The operations that come with READ and WRITE rather than being asked for on their own. */
const COMPANIONS = ["describe", "delete"];

/**
 * The companions that go when this parent grant is revoked: DESCRIBE with the principal's last
 * READ or WRITE on the topic, DELETE with its last WRITE — the application's own rows for that
 * principal, as the predecessor revokes them. A parent still pending is still a parent: its
 * request brought its own companions, and cancelling it takes those.
 */
function companionsLeaving(
  db: DB,
  row: { id: string; topic_id: string; application_id: string; principal: string | null; operation: string },
): string[] {
  if (COMPANIONS.includes(row.operation)) return [];
  const remaining = db
    .query<{ operation: string }, [string, string, string | null, string]>(
      `SELECT operation FROM kafka_access
        WHERE topic_id=? AND application_id=? AND principal IS ? AND id<>?
          AND operation IN ('read','write') AND state IN ('pending','activating','active')`,
    )
    .all(row.topic_id, row.application_id, row.principal ?? null, row.id)
    .map((r) => r.operation);
  const leaving = [
    ...(remaining.length === 0 ? ["describe"] : []),
    ...(row.operation === "write" && !remaining.includes("write") ? ["delete"] : []),
  ];
  if (leaving.length === 0) return [];
  // Only companions ride their parent: a DESCRIBE or DELETE asked for on its own is independent of it.
  return db
    .query<{ id: string; operation: string }, [string, string, string | null]>(
      `SELECT id, operation FROM kafka_access
        WHERE topic_id=? AND application_id=? AND principal IS ? AND state IN ('activating','active') AND companion = 1`,
    )
    .all(row.topic_id, row.application_id, row.principal ?? null)
    .filter((r) => leaving.includes(r.operation))
    .map((r) => r.id);
}

function label(environment: string): string {
  return environment.toUpperCase();
}


/**
 * The partition a keyed record lands on: a stable hash of the key, so one key's records stay in
 * order the way a broker's default partitioner keeps them. Not murmur2 — the simulated broker only
 * has to be consistent with itself.
 */
function partitionFor(key: string, partitions: number): number {
  let hash = 0;
  for (const character of key) hash = (Math.imul(hash, 31) + character.codePointAt(0)!) | 0;
  return Math.abs(hash) % partitions;
}

/**
 * A broker call from a request: the broker's refusal said as the broker said it, with 502 — the
 * request was fine and the system behind the portal answered badly — rather than a 500 that reads
 * like the portal's own fault.
 */
async function viaBroker<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    if (error instanceof BrokerError) throw new HttpError(502, "Bad Gateway", `Kafka: ${error.message}`);
    throw error;
  }
}

function readHeaders(raw: unknown): Array<{ key: string; value: string }> {
  if (raw === undefined || raw === null) return [];
  const entries = Array.isArray(raw)
    ? raw.map((h) => [String((h as { key?: unknown })?.key ?? ""), String((h as { value?: unknown })?.value ?? "")] as const)
    : typeof raw === "object"
      ? Object.entries(raw as Record<string, unknown>).map(([k, v]) => [k, String(v)] as const)
      : null;
  if (!entries) throw badRequest("headers: a list of { key, value }");
  const headers = entries.filter(([key]) => key.trim()).map(([key, value]) => ({ key: key.trim(), value }));
  if (headers.length > PLAYGROUND_MAX_HEADERS) throw badRequest(`headers: at most ${PLAYGROUND_MAX_HEADERS}`);
  if (headers.some((h) => h.key.length > 200 || h.value.length > 2000))
    throw badRequest("headers: a key up to 200 characters, a value up to 2000");
  return headers;
}

export function registerKafkaRoutes(router: Router) {
  /**
   * The topics. `?name=` is one name's rows, every stage it is in, in full — the topic page asks for
   * the one it shows and nothing else. `?summary=1` is only the navigation fields (the versions and
   * stages a page offers), so a page never loads the estate's schemas to draw its sidebar (review
   * 2026-12-11 §K12).
   */
  router.add("GET", "/api/kafka/topics", READ, (ctx) => {
    const name = ctx.url.searchParams.get("name");
    const summary = ctx.url.searchParams.get("summary") === "1";
    const where = name ? "WHERE name = ?" : "";
    const params: string[] = name ? [name] : [];
    const names = applicationNames(ctx);
    // A row in a stage with no cluster was written before Kafka had its own stages; it names a topic
    // nobody can connect to, so it is not listed rather than drawn with no chevron to open it by.
    const stages = new Set(ctx.app.config.kafka.environments);
    // Kafka's stages, not the API chain's: the list and the topic page draw one chevron per stage
    // a cluster exists in (kafka-workspace, "Kafka has its own stages").
    const chain = ctx.app.config.kafka.environments;
    if (summary) {
      const heads = ctx.app.db
        .query<TopicHead, string[]>(
          `SELECT id, name, environment, state, application_id, display_name FROM kafka_topic ${where} ORDER BY ${name ? "created_at" : "name, created_at"}`,
        )
        .all(...params);
      return json({
        simulated: kafkaAnySimulated(ctx.app),
        chain,
        items: heads
          .filter((t) => stages.has(t.environment))
          .map((t) => ({
            id: t.id,
            name: t.name,
            environment: t.environment,
            state: t.state,
            applicationId: t.application_id,
            applicationName: names.get(t.application_id) ?? t.application_id,
            displayName: t.display_name || t.name,
            family: topicFamily(t.name),
            version: topicVersion(t.name),
          })),
      });
    }
    const all = ctx.app.db
      .query<Topic, string[]>(`SELECT * FROM kafka_topic ${where} ORDER BY ${name ? "created_at" : "name, created_at"}`)
      .all(...params);
    const rows = all.filter((t) => stages.has(t.environment));
    return json({
      simulated: kafkaAnySimulated(ctx.app),
      chain,
      items: topicViews(ctx, rows, names, consumerCounts(ctx)),
    });
  });

  /**
   * Where a client connects (kafka-workspace, "The connection is shown"): the stage's public
   * bootstrap host and one listener per way of authenticating. Unset is said as unset, with the
   * variable that sets it — an invented address would be copied into somebody's client config.
   */
  /**
   * What a topic may be in one stage (kafka-workspace, "Topic size limits and cluster capacity
   * gate"): the fixed limits, and the cluster's free space or why it cannot be read — the wizard
   * offers only size S while `capacity` is `null`, and the server refuses the rest the same way.
   */
  router.add("GET", "/api/kafka/limits", READ, async (ctx) => {
    const environment = ctx.url.searchParams.get("environment") ?? "";
    if (!ctx.app.config.kafka.environments.includes(environment))
      throw badRequest("environment: one of " + ctx.app.config.kafka.environments.join(", "));
    const simulated = kafkaSimulated(ctx.app, environment);
    const { capacity, reason } = simulated
      ? { capacity: null, reason: "simulated — no disks to fill" }
      : await kafkaCapacity(ctx.app, environment);
    return json({
      environment,
      limits: TOPIC_LIMITS,
      sizes: TOPIC_SIZES,
      rules: TOPIC_SIZE_RULES,
      // A simulated stage applies the budget only, so it is not held to size S either.
      capacityChecked: !simulated,
      capacity,
      capacityReason: reason,
    });
  });

  router.add("GET", "/api/kafka/connection", READ, (ctx) => {
    const environment = ctx.url.searchParams.get("environment") ?? "";
    if (!ctx.app.config.kafka.environments.includes(environment))
      throw badRequest("environment: one of " + ctx.app.config.kafka.environments.join(", "));
    const host = ctx.app.config.kafka.bootstrap[environment] ?? null;
    const { mtlsPort, oauthPort } = ctx.app.config.kafka;
    return json({
      environment,
      simulated: kafkaSimulated(ctx.app, environment),
      bootstrap: host,
      variable: `KAFKA_BOOTSTRAP_${environment.toUpperCase()}`,
      // Whether the playground can try an OAuth grant here: it needs the identity provider to
      // exchange the client's credentials at (kafka-playground, "OAuth testing is per stage").
      oauthTesting: Boolean(ctx.app.config.kafka.oauthTokenUrl?.[environment]),
      listeners: [
        { authType: "mtls", port: mtlsPort, address: host ? `${host}:${mtlsPort}` : null },
        { authType: "oauth", port: oauthPort, address: host ? `${host}:${oauthPort}` : null },
      ],
    });
  });

  router.add(
    "POST",
    "/api/kafka/topics",
    ownerInBody<
      {
        applicationId?: string;
        environment?: string;
        name?: string;
        displayName?: string;
        version?: string;
        size?: string;
        partitions?: number;
        replication?: number;
        retentionDays?: number | null;
        minInsyncReplicas?: number | null;
        description?: string;
        wikiLink?: string | null;
        domain?: string;
        subdomain?: string;
      } & ContractInput
    >("create a topic", (body) => body.applicationId, { maxBytes: () => 300_000 }),
    async (ctx) => {
    const u = ctx.user,
      body = await readJson<{
        applicationId?: string;
        environment?: string;
        name?: string;
        displayName?: string;
        version?: string;
        size?: string;
        partitions?: number;
        replication?: number;
        retentionDays?: number | null;
        retentionBytes?: number | null;
        minInsyncReplicas?: number | null;
        description?: string;
        wikiLink?: string | null;
        domain?: string;
        subdomain?: string;
      } & ContractInput>(ctx, 300_000);
    const chain = ctx.app.config.kafka.environments;
    const first = chain[0]!;
    // A topic starts in Kafka's first stage — TEST, there being no DEV cluster — and reaches the next
    // by being staged there, so PROD never holds a topic TEST has not had.
    const environment = body.environment ?? first;
    if (!chain.includes(environment))
      throw badRequest(`environment: Kafka has ${chain.map(label).join(" and ")} only`);
    if (environment !== first)
      throw badRequest(`a topic is created in ${label(first)} and staged onward from its page`);

    // A topic is a catalog item like any other, so it is classified like any other; and the name is
    // built from the classification, so the domain is required before there is a name at all.
    const domain = body.domain?.trim() || null;
    const subdomain = body.subdomain?.trim() || null;
    if (!domain) throw badRequest("domain: required — every catalog item belongs to a domain");
    const problem = domainError(domain, subdomain);
    if (problem) throw badRequest(problem);

    const application = ctx.app.db
      .query<{ name: string }, [string]>("SELECT name FROM application WHERE id = ?")
      .get(body.applicationId!);
    if (!application) throw badRequest("applicationId: no such application");

    let name: string;
    let displayName: string;
    if (body.name !== undefined) {
      // An explicit name is still accepted from an API client and held to the broker's pattern. A name
      // the broker already holds, which this topic did not create, is refused by the outbox rather than
      // adopted (kafka-workspace, "A topic is created by an API client with its own name"; §K1).
      name = body.name;
      if (!TOPIC_NAME_PATTERN.test(name))
        throw badRequest("topic name: 2–101 letters, numbers, dots, underscores or hyphens");
      displayName = body.displayName?.trim() || name;
    } else {
      displayName = body.displayName?.trim() ?? "";
      const version = (body.version ?? "v1").trim().toLowerCase();
      const nameProblem = displayNameError(displayName) ?? versionError(version);
      if (nameProblem) throw badRequest(nameProblem);
      name = buildTopicName({ domain, subdomain, application: application.name, displayName, version });
      if (!TOPIC_NAME_PATTERN.test(name))
        throw badRequest(`topic name: ${name} is longer than the broker allows; shorten the display name`);
    }
    const nameProblem = displayNameError(displayName);
    if (nameProblem) throw badRequest(nameProblem);

    const size = body.size ? TOPIC_SIZES[body.size as keyof typeof TOPIC_SIZES] : TOPIC_SIZES.S;
    if (!size) throw badRequest("size: S, M or L — or give the numbers");
    const partitions = intIn(body.partitions ?? size.partitions, "partitions", "partitions");
    const replication = intIn(body.replication ?? size.replication, "replication", "replication");
    const retentionDays =
      body.retentionDays === null ? null : intIn(body.retentionDays ?? size.retentionDays, "retentionDays", "retention (days)");
    const minInsync =
      body.minInsyncReplicas === undefined || body.minInsyncReplicas === null
        ? null
        : intIn(body.minInsyncReplicas, "minInsyncReplicas", "min.insync.replicas");
    // The cap defaults to the largest the shape allows, never above the size's own 250 MiB.
    const retentionBytes =
      retentionBytesOf(body.retentionBytes) ?? Math.min(size.retentionBytes, retentionLimitBytes(partitions, replication));
    const shape: TopicShape = { partitions, replication, retentionBytes, minInsyncReplicas: minInsync };
    await assertSize(ctx, environment, shape, footprintBytes(retentionBytes, partitions, replication));
    // The capacity read is an await: the caller may have lost this application while it waited, and
    // the row below is written on the decision made before the wait (review 2026-12-11 §K3).
    reauthorize(ctx);
    const wikiProblem = wikiLinkError(body.wikiLink);
    if (wikiProblem) throw badRequest(wikiProblem);
    const description = body.description ?? "";
    if (description.length > 20_000) throw badRequest("description: at most 20 000 characters");

    const existing = ctx.app.db
      .query<{ environment: string; application_id: string; state: string }, [string]>(
        "SELECT environment, application_id, state FROM kafka_topic WHERE name = ?",
      )
      .all(name);
    if (existing.some((row) => row.application_id !== body.applicationId))
      throw conflict(`${name} is another application's topic`);
    if (existing.some((row) => row.environment === environment))
      throw conflict(
        existing.find((row) => row.environment === environment)!.state === "deleted"
          ? `${name} was deleted in ${label(environment)}; a topic name is not reused there — choose another version`
          : "topic already exists",
      );

    const contract = readContract(ctx.app.db, { application_id: body.applicationId!, environment, name }, body);
    const hasSchema = Boolean(contract.schema_json || contract.schema_text);
    const id = newId("topic");
    ctx.app.db.transaction(() => {
      ctx.app.db.run(
        `INSERT INTO kafka_topic(id,application_id,environment,name,partitions,description,domain,subdomain,created_at,
           schema_type,schema_json,schema_text,compatibility,certificate_id,display_name,replication,retention_days,
           min_insync_replicas,schema_version,wiki_link,retention_bytes)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [
          id,
          body.applicationId!,
          environment,
          name,
          partitions,
          description,
          domain,
          subdomain,
          nowIso(),
          contract.schema_type,
          contract.schema_json,
          contract.schema_text,
          contract.compatibility,
          contract.certificate_id,
          displayName,
          replication,
          retentionDays,
          minInsync,
          hasSchema ? 1 : 0,
          body.wikiLink?.trim() || null,
          retentionBytes,
        ],
      );
      emitIntegration(ctx.app, body.applicationId!, "kafka", "topic.create", id, {});
      writeAudit(ctx.app.db, {
        actor: u.id,
        action: "kafka.publish",
        subject: id,
        outcome: "ok",
        detail: { applicationId: body.applicationId, name, environment, simulated: kafkaSimulated(ctx.app, environment) },
      });
    })();
    return json({ id, name, environment, state: "provisioning", simulated: kafkaSimulated(ctx.app, environment) }, { status: 202 });
    },
  );

  const topicOwner = (ctx: SessionCtx) => topic(ctx).application_id;

  router.add(
    "PATCH",
    "/api/kafka/topics/:id",
    owner("configure topic", topicOwner),
    async (ctx) => {
    const first = topic(ctx);
    const body = await readJson<{
      displayName?: string;
      description?: string;
      wikiLink?: string | null;
      partitions?: number;
      retentionDays?: number | null;
      retentionBytes?: number | null;
      minInsyncReplicas?: number | null;
      replication?: number;
      domain?: string;
      subdomain?: string | null;
    } & ContractInput>(ctx, 300_000);
    return oneAtATime(first.id, async () => {
      // Read again inside the lock: every check below is against the row as it is now, not as it
      // was before the body arrived or before the previous edit finished. `readJson` above already
      // re-ran the declared owner check against this same fresh read once the body came in
      // (`reauthorize`); this is the row the check and the write both use.
      const t = topic(ctx);
      if (t.state === "deleted") throw conflict("topic was deleted");
      if (body.partitions !== undefined) {
        intIn(body.partitions, "partitions", "partitions");
        // A broker adds partitions and never takes one away: a record's partition is its order.
        if (body.partitions < t.partitions)
          throw badRequest(`partitions may only increase, up to ${TOPIC_LIMITS.partitions.max}`);
      }
      if (body.replication !== undefined && body.replication !== t.replication)
        throw badRequest("replication: fixed when the topic is created — changing it is a reassignment, not a setting");
      // The name carries the domain, so moving the topic would leave a name that says the wrong
      // thing on every consumer's configuration. A differently classified topic is a new topic.
      if (
        (body.domain !== undefined && (body.domain.trim() || null) !== t.domain) ||
        (body.subdomain !== undefined && (body.subdomain?.trim() || null) !== t.subdomain)
      )
        throw badRequest("domain: fixed when the topic is created — its name carries it");
      const retentionDays =
        body.retentionDays === undefined
          ? t.retention_days
          : body.retentionDays === null
            ? null
            : intIn(body.retentionDays, "retentionDays", "retention (days)");
      const minInsync =
        body.minInsyncReplicas === undefined
          ? t.min_insync_replicas
          : body.minInsyncReplicas === null
            ? null
            : intIn(body.minInsyncReplicas, "minInsyncReplicas", "min.insync.replicas");
      const partitions = body.partitions ?? t.partitions;
      // More partitions share the same budget, so an unchanged cap shrinks to what the new count
      // allows; a topic from before the rule gets one the first time it is resized.
      const retentionBytes =
        retentionBytesOf(body.retentionBytes) ??
        (partitions === t.partitions
          ? t.retention_bytes
          : Math.min(t.retention_bytes ?? Infinity, retentionLimitBytes(partitions, t.replication)));
      if (
        partitions !== t.partitions ||
        retentionBytes !== t.retention_bytes ||
        minInsync !== t.min_insync_replicas
      ) {
        const before = t.retention_bytes === null ? 0 : footprintBytes(t.retention_bytes, t.partitions, t.replication);
        const after = retentionBytes === null ? 0 : footprintBytes(retentionBytes, partitions, t.replication);
        await assertSize(
          ctx,
          t.environment,
          { partitions, replication: t.replication, retentionBytes, minInsyncReplicas: minInsync },
          after - before,
        );
      }
      const displayName = body.displayName === undefined ? t.display_name : body.displayName.trim();
      if (body.displayName !== undefined) {
        const problem = displayNameError(displayName ?? "");
        if (problem) throw badRequest(problem);
      }
      const wikiProblem = body.wikiLink === undefined ? null : wikiLinkError(body.wikiLink);
      if (wikiProblem) throw badRequest(wikiProblem);
      if (body.description !== undefined && body.description.length > 20_000)
        throw badRequest("description: at most 20 000 characters");
      const next = readContract(ctx.app.db, t, body);
      const definitionChanged =
        next.schema_type !== t.schema_type || next.schema_json !== t.schema_json || next.schema_text !== t.schema_text;
      const hasSchema = Boolean(next.schema_json || next.schema_text);
      const contractChanged = definitionChanged || next.compatibility !== t.compatibility;

      /**
       * Where the stage keeps its subjects in a registry (kafka-workspace, "A topic's schema is
       * registered where the stage has a registry"), a new definition is asked about first, as the
       * predecessor's editor was answered: one the registry would refuse under the subject's
       * level is refused here, before the row says something the registry will never hold. Only
       * under an unchanged level — a new level lands before the version, so the registry's answer
       * now would be about the old one — and only a definite "no": a registry that cannot be asked
       * leaves the decision to the outbox, which says why it is retrying.
       */
      const target = brokerTarget(ctx.app, t.environment);
      const hasRegistry = Boolean(target?.registryUrl);
      const proposed = registrySchemaOf(next);
      if (target && hasRegistry && proposed && definitionChanged && next.compatibility === t.compatibility) {
        const answer = await Promise.resolve()
          .then(() => SchemaRegistry.for(ctx.app, target)!.compatible(subjectOf(t.name), proposed))
          .catch(() => null);
        if (answer && !answer.ok)
          throw conflict(
            `The schema registry would refuse this definition: it is incompatible with ${subjectOf(t.name)}'s current ` +
              `version under its compatibility level (${t.compatibility ?? "the registry's default"}). Choose NONE to ` +
              `allow a breaking change, or make the change compatible.` +
              (answer.messages.length ? ` Registry: ${answer.messages.join("; ").slice(0, 300)}` : ""),
          );
      }

      /**
       * A topic with an API in its stage carries that API with it (kafka-rest-proxy, "A schema edit
       * regenerates the topic's API"): a new schema is a new definition and a new certificate a new
       * binding, queued as an ordinary configure before the topic row changes — so a schema the
       * compiler refuses leaves both as they were, rather than the topic saying one thing and its
       * API another. What the API cannot run without cannot be taken off while it exists.
       */
      // The registry call above is an await, and what follows queues writes: the caller's authority is
      // judged again first (review 2026-12-11 §K3).
      reauthorize(ctx);
      const api = topicApiOf(ctx.app.db, t);
      let operation: unknown = null;
      if (api && currentSnapshot(ctx, api.id, t.environment)) {
        if (next.schema_type !== "json" || !next.schema_json || !next.certificate_id)
          throw conflict(
            `${t.name} has an API in ${label(t.environment)}, which needs a JSON schema and a ` +
              "client certificate. Keep both, or retire the API first.",
          );
        const schemaChanged = next.schema_json !== t.schema_json;
        const certificateChanged = next.certificate_id !== t.certificate_id;
        if (schemaChanged || certificateChanged) {
          const response = await configureResource(
            ctx,
            getResource(ctx, api.id),
            {
              environment: t.environment,
              ...(schemaChanged
                ? {
                    spec: topicApiDefinition(
                      t.name,
                      parseSchema(next.schema_json)!,
                      body.description ?? t.description,
                    ),
                  }
                : {}),
              ...(certificateChanged ? { clientCertRef: next.certificate_id } : {}),
            },
            { generated: true, idempotencyKey: newId("kafka") },
          );
          operation = await response.json();
        }
      }

      // A changed definition is the subject's next version, the way a registry numbers it; clearing
      // the definition leaves the number where it was, because the registry keeps what it had.
      const schemaVersion = definitionChanged && hasSchema ? t.schema_version + 1 : t.schema_version;
      // The lock keeps other edits out; `state` guards against the one writer it does not hold —
      // a delete, which is synchronous and refused while the topic has an API anyway.
      const sized =
        (body.partitions ?? t.partitions) !== t.partitions ||
        retentionDays !== t.retention_days ||
        retentionBytes !== t.retention_bytes ||
        minInsync !== t.min_insync_replicas;
      // The API configure above awaited: judged again before the row is written (review 2026-12-11 §K3).
      reauthorize(ctx);
      const { changes } = ctx.app.db.transaction(() => {
        const written = ctx.app.db.run(
        `UPDATE kafka_topic SET description=?,partitions=?,retention_days=?,min_insync_replicas=?,display_name=?,wiki_link=?,
           schema_type=?,schema_json=?,schema_text=?,compatibility=?,certificate_id=?,schema_version=?,retention_bytes=?
         WHERE id=? AND state<>'deleted'`,
        [
          body.description ?? t.description,
          partitions,
          retentionDays,
          minInsync,
          displayName,
          body.wikiLink === undefined ? t.wiki_link : body.wikiLink?.trim() || null,
          next.schema_type,
          next.schema_json,
          next.schema_text,
          next.compatibility,
          next.certificate_id,
          schemaVersion,
          retentionBytes,
          t.id,
        ],
        );
        // The broker is told the new size with the row, in one transaction: the outbox is what makes
        // the two agree. Each change is its own event — the outbox keys on the subject — and the
        // handler applies the row as it is when it runs, so two quick edits end at the second.
        // A schema or level change is the registry's too, where the stage has one; a stage without
        // one — a simulated stage among them — queues nothing for it, as before there was a registry.
        if (written.changes > 0 && (sized || (contractChanged && hasRegistry)))
          emitIntegration(ctx.app, t.application_id, "kafka", "topic.configure", newId("kcfg"), { topicId: t.id });
        return written;
      })();
      if (changes === 0) throw conflict("topic was deleted");
      // The schema itself is not audited — it can be a quarter of a megabyte — only that it changed.
      const { schema: _schema, schemaDefinition: _definition, description: _description, ...audited } = body;
      writeAudit(ctx.app.db, {
        actor: ctx.user.id,
        action: "kafka.configure",
        subject: t.id,
        outcome: "ok",
        detail: {
          applicationId: t.application_id,
          ...audited,
          ...(body.description !== undefined ? { descriptionChanged: body.description !== t.description } : {}),
          ...(definitionChanged ? { schemaVersion } : {}),
          simulated: kafkaSimulated(ctx.app, t.environment),
        },
      });
      return json({ id: t.id, schemaVersion, simulated: kafkaSimulated(ctx.app, t.environment), operation });
    });
    },
  );

  /**
   * Stage a topic to the next stage of the chain (kafka-workspace, "A topic is staged along the
   * chain"): the same name, size, schema and description in a new row of the next stage, created
   * there by the broker integration like any topic. The certificate is not carried — a certificate
   * belongs to one stage — so an HTTP proxy there is its own decision.
   */
  router.add("POST", "/api/kafka/topics/:id/stage", owner("stage topic", topicOwner), async (ctx) => {
    const t = topic(ctx);
    const u = ctx.user;
    if (t.state !== "ready") throw conflict(`${t.name} is ${t.state} in ${label(t.environment)}; stage it once it is ready`);
    const chain = ctx.app.config.kafka.environments;
    // A row in a stage with no cluster — written before Kafka had its own stages — goes nowhere.
    if (!chain.includes(t.environment)) throw conflict(`Kafka has no ${label(t.environment)}; ${t.name} cannot be staged from it`);
    const next = chain[chain.indexOf(t.environment) + 1];
    if (!next) throw conflict(`${label(t.environment)} is the last stage`);
    const there = ctx.app.db
      .query<{ state: string }, [string, string]>("SELECT state FROM kafka_topic WHERE environment = ? AND name = ?")
      .get(next, t.name);
    if (there)
      throw conflict(
        there.state === "deleted"
          ? `${t.name} was deleted in ${label(next)}; a topic name is not reused there — create a new version instead`
          : `${t.name} is already in ${label(next)}`,
      );
    // The next stage's cluster is its own: the same budget, checked against its own free space. A
    // topic from before the rule is given the largest cap its shape allows on the way.
    const retentionBytes = t.retention_bytes ?? retentionLimitBytes(t.partitions, t.replication);
    await assertSize(
      ctx,
      next,
      { partitions: t.partitions, replication: t.replication, retentionBytes, minInsyncReplicas: t.min_insync_replicas },
      footprintBytes(retentionBytes, t.partitions, t.replication),
    );
    // Judged again after the capacity read's wait, before the row is written (review 2026-12-11 §K3).
    reauthorize(ctx);
    // Re-read after the capacity read: the topic may have been deleted, or staged by another
    // request, while this one waited on ELK.
    const now = ctx.app.db
      .query<{ state: string }, [string]>("SELECT state FROM kafka_topic WHERE id = ?")
      .get(t.id);
    if (now?.state !== "ready") throw conflict(`${t.name} changed in ${label(t.environment)} while it was being staged`);
    if (ctx.app.db.query("SELECT 1 FROM kafka_topic WHERE environment = ? AND name = ?").get(next, t.name))
      throw conflict(`${t.name} is already in ${label(next)}`);
    const id = newId("topic");
    ctx.app.db.transaction(() => {
      ctx.app.db.run(
        `INSERT INTO kafka_topic(id,application_id,environment,name,partitions,description,domain,subdomain,created_at,
           schema_type,schema_json,schema_text,compatibility,certificate_id,display_name,replication,retention_days,
           min_insync_replicas,schema_version,wiki_link,retention_bytes)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,NULL,?,?,?,?,?,?,?)`,
        [
          id,
          t.application_id,
          next,
          t.name,
          t.partitions,
          t.description,
          t.domain,
          t.subdomain,
          nowIso(),
          t.schema_type,
          t.schema_json,
          t.schema_text,
          t.compatibility,
          t.display_name,
          t.replication,
          t.retention_days,
          t.min_insync_replicas,
          t.schema_json || t.schema_text ? 1 : 0,
          t.wiki_link,
          retentionBytes,
        ],
      );
      emitIntegration(ctx.app, t.application_id, "kafka", "topic.create", id, { stagedFrom: t.id });
      writeAudit(ctx.app.db, {
        actor: u.id,
        action: "kafka.stage",
        subject: id,
        outcome: "ok",
        detail: { applicationId: t.application_id, name: t.name, from: t.environment, to: next, simulated: kafkaSimulated(ctx.app, next) },
      });
    })();
    return json({ id, name: t.name, environment: next, state: "provisioning", simulated: kafkaSimulated(ctx.app, next) }, { status: 202 });
  });

  router.add("DELETE", "/api/kafka/topics/:id", owner("delete topic", topicOwner), (ctx) => {
    const t = topic(ctx);
    if (ctx.app.db.query(`SELECT id FROM kafka_access WHERE topic_id=? AND state IN ${LIVE}`).get(t.id))
      throw conflict("revoke or cancel topic subscriptions first");
    // Its API would go on answering, bound to a topic that no longer exists and a certificate the
    // topic no longer names. Retiring the API is the owner's decision, made on its workspace.
    const api = topicApiOf(ctx.app.db, t);
    if (api && currentSnapshot(ctx, api.id, t.environment))
      throw conflict(`${t.name} has an API in ${label(t.environment)}; retire the API first`);
    const simulated = kafkaSimulated(ctx.app, t.environment);
    ctx.app.db.transaction(() => {
      ctx.app.db.run("UPDATE kafka_topic SET state='deleted' WHERE id=?", [t.id]);
      // The row is kept, marked; the broker's topic is deleted by the outbox. A topic still being
      // created has a create queued too, which finds the row deleted and does nothing.
      emitIntegration(ctx.app, t.application_id, "kafka", "topic.delete", t.id, {});
    })();
    writeAudit(ctx.app.db, {
      actor: ctx.user.id,
      action: "kafka.delete",
      subject: t.id,
      outcome: "ok",
      detail: { applicationId: t.application_id, simulated },
    });
    return json({ id: t.id, state: "deleted", simulated });
  });

  router.add("GET", "/api/kafka/access", READ, (ctx) => {
    const user = ctx.user;
    const topicId = ctx.url.searchParams.get("topicId");
    // One topic's grants are everybody's to read — who consumes a topic is what its page is for
    // ("Other apps' subscriptions"), and reading is the one authorization rule's open half. They are
    // selected in SQL, so the topic page loads its own grants and not the estate's (review 2026-12-11
    // §K12). The estate-wide list stays the caller's own: it is the "subscribed" side of the Kafka list.
    const sql = `SELECT ka.*, kt.name AS topicName, kt.display_name AS topicDisplayName, kt.application_id AS publisher,
                kt.environment, a.name AS applicationName
           FROM kafka_access ka
           JOIN kafka_topic kt ON kt.id = ka.topic_id
           LEFT JOIN application a ON a.id = ka.application_id
          ${topicId ? "WHERE ka.topic_id = ?" : ""}
          ORDER BY ka.created_at DESC`;
    type Joined = AccessRow & { topicName: string; publisher: string; environment: string; applicationName: string | null };
    const rows = topicId ? ctx.app.db.query<Joined, [string]>(sql).all(topicId) : ctx.app.db.query<Joined, []>(sql).all();
    return json({
      simulated: kafkaAnySimulated(ctx.app),
      items: rows
        .filter((r) => Boolean(topicId) || can(user, r.application_id) || can(user, r.publisher))
        .map((r) => ({
          ...r,
          topicId: r.topic_id,
          applicationId: r.application_id,
          authType: r.auth_type,
          groupId: r.group_id,
          requestId: r.request_id ?? r.id,
          // A DESCRIBE or DELETE that came with its parent is shown folded under it, and is not revoked
          // on its own; one asked for alone is an ordinary grant (kafka-workspace, "Companions follow their parent").
          companion: r.companion === 1,
          createdAt: r.created_at,
        })),
    });
  });

  /**
   * Ask for access to a topic for one principal (kafka-workspace, "Access is granted to a
   * principal, one operation at a time"): one row per operation, asked for together and decided
   * together. A READ gets a consumer group of its own. The owner's own request needs nobody's
   * approval; anyone else's goes to the owner through SkoNET, once for the whole request.
   */
  router.add(
    "POST",
    "/api/kafka/topics/:id/subscribe",
    ownerInBody<{
      applicationId?: string;
      purpose?: string;
      authType?: string;
      principal?: string;
      operations?: string[];
    }>("request topic access", (body) => body.applicationId),
    async (ctx) => {
    const body = await readJson<{
      applicationId?: string;
      purpose?: string;
      authType?: string;
      principal?: string;
      operations?: string[];
    }>(ctx);
    // The topic is read after the body, with nothing awaited from here to the INSERT. Read before
    // it, a delete that ran meanwhile found no access to refuse on — this row did not exist yet —
    // and the grant was inserted on a deleted topic (`formal/Formal/Revocation.lean`,
    // `deleted_topic_has_no_access`). `ownerInBody` above already re-checked applicationId's
    // ownership against this same body once it arrived (`reauthorize`), fresh.
    const t = topic(ctx),
      u = ctx.user;
    if (t.state !== "ready") throw conflict("topic is not ready");
    const purpose = body.purpose?.trim() ?? "";
    if (purpose.length < 3 || purpose.length > 500) throw badRequest("purpose: 3–500 characters");
    const authType = body.authType ?? "";
    if (!(TOPIC_AUTH_TYPES as readonly string[]).includes(authType)) throw badRequest("authType: mtls or oauth");
    const principal = (body.principal ?? "").trim();
    const principalProblem = principalError(authType, principal);
    if (principalProblem) throw badRequest(principalProblem);
    const operations = [...new Set(body.operations ?? [])];
    if (operations.length === 0 || operations.some((op) => !(TOPIC_OPERATIONS as readonly string[]).includes(op)))
      throw badRequest(`operations: one or more of ${TOPIC_OPERATIONS.join(", ")}`);
    const held = ctx.app.db
      .query<{ operation: string }, [string, string, string]>(
        `SELECT operation FROM kafka_access WHERE topic_id=? AND application_id=? AND principal=? AND state IN ${LIVE}`,
      )
      .all(t.id, body.applicationId!, principal)
      .map((row) => row.operation);
    const repeated = operations.filter((op) => held.includes(op));
    if (repeated.length > 0)
      throw conflict(
        `${repeated.map((op) => op.toUpperCase()).join(", ")} for this principal is already requested or granted`,
      );
    // The companions come with what needs them, whoever is asking (kafka-workspace, "Read and Write
    // bring their companions"): DESCRIBE with READ or WRITE, DELETE with WRITE — as the predecessor's
    // `planConsumeGrants` added them on the server. Only the wizard added them here, so a client of
    // the API got a READ without the DESCRIBE a consumer's metadata request needs. One this
    // principal already holds is not asked for twice.
    const companions = [
      ...(operations.includes("read") || operations.includes("write") ? ["describe"] : []),
      ...(operations.includes("write") ? ["delete"] : []),
    ].filter((op) => !operations.includes(op) && !held.includes(op));
    operations.push(...companions);
    // Whether a DESCRIBE or DELETE came with its parent in this request — DESCRIBE with a READ or WRITE,
    // DELETE with a WRITE — and so goes with it. One asked for alone is not a companion: it is revoked
    // on its own (review 2026-12-11 §K2; migration 29). Read over the final list, so a companion added
    // above and one the client named both count.
    const cameWithParent = (op: string) =>
      op === "describe"
        ? operations.includes("read") || operations.includes("write")
        : op === "delete"
          ? operations.includes("write")
          : false;
    const application = ctx.app.db
      .query<{ name: string }, [string]>("SELECT name FROM application WHERE id = ?")
      .get(body.applicationId!);
    const own = body.applicationId === t.application_id;
    const state = own ? "activating" : "pending";
    const ordered = TOPIC_OPERATIONS.filter((op) => operations.includes(op));
    const items = ordered.map((operation: TopicOperation) => ({
      id: newId("acl"),
      operation,
      state,
      groupId: operation === "read" ? groupIdFor(t.name, randomBytes(4).toString("hex")) : null,
      companion: cameWithParent(operation) ? 1 : 0,
    }));
    const requestId = items[0]!.id;
    ctx.app.db.transaction(() => {
      const at = nowIso();
      for (const item of items) {
        ctx.app.db.run(
          `INSERT INTO kafka_access(id,topic_id,application_id,purpose,state,requested_by,created_at,principal,auth_type,operation,group_id,request_id,companion)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          [item.id, t.id, body.applicationId!, purpose, state, u.id, at, principal, authType, item.operation, item.groupId, requestId, item.companion],
        );
        if (own) emitIntegration(ctx.app, body.applicationId!, "kafka", "access.grant", item.id, {});
      }
      if (!own) requestApproval(ctx.app, body.applicationId!, t.application_id, requestId, "kafka", purpose);
      writeAudit(ctx.app.db, {
        actor: u.id,
        action: "kafka.subscribe",
        subject: requestId,
        outcome: "ok",
        detail: { applicationId: body.applicationId, topicId: t.id, principal, authType, operations: ordered, simulated: kafkaSimulated(ctx.app, t.environment) },
      });
    })();
    return json({ id: requestId, requestId, state, items, simulated: kafkaSimulated(ctx.app, t.environment) }, { status: 201 });
    },
  );

  function accessOr404(ctx: Ctx, id: string): AccessRow & { publisher: string; environment: string } {
    const row = ctx.app.db
      .query<AccessRow & { publisher: string; environment: string }, [string]>(
        "SELECT ka.*,kt.application_id AS publisher,kt.environment FROM kafka_access ka JOIN kafka_topic kt ON kt.id=ka.topic_id WHERE ka.id=?",
      )
      .get(id);
    if (!row) throw notFound("access request not found");
    return row;
  }

  /**
   * Take a grant away. A pending request is cancelled whole — it was asked for, and will be decided,
   * as one — and a granted operation is revoked on its own, so a consumer can drop WRITE and keep READ.
   */
  router.add(
    "DELETE",
    "/api/kafka/access/:id",
    owner("revoke topic access", (ctx: SessionCtx) => {
      const row = accessOr404(ctx, ctx.params.id!);
      return [row.publisher, row.application_id];
    }),
    (ctx) => {
    const row = accessOr404(ctx, ctx.params.id!);
    const state =
      row.state === "pending"
        ? "cancelled"
        : row.state === "active" || row.state === "activating"
          ? "revoking"
          : row.state;
    // A companion rides its parent (kafka-workspace, "Companions follow their parent"): it is not
    // revoked on its own, because DESCRIBE alone is no access anybody asked for, and a producer
    // without DELETE is still a producer. One asked for on its own is not a companion, and is revoked
    // like any grant — a standalone DELETE left in force would also block its topic's deletion
    // (review 2026-12-11 §K2; `formal/Formal/KafkaAcl.lean`, `revokeWithParent`).
    if (state === "revoking" && row.companion === 1)
      throw conflict(
        `${row.operation.toUpperCase()} comes with READ or WRITE and goes with the last of them; revoke those instead`,
      );
    const affected =
      state === "cancelled"
        ? ctx.app.db
            .query<{ id: string }, [string]>("SELECT id FROM kafka_access WHERE request_id=? AND state='pending'")
            .all(row.request_id ?? row.id)
            .map((r) => r.id)
        : state === "revoking"
          ? [row.id, ...companionsLeaving(ctx.app.db, row)]
          : [row.id];
    ctx.app.db.transaction(() => {
      for (const id of affected) {
        ctx.app.db.run("UPDATE kafka_access SET state=? WHERE id=?", [state, id]);
        if (state === "revoking") emitIntegration(ctx.app, row.application_id, "kafka", "access.revoke", id, {});
      }
    })();
    writeAudit(ctx.app.db, {
      actor: ctx.user.id,
      action: "kafka.revoke",
      subject: row.id,
      outcome: "ok",
      detail: { applicationId: row.application_id, affected, simulated: kafkaSimulated(ctx.app, row.environment) },
    });
    return json({ id: row.id, state, affected, simulated: kafkaSimulated(ctx.app, row.environment) });
    },
  );

  /**
   * The playground (kafka-playground): one read or one write against the simulated broker, as one
   * of the application's own grants. The grant is the identity — a WRITE produces, a READ consumes —
   * and an mTLS grant is exercised with a certificate whose subject is that grant's DN, which is what
   * the broker would check. Reads are group-less: a test must not move the offsets of the consumer
   * group a real client of this grant is reading through.
   */
  router.add(
    "POST",
    "/api/kafka/topics/:id/playground",
    ownerInBody<{
      applicationId?: string;
      accessId?: string;
      action?: string;
      certificateId?: string | null;
      partition?: number | null;
      position?: { kind?: string; count?: number; offset?: number; at?: string } | null;
      maxMessages?: number;
      key?: string | null;
      headers?: unknown;
      value?: string;
      clientId?: string;
      clientSecret?: string;
    }>("use this application playground", (body) => body.applicationId, { maxBytes: () => 65536 }),
    async (ctx) => {
    const u = ctx.user,
      body = await readJson<{
        applicationId?: string;
        accessId?: string;
        action?: string;
        certificateId?: string | null;
        partition?: number | null;
        position?: { kind?: string; count?: number; offset?: number; at?: string } | null;
        maxMessages?: number;
        key?: string | null;
        headers?: unknown;
        value?: string;
        clientId?: string;
        clientSecret?: string;
      }>(ctx, 65536);
    // After the body, so what is validated below is the topic as it is now.
    const t = topic(ctx);
    if (t.state !== "ready") throw conflict("topic is unavailable");
    if (body.action !== "produce" && body.action !== "consume") throw badRequest("action: produce or consume");
    const grant = body.accessId
      ? ctx.app.db
          .query<AccessRow, [string, string, string]>(
            "SELECT * FROM kafka_access WHERE id=? AND topic_id=? AND application_id=?",
          )
          .get(body.accessId, t.id, body.applicationId!)
      : null;
    if (!grant) throw conflict("choose one of this application's grants on the topic");
    if (grant.state !== "active") throw conflict(`the grant is ${grant.state}; only an active grant can be used`);
    const needed = body.action === "produce" ? "write" : "read";
    if (grant.operation !== needed)
      throw conflict(
        `this grant allows ${grant.operation.toUpperCase()}; ${body.action === "produce" ? "a write" : "a read"} needs ${needed.toUpperCase()}`,
      );
    // Every check below runs before anything connects, and before a wire slot is taken: a refused
    // request never holds one (kafka-playground, "Authorization-gate errors don't consume a wire slot").
    const real = !kafkaSimulated(ctx.app, t.environment);
    let auth: WireAuth | null = null;
    let oauthClient: { tokenUrl: string; clientId: string; clientSecret: string } | null = null;
    if (grant.auth_type === "mtls") {
      const cert = body.certificateId
        ? ctx.app.db
            .query<
              { application_id: string; environment: string; not_after: string; subject: string; cert_pem: string; chain_pem: string | null; key_enc: string },
              [string]
            >("SELECT application_id, environment, not_after, subject, cert_pem, chain_pem, key_enc FROM certificate WHERE id=?")
            .get(body.certificateId)
        : null;
      if (!cert) throw conflict("an mTLS grant is tested with a client certificate; choose one");
      if (cert.application_id !== body.applicationId || cert.environment !== t.environment)
        throw conflict(`the certificate has to be this application's, in ${label(t.environment)}`);
      if (Date.parse(cert.not_after) <= Date.now()) throw conflict("the certificate has expired");
      if (!dnMatches(cert.subject, grant.principal ?? ""))
        throw conflict(`the certificate's subject ${cert.subject} is not the grant's principal ${grant.principal}`);
      // The key is decrypted for this one request and held nowhere else: not cached, not logged,
      // never written to disk, gone with the connections in `finally` (kafka-playground, "Private
      // key material is used per request and never cached").
      if (real)
        auth = {
          kind: "mtls",
          keyPem: decrypt(cert.key_enc, ctx.app.kek),
          certPem: [cert.cert_pem.trim(), cert.chain_pem?.trim()].filter(Boolean).join("\n"),
        };
    } else if (real) {
      // OAuth: the client id and secret the reader typed, exchanged at the stage's identity provider
      // for the token the broker checks. Off where no identity provider is configured.
      const tokenUrl = ctx.app.config.kafka.oauthTokenUrl?.[t.environment];
      if (!tokenUrl)
        throw new HttpError(409, "Conflict", `OAuth testing isn't enabled for ${label(t.environment)} yet (KAFKA_OAUTH_TOKEN_URL_${t.environment.toUpperCase()}).`, { code: "oauth_disabled" });
      const clientId = typeof body.clientId === "string" ? body.clientId.trim() : "";
      const clientSecret = typeof body.clientSecret === "string" ? body.clientSecret : "";
      if (!clientId || !clientSecret) throw badRequest("clientId, clientSecret: the OAuth client this grant names, and its secret");
      if (clientId !== grant.principal)
        throw conflict(`the client id ${clientId} is not the grant's principal ${grant.principal}`);
      auth = { kind: "oauth", token: "" };
      oauthClient = { tokenUrl, clientId, clientSecret };
    }

    const partition = body.partition ?? null;
    if (partition !== null && (!Number.isInteger(partition) || partition < 0 || partition >= t.partitions))
      throw badRequest(`partition: 0–${t.partitions - 1}, or empty`);
    const detail = { applicationId: body.applicationId, accessId: grant.id, partition, simulated: !real };
    const maxMessages = ctx.app.config.kafka.playgroundMaxMessages ?? PLAYGROUND_MAX_MESSAGES;

    /**
     * A stage with a real broker is read and written with the grant's own credential, over the
     * Kafka protocol (`kafka-wire.ts`), so the broker — not the portal — decides what this principal
     * may do. The checks above stand in front of it; they are not a substitute for it.
     */
    const onWire = async <T,>(run: (target: WireTarget) => Promise<T>): Promise<T> => {
      const host = ctx.app.config.kafka.bootstrap[t.environment];
      if (!host)
        throw conflict(`${label(t.environment)}'s Kafka bootstrap host is not configured (KAFKA_BOOTSTRAP_${t.environment.toUpperCase()})`);
      const deadline = Date.now() + (ctx.app.config.kafka.timeoutMs ?? 10_000);
      const ca = caBundleFor(ctx.app.db, t.environment) ?? undefined;
      const outcome = await withWireSlot(async () => {
        try {
          let credential = auth!;
          if (credential.kind === "oauth")
            credential = { kind: "oauth", token: await oauthToken(oauthClient!.tokenUrl, oauthClient!.clientId, oauthClient!.clientSecret, { ca, deadline }) };
          // The same address the Connection card shows a consumer: the stage's host, on the port of
          // the listener this grant's authentication uses.
          const port = credential.kind === "mtls" ? ctx.app.config.kafka.mtlsPort : ctx.app.config.kafka.oauthPort;
          return await run({ host, port, ca, auth: credential, deadline });
        } catch (error) {
          const wire = error instanceof KafkaWireError ? error : classifySocketError(error);
          writeAudit(ctx.app.db, { actor: u.id, action: `kafka.${body.action}`, subject: t.id, outcome: "failed", detail: { ...detail, stage: wire.stage } });
          throw new HttpError(502, "Bad Gateway", wire.message, { code: "kafka_error", stage: wire.stage });
        }
      });
      if (outcome === "busy")
        throw new HttpError(429, "Too Many Requests", "Too many playground requests in flight right now — try again in a moment.", { code: "too_many_requests" });
      return outcome;
    };

    if (body.action === "produce") {
      if (typeof body.value !== "string" || body.value.length > PLAYGROUND_MAX_VALUE)
        throw badRequest(`message: up to ${PLAYGROUND_MAX_VALUE} characters`);
      const key = body.key ? String(body.key) : null;
      if (key && key.length > 1024) throw badRequest("key: at most 1024 characters");
      const headers = readHeaders(body.headers);
      if (real) {
        const written = await onWire((target) =>
          produceMessage(target, t.name, { key, headers: Object.fromEntries(headers.map((h) => [h.key, h.value])), value: body.value!, partition }),
        );
        writeAudit(ctx.app.db, { actor: u.id, action: "kafka.produce", subject: t.id, outcome: "ok", detail });
        return json({
          simulated: false,
          action: "produce",
          environment: t.environment,
          record: { partition: written.partition, offset: written.offset, key, headers, value: body.value, timestamp: null },
          durationMs: written.durationMs,
        });
      }
      let record: Record<string, unknown> = {};
      ctx.app.db.transaction(() => {
        const produced = ctx.app.db
          .query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM kafka_message WHERE topic_id=?")
          .get(t.id)!.n;
        // Keyed records hash to a partition; unkeyed ones round-robin, like the default partitioner.
        const target = partition ?? (key ? partitionFor(key, t.partitions) : produced % t.partitions);
        const offset =
          (ctx.app.db
            .query<{ o: number | null }, [string, number]>(
              "SELECT MAX(msg_offset) AS o FROM kafka_message WHERE topic_id=? AND partition_no=?",
            )
            .get(t.id, target)?.o ?? -1) + 1;
        const at = nowIso();
        ctx.app.db.run(
          "INSERT INTO kafka_message(topic_id,application_id,value,created_at,partition_no,msg_offset,msg_key,headers_json) VALUES (?,?,?,?,?,?,?,?)",
          [t.id, body.applicationId!, body.value!, at, target, offset, key, headers.length ? JSON.stringify(headers) : null],
        );
        // The simulated broker keeps a topic's newest hundred records, whatever its retention says.
        ctx.app.db.run(
          "DELETE FROM kafka_message WHERE topic_id=? AND id NOT IN (SELECT id FROM kafka_message WHERE topic_id=? ORDER BY id DESC LIMIT 100)",
          [t.id, t.id],
        );
        record = { partition: target, offset, key, headers, value: body.value, timestamp: at };
      })();
      writeAudit(ctx.app.db, { actor: u.id, action: "kafka.produce", subject: t.id, outcome: "ok", detail });
      return json({ simulated: true, action: "produce", environment: t.environment, record });
    }

    const max = Math.min(
      maxMessages,
      Number.isInteger(body.maxMessages) && body.maxMessages! > 0 ? body.maxMessages! : maxMessages,
    );
    const position = body.position ?? { kind: "latest", count: 20 };
    const where = ["topic_id = ?"];
    const params: Array<string | number> = [t.id];
    if (partition !== null) {
      where.push("partition_no = ?");
      params.push(partition);
    }
    let order = "id DESC";
    let limit = max;
    let at = 0;
    if (position.kind === "latest") {
      const count = position.count ?? 20;
      if (!Number.isInteger(count) || count < 1 || count > 500) throw badRequest("position: the latest 1–500");
      limit = Math.min(max, count);
    } else if (position.kind === "earliest") {
      order = "id ASC";
    } else if (position.kind === "offset") {
      if (partition === null) throw badRequest("position: an offset is one partition's; choose the partition");
      if (!Number.isInteger(position.offset) || position.offset! < 0) throw badRequest("position: an offset of 0 or more");
      where.push("msg_offset >= ?");
      params.push(position.offset!);
      order = "id ASC";
    } else if (position.kind === "timestamp") {
      at = Date.parse(position.at ?? "");
      if (Number.isNaN(at)) throw badRequest("position: a timestamp to read from");
      where.push("created_at >= ?");
      params.push(new Date(at).toISOString());
      order = "id ASC";
    } else throw badRequest("position: latest, earliest, offset or timestamp");
    if (real) {
      const read = await onWire((target) =>
        readMessages(target, t.name, {
          partition,
          position:
            position.kind === "latest"
              ? { kind: "latest", count: limit }
              : position.kind === "offset"
                ? { kind: "offset", offset: position.offset! }
                : position.kind === "timestamp"
                  ? { kind: "timestamp", at }
                  : { kind: "earliest" },
          maxMessages: max,
        }),
      );
      writeAudit(ctx.app.db, { actor: u.id, action: "kafka.consume", subject: t.id, outcome: "ok", detail });
      // Newest first for the latest N, as the simulated broker answers; in written order otherwise.
      const ordered = position.kind === "latest" ? [...read.messages].reverse() : read.messages;
      return json({
        simulated: false,
        action: "consume",
        environment: t.environment,
        groupId: grant.group_id,
        partitionsRead: read.partitionsRead,
        items: ordered.map((m) => ({
          partition: m.partition,
          offset: m.offset,
          key: m.key,
          headers: Object.entries(m.headers).map(([key, value]) => ({ key, value })),
          value: m.value,
          valueEncoding: m.valueEncoding,
          valueTruncated: m.valueTruncated,
          timestamp: new Date(m.timestamp).toISOString(),
        })),
      });
    }    const items = ctx.app.db
      .query<
        { partition: number; offset: number; key: string | null; headers_json: string | null; value: string; timestamp: string },
        Array<string | number>
      >(
        `SELECT partition_no AS partition, msg_offset AS offset, msg_key AS key, headers_json, value, created_at AS timestamp
           FROM kafka_message WHERE ${where.join(" AND ")} ORDER BY ${order} LIMIT ${limit}`,
      )
      .all(...params)
      .map(({ headers_json, ...record }) => ({ ...record, headers: headers_json ? JSON.parse(headers_json) : [] }));
    writeAudit(ctx.app.db, { actor: u.id, action: "kafka.consume", subject: t.id, outcome: "ok", detail });
    return json({
      simulated: true,
      action: "consume",
      environment: t.environment,
      groupId: grant.group_id,
      // The latest N come newest first; a read from a position comes in the order it was written.
      items,
    });
    },
  );
}
