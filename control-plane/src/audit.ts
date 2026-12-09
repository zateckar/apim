import type { DB } from "./db.ts";
import { newId, nowIso } from "./db.ts";

/**
 * Append-only by trigger (design section 4). Every mutation writes one row: actor, action,
 * subject, outcome, and enough detail to answer "who changed this, when, and to what".
 */
export function writeAudit(
  db: DB,
  entry: {
    actor: string;
    action: string;
    subject: string;
    outcome: "ok" | "denied" | "failed";
    detail?: unknown;
  },
): void {
  db.run(
    "INSERT INTO audit (id, at, actor, action, subject, outcome, detail) VALUES (?, ?, ?, ?, ?, ?, ?)",
    [
      newId("aud"),
      nowIso(),
      entry.actor,
      entry.action,
      entry.subject,
      entry.outcome,
      entry.detail === undefined ? null : JSON.stringify(entry.detail),
    ],
  );
}

// ------------------------------------------------------------------ reading the log

/**
 * What the audit list and its export can be narrowed to (platform-administration, *Make audit events
 * easy to scan*). Every field is optional; an empty filter is the whole log.
 */
export interface AuditFilter {
  /** An action code, `resource.create`, or a prefix when it ends in a dot, `resource.`. */
  action?: string;
  /** The principal id that made the change. */
  actor?: string;
  /** The subject as stored, `kind:id`. */
  subject?: string;
  /**
   * Free text, matched case-insensitively against the action, actor, subject and outcome, and against
   * the display names of the actor and the subject — so a person can be found by name as well as id.
   */
  text?: string;
  /** Inclusive ISO-8601 bounds on the time an event was recorded. */
  from?: string;
  to?: string;
}

export interface AuditRow {
  id: string;
  at: string;
  actor: string;
  action: string;
  subject: string;
  outcome: string;
  detail: string | null;
}

/** A row's position in the log, the only thing a `nextCursor` has to carry. */
export interface AuditPosition {
  at: string;
  /** `rowid`: insertion order, which breaks a tie between two events in the same millisecond. */
  seq: number;
}

/**
 * The export refuses rather than truncates. An audit export that quietly stops at a limit is a
 * partial record that looks complete, which is worse than no export; the caller narrows the filter.
 */
export const AUDIT_EXPORT_MAX_ROWS = 5000;

export function encodeAuditPosition(position: AuditPosition): string {
  return Buffer.from(`${position.at}|${position.seq}`).toString("base64url");
}

/**
 * The position a cursor names, or `null` when it is not one this log issued. The cursor is opaque to
 * callers, but it is still checked: a hand-made one must not reach SQL as anything but a time and an
 * integer.
 */
export function decodeAuditPosition(cursor: string): AuditPosition | null {
  const parts = Buffer.from(cursor, "base64url").toString("utf8").split("|");
  if (parts.length !== 2) return null;
  const [at, seqRaw] = parts as [string, string];
  const seq = Number(seqRaw);
  if (Number.isNaN(Date.parse(at)) || !Number.isInteger(seq) || seq < 0) return null;
  return { at, seq };
}

/** `%`, `_` and the escape itself, so a search for them finds them rather than everything. */
function likeOf(text: string): string {
  return `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

/**
 * Events newest first, one page of them. `after` is the position of the last row the caller already
 * has, and the page is the rows strictly older than it — so an event recorded while a reader is
 * paging through the log moves nothing they have not seen yet, which an offset would do.
 *
 * `limit` is what the caller asks for; the caller asks for one more than it will show, to learn
 * whether there is a next page without a second query.
 */
export function auditRows(
  db: DB,
  filter: AuditFilter,
  options: { after: AuditPosition | null; limit: number },
): Array<AuditRow & { seq: number }> {
  const clauses: string[] = [];
  const params: (string | number)[] = [];

  if (filter.action) {
    if (filter.action.endsWith(".")) {
      // A prefix: `resource.` is every resource event. `substr` rather than LIKE, so an underscore in
      // a code is an underscore and not a wildcard.
      clauses.push("substr(action, 1, ?) = ?");
      params.push(filter.action.length, filter.action);
    } else {
      clauses.push("action = ?");
      params.push(filter.action);
    }
  }
  if (filter.actor) {
    clauses.push("actor = ?");
    params.push(filter.actor);
  }
  if (filter.subject) {
    clauses.push("subject = ?");
    params.push(filter.subject);
  }
  if (filter.from) {
    clauses.push("at >= ?");
    params.push(filter.from);
  }
  if (filter.to) {
    clauses.push("at <= ?");
    params.push(filter.to);
  }
  if (filter.text) {
    // The names are resolved here, in the same statement, so a search by name is a search of the
    // whole log and not of the page the screen happened to load. Each subject kind that has a name
    // is matched against the row's own subject string, the same `kind:id` the writer stored.
    const like = likeOf(filter.text);
    clauses.push(`(action LIKE ? ESCAPE '\\' OR actor LIKE ? ESCAPE '\\' OR subject LIKE ? ESCAPE '\\' OR outcome LIKE ? ESCAPE '\\'
      OR actor IN (SELECT id FROM principal WHERE display_name LIKE ? ESCAPE '\\')
      OR subject IN (SELECT 'resource:' || id FROM resource WHERE name || ' ' || api_version LIKE ? ESCAPE '\\')
      OR subject IN (SELECT 'application:' || id FROM application WHERE name LIKE ? ESCAPE '\\')
      OR subject IN (SELECT 'product:' || id FROM product WHERE name LIKE ? ESCAPE '\\')
      OR subject IN (SELECT 'user:' || id FROM principal WHERE display_name LIKE ? ESCAPE '\\'))`);
    params.push(like, like, like, like, like, like, like, like, like);
  }
  if (options.after) {
    clauses.push("(at < ? OR (at = ? AND rowid < ?))");
    params.push(options.after.at, options.after.at, options.after.seq);
  }

  const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
  params.push(options.limit);
  return db
    .query<AuditRow & { seq: number }, (string | number)[]>(
      `SELECT rowid AS seq, id, at, actor, action, subject, outcome, detail
         FROM audit ${where}
        ORDER BY at DESC, rowid DESC
        LIMIT ?`,
    )
    .all(...params);
}

// ------------------------------------------------------------------ export

export const AUDIT_CSV_COLUMNS = [
  "at",
  "actor",
  "actorName",
  "action",
  "subject",
  "subjectName",
  "outcome",
  "detail",
] as const;

export type AuditCsvRow = Record<(typeof AUDIT_CSV_COLUMNS)[number], string | null>;

/**
 * One cell, in RFC 4180 form. A cell that a spreadsheet would read as a formula is prefixed with an
 * apostrophe: a subject or a display name is typed by a person, and a name beginning with `=` would
 * otherwise run when an auditor opens the export. The apostrophe is what Excel itself does for text
 * it was told not to interpret.
 */
function csvCell(value: string | null): string {
  if (value === null) return "";
  const safe = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

export function auditCsv(rows: AuditCsvRow[]): string {
  const lines = [AUDIT_CSV_COLUMNS.join(",")];
  for (const row of rows) lines.push(AUDIT_CSV_COLUMNS.map((column) => csvCell(row[column])).join(","));
  return `${lines.join("\r\n")}\r\n`;
}
