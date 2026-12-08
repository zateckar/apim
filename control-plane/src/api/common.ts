import { sha256Hex } from "../../../shared/canonical.ts";
import { badRequest, forbidden, HttpError, notFound, type Ctx } from "../router.ts";
import { can, type User } from "../auth.ts";
import { nowIso } from "../db.ts";

export interface ResourceRow {
  id: string;
  kind: string;
  name: string;
  application_id: string;
  api_version: string;
  lifecycle: string;
  sunset_at: string | null;
  created_at: string;
  updated_at: string;
  /** The catalog's marketing columns (schema-003). They belong to the resource, not to a listing
   * that could disagree with it. */
  summary: string | null;
  description: string | null;
  tags_json: string;
  docs_url: string | null;
  icon: string | null;
  visibility: string;
  /** Where a discovered contract came from, so `regenerate` knows what to re-ask (goals G4, G5). */
  discovery_url: string | null;
  /** The catalogue's taxonomy (schema-007). The domain is the first segment of the published path;
   * `null` means the row predates domains and gets one on its next save. */
  domain: string | null;
  subdomain: string | null;
  /** The Kafka topic a generated API fronts, by name (schema-016). `null` on everything else. */
  kafka_topic: string | null;
  /** `kafka-proxy` on the platform's shared proxy (schema-016). `null` on everything else. */
  platform_role: string | null;
  /** The source of a generated MCP server (schema-021), as JSON. `null` on everything else. */
  generated_from: string | null;
}

/** What a generated MCP server was derived from (schema-021). */
export interface GeneratedFrom {
  from: "rest";
  resourceId: string;
  /** The REST revision number the server was last derived from. */
  revision: number;
  /** The operations it exposes, or `null` for every operation the REST API declares. */
  operationIds: string[] | null;
}

export function generatedFromOf(row: ResourceRow): GeneratedFrom | null {
  return row.generated_from ? (JSON.parse(row.generated_from) as GeneratedFrom) : null;
}

export function getResource(ctx: Ctx, id: string): ResourceRow {
  const row = ctx.app.db
    .query<ResourceRow, [string]>("SELECT * FROM resource WHERE id = ?")
    .get(id);
  if (!row) throw notFound(`no resource ${id}`);
  return row;
}

/**
 * The owner resolver for every route under `/api/resources/:id` — `owner("…", resourceOwner)`. A
 * missing resource is a `404` from here, before any ownership is judged.
 */
export function resourceOwner(ctx: Ctx): string {
  return getResource(ctx, ctx.params.id!).application_id;
}

/**
 * The documentation link a write is asking for, or `undefined` for "leave it alone".
 *
 * Only an absolute http(s) URL is accepted: this is rendered as a link a reader clicks, and the
 * portal is not the place to find out somebody stored a `javascript:` in it. Both writers of the
 * column — `PATCH /api/resources/:id` and the publish/configure commands — go through here, so
 * there is one rule rather than two that can drift apart.
 *
 * `undefined` in means the caller's form does not carry the field at all; `null` or `""` means the
 * link is being taken off.
 */
export function readDocsUrl(value: string | null | undefined): string | null | undefined {
  if (value === undefined) return undefined;
  const trimmed = (value ?? "").trim();
  if (!trimmed) return null;
  if (trimmed.length > 500) throw badRequest("docsUrl: at most 500 characters");
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw badRequest("docsUrl: expected an absolute http(s) URL, for example https://wiki.example/api");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw badRequest("docsUrl: expected an absolute http(s) URL, for example https://wiki.example/api");
  }
  return trimmed;
}

/**
 * The one rule for a name an owner types — an API, a product, a certificate, a trust anchor, a
 * credential (openspec/project.md "Constants", API name pattern; api-publish-flow). It was written
 * out at every writer, which is how a rule ends up with nine copies that only agree by accident.
 */
export const NAME_PATTERN = /^[a-z0-9][a-z0-9-]{1,60}$/;
export const NAME_RULE = "expected 2-61 lowercase letters, digits or hyphens";

/** `name` if it satisfies {@link NAME_PATTERN}, otherwise a 400 naming `field`. */
export function assertName(name: string | null | undefined, field = "name"): string {
  if (!name || !NAME_PATTERN.test(name)) throw badRequest(`${field}: ${NAME_RULE}`);
  return name;
}

/**
 * The owner rule for a *second* object a handler names after its body — a certificate a binding
 * uses, the application an API is handed to. A route's own owner is declared where it is
 * registered (`owner` / `ownerInBody` in `router.ts`), not asserted here.
 */
export function assertCan(user: User | null, applicationId: string | null | undefined, what: string): void {
  if (!can(user, applicationId)) {
    throw forbidden(`${what}: you are not a member of the owning application and not an admin`);
  }
}

/**
 * A certificate a backend may present as its client identity, held to one rule whichever path sets
 * it: publish, configure and `PUT /binding`. The rule used to live only on the publish path, so the
 * binding endpoint accepted what publishing refused. The certificate must be:
 *
 * - in the binding's environment;
 * - not yet expired, because a binding to a dead identity fails every handshake;
 * - the API's own application's. That is not the owner rule, and it binds an administrator too. An
 *   upstream that trusts a certificate trusts the application it was issued to. The expiry warnings
 *   go to that application, and it cannot delete its certificate while somebody else's API still
 *   names it (app-certificates).
 */
export function assertClientCertificate(ctx: Ctx, id: string, environment: string, applicationId: string): void {
  const cert = ctx.app.db
    .query<{ name: string; environment: string; application_id: string; not_after: string }, [string]>(
      "SELECT name, environment, application_id, not_after FROM certificate WHERE id = ?",
    )
    .get(id);
  if (!cert) throw badRequest(`clientCertRef: no certificate "${id}"`);
  if (cert.environment !== environment) {
    throw badRequest(`clientCertRef: "${cert.name}" is a ${cert.environment} certificate, not ${environment}`);
  }
  if (Date.parse(cert.not_after) <= Date.now()) {
    throw badRequest(`clientCertRef: "${cert.name}" expired at ${cert.not_after}; bind its renewal instead`);
  }
  if (cert.application_id !== applicationId) {
    throw badRequest("clientCertRef: the client certificate must belong to the API's own application");
  }
}

/**
 * Bumps `updated_at`, which is what the ETag is over. Anything that changes what a resource's
 * config would render to calls this — including things stored outside the `resource` row, like a
 * binding or a TLS exception, because a stale ETag is how two editors stop seeing each other.
 */
export function touch(ctx: Ctx, resourceId: string): void {
  ctx.app.db.run("UPDATE resource SET updated_at = ? WHERE id = ?", [nowIso(), resourceId]);
}

export function etagOf(row: { id: string; updated_at: string }): string {
  return `"${sha256Hex(`${row.id}|${row.updated_at}`)}"`;
}

/** Design section 9: PATCH requires If-Match, so two owners editing at once get a conflict. */
export function assertIfMatch(ctx: Ctx, row: { id: string; updated_at: string }): void {
  const header = ctx.req.headers.get("if-match");
  if (!header) {
    throw new HttpError(
      428,
      "Precondition Required",
      "If-Match is required on this request; GET the resource first and send back its ETag",
    );
  }
  const expected = etagOf(row);
  const presented = header.split(",").map((v) => v.trim().replace(/^W\//, ""));
  if (!presented.includes("*") && !presented.includes(expected)) {
    throw new HttpError(
      412,
      "Precondition Failed",
      `If-Match does not match the current ETag ${expected}; someone else changed this resource`,
    );
  }
}

/**
 * `environment` if it is a stage of the promotion chain. One check with one message, where there
 * were two dozen with five wordings. `404` when the name is a segment of the address — the thing
 * addressed does not exist — and `400` when it is a field of the request.
 */
export function assertEnvironment(
  config: { promotionChain: string[] },
  environment: string,
  where: "field" | "path" = "field",
): string {
  if (!config.promotionChain.includes(environment)) {
    const detail = `unknown environment "${environment}" (PROMOTION_CHAIN is ${config.promotionChain.join(",")})`;
    throw where === "path" ? notFound(detail) : badRequest(detail);
  }
  return environment;
}

/** `?environment=`, defaulting to the first stage of the chain. */
export function environmentOf(ctx: Ctx, fallbackToQuery = true): string {
  const fromQuery = fallbackToQuery ? ctx.url.searchParams.get("environment") : null;
  return assertEnvironment(ctx.app.config, fromQuery ?? ctx.app.config.promotionChain[0]!);
}

export interface Page {
  limit: number;
  offset: number;
}

/** Design section 14: `?limit=&cursor=` is a contract, not a per-route decision. */
export function pageOf(ctx: Ctx): Page {
  const limitRaw = ctx.url.searchParams.get("limit");
  const limit = limitRaw ? Number(limitRaw) : 50;
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
    throw badRequest("limit: expected an integer between 1 and 200");
  }
  const cursor = ctx.url.searchParams.get("cursor");
  let offset = 0;
  if (cursor) {
    offset = Number(Buffer.from(cursor, "base64url").toString("utf8"));
    if (!Number.isInteger(offset) || offset < 0) throw badRequest("cursor: not a valid cursor");
  }
  return { limit, offset };
}

export function nextCursor(page: Page, returned: number): string | null {
  return returned < page.limit ? null : Buffer.from(String(page.offset + returned)).toString("base64url");
}
