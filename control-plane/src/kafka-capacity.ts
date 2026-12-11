import type { App } from "./router.ts";
import { brokerTarget, KafkaRestBroker } from "./kafka-broker.ts";
import { elkHeaders } from "./logs.ts";
import type { KafkaCapacity } from "../../shared/kafka.ts";

/**
 * A Kafka cluster's free disk space (kafka-workspace, "Topic size limits and cluster capacity gate"),
 * as the predecessor portal reads it: the REST Proxy says where each broker keeps its logs and
 * reports no usage, so the free space is the estate's own metrics — the newest
 * `system.filesystem` reading in ELK of the filesystem holding each broker's `log.dirs`, summed
 * over the brokers.
 *
 * The reading is *unavailable* — and then only size S may be created — when the logs provider is
 * not ELK, the stage's broker is simulated, a query fails or takes longer than five seconds, a
 * broker has no reading, two brokers name the same host, or a reading is older than thirty minutes.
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
  system?: { filesystem?: { mount_point?: string; available?: number; total?: number } };
}

async function read(app: App, environment: string): Promise<CapacityReading> {
  const logs = app.config.logs;
  if (logs.provider !== "elk" || !logs.url) return unavailable(environment, "LOGS_PROVIDER is not elk");
  const target = brokerTarget(app, environment);
  if (!target) return unavailable(environment, "the broker is simulated");
  const brokers = await KafkaRestBroker.for(app, target).brokerDisks();
  if (brokers.length === 0) return unavailable(environment, "the REST Proxy lists no broker");
  if (new Set(brokers.map((b) => b.host)).size !== brokers.length)
    return unavailable(environment, "two brokers name the same host");
  let available = 0;
  let total = 0;
  let oldest = Date.now();
  for (const broker of brokers) {
    const response = await fetch(`${logs.url}/${encodeURIComponent(app.config.kafka.capacityIndex)}/_search`, {
      method: "POST",
      headers: { "content-type": "application/json", ...elkHeaders(logs) },
      body: JSON.stringify({
        size: 50,
        sort: [{ "@timestamp": "desc" }],
        _source: ["@timestamp", "system.filesystem.mount_point", "system.filesystem.available", "system.filesystem.total"],
        query: {
          bool: {
            filter: [
              { term: { "host.name": broker.host } },
              { exists: { field: "system.filesystem.available" } },
              { range: { "@timestamp": { gte: `now-${FRESH_MS / 60_000}m` } } },
            ],
          },
        },
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) return unavailable(environment, `ELK answered ${response.status} for ${broker.host}`);
    const hits = ((await response.json()) as { hits?: { hits?: Array<{ _source?: FilesystemHit }> } }).hits?.hits ?? [];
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
    for (const dir of broker.logDirs.length ? broker.logDirs : ["/"]) {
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
      oldest = Math.min(oldest, at);
      available += fs.system?.filesystem?.available ?? 0;
      total += fs.system?.filesystem?.total ?? 0;
    }
  }
  return { capacity: { available, total, asOf: new Date(oldest).toISOString() }, reason: null };
}
