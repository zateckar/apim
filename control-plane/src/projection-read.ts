import type { GatewayConfig } from "../../shared/config-doc.ts";
import type { GatewayConfigCache, ProjectionStamp, VerificationState } from "./gateway-config-cache.ts";
import { chunks, hasArtifact, PART_BYTES, MAX_DOCUMENT_BYTES, documentBytes } from "./config-chunks.ts";
import { canonicalDeltaText, canonicalDocumentText } from "./config-text.ts";

export interface Query {
  environment: string;
  targetId?: string;
  kind: "summary" | "part" | "artifact" | "certificate" | "capacity" | "preview" | "poll";
  generation?: string;
  part?: number;
  id?: string;
  active?: string | null;
  delta?: boolean;
  reuse?: boolean;
  segmented?: boolean;
  simulations?: string[];
}
export const REDACTED = "(hidden)";
/**
 * The document as a person may read it: every reference that is there says so, and no value travels.
 * Everything outside these four fields is either public to an administrator or already a digest.
 */
export function withoutSecrets(config: GatewayConfig): GatewayConfig {
  const each = <T>(map: Record<string, T>, hide: (value: T) => T): Record<string, T> =>
    Object.fromEntries(Object.entries(map).map(([ref, value]) => [ref, hide(value)]));
  const { references } = config;
  return {
    ...config,
    references: {
      ...references,
      issuers: each(references.issuers, (issuer) =>
        issuer.introspectionCredential === undefined ? issuer : { ...issuer, introspectionCredential: REDACTED },
      ),
      tokenProviders: each(references.tokenProviders, (provider) => ({ ...provider, credential: REDACTED })),
      hmacSchemes: each(references.hmacSchemes, (scheme) => ({ ...scheme, appKey: REDACTED })),
      secretHashes: each(references.secretHashes, () => REDACTED),
      secrets: each(references.secrets, () => REDACTED),
    },
  };
}
export function summarize(config: GatewayConfig) {
  return {
    digest: config.digest,
    generatedAt: config.generatedAt,
    errors: config.errors,
    routes: config.routes.length,
    subscriptions: config.subscriptions.length,
    trustAnchors: config.trustAnchors.length,
  };
}
export function capacity(config: GatewayConfig) {
  const assets = new Map(
    config.routes.flatMap((route) => route.artifacts.map((a) => [a.digest, a.sizeBytes] as const)),
  );
  const bytes = documentBytes(config);
  let artifactBytes = 0,
    estimatedSnapshotBytes = bytes;
  for (const size of assets.values()) {
    artifactBytes += size;
    estimatedSnapshotBytes += Math.ceil(size / 3) * 4;
  }
  // Mirrors snapshot_cache.rs. Certificate payloads and serialized asset names are additional.
  const snapshotBudgetBytes = 1023 * 1024 * 1024;
  return {
    documentBytes: bytes,
    artifactBytes,
    estimatedSnapshotBytes,
    snapshotBudgetBytes,
    estimatedSnapshotHeadroomBytes: snapshotBudgetBytes - estimatedSnapshotBytes,
    parts: Math.ceil(bytes / PART_BYTES),
    withinLimit: bytes <= MAX_DOCUMENT_BYTES,
  };
}
export interface Projection {
  summary: ReturnType<typeof summarize>;
  stamp?: ProjectionStamp;
  verification?: VerificationState;
  authorized?: boolean;
  part?: Uint8Array;
  capacity?: ReturnType<typeof capacity>;
  encoded?: string;
  delta?: boolean;
  tooLarge?: boolean;
  manifest?: ReturnType<typeof chunks>["manifest"];
  routes?: GatewayConfig["routes"];
}

// The worker owns the graphs, delta bases and canonical parts. Only the requested slice crosses threads.
export function readProjection(cache: GatewayConfigCache, q: Query): Projection {
  const { environment, targetId } = q;
  const config = targetId ? cache.forTarget(environment, targetId) : cache.forEnvironment(environment);
  const out: Projection = { summary: summarize(config) };
  switch (q.kind) {
    case "summary":
      break;
    case "capacity":
      out.capacity = capacity(config);
      break;
    case "artifact":
      out.authorized = hasArtifact(config, q.id!);
      break;
    case "certificate":
      out.authorized = config.certificates.some((c) => c.id === q.id);
      break;
    case "preview":
      out.encoded = JSON.stringify(withoutSecrets(config));
      break;
    case "part": {
      const { parts, manifest } = chunks(config);
      if (q.generation === manifest.generation && Number.isSafeInteger(q.part)) out.part = parts[q.part!];
      break;
    }
    case "poll": {
      const same = q.active === config.digest;
      if (documentBytes(config) > MAX_DOCUMENT_BYTES) {
        out.tooLarge = true;
        break;
      }
      const delta =
        !same && q.delta && typeof q.active === "string"
          ? cache.deltaFor(environment, targetId!, q.active, config, !!q.reuse)
          : null;
      cache.remember(environment, targetId!, config);
      if (same) {
        if (q.simulations?.length) {
          const ids = new Set(q.simulations);
          out.routes = config.routes.filter((r) => ids.has(r.resourceId));
        }
        break;
      }
      const encoded = delta ? canonicalDeltaText(delta) : undefined;
      if (encoded && (!q.segmented || Buffer.byteLength(encoded) <= PART_BYTES)) {
        out.delta = true;
        out.encoded = encoded;
      } else if (q.segmented && documentBytes(config) > PART_BYTES) out.manifest = chunks(config).manifest;
      else if (documentBytes(config) > 128 * 1024 * 1024) out.tooLarge = true;
      else out.encoded = canonicalDocumentText(config);
      break;
    }
  }
  return out;
}
