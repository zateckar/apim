import type { App } from "./router.ts";
import { brokerTarget, KafkaRestBroker } from "./kafka-broker.ts";
import { elkHeaders } from "./logs.ts";
import type { KafkaCapacity } from "../../shared/kafka.ts";

/**
 * A Kafka cluster's free disk space (kafka-workspace, "Topic size limits and cluster capacity gate"),
 * as the predecessor portal reads it: the REST Proxy says where each broker keeps its logs and
 * reports no usage, so the free space is the estate's own metrics — each broker's address mapped to
 * the host it reports metrics as through `kafka.partition` documents, then the newest
 * `system.filesystem` reading in ELK of that host's filesystem holding the broker's `log.dirs`,
 * summed over the brokers; `available`, or total − used where a collector reports no `available`.
 *
 * The reading is *unavailable* — and then only size S may be created — when the logs provider is
 * not ELK, the stage's broker is simulated, a query fails or the whole check takes longer than five
 * seconds (one deadline, shared by every call), a broker's log directories cannot be read, a broker
 * has no metrics host or two share one, a broker has no reading or one with neither available nor
 * used space, or a reading is older than thirty minutes. Each broker's log directory is measured on
 * its own filesystem; none is assumed to be `/` (review 2026-12-11 §K9).
 * An available reading is kept for five minutes per stage; an unavailable one never is, because a
 * degraded answer that outlived its cause would keep refusing topics the cluster could take. Reads
 * of one stage share one attempt, also when it fails.
 */

const FRESH_MS = 30 * 60_000;
const CACHE_MS = 5 * 60_000;
const TIMEOUT_MS = 5_000;

export interface CapacityReading {
  capacity: KafkaCapacity | null;
  /** Why it is unavailable, said generically; the detail goes to the log. */
  reason: string | null;
}

const cache = new Map<string, { at: number; reading: CapacityReading }>();
const inFlight = new Map<string, Promise<CapacityReading>>();

/** For a test that changes what a stage reports. */
export function forgetKafkaCapacity(): void {
  cache.clear();
  inFlight.clear();
}

export function kafkaCapacity(app: App, environment: string): Promise<CapacityReading> {
  const kept = cache.get(environment);
  if (kept && Date.now() - kept.at < CACHE_MS) return Promise.resolve(kept.reading);
  const running = inFlight.get(environment);
  if (running) return running;
  const attempt = read(app, environment)
    .catch((error: Error) => unavailable(environment, error.message))
    .then((reading) => {
      if (reading.capacity) cache.set(environment, { at: Date.now(), reading });
      return reading;
    })
    .finally(() => inFlight.delete(environment));
  inFlight.set(environment, attempt);
  return attempt;
}

function unavailable(environment: string, detail: string): CapacityReading {
  console.warn(`[kafka-capacity] ${environment}: ${detail}`);
  return { capacity: null, reason: "The cluster's free space cannot be read right now." };
}

interface FilesystemHit {
  "@timestamp"?: string;
  system?: { filesystem?: { mount_point?: string; available?: number; total?: number; used?: { bytes?: number } } };
}

/** The two searches below, as far as they are read. */
interface CapacityAnswer {
  hits?: { hits?: Array<{ _source?: FilesystemHit }> };
  aggregations?: { brokers?: { buckets?: Array<{ key: unknown; hosts?: { buckets?: Array<{ key?: unknown }> } }> } };
}

/** A broker's address without its port: `kafka-1.example:9092` and the REST Proxy's `kafka-1.example` match. */
function hostOf(address: string): string {
  return address.replace(/:\d+$/, "");
}

async function read(app: App, environment: string): Promise<CapacityReading> {
  const logs = app.config.logs;
  if (logs.provider !== "elk" || !logs.url) return unavailable(environment, "LOGS_PROVIDER is not elk");
  const target = brokerTarget(app, environment);
  if (!target) return unavailable(environment, "the broker is simulated");
  // One deadline for the whole check, every broker and every query in it: five seconds, not five per
  // call (review 2026-12-11 §K9). Past it, the reading is unavailable and the size S fallback applies.
  const deadline = AbortSignal.timeout(TIMEOUT_MS);
  const brokers = await KafkaRestBroker.for(app, target).brokerDisks(deadline);
  if (brokers.length === 0) return unavailable(environment, "the REST Proxy lists no broker");
  const search = async (body: unknown) => {
    const response = await fetch(`${logs.url}/${encodeURIComponent(app.config.kafka.capacityIndex)}/_search`, {
      method: "POST",
      headers: { "content-type": "application/json", ...elkHeaders(logs) },
      body: JSON.stringify(body),
      signal: deadline,
    });
    if (!response.ok) throw new Error(`ELK answered ${response.status}`);
    return (await response.json()) as CapacityAnswer;
  };
  const recent = { range: { "@timestamp": { gte: `now-${FRESH_MS / 60_000}m` } } };

  // The address a broker advertises is not the name its host reports metrics under. The estate's
  // `kafka.partition` documents carry both — `kafka.broker.address` and `host.name` — so each broker
  // is looked up there first, as the predecessor portal does (its `kafka/capacity.ts`). A broker
  // with no mapping, or two brokers on one metrics host, is no reading: summing one disk twice, or
  // a disk that is not the broker's, would let through a topic the cluster cannot hold.
  const mapping = await search({
    size: 0,
    query: { bool: { filter: [{ exists: { field: "kafka.broker.address" } }, recent] } },
    aggs: {
      brokers: {
        terms: { field: "kafka.broker.address", size: 50 },
        aggs: { hosts: { terms: { field: "host.name", size: 1 } } },
      },
    },
  });
  const hostByBroker = new Map<string, string>();
  for (const bucket of mapping.aggregations?.brokers?.buckets ?? []) {
    const host = bucket.hosts?.buckets?.[0]?.key;
    if (typeof host === "string" && host) hostByBroker.set(hostOf(String(bucket.key)), host);
  }
  const metricHosts = brokers.map((b) => hostByBroker.get(hostOf(b.host)));
  const unmapped = brokers.filter((_, i) => !metricHosts[i]);
  if (unmapped.length) return unavailable(environment, `no kafka.partition metrics map ${unmapped.map((b) => b.host).join(", ")} to a host`);
  if (new Set(metricHosts).size !== brokers.length) return unavailable(environment, "two brokers report metrics as one host");

  // The brokers' filesystems are asked for together, under the one deadline.
  const answers = await Promise.all(
    brokers.map((_, index) =>
      search({
        size: 50,
        sort: [{ "@timestamp": "desc" }],
        _source: [
          "@timestamp",
          "system.filesystem.mount_point",
          "system.filesystem.available",
          "system.filesystem.total",
          "system.filesystem.used.bytes",
        ],
        query: {
          bool: {
            filter: [{ term: { "host.name": metricHosts[index]! } }, { exists: { field: "system.filesystem.total" } }, recent],
          },
        },
      }).then(
        (answer) => ({ answer }) as const,
        (error: Error) => ({ error }) as const,
      ),
    ),
  );
  let available = 0;
  let total = 0;
  let oldest = Date.now();
  for (const [index, broker] of brokers.entries()) {
    const metricHost = metricHosts[index]!;
    const outcome = answers[index]!;
    if ("error" in outcome) return unavailable(environment, `${outcome.error.message} for ${metricHost}`);
    const answer = outcome.answer;
    const hits = answer.hits?.hits ?? [];
    // The newest reading of each filesystem, and of those the ones holding a log directory — the
    // longest mount point that is a prefix of it, as the kernel resolves a path. One filesystem
    // holding two directories is counted once.
    const newest = new Map<string, FilesystemHit>();
    for (const hit of hits) {
      const mount = hit._source?.system?.filesystem?.mount_point;
      if (mount && !newest.has(mount)) newest.set(mount, hit._source!);
    }
    const mounts = [...newest.keys()];
    const used = new Set<string>();
    // Unknown log directories are no reading: "/" would be a guess at which disk the broker writes to
    // (review 2026-12-11 §K9).
    if (broker.logDirs === null) return unavailable(environment, `the log directories of ${broker.host} are unknown`);
    for (const dir of broker.logDirs) {
      const mount = mounts
        .filter((m) => dir === m || dir.startsWith(m.endsWith("/") ? m : `${m}/`))
        .sort((a, b) => b.length - a.length)[0];
      if (!mount) return unavailable(environment, `no filesystem reading holds ${broker.host}:${dir}`);
      used.add(mount);
    }
    for (const mount of used) {
      const fs = newest.get(mount)!;
      const at = Date.parse(fs["@timestamp"] ?? "");
      if (!Number.isFinite(at) || Date.now() - at > FRESH_MS)
        return unavailable(environment, `${broker.host}:${mount} was last read more than 30 minutes ago`);
      // Not every collector reports `available`; total − used is the same figure, as the
      // predecessor derives it. A reading with neither says nothing about the free space.
      const f = fs.system?.filesystem ?? {};
      const free =
        typeof f.available === "number"
          ? f.available
          : typeof f.total === "number" && typeof f.used?.bytes === "number"
            ? Math.max(0, f.total - f.used.bytes)
            : null;
      if (free === null || typeof f.total !== "number")
        return unavailable(environment, `${broker.host}:${mount} reports neither available nor used space`);
      oldest = Math.min(oldest, at);
      available += free;
      total += f.total;
    }
  }
  return { capacity: { available, total, asOf: new Date(oldest).toISOString() }, reason: null };
}
