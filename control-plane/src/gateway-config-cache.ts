import type { GatewayConfig } from "../../shared/config-doc.ts";
import { buildConfig, type BuildInput } from "./config-build.ts";
import type { DB } from "./db.ts";
import { resolveSecret } from "./egress.ts";

interface CachedConfig {
  config: GatewayConfig;
  builtAt: number;
  expiresAt: number;
  fileSecrets: Map<string, string | null>;
}

// Each environment holds one entry per gateway and one environment-wide entry (the health
// projection and convergence check read that one), so three environments of two gateways is nine.
// Eight evicted a live entry on every pass of the job loop and rebuilt it on the next poll.
const MAX_CACHED_TARGETS = 16;

function expiryOf(config: GatewayConfig): number {
  let expiresAt = Infinity;
  for (const { logBodiesUntil, backend } of config.routes) {
    if (logBodiesUntil) expiresAt = Math.min(expiresAt, Date.parse(logBodiesUntil));
    if (backend.tls.expiresAt) expiresAt = Math.min(expiresAt, Date.parse(backend.tls.expiresAt));
  }
  for (const anchor of config.trustAnchors) expiresAt = Math.min(expiresAt, Date.parse(anchor.notAfter));
  return expiresAt;
}

export class GatewayConfigCache {
  private epoch: number | undefined;
  private entries = new Map<string, CachedConfig>();

  constructor(private db: DB, private kek: Buffer, private input: BuildInput) {}

  forTarget(environment: string, targetId: string, at = new Date()): GatewayConfig {
    return this.lookup(environment, targetId, at);
  }

  /**
   * The environment-wide document: every route served on any of its gateways, and no gateway layer
   * of settings. Nothing polls for it; the health projection counts from it and the convergence
   * check refuses on its errors. Both used to build it from scratch — the job loop on every pass,
   * for every environment, whether or not anything was waiting — and at a thousand routes that kept
   * the control plane's one event loop busy enough to put half a second on every management call
   * (real-world load run, 2026-12-08).
   */
  forEnvironment(environment: string, at = new Date()): GatewayConfig {
    return this.lookup(environment, undefined, at);
  }

  private lookup(environment: string, targetId: string | undefined, at: Date): GatewayConfig {
    // Never use or populate the shared cache with the possible view of an uncommitted write.
    if (this.db.inTransaction) return buildConfig(this.db, this.kek, environment, this.input, targetId, at);
    return this.db.transaction(() => {
      // On a miss, the epoch and all of the document's inputs must come from the same SQLite snapshot.
      const { epoch } = this.db.query<{ epoch: number }, []>(
        "SELECT epoch FROM gateway_config_epoch WHERE singleton = 1",
      ).get()!;
      if (epoch !== this.epoch) {
        this.entries.clear();
        this.epoch = epoch;
      }

      const key = JSON.stringify([environment, targetId ?? null]);
      const entry = this.entries.get(key);
      const now = at.getTime();
      const { integrations } = this.input;
      const fileSecrets = new Map<string, string | null>();
      const secretForRef = (ref: string) => {
        if (fileSecrets.has(ref)) return fileSecrets.get(ref)!;
        const value = resolveSecret(integrations, ref);
        const source = integrations.sharedSecrets?.[ref];
        if (typeof source?.file === "string" && typeof source.value !== "string") fileSecrets.set(ref, value);
        return value;
      };
      if (entry && now >= entry.builtAt && now < entry.expiresAt &&
        [...entry.fileSecrets].every(([ref, value]) => secretForRef(ref) === value)) {
        this.entries.delete(key);
        this.entries.set(key, entry);
        return entry.config;
      }

      // Keep only files the new document actually uses, even if a stale entry referenced more.
      fileSecrets.clear();
      const config = buildConfig(this.db, this.kek, environment, this.input, targetId, at, secretForRef);
      this.entries.delete(key);
      this.entries.set(key, { config, builtAt: now, expiresAt: expiryOf(config), fileSecrets });
      if (this.entries.size > MAX_CACHED_TARGETS) this.entries.delete(this.entries.keys().next().value!);
      return config;
    })();
  }
}
