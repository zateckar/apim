import type { TopicObservation } from "../../shared/integrations.ts";
import { digestOf } from "../../shared/canonical.ts";
import { aclBindingsFor, brokerTarget, BrokerError, CLAIM, KafkaRestBroker, registrySchemaOf, SchemaRegistry, subjectOf } from "./kafka-broker.ts";
import type { App } from "./router.ts";

interface Intent {
  id: string;
  name: string;
  application_id: string;
  environment: string;
  partitions: number;
  schema_json: string | null;
  schema_type: string | null;
  schema_text: string | null;
  compatibility: string | null;
}
interface Observation {
  digest: string;
  value: TopicObservation;
}
const recent = new WeakMap<App, Map<string, Observation>>();

function desired(app: App, id: string) {
  const topic = app.db.query<Intent,[string,number]>(`SELECT id,name,application_id,environment,partitions,
    schema_json,schema_type,schema_text,compatibility FROM kafka_topic WHERE id=? AND state='ready' AND broker_claim=?`)
    .get(id, CLAIM.ours);
  if (!topic) return null;
  const target = brokerTarget(app,topic.environment);
  if (!target) return null;
  const grants = app.db.query<{ principal: string; operation: string },[string]>(`SELECT principal,operation
    FROM kafka_access WHERE topic_id=? AND state='active' AND principal IS NOT NULL ORDER BY id`).all(id)
    .flatMap(g => aclBindingsFor({ ...g, topic: topic.name, group_id: null }))
    .map(g => JSON.stringify([g.principal,g.operation]));
  return { topic, target, grants, digest: digestOf({ topic,target,grants }) };
}

export function observation(app: App, id: string) {
  const saved = recent.get(app)?.get(id);
  return saved && desired(app,id)?.digest === saved.digest ? saved.value : null;
}

function schemaText(type: string, text: string) {
  if (type === "PROTOBUF") return text.trim();
  try { return digestOf(JSON.parse(text)); } catch { return text; }
}

export async function inspectTopic(app: App, id: string) {
  const before = desired(app,id);
  if (!before) return;
  const { topic,target,grants,digest } = before;
  const schema = registrySchemaOf(topic);
  const value: TopicObservation = { at: new Date().toISOString(), existence: "unknown", partitions: null,
    missingGrants: null, extraGrants: null, schema: target.registryUrl && schema ? "unknown" : "unconfigured" };
  try {
    const actual = await KafkaRestBroker.for(app,target).observeTopic(topic.name);
    value.existence = "present";
    value.partitions = actual.partitions;
    if (actual.grants) {
      const expected = new Set(grants);
      const found = new Set(actual.grants);
      value.missingGrants = [...expected].filter(g => !found.has(g)).length;
      value.extraGrants = [...found].filter(g => !expected.has(g)).length;
    }
  } catch (error) {
    if (error instanceof BrokerError && error.status === 404 && error.code === 40403) value.existence = "missing";
  }
  if (target.registryUrl && schema) {
    try {
      const current = await SchemaRegistry.for(app,target)!.latest(subjectOf(topic.name));
      value.schema = current.schemaType === schema.schemaType &&
        schemaText(current.schemaType,current.schema) === schemaText(schema.schemaType,schema.schema) ? "matches" : "different";
    } catch { /* Missing evidence stays unknown, including an unavailable registry. */ }
  }
  if (desired(app,id)?.digest !== digest) return;
  let cache = recent.get(app);
  if (!cache) recent.set(app,cache = new Map());
  cache.delete(id);
  cache.set(id,{ digest,value });
  if (cache.size > 10000) cache.delete(cache.keys().next().value!);
}

export function startTopicObserver(app: App) {
  let after = "";
  let pending: Promise<void> | null = null;
  async function scan() {
    const batch = app.db.query<{id: string}, [number,string]>(`SELECT id FROM kafka_topic WHERE state='ready'
      AND broker_claim=? AND id>? ORDER BY id LIMIT 5`).all(CLAIM.ours,after);
    after = batch.length < 5 ? "" : batch.at(-1)!.id;
    await Promise.allSettled(batch.map(t => inspectTopic(app,t.id)));
  }
  const timer = setInterval(() => {
    if (!pending) pending = scan().catch(() => console.error("Could not inspect topics")).finally(() => { pending = null; });
  }, 30000);
  return async () => { clearInterval(timer); await pending; };
}
