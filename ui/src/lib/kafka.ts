/**
 * The Kafka workspace's decisions (kafka-workspace, kafka-playground), apart from the markup so
 * they are tested rather than read out of JSX: how topic rows become list rows, what a grant list
 * splits into, what the stage button does, which certificate proves a principal, and the
 * playground's request history.
 */

import {
  MIB,
  TOPIC_OPERATIONS,
  TOPIC_SIZE_RULES,
  capacityError,
  dnMatches,
  footprintBytes,
  retentionLimitBytes,
  segmentBytesFor,
  sizeLimitError,
  type KafkaCapacity,
  type TopicShape,
} from "../../../shared/kafka";

export interface TopicRow {
  id: string;
  name: string;
  environment: string;
  state: string;
  /** Whether this stage's broker is simulated; `false` where the stage names a real one (kafka-workspace). */
  simulated?: boolean;
  applicationId: string;
  applicationName: string;
  canEdit: boolean;
  displayName: string;
  version: string | null;
  family: string;
  partitions: number;
  replication: number;
  retentionDays: number | null;
  /** The cap per partition, or `null` for a topic from before the rule (kafka-workspace). */
  retentionBytes: number | null;
  segmentBytes: number | null;
  minInsyncReplicas: number | null;
  schemaType: string | null;
  schemaDefinition: string | null;
  schemaVersion: number;
  compatibility: string | null;
  subject: string;
  description: string;
  wikiLink: string | null;
  domain: string | null;
  subdomain: string | null;
  certificateId: string | null;
  consumers: number;
  apiResourceId: string | null;
  apiPublished: boolean;
  apiBlockers: string[];
}

/** The topics on the real brokers that no application owns, and which stages were asked. */
export interface UnownedTopicList {
  stages: Array<{ environment: string; error: string | null }>;
  items: Array<{ environment: string; name: string; partitions: number; replication: number; internal: boolean }>;
}

export interface GrantRow {
  id: string;
  topicId: string;
  topicName: string;
  topicDisplayName: string | null;
  environment: string;
  applicationId: string;
  applicationName: string | null;
  publisher: string;
  principal: string | null;
  authType: string | null;
  operation: string;
  groupId: string | null;
  requestId: string;
  state: string;
  purpose: string;
  createdAt: string;
  /** A DESCRIBE or DELETE that came with its parent grant; one asked for on its own is not (§K2). */
  companion?: boolean;
}

/** Access that is live or on its way — what a list of "who may use this" shows. */
export const LIVE_GRANT = ["pending", "activating", "active", "revoking"];

/** One version of a topic, across the stages it is in. */
export interface TopicVersion {
  version: string;
  name: string;
  /** Stage → that stage's row, for the stages it exists in (deleted rows left out, ones the broker still holds kept). */
  rows: Map<string, TopicRow>;
}

/** One list row: a topic family — every version of one topic under one owner. */
export interface TopicListRow {
  key: string;
  applicationId: string;
  applicationName: string;
  displayName: string;
  /** Latest first. */
  versions: TopicVersion[];
}

function versionNumber(version: string): number {
  return Number(/\d+/.exec(version)?.[0] ?? 0);
}

/**
 * Topic rows into list rows: one per family per owner, its versions newest first, each version's
 * stages keyed by environment. A name written before the convention has no version and is its own
 * family, shown as `—` in the picker.
 */
export function topicListRows(items: readonly TopicRow[]): TopicListRow[] {
  const families = new Map<string, TopicListRow>();
  for (const row of items) {
    if (row.state === "deleted") continue;
    const key = `${row.applicationId}/${row.family}`;
    const family =
      families.get(key) ??
      families
        .set(key, { key, applicationId: row.applicationId, applicationName: row.applicationName, displayName: row.displayName, versions: [] })
        .get(key)!;
    const label = row.version ?? "—";
    let version = family.versions.find((v) => v.version === label);
    if (!version) {
      version = { version: label, name: row.name, rows: new Map() };
      family.versions.push(version);
    }
    version.rows.set(row.environment, row);
  }
  for (const family of families.values()) {
    family.versions.sort((a, b) => versionNumber(b.version) - versionNumber(a.version));
    // The newest version names the row: a display name edited in v2 is the one people now use.
    const newest = family.versions[0]!;
    family.displayName = [...newest.rows.values()][0]?.displayName ?? family.displayName;
  }
  return [...families.values()].sort((a, b) => a.displayName.localeCompare(b.displayName));
}

/** The stage a version's row opens on: the one the reader is looking at when it is there, else the furthest. */
export function openingStage(version: TopicVersion, chain: readonly string[], current: string): string {
  if (version.rows.has(current)) return current;
  return [...chain].reverse().find((environment) => version.rows.has(environment)) ?? chain[0]!;
}

/**
 * Which families an application sees on each side of the list: the ones it publishes, and the ones
 * it holds a live grant on without owning them. A subscribed row carries only the versions it holds
 * a grant on — a consumer of v1 opened on v2 saw a version it cannot read and a Test in Playground
 * that led to no grant.
 */
export function splitPublishedSubscribed(
  rows: readonly TopicListRow[],
  grants: readonly GrantRow[],
  application: string,
): { published: TopicListRow[]; subscribed: TopicListRow[] } {
  const held = new Set(
    grants.filter((g) => g.applicationId === application && LIVE_GRANT.includes(g.state)).map((g) => g.topicId),
  );
  const subscribed: TopicListRow[] = [];
  for (const row of rows) {
    if (row.applicationId === application) continue;
    const versions = row.versions.filter((version) => [...version.rows.values()].some((topic) => held.has(topic.id)));
    if (versions.length) subscribed.push({ ...row, versions });
  }
  return { published: rows.filter((row) => row.applicationId === application), subscribed };
}

/** Case-insensitive, over what a reader would type: the title, the name, the owner, the domain. */
export function matchesSearch(row: TopicListRow, term: string): boolean {
  const needle = term.trim().toLowerCase();
  if (!needle) return true;
  const topics = row.versions.flatMap((version) => [...version.rows.values()]);
  return [row.displayName, row.applicationName, ...topics.flatMap((t) => [t.name, t.domain ?? "", t.subdomain ?? ""])]
    .join(" ")
    .toLowerCase()
    .includes(needle);
}

/**
 * A grant list in the three sections the Subscriptions tab draws: READ (with its group), WRITE, and
 * the DESCRIBE and DELETE grants that ride along with them. Live grants only.
 */
export function grantSections(grants: readonly GrantRow[]): { read: GrantRow[]; write: GrantRow[]; other: GrantRow[] } {
  const live = grants.filter((g) => LIVE_GRANT.includes(g.state));
  return {
    read: live.filter((g) => g.operation === "read"),
    write: live.filter((g) => g.operation === "write"),
    other: live.filter((g) => g.operation === "describe" || g.operation === "delete"),
  };
}

/** One principal's companion grants, folded into one row: they carry no state of their own. */
export interface CompanionRow {
  key: string;
  applicationId: string;
  applicationName: string | null;
  principal: string | null;
  authType: string | null;
  operations: string[];
}

/**
 * The Delete / Describe section (kafka-workspace, "Companions follow their parent"): one row per
 * application and principal, its companion operations as a list in a fixed order. No state and no
 * action — a companion goes with the parent grant it came with.
 */
export function companionRows(other: readonly GrantRow[]): CompanionRow[] {
  const rows = new Map<string, CompanionRow>();
  for (const g of other) {
    const key = `${g.applicationId}|${g.principal ?? ""}`;
    const row = rows.get(key) ?? {
      key,
      applicationId: g.applicationId,
      applicationName: g.applicationName,
      principal: g.principal,
      authType: g.authType,
      operations: [],
    };
    if (!row.operations.includes(g.operation)) row.operations.push(g.operation);
    rows.set(key, row);
  }
  return [...rows.values()].map((row) => ({
    ...row,
    operations: TOPIC_OPERATIONS.filter((op) => row.operations.includes(op)),
  }));
}

/**
 * What "Stage to …" does on a topic in one stage, or why it cannot: the next stage along the chain,
 * refused while the topic is still being created here and once the next stage already has it.
 */
export function stageAction(
  topic: Pick<TopicRow, "state" | "canEdit" | "environment">,
  chain: readonly string[],
  present: ReadonlySet<string>,
): { next: string | null; reason: string | null } {
  const next = chain[chain.indexOf(topic.environment) + 1] ?? null;
  if (!next) return { next: null, reason: null };
  // Staging further is offered only where there is a stage after that one: PROD is the last, and the
  // sentence sent people there to do what nobody can (ui-review M, Kafka Topic).
  if (present.has(next))
    return { next, reason: chain.at(-1) === next ? `Already in ${next.toUpperCase()}.` : "Already there — switch to it to stage it further." };
  if (!topic.canEdit) return { next, reason: "Only the topic's owner can stage it." };
  if (topic.state !== "ready") return { next, reason: "The topic is still being created here." };
  return { next, reason: null };
}

/** `GET /api/kafka/limits`: the stage's budget, and its free space or why that cannot be read. */
export interface KafkaLimits {
  environment: string;
  /** `false` for a simulated stage, which has no disks and is held to the budget only. */
  capacityChecked: boolean;
  capacity: KafkaCapacity | null;
  capacityReason: string | null;
}

/**
 * What a topic of this shape would be, and why it cannot (kafka-workspace, "Topic size limits and
 * cluster capacity gate"): the same two checks the server makes, so the wizard and the edit page
 * say it before the request does. `added` is what the change puts on the cluster's disks — the
 * whole footprint for a new topic, the growth for an edit — and nothing is asked of the cluster
 * while the limits have not loaded or the change frees space.
 */
export function topicSizeCheck(
  shape: TopicShape,
  added: number,
  limits: KafkaLimits | null | undefined,
): { limit: number; segment: number | null; footprint: number | null; problem: string | null } {
  const limit = retentionLimitBytes(shape.partitions, shape.replication);
  const bytes = shape.retentionBytes;
  const problem =
    sizeLimitError(shape) ??
    (limits && limits.capacityChecked && added > 0 ? capacityError(shape, added, limits.capacity) : null);
  return {
    limit,
    segment: bytes === null ? null : segmentBytesFor(bytes),
    footprint: bytes === null ? null : footprintBytes(bytes, shape.partitions, shape.replication),
    problem,
  };
}

/** Whether a preset is beyond what the stage allows while its free space cannot be read. */
export function sizeFallbackReason(
  size: { partitions: number; replication: number },
  limits: KafkaLimits | null | undefined,
): string | null {
  if (!limits || !limits.capacityChecked || limits.capacity) return null;
  const { partitions, replication } = TOPIC_SIZE_RULES.fallback;
  return size.partitions > partitions || size.replication > replication
    ? `Only size S while the cluster's free space cannot be read.`
    : null;
}

/** MiB typed into a field, as the whole bytes the server takes; `null` for anything not a positive number. */
export function mibToBytes(text: string): number | null {
  const mib = Number(text);
  return text.trim() && Number.isFinite(mib) && mib > 0 ? Math.floor(mib * MIB) : null;
}

/**
 * What a request from the Subscribe To Topic modal asks for: the operations chosen — Read and
 * Write — and the ones that come with them, Describe with either and Delete with Write
 * (kafka-workspace, "Access is asked for in the portal").
 */
export function withAutomatic(chosen: readonly string[]): string[] {
  const out = new Set<string>(chosen.filter((op) => op === "read" || op === "write"));
  if (out.size > 0) out.add("describe");
  if (out.has("write")) out.add("delete");
  return TOPIC_OPERATIONS.filter((op) => out.has(op));
}

/** The certificates that prove an mTLS principal: the application's own, here, unexpired, with that subject. */
export function certificatesFor<T extends { subject: string; applicationId: string; expired: boolean }>(
  certificates: readonly T[],
  application: string,
  principal: string,
): T[] {
  return certificates.filter((c) => c.applicationId === application && !c.expired && dnMatches(c.subject, principal));
}

// ------------------------------------------------------------------------------ request history

export interface KafkaRecord {
  partition: number;
  offset: number;
  key: string | null;
  /** In the record's order, repeats and all; a null value is a header without one. */
  headers: Array<{ key: string; value: string | null; valueEncoding?: "base64" }>;
  value: string;
  /** base64 when the bytes are not UTF-8 — an Avro or Protobuf value with its schema-id frame. */
  valueEncoding?: "utf8" | "base64";
  /** The value is longer than the preview the control plane returns. */
  valueTruncated?: boolean;
  timestamp: string | null;
}

export function validKafkaRecord(value: unknown): value is KafkaRecord {
  const r = value as Partial<KafkaRecord> | null;
  return !!r && Number.isInteger(r.partition) && r.partition! >= 0 && Number.isInteger(r.offset) && r.offset! >= 0 &&
    (r.key === null || typeof r.key === "string") && typeof r.value === "string" &&
    (r.timestamp === null || (typeof r.timestamp === "string" && Number.isFinite(Date.parse(r.timestamp)))) &&
    (r.valueEncoding === undefined || r.valueEncoding === "utf8" || r.valueEncoding === "base64") &&
    (r.valueTruncated === undefined || typeof r.valueTruncated === "boolean") &&
    Array.isArray(r.headers) && r.headers.every(h => typeof h?.key === "string" &&
      (h.value === null || typeof h.value === "string") && (h.valueEncoding === undefined || h.valueEncoding === "base64"));
}

/** A header in one line, with a null value and a binary one told apart from text that reads the same. */
export function headerText({ key, value, valueEncoding }: KafkaRecord["headers"][number]): string {
  return value === null ? `${key} (null)` : `${key}=${value}${valueEncoding ? " (base64)" : ""}`;
}

/**
 * One playground request, as the history keeps it. What was asked and what came back — never a
 * credential: an mTLS test names its certificate by name, and an OAuth one sends nothing secret.
 */
export interface HistoryEntry {
  id: string;
  at: string;
  topic: string;
  environment: string;
  action: "produce" | "consume";
  principal: string | null;
  operation: string;
  request: Record<string, unknown>;
  /** null means the server replied without a usable result. A write may still have reached Kafka. */
  ok: boolean | null;
  summary: string;
  response: unknown;
  /** The response was too large to keep: the entry says what was asked and what came of it (review 2026-12-11 §W13). */
  omitted?: boolean;
}

export function kafkaRecords(action: HistoryEntry["action"], response: unknown): KafkaRecord[] | null {
  const body = response as { record?: unknown; items?: unknown } | null;
  const records = action === "produce" ? [body?.record] : body?.items;
  return Array.isArray(records) && records.every(validKafkaRecord) ? records : null;
}

export function incompleteResult(action: HistoryEntry["action"]) {
  return {
    ok: null,
    summary: action === "produce"
      ? "No valid acknowledgement. Check the topic before sending another write."
      : "This response is incomplete. Its records cannot be displayed.",
  };
}

export const HISTORY_LIMIT = 25;
/** What one stored entry may hold, as JSON: a read of five hundred values is megabytes (review 2026-12-11 §W13). */
export const HISTORY_ENTRY_BYTES = 16 * 1024;
/** What the whole history under one key may hold, so a browser's storage quota is never the thing that decides. */
export const HISTORY_BYTES = 128 * 1024;
const HISTORY_PREFIX = "kafka-playground:";

/**
 * Where one signed-in user's history for one application's topic in one stage is kept (review
 * 2026-12-11 §W13). The user and the application are part of the key, so two people on one browser,
 * or one person in two applications, never see each other's requests and responses.
 */
export function historyKey(user: string, application: string, environment: string, topic: string): string {
  return `${HISTORY_PREFIX}${encodeURIComponent(user)}:${encodeURIComponent(application)}:${environment}:${encodeURIComponent(topic)}`;
}

/**
 * Capture the browser's history generation before sending. Sign-out removes the marker along
 * with the entries, so a late reply (also in another tab) cannot recreate a cleared history.
 */
export function historyWriter(storage: Pick<Storage, "getItem" | "setItem"> | null, key: string) {
  if (!storage) return (entry: HistoryEntry) => [fitEntry(entry)];
  const marker = HISTORY_PREFIX + "generation";
  try {
    let generation = storage.getItem(marker);
    if (!generation) {
      generation = crypto.randomUUID();
      storage.setItem(marker, generation);
    }
    return (entry: HistoryEntry) => {
      try {
        if (storage.getItem(marker) !== generation) return null;
        return appendHistory(storage, key, entry);
      } catch {
        return [fitEntry(entry)];
      }
    };
  } catch {
    return (entry: HistoryEntry) => [fitEntry(entry)];
  }
}

/** Every playground history in this browser goes on sign-out (review 2026-12-11 §W13). */
export function clearPlaygroundHistory(storage: Pick<Storage, "key" | "length" | "removeItem"> | null): void {
  if (!storage) return;
  try {
    for (let i = storage.length - 1; i >= 0; i--) {
      const key = storage.key(i);
      if (key?.startsWith(HISTORY_PREFIX)) storage.removeItem(key);
    }
  } catch {
    // A storage that cannot be read holds nothing this page wrote.
  }
}

function jsonBytes(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value) ?? "").length;
}

/**
 * An entry as the history keeps it (review 2026-12-11 §W13). One that is too large keeps what was
 * asked and what came of it, and not its response's bodies: `omitted` says so, and the tab shows the
 * outcome without them. A request too large even so keeps no request body, only its summary.
 */
export function fitEntry(entry: HistoryEntry): HistoryEntry {
  if (jsonBytes(entry) <= HISTORY_ENTRY_BYTES) return entry;
  const omitted: HistoryEntry = { ...entry, response: null, omitted: true, summary: entry.summary.slice(0, 512) };
  if (jsonBytes(omitted) <= HISTORY_ENTRY_BYTES) return omitted;
  return { ...omitted, request: {} };
}

export function readHistory(storage: Pick<Storage, "getItem"> | null, key: string): HistoryEntry[] {
  if (!storage) return [];
  try {
    const parsed = JSON.parse(storage.getItem(key) ?? "[]");
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((row): row is HistoryEntry =>
      typeof row?.id === "string" && typeof row.at === "string" && Number.isFinite(Date.parse(row.at)) &&
      typeof row.topic === "string" && typeof row.environment === "string" &&
      (row.action === "consume" || row.action === "produce") && typeof row.operation === "string" &&
      (row.principal === null || typeof row.principal === "string") &&
      (typeof row.ok === "boolean" || row.ok === null) && typeof row.summary === "string" &&
      (row.omitted === undefined || typeof row.omitted === "boolean") &&
      !!row.request && typeof row.request === "object" && !Array.isArray(row.request)
    ).slice(0, HISTORY_LIMIT).map(row =>
      row.ok && !row.omitted && !kafkaRecords(row.action, row.response)
        ? { ...row, ...incompleteResult(row.action) }
        : row
    );
  } catch {
    return [];
  }
}

/**
 * Newest first, capped by count and by bytes, and forgiving of a full or unavailable store: history
 * is a convenience. When the whole list is too large for its budget the oldest entries go first.
 */
export function appendHistory(
  storage: Pick<Storage, "getItem" | "setItem">,
  key: string,
  entry: HistoryEntry,
): HistoryEntry[] {
  let next = [fitEntry(entry), ...readHistory(storage, key)].slice(0, HISTORY_LIMIT);
  while (next.length > 1 && jsonBytes(next) > HISTORY_BYTES) next = next.slice(0, -1);
  try {
    storage.setItem(key, JSON.stringify(next));
  } catch {
    // A full store keeps the history on screen for this visit; nothing else depends on it.
  }
  return next;
}
