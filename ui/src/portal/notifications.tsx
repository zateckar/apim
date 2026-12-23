import { readLocal, removeLocal } from "../lib/storage";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { api } from "../api";
import { ReadNotice, describe as errorText, EmptyState, Link, Notice, Panel, Skeleton, StatusChip, envLabel, go, useAsync } from "../components";
import { formatAgo, formatDateTime } from "../lib/datetime";
import { mailChip } from "../lib/status";
import * as I from "./icons";
import type { Session } from "../App";

/**
 * The bell and the mailbox — two renderings of one feed.
 *
 * The feed is the portal's email outbox for the selected application (`GET /api/notifications`).
 * The bell shows the headline and links to the screen that acts on it; the mailbox shows the whole
 * message. Neither invents an event: if the bell says access was requested, a message saying so was
 * composed, and the mailbox has it.
 *
 * What is *read* is kept on the control plane, per reader (`mail_read_state`, schema-024), so a
 * message read on one device is read on the next. Both surfaces read the same answer from the same
 * feed and change it through the same endpoint; a change made on one surface reaches the other
 * through a page event, and a change made in another tab reaches this one on its next poll.
 */

export interface Notification {
  id: string;
  applicationId: string;
  applicationName: string;
  kind: string;
  title: string;
  body: string | null;
  to: string[];
  state: string;
  at: string;
  environment: string | null;
  tone: "ok" | "warn" | "err" | "info";
  href: string | null;
  simulated: boolean;
  /** Read by the signed-in reader, as the server recorded it. */
  read: boolean;
}

interface Feed {
  items: Notification[];
  /** Unread across everything the application's feed covers, not just the page in `items`. */
  unread: number;
  transport: string;
}

/**
 * The read state this browser kept before the control plane did. It is sent once and then removed,
 * and nothing reads it after that. The bound matches the server's: a longer list would be refused.
 */
const LEGACY_READ_KEY = "portal-notifications-read";
const LEGACY_LIMIT = 500;
const ID_LIMIT = 200;

let migration: Promise<void> | null = null;

/**
 * Move this browser's old read ids to the server, once per page load. Both surfaces ask for it, so
 * the promise is shared: two mounts at once send one request. A failure clears the promise so the
 * next read tries again, and the ids stay in storage until the server has accepted them.
 */
function migrateLegacyRead(): Promise<void> {
  migration ??= (async () => {
    const raw = readLocal(LEGACY_READ_KEY);
    if (raw === null) return;
    let parsed: unknown = [];
    try {
      parsed = JSON.parse(raw);
    } catch {
      // A corrupted entry carries nothing worth sending; it is dropped below like any other.
    }
    const ids = Array.isArray(parsed)
      ? parsed
          .filter((id): id is string => typeof id === "string" && id.length > 0 && id.length <= ID_LIMIT)
          .slice(-LEGACY_LIMIT)
      : [];
    if (ids.length > 0) await api.post("/api/notifications/read", { ids });
    removeLocal(LEGACY_READ_KEY);
  })().catch((err) => {
    migration = null;
    throw err;
  });
  return migration;
}

/** Fired on the page after a mark, so every surface that shows the feed re-reads it. */
const CHANGED = "portal-notifications-changed";

function announce() {
  window.dispatchEvent(new Event(CHANGED));
}

function useFeed(applicationId: string, limit: number, tick: unknown) {
  const feed = useAsync<Feed>(
    async () => {
      if (!applicationId) return { items: [], unread: 0, transport: "simulated" };
      await migrateLegacyRead();
      return api.get<Feed>(`/api/notifications?applicationId=${encodeURIComponent(applicationId)}&limit=${limit}`);
    },
    [applicationId, limit, tick],
    applicationId,
  );
  const { reload } = feed;
  useEffect(() => {
    window.addEventListener(CHANGED, reload);
    return () => window.removeEventListener(CHANGED, reload);
  }, [reload]);
  return feed;
}

/**
 * Marking read, for one surface. Each mark is one request; its failure is kept here so the surface
 * that asked can render it, because a request whose error is never shown is a request that silently
 * did nothing.
 */
function useMarkRead() {
  const [error, setError] = useState<string | null>(null);

  const markOne = useCallback(async (id: string): Promise<boolean> => {
    setError(null);
    try {
      await api.post(`/api/notifications/${encodeURIComponent(id)}/read`);
      announce();
      return true;
    } catch (err) {
      setError(errorText(err));
      return false;
    }
  }, []);

  /**
   * Everything in one application up to the newest item this surface has shown. Bounded by time so a
   * message that arrived after the feed was read stays unread, which is what the reader expects.
   */
  const markAll = useCallback(async (applicationId: string, items: Notification[]): Promise<boolean> => {
    if (items.length === 0) return true;
    setError(null);
    try {
      await api.post("/api/notifications/read", { applicationId, upTo: items[0]!.at });
      announce();
      return true;
    } catch (err) {
      setError(errorText(err));
      return false;
    }
  }, []);

  return { error, markOne, markAll };
}

function toneIcon(tone: Notification["tone"]) {
  if (tone === "ok") return <I.Check size={14} />;
  if (tone === "err") return <I.X size={14} />;
  if (tone === "warn") return <I.Alert size={14} />;
  return <I.Info size={14} />;
}

/**
 * The text a screen reader gets for an unread row. The tinted background and the dot are visual
 * only, so the state is also written into the row's accessible name.
 */
function UnreadMark({ read }: { read: boolean }) {
  return read ? null : <span className="sr-only">Unread: </span>;
}

export function NotificationsBell({
  applicationId,
  tick,
}: {
  applicationId: string;
  tick: number;
}) {
  const [open, setOpen] = useState(false);
  // The shell's ticker and nothing else. There used to be a minute-long beat of its own here as
  // well, which did nothing: the shell's clock ran every three seconds and was also a dependency
  // of this feed, so the bell polled twenty times a minute and the timer beside it never decided
  // anything. One clock, and it already speeds up while a change is reaching the gateways — which
  // is when the notification worth seeing arrives.
  const feed = useFeed(applicationId, 25, tick);
  const { error, markOne, markAll } = useMarkRead();
  const items = feed.data?.items ?? [];
  const unread = feed.data?.unread ?? 0;
  const popoverId = useId();

  const popover = useRef<HTMLDivElement | null>(null);
  const button = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    if (!open) return;
    // Focus moves into the dialog as it opens, so a keyboard or screen-reader user is inside what
    // they just asked for rather than left on a button behind it.
    popover.current?.focus();
    function outside(event: MouseEvent) {
      const target = event.target as Node | null;
      if (popover.current?.contains(target) || button.current?.contains(target)) return;
      setOpen(false);
    }
    // Also on Escape: a popover that only a click can dismiss is a trap for anybody on a keyboard.
    function escape(event: KeyboardEvent) {
      if (event.key === "Escape") {
        setOpen(false);
        button.current?.focus();
      }
    }
    // A link inside the popover goes somewhere else, and the popover has no reason to follow. The
    // links are real `<a>`s — so they open in a new tab like any other — and this is how a plain
    // `Link`, which takes no handler of its own, still closes what it was opened from. Enter on a
    // focused link fires `click` too.
    function followed(event: MouseEvent) {
      const target = event.target as Element | null;
      if (target?.closest?.(".notif-popover a[href]")) setOpen(false);
    }
    document.addEventListener("mousedown", outside);
    document.addEventListener("keydown", escape);
    document.addEventListener("click", followed);
    return () => {
      document.removeEventListener("mousedown", outside);
      document.removeEventListener("keydown", escape);
      document.removeEventListener("click", followed);
    };
  }, [open]);

  return (
    <>
      <button
        ref={button}
        className="btn sm notif-btn"
        aria-label={unread ? `Notifications, ${unread} unread` : "Notifications"}
        aria-haspopup="dialog"
        aria-expanded={open}
        // Present while the popover it names is in the document, and absent while it is not.
        aria-controls={open ? popoverId : undefined}
        onClick={() => setOpen(!open)}
      >
        <I.Bell />
        {unread > 0 && <span className="notif-badge">{unread > 99 ? "99+" : unread}</span>}
      </button>
      {open && (
        <div
          id={popoverId}
          className="notif-popover"
          ref={popover}
          role="dialog"
          aria-label="Notifications"
          tabIndex={-1}
        >
          <div className="notif-head">
            <h2>Notifications</h2>
            <button
              type="button"
              className="btn sm"
              disabled={unread === 0}
              onClick={() => void markAll(applicationId, items)}
            >
              Mark all read
            </button>
          </div>
          <div className="notif-body">
            <Notice kind="error">{error}</Notice>
            <ReadNotice read={feed} />
            {/* The first read still in flight is not an empty feed: "Nothing yet" for the second it
                took the request to land told somebody with mail that they had none. */}
            {!feed.data && !feed.error && <Skeleton rows={3} />}
            {feed.data && items.length === 0 && (
              // A sentence, not an empty state whose action was a second link to Mail beside the
              // footer's (ui-review D6).
              <p className="muted notif-none">Nothing yet. Access requests, decisions and finished deployments arrive here.</p>
            )}
            {items.map((item) => (
              // A button rather than a link even when there is somewhere to go: pressing it marks the
              // item read *and* follows it, and an item with no page still has to be markable.
              <button
                key={item.id}
                type="button"
                className={`notif-item ${item.read ? "" : "is-unread"}`}
                onClick={async () => {
                  // Following the item waits for the mark, so a failed mark stays on screen with its
                  // error rather than vanishing behind a page the reader has already left.
                  if (!item.read && !(await markOne(item.id))) return;
                  setOpen(false);
                  // Nowhere to go is a legitimate answer — "your deployment finished" is complete
                  // as a sentence — and the row is still worth marking read.
                  if (item.href) go(item.href);
                }}
              >
                <span className={`notif-ic notif-ic-${item.tone}`}>{toneIcon(item.tone)}</span>
                <span className="notif-text">
                  <span className="notif-title">
                    <UnreadMark read={item.read} />
                    {item.title}
                  </span>
                  <span className="notif-meta">
                    {item.environment && (
                      <span className="chip">{envLabel(item.environment)}</span>
                    )}
                    <span className="notif-when">{formatAgo(item.at)}</span>
                  </span>
                </span>
              </button>
            ))}
          </div>
          <div className="notif-head">
            <span />
            <Link className="btn sm" to={`/${applicationId}/mail`}>
              Open mailbox
            </Link>
          </div>
        </div>
      )}
    </>
  );
}

/**
 * The mailbox: the same feed with the message shown rather than summarised, and the row's own
 * state on it. `queued` means the outbox has it and delivery has not run yet.
 */
export function Mailbox({ session: s, tick }: { session: Session; tick: number }) {
  const feed = useFeed(s.application, 200, tick);
  const { error, markOne, markAll } = useMarkRead();
  const items = feed.data?.items ?? [];
  const unread = feed.data?.unread ?? 0;
  const [openId, setOpenId] = useState<string | null>(null);
  const base = useId();
  return (
    <Panel
      className="mailbox-page"
      // The count, not "Mail for <application>": the picker and the page head already name both.
      title={feed.data ? `${unread} unread` : "Messages"}
      hint={!feed.data ? undefined : feed.data.transport === "simulated"
        ? "Sent means handed to the simulated mail transport."
        : "Sent means handed to the indicated mail transport."}
      actions={
        <button
          className="btn sm"
          disabled={unread === 0}
          onClick={() => void markAll(s.application, items)}
        >
          Mark all read
        </button>
      }
    >
      <Notice kind="error">{error}</Notice>
      <ReadNotice read={feed} />
      {/* Loading is not empty (the bell's rule too): "No mail yet" while the first read was still
          on its way was a false answer for as long as the request took. */}
      {!feed.data && !feed.error && <Skeleton rows={4} />}
      {feed.data && items.length === 0 && (
        <EmptyState
          title="No mail yet"
          detail="Requesting access to a product, or answering somebody else's request, sends the first message."
          action={<Link className="btn sm" to="/catalog">Find a product to subscribe to</Link>}
        />
      )}
      <div className="notif-body">
        {items.map((item) => {
          const expanded = openId === item.id;
          return (
            <div key={item.id}>
              <button
                type="button"
                className={`notif-item ${item.read ? "" : "is-unread"}`}
                aria-expanded={expanded}
                aria-controls={expanded ? `${base}-message` : undefined}
                onClick={() => {
                  // The message opens at once; the mark goes out beside it, and a failure is shown in
                  // the notice above rather than by closing what the reader just opened.
                  if (!expanded && !item.read) void markOne(item.id);
                  setOpenId(expanded ? null : item.id);
                }}
              >
                <span className={`notif-dot ${item.read ? "read" : ""}`} />
                <span className={`notif-ic notif-ic-${item.tone}`}>{toneIcon(item.tone)}</span>
                <span className="notif-text">
                  <span className="notif-title">
                    <UnreadMark read={item.read} />
                    {item.title}
                  </span>
                  <span className="notif-meta">
                    {item.environment && (
                      <span className="chip">{envLabel(item.environment)}</span>
                    )}
                    <StatusChip chip={mailChip(item.state)} />
                    <span>{item.simulated ? "Simulated" : "Mail relay"}</span>
                    <span className="notif-when">{formatDateTime(item.at)}</span>
                  </span>
                </span>
                <span className="mail-expand" aria-hidden="true">{expanded ? <I.ChevDown /> : <I.ChevRight />}</span>
              </button>
              {expanded && (
                <div id={`${base}-message`} className="notif-message">
                  {/* No "About" row: it printed the outbox kind (`subscription.request.approved`),
                      which the subject line above already says in words. */}
                  <div className="kv-list">
                    <div className="kv">
                      <span className="k">To</span>
                      <span className="v">
                        {item.to.length ? item.to.join(", ") : "not addressed yet"}
                      </span>
                    </div>
                  </div>
                  {item.body && <p>{item.body}</p>}
                  {item.href && (
                    <Link className="btn primary sm" to={item.href}>
                      Open related page <I.ChevRight />
                    </Link>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </Panel>
  );
}
