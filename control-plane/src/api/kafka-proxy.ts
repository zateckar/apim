import {
  admin,
  owner,
  Router,
  readJson,
  json,
  badRequest,
  conflict,
  notFound,
  READ,
  type Ctx,
  type SessionCtx,
} from "../router.ts";
import { getResource } from "./common.ts";
import { can } from "../auth.ts";
import type { KafkaProduceUnit } from "../../../shared/policy.ts";
import {
  configureResource,
  currentSnapshot,
  promoteResource,
  publishResource,
} from "../operations.ts";
import {
  parseSchema,
  platformKafkaKey,
  sharedProxy,
  sharedProxyUrls,
  topicApiBinding,
  topicApiOf,
  topicFacts,
  type TopicRow,
} from "../kafka-proxy.ts";
import {
  KAFKA_PROXY_NAME,
  KAFKA_PROXY_ROLE,
  PLATFORM_APPLICATION_ID,
  sharedProxyDefinition,
  topicApiBasePath,
  topicApiBlockers,
  topicApiDefinition,
  topicApiName,
} from "../../../shared/kafka-proxy.ts";

/**
 * The Kafka REST proxy's endpoints (kafka-rest-proxy). Nothing here writes a release: each one
 * turns a request about a topic or the shared proxy into a publish, configure or promote of an
 * ordinary resource, through the functions `POST /api/publish` and its siblings use.
 */

/** The shared proxy's classification: the portal's own infrastructure. */
const SHARED_DOMAIN = { domain: "IT", subdomain: "Operation" } as const;

/** The same rule `kafkaProduce.clusterId` is validated with, so the form cannot pass one the unit refuses. */
const CLUSTER_ID = /^[A-Za-z0-9._-]{1,255}$/;

interface SharedInput {
  environment?: string;
  backendUrl?: string;
  clusterId?: string;
  certificateId?: string | null;
  /** The stage's identity provider, where a topic's OAuth writers' tokens are checked; empty for none. */
  oauthIssuerRef?: string | null;
}

/**
 * Where a stage is along Kafka's stages, not the API chain: the shared proxy and every topic's API
 * exist only where a cluster does, so both start in Kafka's first stage — TEST — and are promoted
 * to the next (kafka-rest-proxy, "Kafka's stages bound the proxy").
 */
function chainIndex(ctx: Ctx, environment: string | undefined): number {
  const chain = ctx.app.config.kafka.environments;
  const index = environment ? chain.indexOf(environment) : -1;
  if (index < 0) throw badRequest("environment: Kafka has " + chain.map((e) => e.toUpperCase()).join(" and ") + " only");
  return index;
}

export function registerKafkaProxyRoutes(router: Router) {
  /**
   * Everything the Kafka REST proxy screen draws: the shared proxy per stage, and every topic with
   * whether it has an API and, when it cannot have one, why. Readable by everybody — the one
   * authorization rule — with the shared proxy's far end redacted for anybody but an administrator,
   * as a backend address is on any API's workspace.
   */
  router.add("GET", "/api/kafka/proxy", READ, (ctx) => {
    const user = ctx.user;
    const db = ctx.app.db;
    const shared = sharedProxy(db);
    const environments = ctx.app.config.kafka.environments.map((environment) => {
      const snapshot = shared ? currentSnapshot(ctx, shared.id, environment) : null;
      const operation = shared
        ? db
            .query<{ id: string; state: string; error: string | null }, [string, string]>(
              "SELECT id, state, error FROM operation WHERE resource_id = ? AND environment = ? AND state <> 'superseded' ORDER BY rowid DESC LIMIT 1",
            )
            .get(shared.id, environment)
        : null;
      const pool = (snapshot?.backend as { pool?: Array<{ url: string }> } | undefined)?.pool ?? [];
      const produce = snapshot?.policy?.kafkaProduce as KafkaProduceUnit | undefined;
      return {
        environment,
        published: Boolean(snapshot),
        urls: sharedProxyUrls(db, environment),
        operation: operation ?? null,
        keyReady: platformKafkaKey(db, ctx.app.kek, environment) !== null,
        ...(user.isAdmin
          ? {
              backendUrl: pool[0]?.url ?? null,
              clusterId: produce?.clusterId ?? null,
              certificateId: (snapshot?.backend as { clientCertRef?: string } | undefined)?.clientCertRef ?? null,
              oauthIssuerRef: produce?.oauth?.issuerRef ?? null,
            }
          : {}),
      };
    });
    const topics = db
      .query<TopicRow & { application_name: string | null; certificate_name: string | null }, []>(
        `SELECT t.*, a.name AS application_name, c.name AS certificate_name
           FROM kafka_topic t
           LEFT JOIN application a ON a.id = t.application_id
           LEFT JOIN certificate c ON c.id = t.certificate_id
          WHERE t.state <> 'deleted'
          ORDER BY t.name, t.environment`,
      )
      .all()
      // As Kafka Topics lists them: a row in a stage with no cluster is not a topic anybody can use.
      .filter((topic) => ctx.app.config.kafka.environments.includes(topic.environment))
      .map((topic) => {
        const api = topicApiOf(db, topic);
        const inStage = api ? currentSnapshot(ctx, api.id, topic.environment) !== null : false;
        return {
          id: topic.id,
          name: topic.name,
          environment: topic.environment,
          applicationId: topic.application_id,
          applicationName: topic.application_name ?? topic.application_id,
          schemaType: topic.schema_type,
          certificateId: topic.certificate_id,
          certificateName: topic.certificate_name,
          // What the list draws: the API's title and version, and where it was given an address.
          apiVersion: api?.api_version ?? null,
          canEdit: can(user, topic.application_id),
          apiResourceId: api?.id ?? null,
          published: inStage,
          blockers: topicApiBlockers(topicFacts(db, topic)),
        };
      });
    return json({
      sharedResourceId: shared?.id ?? null,
      environments,
      topics,
      // What the form offers for a stage's OAuth writers: the administrator's registered issuers.
      ...(user.isAdmin ? { issuers: Object.keys(ctx.app.config.integrations.issuers ?? {}).sort() } : {}),
    });
  });

  /**
   * An administrator puts the shared proxy in a stage, or points it somewhere else there. The first
   * call in the chain's first stage publishes it; in a later stage it promotes it; in a stage it is
   * already in it reconfigures it. One address for one decision — "the shared proxy in TEST talks to
   * this cluster" — rather than three the administrator has to choose between.
   */
  router.add("POST", "/api/kafka/proxy/shared", admin("set up the shared Kafka proxy"), async (ctx) => {
    const body = await readJson<SharedInput>(ctx);
    const index = chainIndex(ctx, body.environment);
    const environment = body.environment!;
    if (typeof body.backendUrl !== "string" || !body.backendUrl.trim())
      throw badRequest("backendUrl: the Kafka REST Proxy's address, for example https://kafka-rest.example:8082");
    if (typeof body.clusterId !== "string" || !CLUSTER_ID.test(body.clusterId))
      throw badRequest("clusterId: the Kafka cluster id, 1–255 letters, digits, dots, underscores or hyphens");
    const backendUrl = body.backendUrl.trim();
    // A topic's OAuth writers send a bearer token the shared proxy checks against this stage's issuer
    // (kafka-rest-proxy, "The shared proxy produces only for a topic's writers"). One the integrations
    // file does not register is refused here rather than left to fail as an unresolved reference.
    const oauthIssuerRef = typeof body.oauthIssuerRef === "string" && body.oauthIssuerRef ? body.oauthIssuerRef : null;
    if (oauthIssuerRef && !ctx.app.config.integrations.issuers?.[oauthIssuerRef])
      throw badRequest(`oauthIssuerRef: ${oauthIssuerRef} is not an issuer in the integrations file`);
    const produce = {
      kafkaProduce: { clusterId: body.clusterId, ...(oauthIssuerRef ? { oauth: { issuerRef: oauthIssuerRef } } : {}) },
    };
    // The super user's certificate (kafka-rest-proxy, "The REST Proxy is behind an mTLS front"): a
    // platform certificate in this stage, presented by the shared proxy and by the control plane.
    // Required over HTTPS, where the front is; a plain-HTTP proxy is a lab or the local stack.
    const certificateId = typeof body.certificateId === "string" && body.certificateId ? body.certificateId : null;
    if (backendUrl.startsWith("https:") && !certificateId)
      throw badRequest(
        "certificateId: the Kafka REST Proxy is behind an mTLS front; choose the platform's super-user certificate",
      );
    const identity = certificateId ? { clientCertRef: certificateId } : { clientCertRef: null };

    const shared = sharedProxy(ctx.app.db);
    if (!shared) {
      if (index !== 0)
        throw conflict(
          `The shared Kafka proxy starts in ${ctx.app.config.kafka.environments[0]!.toUpperCase()}; set it up there first.`,
        );
      return publishResource(
        ctx,
        {
          applicationId: PLATFORM_APPLICATION_ID,
          name: KAFKA_PROXY_NAME,
          kind: "rest",
          apiVersion: "v1",
          description:
            "The portal's proxy to the Kafka REST Proxy. Every Kafka topic's API calls it; nobody else subscribes to it.",
          spec: sharedProxyDefinition(),
          backendUrl,
          ...(certificateId ? { clientCertRef: certificateId } : {}),
          policy: produce,
          ...SHARED_DOMAIN,
        },
        { columns: { platform_role: KAFKA_PROXY_ROLE, visibility: "unlisted" }, environment },
      );
    }
    const row = getResource(ctx, shared.id);
    const here = currentSnapshot(ctx, row.id, environment);
    if (here) {
      // Its other units — a rate limit an administrator added on the workspace — are kept.
      // The contract is sent too, so a proxy published before a contract change (the batch endpoint,
      // §K10) takes the current one here. `storeRevision` answers the same digest as "unchanged" without
      // writing a revision, so this is idempotent: a second call over an up-to-date proxy changes nothing.
      return configureResource(
        ctx,
        row,
        {
          environment,
          backendUrl,
          ...identity,
          policy: { ...here.policy, ...produce },
          spec: sharedProxyDefinition(),
        },
        { generated: true },
      );
    }
    // The stage before the first is none of Kafka's: the API chain has DEV there, which holds no release of it.
    if (index === 0)
      throw conflict(
        `The shared Kafka proxy exists but has no release in ${environment.toUpperCase()}, the first stage. Restore that release first.`,
      );
    const previous = currentSnapshot(ctx, row.id, ctx.app.config.kafka.environments[index - 1]!);
    return promoteResource(ctx, row, {
      environment,
      backendUrl,
      ...identity,
      policy: { ...previous?.policy, ...produce },
    });
  });

  /**
   * A topic's owner gives it an API in the topic's stage — or carries the one it has there.
   *
   * With no API yet this publishes one generated from this stage's topic, in that stage — TEST or
   * PROD, never the API chain's DEV, because the API is only as real as the topic it produces to.
   * With the API in the stage before, it promotes that API, bound to this stage's shared proxy and
   * this topic's certificate. Refused, with the first reason, while the topic cannot have one
   * (`topicApiBlockers`).
   */
  function proxyTopicOr404(ctx: Ctx, id: string): TopicRow {
    const topic = ctx.app.db
      .query<TopicRow, [string]>("SELECT * FROM kafka_topic WHERE id = ? AND state <> 'deleted'")
      .get(id);
    if (!topic) throw notFound("topic not found");
    return topic;
  }

  router.add(
    "POST",
    "/api/kafka/topics/:id/proxy",
    owner("create this topic's API", (ctx: SessionCtx) => proxyTopicOr404(ctx, ctx.params.id!).application_id),
    async (ctx) => {
    const topic = proxyTopicOr404(ctx, ctx.params.id!);
    const blockers = topicApiBlockers(topicFacts(ctx.app.db, topic));
    if (blockers.length > 0) throw conflict(blockers[0]!);

    // Each stage's HTTP proxy is created from that stage's topic, as the predecessor portal's are
    // (kafka-rest-proxy, "A topic's owner creates its API"): PROD needs no TEST proxy first. When the
    // API is already in the stage before, it is carried here — one API, with its policies and
    // subscriptions' product, bound to this stage's shared proxy and topic certificate — rather than
    // a second one with the same name.
    const existing = topicApiOf(ctx.app.db, topic);
    const index = chainIndex(ctx, topic.environment);
    if (existing) {
      if (currentSnapshot(ctx, existing.id, topic.environment))
        throw conflict(`${topic.name} already has an HTTP proxy in ${topic.environment.toUpperCase()}.`);
      const before = index > 0 ? ctx.app.config.kafka.environments[index - 1]! : null;
      if (before && currentSnapshot(ctx, existing.id, before))
        return promoteResource(ctx, getResource(ctx, existing.id), { environment: topic.environment });
      // Created in a later stage first: the chain only carries an API forward, so this stage's
      // proxy cannot be made from it.
      throw conflict(
        `${topic.name}'s HTTP proxy was created in a later stage first, and an API is only carried ` +
          `forward along the stages: it cannot also be created in ${topic.environment.toUpperCase()}.`,
      );
    }
    const row = { application_id: topic.application_id, kafka_topic: topic.name };
    const binding = topicApiBinding(ctx.app.db, row, topic.environment);
    const application = ctx.app.db
      .query<{ name: string }, [string]>("SELECT name FROM application WHERE id = ?")
      .get(topic.application_id);
    return publishResource(
      ctx,
      {
        applicationId: topic.application_id,
        name: topicApiName(topic.name),
        kind: "rest",
        apiVersion: "v1",
        description: topic.description || `Produce records to the Kafka topic ${topic.name}.`,
        spec: topicApiDefinition(topic.name, parseSchema(topic.schema_json)!, topic.description),
        ...binding,
        // Under the platform's Kafka proxy space rather than the domain's: a record is posted to
        // /kafka-proxy/<application>/v1/<id>/topics/<topic>.
        basePath: topicApiBasePath(application?.name ?? topic.application_id, topic.name),
        domain: topic.domain ?? undefined,
        subdomain: topic.subdomain,
      },
      { columns: { kafka_topic: topic.name }, environment: topic.environment },
    );
    },
  );
}
