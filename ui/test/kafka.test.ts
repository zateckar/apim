import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  HISTORY_BYTES,
  HISTORY_ENTRY_BYTES,
  HISTORY_LIMIT,
  appendHistory,
  certificatesFor,
  clearPlaygroundHistory,
  companionRows,
  fitEntry,
  grantSections,
  headerText,
  historyKey,
  historyWriter,
  matchesSearch,
  mibToBytes,
  openingStage,
  readHistory,
  sizeFallbackReason,
  splitPublishedSubscribed,
  stageAction,
  topicListRows,
  topicSizeCheck,
  validKafkaRecord,
  withAutomatic,
  type GrantRow,
  type HistoryEntry,
  type KafkaLimits,
  type TopicRow,
} from "../src/lib/kafka.ts";
import { MIB, TOPIC_SIZES, schemaCheck } from "../../shared/kafka.ts";

describe("companions (kafka-workspace, Companions follow their parent)", () => {
  test("fold into one row per application and principal, in the operations' order", () => {
    const rows = companionRows([
      grant({ id: "1", operation: "delete", principal: "CN=A" }),
      grant({ id: "2", operation: "describe", principal: "CN=A" }),
      grant({ id: "3", operation: "describe", principal: "CN=B" }),
      grant({ id: "4", operation: "describe", principal: "CN=A", applicationId: "application_platform" }),
    ]);
    expect(rows.map((r) => [r.applicationId, r.principal, r.operations.join(",")])).toEqual([
      ["application_orders", "CN=A", "describe,delete"],
      ["application_orders", "CN=B", "describe"],
      ["application_platform", "CN=A", "describe"],
    ]);
  });
});

describe("topic size (kafka-workspace, Topic size limits and cluster capacity gate)", () => {
  const unreadable: KafkaLimits = {
    environment: "test",
    capacityChecked: true,
    capacity: null,
    capacityReason: "The cluster's free space cannot be read right now.",
  };
  const roomy = (available: number): KafkaLimits => ({
    ...unreadable,
    capacity: { available, total: available * 2, asOf: "2026-12-11T00:00:00Z" },
    capacityReason: null,
  });

  test("the cap is 250 MiB, or 16 000 MiB shared by every partition replica, and segments are half", () => {
    const l = topicSizeCheck({ partitions: 32, replication: 2, retentionBytes: 250 * MIB, minInsyncReplicas: null }, 0, null);
    expect(l.limit).toBe(250 * MIB);
    expect(l.segment).toBe(125 * MIB);
    expect(l.footprint).toBe(375 * MIB * 64);
    expect(l.problem).toBeNull();
    const big = topicSizeCheck({ partitions: 60, replication: 3, retentionBytes: 250 * MIB, minInsyncReplicas: null }, 0, null);
    expect(big.limit).toBe(Math.floor((16_000 / 180) * MIB));
    expect(big.problem).toContain("at most 88.8 MiB per partition");
    // The shown limit, typed back in, is accepted.
    expect(topicSizeCheck({ partitions: 60, replication: 3, retentionBytes: mibToBytes("88.8"), minInsyncReplicas: null }, 0, null).problem).toBeNull();
    expect(topicSizeCheck({ partitions: 1, replication: 1, retentionBytes: 15 * MIB, minInsyncReplicas: null }, 0, null).problem).toContain("at least 16 MiB");
  });

  test("min.insync.replicas leaves one replica that may be down", () => {
    expect(topicSizeCheck({ partitions: 8, replication: 3, retentionBytes: null, minInsyncReplicas: 3 }, 0, null).problem).toContain("1–2");
    expect(topicSizeCheck({ partitions: 8, replication: 1, retentionBytes: null, minInsyncReplicas: 1 }, 0, null).problem).toBeNull();
  });

  test("the cluster's room is asked only when the change adds bytes, and only of a checked stage", () => {
    const shape = { partitions: 8, replication: 2, retentionBytes: 250 * MIB, minInsyncReplicas: null };
    expect(topicSizeCheck(shape, 6_000 * MIB, roomy(5_000 * MIB)).problem).toContain("has 5000 MiB free and this needs 6000 MiB");
    expect(topicSizeCheck(shape, 6_000 * MIB, roomy(7_000 * MIB)).problem).toBeNull();
    expect(topicSizeCheck(shape, -1, roomy(0)).problem).toBeNull();
    expect(topicSizeCheck(shape, 6_000 * MIB, { ...roomy(0), capacityChecked: false }).problem).toBeNull();
  });

  test("while free space cannot be read only S is offered", () => {
    expect(sizeFallbackReason(TOPIC_SIZES.S, unreadable)).toBeNull();
    expect(sizeFallbackReason(TOPIC_SIZES.M, unreadable)).toContain("Only size S");
    expect(sizeFallbackReason(TOPIC_SIZES.L, roomy(1))).toBeNull();
    expect(sizeFallbackReason(TOPIC_SIZES.L, null)).toBeNull();
    expect(topicSizeCheck({ ...TOPIC_SIZES.M, minInsyncReplicas: null }, 1, unreadable).problem).toContain("only size S");
  });

  test("MiB typed into a field", () => {
    expect(mibToBytes("250")).toBe(250 * MIB);
    expect(mibToBytes("")).toBeNull();
    expect(mibToBytes("-1")).toBeNull();
    expect(mibToBytes("x")).toBeNull();
  });
});

/**
 * The Kafka workspace's decisions (kafka-workspace, kafka-playground) — the parts that are rules
 * rather than markup: what a list row is, which side of the list a topic is on, what Stage does,
 * which certificate proves a principal, and what the playground's history keeps.
 */

const CHAIN = ["dev", "test", "prod"];
const source = (...path: string[]) => readFileSync(join(import.meta.dir, "..", "src", ...path), "utf8");

function topic(over: Partial<TopicRow>): TopicRow {
  return {
    id: "t",
    name: "sales_orders_platform-apis_order-created_v1",
    environment: "dev",
    state: "ready",
    applicationId: "application_platform",
    applicationName: "Platform APIs",
    canEdit: true,
    displayName: "Order created",
    version: "v1",
    family: "sales_orders_platform-apis_order-created",
    partitions: 8,
    replication: 2,
    retentionDays: 1,
    retentionBytes: 250 * MIB,
    segmentBytes: 125 * MIB,
    minInsyncReplicas: null,
    schemaType: "json",
    schemaDefinition: "{}",
    schemaVersion: 1,
    compatibility: null,
    subject: "x-value",
    description: "",
    wikiLink: null,
    domain: "Sales",
    subdomain: "Orders",
    certificateId: null,
    consumers: 0,
    apiResourceId: null,
    apiPublished: false,
    apiBlockers: [],
    ...over,
  };
}

function grant(over: Partial<GrantRow>): GrantRow {
  return {
    id: "g",
    topicId: "t",
    topicName: "n",
    topicDisplayName: null,
    environment: "dev",
    applicationId: "application_orders",
    applicationName: "Orders",
    publisher: "application_platform",
    principal: "CN=a",
    authType: "mtls",
    operation: "read",
    groupId: null,
    requestId: "g",
    state: "active",
    purpose: "p",
    createdAt: "",
    ...over,
  };
}

describe("the topic list", () => {
  const rows = [
    topic({ id: "d1", environment: "dev" }),
    topic({ id: "t1", environment: "test" }),
    topic({ id: "d2", environment: "dev", name: "sales_orders_platform-apis_order-created_v2", version: "v2", displayName: "Order created (v2)" }),
    topic({ id: "gone", environment: "prod", state: "deleted" }),
    topic({ id: "o1", applicationId: "application_orders", applicationName: "Orders", family: "other", name: "other_v1", displayName: "Other" }),
  ];

  test("is one row per topic family, its versions newest first, a deleted stage left out", () => {
    const list = topicListRows(rows);
    const orders = list.find((row) => row.applicationId === "application_platform")!;
    expect(orders.versions.map((v) => v.version)).toEqual(["v2", "v1"]);
    expect([...orders.versions[1]!.rows.keys()]).toEqual(["dev", "test"]);
    // The newest version names the row.
    expect(orders.displayName).toBe("Order created (v2)");
  });

  test("opens a version where the reader is looking, or the furthest stage it has reached", () => {
    const v1 = topicListRows(rows).find((row) => row.applicationId === "application_platform")!.versions[1]!;
    expect(openingStage(v1, CHAIN, "dev")).toBe("dev");
    expect(openingStage(v1, CHAIN, "prod")).toBe("test");
  });

  test("published is what the application owns; subscribed is what it holds a live grant on", () => {
    const list = topicListRows(rows);
    const orders = splitPublishedSubscribed(list, [grant({ topicId: "d1" })], "application_orders");
    expect(orders.published.map((row) => row.displayName)).toEqual(["Other"]);
    expect(orders.subscribed.map((row) => row.applicationId)).toEqual(["application_platform"]);
    const revoked = splitPublishedSubscribed(list, [grant({ topicId: "d1", state: "revoked" })], "application_orders");
    expect(revoked.subscribed).toEqual([]);
  });

  test("a subscribed row offers only the versions the application holds a grant on", () => {
    const { subscribed } = splitPublishedSubscribed(topicListRows(rows), [grant({ topicId: "t1" })], "application_orders");
    expect(subscribed[0]!.versions.map((v) => v.version)).toEqual(["v1"]);
  });

  test("the search covers titles, names, owners and domains", () => {
    const row = topicListRows(rows)[0]!;
    expect(matchesSearch(row, "platform")).toBe(true);
    expect(matchesSearch(row, "SALES")).toBe(true);
    expect(matchesSearch(row, "nothing-like-it")).toBe(false);
  });
});

describe("grants and stages", () => {
  test("a grant list splits into READ, WRITE and the rest, live grants only", () => {
    const sections = grantSections([
      grant({ id: "r" }),
      grant({ id: "w", operation: "write" }),
      grant({ id: "d", operation: "describe" }),
      grant({ id: "x", operation: "delete", state: "revoked" }),
    ]);
    expect(sections.read.map((g) => g.id)).toEqual(["r"]);
    expect(sections.write.map((g) => g.id)).toEqual(["w"]);
    expect(sections.other.map((g) => g.id)).toEqual(["d"]);
  });

  test("Describe comes with Read or Write, Delete with Write, and nothing comes alone", () => {
    expect(withAutomatic(["read"])).toEqual(["read", "describe"]);
    expect(withAutomatic(["write"])).toEqual(["write", "describe", "delete"]);
    expect(withAutomatic(["write", "read"])).toEqual(["read", "write", "describe", "delete"]);
    expect(withAutomatic([])).toEqual([]);
    expect(withAutomatic(["describe", "delete"])).toEqual([]);
  });

  test("Stage names the next stage, and says why it cannot when it cannot", () => {
    const here = topic({});
    expect(stageAction(here, CHAIN, new Set(["dev"]))).toEqual({ next: "test", reason: null });
    expect(stageAction(here, CHAIN, new Set(["dev", "test"])).reason).toContain("Already there");
    expect(stageAction({ ...here, state: "provisioning" }, CHAIN, new Set(["dev"])).reason).toContain("still being created");
    expect(stageAction({ ...here, canEdit: false }, CHAIN, new Set(["dev"])).reason).toContain("owner");
    expect(stageAction({ ...here, environment: "prod" }, CHAIN, new Set(["dev", "test", "prod"]))).toEqual({ next: null, reason: null });
  });

  test("the certificate that proves an mTLS principal is the application's own, unexpired, with that subject", () => {
    const certs = [
      { id: "a", applicationId: "application_orders", expired: false, subject: "O=SKODA AUTO a.s., CN=ABC" },
      { id: "b", applicationId: "application_orders", expired: true, subject: "CN=ABC,O=SKODA AUTO a.s." },
      { id: "c", applicationId: "application_platform", expired: false, subject: "CN=ABC,O=SKODA AUTO a.s." },
      { id: "d", applicationId: "application_orders", expired: false, subject: "CN=XYZ,O=SKODA AUTO a.s." },
    ];
    expect(certificatesFor(certs, "application_orders", "CN=ABC,O=SKODA AUTO a.s.").map((c) => c.id)).toEqual(["a"]);
  });

  test("a schema is checked in its own language before Next or Save", () => {
    expect(schemaCheck("json", '{"type":"object"}')).toEqual({ level: "ok", message: "Valid JSON" });
    expect(schemaCheck("json", '{"unevaluatedProperties":false}').message).toContain("unevaluatedProperties");
    expect(schemaCheck("avro", "{").level).toBe("error");
    expect(schemaCheck("protobuf", "").level).toBe("error");
  });
});

describe("the playground's history", () => {
  const memory = () => {
    const store = new Map<string, string>();
    return { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), store };
  };
  const entry = (id: string): HistoryEntry => ({
    id,
    at: "2026-01-01T00:00:00Z",
    topic: "t",
    environment: "dev",
    action: "consume",
    principal: "CN=a",
    operation: "read",
    request: { certificate: "orders-client" },
    ok: true,
    summary: "1 message",
    response: { items: [] },
  });

  test("is newest first, capped, and survives a store it cannot parse", () => {
    const storage = memory();
    for (let i = 0; i < HISTORY_LIMIT + 5; i++) appendHistory(storage, "k", entry(String(i)));
    const kept = readHistory(storage, "k");
    expect(kept).toHaveLength(HISTORY_LIMIT);
    expect(kept[0]!.id).toBe(String(HISTORY_LIMIT + 4));
    storage.setItem("k", "{not json");
    expect(readHistory(storage, "k")).toEqual([]);
  });

  test("never holds a credential: the request names the certificate, not its material", () => {
    const text = source("portal", "kafka-playground.tsx");
    expect(text).toContain("certificate: chosenCertificate.name");
    expect(text).not.toMatch(/keyPem|certPem/);
    // An OAuth client's secret goes with the one request that needs it (kafka-playground, "An OAuth
    // grant is used") — into the body posted, never into what the history keeps.
    const request = text.split("const request: Record<string, unknown> =")[1]!.split("void w.run")[0]!;
    const entry = text.split("const entry: HistoryEntry = {")[1]!.split("};")[0]!;
    expect(request).not.toContain("clientSecret");
    expect(entry).not.toContain("clientSecret");
    expect(text).not.toMatch(/(localStorage|sessionStorage)\.setItem\([^)]*clientSecret/);
    expect(text.match(/clientSecret/g)!.length).toBeLessThanOrEqual(4);
  });
});

describe("the playground's history, bounded and scoped (review 2026-12-11 §W13)", () => {
  const store = () => {
    const map = new Map<string, string>();
    return {
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => void map.set(k, v),
      removeItem: (k: string) => void map.delete(k),
      key: (i: number) => [...map.keys()][i] ?? null,
      get length() {
        return map.size;
      },
      map,
    };
  };
  const entry = (id: string, response: unknown = { items: [] }): HistoryEntry => ({
    id,
    at: "2026-01-01T00:00:00Z",
    topic: "t",
    environment: "dev",
    action: "consume",
    principal: "CN=a",
    operation: "read",
    request: { position: { kind: "latest", count: 20 } },
    ok: true,
    summary: "1 message",
    response,
  });

  test("keeps the result available when browser storage is blocked", () => {
    expect(readHistory(null, "k")).toEqual([]);
    expect(historyWriter(null, "k")(entry("one"))).toEqual([entry("one")]);
    clearPlaygroundHistory(null);
  });

  test("ignores malformed history metadata without losing usable entries", () => {
    const storage = store();
    storage.setItem("k", JSON.stringify([null, { ...entry("a"), summary: {} }, { ...entry("b"), at: "bad" }, entry("ok")]));
    expect(readHistory(storage, "k")).toEqual([entry("ok")]);
  });

  test("distinguishes empty reads, missing records and acknowledged writes in saved responses", () => {
    const storage = store();
    const record = { partition: 0, offset: 0, timestamp: null, key: null, value: "x", headers: [] };
    const write = { ...entry("write", { record }), action: "produce", operation: "write" };
    storage.setItem("k", JSON.stringify([
      entry("empty"), entry("missing", {}), entry("bad", {items: [null]}), write,
      { ...write, id: "missing-ack", response: { items: [] } },
      { ...write, id: "invalid-ack", response: { record: { ...record, offset: -1 } } },
    ]));
    expect(readHistory(storage, "k").map(e => e.ok)).toEqual([true, null, null, true, null, null]);
  });

  test("a header without a value and one that is not text are records too, and read as what they are", () => {
    const headers = [{ key: "tag", value: "a" }, { key: "tag", value: null }, { key: "id", value: "/wE=", valueEncoding: "base64" as const }];
    expect(validKafkaRecord({ partition: 0, offset: 0, timestamp: null, key: null, value: "x", headers })).toBe(true);
    expect(headers.map(headerText)).toEqual(["tag=a", "tag (null)", "id=/wE= (base64)"]);
  });

  test("the key names the signed-in user, the application, the stage and the topic", () => {
    const key = historyKey("u1", "app-a", "test", "orders.v1");
    expect(historyKey("u2", "app-a", "test", "orders.v1")).not.toBe(key);
    expect(historyKey("u1", "app-b", "test", "orders.v1")).not.toBe(key);
    expect(historyKey("u1", "app-a", "prod", "orders.v1")).not.toBe(key);
    expect(historyKey("u1", "app-a", "test", "orders.v2")).not.toBe(key);
    expect(historyKey("u1", "app-a", "test", "orders.v1")).toBe(key);
  });

  test("a response too large for an entry keeps what was asked and what came of it, not its bodies", () => {
    const big = entry("big", { items: Array.from({ length: 500 }, (_, i) => ({ offset: i, value: "x".repeat(1024) })) });
    const kept = fitEntry(big);
    expect(kept.omitted).toBe(true);
    expect(kept.response).toBeNull();
    expect(kept.ok).toBe(true);
    expect(kept.summary).toBe("1 message");
    expect(JSON.stringify(kept).length).toBeLessThanOrEqual(HISTORY_ENTRY_BYTES);
    expect(fitEntry(entry("small"))).toEqual(entry("small"));
  });

  test("the whole history is capped in bytes too, and the oldest entries go first", () => {
    const storage = store();
    const key = historyKey("u1", "app-a", "test", "t");
    const big = { items: [{ partition: 0, offset: 0, timestamp: null, key: null, headers: [], value: "y".repeat(12 * 1024) }] };
    for (let i = 0; i < HISTORY_LIMIT; i++) appendHistory(storage, key, entry(String(i), big));
    const kept = readHistory(storage, key);
    expect(JSON.stringify(kept).length).toBeLessThanOrEqual(HISTORY_BYTES);
    expect(kept.length).toBeLessThan(HISTORY_LIMIT);
    expect(kept[0]!.id).toBe(String(HISTORY_LIMIT - 1));
  });

  test("a reply from before logout cannot recreate history after a new login", () => {
    const storage = store();
    const key = historyKey("u1", "app-a", "test", "t");
    const old = historyWriter(storage, key);
    old(entry("before"));
    clearPlaygroundHistory(storage);
    expect(old(entry("late"))).toBeNull();
    expect(readHistory(storage, key)).toEqual([]);
    historyWriter(storage, key)(entry("new"));
    expect(old(entry("later"))).toBeNull();
    expect(readHistory(storage, key)).toEqual([entry("new")]);
  });

  test("sign-out clears every playground history in the browser and nothing else", () => {
    const storage = store();
    appendHistory(storage, historyKey("u1", "app-a", "test", "t"), entry("1"));
    appendHistory(storage, historyKey("u2", "app-b", "prod", "t"), entry("2"));
    storage.setItem("portal-application", "app-a");
    clearPlaygroundHistory(storage);
    expect([...storage.map.keys()]).toEqual(["portal-application"]);
  });

  test("the screen takes its key from the signed-in user and the application, and clears on sign-out", () => {
    const text = source("portal", "kafka-playground.tsx");
    expect(text).toContain("historyKey(s.user.id, s.application, topic.environment, topic.name)");
    expect(text).toContain("current.current === storageKey");
    expect(text).toContain("historyWriter(browserStorage(), storageKey)");
    expect(source("portal", "Portal.tsx")).toContain("await signOut()");
    expect(source("App.tsx")).toContain("await signOut()");
    expect(source("api.ts")).toContain("clearPlaygroundHistory(browserStorage())");
  });
});

describe("the screens", () => {
  test("the list is not narrowed by the shell's environment; each row says where it is", () => {
    const list = source("portal", "kafka.tsx").split("export function KafkaTopics")[1]!.split("function TopicListEntry")[0]!;
    expect(list).not.toContain("s.environment");
  });

  test("the Kafka screens walk Kafka's stages, TEST and PROD, never the API chain with its DEV", () => {
    // kafka-workspace, "Kafka has its own stages": a DEV chevron, a DEV wizard or a PROD confirm
    // measured against the API chain's last stage would all be about a cluster that does not exist.
    for (const file of ["kafka.tsx", "kafka-playground.tsx"]) {
      expect(source("portal", file), file).not.toMatch(/meta\.chain\b/);
    }
    const shell = source("portal", "Portal.tsx");
    expect(shell).toContain("kafkaScreen || environmentSlot ? s.meta.kafkaChain : s.meta.chain");
    // From the route table's one predicate, not a list of ids in the shell: the list missed a
    // proxy's own page, which offered DEV (ui-review, Kafka proxy). Which routes it answers for is
    // asserted in routes.test.ts.
    expect(shell).toContain("onKafkaStages(route)");
    expect(shell).not.toContain('route.id === "kafka-proxy"');
  });

  test("the proxy screen still offers no topic creation — that is Kafka Topics'", () => {
    expect(source("portal", "processes.tsx")).not.toContain("export function Kafka(");
  });
});
