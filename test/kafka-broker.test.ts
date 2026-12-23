import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { inspectTopic, observation } from "../control-plane/src/topic-observer.ts";
import { runDueJobs } from "../control-plane/src/jobs.ts";
import { aclBindingsFor, runKafkaBroker } from "../control-plane/src/kafka-broker.ts";
import { forgetKafkaCapacity } from "../control-plane/src/kafka-capacity.ts";
import { makeCp, type TestCp } from "./helpers.ts";

/**
 * The real broker behind the Kafka outbox (kafka-workspace, "The broker is real where a stage names
 * one"; integrations-and-mocks): a stage whose `KAFKA_REST_URL_<ENV>` is set has its topics, sizes
 * and ACLs written through that Confluent REST Proxy, its playground goes to the broker over the
 * Kafka protocol, and a stage without one stays simulated.
 *
 * The far end here is a small in-process REST Proxy that keeps what it was told — topics, configs,
 * ACL bindings — so a test can say what the broker would hold. The real one (the lab's,
 * `scripts/kafka-lab.sh`) was checked by hand against the same calls; the wire shapes below are the
 * ones it answered.
 */

interface Acl {
  resource_type: string;
  resource_name: string;
  principal: string;
  operation: string;
}

class FakeRestProxy {
  readonly cluster = "lab-cluster";
  topics = new Map<string, { partitions: number; replication: number; configs: Record<string, string> }>();
  acls: Acl[] = [];
  failAcls = false;
  /** The next create makes its topic and then answers 500: the answer is lost, the create is not. */
  loseNextCreate = false;
  failDiscovery = false;
  failDelete = false;
  onCreated?: () => Promise<void>;
  /** Brokers whose log directories cannot be read: every config lookup is a 404. */
  logDirsMissing = false;
  calls: string[] = [];
  /** The brokers the cluster lists, each keeping its logs in one directory. */
  brokers: Array<{ broker_id: number; host: string }> = [{ broker_id: 1, host: "kafka-1" }];
  private server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req) => this.fetch(req) });
  get url() {
    return `http://127.0.0.1:${this.server.port}`;
  }
  stop() {
    this.server.stop(true);
  }

  private async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const path = decodeURIComponent(url.pathname);
    this.calls.push(`${req.method} ${path}`);
    const body = req.method === "GET" || req.method === "DELETE" ? null : await req.json().catch(() => null);
    const base = `/v3/clusters/${this.cluster}`;
    if (path === "/v3/clusters") return Response.json({ data: [{ cluster_id: this.cluster }] });
    if (this.failDiscovery && path === `${base}/brokers`) return new Response("offline", { status: 503 });
    if (path === `${base}/brokers`) return Response.json({ data: this.brokers });
    if (this.logDirsMissing && /\/brokers\/\d+\/configs\//.test(path))
      return Response.json({ error_code: 40403, message: "no such config" }, { status: 404 });
    if (/^.*\/brokers\/\d+\/configs\/log\.dirs$/.test(path)) return Response.json({ name: "log.dirs", value: "/var/lib/kafka/data" });
    if (path === `${base}/topics` && req.method === "POST") {
      if (this.topics.has(body.topic_name))
        return Response.json({ error_code: 40002, message: `Topic '${body.topic_name}' already exists.` }, { status: 400 });
      const configs = Object.fromEntries((body.configs ?? []).map((c: { name: string; value: string }) => [c.name, c.value]));
      this.topics.set(body.topic_name, { partitions: body.partitions_count, replication: body.replication_factor, configs });
      await this.onCreated?.();
      if (this.loseNextCreate) {
        this.loseNextCreate = false;
        return Response.json({ error_code: 500, message: "connection reset after the topic was made" }, { status: 500 });
      }
      return Response.json({ topic_name: body.topic_name }, { status: 201 });
    }
    if (path === `${base}/topics`)
      return Response.json({
        data: [...this.topics].map(([topic_name, t]) => ({
          topic_name,
          partitions_count: t.partitions,
          replication_factor: t.replication,
          is_internal: topic_name.startsWith("__"),
        })),
      });
    const config = new RegExp(`^${base}/topics/([^/]+)/configs/([^/]+)$`).exec(path);
    if (config && req.method === "GET") {
      const t = this.topics.get(config[1]!);
      if (!t) return Response.json({ error_code: 40403, message: "This server does not host this topic-partition." }, { status: 404 });
      const defaults: Record<string, string> = { "retention.bytes": "-1", "segment.bytes": "1073741824" };
      return Response.json({ name: config[2], value: t.configs[config[2]!] ?? defaults[config[2]!] ?? null });
    }
    const topic = new RegExp(`^${base}/topics/([^/]+)(/configs:alter)?$`).exec(path);
    if (topic) {
      const name = topic[1]!;
      const t = this.topics.get(name);
      if (!t) return Response.json({ error_code: 40403, message: "This server does not host this topic-partition." }, { status: 404 });
      if (req.method === "GET" && !topic[2]) return Response.json({ topic_name: name, partitions_count: t.partitions });
      if (req.method === "PATCH") {
        t.partitions = body.partitions_count;
        return Response.json({ topic_name: name, partitions_count: t.partitions });
      }
      if (req.method === "DELETE") {
        if (this.failDelete) return new Response("offline", { status: 503 });
        this.topics.delete(name);
        return new Response(null, { status: 204 });
      }
      if (topic[2] === "/configs:alter") {
        for (const c of body.data) {
          if (c.operation === "DELETE") delete t.configs[c.name];
          else t.configs[c.name] = c.value;
        }
        return new Response(null, { status: 204 });
      }
    }
    if (path === `${base}/acls`) {
      if (req.method === "GET" && !this.failAcls) return Response.json({data: this.acls.map(a => ({...a, permission:"ALLOW", pattern_type:"LITERAL", host:"*"}))});
      if (this.failAcls) return Response.json({ error_code: 50002, message: "broker unavailable" }, { status: 500 });
      if (req.method === "POST") {
        const acl = { resource_type: body.resource_type, resource_name: body.resource_name, principal: body.principal, operation: body.operation };
        if (!this.acls.some((a) => JSON.stringify(a) === JSON.stringify(acl))) this.acls.push(acl);
        return new Response(null, { status: 201 });
      }
      if (req.method === "DELETE") {
        // A filter field left out matches anything, as the REST Proxy's does — except operation,
        // which the real one refuses to leave unspecified (400); `ANY` is how it says "any".
        const q = url.searchParams;
        if (!q.get("operation")) return Response.json({ error_code: 400, message: "operation cannot be unspecified or UNKNOWN" }, { status: 400 });
        if (q.get("operation") === "ANY") q.delete("operation");
        const matches = (a: Acl) =>
          (["resource_type", "resource_name", "principal", "operation"] as const).every(
            (field) => !q.has(field) || a[field] === q.get(field),
          );
        const removed = this.acls.filter(matches);
        this.acls = this.acls.filter((a) => !matches(a));
        return Response.json({ data: removed });
      }
    }
    return Response.json({ error_code: 404, message: `no ${req.method} ${path}` }, { status: 404 });
  }
}

/**
 * The estate's metrics in ELK, as far as the capacity gate reads them: which host each broker
 * address reports `kafka.partition` metrics as, and `system.filesystem` documents per host, newest
 * first. `null` answers 503, the way an unreachable cluster looks.
 */
class FakeElk {
  readings: Array<{ host: string; mount: string; available?: number; used?: number; total: number; at: string }> | null = [];
  /** `kafka.broker.address` → `host.name`, as the `kafka.partition` documents carry them. */
  addresses: Record<string, string> = {};
  asked: string[] = [];
  /** Runs before each answer: a test changes the world here, while the control plane waits. */
  beforeAnswer: (() => unknown) | null = null;
  /** Each answer is held this long first, the way a slow ELK answers. */
  delayMs = 0;
  private server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req) => this.fetch(req) });
  get url() {
    return `http://127.0.0.1:${this.server.port}`;
  }
  stop() {
    this.server.stop(true);
  }
  private async fetch(req: Request): Promise<Response> {
    this.asked.push(new URL(req.url).pathname);
    if (this.beforeAnswer) await this.beforeAnswer();
    if (this.delayMs) await Bun.sleep(this.delayMs);
    if (!this.readings) return new Response("unavailable", { status: 503 });
    const body = (await req.json()) as {
      aggs?: { brokers?: unknown };
      query: { bool: { filter: Array<{ term?: Record<string, string> }> } };
    };
    if (body.aggs?.brokers)
      return Response.json({
        hits: { hits: [] },
        aggregations: {
          brokers: {
            buckets: Object.entries(this.addresses).map(([key, host]) => ({ key, hosts: { buckets: [{ key: host }] } })),
          },
        },
      });
    const host = body.query.bool.filter.find((f) => f.term)?.term?.["host.name"];
    const hits = this.readings
      .filter((r) => r.host === host)
      .sort((a, b) => b.at.localeCompare(a.at))
      .map((r) => ({
        _source: {
          "@timestamp": r.at,
          system: {
            filesystem: {
              mount_point: r.mount,
              ...(r.available === undefined ? {} : { available: r.available }),
              ...(r.used === undefined ? {} : { used: { bytes: r.used } }),
              total: r.total,
            },
          },
        },
      }));
    return Response.json({ hits: { hits } });
  }
}

/**
 * A Confluent schema registry, as far as the portal drives it: a level per subject, versions that
 * a repeated definition does not add to, and — while `refuse` is set — every new definition
 * incompatible under any level but `NONE`, checked against the level the subject has *now*.
 */
class FakeRegistry {
  onRegistered?: () => Promise<void>;
  failSubjectDelete = false;
  levels = new Map<string, string>();
  subjects = new Map<string, Array<{ schema: string; schemaType: string }>>();
  refuse = false;
  calls: string[] = [];
  private server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req) => this.fetch(req) });
  get url() {
    return `http://127.0.0.1:${this.server.port}`;
  }
  stop() {
    this.server.stop(true);
  }
  private refuses(subject: string, schema: string): boolean {
    const versions = this.subjects.get(subject) ?? [];
    return this.refuse && versions.length > 0 && versions.at(-1)!.schema !== schema && this.levels.get(subject) !== "NONE";
  }
  private async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const path = decodeURIComponent(url.pathname);
    this.calls.push(`${req.method} ${path}`);
    const body = req.method === "GET" || req.method === "DELETE" ? null : await req.json().catch(() => null);
    const missing = (code: number, message: string) => Response.json({ error_code: code, message }, { status: 404 });
    let m = /^\/config\/(.+)$/.exec(path);
    if (m) {
      if (req.method === "PUT") {
        this.levels.set(m[1]!, body.compatibility);
        return Response.json({ compatibility: body.compatibility });
      }
      if (req.method === "DELETE")
        return this.levels.delete(m[1]!) ? Response.json({ compatibilityLevel: "BACKWARD" }) : missing(40408, "Subject not found");
    }
    m = /^\/subjects\/(.+)\/versions$/.exec(path);
    if (m && req.method === "POST") {
      const versions = this.subjects.get(m[1]!) ?? [];
      const same = versions.findIndex((v) => v.schema === body.schema);
      if (same >= 0) return Response.json({ id: same + 1 });
      if (this.refuses(m[1]!, body.schema))
        return Response.json({ error_code: 409, message: "Schema being registered is incompatible with an earlier schema" }, { status: 409 });
      versions.push({ schema: body.schema, schemaType: body.schemaType });
      this.subjects.set(m[1]!, versions);
      await this.onRegistered?.();
      return Response.json({ id: versions.length });
    }
    m = /^\/subjects\/(.+)\/versions\/latest$/.exec(path);
    if (m && req.method === "GET") {
      const versions = this.subjects.get(m[1]!);
      return versions ? Response.json({ subject: m[1], version: versions.length }) : missing(40401, "Subject not found");
    }
    m = /^\/compatibility\/subjects\/(.+)\/versions\/latest$/.exec(path);
    if (m && req.method === "POST") {
      if (!this.subjects.has(m[1]!)) return missing(40401, "Subject not found");
      const refused = this.refuses(m[1]!, body.schema);
      return Response.json({ is_compatible: !refused, messages: refused ? ["property 'orderId' removed"] : [] });
    }
    m = /^\/subjects\/([^/]+)$/.exec(path);
    if (m && req.method === "DELETE") {
      if (this.failSubjectDelete) return new Response("unavailable", { status: 503 });
      const versions = this.subjects.get(m[1]!);
      if (!versions) return missing(40401, "Subject not found");
      this.subjects.delete(m[1]!);
      return Response.json(versions.map((_, i) => i + 1));
    }
    return Response.json({ error_code: 404, message: `no ${req.method} ${path}` }, { status: 404 });
  }
}

let cp: TestCp;
let broker: FakeRestProxy;
let elk: FakeElk;
beforeEach(() => {
  cp = makeCp();
  broker = new FakeRestProxy();
  elk = new FakeElk();
  forgetKafkaCapacity();
  // TEST is real, PROD stays simulated: the two can differ, and each says which it is.
  cp.app.config.kafka.rest = { test: { url: broker.url, clusterId: null } };
});
afterEach(() => {
  broker.stop();
  elk.stop();
  cp.close();
});

const MIB = 1024 * 1024;

/** TEST's broker on a disk with `availableMib` free, read through ELK a minute ago. */
function disks(availableMib: number) {
  cp.app.config.logs = { ...cp.app.config.logs, provider: "elk", url: elk.url };
  forgetKafkaCapacity();
  // The broker advertises `kafka-1`; its host reports metrics as `node-a`.
  elk.addresses = { "kafka-1:9092": "node-a" };
  elk.readings = [
    { host: "node-a", mount: "/", available: 1, total: 1, at: new Date(Date.now() - 60_000).toISOString() },
    { host: "node-a", mount: "/var/lib/kafka", available: availableMib * MIB, total: 100_000 * MIB, at: new Date(Date.now() - 60_000).toISOString() },
  ];
}

const JSON_SCHEMA = { type: "object", properties: { orderId: { type: "string" } } };

async function createTopic(cookie: string) {
  const response = await cp.call("POST", "/api/kafka/topics", {
    cookie,
    body: {
      applicationId: "application_platform",
      displayName: "Order Created",
      domain: "Sales",
      subdomain: "Orders",
      schemaType: "json",
      schemaDefinition: JSON.stringify(JSON_SCHEMA),
      retentionDays: 2,
    },
  });
  expect(response.status).toBe(202);
  return (await response.json()) as { id: string; name: string; simulated: boolean };
}

function stateOf(table: "kafka_topic" | "kafka_access", id: string): string {
  return cp.app.db.query<{ state: string }, [string]>(`SELECT state FROM ${table} WHERE id=?`).get(id)!.state;
}

describe("a stage with a real broker", () => {
  test("observation compares partitions and literal ACLs without changing broker state", async () => {
    const topic = await createTopic(await cp.login("pavel"));
    await runKafkaBroker(cp.app);
    broker.topics.get(topic.name)!.partitions = 13;
    broker.acls.push({ resource_type: "TOPIC", resource_name: topic.name, operation: "WRITE", principal: "User:other" });
    await inspectTopic(cp.app, topic.id);
    expect(observation(cp.app, topic.id)).toMatchObject({ existence: "present", partitions: 13, missingGrants: 0, extraGrants: 1 });
    expect(broker.acls).toHaveLength(1);
    broker.failAcls = true;
    await inspectTopic(cp.app, topic.id);
    expect(observation(cp.app, topic.id)?.extraGrants).toBeNull();
    cp.app.db.run("UPDATE kafka_topic SET partitions=14 WHERE id=?", [topic.id]);
    expect(observation(cp.app, topic.id)).toBeNull();
  });
  test("creates the topic on the broker before calling it ready, capping replication at the cluster", async () => {
    const pavel = await cp.login("pavel");
    const created = await createTopic(pavel);
    expect(created.simulated).toBe(false);
    // The sync runner leaves a real stage's event alone: nothing was asked of a broker yet.
    runDueJobs(cp.app);
    expect(stateOf("kafka_topic", created.id)).toBe("provisioning");
    await runKafkaBroker(cp.app);
    expect(stateOf("kafka_topic", created.id)).toBe("ready");
    expect(broker.topics.get(created.name)).toEqual({
      partitions: 8,
      replication: 1,
      // Size S: the 250 MiB cap its shape allows, and half of it per segment.
      configs: {
        "retention.ms": String(2 * 86_400_000),
        "retention.bytes": String(250 * MIB),
        "segment.bytes": String(125 * MIB),
      },
    });
    const event = cp.app.db
      .query<{ state: string; result_json: string }, [string]>("SELECT state, result_json FROM integration_event WHERE subject=?")
      .get(created.id)!;
    expect(event.state).toBe("delivered");
    expect(JSON.parse(event.result_json)).toMatchObject({ simulated: false, replication: 1, replicationAsked: 2 });
  });

  test("a grant is its ACLs, created before it is active and deleted before it is revoked", async () => {
    const pavel = await cp.login("pavel");
    const { id, name } = await createTopic(pavel);
    await runKafkaBroker(cp.app);
    const request = await (
      await cp.call("POST", `/api/kafka/topics/${id}/subscribe`, {
        cookie: pavel,
        body: {
          applicationId: "application_platform",
          purpose: "Own consumer",
          authType: "mtls",
          principal: "CN=ABC123X,O=SKODA AUTO a.s.",
          operations: ["read", "write", "describe"],
        },
      })
    ).json();
    expect(request.state).toBe("activating");
    await runKafkaBroker(cp.app);
    const [read, write] = request.items as Array<{ id: string; groupId: string | null }>;
    expect(stateOf("kafka_access", read!.id)).toBe("active");
    const principal = "User:CN=ABC123X,O=SKODA AUTO a.s.";
    expect(broker.acls).toEqual(
      expect.arrayContaining([
        { resource_type: "TOPIC", resource_name: name, principal, operation: "READ" },
        { resource_type: "GROUP", resource_name: read!.groupId!, principal, operation: "READ" },
        { resource_type: "TOPIC", resource_name: name, principal, operation: "WRITE" },
        { resource_type: "TOPIC", resource_name: name, principal, operation: "DESCRIBE" },
        // DELETE comes with WRITE on the server, though the request did not name it.
        { resource_type: "TOPIC", resource_name: name, principal, operation: "DELETE" },
        { resource_type: "CLUSTER", resource_name: "kafka-cluster", principal, operation: "DESCRIBE" },
      ]),
    );
    expect(broker.acls).toHaveLength(6);
    expect(read!.groupId).toMatch(new RegExp(`^${name}-cg-[0-9a-f]{8}$`));

    // Dropping WRITE keeps READ, on the broker as in the rows; its DELETE goes with it.
    expect((await cp.call("DELETE", `/api/kafka/access/${write!.id}`, { cookie: pavel })).status).toBe(200);
    expect(stateOf("kafka_access", write!.id)).toBe("revoking");
    await runKafkaBroker(cp.app);
    expect(stateOf("kafka_access", write!.id)).toBe("revoked");
    expect(broker.acls.map((a) => `${a.resource_type}:${a.operation}`).sort()).toEqual([
      "CLUSTER:DESCRIBE",
      "GROUP:READ",
      "TOPIC:DESCRIBE",
      "TOPIC:READ",
    ]);

    // DESCRIBE is not revoked on its own; it goes with the last READ. The cluster's never goes.
    const describe = (request.items as Array<{ id: string; operation: string }>).find((i) => i.operation === "describe")!;
    expect((await cp.call("DELETE", `/api/kafka/access/${describe.id}`, { cookie: pavel })).status).toBe(409);
    const last = await (await cp.call("DELETE", `/api/kafka/access/${read!.id}`, { cookie: pavel })).json();
    expect(last.affected).toEqual([read!.id, describe.id]);
    await runKafkaBroker(cp.app);
    expect(stateOf("kafka_access", describe.id)).toBe("revoked");
    expect(broker.acls).toEqual([{ resource_type: "CLUSTER", resource_name: "kafka-cluster", principal, operation: "DESCRIBE" }]);
  });

  test("a grant revoked while its ACLs wait is never created on the broker", async () => {
    const pavel = await cp.login("pavel");
    const { id } = await createTopic(pavel);
    await runKafkaBroker(cp.app);
    const request = await (
      await cp.call("POST", `/api/kafka/topics/${id}/subscribe`, {
        cookie: pavel,
        body: { applicationId: "application_platform", purpose: "Own consumer", authType: "oauth", principal: "client-1", operations: ["write"] },
      })
    ).json();
    // The broker is down: the grant stays activating, and the outbox keeps the broker's answer.
    broker.failAcls = true;
    await runKafkaBroker(cp.app);
    const grant = request.items[0].id as string;
    expect(stateOf("kafka_access", grant)).toBe("activating");
    const failed = cp.app.db
      .query<{ state: string; result_json: string }, [string]>("SELECT state, result_json FROM integration_event WHERE subject=?")
      .get(grant)!;
    expect(failed.state).toBe("retrying");
    expect(JSON.parse(failed.result_json).error).toContain("broker unavailable");

    // Revoked before the retry: the revoke runs, the grant's retry finds it revoked and does nothing.
    expect((await cp.call("DELETE", `/api/kafka/access/${grant}`, { cookie: pavel })).status).toBe(200);
    broker.failAcls = false;
    cp.app.db.run("UPDATE integration_event SET next_attempt_at=NULL");
    await runKafkaBroker(cp.app);
    expect(stateOf("kafka_access", grant)).toBe("revoked");
    expect(broker.acls).toEqual([]);
  });

  test("a resize reaches the broker, and a deleted topic is deleted there", async () => {
    const pavel = await cp.login("pavel");
    const { id, name } = await createTopic(pavel);
    await runKafkaBroker(cp.app);
    // Past size S, so the cluster's free space has to be readable.
    disks(50_000);
    const patched = await cp.call("PATCH", `/api/kafka/topics/${id}`, {
      cookie: pavel,
      body: { partitions: 12, retentionDays: null, minInsyncReplicas: 1 },
    });
    expect(patched.status).toBe(200);
    await runKafkaBroker(cp.app);
    expect(broker.topics.get(name)).toEqual({
      partitions: 12,
      replication: 1,
      configs: { "min.insync.replicas": "1", "retention.bytes": String(250 * MIB), "segment.bytes": String(125 * MIB) },
    });

    // A binding made outside the portal, on the topic and on a group of the topic's.
    broker.acls.push(
      { resource_type: "TOPIC", resource_name: name, principal: "User:CN=manual", operation: "READ" },
      { resource_type: "TOPIC", resource_name: "another-topic", principal: "User:CN=manual", operation: "READ" },
    );
    expect((await cp.call("DELETE", `/api/kafka/topics/${id}`, { cookie: pavel })).status).toBe(200);
    await runKafkaBroker(cp.app);
    expect(broker.topics.has(name)).toBe(false);
    // Kafka keeps a deleted topic's ACLs; the portal does not leave them for the next topic of that name.
    expect(broker.acls.map((a) => a.resource_name)).toEqual(["another-topic"]);
  });

  test("a topic's size is held to the budget and to the cluster's free space, read from ELK", async () => {
    const pavel = await cp.login("pavel");
    const post = (body: Record<string, unknown>) =>
      cp.call("POST", "/api/kafka/topics", {
        cookie: pavel,
        body: {
          applicationId: "application_platform",
          displayName: `Sized ${Math.random().toString(36).slice(2, 8).replace(/\d/g, "x")}`,
          domain: "Sales",
          schemaType: "json",
          schemaDefinition: JSON.stringify(JSON_SCHEMA),
          ...body,
        },
      });
    const limits = async () => (await cp.call("GET", "/api/kafka/limits?environment=test", { cookie: pavel })).json();

    // Not ELK: the free space cannot be read, so only size S.
    expect(await limits()).toMatchObject({ capacityChecked: true, capacity: null });
    const medium = await post({ size: "M" });
    expect(medium.status).toBe(400);
    expect(await medium.json()).toMatchObject({ code: "kafka-capacity" });
    expect((await post({ size: "S" })).status).toBe(202);

    // ELK unreachable is the same answer, and is not kept: the next read asks again.
    cp.app.config.logs = { ...cp.app.config.logs, provider: "elk", url: elk.url };
    elk.readings = null;
    expect((await post({ size: "M" })).status).toBe(400);
    disks(10_000);
    const read = await limits();
    expect(read.capacity.available).toBe(10_000 * MIB);
    // The log directory's own filesystem, the longest mount point holding it — not "/".
    expect(read.capacity.total).toBe(100_000 * MIB);

    // M is 16 × 2 × 375 MiB = 12 000 MiB on disk: more than 10 000 MiB free.
    const full = await post({ size: "M" });
    expect(full.status).toBe(400);
    const refused = await full.json();
    expect(refused.code).toBe("kafka-capacity");
    expect(refused.detail).toContain("10000 MiB free and this needs 12000 MiB");
    // A smaller cap fits: 16 × 2 × 150 MiB = 4 800 MiB.
    expect((await post({ partitions: 16, replication: 2, retentionDays: 3, retentionBytes: 100 * MIB })).status).toBe(202);

    // The budget is the budget whatever the disks hold.
    disks(1_000_000);
    const tooBig = await post({ partitions: 60, replication: 3, retentionBytes: 100 * MIB });
    expect(tooBig.status).toBe(400);
    expect(await tooBig.json()).toMatchObject({ code: "kafka-limit" });
    expect((await (await post({ partitions: 60, replication: 3, retentionBytes: 88 * MIB })).json()).id).toBeTruthy();
    const tight = await post({ partitions: 8, replication: 3, minInsyncReplicas: 3 });
    expect(await tight.json()).toMatchObject({ code: "kafka-limit" });

    // A reading older than thirty minutes is no reading.
    forgetKafkaCapacity();
    for (const r of elk.readings!) r.at = new Date(Date.now() - 31 * 60_000).toISOString();
    expect((await limits()).capacity).toBeNull();
    expect(elk.asked.every((p) => p === "/metrics-*/_search")).toBe(true);
  });

  test("the playground goes to the broker natively, as the grant, and says which stage refused", async () => {
    const pavel = await cp.login("pavel");
    const { id } = await createTopic(pavel);
    await runKafkaBroker(cp.app);
    const request = await (
      await cp.call("POST", `/api/kafka/topics/${id}/subscribe`, {
        cookie: pavel,
        body: { applicationId: "application_platform", purpose: "Try it", authType: "oauth", principal: "client-1", operations: ["read", "write"] },
      })
    ).json();
    await runKafkaBroker(cp.app);
    const [read] = request.items as Array<{ id: string }>;
    const consume = (extra: Record<string, unknown>) =>
      cp.call("POST", `/api/kafka/topics/${id}/playground`, {
        cookie: pavel,
        body: { applicationId: "application_platform", accessId: read!.id, action: "consume", position: { kind: "earliest" }, ...extra },
      });

    // An OAuth grant is tried with its own client's token, so a stage with no identity provider to
    // exchange the secret at cannot try one (kafka-playground, "OAuth testing is per stage").
    const disabled = await consume({ clientId: "client-1", clientSecret: "s3cret" });
    expect(disabled.status).toBe(409);
    expect((await disabled.json()).code).toBe("oauth_disabled");

    // The token endpoint: it answers for the grant's client only.
    const idp = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (req) =>
        req.headers.get("authorization") === `Basic ${btoa("client-1:s3cret")}`
          ? Response.json({ access_token: "tok", token_type: "Bearer" })
          : Response.json({ error: "invalid_client" }, { status: 401 }),
    });
    try {
      cp.app.config.kafka.oauthTokenUrl = { test: `http://127.0.0.1:${idp.port}/token` };
      // Not as anybody: the client id is the grant's principal, and the secret goes with it.
      expect((await consume({ clientId: "client-2", clientSecret: "s3cret" })).status).toBe(409);
      expect((await consume({ clientId: "client-1" })).status).toBe(400);
      // No bootstrap host: there is nothing to connect to, and that is said rather than tried.
      expect((await consume({ clientId: "client-1", clientSecret: "s3cret" })).status).toBe(409);

      // A broker that is not listening: refused at the network stage, the error carried to the console.
      const closed = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
      const port = closed.port;
      closed.stop(true);
      cp.app.config.kafka.bootstrap = { ...cp.app.config.kafka.bootstrap, test: "127.0.0.1" };
      cp.app.config.kafka.oauthPort = port;
      const unreachable = await consume({ clientId: "client-1", clientSecret: "s3cret" });
      expect(unreachable.status).toBe(502);
      expect(await unreachable.json()).toMatchObject({ code: "kafka_error", stage: "network" });
      // A wrong secret fails at the identity provider, before the broker: the auth stage.
      const badSecret = await consume({ clientId: "client-1", clientSecret: "wrong" });
      expect(badSecret.status).toBe(502);
      expect((await badSecret.json()).stage).toBe("auth");
      // The secret is in no audit row.
      const audit = cp.app.db.query<{ details: string }, []>("SELECT COALESCE(detail, '') AS details FROM audit").all();
      expect(audit.some((row) => row.details.includes("s3cret"))).toBe(false);
    } finally {
      idp.stop(true);
    }
  });
});
describe("a stage with a schema registry", () => {
  let registry: FakeRegistry;
  beforeEach(() => {
    registry = new FakeRegistry();
    cp.app.config.kafka.rest = { test: { url: broker.url, clusterId: null, registryUrl: registry.url } };
  });
  afterEach(() => registry.stop());

  test("a failed ACL sweep retries without repeating either successful delete", async () => {
    const cookie = await cp.login("pavel");
    const { id, name } = await createTopic(cookie);
    await runKafkaBroker(cp.app);
    expect((await cp.call("DELETE", `/api/kafka/topics/${id}`, { cookie })).status).toBe(200);
    broker.failAcls = true;
    await runKafkaBroker(cp.app);
    expect(broker.topics.has(name)).toBe(false);
    expect(registry.subjects.has(`${name}-value`)).toBe(false);
    broker.failAcls = false;
    cp.app.db.run("UPDATE integration_event SET next_attempt_at=NULL");
    await runKafkaBroker(cp.app);
    expect(broker.calls.filter((c) => c.startsWith("DELETE ") && c.endsWith("/topics/" + name))).toHaveLength(1);
    expect(registry.calls.filter((c) => c === `DELETE /subjects/${name}-value`)).toHaveLength(1);
    const event = cp.app.db.query<{ state: string; result_json: string }, [string]>(
      "SELECT state,result_json FROM integration_event WHERE subject=? AND kind='topic.delete'",
    ).get(id)!;
    expect(event.state).toBe("delivered");
    expect(JSON.parse(event.result_json)).toMatchObject({ existed: true, subjectDeleted: true, aclsSwept: 0 });
  });

  test("registry retries cannot delete a replacement broker topic or sweep its grants", async () => {
    const cookie = await cp.login("pavel");
    const { id, name } = await createTopic(cookie);
    await runKafkaBroker(cp.app);
    registry.failSubjectDelete = true;
    expect((await cp.call("DELETE", `/api/kafka/topics/${id}`, { cookie })).status).toBe(200);
    await runKafkaBroker(cp.app);
    expect(broker.topics.has(name)).toBe(false);
    expect(registry.subjects.has(`${name}-value`)).toBe(true);
    registry.failSubjectDelete = false;
    broker.topics.set(name, { partitions: 2, replication: 1, configs: {} });
    broker.acls.push({ resource_type: "TOPIC", resource_name: name, principal: "User:other", operation: "READ" });
    cp.app.db.run("UPDATE integration_event SET next_attempt_at=NULL");
    await runKafkaBroker(cp.app);
    expect(broker.topics.has(name)).toBe(true);
    expect(broker.acls).toHaveLength(1);
    expect(registry.subjects.has(`${name}-value`)).toBe(true);
  });

  test("deletion during registration removes both the subject and the broker topic", async () => {
    const cookie = await cp.login("pavel");
    const { id, name } = await createTopic(cookie);
    registry.onRegistered = async () => {
      expect((await cp.call("DELETE", `/api/kafka/topics/${id}`, { cookie })).status).toBe(200);
    };
    await runKafkaBroker(cp.app);
    expect(stateOf("kafka_topic", id)).toBe("deleted");
    expect(registry.subjects.has(`${name}-value`)).toBe(false);
    expect(registry.calls).toContain(`DELETE /subjects/${name}-value`);
    expect(broker.topics.has(name)).toBe(false);
  });

  const configures = () =>
    cp.app.db
      .query<{ n: number }, []>("SELECT COUNT(*) AS n FROM integration_event WHERE kind='topic.configure'")
      .get()!.n;
  const patch = (id: string, cookie: string, body: Record<string, unknown>) =>
    cp.call("PATCH", `/api/kafka/topics/${id}`, { cookie, body });
  const definition = (extra: string) =>
    JSON.stringify({ type: "object", properties: { orderId: { type: "string" }, [extra]: { type: "string" } } });

  test("a topic's schema is its subject: registered with its level on create, a new version on change, gone with the topic", async () => {
    const pavel = await cp.login("pavel");
    const { id, name } = await createTopic(pavel);
    await runKafkaBroker(cp.app);
    const subject = `${name}-value`;
    expect(registry.subjects.get(subject)).toEqual([{ schema: JSON.stringify(JSON_SCHEMA), schemaType: "JSON" }]);
    const created = cp.app.db
      .query<{ result_json: string }, [string]>("SELECT result_json FROM integration_event WHERE subject=?")
      .get(id)!;
    expect(JSON.parse(created.result_json)).toMatchObject({ subject, registryVersion: 1 });

    // A level and a definition in one edit: the level lands first, so the registry checks the
    // version against the level that was chosen with it.
    expect((await patch(id, pavel, { compatibility: "BACKWARD", schemaDefinition: definition("total") })).status).toBe(200);
    expect(configures()).toBe(1);
    registry.calls.length = 0;
    await runKafkaBroker(cp.app);
    expect(registry.calls.slice(0, 2)).toEqual([`PUT /config/${subject}`, `POST /subjects/${subject}/versions`]);
    expect(registry.levels.get(subject)).toBe("BACKWARD");
    expect(registry.subjects.get(subject)).toHaveLength(2);

    // Incompatible under the unchanged level: refused before the row changes, saying the way out.
    registry.refuse = true;
    const refused = await patch(id, pavel, { schemaDefinition: definition("currency") });
    expect(refused.status).toBe(409);
    const said = (await refused.json()) as { detail?: string; error?: string; message?: string };
    expect(JSON.stringify(said)).toContain("Choose NONE");
    expect(JSON.stringify(said)).toContain("property 'orderId' removed");
    expect(configures()).toBe(1);
    expect(
      cp.app.db.query<{ v: number }, [string]>("SELECT schema_version AS v FROM kafka_topic WHERE id=?").get(id)!.v,
    ).toBe(2);

    // NONE with the breaking change: not pre-checked, and the level first lets the version in.
    expect((await patch(id, pavel, { compatibility: "NONE", schemaDefinition: definition("currency") })).status).toBe(200);
    await runKafkaBroker(cp.app);
    expect(registry.levels.get(subject)).toBe("NONE");
    expect(registry.subjects.get(subject)).toHaveLength(3);

    // Back to the registry's default: the subject's own level is deleted, the version untouched.
    expect((await patch(id, pavel, { compatibility: null })).status).toBe(200);
    await runKafkaBroker(cp.app);
    expect(registry.levels.has(subject)).toBe(false);
    expect(registry.subjects.get(subject)).toHaveLength(3);

    expect((await cp.call("DELETE", `/api/kafka/topics/${id}`, { cookie: pavel })).status).toBe(200);
    await runKafkaBroker(cp.app);
    expect(registry.subjects.has(subject)).toBe(false);
    const deleted = cp.app.db
      .query<{ result_json: string }, [string]>("SELECT result_json FROM integration_event WHERE subject=? AND kind='topic.delete'")
      .get(id)!;
    expect(JSON.parse(deleted.result_json)).toMatchObject({ subjectDeleted: true });
  });

  test("a version the registry refuses keeps the event retrying with the reason", async () => {
    const pavel = await cp.login("pavel");
    const { id, name } = await createTopic(pavel);
    await runKafkaBroker(cp.app);
    registry.refuse = true;
    // A level change is not pre-checked; FULL still refuses the breaking version when it is registered.
    expect((await patch(id, pavel, { compatibility: "FULL", schemaDefinition: definition("total") })).status).toBe(200);
    await runKafkaBroker(cp.app);
    const event = cp.app.db
      .query<{ state: string; result_json: string }, []>("SELECT state, result_json FROM integration_event WHERE kind='topic.configure'")
      .get()!;
    expect(event.state).toBe("retrying");
    expect(JSON.parse(event.result_json).error).toContain("choose NONE");
    expect(registry.subjects.get(`${name}-value`)).toHaveLength(1);
  });

  test("a stage without a registry keeps the schema on the topic and queues nothing for it", async () => {
    cp.app.config.kafka.rest = { test: { url: broker.url, clusterId: null } };
    const pavel = await cp.login("pavel");
    const { id } = await createTopic(pavel);
    await runKafkaBroker(cp.app);
    expect((await patch(id, pavel, { compatibility: "BACKWARD", schemaDefinition: definition("total") })).status).toBe(200);
    expect(configures()).toBe(0);
    expect(registry.calls).toEqual([]);
  });
});

describe("the capacity gate's metrics hosts", () => {
  const capacity = async () => {
    const pavel = await cp.login("pavel");
    return ((await (await cp.call("GET", "/api/kafka/limits?environment=test", { cookie: pavel })).json()) as {
      capacity: { available: number; total: number } | null;
    }).capacity;
  };
  const at = () => new Date(Date.now() - 60_000).toISOString();

  test("each broker is read under the host its metrics name, and a missing available is total − used", async () => {
    disks(10_000);
    broker.brokers = [
      { broker_id: 1, host: "kafka-1" },
      { broker_id: 2, host: "kafka-2" },
    ];
    elk.addresses = { "kafka-1:9092": "node-a", "kafka-2:9092": "node-b" };
    // node-b's collector reports no `available`: 100 000 − 70 000 MiB is 30 000 free.
    elk.readings!.push({ host: "node-b", mount: "/var/lib/kafka", used: 70_000 * MIB, total: 100_000 * MIB, at: at() });
    expect(await capacity()).toMatchObject({ available: 40_000 * MIB, total: 200_000 * MIB });
    // The address the REST Proxy gives is not a metrics host, and was never searched as one.
    expect(elk.asked.length).toBe(3);
  });

  test("a broker with no metrics host, or two on one, is no reading", async () => {
    disks(10_000);
    broker.brokers = [
      { broker_id: 1, host: "kafka-1" },
      { broker_id: 2, host: "kafka-2" },
    ];
    expect(await capacity()).toBeNull();
    elk.addresses = { "kafka-1:9092": "node-a", "kafka-2:9092": "node-a" };
    expect(await capacity()).toBeNull();
    // Mapped, but neither available nor used: nothing said about the free space.
    elk.addresses = { "kafka-1:9092": "node-a", "kafka-2:9092": "node-b" };
    elk.readings!.push({ host: "node-b", mount: "/var/lib/kafka", total: 100_000 * MIB, at: at() });
    expect(await capacity()).toBeNull();
  });
});

describe("the bindings a grant stands for", () => {
  test("a READ reads its group too; an old grant with no principal stands for nothing", () => {
    expect(aclBindingsFor({ operation: "read", principal: "client-1", group_id: "t_APP_X", topic: "t" })).toEqual([
      { resourceType: "TOPIC", resourceName: "t", principal: "User:client-1", operation: "READ" },
      { resourceType: "GROUP", resourceName: "t_APP_X", principal: "User:client-1", operation: "READ" },
    ]);
    expect(aclBindingsFor({ operation: "delete", principal: "client-1", group_id: null, topic: "t" })).toEqual([
      { resourceType: "TOPIC", resourceName: "t", principal: "User:client-1", operation: "DELETE" },
    ]);
    expect(aclBindingsFor({ operation: "read", principal: null, group_id: null, topic: "t" })).toEqual([]);
  });
});

// Review 2026-12-11 §K1: a broker topic is the portal's only when this portal's create made it.
describe("a broker topic is adopted only when this portal created it", () => {
  const FOREIGN = "sales_orders_platform_foreign_v1";
  const explicit = (cookie: string, name: string) =>
    cp.call("POST", "/api/kafka/topics", {
      cookie,
      body: {
        applicationId: "application_platform",
        name,
        displayName: "Foreign",
        domain: "Sales",
        subdomain: "Orders",
        schemaType: "json",
        schemaDefinition: JSON.stringify(JSON_SCHEMA),
        retentionDays: 2,
      },
    });
  const eventOf = (id: string) =>
    cp.app.db
      .query<{ state: string; result_json: string }, [string]>("SELECT state, result_json FROM integration_event WHERE subject=?")
      .get(id)!;

  beforeEach(() => {
    cp.app.config.kafka.rest = { test: { url: broker.url, clusterId: null } };
  });

  test("a legacy claim written before discovery cannot adopt a foreign topic", async () => {
    const pavel = await cp.login("pavel");
    const { id } = await (await explicit(pavel, FOREIGN)).json();
    cp.app.db.run("UPDATE kafka_topic SET broker_claim=1 WHERE id=?", [id]);
    broker.topics.set(FOREIGN, { partitions: 3, replication: 1, configs: {} });
    await runKafkaBroker(cp.app);
    expect(stateOf("kafka_topic", id)).toBe("provisioning");
    expect(eventOf(id).result_json).toContain("was not created by this topic's provisioning");
    expect(broker.calls.every((call) => call.startsWith("GET "))).toBe(true);
  });

  test("failed discovery never grants ownership of a foreign name on retry", async () => {
    const pavel = await cp.login("pavel");
    const { id } = await (await explicit(pavel, FOREIGN)).json();
    const original = { partitions: 3, replication: 1, configs: { "retention.ms": "123" } };
    broker.topics.set(FOREIGN, structuredClone(original));
    broker.failDiscovery = true;
    await runKafkaBroker(cp.app);
    expect(eventOf(id).state).toBe("retrying");
    expect(broker.calls.some((c) => c.startsWith("POST"))).toBe(false);
    broker.failDiscovery = false;
    cp.app.db.run("UPDATE integration_event SET next_attempt_at=NULL");
    await runKafkaBroker(cp.app);
    expect(stateOf("kafka_topic", id)).toBe("provisioning");
    expect(broker.topics.get(FOREIGN)).toEqual(original);
    expect(eventOf(id).result_json).toContain("was not created by this topic's provisioning");
  });

  test("a delete racing the POST retains cleanup ownership through broker failure", async () => {
    const cookie = await cp.login("pavel");
    const { id, name } = await createTopic(cookie);
    broker.onCreated = async () => {
      expect((await cp.call("DELETE", `/api/kafka/topics/${id}`, { cookie })).status).toBe(200);
    };
    broker.failDelete = true;
    await runKafkaBroker(cp.app);
    const deletion = () => cp.app.db.query<{ state: string }, [string]>(
      "SELECT state FROM integration_event WHERE subject=? AND kind='topic.delete'",
    ).get(id)!.state;
    expect(deletion()).toBe("retrying");
    expect(broker.topics.has(name)).toBe(true);
    broker.failDelete = false;
    cp.app.db.run("UPDATE integration_event SET next_attempt_at=NULL");
    await runKafkaBroker(cp.app);
    expect(deletion()).toBe("delivered");
    expect(broker.topics.has(name)).toBe(false);
  });

  test("a name the broker already holds is refused, not adopted, and the broker is left as it is", async () => {
    const pavel = await cp.login("pavel");
    broker.topics.set(FOREIGN, { partitions: 3, replication: 1, configs: { "retention.ms": "123" } });
    broker.acls.push({ resource_type: "TOPIC", resource_name: FOREIGN, principal: "User:CN=other", operation: "READ" });
    const created = await explicit(pavel, FOREIGN);
    expect(created.status).toBe(202);
    const { id } = (await created.json()) as { id: string };

    await runKafkaBroker(cp.app);
    expect(stateOf("kafka_topic", id)).toBe("provisioning");
    expect(eventOf(id)).toMatchObject({ state: "retrying" });
    expect(JSON.parse(eventOf(id).result_json).error).toContain("was not created by this topic's provisioning");
    expect(broker.topics.get(FOREIGN)).toEqual({ partitions: 3, replication: 1, configs: { "retention.ms": "123" } });
    expect(broker.acls).toHaveLength(1);

    // A retry does not reach the broker's topic again, and does not adopt it on the second look.
    broker.calls.length = 0;
    cp.app.db.run("UPDATE integration_event SET next_attempt_at=NULL");
    await runKafkaBroker(cp.app);
    expect(stateOf("kafka_topic", id)).toBe("provisioning");
    expect(broker.calls.some((c) => /configs:alter|PATCH|DELETE/.test(c))).toBe(false);

    // The owner deletes the refused row: the broker's topic and its ACLs are not touched.
    expect((await cp.call("DELETE", `/api/kafka/topics/${id}`, { cookie: pavel })).status).toBe(200);
    cp.app.db.run("UPDATE integration_event SET next_attempt_at=NULL");
    await runKafkaBroker(cp.app);
    expect(eventOf(id).state).toBe("delivered");
    expect(broker.topics.has(FOREIGN)).toBe(true);
    expect(broker.acls).toHaveLength(1);
  });

  /** A topic whose create was sent and never answered, then deleted by its owner before any retry. */
  const lostThenDeleted = async (cookie: string, afterCreate?: (name: string) => void) => {
    const { id, name } = await createTopic(cookie);
    broker.loseNextCreate = true;
    await runKafkaBroker(cp.app);
    afterCreate?.(name);
    expect((await cp.call("DELETE", `/api/kafka/topics/${id}`, { cookie })).status).toBe(200);
    return { id, name };
  };
  const deletionOf = (id: string) =>
    cp.app.db
      .query<{ state: string; result_json: string }, [string]>(
        "SELECT state, result_json FROM integration_event WHERE subject=? AND kind='topic.delete'",
      )
      .get(id)!;
  const retryNow = async () => {
    cp.app.db.run("UPDATE integration_event SET next_attempt_at=NULL");
    await runKafkaBroker(cp.app);
  };
  const listed = async (cookie: string, name: string) =>
    ((await (await cp.call("GET", `/api/kafka/topics?name=${name}`, { cookie })).json()) as { items: Array<{ state: string; canEdit: boolean }> })
      .items[0]!;

  test("an administrator is shown the broker's topics nobody owns, and nobody else is", async () => {
    const [alice, pavel] = [await cp.login("alice"), await cp.login("pavel")];
    const unowned = async () =>
      (await (await cp.call("GET", "/api/kafka/unowned", { cookie: alice })).json()) as {
        stages: Array<{ environment: string; error: string | null }>;
        items: Array<{ environment: string; name: string; partitions: number; internal: boolean }>;
      };
    const { id, name } = await createTopic(pavel);
    await runKafkaBroker(cp.app);
    broker.topics.set("made-by-hand", { partitions: 3, replication: 1, configs: {} });
    broker.topics.set("__consumer_offsets", { partitions: 50, replication: 1, configs: {} });
    expect((await unowned()).items).toMatchObject([
      { environment: "test", name: "__consumer_offsets", partitions: 50, internal: true },
      { environment: "test", name: "made-by-hand", partitions: 3, internal: false },
    ]);
    expect((await cp.call("GET", "/api/kafka/unowned", { cookie: pavel })).status).toBe(403);

    // The portal's own while its deletion is on the way; a stranger's once somebody made it again.
    broker.failDelete = true;
    expect((await cp.call("DELETE", `/api/kafka/topics/${id}`, { cookie: pavel })).status).toBe(200);
    await runKafkaBroker(cp.app);
    expect((await unowned()).items.map((t) => t.name)).not.toContain(name);
    broker.failDelete = false;
    cp.app.db.run("UPDATE integration_event SET next_attempt_at = '2000-01-01T00:00:00.000Z' WHERE subject = ?", [id]);
    await runKafkaBroker(cp.app);
    broker.topics.set(name, { partitions: 1, replication: 1, configs: {} });
    expect((await unowned()).items.map((t) => t.name)).toContain(name);

    // A broker that does not answer is said to have not answered, not to hold nothing.
    broker.stop();
    const down = await unowned();
    expect(down.items).toEqual([]);
    expect(down.stages).toMatchObject([{ environment: "test", error: expect.stringContaining("did not answer") }]);
  });

  test("a topic whose create was never answered goes with its row", async () => {
    const pavel = await cp.login("pavel");
    const { id, name } = await lostThenDeleted(pavel);
    expect(broker.topics.has(name)).toBe(true);
    // The broker still holds it, and the list says so.
    expect(await listed(pavel, name)).toMatchObject({ state: "deleting", canEdit: false });
    await retryNow();
    expect(broker.topics.has(name)).toBe(false);
    expect(deletionOf(id).state).toBe("delivered");
    expect(JSON.parse(deletionOf(id).result_json)).toMatchObject({ existed: true });
    expect((await listed(pavel, name)).state).toBe("deleted");
  });

  test("a topic made by hand after the portal's create failed is left alone", async () => {
    const pavel = await cp.login("pavel");
    const theirs = { partitions: 8, replication: 1, configs: { "retention.bytes": "262144000" } };
    const { id, name } = await lostThenDeleted(pavel, (made) => broker.topics.set(made, structuredClone(theirs)));
    await retryNow();
    expect(broker.topics.get(name)).toEqual(theirs);
    expect(deletionOf(id).state).toBe("delivered");
    expect(JSON.parse(deletionOf(id).result_json).skipped).toContain("somebody else made it");
  });

  test("an unanswered create that lands after the delete looked is still removed", async () => {
    const pavel = await cp.login("pavel");
    let late: ReturnType<FakeRestProxy["topics"]["get"]>;
    const { id, name } = await lostThenDeleted(pavel, (made) => {
      late = broker.topics.get(made);
      broker.topics.delete(made);
    });
    await retryNow();
    expect(deletionOf(id).state).toBe("retrying");
    broker.topics.set(name, late!);
    await retryNow();
    expect(broker.topics.has(name)).toBe(false);
    expect(deletionOf(id).state).toBe("delivered");
  });

  test("an unanswered create that never lands stops being asked about after a minute", async () => {
    const pavel = await cp.login("pavel");
    const { id } = await lostThenDeleted(pavel, (made) => broker.topics.delete(made));
    await retryNow();
    expect(deletionOf(id).state).toBe("retrying");
    cp.app.db.run("UPDATE integration_event SET payload_json=json_set(payload_json,'$.absentSince',?) WHERE subject=? AND kind='topic.delete'", [
      new Date(Date.now() - 61_000).toISOString(),
      id,
    ]);
    await retryNow();
    expect(deletionOf(id).state).toBe("delivered");
    expect(JSON.parse(deletionOf(id).result_json)).toMatchObject({ existed: false });
  });

  test("deleting a topic twice asks the broker once, so a new topic of that name survives", async () => {
    const pavel = await cp.login("pavel");
    const { id, name } = await createTopic(pavel);
    await runKafkaBroker(cp.app);
    const remove = () => cp.call("DELETE", `/api/kafka/topics/${id}`, { cookie: pavel });
    expect((await remove()).status).toBe(200);
    await runKafkaBroker(cp.app);
    broker.topics.set(name, { partitions: 1, replication: 1, configs: {} });
    expect((await remove()).status).toBe(200);
    await retryNow();
    expect(broker.topics.has(name)).toBe(true);
  });

  test("a create whose answer was lost is finished by its retry, which adopts the topic it made", async () => {
    const pavel = await cp.login("pavel");
    const { id, name } = await createTopic(pavel);
    broker.loseNextCreate = true;
    await runKafkaBroker(cp.app);
    expect(broker.topics.has(name)).toBe(true);
    expect(stateOf("kafka_topic", id)).toBe("provisioning");
    expect(eventOf(id).state).toBe("retrying");

    cp.app.db.run("UPDATE integration_event SET next_attempt_at=NULL");
    await runKafkaBroker(cp.app);
    expect(stateOf("kafka_topic", id)).toBe("ready");
    expect(eventOf(id)).toMatchObject({ state: "delivered" });
    expect(JSON.parse(eventOf(id).result_json)).toMatchObject({ existed: true });
    expect(
      cp.app.db.query<{ broker_claim: number }, [string]>("SELECT broker_claim FROM kafka_topic WHERE id=?").get(id)!.broker_claim,
    ).toBe(2);
  });
});

// Review 2026-12-11 §K2: a DESCRIBE or DELETE asked for on its own is a grant of its own.
describe("a standalone grant is revoked on its own", () => {
  test("a DELETE asked for alone is listed as its own grant, is revoked alone, and then the topic can go", async () => {
    const pavel = await cp.login("pavel");
    const { id, name } = await createTopic(pavel);
    await runKafkaBroker(cp.app);
    const principal = "CN=ABC123X,O=SKODA AUTO a.s.";
    const request = await (
      await cp.call("POST", `/api/kafka/topics/${id}/subscribe`, {
        cookie: pavel,
        body: { applicationId: "application_platform", purpose: "Cleanup", authType: "mtls", principal, operations: ["delete"] },
      })
    ).json();
    await runKafkaBroker(cp.app);
    const grant = request.items[0].id as string;
    expect(broker.acls).toEqual(
      expect.arrayContaining([{ resource_type: "TOPIC", resource_name: name, principal: `User:${principal}`, operation: "DELETE" }]),
    );
    const listed = (await (await cp.call("GET", `/api/kafka/access?topicId=${id}`, { cookie: pavel })).json()).items as Array<{
      id: string;
      companion: boolean;
    }>;
    expect(listed.find((g) => g.id === grant)!.companion).toBe(false);

    expect((await cp.call("DELETE", `/api/kafka/access/${grant}`, { cookie: pavel })).status).toBe(200);
    await runKafkaBroker(cp.app);
    expect(stateOf("kafka_access", grant)).toBe("revoked");
    expect(broker.acls.some((a) => a.operation === "DELETE" && a.resource_name === name)).toBe(false);
    expect((await cp.call("DELETE", `/api/kafka/topics/${id}`, { cookie: pavel })).status).toBe(200);
  });
});

// Review 2026-12-11 §K3: authority is judged again after the wait on the capacity gate.
describe("authority after a wait", () => {
  const JSON_BODY = { schemaType: "json", schemaDefinition: JSON.stringify(JSON_SCHEMA), domain: "Sales" };
  const platformTopics = () =>
    cp.app.db
      .query<{ n: number }, []>("SELECT COUNT(*) AS n FROM kafka_topic WHERE application_id='application_platform'")
      .get()!.n;

  beforeEach(() => {
    cp.app.config.kafka.rest = { test: { url: broker.url, clusterId: null } };
  });

  test("a membership lost while the capacity gate waits refuses a create and an edit", async () => {
    const pavel = await cp.login("pavel");
    const alice = await cp.login("alice");
    const { id } = await createTopic(pavel);
    await runKafkaBroker(cp.app);
    disks(50_000);
    const revoke = async () => {
      elk.beforeAnswer = null;
      expect((await cp.call("DELETE", "/api/users/pavel/applications/application_platform", { cookie: alice })).status).toBe(200);
    };

    // A create past size S waits on the gate; the membership goes in that wait.
    const before = platformTopics();
    elk.beforeAnswer = revoke;
    const created = await cp.call("POST", "/api/kafka/topics", {
      cookie: pavel,
      body: { ...JSON_BODY, applicationId: "application_platform", displayName: "Waited", subdomain: "Orders", size: "M" },
    });
    expect(created.status).toBe(403);
    expect(platformTopics()).toBe(before);

    // Restored, an edit that needs the gate is refused the same way, and the topic is as it was.
    expect((await cp.call("PUT", "/api/users/pavel/applications/application_platform", { cookie: alice })).status).toBe(200);
    // The gate's reading is kept for five minutes; the edit must ask ELK again to reach the wait.
    forgetKafkaCapacity();
    elk.beforeAnswer = revoke;
    const patched = await cp.call("PATCH", `/api/kafka/topics/${id}`, { cookie: pavel, body: { partitions: 12 } });
    expect(patched.status).toBe(403);
    expect(
      cp.app.db.query<{ partitions: number }, [string]>("SELECT partitions FROM kafka_topic WHERE id=?").get(id)!.partitions,
    ).toBe(8);
  });
});

// Review 2026-12-11 §K9: unknown log directories are unavailable, and the check has one deadline.
describe("the capacity gate's log directories and deadline", () => {
  const MIB = 1024 * 1024;
  const capacity = async () => {
    const pavel = await cp.login("pavel");
    return ((await (await cp.call("GET", "/api/kafka/limits?environment=test", { cookie: pavel })).json()) as {
      capacity: { available: number } | null;
    }).capacity;
  };
  const at = () => new Date(Date.now() - 60_000).toISOString();

  test("a broker whose log directories cannot be read is no reading, not the root filesystem", async () => {
    cp.app.config.logs = { ...cp.app.config.logs, provider: "elk", url: elk.url };
    elk.addresses = { "kafka-1:9092": "node-a" };
    elk.readings = [
      { host: "node-a", mount: "/", available: 1, total: 1, at: at() },
      { host: "node-a", mount: "/var/lib/kafka", available: 50_000 * MIB, total: 100_000 * MIB, at: at() },
    ];
    cp.app.config.kafka.rest = { test: { url: broker.url, clusterId: null } };
    broker.logDirsMissing = true;
    expect(await capacity()).toBeNull();
    const pavel = await cp.login("pavel");
    const medium = await cp.call("POST", "/api/kafka/topics", {
      cookie: pavel,
      body: {
        applicationId: "application_platform",
        displayName: "Unknown disk",
        domain: "Sales",
        schemaType: "json",
        schemaDefinition: JSON.stringify(JSON_SCHEMA),
        size: "M",
      },
    });
    expect(medium.status).toBe(400);
    expect(await medium.json()).toMatchObject({ code: "kafka-capacity" });
  });

  test("the whole check gives up at one five-second deadline, however many calls it makes", async () => {
    cp.app.config.logs = { ...cp.app.config.logs, provider: "elk", url: elk.url };
    cp.app.config.kafka.rest = { test: { url: broker.url, clusterId: null } };
    elk.addresses = { "kafka-1:9092": "node-a" };
    elk.readings = [{ host: "node-a", mount: "/", available: 1, total: 1, at: at() }];
    elk.delayMs = 8_000;
    const started = Date.now();
    expect(await capacity()).toBeNull();
    expect(Date.now() - started).toBeLessThan(7_000);
  }, 20_000);
});

// Review 2026-12-11 §K12: the topic page reads its topic, its grants and a light navigation list.
describe("the topic page reads its own topic and grants", () => {
  test("a reader outside the owner sees every grant on the topic, and the navigation carries no schema", async () => {
    const pavel = await cp.login("pavel");
    const clara = await cp.login("clara");
    const { id, name } = await createTopic(pavel);
    await runKafkaBroker(cp.app);
    expect(
      (
        await cp.call("POST", `/api/kafka/topics/${id}/subscribe`, {
          cookie: pavel,
          body: { applicationId: "application_platform", purpose: "Own", authType: "mtls", principal: "CN=own,O=x", operations: ["read"] },
        })
      ).status,
    ).toBe(201);
    expect(
      (
        await cp.call("POST", `/api/kafka/topics/${id}/subscribe`, {
          cookie: clara,
          body: { applicationId: "application_orders", purpose: "Reads", authType: "oauth", principal: "orders-a", operations: ["read"] },
        })
      ).status,
    ).toBe(201);

    // The estate-wide list is the reader's own grants; the topic's list is all of them.
    const estate = (await (await cp.call("GET", "/api/kafka/access", { cookie: clara })).json()).items as Array<{ principal: string }>;
    expect(estate.some((g) => g.principal === "CN=own,O=x")).toBe(false);
    const scoped = (await (await cp.call("GET", `/api/kafka/access?topicId=${id}`, { cookie: clara })).json()).items as Array<{
      principal: string;
      operation: string;
    }>;
    // Each READ brings its DESCRIBE, so the reads are the two grants; every row of the topic is there.
    expect(scoped.filter((g) => g.operation === "read").map((g) => g.principal).sort()).toEqual(["CN=own,O=x", "orders-a"]);
    expect(scoped).toHaveLength(4);

    // The page's own topic is in full; the navigation is the light summary.
    const page = (await (await cp.call("GET", `/api/kafka/topics?name=${name}`, { cookie: clara })).json()).items;
    expect(page[0]).toMatchObject({ id, canEdit: false, schemaDefinition: expect.any(String) });
    const nav = (await (await cp.call("GET", "/api/kafka/topics?summary=1", { cookie: clara })).json()).items as Array<
      Record<string, unknown>
    >;
    expect(nav.find((t) => t.id === id)).toMatchObject({ name, version: "v1", applicationId: "application_platform" });
    expect(nav.find((t) => t.id === id)).not.toHaveProperty("schema");
    expect(nav.find((t) => t.id === id)).not.toHaveProperty("apiBlockers");
  });
});
