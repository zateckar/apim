import { windowStart } from "../../../shared/quota.ts";
import {metricsPartial} from "../metrics-store.ts";
import { chunks, hasArtifact, MAX_DOCUMENT_BYTES, PART_BYTES } from "../config-chunks.ts";
import { canonicalJson } from "../../../shared/canonical.ts";
import { offerDiagnostics } from "../poll-rollout.ts";
import { exchangeSimulation } from "../simulation.ts";
import { CONFIG_VERSION, DIAGNOSTIC_POLL_VERSION } from "../../../shared/config-doc.ts";
import type { PollRequest, PollResponse } from "../../../shared/telemetry.ts";
import { readArtifact } from "../artifacts.ts";
import { buildConfig } from "../config-build.ts";
import { canonicalDeltaText, canonicalDocumentText } from "../config-text.ts";
import { decrypt } from "../crypto.ts";
import { nowIso } from "../db.ts";
import { assertEnvironment } from "./common.ts";
import {
  admin,
  badRequest,
  HttpError,
  INSTANCE,
  json,
  notFound,
  PUBLIC,
  reauthorize,
  Router,
  type Ctx,
} from "../router.ts";

/**
 * The instance protocol (design section 8.5, deviation D11).
 *
 * Section 8.5 describes the poll as bidirectional and single round-trip: the request carries the
 * instance's report, the response carries config. v1 implemented only the downward half and used
 * `GET` with `ETag`/`304`. v2 carries telemetry up on the same request — no new channel, no new
 * protocol — and answers "nothing changed" with an explicit field, because `304` is defined for
 * conditional `GET` and reusing it on a `POST` would be a lie about the status code.
 *
 * The instance still reports the digest it has *activated*, not the one it is asking about, so
 * the fleet view lags exactly one poll. That is design section 8.7's intent, not a defect.
 */
async function readReport(ctx: Ctx): Promise<PollRequest> {
  const declared = Number(ctx.req.headers.get("content-length") ?? "0");
  const max = ctx.app.config.maxReportBytes;
  if (Number.isFinite(declared) && declared > max) {
    throw new HttpError(413, "Payload Too Large", `poll report larger than ${max} bytes`);
  }
  const text = await ctx.req.text();
  if (Buffer.byteLength(text, "utf8") > max) {
    throw new HttpError(413, "Payload Too Large", `poll report larger than ${max} bytes`);
  }
  try {
    return JSON.parse(text) as PollRequest;
  } catch (err) {
    throw badRequest(`poll body is not valid JSON: ${(err as Error).message}`);
  }
}

/**
 * Whether this instance's own environment currently references the digest.
 *
 * Asked of `buildConfig` rather than re-derived from `release` (plan `[R2-31]`, `[R4-03]`). A
 * second query that means to say the same thing as the config builder is a second source of truth,
 * and the two would drift the first time a route stopped being rendered for a reason the query did
 * not know about — an invalid effective policy, a missing binding, a lifecycle. Then an instance
 * could fetch a bundle for a route it will never be told about. The poll and fetch channels
 * share the same current target document.
 */
/**
 * A cached document's canonical text, made once rather than once per replica per change. The
 * document is the multi-megabyte part of a poll answer and the cache hands every replica of a
 * gateway the same object until the epoch moves, so keying on the object is exact; a WeakMap lets
 * the text go with it.
 */
const canonicalConfig = new WeakMap<object, string>();

/**
 * `canonicalJson(response)`, byte for byte, with the config's text reused. The document's text is
 * assembled from its parts' memoised texts (`config-text.ts`), and a delta's carried routes are the
 * same texts — so the bytes of a route inside a delta are exactly the bytes it has inside the whole
 * document, which is what lets an instance rebuild the document's text without re-serialising it.
 */
export function pollBody(response: PollResponse): string {
  const members = response as unknown as Record<string, unknown>;
  const parts: string[] = [];
  for (const key of Object.keys(members).sort()) {
    const value = members[key];
    if (value === undefined) continue;
    let text: string;
    if (key === "config" && value !== null && typeof value === "object") {
      text = canonicalConfig.get(value) ?? canonicalDocumentText(value);
      canonicalConfig.set(value, text);
    } else if (key === "delta" && value !== null && typeof value === "object") {
      text = canonicalDeltaText(value);
    } else {
      text = canonicalJson(value);
    }
    parts.push(`${JSON.stringify(key)}:${text}`);
  }
  return `{${parts.join(",")}}`;
}

function artifactReachableFrom(ctx: Ctx, digest: string): boolean {
  const config = ctx.app.gatewayConfig.forTarget(ctx.instance!.environment, ctx.instance!.targetId);
  return hasArtifact(config,digest);
}

/**
 * Whether this instance's own document names the certificate — the same question, asked for the
 * same reason, as {@link artifactReachableFrom}. It used to be the environment alone, so any
 * instance token in an environment could fetch the decrypted private key of every client identity
 * uploaded there, bound to a route it serves or not.
 */
function certificateReachableFrom(ctx: Ctx, id: string): boolean {
  const config = ctx.app.gatewayConfig.forTarget(ctx.instance!.environment, ctx.instance!.targetId);
  return config.certificates.some((certificate) => certificate.id === id);
}

/**
 * Merge a reason into the instance's process gauges without disturbing them. `last_seen_at` is
 * touched too: the instance *is* polling, and calling it stale would name the wrong problem.
 */
function recordActivationBlocked(ctx: Ctx, instanceId: string, reason: string): void {
  const row = ctx.app.db
    .query<{ process_json: string | null }, [string]>(
      "SELECT process_json FROM gateway_instance WHERE id = ?",
    )
    .get(instanceId);
  let process: Record<string, unknown> = {};
  try {
    process = row?.process_json ? (JSON.parse(row.process_json) as Record<string, unknown>) : {};
  } catch {
    process = {};
  }
  ctx.app.db.run("UPDATE gateway_instance SET last_seen_at = ?, process_json = ? WHERE id = ?", [
    nowIso(),
    JSON.stringify({ ...process, activationBlocked: reason, observedAt: nowIso() }),
    instanceId,
  ]);
}

// The JSON cast in readReport cannot validate wire data. Validate the entire batch before
// touching either buffer: an invalid tail must not consume the sequence or leave a partial
// report behind, and an unbindable value would prevent every later SQLite retry committing.
function validateCounters({ quota, telemetry }: PollRequest): void {
  if (quota !== undefined) {
    if (!Array.isArray(quota?.deltas)) throw badRequest("quota.deltas: expected an array");
    if (quota.seq !== undefined && !(Number.isSafeInteger(quota.seq) && quota.seq > 0))
      throw badRequest("quota.seq: expected a positive integer");
    for (const d of quota.deltas) {
      if (!d || typeof d.subscriptionId !== "string" || !d.subscriptionId ||
          typeof d.scopeId !== "string" || !d.scopeId ||
          !["route", "operation", "product"].includes(d.scopeKind) ||
          !Number.isSafeInteger(d.periodSec) || d.periodSec < 60 || d.periodSec > 366 * 86400 ||
          typeof d.windowStart !== "string" || !Number.isFinite(Date.parse(d.windowStart)) ||
          d.windowStart !== windowStart(d.periodSec, Date.parse(d.windowStart)) ||
          !Number.isSafeInteger(d.count) || d.count <= 0)
        throw badRequest("quota.deltas: invalid quota counter");
    }
  }
  if (telemetry === undefined) return;
  if (!Array.isArray(telemetry?.windows)) throw badRequest("telemetry.windows: expected an array");
  const measured = (n: unknown) => typeof n === "number" && Number.isFinite(n) && n >= 0;
  const buckets = (values: unknown) => values === undefined || (Array.isArray(values) && values.every(measured));
  for (const window of telemetry.windows) {
    if (typeof window?.windowStart !== "string" || !Number.isFinite(Date.parse(window.windowStart)) ||
        !Array.isArray(window.series)) throw badRequest("telemetry.windows: invalid window");
    for (const s of window.series) {
      if (!s || typeof s.outcome !== "string" || !Number.isSafeInteger(s.status) ||
          typeof (s.resourceId ?? "") !== "string" || typeof (s.subscriptionId ?? "") !== "string" ||
          ![s.count, s.durationMsSum, s.durationMsMax, s.bytesIn, s.bytesOut,
            s.backendMsSum ?? 0, s.backendCount ?? 0].every(measured) ||
          !buckets(s.buckets) || !buckets(s.gatewayBuckets))
        throw badRequest("telemetry.windows: invalid series");
    }
  }
}

export function registerGatewayRoutes(router: Router): void {
  router.add("GET", "/api/gateway/chunks/:generation/:part", INSTANCE, (ctx) => {
    const { environment, targetId } = ctx.instance!;
    const config = ctx.app.gatewayConfig.forTarget(environment, targetId);
    const {manifest,parts} = chunks(config);
    const part = Number(ctx.params.part);
    if (ctx.params.generation !== manifest.generation || !Number.isSafeInteger(part) || !parts[part])
      throw notFound("Configuration generation unavailable");
    return new Response(new Uint8Array(parts[part]), { headers: {
      "content-type":"application/octet-stream", "cache-control":"no-store",
    } });
  });

  router.add("POST", "/api/gateway/poll", INSTANCE, async (ctx) => {
    const instance = ctx.instance!;
    const body = await readReport(ctx);
    // The token was checked before the report was read, and an instance revoked while it trickled
    // the report in would otherwise be handed the document — backend secrets and all, including the
    // ones rotated because it was revoked. Everything below is synchronous, so this check and the
    // document share a tick (`formal/Formal/Revocation.lean`, `revocation_is_final`).
    reauthorize(ctx);

    if (!body || typeof body !== "object" || Array.isArray(body)) throw badRequest("expected a poll object");
    if (body.wireVersion !== CONFIG_VERSION) {
      // Recorded before it is refused. The instance cannot report its own block — every poll it
      // makes is rejected — so if the control plane did not write it here, a gateway on an old
      // build would be invisible: still serving stale config, and looking merely slow to converge
      // in the fleet view (plan §10, `[P1-07]`).
      recordActivationBlocked(
        ctx,
        instance.id,
        `the instance speaks wire version ${body.wireVersion}; this control plane speaks ` +
          `${CONFIG_VERSION}. Drain this replica until a compatible poll succeeds.`,
      );
      throw badRequest(
        `wireVersion ${body.wireVersion} is not supported (this control plane speaks ${CONFIG_VERSION})`,
        { expected: CONFIG_VERSION, received: body.wireVersion ?? null },
      );
    }
    const runId = body.instance?.runId;
    if (typeof runId !== "string" || runId.length === 0) {
      throw badRequest("instance.runId is required: it is what keeps a restart from replacing a window");
    }

    validateCounters(body);
    const reportSeq = body.quota?.seq;

    // The environment comes from the instance's target, never from the report: an instance
    // cannot report traffic for an environment it does not belong to.
    const environment = instance.environment;
    const diagnostics = body.acceptsPollVersion === DIAGNOSTIC_POLL_VERSION && offerDiagnostics(ctx.app.db,environment,instance.id);
    const accepted = ctx.app.telemetry.accept(
      environment,
      instance.id,
      runId,
      body.telemetry ?? { droppedSeries: 0, droppedWindows: 0, windows: [] },
      Date.now(),
    );

    // Design section 5.7: the deltas ride the poll that already exists. Taken before the config is
    // built, so a slow build cannot lose a report that has already arrived. A report that carries a
    // sequence is counted once per `(runId, seq)` (review 2026-12-11 §Q3): the gateway sends it again
    // when this answer is lost or refused after the count was taken, and that copy must not count twice.
    const quotaAck = ctx.app.quota.accept(
      environment,
      body.quota?.deltas,
      reportSeq === undefined ? undefined : { instanceId: instance.id, runId, seq: reportSeq },
    );

    ctx.app.db.run(
      `UPDATE gateway_instance
          SET last_seen_at = ?, config_digest = ?, process_json = ?
        WHERE id = ?`,
      [
        nowIso(),
        body.instance?.activeDigest ?? null,
        JSON.stringify({
          ...(body.instance?.process ?? {}),
          acceptsChunks: body.acceptsChunks === true,
          acceptsQuotaGzip: body.acceptsQuotaGzip === true,
          offeredPollVersion: diagnostics ? DIAGNOSTIC_POLL_VERSION : CONFIG_VERSION,
          requestsTotal: body.instance?.requestsTotal ?? 0,
          droppedSeries: body.telemetry?.droppedSeries ?? 0,
          droppedWindows: body.telemetry?.droppedWindows ?? 0,
          startedAt: body.instance?.startedAt ?? null,
          // Why this instance is not on the digest below. Shown in the fleet view rather than
          // leaving an instance looking merely slow to converge (plan `[R1-21]`).
          activationBlocked: body.instance?.activationBlocked ?? null,
          // Validation counters are per instance and not windowed, so they are held on the
          // instance row beside the process gauges rather than rolled up per minute.
          validation: body.telemetry?.validation ?? null,
          runId,
          observedAt: nowIso(),
        }),
        instance.id,
      ],
    );

    // This gateway's config, not the environment's: an environment may hold several gateways and
    // an API says which of them it is published on, so handing a replica the whole environment
    // would have the on-premise gateway answering for routes nobody put there (v8).
    const config = ctx.app.gatewayConfig.forTarget(environment, instance.targetId);
    const activeDigest = body.instance?.activeDigest;
    const unchanged = activeDigest === config.digest;
    // A delta only to an instance that asked for one and holds a document this process served it;
    // the instance verifies the rebuilt digest, so the worst a delta can do is be refused
    // (incremental-config). The current document is remembered as a base for the next one — also on
    // an unchanged answer, because an instance that restored it from its own cache, or got it from
    // a control plane since restarted, holds it without this process ever having served it.
    const delta =
      !unchanged && body.instance?.acceptsDelta === true && typeof activeDigest === "string"
        ? ctx.app.gatewayConfig.deltaFor(environment, instance.targetId, activeDigest, config, body.acceptsOrderReuse===true)
        : null;
    ctx.app.gatewayConfig.remember(environment, instance.targetId, config);
    const totals = ctx.app.quota.pollTotals(
      environment, body.acceptsQuotaGzip === true, body.quotaSnapshot, body.acceptsQuotaPatch === true,
    );
    // A matching digest alone does not establish that the replica can serve the snapshot.
    const simulation = unchanged && diagnostics && !body.instance?.activationBlocked
      ? exchangeSimulation(ctx.app, instance.id, environment, config, body.simulationResult) : undefined;
    const response: PollResponse = {
      wireVersion: diagnostics ? DIAGNOSTIC_POLL_VERSION : CONFIG_VERSION,
      ...(simulation ? { simulation } : {}),
      unchanged,
      digest: config.digest,
      acceptedWindows: accepted,
      ...(unchanged ? {} : delta ? { delta } : { config }),
      // Sent even when nothing changed: an idle instance still needs the fleet's counts, because
      // the other instances have been counting.
      ...totals,
      // The gateway clears its report only up to this, so it is present exactly when one was sent.
      ...(quotaAck !== undefined ? { quotaAck } : {}),
    };
    // Canonical body, so the bytes served and the digest inside them always agree.
    // A delta also contains order vectors. Fall back to the same segmented full transfer
    // if a large edit exceeds a part. Old clients retain their original envelope.
    if (!unchanged && body.acceptsChunks === true &&
        (!delta || Buffer.byteLength(canonicalDeltaText(delta)) > PART_BYTES)) {
      const {manifest} = chunks(config);
      if (manifest.bytes > MAX_DOCUMENT_BYTES) throw new HttpError(503,"Unavailable","Gateway document exceeds the negotiated limit");
      if (manifest.bytes > PART_BYTES) {
        delete response.config;
        delete response.delta;
        response.manifest = manifest;
      }
    }
    const text = pollBody(response);
    const { delivery } = ctx.app.gatewayConfig;
    if (response.delta) {
      delivery.delta += 1;
      delivery.deltaBytes += Buffer.byteLength(text);
    } else if (!unchanged) {
      delivery.full += 1;
      delivery.fullBytes += Buffer.byteLength(text) + (response.manifest?.bytes ?? 0);
    }
    return new Response(text, {
      headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
    });
  });

  /**
   * The compiled-validator channel (design section 8.7). A second channel rather than more bytes in
   * the config document, because bundles are large, change rarely and are shared across
   * environments — putting them inline would mean every instance re-downloading every schema on
   * every revision of anything.
   *
   * Content-addressed, so the response is immutable and may be cached forever. Scoped to instances
   * that could reach the digest through their own environment's config: an instance token is a
   * fleet credential, and without the check any instance could enumerate every contract in the
   * estate (plan `[R2-16]`).
   */
  router.add("GET", "/api/gateway/artifacts/:digest", INSTANCE, (ctx) => {
    const digest = ctx.params.digest!;
    if (!artifactReachableFrom(ctx, digest)) {
      // Not 403: whether the digest exists at all is exactly what an instance outside its scope
      // must not learn.
      throw notFound(`no artifact ${digest} is referenced by this instance's environment`);
    }
    const stored = readArtifact(ctx.app.db, digest);
    if (!stored) throw notFound(`no artifact ${digest}`);
    return new Response(stored.bytes, {
      headers: {
        "content-type": "application/json; charset=utf-8",
        "content-length": String(Buffer.byteLength(stored.bytes, "utf8")),
        // The name *is* the content: it can never mean anything else.
        "cache-control": "public, max-age=31536000, immutable",
        etag: `"${digest}"`,
      },
    });
  });

  /**
   * The certificate channel: the client identity a route presents to its backend, private key
   * included. It travels the same way as an artifact and is gated the same way, and it is the one
   * response in this API that carries a decrypted secret — so it is `no-store`, and the instance
   * writes it `0600` into a directory design section 8.7 requires to be encrypted at rest
   * (deviation D22).
   */
  router.add("GET", "/api/gateway/certificates/:id", INSTANCE, (ctx) => {
    if (!certificateReachableFrom(ctx, ctx.params.id!)) {
      // Not 403, for the reason the artifact channel gives: existence is what is being withheld.
      throw notFound(`no certificate ${ctx.params.id} is referenced by this instance's routes`);
    }
    const row = ctx.app.db
      .query<
        {
          id: string;
          environment: string;
          thumbprint: string;
          cert_pem: string;
          chain_pem: string | null;
          key_enc: string;
          not_after: string;
        },
        [string]
      >(
        `SELECT id, environment, thumbprint, cert_pem, chain_pem, key_enc, not_after
           FROM certificate WHERE id = ?`,
      )
      .get(ctx.params.id!);
    if (!row || row.environment !== ctx.instance!.environment) {
      throw notFound(`no certificate ${ctx.params.id} in ${ctx.instance!.environment}`);
    }
    // An expired identity is not served at all. Presenting it would fail the TLS handshake anyway,
    // but failing here names the reason once instead of once per request.
    if (Date.parse(row.not_after) <= Date.now()) {
      throw new HttpError(
        409,
        "Conflict",
        `certificate ${row.id} expired at ${row.not_after}; upload a replacement`,
      );
    }
    return json(
      {
        id: row.id,
        thumbprint: row.thumbprint,
        certPem: row.cert_pem,
        keyPem: decrypt(row.key_enc, ctx.app.kek),
        ...(row.chain_pem ? { chainPem: row.chain_pem } : {}),
      },
      { headers: { "cache-control": "no-store" } },
    );
  });

  /**
   * The projection, for humans. Admin-only: it is every subscription's key hash and every
   * route's policy in one document (review V2-08). The fleet view reads summary data from
   * `/api/targets/:environment/health` instead.
   */
  router.add("GET", "/api/environments/:environment/config", admin("the rendered gateway config is admin-only"), (ctx) => {
    const environment = assertEnvironment(ctx.app.config, ctx.params.environment!, "path");
    return json(buildConfig(ctx.app.db, ctx.app.kek, environment, ctx.app.config), {
      headers: { "cache-control": "no-store" },
    });
  });

  router.add("GET", "/healthz", PUBLIC, () => json({ ok: true, service: "control-plane" }));

  router.add("GET", "/readyz", PUBLIC, (ctx) => {
    const version = ctx.app.db
      .query<{ v: number }, []>("SELECT MAX(version) AS v FROM schema_version")
      .get();
    // The incremental build's comparisons with the full one (incremental-config): a mismatch is a
    // defect that has already been corrected for, and this is where an operator sees it happened.
    // Counts only: this endpoint is public, and the detail names resources; it is in the log.
    const { mode, checks, mismatches, lastMismatchAt } = ctx.app.gatewayConfig.verification;
    return json({
      ok: true,
      schemaVersion: version?.v ?? 0,
      wireVersion: CONFIG_VERSION,
      configVerification: { mode, checks, mismatches, lastMismatchAt },
      configDelivery: ctx.app.gatewayConfig.delivery,
      telemetryPartial: metricsPartial(ctx.app.db),
    });
  });
}
