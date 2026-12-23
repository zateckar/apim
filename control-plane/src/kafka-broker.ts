import type { App } from "./router.ts";
import { nowIso, retryAt } from "./db.ts";
import type { IntegrationEvent } from "./integrations.ts";
import { decrypt } from "./crypto.ts";
import { caBundleFor } from "./trust-store.ts";
import { readBackendPool } from "../../shared/backend.ts";
import { KAFKA_PROXY_ROLE, PLATFORM_APPLICATION_ID } from "../../shared/kafka-proxy.ts";

/**
 * The real Kafka broker, behind the same outbox as the simulated one (kafka-workspace, "The broker
 * is real where a stage names one"; integrations-and-mocks).
 *
 * A stage whose `KAFKA_REST_URL_<ENV>` is set is driven through that Confluent REST Proxy: its admin
 * API (v3) creates, resizes and deletes topics and writes the ACLs a grant stands for. Every other
 * stage stays simulated, which is the default — the sync runner in `integrations.ts` keeps flipping
 * those rows as it always did, and this file never touches them. The playground does not come
 * through here: it reaches the broker over the Kafka protocol as the grant's own principal
 * (`kafka-wire.ts`).
 *
 * Why the REST Proxy for administration: it is already in the estate — the shared Kafka proxy API
 * produces through it (kafka-rest-proxy) — behind an mTLS front that admits only the platform's
 * super-user certificate (`restTls`). Its identity on the broker is a super user; the decisions it
 * carries out are the portal's, made and audited before an event exists.
 *
 * One event at a time, in order (`runKafkaBroker`). A grant's ACLs and its revocation's deletion
 * are two broker calls about one binding; run concurrently, a revoke could delete before the grant
 * created and leave an ACL nobody holds. Serial, with each handler re-reading its row before the
 * call and writing its state only under the state it expects, the broker ends where the rows say
 * (`formal/Formal/KafkaAcl.lean`).
 */

export interface RestTarget {
  url: string;
  clusterId: string | null;
  /** The stage's schema registry (`KAFKA_SCHEMA_REGISTRY_URL_<ENV>`), or none: subjects are not kept. */
  registryUrl?: string | null;
  /** The stage, for the super-user identity and the trust bundle the call is made with. */
  environment?: string;
}

/** The REST Proxy a stage is driven through, or `null` where the broker is simulated. */
export function brokerTarget(app: Pick<App, "config">, environment: string | null | undefined): RestTarget | null {
  if (!environment) return null;
  const target = app.config.kafka.rest?.[environment];
  return target ? { ...target, environment } : null;
}

/** The TLS a call to one stage's REST Proxy is made with: the estate's trust, and the super user. */
export interface RestTls {
  ca?: string;
  cert?: string;
  key?: string;
}

/**
 * The control plane's identity at a stage's REST Proxy (kafka-workspace, "The broker identity and
 * the principals"): the super-user certificate an administrator picked for the shared Kafka proxy
 * in that stage — a certificate of the `platform` application, which nobody but an administrator
 * can change — presented to the mTLS front the REST Proxy sits behind. One certificate for both
 * callers, because both carry out the portal's decisions as the platform, and the front has one
 * identity to admit.
 *
 * Read per call, never cached: a renewed certificate is the next call's, and the key exists only
 * for the length of the request. An `https` proxy with no certificate picked is refused with the
 * sentence that fixes it; a plain-HTTP one (the local stack's simulated REST Proxy, a lab without
 * its front) is called without one.
 */
export function restTls(app: Pick<App, "db" | "kek">, target: RestTarget): RestTls {
  if (!target.url.startsWith("https:") || !target.environment) return {};
  const environment = target.environment;
  const ca = caBundleFor(app.db, environment) ?? undefined;
  const binding = app.db
    .query<{ backend_json: string }, [string, string]>(
      `SELECT b.backend_json FROM binding b JOIN resource r ON r.id = b.resource_id
        WHERE r.platform_role = ? AND r.lifecycle <> 'retired' AND b.environment = ?`,
    )
    .get(KAFKA_PROXY_ROLE, environment);
  const ref = binding ? readBackendPool(JSON.parse(binding.backend_json)).clientCertRef : undefined;
  const cert = ref
    ? app.db
        .query<{ cert_pem: string; chain_pem: string | null; key_enc: string; application_id: string; not_after: string }, [string, string]>(
          "SELECT cert_pem, chain_pem, key_enc, application_id, not_after FROM certificate WHERE id = ? AND environment = ?",
        )
        .get(ref, environment)
    : null;
  if (!cert || cert.application_id !== PLATFORM_APPLICATION_ID)
    throw new BrokerError(
      `${environment.toUpperCase()}'s Kafka REST Proxy needs the platform's super-user certificate. An administrator ` +
        `picks it for the shared Kafka proxy in ${environment.toUpperCase()} on Kafka REST Proxy.`,
      503,
    );
  if (Date.parse(cert.not_after) <= Date.now())
    throw new BrokerError(`the platform's super-user certificate in ${environment.toUpperCase()} expired at ${cert.not_after}`, 503);
  return {
    ca,
    cert: [cert.cert_pem.trim(), cert.chain_pem?.trim()].filter(Boolean).join("\n"),
    key: decrypt(cert.key_enc, app.kek),
  };
}

/** Whether a stage's Kafka is simulated — what every Kafka response and audit row says (kafka-workspace). */
export function kafkaSimulated(app: Pick<App, "config">, environment: string | null | undefined): boolean {
  return brokerTarget(app, environment) === null;
}

/**
 * Whether any Kafka stage is simulated: the flag on a response that spans stages. A list that mixes
 * a real TEST with a simulated PROD is not a real answer, so it says simulated; each row carries its
 * own stage's flag.
 */
export function kafkaAnySimulated(app: Pick<App, "config">): boolean {
  return app.config.kafka.environments.some((environment) => kafkaSimulated(app, environment));
}

export class BrokerError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: number | null = null,
  ) {
    super(message);
  }
}

const TIMEOUT_MS = 15_000;
/** How long after its answer was lost a create may still make its topic: the REST Proxy gives up on the broker sooner. */
const LATE_CREATE_MS = 60_000;
const DAY_MS = 86_400_000;

/**
 * What the portal knows about the broker's topic of a row's name (`kafka_topic.broker_claim`, migration
 * 28; review 2026-12-11 §K1). Only `ours` is deleted on the broker or swept of its ACLs: a topic the
 * portal never sent, or was refused, is someone else's until shown otherwise. A deleted row whose
 * create was `sent` and never answered becomes `ours` when the broker holds the topic that create
 * would have made (`madeByPortal`).
 */
// Older workers wrote 1 before discovery. Treat it as unverified, never as evidence of a POST.
export const CLAIM = { none: 0, legacy: 1, ours: 2, refused: 3, sent: 4 } as const;

/**
 * A name the broker already holds that this provisioning did not create. Not adopted: adopting an
 * existing topic is an administrator's decision the portal does not take (kafka-workspace, "A topic
 * is created by an API client with its own name"). The row stays `provisioning` with this as its
 * event's error until its owner deletes it.
 */
export class TopicNotOurs extends Error {
  constructor(
    readonly topic: string,
    readonly broker: string,
  ) {
    super(
      `${topic} already exists on ${broker} and was not created by this topic's provisioning, so the portal does not ` +
        `adopt it. Its name belongs to a topic the portal did not make: choose another version, or ask the platform ` +
        `administrator who owns it.`,
    );
  }
}

/**
 * One JSON call to the REST Proxy or the schema registry: both answer errors as
 * `{ error_code, message }`, which becomes a `BrokerError` carrying the status and the code, and
 * both are reached with the stage's trust and super-user certificate.
 */
async function restCall(
  what: string,
  baseUrl: string,
  tls: RestTls,
  method: string,
  path: string,
  body?: unknown,
  contentType = "application/json",
  accept?: string,
  /** A caller's own deadline, shared by every call it makes (the capacity gate's five seconds). */
  deadline?: AbortSignal,
): Promise<unknown> {
  let response: Response;
  try {
    response = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        ...(body !== undefined ? { "content-type": contentType } : {}),
        ...(accept ? { accept } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: deadline ? AbortSignal.any([deadline, AbortSignal.timeout(TIMEOUT_MS)]) : AbortSignal.timeout(TIMEOUT_MS),
      ...(tls.cert || tls.ca ? { tls: { ...tls } } : {}),
    } as RequestInit);
  } catch (error) {
    throw new BrokerError(`${what} at ${baseUrl} did not answer: ${(error as Error).message}`, 0);
  }
  const text = await response.text();
  let parsed: unknown = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = text;
  }
  if (!response.ok) {
    const p = parsed as { message?: string; error_code?: number } | null;
    throw new BrokerError(
      `${method} ${path}: ${response.status} ${p?.message ?? (typeof parsed === "string" ? parsed.slice(0, 300) : "")}`.trim(),
      response.status,
      p?.error_code ?? null,
    );
  }
  return parsed;
}

export interface BrokerTopic {
  name: string;
  partitions: number;
  replication: number;
  retentionDays: number | null;
  minInsyncReplicas: number | null;
  /** The cap per partition; `null` leaves the broker's as it is (a topic from before the rule). */
  retentionBytes: number | null;
}

export type AclOperation = "READ" | "WRITE" | "DESCRIBE" | "DELETE";

/** One ACL binding: what the broker stores and what a revoke deletes, exactly. */
export interface AclBinding {
  resourceType: "TOPIC" | "GROUP" | "CLUSTER";
  resourceName: string;
  principal: string;
  operation: AclOperation;
}


/**
 * The bindings one grant row stands for. The principal is `User:` and what the grant names — the
 * certificate's DN exactly as written, which the broker compares with the RFC 2253 string it
 * derives from the certificate, or the OAuth client id, which is the token's `sub`. A READ also
 * reads its own consumer group, or a consumer could not commit where it got to.
 */
export function aclBindingsFor(grant: {
  operation: string;
  principal: string | null;
  group_id: string | null;
  topic: string;
}): AclBinding[] {
  if (!grant.principal) return [];
  const principal = `User:${grant.principal}`;
  const operation = grant.operation.toUpperCase() as AclOperation;
  const out: AclBinding[] = [{ resourceType: "TOPIC", resourceName: grant.topic, principal, operation }];
  if (operation === "READ" && grant.group_id)
    out.push({ resourceType: "GROUP", resourceName: grant.group_id, principal, operation: "READ" });
  return out;
}

/** The broker's name for the cluster resource; Kafka has exactly one. */
export const CLUSTER_RESOURCE_NAME = "kafka-cluster";

/**
 * DESCRIBE on the cluster, which every client needs for its metadata. Created with each grant and
 * never revoked, as the predecessor portal does it (kafka-workspace, "Companion ACLs ride along"):
 * it is read-only metadata, shared by every grant the principal holds on every topic, and the topic
 * ACLs stay the gate. Revoking it with one grant would break the principal's others.
 */
export function clusterBindingFor(principal: string | null): AclBinding[] {
  return principal
    ? [{ resourceType: "CLUSTER", resourceName: CLUSTER_RESOURCE_NAME, principal: `User:${principal}`, operation: "DESCRIBE" }]
    : [];
}

function sameBinding(a: AclBinding, b: AclBinding): boolean {
  return (
    a.resourceType === b.resourceType &&
    a.resourceName === b.resourceName &&
    a.principal === b.principal &&
    a.operation === b.operation
  );
}

export class KafkaRestBroker {
  private cluster: string | null;

  constructor(
    readonly target: RestTarget,
    private readonly tls: RestTls = {},
  ) {
    this.cluster = target.clusterId;
  }

  /** The broker for one stage, with the super user it is called as. */
  static for(app: Pick<App, "db" | "kek">, target: RestTarget): KafkaRestBroker {
    return new KafkaRestBroker(target, restTls(app, target));
  }

  private call(method: string, path: string, body?: unknown, contentType = "application/json", accept?: string, deadline?: AbortSignal) {
    return restCall("the Kafka REST Proxy", this.target.url, this.tls, method, path, body, contentType, accept, deadline);
  }

  /** The cluster the stage names, or the first one the proxy lists. */
  async clusterId(): Promise<string> {
    if (this.cluster) return this.cluster;
    const list = (await this.call("GET", "/v3/clusters")) as { data?: Array<{ cluster_id: string }> };
    const id = list?.data?.[0]?.cluster_id;
    if (!id) throw new BrokerError("the Kafka REST Proxy lists no cluster", 502);
    this.cluster = id;
    return id;
  }

  private async base(): Promise<string> {
    return `/v3/clusters/${encodeURIComponent(await this.clusterId())}`;
  }

  /**
   * Each broker's host and the directories it keeps its logs in — what the capacity gate looks up
   * the free space of (kafka-workspace, "Topic size limits and cluster capacity gate"). The REST
   * Proxy reports no disk usage itself. A broker whose log directories cannot be read says so with
   * `null`, never with an empty list: the gate must not guess which disk is the broker's (review
   * 2026-12-11 §K9). The brokers are asked in parallel, under the caller's `deadline`.
   */
  async brokerDisks(deadline?: AbortSignal): Promise<Array<{ id: number; host: string; logDirs: string[] | null }>> {
    const base = await this.base();
    const list = (await this.call("GET", `${base}/brokers`, undefined, undefined, undefined, deadline)) as {
      data?: Array<{ broker_id: number; host: string }>;
    };
    return Promise.all(
      (list?.data ?? []).map(async (broker) => {
        const dirsOf = async (config: string): Promise<string[]> => {
          const answer = (await this.call("GET", `${base}/brokers/${broker.broker_id}/configs/${config}`, undefined, undefined, undefined, deadline).catch(
            () => null,
          )) as { value?: string | null } | null;
          return (answer?.value ?? "")
            .split(",")
            .map((dir) => dir.trim())
            .filter(Boolean);
        };
        const current = await dirsOf("log.dirs");
        const dirs = current.length ? current : await dirsOf("log.dir");
        return { id: broker.broker_id, host: broker.host, logDirs: dirs.length ? dirs : null };
      }),
    );
  }

  /** `retention.bytes` and `segment.bytes`, in the order that is harmless if the second fails. */
  async setRetentionBytes(name: string, retentionBytes: number, growing: boolean): Promise<void> {
    const path = `${await this.base()}/topics/${encodeURIComponent(name)}/configs:alter`;
    const retention = { name: "retention.bytes", value: String(retentionBytes) };
    const segment = { name: "segment.bytes", value: String(Math.floor(retentionBytes / 2)) };
    // A shrinking segment first, a growing one last: between the two writes the segment is never
    // larger than half the cap it will end with.
    for (const data of growing ? [[retention], [segment]] : [[segment], [retention]])
      await this.call("POST", path, { data });
  }

  async brokerCount(): Promise<number> {
    const list = (await this.call("GET", `${await this.base()}/brokers`)) as { data?: unknown[] };
    return Math.max(1, list?.data?.length ?? 1);
  }

  /** Only a missing topic proves absence. A proxy or cluster lookup failure is retryable. */
  /** Report only literal topic ALLOW bindings. Broader grants are outside this comparison. */
  async observeTopic(name: string) {
    const base = await this.base();
    const meta = await this.call("GET", `${base}/topics/${encodeURIComponent(name)}`) as { partitions_count?: number };
    if (!Number.isInteger(meta?.partitions_count)) throw new Error("Missing partition count");
    const filters = new URLSearchParams({ resource_type: "TOPIC", resource_name: name,
      pattern_type: "LITERAL", host: "*", operation: "ANY", permission: "ALLOW" });
    const acl = await this.call("GET", `${base}/acls?${filters}`).catch(() => null) as {
      data?: Array<{ principal: string; resource_type: string; resource_name: string; operation: string;
        permission: string; pattern_type: string; host: string }>; metadata?: { next?: string };
    } | null;
    const grants = !Array.isArray(acl?.data) || acl.metadata?.next ? null : acl.data
      .filter(a => a.resource_type === "TOPIC" && a.resource_name === name && a.permission === "ALLOW"
        && a.pattern_type === "LITERAL" && a.host === "*")
      .map(a => JSON.stringify([a.principal, a.operation]));
    return { partitions: meta.partitions_count!, grants };
  }

  /** Every topic the cluster holds, whoever made it: the REST Proxy answers them all at once. */
  async topics(): Promise<Array<{ name: string; partitions: number; replication: number; internal: boolean }>> {
    const list = (await this.call("GET", `${await this.base()}/topics`)) as {
      data?: Array<{ topic_name: string; partitions_count: number; replication_factor: number; is_internal: boolean }>;
    };
    if (!Array.isArray(list?.data)) throw new BrokerError("the Kafka REST Proxy did not list the topics", 502);
    return list.data.map((t) => ({
      name: t.topic_name,
      partitions: t.partitions_count,
      replication: t.replication_factor,
      internal: t.is_internal === true,
    }));
  }

  async topicExists(name: string): Promise<boolean> {
    try {
      await this.call("GET", `${await this.base()}/topics/${encodeURIComponent(name)}`);
      return true;
    } catch (error) {
      if (error instanceof BrokerError && error.status === 404 && error.code === 40403) return false;
      throw error;
    }
  }

  /**
   * Whether the broker's topic of this name carries what every create of the portal's writes: a
   * size cap, and a segment of exactly half of it. Asked before a topic whose create was never
   * answered is deleted. The name was free when that create was sent, but a deletion cannot be taken
   * back, and somebody may have made the topic by hand once the portal seemed to have failed.
   */
  async madeByPortal(name: string): Promise<"absent" | "yes" | "no"> {
    if (!(await this.topicExists(name))) return "absent";
    const path = `${await this.base()}/topics/${encodeURIComponent(name)}/configs`;
    const read = async (config: string) => Number(((await this.call("GET", `${path}/${config}`)) as { value?: string | null } | null)?.value ?? -1);
    const [retention, segment] = [await read("retention.bytes"), await read("segment.bytes")];
    return retention > 0 && segment === Math.floor(retention / 2) ? "yes" : "no";
  }

  private configs(topic: BrokerTopic) {
    return [
      topic.retentionDays === null
        ? { name: "retention.ms", operation: "DELETE" as const }
        : { name: "retention.ms", value: String(topic.retentionDays * DAY_MS) },
      topic.minInsyncReplicas === null
        ? { name: "min.insync.replicas", operation: "DELETE" as const }
        : { name: "min.insync.replicas", value: String(topic.minInsyncReplicas) },
    ];
  }

  /**
   * Create a topic. The replication factor is capped at the cluster's broker count: the portal's
   * sizes say 2 for a three-broker production cluster, and a one-broker lab would refuse every topic.
   * What was asked for and what was made are both returned.
   *
   * A topic that already exists is adopted only when `adopt` says this provisioning's own earlier
   * attempt was sent — a create whose answer was lost has still created it, and a retry must finish
   * it (`CLAIM.sent`). Without that proof the name belongs to someone else, and nothing on the broker
   * is changed: `TopicNotOurs` (review 2026-12-11 §K1).
   */
  async createTopic(topic: BrokerTopic, adopt: boolean, begin: () => boolean) {
    const replication = Math.min(topic.replication, await this.brokerCount());
    const path = `${await this.base()}/topics`;
    if (!adopt && await this.topicExists(topic.name)) throw new TopicNotOurs(topic.name, this.target.url);
    // No await between the guarded write and dispatch. The owner may have deleted
    // the row while the broker count or the name was being looked up.
    if (!begin()) return null;
    try {
      await this.call("POST", path, {
        topic_name: topic.name,
        partitions_count: topic.partitions,
        replication_factor: replication,
        configs: [
          // min.insync.replicas no higher than the replicas actually made: above them, every
          // `acks=all` producer is refused with NotEnoughReplicas on a cluster the cap shrank.
          ...this.configs({
            ...topic,
            minInsyncReplicas: topic.minInsyncReplicas === null ? null : Math.min(topic.minInsyncReplicas, replication),
          }).filter((c) => "value" in c),
          // The cap and its segment, together, from the start (kafka-workspace).
          ...(topic.retentionBytes === null
            ? []
            : [
                { name: "retention.bytes", value: String(topic.retentionBytes) },
                { name: "segment.bytes", value: String(Math.floor(topic.retentionBytes / 2)) },
              ]),
        ],
      });
      return { replication, existed: false };
    } catch (error) {
      // Confluent's REST Proxy answers an existing topic with `400` and error code 40002; a gateway
      // in front of it, as the predecessor portal's admin API was, may answer `409` with its own
      // words. All three mean the same thing, and only the words were checked before.
      if (
        error instanceof BrokerError &&
        (error.status === 409 || error.code === 40002 || /already exists/i.test(error.message))
      ) {
        if (!adopt) throw new TopicNotOurs(topic.name, this.target.url);
        await this.configureTopic(topic);
        return { replication, existed: true };
      }
      throw error;
    }
  }

  /** Partitions only grow (kafka-workspace); retention and min.insync.replicas are set or returned to the broker's default. */
  async configureTopic(topic: BrokerTopic): Promise<{ partitions: number }> {
    const path = `${await this.base()}/topics/${encodeURIComponent(topic.name)}`;
    const current = (await this.call("GET", path)) as { partitions_count?: number; replication_factor?: number };
    let partitions = current?.partitions_count ?? topic.partitions;
    // Capped at the replicas the topic really has, as on create.
    const made = current?.replication_factor;
    if (typeof made === "number" && made > 0 && topic.minInsyncReplicas !== null)
      topic = { ...topic, minInsyncReplicas: Math.min(topic.minInsyncReplicas, made) };
    // The cap is written before partitions are added, so a topic is never larger than its budget
    // even for a moment (kafka-workspace, "Raising partitions lowers the retention size first").
    if (topic.retentionBytes !== null) {
      const now = (await this.call("GET", `${path}/configs/retention.bytes`).catch(() => null)) as { value?: string | null } | null;
      const was = Number(now?.value ?? -1);
      if (was !== topic.retentionBytes)
        await this.setRetentionBytes(topic.name, topic.retentionBytes, was >= 0 && topic.retentionBytes > was);
    }
    if (partitions < topic.partitions) {
      await this.call("PATCH", path, { partitions_count: topic.partitions });
      partitions = topic.partitions;
    }
    await this.call("POST", `${path}/configs:alter`, { data: this.configs(topic) });
    return { partitions };
  }

  async deleteTopic(name: string): Promise<{ existed: boolean }> {
    try {
      await this.call("DELETE", `${await this.base()}/topics/${encodeURIComponent(name)}`);
      return { existed: true };
    } catch (error) {
      if (error instanceof BrokerError && error.status === 404 && error.code === 40403) return { existed: false };
      throw error;
    }
  }

  /** Creating a binding that exists is a success on the broker: the outbox can retry freely. */
  async createAcls(bindings: AclBinding[]): Promise<void> {
    const base = await this.base();
    for (const b of bindings)
      await this.call("POST", `${base}/acls`, {
        resource_type: b.resourceType,
        resource_name: b.resourceName,
        pattern_type: "LITERAL",
        principal: b.principal,
        host: "*",
        operation: b.operation,
        permission: "ALLOW",
      });
  }

  /** Deletes exactly these bindings — a filter naming every field matches only itself. */
  async deleteAcls(bindings: AclBinding[]): Promise<void> {
    const base = await this.base();
    for (const b of bindings) {
      const query = new URLSearchParams({
        resource_type: b.resourceType,
        resource_name: b.resourceName,
        pattern_type: "LITERAL",
        principal: b.principal,
        host: "*",
        operation: b.operation,
        permission: "ALLOW",
      });
      await this.call("DELETE", `${base}/acls?${query}`);
    }
  }

  /**
   * Deletes every binding on these resources, whoever holds it: principal and host left out match
   * any; operation and permission have to say `ANY`, because the REST Proxy refuses a delete filter
   * whose operation is unspecified (the lab's answered 400). Answers how many the broker removed.
   */
  async sweepAcls(resources: Array<{ resourceType: "TOPIC" | "GROUP"; resourceName: string }>): Promise<number> {
    const base = await this.base();
    let removed = 0;
    for (const r of resources) {
      const query = new URLSearchParams({
        resource_type: r.resourceType,
        resource_name: r.resourceName,
        pattern_type: "LITERAL",
        operation: "ANY",
        permission: "ANY",
      });
      const answer = (await this.call("DELETE", `${base}/acls?${query}`)) as { data?: unknown[] } | null;
      removed += answer?.data?.length ?? 0;
    }
    return removed;
  }

}

// ------------------------------------------------------------------------------ the schema registry

/** What a topic's subject is told: its definition in the registry's words, and its level. */
export interface RegistrySchema {
  /** `JSON`, `AVRO` or `PROTOBUF`, as the registry names them. */
  schemaType: string;
  schema: string;
  /** `null` returns the subject to the registry's default level. */
  compatibility: string | null;
}

/** A topic's value subject, the registry's TopicNameStrategy — what the schema card names. */
export function subjectOf(topic: string): string {
  return `${topic}-value`;
}

/** The registry's view of a topic row's schema, or `null` for a topic with none. */
export function registrySchemaOf(t: {
  schema_type: string | null;
  schema_json: string | null;
  schema_text: string | null;
  compatibility: string | null;
}): RegistrySchema | null {
  const schema = t.schema_type === "json" ? t.schema_json : t.schema_text;
  if (!t.schema_type || !schema) return null;
  return { schemaType: t.schema_type.toUpperCase(), schema, compatibility: t.compatibility };
}

const REGISTRY_JSON = "application/vnd.schemaregistry.v1+json";

/**
 * A stage's Confluent schema registry (kafka-workspace, "A topic's schema is registered where the
 * stage has a registry"), as the predecessor portal drives it: the topic's `<name>-value` subject,
 * its compatibility level set before a version is registered — the registry checks a new version
 * against the subject's *current* level, so a level chosen with a breaking change has to land
 * first — and the subject deleted with the topic.
 *
 * Every call is safe to repeat, which the outbox needs: registering a definition the subject
 * already holds answers its existing id, and deleting a subject or a level that is not there is
 * taken as done.
 */
export class SchemaRegistry {
  constructor(
    readonly url: string,
    private readonly tls: RestTls = {},
  ) {}

  /** The registry a stage names, with the super user it is called as — or none. */
  static for(app: Pick<App, "db" | "kek">, target: RestTarget): SchemaRegistry | null {
    if (!target.registryUrl) return null;
    // The registry sits behind the same front as the REST Proxy, and is admitted the same way.
    const tls = target.registryUrl.startsWith("https:") ? restTls(app, { ...target, url: target.registryUrl }) : {};
    return new SchemaRegistry(target.registryUrl, tls);
  }

  private call(method: string, path: string, body?: unknown) {
    return restCall("the schema registry", this.url, this.tls, method, path, body, REGISTRY_JSON, REGISTRY_JSON);
  }

  async latest(subject: string) {
    const result = await this.call("GET", `/subjects/${encodeURIComponent(subject)}/versions/latest`) as {
      schema?: string; schemaType?: string;
    };
    if (typeof result?.schema !== "string") throw new Error("Missing registry schema");
    return { schema: result.schema, schemaType: result.schemaType ?? "AVRO" };
  }

  /** The level first, then the version; answers the version the subject's latest now is. */
  async register(subject: string, schema: RegistrySchema): Promise<{ id: number | null; version: number | null }> {
    const s = encodeURIComponent(subject);
    if (schema.compatibility) await this.call("PUT", `/config/${s}`, { compatibility: schema.compatibility });
    else await this.forget(() => this.call("DELETE", `/config/${s}`));
    let registered: { id?: number } | null;
    try {
      registered = (await this.call("POST", `/subjects/${s}/versions`, {
        schema: schema.schema,
        schemaType: schema.schemaType,
      })) as { id?: number } | null;
    } catch (error) {
      throw incompatible(error);
    }
    const latest = (await this.call("GET", `/subjects/${s}/versions/latest`).catch(() => null)) as { version?: number } | null;
    return { id: registered?.id ?? null, version: latest?.version ?? null };
  }

  /**
   * Whether a definition could become the subject's next version under its current level, asked
   * before the row changes. A subject with no version yet takes anything.
   */
  async compatible(subject: string, schema: RegistrySchema): Promise<{ ok: boolean; messages: string[] }> {
    try {
      const answer = (await this.call(
        "POST",
        `/compatibility/subjects/${encodeURIComponent(subject)}/versions/latest?verbose=true`,
        { schema: schema.schema, schemaType: schema.schemaType },
      )) as { is_compatible?: boolean; messages?: string[] } | null;
      return { ok: answer?.is_compatible !== false, messages: answer?.messages ?? [] };
    } catch (error) {
      if (error instanceof BrokerError && error.status === 404) return { ok: true, messages: [] };
      throw error;
    }
  }

  /** Soft-deletes the subject, as the predecessor does: a topic name is not reused in a stage. */
  async deleteSubject(subject: string): Promise<{ existed: boolean }> {
    const gone = await this.forget(() => this.call("DELETE", `/subjects/${encodeURIComponent(subject)}`));
    return { existed: !gone };
  }

  /** Runs a call whose 404 means "already as asked"; answers whether it was that 404. */
  private async forget(call: () => Promise<unknown>): Promise<boolean> {
    try {
      await call();
      return false;
    } catch (error) {
      if (error instanceof BrokerError && error.status === 404) return true;
      throw error;
    }
  }
}

/**
 * A registry `409` is "incompatible with the subject's current version under its level": said so,
 * with the registry's own reason and the way out, rather than as a bare status.
 */
function incompatible(error: unknown): unknown {
  if (!(error instanceof BrokerError) || error.status !== 409) return error;
  return new BrokerError(
    `the schema registry refused the new version as incompatible with the current one under the subject's ` +
      `compatibility level — choose NONE to allow a breaking change, or make the change compatible (${error.message})`,
    409,
    error.code,
  );
}

// ------------------------------------------------------------------------------- the outbox runner

interface TopicFields {
  id: string;
  name: string;
  environment: string;
  state: string;
  partitions: number;
  replication: number;
  retention_days: number | null;
  min_insync_replicas: number | null;
  retention_bytes: number | null;
  schema_type: string | null;
  schema_json: string | null;
  schema_text: string | null;
  compatibility: string | null;
  broker_claim: number;
}

/** The stage an outbox event is about, read from the row it names. */
export function kafkaEventEnvironment(app: App, event: Pick<IntegrationEvent, "kind" | "subject" | "payload_json">): string | null {
  const db = app.db;
  if (event.kind.startsWith("topic.")) {
    let topicId = event.subject;
    try {
      topicId = (JSON.parse(event.payload_json) as { topicId?: string }).topicId ?? topicId;
    } catch {
      // A payload we cannot read names no other topic than its subject.
    }
    return db.query<{ environment: string }, [string]>("SELECT environment FROM kafka_topic WHERE id=?").get(topicId)?.environment ?? null;
  }
  if (event.kind.startsWith("access."))
    return (
      db
        .query<{ environment: string }, [string]>(
          "SELECT t.environment FROM kafka_access a JOIN kafka_topic t ON t.id=a.topic_id WHERE a.id=?",
        )
        .get(event.subject)?.environment ?? null
    );
  return null;
}

function topicRow(app: App, id: string): TopicFields | null {
  return app.db
    .query<TopicFields, [string]>(
      `SELECT id,name,environment,state,partitions,replication,retention_days,min_insync_replicas,retention_bytes,
              schema_type,schema_json,schema_text,compatibility,broker_claim
         FROM kafka_topic WHERE id=?`,
    )
    .get(id);
}

function asBrokerTopic(t: TopicFields): BrokerTopic {
  return {
    name: t.name,
    partitions: t.partitions,
    replication: t.replication,
    retentionDays: t.retention_days,
    minInsyncReplicas: t.min_insync_replicas,
    retentionBytes: t.retention_bytes,
  };
}

interface GrantFields {
  id: string;
  state: string;
  operation: string;
  principal: string | null;
  group_id: string | null;
  topic: string;
  topic_id: string;
}

function grantRow(app: App, id: string): GrantFields | null {
  return app.db
    .query<GrantFields, [string]>(
      `SELECT a.id,a.state,a.operation,a.principal,a.group_id,t.name AS topic,a.topic_id
         FROM kafka_access a JOIN kafka_topic t ON t.id=a.topic_id WHERE a.id=?`,
    )
    .get(id);
}

/**
 * One event against the broker. Each handler re-reads its row first and does nothing to a row that
 * is no longer in the state the event was raised for — a topic deleted while its create waited, a
 * grant revoked while its ACLs waited — and writes its state only under the state it expects. With
 * events run one at a time, that is what keeps the broker's ACLs and the rows in step.
 */
async function handle(
  app: App,
  broker: KafkaRestBroker,
  registry: SchemaRegistry | null,
  event: IntegrationEvent,
): Promise<Record<string, unknown>> {
  const db = app.db;
  /**
   * The row's schema registered as its subject's latest — after the topic exists, before the row
   * says ready, so a topic is never ready with a definition its registry does not hold. A topic
   * with no schema, or a cleared one, leaves the subject as it is: the registry keeps what it had.
   */
  const register = async (t: TopicFields): Promise<Record<string, unknown>> => {
    const schema = registrySchemaOf(t);
    if (!registry || !schema) return {};
    const registered = await registry.register(subjectOf(t.name), schema);
    return { subject: subjectOf(t.name), registryVersion: registered.version };
  };
  switch (event.kind) {
    case "topic.create": {
      const t = topicRow(app, event.subject);
      if (!t || t.state !== "provisioning") return { skipped: `the topic is ${t?.state ?? "gone"}` };
      // Refused once, refused for good: the name was someone else's before this provisioning, and
      // the retry must not find that out as "ours" (review 2026-12-11 §K1).
      if (t.broker_claim === CLAIM.refused) throw new TopicNotOurs(t.name, broker.target.url);
      // A retry after successful creation only has registry work left. Persist ownership
      // before that await, including when a delete raced the POST, so cleanup can retry.
      let made = null;
      if (t.broker_claim !== CLAIM.ours) {
        try {
          made = await broker.createTopic(asBrokerTopic(t), t.broker_claim === CLAIM.sent, () =>
            db.run("UPDATE kafka_topic SET broker_claim=? WHERE id=? AND state='provisioning' AND broker_claim=?", [
              CLAIM.sent, t.id, t.broker_claim,
            ]).changes === 1,
          );
        } catch (error) {
          if (error instanceof TopicNotOurs) {
            db.run("UPDATE kafka_topic SET broker_claim=? WHERE id=? AND state='provisioning'", [CLAIM.refused, t.id]);
          } else if (t.broker_claim !== CLAIM.sent && error instanceof BrokerError &&
                     error.status >= 400 && error.status < 500 && error.status !== 408) {
            // A definite rejection of the first POST cannot authorize adoption on retry.
            db.run("UPDATE kafka_topic SET broker_claim=? WHERE id=? AND broker_claim=?", [CLAIM.none, t.id, CLAIM.sent]);
          }
          throw error;
        }
        if (!made) return { skipped: "the topic changed before creation" };
        db.run("UPDATE kafka_topic SET broker_claim=? WHERE id=? AND broker_claim=?", [CLAIM.ours, t.id, CLAIM.sent]);
      }
      const subject = topicRow(app, t.id)?.state === "provisioning" ? await register(t) : {};
      const finished = db.run("UPDATE kafka_topic SET state='ready' WHERE id=? AND state='provisioning' AND broker_claim=?", [t.id, CLAIM.ours]);
      if (finished.changes === 0) {
        // DELETE queued topic.delete atomically with the tombstone. Let that event own
        // all cleanup, including registry and ACL retries, and drain it in the next pass.
        const pass = passes.get(app);
        if (pass) pass.again = true;
        return { topic: t.name, ...made, cleanupQueued: true };
      }
      return {
        topic: t.name,
        ...made,
        ...(made && made.replication < t.replication ? { replicationAsked: t.replication } : {}),
        ...subject,
      };
    }
    case "topic.configure": {
      const topicId = (JSON.parse(event.payload_json) as { topicId?: string }).topicId ?? "";
      const t = topicRow(app, topicId);
      // Also while a created topic waits for its registry: the retry of its creation does not come back to the
      // broker, so a size saved in between reached nobody (review 2026-12-23, slice 9).
      const onBroker = t?.state === "ready" || (t?.state === "provisioning" && t.broker_claim === CLAIM.ours);
      if (!t || !onBroker) return { skipped: `the topic is ${t?.state ?? "gone"}` };
      // Applied as the row is now, size and schema both: each is safe to apply again unchanged.
      return { topic: t.name, ...(await broker.configureTopic(asBrokerTopic(t))), ...(await register(t)) };
    }
    case "topic.delete": {
      const t = topicRow(app, event.subject);
      if (!t || t.state !== "deleted") return { skipped: `the topic is ${t?.state ?? "gone"}` };
      // A topic this portal never created, or was refused, is not deleted: its name on the broker may
      // be someone else's topic, and deleting it by name would delete their data (review 2026-12-11 §K1).
      if (t.broker_claim !== CLAIM.ours && t.broker_claim !== CLAIM.sent)
        return { topic: t.name, skipped: "the broker's topic was not created by this portal, so it is left alone" };
      // A retry after the registry or ACL service failed must never delete a second
      // topic of this name. Keep completed steps in the durable event, separate from
      // result_json, which the retry loop replaces with each attempt's error.
      const progress = JSON.parse(event.payload_json) as {
        deleted?: { existed: boolean };
        subjectDeleted?: boolean;
        absentSince?: string;
      };
      const save = () => db.run("UPDATE integration_event SET payload_json=? WHERE id=?", [JSON.stringify(progress), event.id]);
      if (t.broker_claim === CLAIM.sent) {
        // The create was sent and its answer lost: it may have made the topic, or may still. What it
        // made goes with the row, or the broker keeps a topic no screen shows (owner decision 2026-12-23).
        const made = await broker.madeByPortal(t.name);
        if (made === "no")
          return {
            topic: t.name,
            skipped:
              "the create was never confirmed, and the broker's topic of this name does not have the size settings " +
              "this portal writes, so it is left alone: somebody else made it",
          };
        if (made === "absent") {
          if (!progress.absentSince) {
            progress.absentSince = nowIso();
            save();
          }
          if (Date.now() - Date.parse(progress.absentSince) < LATE_CREATE_MS)
            throw new BrokerError(`${t.name} is not on the broker; asking again in case its unanswered create still lands`, 0);
          return { topic: t.name, existed: false };
        }
        db.run("UPDATE kafka_topic SET broker_claim=? WHERE id=? AND state='deleted' AND broker_claim=?", [CLAIM.ours, t.id, CLAIM.sent]);
      }
      if (!progress.deleted) {
        progress.deleted = await broker.deleteTopic(t.name);
        save();
      } else if (await broker.topicExists(t.name)) {
        return { topic: t.name, ...progress.deleted, skipped: "the broker name was reused before cleanup could finish" };
      }
      if (registry && progress.subjectDeleted === undefined) {
        progress.subjectDeleted = (await registry.deleteSubject(subjectOf(t.name))).existed;
        save();
      }
      // Kafka keeps a topic's ACLs after the topic is gone, and a topic of the same name created
      // later — by anyone — would inherit them. Every grant was revoked before the delete was
      // allowed; what is left is whatever was bound outside the portal, and its consumer groups.
      const groups = db
        .query<{ group_id: string }, [string]>("SELECT DISTINCT group_id FROM kafka_access WHERE topic_id=? AND group_id IS NOT NULL")
        .all(t.id)
        .map((r) => r.group_id);
      const swept = await broker.sweepAcls([
        { resourceType: "TOPIC", resourceName: t.name },
        ...groups.map((name) => ({ resourceType: "GROUP" as const, resourceName: name })),
      ]);
      return { topic: t.name, ...progress.deleted, aclsSwept: swept, subjectDeleted: progress.subjectDeleted };
    }
    case "access.grant": {
      const g = grantRow(app, event.subject);
      if (!g || g.state !== "activating") return { skipped: `the grant is ${g?.state ?? "gone"}` };
      const bindings = [...aclBindingsFor(g), ...clusterBindingFor(g.principal)];
      await broker.createAcls(bindings);
      db.run("UPDATE kafka_access SET state='active' WHERE id=? AND state='activating'", [g.id]);
      return { acls: bindings.length };
    }
    case "access.revoke": {
      const g = grantRow(app, event.subject);
      if (!g || g.state !== "revoking") return { skipped: `the grant is ${g?.state ?? "gone"}` };
      // A binding another live grant also stands for — the same principal, asked for by two
      // applications — stays: deleting it would take the other's access with this one's.
      const others = db
        .query<GrantFields, [string, string]>(
          `SELECT a.id,a.state,a.operation,a.principal,a.group_id,t.name AS topic,a.topic_id
             FROM kafka_access a JOIN kafka_topic t ON t.id=a.topic_id
            WHERE a.topic_id=? AND a.id<>? AND a.state IN ('activating','active')`,
        )
        .all(g.topic_id, g.id)
        .flatMap(aclBindingsFor);
      const bindings = aclBindingsFor(g).filter((b) => !others.some((o) => sameBinding(o, b)));
      await broker.deleteAcls(bindings);
      db.run("UPDATE kafka_access SET state='revoked' WHERE id=? AND state='revoking'", [g.id]);
      return { acls: bindings.length };
    }
    default:
      return { skipped: `no broker action for ${event.kind}` };
  }
}

/** The pass in flight per control plane, and whether somebody asked for another while it ran. */
const passes = new WeakMap<App, { current: Promise<number>; again: boolean }>();

/**
 * Deliver the Kafka events of every stage with a real broker, one at a time and in order. Started
 * from the job loop and not awaited there. Asked again while a pass runs, it runs one more pass
 * when that one ends and answers with both — never two at once, which is the point — so a caller
 * that awaits it has seen every event that was due when it asked. A failure is retried on the
 * outbox's schedule with the broker's answer kept as the result, so the External systems console
 * says why a topic is still being created.
 */
export function runKafkaBroker(app: App): Promise<number> {
  const running = passes.get(app);
  if (running) {
    running.again = true;
    return running.current;
  }
  const state = { current: Promise.resolve(0), again: false };
  state.current = (async () => {
    let delivered = 0;
    try {
      do {
        state.again = false;
        delivered += await brokerPass(app);
      } while (state.again);
    } finally {
      passes.delete(app);
    }
    return delivered;
  })();
  passes.set(app, state);
  return state.current;
}

async function brokerPass(app: App): Promise<number> {
  let delivered = 0;
  {
    const events = app.db
      .query<IntegrationEvent, [string]>(
        `SELECT * FROM integration_event WHERE integration='kafka' AND state IN ('queued','retrying')
           AND (next_attempt_at IS NULL OR next_attempt_at<=?) ORDER BY created_at,id LIMIT 50`,
      )
      .all(nowIso());
    for (const event of events) {
      const target = brokerTarget(app, kafkaEventEnvironment(app, event));
      if (!target) continue;
      const attempts = event.attempts + 1;
      try {
        const result = await handle(app, KafkaRestBroker.for(app, target), SchemaRegistry.for(app, target), event);
        app.db.run(
          "UPDATE integration_event SET state='delivered',result_json=?,attempts=?,next_attempt_at=NULL,updated_at=? WHERE id=?",
          [JSON.stringify({ simulated: false, broker: target.url, ...result }), attempts, nowIso(), event.id],
        );
        delivered++;
      } catch (error) {
        app.db.run(
          "UPDATE integration_event SET state='retrying',result_json=?,attempts=?,next_attempt_at=?,updated_at=? WHERE id=?",
          [
            JSON.stringify({ simulated: false, broker: target.url, error: (error as Error).message }),
            attempts,
            retryAt(attempts),
            nowIso(),
            event.id,
          ],
        );
      }
    }
  }
  return delivered;
}
