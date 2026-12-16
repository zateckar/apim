import { API_VERSION_PATTERN } from "../../../shared/types";

// frontend-visual-system: use the contract's bounds before sending a request.
export const NAME_PATTERN = "[a-z0-9][a-z0-9\\-]{1,60}";
export const NAME_HINT = "2–61 lowercase letters, digits or hyphens.";
export const VERSION_HINT = "Use v1, v2, v3… Positive integers only; no leading zeroes.";
export function nameError(value: string): string | null {
  return new RegExp(`^${NAME_PATTERN}$`).test(value) ? null : NAME_HINT;
}
export function versionError(value: string): string | null {
  return API_VERSION_PATTERN.test(value) ? null : VERSION_HINT;
}
export function httpUrlError(value: string, optional = false): string | null {
  if (!value.trim() && optional) return null;
  try {
    const url = new URL(value);
    if (["http:", "https:"].includes(url.protocol) && url.hostname && !url.username && !url.password) return null;
  } catch { /* The field supplies the correction below. */ }
  return "Enter a complete HTTP or HTTPS URL, without embedded credentials.";
}
export function integerError(value: number, min: number, max?: number): string | null {
  return Number.isInteger(value) && value >= min && (max === undefined || value <= max)
    ? null : `Enter a whole number ${max === undefined ? `of at least ${min}` : `from ${min} to ${max}`}.`;
}

/** datetime-local has no offset. Send the instant the reader chose in their local time.
 * A local clock can skip an hour in spring. Reject normalization into a different slot. */
export function promotionTimeError(value: string, now = Date.now()): string | null {
  if (!value) return null; // Immediate promotion.
  const date = new Date(value);
  if (!Number.isFinite(date.getTime()) ||
      new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16) !== value) {
    return "Choose an existing local date and time.";
  }
  const delay = date.getTime() - now;
  if (delay < 60_000) return "Choose a time at least one minute ahead or clear the field to promote now.";
  if (delay > 30 * 86_400_000) return "Choose a time within the next 30 days.";
  return null;
}

export function migrationDateError(value: string, now = Date.now()): string | null {
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === value &&
    value > new Date(now).toISOString().slice(0, 10)
    ? null : "Choose a date after today in UTC.";
}
