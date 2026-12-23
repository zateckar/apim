import { randomUUID } from "node:crypto";
import type { DB } from "./db.ts";
import type { CpConfig } from "./config.ts";
import {
  can,
  parseCookies,
  policyOf,
  sessionRow,
  sessionUser,
  sessionValid,
  SESSION_COOKIE,
  sessionIdFor,
  type User,
} from "./auth.ts";
import { refreshClaimsIfDue } from "./auth-oidc.ts";
import { hashToken } from "./crypto.ts";
// Imported as values as well as re-exported below: a bare `export … from` creates no local
// binding, and `readJson` raises a `badRequest` in this file.
import { badRequest, forbidden, HttpError, notFound } from "./errors.ts";
import { assertNotAwaitingPasswordChange, userFor } from "./principals.ts";
import type { QuotaService } from "./quota.ts";
import type { GatewayConfigCache } from "./gateway-config-cache.ts";
import type { TelemetryAggregator } from "./telemetry.ts";

/**
 * A router over Bun's HTTP server, in place of a framework (design section 2). Middleware
 * ordering is not a hazard here because there is no middleware chain: authentication, the CSRF
 * origin check and error shaping happen once, in `dispatch`, in a fixed order.
 */
export interface App {
  db: DB;
  config: CpConfig;
  kek: Buffer;
  gatewayConfig: GatewayConfigCache;
  projections?: import("./projections.ts").Projections;
  /** Reports arrive on the gateway poll and are flushed in batches (plan section 10). */
  telemetry: TelemetryAggregator;
  /** Quota deltas arrive on the same poll and are summed the same way (design section 5.7). */
  quota: QuotaService;
}

export interface InstanceIdentity {
  id: string;
  targetId: string;
  environment: string;
  name: string;
}

export interface Ctx {
  app: App;
  req: Request;
  url: URL;
  params: Record<string, string>;
  requestId: string;
  user: User | null;
  /** The stored id, never the cookie's value: see `sessionIdFor`. */
  sessionId: string | null;
  instance: InstanceIdentity | null;
  /** Who may call the route this request matched — what `dispatch` and `reauthorize` enforce. */
  access: Access;
  /** The body, once `readJson` has read it: a route whose owner is named in it is read by `dispatch`. */
  body?: { bytes: number; value: unknown };
}

/** A request on a route that requires a session: the caller is known. */
export interface SessionCtx extends Ctx {
  user: User;
}

/** A request from a gateway instance: the instance is known. */
export interface InstanceCtx extends Ctx {
  instance: InstanceIdentity;
}

/** The application id(s) that own what a route changes. Any one of them is enough. */
export type Owners = string | null | undefined | readonly (string | null | undefined)[];

/**
 * Who may call a route, declared where it is registered (auth-and-access, "Enforce one
 * authorization rule on the server, on every request"). The one rule — you may change what your
 * applications own, you may read everything, an administrator may change anything — used to be
 * written out by hand in five forms across 155 handlers; declared, it is enforced here, before the
 * handler runs, and again once the body is in (`reauthorize`), and it is something a test can list.
 *
 * - `read` — anybody signed in. A handler may still filter or decorate what it returns by `can`.
 * - `self` — changes only the caller's own account, sessions or history, so there is no owner.
 * - `admin` — an administrator.
 * - `owner` — a member of an application `of` returns, or an administrator. `of` reads the path;
 *   it throws `notFound` for a row that is not there, so a missing object is still a `404`.
 * - `owner-in-body` — the same, for a route that names the owning application in its body: the
 *   body is read before the handler runs (`maxBytes`, default `readJson`'s), and `of` reads it.
 *
 * A handler may add a narrower rule of its own *after* its body — an administrator-only field, a
 * second object it names — and those are the carve-outs `auth-and-access` enumerates. What it may
 * not do any longer is decide the route's own rule, before the body, where nothing re-checks it.
 */
export type Access =
  | { kind: "public" }
  | { kind: "instance" }
  | { kind: "read" }
  | { kind: "self" }
  | { kind: "admin"; what: string }
  | { kind: "owner"; what: string; of: (ctx: SessionCtx) => Owners }
  | {
      kind: "owner-in-body";
      what: string;
      of: (body: never, ctx: SessionCtx) => Owners;
      maxBytes?: (config: CpConfig) => number;
    };

export type SessionAccess = Exclude<Access, { kind: "public" } | { kind: "instance" }>;

export const PUBLIC = { kind: "public" } as const;
export const INSTANCE = { kind: "instance" } as const;
export const READ = { kind: "read" } as const;
export const SELF = { kind: "self" } as const;

export function admin(what: string): SessionAccess {
  return { kind: "admin", what };
}

export function owner(what: string, of: (ctx: SessionCtx) => Owners): SessionAccess {
  return { kind: "owner", what, of };
}

export function ownerInBody<B>(
  what: string,
  of: (body: B, ctx: SessionCtx) => Owners,
  options: { maxBytes?: (config: CpConfig) => number } = {},
): SessionAccess {
  return { kind: "owner-in-body", what, of: of as (body: never, ctx: SessionCtx) => Owners, ...options };
}

export type Handler<C extends Ctx = Ctx> = (ctx: C) => Response | Promise<Response>;

// The refusals live in `errors.ts` since v5 and are re-exported here, because everything that
// raises one imports it from the router and there is no reason for that to change.
export {
  badGateway,
  badRequest,
  conflict,
  forbidden,
  HttpError,
  notFound,
  serviceUnavailable,
  tooManyRequests,
  unauthorized,
} from "./errors.ts";

interface Route {
  method: string;
  pattern: string;
  segments: string[];
  access: Access;
  handler: Handler<never>;
}


export class Router {
  private routes: Route[] = [];

  add(method: string, pattern: string, access: typeof PUBLIC, handler: Handler): this;
  add(method: string, pattern: string, access: typeof INSTANCE, handler: Handler<InstanceCtx>): this;
  add(method: string, pattern: string, access: SessionAccess, handler: Handler<SessionCtx>): this;
  add(method: string, pattern: string, access: Access, handler: Handler<never>): this {
    this.routes.push({
      method,
      pattern,
      segments: pattern.split("/").filter(Boolean),
      access,
      handler,
    });
    return this;
  }

  /** Every route and who may call it: what `test/access.test.ts` holds the one rule against. */
  list(): { method: string; pattern: string; access: Access }[] {
    return this.routes.map(({ method, pattern, access }) => ({ method, pattern, access }));
  }

  match(method: string, pathname: string): { route: Route; params: Record<string, string> } | null {
    const parts = pathname.split("/").filter(Boolean);
    let pathMatched = false;
    for (const route of this.routes) {
      if (route.segments.length !== parts.length) continue;
      const params: Record<string, string> = {};
      let ok = true;
      for (let i = 0; i < route.segments.length; i++) {
        const seg = route.segments[i]!;
        if (seg.startsWith(":")) params[seg.slice(1)] = parts[i]!;
        else if (seg !== parts[i]) {
          ok = false;
          break;
        }
      }
      if (!ok) continue;
      pathMatched = true;
      if (route.method !== method) continue;
      // Decoded only for the route that answers, and a stray `%` is the caller's mistake rather than
      // an unexpected error (review 2026-12-23 §M2).
      try {
        for (const name of Object.keys(params)) params[name] = decodeURIComponent(params[name]!);
      } catch {
        throw badRequest("the address is not valid percent-encoding");
      }
      return { route, params };
    }
    if (pathMatched) throw new HttpError(405, "Method Not Allowed", `${method} is not allowed here`);
    return null;
  }
}

export function json(data: unknown, init: ResponseInit = {}): Response {
  const headers = new Headers(init.headers);
  headers.set("content-type", "application/json; charset=utf-8");
  return new Response(JSON.stringify(data), { ...init, headers });
}

export function problemResponse(
  status: number,
  title: string,
  detail: string,
  requestId: string,
  extra: Record<string, unknown> = {},
): Response {
  return new Response(
    JSON.stringify({ type: "about:blank", title, status, detail, requestId, ...extra }),
    { status, headers: { "content-type": "application/problem+json; charset=utf-8" } },
  );
}

const MUTATING = new Set(["POST", "PUT", "PATCH", "DELETE"]);

function checkOrigin(req: Request, config: CpConfig): void {
  const allowed = [config.publicUrl, config.uiDevOrigin].filter(Boolean) as string[];
  const origin = req.headers.get("origin");
  const referer = req.headers.get("referer");
  const candidate = origin ?? (referer && URL.canParse(referer) ? new URL(referer).origin : null);
  if (!candidate) {
    throw forbidden(
      "cookie-authenticated writes require an Origin header (CSRF, design section 9). " +
        `Send -H "Origin: ${config.publicUrl}".`,
    );
  }
  if (!allowed.some((a) => new URL(a).origin === candidate)) {
    throw forbidden(`Origin ${candidate} is not allowed (expected one of ${allowed.join(", ")})`);
  }
}

function instanceFrom(app: App, req: Request): InstanceIdentity {
  const header = req.headers.get("authorization") ?? "";
  const token = header.toLowerCase().startsWith("bearer ") ? header.slice(7).trim() : "";
  if (!token) throw new HttpError(401, "Unauthorized", "a gateway instance bearer token is required");

  // Looked up by hash rather than walked. What the walk bought was a constant-time comparison, and
  // the value being compared is already a SHA-256 of the presented token: an attacker who could
  // time this lookup would learn the shape of a digest they cannot invert, which is what makes the
  // index safe here. What the walk cost was every row of the table on every poll — a fleet of 200
  // replicas polling every 5 seconds ran 8,000 comparisons a second to answer one question.
  const presented = hashToken(token);
  const row = app.db
    .query<
      { id: string; target_id: string; name: string; environment: string },
      [string]
    >(
      `SELECT gi.id, gi.target_id, gi.name, t.environment
         FROM gateway_instance gi JOIN target t ON t.id = gi.target_id
        WHERE gi.revoked_at IS NULL AND gi.token_hash = ?`,
    )
    .get(presented);
  if (row) {
    return { id: row.id, targetId: row.target_id, environment: row.environment, name: row.name };
  }
  throw new HttpError(401, "Unauthorized", "unknown or revoked gateway instance token");
}

export async function dispatch(app: App, router: Router, req: Request, url = new URL(req.url)): Promise<Response> {
  const requestId = randomUUID();
  try {
    const matched = router.match(req.method, url.pathname);
    if (!matched) throw notFound(`no route for ${req.method} ${url.pathname}`);

    const cookies = parseCookies(req.headers.get("cookie"));
    const sessionId = sessionIdFor(cookies[SESSION_COOKIE]);
    const policy = policyOf(app.config);
    const access = matched.route.access;
    let user: User | null = null;
    let instance: InstanceIdentity | null = null;

    if (access.kind === "instance") {
      instance = instanceFrom(app, req);
    } else {
      // An OIDC session's roles and applications are re-read from the identity provider on a bounded
      // interval, and that has to happen before the directory is consulted (v5 `[P1-13]`). It is
      // skipped for the authentication routes themselves, which would otherwise recurse.
      if (!url.pathname.startsWith("/api/auth/") && !url.pathname.startsWith("/auth/")) {
        await refreshClaimsIfDue(app, sessionId);
      }
      user = sessionUser(app.db, sessionId, policy);
      if (access.kind !== "public") {
        if (!user) throw new HttpError(401, "Unauthorized", "sign in first", { code: "no_session" });
        if (MUTATING.has(req.method)) checkOrigin(req, app.config);
        // A forced password change is a gate, not a suggestion: everything but reading who you
        // are, changing the password and signing out is refused until it is done (plan §5.3).
        assertNotAwaitingPasswordChange(app, user, url.pathname);
      }
    }

    const ctx: Ctx = {
      app,
      req,
      url,
      params: matched.params,
      requestId,
      user,
      sessionId,
      instance,
      access,
    };
    // The route's own rule, before the handler sees the request. A route whose owner is named in
    // its body has that body read here, so the check still precedes everything the handler does.
    authorize(ctx);
    if (access.kind === "owner-in-body") await readJson(ctx, access.maxBytes?.(app.config));
    const response = await (matched.route.handler as Handler)(ctx);
    response.headers.set("x-request-id", requestId);
    return response;
  } catch (err) {
    if (err instanceof HttpError) {
      return problemResponse(err.status, err.title, err.detail, requestId, err.extra);
    }
    console.error(`[cp] unhandled error on ${req.method} ${url.pathname}`, err);
    // The message is logged above and not answered: it can name a table, a file or an internal host
    // (auth-and-access, "An unexpected error escapes a handler").
    return problemResponse(
      500,
      "Internal Server Error",
      `Something went wrong in the portal. Give request ${requestId} to an administrator, who can find it in the log`,
      requestId,
    );
  }
}

function ownerIds(owners: Owners): string[] {
  const list = typeof owners === "string" || owners == null ? [owners] : owners;
  return list.filter((id): id is string => typeof id === "string" && id !== "");
}

/**
 * The route's declared rule, against `ctx.user` as it stands. Called by `dispatch` before the
 * handler and by `reauthorize` once the body is in, so the check a write rests on is always the
 * one made last. `owner-in-body` has nothing to check until `readJson` has put the body on `ctx`.
 */
function authorize(ctx: Ctx): void {
  const { access, user } = ctx;
  if (!user) return;
  switch (access.kind) {
    case "admin":
      if (!user.isAdmin) throw forbidden(access.what);
      return;
    case "owner":
      assertOwns(user, access.of(ctx as SessionCtx), access.what);
      return;
    case "owner-in-body": {
      if (!ctx.body) return;
      const value = ctx.body.value;
      const body = value !== null && typeof value === "object" && !Array.isArray(value) ? value : {};
      // A list passes the check when any one of its entries is the caller's, and the handler then binds
      // all of it. The routes that name one application say one.
      const named = (body as { applicationId?: unknown }).applicationId;
      if (named !== undefined && named !== null && typeof named !== "string") {
        throw badRequest("applicationId: expected one application id");
      }
      assertOwns(user, access.of(body as never, ctx as SessionCtx), access.what);
      return;
    }
  }
}

function assertOwns(user: User, owners: Owners, what: string): void {
  if (user.isAdmin) return;
  if (!ownerIds(owners).some((id) => can(user, id))) {
    throw forbidden(`${what}: you are not a member of the owning application and not an admin`);
  }
}

/**
 * Authority is decided once, in `dispatch`, and a handler then awaits its body — for as long as the
 * client takes to send it, since nothing bounds a body that arrives a byte at a time inside the idle
 * timeout. A revocation that commits in between (an instance revoked, a principal disabled or
 * demoted, a session signed out) never reached the handler, which resumed on what was true when it
 * started: a revoked instance was handed a document with backend secrets in it, and a disabled
 * administrator's in-flight PATCH re-enabled them (`formal/Formal/Revocation.lean`).
 *
 * Re-resolves the caller from the database, synchronously, and refuses if it is gone. `readJson`
 * and the gateway's `readReport` call it once the body is in; a handler whose write depends on who
 * the caller is calls it again after its last `await`, so the check and the write share a tick.
 *
 * A caller who is still there but can do less is judged by the route's declared rule, evaluated
 * again: an administrator's route re-checks the role, an owner's route re-runs its resolver against
 * the owning row as it is now — so an API handed to another application mid-body is refused even
 * though the caller lost nothing, and a membership the route never rested on does not refuse. A
 * retry is judged on the new authority. The fresh user is written into the object `ctx.user`
 * already points at, not swapped for it: handlers hold `const user = ctx.user` from before the body,
 * and a swap left them reading the pre-body copy (`formal/Formal/Revocation.lean`).
 */
export function reauthorize(ctx: Ctx): void {
  if (ctx.instance) {
    const live = ctx.app.db
      .query<{ id: string }, [string]>(
        "SELECT id FROM gateway_instance WHERE id = ? AND revoked_at IS NULL",
      )
      .get(ctx.instance.id);
    if (!live) throw new HttpError(401, "Unauthorized", "unknown or revoked gateway instance token");
  }
  if (ctx.user) {
    const row = sessionRow(ctx.app.db, ctx.sessionId);
    const user = sessionValid(row) ? userFor(ctx.app.db, row!.user_id) : null;
    if (!user) throw new HttpError(401, "Unauthorized", "sign in first", { code: "no_session" });
    Object.assign(ctx.user, user);
    // The declared rule again, against the caller as they are now. An `admin` or `owner` route
    // passed it at dispatch, so a refusal here is the authority that changed underneath the body;
    // `owner-in-body` is meeting its body for the first time, and is refused like any other.
    try {
      authorize(ctx);
    } catch (err) {
      const recheck = ctx.access.kind === "admin" || ctx.access.kind === "owner";
      if (recheck && err instanceof HttpError && err.status === 403) {
        throw new HttpError(403, "Forbidden", "your access changed while this request was in flight; try again", {
          code: "authority_changed",
        });
      }
      throw err;
    }
  }
}

/** A body as text, never holding more than `maxBytes` of it. The gateway's poll reads through this too. */
export async function readBounded(req: Request, maxBytes: number, tooLarge: () => HttpError): Promise<string> {
  const declared = Number(req.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > maxBytes) throw tooLarge();
  const body = req.body;
  if (!body) {
    const text = await req.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) throw tooLarge();
    return text;
  }
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const result = await reader.read();
    if (result.done) break;
    size += result.value.byteLength;
    if (size > maxBytes) {
      await reader.cancel().catch(() => {});
      throw tooLarge();
    }
    chunks.push(result.value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * The request body as JSON, refused **before** it is read if it is too large.
 *
 * The check used to run on the string `req.text()` had already produced, which meant the cap never
 * prevented the allocation it exists to prevent: a 500 MB body was materialised in the heap of the
 * one process every gateway polls, and only then answered `400`. `Content-Length` is checked first
 * so an oversized body is refused without being read, and the body is then read through a counter
 * so a chunked request — which declares no length — is cut off at the same bound rather than
 * trusted.
 *
 * Bytes throughout. `String.length` counts UTF-16 units, so the old test passed a body of roughly
 * three times `maxBytes` whenever its content was outside the BMP's one-byte range.
 */
export async function readJson<T>(ctx: Ctx, maxBytes = 1024 * 1024): Promise<T> {
  const tooLarge = () => badRequest(`request body larger than ${maxBytes} bytes`);
  // Already read — by `dispatch`, for a route whose owner the body names. The handler's own bound
  // still holds: it is checked against what arrived.
  if (ctx.body) {
    if (ctx.body.bytes > maxBytes) throw tooLarge();
    reauthorize(ctx);
    return ctx.body.value as T;
  }
  const text = await readBounded(ctx.req, maxBytes, tooLarge);

  let value: unknown;
  try {
    value = text.trim() === "" ? {} : JSON.parse(text);
  } catch (err) {
    // Who is asking is settled before what they sent is judged: a revoked caller hears `401`.
    reauthorize(ctx);
    throw badRequest(`body is not valid JSON: ${(err as Error).message}`);
  }
  ctx.body = { bytes: Buffer.byteLength(text, "utf8"), value };
  reauthorize(ctx);
  // Every body here has named fields, and `null` has none to read: it was answered `500`.
  if (value === null || typeof value !== "object") throw badRequest("the body has to be a JSON object");
  return value as T;
}

export function requireUser(ctx: Ctx): User {
  if (!ctx.user) throw new HttpError(401, "Unauthorized", "sign in first", { code: "no_session" });
  return ctx.user;
}
