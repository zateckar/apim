import { Router, readJson, json, badRequest, conflict, ownerInBody } from "./router.ts";
import { nowIso } from "./db.ts";
import { writeAudit } from "./audit.ts";
import { PLAYGROUND_MAX_HEADERS, PLAYGROUND_MAX_MESSAGES, PLAYGROUND_MAX_VALUE, dnMatches } from "../../shared/kafka.ts";
import { HttpError, textField } from "./errors.ts";
import { kafkaSimulated } from "./kafka-broker.ts";
import {
  KafkaWireError,
  classifySocketError,
  oauthToken,
  produceMessage,
  readMessages,
  withWireSlot,
  type WireAuth,
  type WireTarget,
} from "./kafka-wire.ts";
import { decrypt } from "./crypto.ts";
import { caBundleFor } from "./trust-store.ts";
import { type AccessRow, topic, label } from "./kafka-common.ts";

/**
 * The partition a keyed record lands on: a stable hash of the key, so one key's records stay in
 * order the way a broker's default partitioner keeps them. Not murmur2 — the simulated broker only
 * has to be consistent with itself.
 */
function partitionFor(key: string, partitions: number): number {
  let hash = 0;
  for (const character of key) hash = (Math.imul(hash, 31) + character.codePointAt(0)!) | 0;
  return Math.abs(hash) % partitions;
}

function readHeaders(raw: unknown): Array<{ key: string; value: string | null }> {
  if (raw === undefined || raw === null) return [];
  // A null value is a header without one, which Kafka keeps apart from an empty text.
  const text = (value: unknown) => (value === null ? null : String(value ?? ""));
  const entries = Array.isArray(raw)
    ? raw.map((h) => [String((h as { key?: unknown })?.key ?? ""), text((h as { value?: unknown })?.value)] as const)
    : typeof raw === "object"
      ? Object.entries(raw as Record<string, unknown>).map(([k, v]) => [k, text(v)] as const)
      : null;
  if (!entries) throw badRequest("headers: a list of { key, value }");
  const headers = entries.filter(([key]) => key.trim()).map(([key, value]) => ({ key: key.trim(), value }));
  if (headers.length > PLAYGROUND_MAX_HEADERS) throw badRequest(`headers: at most ${PLAYGROUND_MAX_HEADERS}`);
  if (headers.some((h) => h.key.length > 200 || (h.value?.length ?? 0) > 2000))
    throw badRequest("headers: a key up to 200 characters, a value up to 2000");
  return headers;
}

export function registerKafkaPlayground(router: Router) {
  /**
   * The playground (kafka-playground): one read or one write against the simulated broker, as one
   * of the application's own grants. The grant is the identity — a WRITE produces, a READ consumes —
   * and an mTLS grant is exercised with a certificate whose subject is that grant's DN, which is what
   * the broker would check. Reads are group-less: a test must not move the offsets of the consumer
   * group a real client of this grant is reading through.
   */
  router.add(
    "POST",
    "/api/kafka/topics/:id/playground",
    ownerInBody<{
      applicationId?: string;
      accessId?: string;
      action?: string;
      certificateId?: string | null;
      partition?: number | null;
      position?: { kind?: string; count?: number; offset?: number; at?: string } | null;
      maxMessages?: number;
      key?: string | null;
      headers?: unknown;
      value?: string;
      clientId?: string;
      clientSecret?: string;
    }>("use this application playground", (body) => body.applicationId, { maxBytes: () => 65536 }),
    async (ctx) => {
    const u = ctx.user,
      body = await readJson<{
        applicationId?: string;
        accessId?: string;
        action?: string;
        certificateId?: string | null;
        partition?: number | null;
        position?: { kind?: string; count?: number; offset?: number; at?: string } | null;
        maxMessages?: number;
        key?: string | null;
        headers?: unknown;
        value?: string;
        clientId?: string;
        clientSecret?: string;
      }>(ctx, 65536);
    // After the body, so what is validated below is the topic as it is now.
    const t = topic(ctx);
    if (t.state !== "ready") throw conflict("topic is unavailable");
    if (body.action !== "produce" && body.action !== "consume") throw badRequest("action: produce or consume");
    const grant = body.accessId
      ? ctx.app.db
          .query<AccessRow, [string, string, string]>(
            "SELECT * FROM kafka_access WHERE id=? AND topic_id=? AND application_id=?",
          )
          .get(textField(body.accessId, "accessId"), t.id, body.applicationId!)
      : null;
    if (!grant) throw conflict("choose one of this application's grants on the topic");
    if (grant.state !== "active") throw conflict(`the grant is ${grant.state}; only an active grant can be used`);
    const needed = body.action === "produce" ? "write" : "read";
    if (grant.operation !== needed)
      throw conflict(
        `this grant allows ${grant.operation.toUpperCase()}; ${body.action === "produce" ? "a write" : "a read"} needs ${needed.toUpperCase()}`,
      );
    // Every check below runs before anything connects, and before a wire slot is taken: a refused
    // request never holds one (kafka-playground, "Authorization-gate errors don't consume a wire slot").
    const real = !kafkaSimulated(ctx.app, t.environment);
    let auth: WireAuth | null = null;
    let oauthClient: { tokenUrl: string; clientId: string; clientSecret: string } | null = null;
    if (grant.auth_type === "mtls") {
      const cert = body.certificateId
        ? ctx.app.db
            .query<
              { application_id: string; environment: string; not_after: string; subject: string; cert_pem: string; chain_pem: string | null; key_enc: string },
              [string]
            >("SELECT application_id, environment, not_after, subject, cert_pem, chain_pem, key_enc FROM certificate WHERE id=?")
            .get(textField(body.certificateId, "certificateId"))
        : null;
      if (!cert) throw conflict("an mTLS grant is tested with a client certificate; choose one");
      if (cert.application_id !== body.applicationId || cert.environment !== t.environment)
        throw conflict(`the certificate has to be this application's, in ${label(t.environment)}`);
      if (Date.parse(cert.not_after) <= Date.now()) throw conflict("the certificate has expired");
      if (!dnMatches(cert.subject, grant.principal ?? ""))
        throw conflict(`the certificate's subject ${cert.subject} is not the grant's principal ${grant.principal}`);
      // The key is decrypted for this one request and held nowhere else: not cached, not logged,
      // never written to disk, gone with the connections in `finally` (kafka-playground, "Private
      // key material is used per request and never cached").
      if (real)
        auth = {
          kind: "mtls",
          keyPem: decrypt(cert.key_enc, ctx.app.kek),
          certPem: [cert.cert_pem.trim(), cert.chain_pem?.trim()].filter(Boolean).join("\n"),
        };
    } else if (real) {
      // OAuth: the client id and secret the reader typed, exchanged at the stage's identity provider
      // for the token the broker checks. Off where no identity provider is configured.
      const tokenUrl = ctx.app.config.kafka.oauthTokenUrl?.[t.environment];
      if (!tokenUrl)
        throw new HttpError(409, "Conflict", `OAuth testing isn't enabled for ${label(t.environment)} yet (KAFKA_OAUTH_TOKEN_URL_${t.environment.toUpperCase()}).`, { code: "oauth_disabled" });
      const clientId = typeof body.clientId === "string" ? body.clientId.trim() : "";
      const clientSecret = typeof body.clientSecret === "string" ? body.clientSecret : "";
      if (!clientId || !clientSecret) throw badRequest("clientId, clientSecret: the OAuth client this grant names, and its secret");
      if (clientId !== grant.principal)
        throw conflict(`the client id ${clientId} is not the grant's principal ${grant.principal}`);
      auth = { kind: "oauth", token: "" };
      oauthClient = { tokenUrl, clientId, clientSecret };
    }

    const partition = body.partition ?? null;
    if (partition !== null && (!Number.isInteger(partition) || partition < 0 || partition >= t.partitions))
      throw badRequest(`partition: 0–${t.partitions - 1}, or empty`);
    const detail = { applicationId: body.applicationId, accessId: grant.id, partition, simulated: !real };
    const maxMessages = ctx.app.config.kafka.playgroundMaxMessages ?? PLAYGROUND_MAX_MESSAGES;

    /**
     * A stage with a real broker is read and written with the grant's own credential, over the
     * Kafka protocol (`kafka-wire.ts`), so the broker — not the portal — decides what this principal
     * may do. The checks above stand in front of it; they are not a substitute for it.
     */
    const onWire = async <T,>(run: (target: WireTarget) => Promise<T>): Promise<T> => {
      const host = ctx.app.config.kafka.bootstrap[t.environment];
      if (!host)
        throw conflict(`${label(t.environment)}'s Kafka bootstrap host is not configured (KAFKA_BOOTSTRAP_${t.environment.toUpperCase()})`);
      const deadline = Date.now() + (ctx.app.config.kafka.timeoutMs ?? 10_000);
      const ca = caBundleFor(ctx.app.db, t.environment) ?? undefined;
      const outcome = await withWireSlot(async () => {
        try {
          let credential = auth!;
          if (credential.kind === "oauth")
            credential = { kind: "oauth", token: await oauthToken(oauthClient!.tokenUrl, oauthClient!.clientId, oauthClient!.clientSecret, { ca, deadline }) };
          // The same address the Connection card shows a consumer: the stage's host, on the port of
          // the listener this grant's authentication uses.
          const port = credential.kind === "mtls" ? ctx.app.config.kafka.mtlsPort : ctx.app.config.kafka.oauthPort;
          return await run({ host, port, ca, auth: credential, deadline });
        } catch (error) {
          const wire = error instanceof KafkaWireError ? error : classifySocketError(error);
          writeAudit(ctx.app.db, { actor: u.id, action: `kafka.${body.action}`, subject: t.id, outcome: "failed", detail: { ...detail, stage: wire.stage } });
          throw new HttpError(502, "Bad Gateway", wire.message, { code: "kafka_error", stage: wire.stage });
        }
      });
      if (outcome === "busy")
        throw new HttpError(429, "Too Many Requests", "Too many playground requests in flight right now — try again in a moment.", { code: "too_many_requests" });
      return outcome;
    };

    if (body.action === "produce") {
      if (typeof body.value !== "string" || body.value.length > PLAYGROUND_MAX_VALUE)
        throw badRequest(`message: up to ${PLAYGROUND_MAX_VALUE} characters`);
      const key = body.key ? String(body.key) : null;
      if (key && key.length > 1024) throw badRequest("key: at most 1024 characters");
      const headers = readHeaders(body.headers);
      if (real) {
        const written = await onWire((target) =>
          produceMessage(target, t.name, { key, headers, value: body.value!, partition }),
        );
        writeAudit(ctx.app.db, { actor: u.id, action: "kafka.produce", subject: t.id, outcome: "ok", detail });
        return json({
          simulated: false,
          action: "produce",
          environment: t.environment,
          record: { partition: written.partition, offset: written.offset, key, headers, value: body.value, timestamp: null },
          durationMs: written.durationMs,
        });
      }
      let record: Record<string, unknown> = {};
      ctx.app.db.transaction(() => {
        // Eviction must not change a partition's next offset or the automatic rotation.
        const automatic = partition === null && !key;
        const target = partition ?? (key ? partitionFor(key, t.partitions) : ctx.app.db
          .query<{ n: number }, [string]>("SELECT COALESCE(SUM(automatic_writes),0) AS n FROM kafka_partition_offset WHERE topic_id=?")
          .get(t.id)!.n % t.partitions);
        const { offset } = ctx.app.db.query<{ offset: number }, [string, number, number]>(
          `INSERT INTO kafka_partition_offset(topic_id,partition_no,next_offset,automatic_writes) VALUES (?,?,1,?)
           ON CONFLICT(topic_id,partition_no) DO UPDATE SET
             next_offset=next_offset+1, automatic_writes=automatic_writes+excluded.automatic_writes
           RETURNING next_offset-1 AS offset`,
        ).get(t.id, target, automatic ? 1 : 0)!;
        const at = nowIso();
        ctx.app.db.run(
          "INSERT INTO kafka_message(topic_id,application_id,value,created_at,partition_no,msg_offset,msg_key,headers_json) VALUES (?,?,?,?,?,?,?,?)",
          [t.id, body.applicationId!, body.value!, at, target, offset, key, headers.length ? JSON.stringify(headers) : null],
        );
        // The simulated broker keeps a topic's newest hundred records, whatever its retention says.
        ctx.app.db.run(
          "DELETE FROM kafka_message WHERE topic_id=? AND id NOT IN (SELECT id FROM kafka_message WHERE topic_id=? ORDER BY id DESC LIMIT 100)",
          [t.id, t.id],
        );
        record = { partition: target, offset, key, headers, value: body.value, timestamp: at };
      })();
      writeAudit(ctx.app.db, { actor: u.id, action: "kafka.produce", subject: t.id, outcome: "ok", detail });
      return json({ simulated: true, action: "produce", environment: t.environment, record });
    }

    const max = Math.min(
      maxMessages,
      Number.isInteger(body.maxMessages) && body.maxMessages! > 0 ? body.maxMessages! : maxMessages,
    );
    const position = body.position ?? { kind: "latest", count: 20 };
    const where = ["topic_id = ?"];
    const params: Array<string | number> = [t.id];
    if (partition !== null) {
      where.push("partition_no = ?");
      params.push(partition);
    }
    let order = "id DESC";
    let limit = max;
    let at = 0;
    if (position.kind === "latest") {
      const count = position.count ?? 20;
      if (!Number.isInteger(count) || count < 1 || count > 500) throw badRequest("position: the latest 1–500");
      limit = Math.min(max, count);
    } else if (position.kind === "earliest") {
      order = "id ASC";
    } else if (position.kind === "offset") {
      if (partition === null) throw badRequest("position: an offset is one partition's; choose the partition");
      if (!Number.isInteger(position.offset) || position.offset! < 0) throw badRequest("position: an offset of 0 or more");
      where.push("msg_offset >= ?");
      params.push(position.offset!);
      order = "id ASC";
    } else if (position.kind === "timestamp") {
      at = Date.parse(position.at ?? "");
      if (Number.isNaN(at)) throw badRequest("position: a timestamp to read from");
      where.push("created_at >= ?");
      params.push(new Date(at).toISOString());
      order = "id ASC";
    } else throw badRequest("position: latest, earliest, offset or timestamp");
    if (real) {
      const read = await onWire((target) =>
        readMessages(target, t.name, {
          partition,
          position:
            position.kind === "latest"
              ? { kind: "latest", count: limit }
              : position.kind === "offset"
                ? { kind: "offset", offset: position.offset! }
                : position.kind === "timestamp"
                  ? { kind: "timestamp", at }
                  : { kind: "earliest" },
          maxMessages: max,
        }),
      );
      writeAudit(ctx.app.db, { actor: u.id, action: "kafka.consume", subject: t.id, outcome: "ok", detail });
      // Newest first for the latest N, as the simulated broker answers; in written order otherwise.
      const ordered = position.kind === "latest" ? [...read.messages].reverse() : read.messages;
      return json({
        simulated: false,
        action: "consume",
        environment: t.environment,
        groupId: grant.group_id,
        partitionsRead: read.partitionsRead,
        items: ordered.map((m) => ({
          partition: m.partition,
          offset: m.offset,
          key: m.key,
          headers: m.headers,
          value: m.value,
          valueEncoding: m.valueEncoding,
          valueTruncated: m.valueTruncated,
          timestamp: new Date(m.timestamp).toISOString(),
        })),
      });
    }
    const items = ctx.app.db
      .query<
        { partition: number; offset: number; key: string | null; headers_json: string | null; value: string; timestamp: string },
        Array<string | number>
      >(
        `SELECT partition_no AS partition, msg_offset AS offset, msg_key AS key, headers_json, value, created_at AS timestamp
           FROM kafka_message WHERE ${where.join(" AND ")} ORDER BY ${order} LIMIT ${limit}`,
      )
      .all(...params)
      .map(({ headers_json, ...record }) => ({ ...record, headers: headers_json ? JSON.parse(headers_json) : [] }));
    writeAudit(ctx.app.db, { actor: u.id, action: "kafka.consume", subject: t.id, outcome: "ok", detail });
    return json({
      simulated: true,
      action: "consume",
      environment: t.environment,
      groupId: grant.group_id,
      // The latest N come newest first; a read from a position comes in the order it was written.
      items,
    });
    },
  );
}
