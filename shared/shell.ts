/**
 * Text placed inside a shell command somebody is offered to copy.
 *
 * A header name may hold `'`, `` ` `` and `$` (RFC 9110), and a base path nearly anything, and both are
 * the publisher's to choose while it is the reader who pastes the line. Unquoted, the address
 * `` /x`id` `` ran `id` in the reader's terminal (review 2026-12-23, slice 6).
 */

/** `text` for the inside of double quotes, where the caller also puts a `$VARIABLE` meant to expand. */
export function inDoubleQuotes(text: string): string {
  return text.replace(/[\\"$`]/g, "\\$&");
}

/** `text` as one single-quoted shell word, in which nothing expands. */
export function shellWord(text: string): string {
  return `'${text.replaceAll("'", "'\\''")}'`;
}
