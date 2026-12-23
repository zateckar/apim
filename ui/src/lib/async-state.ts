import { ApiError } from "../api";

/**
 * What the last answer to a read was, and which question it answered.
 *
 * The rules `useAsync` follows, apart from React so they can be tested. A failure used to clear the
 * data, so one missed poll blanked the page: the Health screen lost every row at the moment it was
 * opened for (review 2026-12-23 §H8).
 */
export interface Settled<T> {
  scope: unknown;
  data: T | null;
  error: string | null;
  cause: unknown;
}

export const unread = <T>(scope: unknown): Settled<T> => ({ scope, data: null, error: null, cause: null });

export const answered = <T>(scope: unknown, data: T): Settled<T> => ({ scope, data, error: null, cause: null });

/**
 * A failed read keeps the answer it could not refresh, as long as it is to the same question.
 *
 * Except when the refusal is itself an answer: 403, 404 and 410 say the reader may no longer see
 * the object or that it is gone, and leaving it on screen would contradict that.
 */
export function failed<T>(last: Settled<T>, scope: unknown, cause: unknown, error: string): Settled<T> {
  const gone = cause instanceof ApiError && [403, 404, 410].includes(cause.status);
  return { scope, data: !gone && Object.is(last.scope, scope) ? last.data : null, error, cause };
}
