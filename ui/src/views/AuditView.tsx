import { api } from "../api";
import { useEffect, useRef, useState } from "react";
import { RefreshButton, Panel, Link, Notice, Skeleton, EmptyState, StatusChip, TextField, describe } from "../components";
import { formatDateTime } from "../lib/datetime";
import { auditActionLabel } from "../lib/audit-actions";
import { auditOutcomeChip } from "../lib/status";
import { resourceAddress } from "../lib/routes";

interface AuditRow {
  id: string;
  at: string;
  actor: string;
  /** The principal's display name, or the stored id when nobody by that id exists any more. */
  actorName?: string;
  action: string;
  subject: string;
  /** The subject's name for the kinds that have one; `null` when it is gone or never had one. */
  subjectName?: string | null;
  outcome: string;
  detail: string | null;
}

interface AuditPage {
  items: AuditRow[];
  nextCursor: string | null;
}

/** How many rows one request asks for, and how many a "Load more" adds. */
export const PAGE = 50;

/**
 * What the filter bar holds. Every field is text, because that is what an input gives back; the
 * server does the reading of a date or a code, and says so in a 400 when it cannot.
 */
export interface AuditFilters {
  action: string;
  actor: string;
  from: string;
  to: string;
  text: string;
}

const NO_FILTERS: AuditFilters = { action: "", actor: "", from: "", to: "", text: "" };

/**
 * Where a subject can be looked at, from the `kind:id` the audit row stores. Only the kinds with a
 * screen of their own get a link; the rest are named or shown as stored, because a link to a place
 * that cannot show the thing is worse than none.
 */
export function subjectHref(subject: string): string | null {
  const at = subject.indexOf(":");
  if (at <= 0) return null;
  const kind = subject.slice(0, at);
  const id = encodeURIComponent(subject.slice(at + 1));
  switch (kind) {
    case "resource":
      return resourceAddress({ id });
    case "application":
      return `/applications/${id}`;
    case "user":
      return `/users/${id}`;
    default:
      return null;
  }
}

/**
 * The query string the list and the export share. A blank field is left out, so the server is asked
 * only what was typed, and a date the person has not finished typing is not sent as a half-date.
 */
export function auditQuery(filters: AuditFilters): URLSearchParams {
  const params = new URLSearchParams();
  const fields: Array<[string, string]> = [
    ["action", filters.action],
    ["actor", filters.actor],
    ["from", filters.from],
    ["to", filters.to],
    ["q", filters.text],
  ];
  for (const [name, value] of fields) {
    const trimmed = value.trim();
    if (trimmed) params.set(name, trimmed);
  }
  return params;
}

function isFiltered(filters: AuditFilters): boolean {
  return Object.values(filters).some((value) => value.trim() !== "");
}

/**
 * The value as it stood `ms` after it last changed. A search is sent once the typing pauses rather
 * than once per letter, and the screen keeps showing the last answer until the new one arrives.
 */
function useSettled<T>(value: T, ms: number): T {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(value), ms);
    return () => clearTimeout(timer);
  }, [value, ms]);
  return settled;
}

export function AuditView() {
  const [filters, setFilters] = useState<AuditFilters>(NO_FILTERS);
  const settled = useSettled(filters, 300);
  const [items, setItems] = useState<AuditRow[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [moreError, setMoreError] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);
  const [refreshes, setRefreshes] = useState(0);
  // Each first page starts a new generation. An answer from an earlier one, for a search the person
  // has since changed, is dropped rather than drawn under the filters now shown.
  const generation = useRef(0);
  const filtered = isFiltered(settled);

  useEffect(() => {
    const id = ++generation.current;
    setItems([]);
    setNext(null);
    setError(null);
    setMoreError(null);
    setLoading(true);
    const params = auditQuery(settled);
    params.set("limit", String(PAGE));
    api
      .get<AuditPage>(`/api/audit?${params}`)
      .then((page) => {
        if (id !== generation.current) return;
        setItems(page.items);
        setNext(page.nextCursor);
      })
      .catch((err) => {
        if (id === generation.current) setError(describe(err));
      })
      .finally(() => {
        if (id === generation.current) setLoading(false);
      });
  }, [settled, refreshes]);

  function loadMore() {
    if (!next) return;
    const id = generation.current;
    const params = auditQuery(settled);
    params.set("limit", String(PAGE));
    params.set("cursor", next);
    setLoadingMore(true);
    setMoreError(null);
    api
      .get<AuditPage>(`/api/audit?${params}`)
      .then((page) => {
        if (id !== generation.current) return;
        setItems((rows) => [...rows, ...page.items]);
        setNext(page.nextCursor);
      })
      .catch((err) => {
        if (id === generation.current) setMoreError(describe(err));
      })
      .finally(() => {
        if (id === generation.current) setLoadingMore(false);
      });
  }

  async function exportCsv() {
    setExporting(true);
    setExportError(null);
    try {
      const text = await api.getText(`/api/audit/export?${auditQuery(settled)}`);
      // A byte-order mark first, so a spreadsheet reads the names in the file as UTF-8 and not as
      // the local code page.
      const url = URL.createObjectURL(new Blob(["\uFEFF", text], { type: "text/csv;charset=utf-8" }));
      const link = document.createElement("a");
      link.href = url;
      link.download = `audit-${new Date().toISOString().slice(0, 10)}.csv`;
      document.body.append(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
    } catch (err) {
      setExportError(describe(err));
    } finally {
      setExporting(false);
    }
  }

  const set = (field: keyof AuditFilters) => (value: string) =>
    setFilters((current) => ({ ...current, [field]: value }));

  return (
    <>
      <div className="directory-toolbar audit-toolbar">
        <TextField
          label="Search events"
          value={filters.text}
          onChange={set("text")}
          placeholder="Actor, action, subject, outcome or a name"
        />
        <TextField
          label="Action"
          value={filters.action}
          onChange={set("action")}
          placeholder="resource.create, or resource. for all of them"
        />
        <TextField label="Actor" value={filters.actor} onChange={set("actor")} placeholder="User id" />
        <TextField label="From" type="date" value={filters.from} onChange={set("from")} />
        <TextField label="To" type="date" value={filters.to} onChange={set("to")} />
        {filtered && (
          <button type="button" className="btn" onClick={() => setFilters(NO_FILTERS)}>Clear filters</button>
        )}
        <RefreshButton label="Refresh events" onClick={() => setRefreshes((n) => n + 1)} />
      </div>
      <div className="native-actions">
        <span className="muted small">
          {/* Unfiltered only: with a filter on, the empty state already says the filters search the
              whole log, and this line said it again above it (ui-review D5). */}
          {filtered || error ? "" : "Showing the whole audit log, newest first."}
        </span>
        <button type="button" className="btn sm" onClick={exportCsv} disabled={exporting}>
          {exporting ? "Exporting…" : "Export CSV"}
        </button>
      </div>
      {/* The failure is said once, here; the table is not drawn under it, so nothing claims the
          audit is empty when it could not be read (`platform-administration`, *Directory or audit
          reads fail*). */}
      <Notice kind="error">
        {error && <>{error} <button type="button" className="btn sm" disabled={loading} onClick={() => setRefreshes((n) => n + 1)}>Try again</button></>}
      </Notice>
      <Notice kind="error">{exportError}</Notice>
      {!error && (
        <Panel>
          {loading && items.length === 0 ? <Skeleton rows={5} /> : items.length === 0 ? (
            filtered ? (
              <EmptyState
                title="No matching events"
                detail="The filters search the whole audit log, not only the latest events."
                action={<button type="button" className="btn" onClick={() => setFilters(NO_FILTERS)}>Clear filters</button>}
              />
            ) : (
              <EmptyState title="No audit events yet" detail="Sign-ins and changes to the platform appear here." action={<RefreshButton label="Refresh events" onClick={() => setRefreshes((n) => n + 1)} />} />
            )
          ) : (
            <>
              <table>
                <thead>
                  <tr>
                    <th>When</th>
                    <th>Actor</th>
                    <th>Action</th>
                    <th>Subject</th>
                    <th>Outcome</th>
                    <th>Detail</th>
                  </tr>
                </thead>
                <tbody>
                  {items.map((row) => (
                    <AuditLine key={row.id} row={row} />
                  ))}
                </tbody>
              </table>
              <div className="native-actions">
                <span className="muted small">
                  Showing {items.length} event{items.length === 1 ? "" : "s"}
                  {next ? ", with more to load" : ""}
                </span>
                {next && (
                  <button type="button" className="btn sm" onClick={loadMore} disabled={loadingMore}>
                    {loadingMore ? "Loading…" : "Load more"}
                  </button>
                )}
              </div>
              <Notice kind="error">{moreError}</Notice>
            </>
          )}
        </Panel>
      )}
    </>
  );
}

/**
 * One event. The action is said in words, with its code beneath it in the monospace secondary line,
 * the same pairing as the actor and the subject: a person reads the name and a search uses the code.
 */
function AuditLine({ row }: { row: AuditRow }) {
  const actorNamed = row.actorName && row.actorName !== row.actor;
  const subjectLink = subjectHref(row.subject);
  const subjectLabel = row.subjectName ?? row.subject;
  return (
    <tr>
      <td className="muted">{formatDateTime(row.at)}</td>
      <td>
        {actorNamed ? (
          <>
            <Link to={`/users/${encodeURIComponent(row.actor)}`}>{row.actorName}</Link>
            <div className="mono small muted">{row.actor}</div>
          </>
        ) : (
          <span className="mono">{row.actor}</span>
        )}
      </td>
      <td>
        <span>{auditActionLabel(row.action)}</span>
        <div className="mono small muted">{row.action}</div>
      </td>
      <td>
        {row.subjectName ? (
          <>
            {subjectLink ? <Link to={subjectLink}>{subjectLabel}</Link> : subjectLabel}
            <div className="mono small muted">{row.subject}</div>
          </>
        ) : (
          <span className="mono muted">{row.subject}</span>
        )}
      </td>
      <td>
        <StatusChip chip={auditOutcomeChip(row.outcome)} />
      </td>
      <td className="audit-detail">
        {row.detail ? <details><summary>View details</summary><pre>{row.detail}</pre></details> : <span className="muted">—</span>}
      </td>
    </tr>
  );
}
