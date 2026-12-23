/**
 * The Kafka REST proxy's shared rules (kafka-rest-proxy): what a topic's API is called, what its
 * contract is, and whether a topic can have one. Shared because the control plane generates the API
 * from them and the portal explains a refusal with the same sentences before anybody clicks.
 *
 * Two APIs make the proxy, both ordinary resources:
 *
 *  - **the shared Kafka proxy** — owned by the platform application, one per estate, published in
 *    every environment that has topics to proxy. Its backend is the Confluent REST Proxy and its
 *    `kafkaProduce` unit writes the v3 produce call. It requires a subscription key like any API.
 *  - **a topic's API** — owned by the topic's application, generated from the topic's JSON schema,
 *    validated against it at the gateway. Its backend is the shared proxy's address; it presents the
 *    topic's client certificate and the platform's subscription key to it. Consumers subscribe to it
 *    like to any API.
 */

import { SchemaCompiler, SchemaUnsupported } from "./jsonschema.ts";

/** The application that owns what every application shares. Created by migration 16, no members. */
export const PLATFORM_APPLICATION_ID = "platform";

/** `resource.platform_role` of the shared proxy. */
export const KAFKA_PROXY_ROLE = "kafka-proxy";

/** The shared proxy's resource name, under the platform application. */
export const KAFKA_PROXY_NAME = "kafka-rest-proxy";

/**
 * The reference a topic's API presents its backend key through: the platform application's own
 * subscription key to the shared proxy, in the same environment, resolved by the configuration
 * build. It is not a credential anybody can name — see `isPlatformRef`.
 */
export const PLATFORM_KAFKA_KEY_REF = "platform:kafka-proxy";

/**
 * How a topic's API authenticates to the shared proxy: the platform's own subscription key, in the
 * header the shared proxy's `auth.subscriptionKey` reads.
 */
export const TOPIC_BACKEND_AUTH = {
  type: "api-key",
  credentialRef: PLATFORM_KAFKA_KEY_REF,
  in: "header",
  name: "X-Api-Key",
} as const;

/**
 * How a consumer authenticates to a topic's API: its subscription key in `X-Api-Key`, with its other
 * credentials forwarded. A topic whose writers authenticate with OAuth needs the consumer's bearer
 * token at the shared proxy, which decides (kafka-rest-proxy, "The shared proxy produces only for a
 * topic's writers"); a subscription key that does not forward strips `Authorization` on the way. The
 * consumer's own key does not travel: `backendAuth` writes the platform's into the same header.
 */
export const TOPIC_SUBSCRIPTION_KEY = { in: "header", name: "X-Api-Key", forwardCredentials: true } as const;

/**
 * The units the platform sets on an API it generates, or nothing for an ordinary one. They are the
 * highest level of the policy (`policy-resolve.ts`): no global rule and no owner's value replaces one.
 *
 *  - a topic's API reads the consumer's key and presents the platform's to the shared proxy;
 *  - the shared proxy reads that key, from the header every topic's API writes it to. An environment
 *    whose own key rule names another header would otherwise cut every topic off from it.
 */
export function platformUnitsFor(row: { kafka_topic?: string | null; platform_role?: string | null }): Record<string, unknown> | undefined {
  if (row.kafka_topic) {
    return { "auth.subscriptionKey": { ...TOPIC_SUBSCRIPTION_KEY }, backendAuth: { ...TOPIC_BACKEND_AUTH } };
  }
  if (row.platform_role === KAFKA_PROXY_ROLE) {
    return { "auth.subscriptionKey": { in: TOPIC_BACKEND_AUTH.in, name: TOPIC_BACKEND_AUTH.name } };
  }
  return undefined;
}
/** A reference only the platform may write into a policy. */
export function isPlatformRef(ref: unknown): boolean {
  return typeof ref === "string" && ref.startsWith("platform:");
}

export const TOPIC_SCHEMA_TYPES = ["json", "avro", "protobuf"] as const;
export type TopicSchemaType = (typeof TOPIC_SCHEMA_TYPES)[number];

/** The largest schema a topic may carry. It becomes a request body schema on every gateway. */
export const MAX_TOPIC_SCHEMA_BYTES = 256 * 1024;

/**
 * The resource name of a topic's API: `kafka-` and the topic, lower-cased, anything outside
 * `[a-z0-9]` folded to a hyphen. Resource names are at most 61 characters and topic names up to
 * 101, so a long one is cut and given a short hash of the whole name, keeping two long topics that
 * share a prefix apart.
 */
export function topicApiName(topic: string): string {
  const slug = topic
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  const name = `kafka-${slug || "topic"}`;
  if (name.length <= 61) return name;
  return `${name.slice(0, 54).replace(/-+$/, "")}-${shortHash(topic)}`;
}

function shortHash(value: string): string {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36).padStart(6, "0").slice(0, 6);
}

/** The path a topic's API — and the shared proxy — take a record on. */
export function topicPath(topic: string): string {
  return `/topics/${topic}`;
}

/**
 * Where every topic's API is published: outside the domain paths, under one prefix only the
 * platform publishes to, so a producer can tell a Kafka proxy from an API by its address alone.
 */
export const KAFKA_PROXY_PATH_PREFIX = "/kafka-proxy";

/**
 * A topic's API's base path: `/kafka-proxy/<application>/v1/<code>`, so a record is posted to
 * `…/<code>/topics/<topic>` (kafka-rest-proxy, "A topic's owner creates its API"). The application
 * is its name folded to `[a-z0-9-]`; the code is the predecessor portal's (`topicUrlCode`), so one
 * topic has the same address in both: the topic's own trailing `-<hash>` when it ends in one, which
 * keeps the address traceable to the topic, and otherwise a six-digit code derived from the name.
 */
export function topicApiBasePath(applicationName: string, topic: string): string {
  const application =
    applicationName
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "") || "application";
  return `${KAFKA_PROXY_PATH_PREFIX}/${application}/v1/${topicUrlCode(topic)}`;
}

/**
 * The tail segment of a topic's API's address. The text after the topic's last hyphen is accepted
 * only when it looks like a pure hash — 4 to 12 letters or digits — which a convention-built name's
 * body (underscores between its parts) never does.
 */
export function topicUrlCode(topic: string): string {
  const dash = topic.lastIndexOf("-");
  if (dash !== -1) {
    const tail = topic.slice(dash + 1);
    if (/^[a-z0-9]{4,12}$/i.test(tail)) return tail;
  }
  let hash = 0;
  for (let i = 0; i < topic.length; i++) hash = (Math.imul(hash, 31) + topic.charCodeAt(i)) >>> 0;
  return (hash % 1_000_000).toString().padStart(6, "0");
}

/** Whether a base path is in the platform's Kafka proxy space. */
export function isKafkaProxyPath(basePath: string): boolean {
  return basePath === KAFKA_PROXY_PATH_PREFIX || basePath.startsWith(`${KAFKA_PROXY_PATH_PREFIX}/`);
}

/** The title a topic's API is listed under, here and in the predecessor portal. */
export function topicApiTitle(topic: string): string {
  return `(Kafka Proxy) ${topic}`;
}

/** What the Confluent REST Proxy answers a produce with, as the contract states it to consumers. */
const PRODUCE_RESPONSE = {
  type: "object",
  properties: {
    topic_name: { type: "string" },
    partition_id: { type: "integer" },
    offset: { type: "integer" },
    timestamp: { type: "string" },
  },
};

/** The most records one batch carries, as the predecessor portal's proxies declare it. */
export const KAFKA_BATCH_MAX_ITEMS = 500;

/** A batch produce answers one result per record, in order; each carries its own `error_code`. */
const BATCH_RESPONSE = {
  type: "array",
  items: {
    type: "object",
    properties: { ...PRODUCE_RESPONSE.properties, error_code: { type: "integer" }, message: { type: "string" } },
  },
};

/**
 * The OpenAPI document of a topic's API: two operations, as the predecessor portal's proxies carry
 * them — `POST /topics/<topic>`, whose request body is the topic's JSON schema, and
 * `POST /topics/<topic>/batch`, an array of 1–500 of them, one record each — so the gateway refuses
 * a record the topic would not accept, before it reaches Kafka.
 *
 * A JSON Schema's own `$defs` (or draft-07 `definitions`) are moved to `components.schemas` and
 * every `$ref` into them rewritten, because inside an OpenAPI document a `#/…` pointer resolves
 * against the document, not against the schema it was written in. `$schema` and `$id` are dropped:
 * they describe the schema file, and OpenAPI has no place for them.
 */
export function topicApiDefinition(topic: string, schema: Record<string, unknown>, description?: string) {
  const { body, components } = hoistDefinitions(schema);
  return {
    openapi: "3.1.0",
    info: {
      title: topicApiTitle(topic),
      version: "v1",
      description:
        description?.trim() ||
        `HTTP proxy that produces JSON messages to the Kafka topic \`${topic}\`. POST one message as JSON matching the topic schema, or POST a JSON array of such messages to \`/batch\` (up to ${KAFKA_BATCH_MAX_ITEMS} per request, one Kafka record each).`,
    },
    paths: {
      [topicPath(topic)]: {
        post: {
          operationId: "produceKafkaMessage",
          summary: `Produce a JSON message to ${topic}`,
          description: `Produce a JSON message to ${topic}`,
          requestBody: { required: true, content: { "application/json": { schema: body } } },
          responses: {
            "200": {
              description: "The record was written to the topic.",
              content: { "application/json": { schema: PRODUCE_RESPONSE } },
            },
          },
        },
      },
      [`${topicPath(topic)}/batch`]: {
        post: {
          operationId: "produceKafkaMessages",
          summary: `Produce a batch of JSON messages to ${topic}`,
          description:
            "Each array element is produced as one Kafka record, in array order. The response lists one result (offset or error) per record — a 200 can still carry failed records.",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: { type: "array", minItems: 1, maxItems: KAFKA_BATCH_MAX_ITEMS, items: body },
              },
            },
          },
          responses: {
            "200": {
              description: "Batch accepted; one result per record.",
              content: { "application/json": { schema: BATCH_RESPONSE } },
            },
          },
        },
      },
    },
    ...(Object.keys(components).length > 0 ? { components: { schemas: components } } : {}),
  };
}

/**
 * The shared proxy's own contract: any JSON body to any topic. It validates nothing itself — each
 * topic's API has already checked the record against that topic's schema — and `kafkaProduce` needs
 * the `{topic}` path parameter to know where to write.
 */
export function sharedProxyDefinition() {
  return {
    openapi: "3.1.0",
    info: {
      title: "Kafka REST proxy",
      version: "v1",
      description:
        "The platform's own proxy to the Kafka REST Proxy. Called by each topic's API, with the platform's key; not for consumers.",
    },
    paths: {
      "/topics/{topic}": {
        post: {
          operationId: "produce",
          summary: "Produce one record to a topic",
          parameters: [{ name: "topic", in: "path", required: true, schema: { type: "string" } }],
          requestBody: { required: true, content: { "application/json": { schema: {} } } },
          responses: {
            "200": {
              description: "The record was written.",
              content: { "application/json": { schema: PRODUCE_RESPONSE } },
            },
          },
        },
      },
      // The gateway turns the array into a streamed produce and the REST Proxy's one line per
      // record back into one array (kafka-rest-proxy, "A batch is one record per element").
      "/topics/{topic}/batch": {
        post: {
          operationId: "produceBatch",
          summary: "Produce one record per array element to a topic",
          parameters: [{ name: "topic", in: "path", required: true, schema: { type: "string" } }],
          requestBody: {
            required: true,
            content: { "application/json": { schema: { type: "array", minItems: 1, maxItems: KAFKA_BATCH_MAX_ITEMS } } },
          },
          responses: {
            "200": {
              description: "One result per record.",
              content: { "application/json": { schema: BATCH_RESPONSE } },
            },
          },
        },
      },
    },
  };
}

function hoistDefinitions(schema: Record<string, unknown>): {
  body: Record<string, unknown>;
  components: Record<string, unknown>;
} {
  const { $schema: _schema, $id: _id, $defs, definitions, ...body } = schema as Record<string, unknown> & {
    $defs?: Record<string, unknown>;
    definitions?: Record<string, unknown>;
  };
  const components: Record<string, unknown> = { ...(definitions ?? {}), ...($defs ?? {}) };
  const rewrite = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(rewrite);
    if (!node || typeof node !== "object") return node;
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(node)) {
      if (key === "$ref" && typeof value === "string") {
        out[key] = value.replace(/^#\/(\$defs|definitions)\//, "#/components/schemas/");
      } else {
        out[key] = rewrite(value);
      }
    }
    return out;
  };
  const hoisted: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(components)) hoisted[name] = rewrite(value);
  return { body: rewrite(body) as Record<string, unknown>, components: hoisted };
}

/**
 * Why a topic's JSON schema cannot be its API's request body, or `null` when it can.
 *
 * Compiled the way the gateway will compile it, so a schema the gateway could not enforce is
 * refused on the topic, where its author is, rather than accepted and then reported as
 * `unsupported-schema` on an API nobody validates — the one outcome a producer relying on the
 * schema must not get silently.
 */
export function topicSchemaError(topic: string, schema: unknown): string | null {
  if (!schema || typeof schema !== "object" || Array.isArray(schema))
    return "schema: expected a JSON Schema object";
  const definition = topicApiDefinition(topic, schema as Record<string, unknown>);
  const body = definition.paths[topicPath(topic)]!.post.requestBody.content["application/json"].schema;
  try {
    new SchemaCompiler({ dialect: "2020-12", components: definition }).hoist(body, "schema");
    return null;
  } catch (error) {
    return error instanceof SchemaUnsupported
      ? `schema: ${error.message}`
      : `schema: ${(error as Error).message || "is not a JSON Schema the gateway can enforce"}`;
  }
}

export interface TopicFacts {
  state: string;
  schemaType: string | null;
  schema: unknown;
  certificateId: string | null;
  /** Whether that certificate is still usable here. `null` when there is none. */
  certificateValid: boolean | null;
}

/**
 * Why a topic cannot have an API yet, in the order somebody would fix them — or nothing. The
 * control plane refuses with the first; the portal lists all of them beside the disabled button.
 */
export function topicApiBlockers(topic: TopicFacts): string[] {
  const out: string[] = [];
  if (topic.state !== "ready") out.push("The topic is still being created.");
  if (topic.schemaType !== "json") {
    out.push(
      topic.schemaType
        ? `Only a JSON topic can be produced to over HTTP; this one is ${topic.schemaType.toUpperCase()}.`
        : "The topic has no schema. Set its JSON schema first.",
    );
  } else if (!topic.schema || typeof topic.schema !== "object") {
    out.push("The topic is JSON but has no schema. Set its JSON schema first.");
  }
  if (!topic.certificateId) out.push("The topic has no client certificate. Choose the one its records are produced with.");
  else if (topic.certificateValid === false) out.push("The topic's client certificate has expired or is gone. Choose another.");
  return out;
}
