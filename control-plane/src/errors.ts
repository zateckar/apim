/**
 * The refusals, on their own, so that a module which decides something can say no without
 * depending on the HTTP layer that will report it.
 *
 * These lived in `router.ts` until v5, when the directory (`principals.ts`) needed to raise a
 * `conflict` — and `router.ts` needs the directory to resolve a session's user. Extracting the four
 * lines both sides wanted breaks the cycle instead of relying on ES modules tolerating it.
 *
 * `router.ts` re-exports every name here, so nothing else had to change.
 *
 * `extra` is spread into the `application/problem+json` body, which is how a refusal carries the
 * remedy the UI links to (`fix: { screen, resourceId, environment }`).
 */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly title: string,
    readonly detail: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(`${status} ${title}: ${detail}`);
  }
}

export function badRequest(detail: string, extra: Record<string, unknown> = {}): HttpError {
  return new HttpError(400, "Bad Request", detail, extra);
}
export function unauthorized(detail: string, extra: Record<string, unknown> = {}): HttpError {
  return new HttpError(401, "Unauthorized", detail, extra);
}
export function forbidden(detail: string, extra: Record<string, unknown> = {}): HttpError {
  return new HttpError(403, "Forbidden", detail, extra);
}
export function notFound(detail: string): HttpError {
  return new HttpError(404, "Not Found", detail);
}
export function conflict(detail: string, extra: Record<string, unknown> = {}): HttpError {
  return new HttpError(409, "Conflict", detail, extra);
}
export function tooManyRequests(detail: string, retryAfterSec: number): HttpError {
  return new HttpError(429, "Too Many Requests", detail, { retryAfterSec });
}
/**
 * Something the control plane reached out to did not answer. Distinct from `badRequest` on
 * purpose: the caller's request was fine, an endpoint somebody registered is down, and telling
 * them to fix their request would send them looking in the wrong place.
 */
export function badGateway(detail: string): HttpError {
  return new HttpError(502, "Bad Gateway", detail);
}

/**
 * A text field of a JSON body, trimmed; `""` when it is absent or `null`. The type a handler gives its
 * body is a claim about it, not a check: `{"name": 5}` reached `.trim()` and was answered `500`
 * (review 2026-12-23, slice 1).
 */
export function textField(value: unknown, field: string): string {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string") throw badRequest(`${field}: expected text`);
  return value.trim();
}

/** A text field that is kept as written, absent and `null` allowed: only that it is text. */
export function assertText(value: unknown, field: string): asserts value is string | null | undefined {
  if (value !== undefined && value !== null && typeof value !== "string") throw badRequest(`${field}: expected text`);
}

/** A list of ids in a JSON body; empty when it is absent or `null`. */
export function idList(value: unknown, field: string): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || !value.every((id) => typeof id === "string")) {
    throw badRequest(`${field}: expected a list of ids`);
  }
  return value;
}

/** An upstream this process depends on is unreachable, and the next attempt may well work. */
export function serviceUnavailable(detail: string, extra: Record<string, unknown> = {}): HttpError {
  return new HttpError(503, "Service Unavailable", detail, extra);
}
