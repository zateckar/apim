import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { runDueJobs } from "../control-plane/src/jobs.ts";
import { runKafkaBroker } from "../control-plane/src/kafka-broker.ts";
import { makeCp, type TestCp } from "./helpers.ts";

/**
 * The same journey as `kafka-broker.test.ts`, against a real broker: the lab's Kafka, its Confluent
 * REST Proxy behind the mTLS front, and its token server (`bash scripts/kafka-lab.sh up`). Skipped
 * unless `KAFKA_LAB_REST_URL` names that front — CI has no broker, and the fake in
 * `kafka-broker.test.ts` is what holds the behaviour there. This file is what says the fake's wire
 * shapes are the real proxy's, and that the playground's native client speaks to a real broker.
 *
 *   KAFKA_LAB_REST_URL=https://127.0.0.1:8443 bun test test/kafka-lab.test.ts
 *
 * It reads the lab's CA, the portal's super-user certificate and a client certificate from
 * `.data/kafka-lab` (`KAFKA_LAB_DIR` to point elsewhere). Every topic it creates is named per run
 * and deleted at the end, with its ACLs.
 */

const REST = process.env.KAFKA_LAB_REST_URL;
const LAB = process.env.KAFKA_LAB_DIR ?? join(import.meta.dir, "..", ".data", "kafka-lab");
const HOST = process.env.KAFKA_LAB_HOST ?? "127.0.0.1";
const read = (name: string) => readFileSync(join(LAB, name), "utf8");
const ready = Boolean(REST) && existsSync(join(LAB, "portal-admin.key"));

let cp: TestCp;
beforeEach(() => {
  cp = makeCp();
  cp.app.config.kafka.rest = { test: { url: REST!, clusterId: null } };
  cp.app.config.kafka.bootstrap = { ...cp.app.config.kafka.bootstrap, test: HOST };
  cp.app.config.kafka.oauthTokenUrl = { test: `http://${HOST}:9810/oauth2/token` };
});
afterEach(() => cp.close());

/** The REST Proxy as this test sees it: through the front, as the portal's super-user. */
async function rest(path: string): Promise<{ data: Array<Record<string, unknown>> } & Record<string, unknown>> {
  const tls = { ca: read("ca.crt"), cert: read("portal-admin.crt"), key: read("portal-admin.key") };
  const clusters = (await (await fetch(`${REST}/v3/clusters`, { tls })).json()) as { data: Array<{ cluster_id: string }> };
  const response = await fetch(`${REST}/v3/clusters/${clusters.data[0]!.cluster_id}${path}`, { tls });
  return response.status === 404 ? { data: [] } : ((await response.json()) as { data: Array<Record<string, unknown>> });
}

function stateOf(table: "kafka_topic" | "kafka_access", id: string): string {
  return cp.app.db.query<{ state: string }, [string]>(`SELECT state FROM ${table} WHERE id=?`).get(id)!.state;
}

/** A 2xx body, or the status the step should have answered — else the error, said. */
async function created(response: Response, status?: number) {
  if (status === undefined ? !response.ok : response.status !== status) throw new Error(`${response.status} ${await response.text()}`);
  return (await response.json()) as Record<string, any>;
}

describe.skipIf(!ready)("the lab's real broker", () => {
  test("the front admits only the portal's super-user", async () => {
    const tls = { ca: read("ca.crt"), cert: read("client-abc123x.crt"), key: read("client-abc123x.key") };
    expect((await fetch(`${REST}/v3/clusters`, { tls })).status).toBe(403);
    expect((await rest("/brokers")).data.length).toBeGreaterThan(0);
  });

  test("a topic, its grants as ACLs, records through the native playground, and all of it taken away", async () => {
    const alice = await cp.login("alice");
    const pavel = await cp.login("pavel");

    // An administrator trusts the lab's CA in TEST and picks the platform's super-user certificate
    // for the shared proxy: that is what the control plane presents to the front.
    await created(await cp.call("POST", "/api/trust/anchors", { cookie: alice, body: { environment: "test", name: "kafka-lab-ca", pem: read("ca.crt") } }));
    const superUser = await created(
      await cp.call("POST", "/api/certificates", {
        cookie: alice,
        body: { environment: "test", applicationId: "platform", name: "kafka-super-user", certPem: read("portal-admin.crt"), keyPem: read("portal-admin.key") },
      }),
    );
    await created(
      await cp.call("POST", "/api/kafka/proxy/shared", {
        cookie: alice,
        headers: { "idempotency-key": `lab-${Math.random()}` },
        body: { environment: "test", backendUrl: REST, clusterId: read("cluster-id").trim(), certificateId: superUser.id },
      }),
      202,
    );
    runDueJobs(cp.app);

    const suffix = Math.random().toString(36).slice(2, 8);
    const topic = await created(
      await cp.call("POST", "/api/kafka/topics", {
        cookie: pavel,
        body: {
          applicationId: "application_platform",
          displayName: `Lab Probe ${suffix}`,
          domain: "Sales",
          schemaType: "json",
          schemaDefinition: JSON.stringify({ type: "object" }),
          partitions: 2,
          retentionDays: 1,
        },
      }),
      202,
    );
    expect(topic.simulated).toBe(false);
    await runKafkaBroker(cp.app);
    expect(stateOf("kafka_topic", topic.id)).toBe("ready");
    expect(await rest(`/topics/${topic.name}`)).toMatchObject({ topic_name: topic.name, partitions_count: 2 });

    const principal = "CN=ABC123X,O=SKODA AUTO a.s.";
    const mtls = await created(
      await cp.call("POST", `/api/kafka/topics/${topic.id}/subscribe`, {
        cookie: pavel,
        body: { applicationId: "application_platform", purpose: "Lab probe", authType: "mtls", principal, operations: ["read", "write", "describe"] },
      }),
    );
    const grants = mtls.items as Array<{ id: string; operation: string; groupId: string | null }>;
    await runKafkaBroker(cp.app);
    for (const item of grants) expect(stateOf("kafka_access", item.id)).toBe("active");
    const acls = (await rest(`/acls?principal=${encodeURIComponent(`User:${principal}`)}`)).data.filter(
      (a) => a.resource_name === topic.name || a.resource_name === grants[0]!.groupId,
    );
    expect(acls.map((a) => `${a.resource_type} ${a.operation}`).sort()).toEqual(["GROUP READ", "TOPIC DELETE", "TOPIC DESCRIBE", "TOPIC READ", "TOPIC WRITE"]);

    // mTLS: the playground presents the application's certificate whose subject is the principal.
    const clientCert = await created(
      await cp.call("POST", "/api/certificates", {
        cookie: pavel,
        body: { environment: "test", applicationId: "application_platform", name: `abc123x-${suffix}`, certPem: read("client-abc123x.crt"), keyPem: read("client-abc123x.key") },
      }),
    );
    const write = grants.find((g) => g.operation === "write")!;
    const readGrant = grants.find((g) => g.operation === "read")!;
    const produced = await cp.call("POST", `/api/kafka/topics/${topic.id}/playground`, {
      cookie: pavel,
      body: {
        applicationId: "application_platform",
        accessId: write.id,
        action: "produce",
        certificateId: clientCert.id,
        partition: 1,
        key: "k1",
        headers: [{ key: "tag", value: "a" }, { key: "none", value: null }, { key: "tag", value: "b" }],
        value: '{"probe":true}',
      },
    });
    expect(await created(produced, 200)).toMatchObject({ simulated: false, record: { partition: 1, offset: 0 } });
    const consumed = await cp.call("POST", `/api/kafka/topics/${topic.id}/playground`, {
      cookie: pavel,
      body: { applicationId: "application_platform", accessId: readGrant.id, action: "consume", certificateId: clientCert.id, position: { kind: "earliest" } },
    });
    expect(await created(consumed, 200)).toMatchObject({
      simulated: false,
      items: [{ partition: 1, offset: 0, key: "k1", value: '{"probe":true}', valueEncoding: "utf8",
        headers: [{ key: "tag", value: "a" }, { key: "none", value: null }, { key: "tag", value: "b" }] }],
    });

    // OAuth: the client's own token, exchanged with its secret at the lab's token server.
    const oauth = await created(
      await cp.call("POST", `/api/kafka/topics/${topic.id}/subscribe`, {
        cookie: pavel,
        body: { applicationId: "application_platform", purpose: "Lab probe", authType: "oauth", principal: "lab-client", operations: ["read"] },
      }),
    );
    await runKafkaBroker(cp.app);
    const secret = (JSON.parse(read("oauth-clients.json")) as Record<string, string>)["lab-client"]!;
    const viaOauth = await cp.call("POST", `/api/kafka/topics/${topic.id}/playground`, {
      cookie: pavel,
      body: {
        applicationId: "application_platform",
        accessId: oauth.items[0].id,
        action: "consume",
        clientId: "lab-client",
        clientSecret: secret,
        position: { kind: "latest", count: 5 },
      },
    });
    expect(await created(viaOauth, 200)).toMatchObject({ items: [{ partition: 1, offset: 0, key: "k1" }] });
    const wrong = await cp.call("POST", `/api/kafka/topics/${topic.id}/playground`, {
      cookie: pavel,
      body: { applicationId: "application_platform", accessId: oauth.items[0].id, action: "consume", clientId: "lab-client", clientSecret: "wrong", position: { kind: "earliest" } },
    });
    expect(wrong.status).toBe(502);
    expect((await wrong.json()).stage).toBe("auth");

    // The cluster's DESCRIBE came with the grants, and is the principal's for good.
    const cluster = (await rest(`/acls?resource_type=CLUSTER&principal=${encodeURIComponent(`User:${principal}`)}`)).data;
    expect(cluster.map((a) => `${a.resource_name} ${a.operation}`)).toContain("kafka-cluster DESCRIBE");

    // Revoking the parents takes their companions; a companion is not revoked on its own.
    const describe = grants.find((g) => g.operation === "describe")!;
    expect((await cp.call("DELETE", `/api/kafka/access/${describe.id}`, { cookie: pavel })).status).toBe(409);
    for (const item of [readGrant, write, ...(oauth.items as typeof grants).filter((g) => g.operation === "read")])
      expect((await cp.call("DELETE", `/api/kafka/access/${item.id}`, { cookie: pavel })).status).toBe(200);
    await runKafkaBroker(cp.app);
    expect(stateOf("kafka_access", describe.id)).toBe("revoked");
    for (const p of [principal, "lab-client"]) {
      const left = (await rest(`/acls?principal=${encodeURIComponent(`User:${p}`)}`)).data.filter(
        (a) => a.resource_name === topic.name || a.resource_name === grants[0]!.groupId,
      );
      expect(left).toEqual([]);
    }

    // A binding made outside the portal is swept with the topic, so a topic of the same name later
    // does not inherit it.
    const outside = await fetch(`${REST}/v3/clusters/${read("cluster-id").trim()}/acls`, {
      method: "POST",
      tls: { ca: read("ca.crt"), cert: read("portal-admin.crt"), key: read("portal-admin.key") },
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ resource_type: "TOPIC", resource_name: topic.name, pattern_type: "LITERAL", principal: "User:CN=outside", host: "*", operation: "READ", permission: "ALLOW" }),
    });
    expect(outside.status).toBe(201);
    expect((await cp.call("DELETE", `/api/kafka/topics/${topic.id}`, { cookie: pavel })).status).toBe(200);
    await runKafkaBroker(cp.app);
    expect((await rest(`/topics/${topic.name}`)).data).toEqual([]);
    expect((await rest(`/acls?resource_type=TOPIC&resource_name=${encodeURIComponent(topic.name)}`)).data).toEqual([]);
  }, 90_000);

  // What the portal tells its own topic by is a pair of size settings read back from the broker
  // (kafka-workspace, "A stage names a Kafka REST Proxy"), so the real proxy has to answer them.
  test("a topic whose create was never confirmed is taken off the broker when it is deleted", async () => {
    const pavel = await cp.login("pavel");
    const alice = await cp.login("alice");
    await created(await cp.call("POST", "/api/trust/anchors", { cookie: alice, body: { environment: "test", name: "kafka-lab-ca", pem: read("ca.crt") } }));
    const superUser = await created(
      await cp.call("POST", "/api/certificates", {
        cookie: alice,
        body: { environment: "test", applicationId: "platform", name: "kafka-super-user", certPem: read("portal-admin.crt"), keyPem: read("portal-admin.key") },
      }),
    );
    await created(
      await cp.call("POST", "/api/kafka/proxy/shared", {
        cookie: alice,
        headers: { "idempotency-key": `lab-${Math.random()}` },
        body: { environment: "test", backendUrl: REST, clusterId: read("cluster-id").trim(), certificateId: superUser.id },
      }),
      202,
    );
    runDueJobs(cp.app);
    const topic = await created(
      await cp.call("POST", "/api/kafka/topics", {
        cookie: pavel,
        body: {
          applicationId: "application_platform",
          displayName: `Lab Lost ${Math.random().toString(36).slice(2, 8)}`,
          domain: "Sales",
          schemaType: "json",
          schemaDefinition: JSON.stringify({ type: "object" }),
          partitions: 1,
          retentionDays: 1,
        },
      }),
      202,
    );
    await runKafkaBroker(cp.app);
    expect((await rest(`/topics/${topic.name}`)).topic_name).toBe(topic.name);

    // An administrator's list of what else the broker holds: never the portal's own topic.
    const unowned = await created(await cp.call("GET", "/api/kafka/unowned", { cookie: alice }));
    expect(unowned.stages).toEqual([{ environment: "test", error: null }]);
    expect(unowned.items.map((t: { name: string }) => t.name)).not.toContain(topic.name);

    // As a create whose answer was lost leaves the row.
    cp.app.db.run("UPDATE kafka_topic SET broker_claim=4, state='provisioning' WHERE id=?", [topic.id]);
    expect((await cp.call("DELETE", `/api/kafka/topics/${topic.id}`, { cookie: pavel })).status).toBe(200);
    await runKafkaBroker(cp.app);
    expect((await rest(`/topics/${topic.name}`)).data).toEqual([]);
  }, 60_000);
});
