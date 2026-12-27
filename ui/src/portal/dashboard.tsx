import { readLocal, savePreference } from "../lib/storage";
import { useRef, useState, type ReactNode } from "react";
import type { Session } from "../App";
import { api, type AttentionRow, type Dashboard, type OperationView } from "../api";
import {
  ReadNotice,
  AttentionList,
  EmptyState,
  Link,
  Notice,
  OperationList,
  Panel,
  Segmented,
  Skeleton,
  envLabel,
  go,
  useAsync,
  RefreshButton,
} from "../components";
import * as I from "./icons";
import { IntegrationMap } from "./integrations";
import { formatDuration } from "../lib/datetime";
import { addressOf, resourceAddress, ROUTES } from "../lib/routes";

/**
 * The application dashboard: what my application publishes, how it is being called, and what
 * needs me.
 *
 * It reads `/api/dashboard` — one request, not five — because the alternative is five chances for
 * two numbers on one page to disagree about what "now" means. The screen's own decisions:
 *
 *  - **Three numbers about traffic, never one.** A 429 the gateway produced and a 500 the backend
 *    produced are different signals with different owners, and an "errors" figure that adds them
 *    up hides which one is happening.
 *  - **A trend is shown only when it is real.** `trendAvailable` is false when telemetry retention
 *    cannot cover two windows, and then the delta is absent rather than computed over a short one.
 *  - **Every number leads somewhere.** A KPI whose value raises a question and offers no way to
 *    answer it is decoration; each card here either navigates or explains why it does not.
 */

/**
 * The windows the KPIs can describe. Anything wider is the Telemetry screen's job. The labels are
 * also how the choice is written in a drill-down link, which is why they are words and not indices.
 */
const WINDOWS = [
  { label: "1h", sinceMin: 60 },
  { label: "6h", sinceMin: 360 },
  { label: "24h", sinceMin: 1440 },
] as const;

/**
 * Where a traffic row leads: that API's Logs panel, for the window the dashboard is showing
 * (dashboard-health, "Make traffic drillable"). The link used to carry the tab and drop the window,
 * so a reader looking at a spike in the last six hours landed on the last hour.
 */
export function trafficDrillHref(
  applicationId: string,
  resource: { id: string; kind?: string | null },
  sinceMin: number,
): string {
  // Under the resource's own listing: an MCP server's row opened it under APIs (ui-review).
  return `${resourceAddress(resource, applicationId)}?tab=logs&sinceMin=${sinceMin}`;
}

/** "last 6h" for a window the control plane may have chosen itself, which need not be one of ours. */
export function windowLabel(sinceMin: number): string {
  const known = WINDOWS.find((entry) => entry.sinceMin === sinceMin);
  if (known) return known.label;
  return sinceMin % 60 === 0 ? `${sinceMin / 60}h` : `${sinceMin}m`;
}

export function Dashboard({
  session: s,
  operations,
  operationsLoading,
  reloadOperations,
  tick,
}: {
  session: Session;
  operations: OperationView[] | null;
  /** True until the shell's first read of the operations has answered: "0 in progress" before
   *  then would be a claim nobody has checked. */
  operationsLoading: boolean;
  reloadOperations: () => void;
  tick: number;
}) {
  const [chosen, choose] = useWindowChoice();
  const data = useAsync(
    () =>
      api.get<Dashboard>(
        `/api/dashboard?applicationId=${encodeURIComponent(s.application)}&environment=${encodeURIComponent(s.environment)}${chosen === null ? "" : `&sinceMin=${chosen}`}`,
      ),
    [s.environment, chosen, s.application, tick],
    `${s.application}:${s.environment}:${chosen}`,
  );
  const d = data.data;
  // A failed read is not a slow one. Every card used to keep shimmering when `/api/dashboard`
  // answered with an error, which read as "still loading" under a banner that said otherwise.
  const failed = !d && !!data.error;
  const shown = (value: string | null): string | null => value ?? (failed ? "—" : null);
  // Nothing chosen yet means the control plane's `DASHBOARD_DEFAULT_SINCE_MIN`, which the response
  // echoes. The screen used to default to its own first button, an hour, whatever the deployment
  // had configured (dashboard-health, "The window is changed").
  const sinceMin = chosen ?? d?.sinceMin ?? null;
  // The empty table's way on; at the widest window there is none, and no traffic is the answer.
  const widest = WINDOWS[WINDOWS.length - 1]!;
  const wider = sinceMin !== null && sinceMin < widest.sinceMin ? widest : null;
  const traffic = d?.owner.traffic;
  const previous = traffic?.previous ?? null;
  const inFlight = operations?.filter((row) => !["complete", "superseded"].includes(row.state)) ?? [];
  const attentionHeading = useRef<HTMLHeadingElement>(null);
  const env = envLabel(s.environment);

  // Every attention row the caller has, in one list. Splitting them by hat made a publisher who is
  // also a consumer read two lists to find out whether anything was wrong.
  const attention: AttentionRow[] = [
    ...(d?.owner.attention ?? []),
    ...(d?.consumer.attention ?? []),
    ...(s.user.isAdmin ? (d?.platform.attention ?? []) : []),
  ];
  const truncated =
    (d?.owner.attentionTruncated ?? 0) +
    (d?.consumer.attentionTruncated ?? 0) +
    (s.user.isAdmin ? (d?.platform.attentionTruncated ?? 0) : 0);
  return (
    <>
      {/* The predecessor's greeting and Refresh. The `<h1>` is the shell's, so the greeting is the
          line under it rather than a second heading. */}
      <div className="page-toolbar dash-greeting">
        {/* The greeting alone: "— here's what's happening across Platform APIs in DEV" repeated the
            application picker and the environment switcher beside it (ui-review D2). */}
        <p>
          <strong>{greetingFor(new Date(), s.user)}</strong>
        </p>
        <RefreshButton onClick={data.reload} disabled={data.loading} />
      </div>
      <ReadNotice read={data} />

      {/* The same rows the attention list below draws, so the same component: this was a second
          rendering with its own chip, its own button and the raw severity word as its label. */}
      {d?.startHere && d.startHere.length > 0 && (
        <Panel title="Start here">
          <AttentionList rows={d.startHere} />
        </Panel>
      )}

      {/* The window governs every figure below it, so it sits above them (dashboard-health, "The
          window is changed") — the shared `Segmented`, not a third hand-drawn button group. */}
      <div className="page-toolbar">
        <h2>Traffic overview</h2>
        <Segmented
          label="Window"
          value={sinceMin === null ? "" : String(sinceMin)}
          onChange={(next) => choose(Number(next))}
          options={WINDOWS.map((entry) => ({ value: String(entry.sinceMin), label: entry.label }))}
        />
      </div>
      <div className="kpi-row">
        <Kpi
          label={sinceMin === null ? "Requests" : `Requests · last ${windowLabel(sinceMin)}`}
          value={shown(traffic ? traffic.requests.toLocaleString() : null)}
          delta={delta(traffic?.requests, previous?.requests, "more")}
          spark={<Sparkline series={traffic?.series ?? []} />}
          hint={
            traffic && traffic.unclassified > 0
              ? `the outcome of ${traffic.unclassified.toLocaleString()} was not recorded`
              : undefined
          }
          // No chevron: it opened the APIs list, which says nothing about requests. "Which API is
          // this traffic" is answered by the "Traffic by API" table directly below. No "in DEV"
          // hint: the switcher says which environment every figure here is (ui-review D2).
        />
        <Kpi
          label="Refused by the gateway"
          value={shown(traffic ? traffic.gatewayRejections.toLocaleString() : null)}
          tone={traffic && traffic.gatewayRejections > 0 ? "warn" : undefined}
          delta={delta(traffic?.gatewayRejections, previous?.gatewayRejections, "fewer")}
          hint="limits, quotas, keys, or a backend that did not answer"
        />
        <Kpi
          label="Failed upstream"
          value={shown(traffic ? traffic.upstreamErrors.toLocaleString() : null)}
          tone={traffic && traffic.upstreamErrors > 0 ? "err" : undefined}
          delta={delta(traffic?.upstreamErrors, previous?.upstreamErrors, "fewer")}
          hint="your backend answered 4xx or 5xx"
        />
        <Kpi
          label="p95 latency"
          value={shown(traffic ? (traffic.p95Ms === null ? "—" : formatDuration(traffic.p95Ms)) : null)}
          /* The gateway's own share, in the hint rather than as a tile of its own: what an owner
             opening this page needs is their API's latency, and the one thing they cannot work out
             from it is how much of it this platform is responsible for. Saying it here answers
             "is this us or you" without spending a tile on a number that is usually a rounding
             error — and makes the case where it is *not* a rounding error impossible to miss. */
          hint={
            traffic?.gatewayP95Ms != null
              ? `${formatDuration(traffic.gatewayP95Ms)} of it in the gateway — approximate`
              : traffic?.approximate
                ? "approximate — from bucketed histograms"
                : "over the window"
          }
        />
      </div>

      <div className="kpi-row">
        <Kpi
          label="Resources"
          value={shown(d ? String(d.owner.apis.total) : null)}
          onOpen={() => go(`/applications/${encodeURIComponent(s.application)}`)}
          hint={d ? `${d.owner.apis.liveByEnvironment[s.environment] ?? 0} live in ${env}` : undefined}
        />
        <Kpi
          label="Subscriptions"
          value={shown(d ? String(d.consumer.subscriptions.length + d.consumer.subscriptionsTruncated) : null)}
          onOpen={() => go(`/${s.application}/subscriptions`)}
          hint="including past requests"
        />
        <Kpi
          label="Changes in progress"
          value={operationsLoading ? null : operations ? String(inFlight.length) : "—"}
          tone={inFlight.length > 0 ? "warn" : undefined}
          onOpen={() => go(`/${s.application}/activity`)}
          hint={
            operationsLoading
              ? undefined
              : !operations ? "Activity unavailable"
              : inFlight.length > 0
                ? "still settling across the gateways"
                : "everything has converged"
          }
        />
        <Kpi
          label="Needs attention"
          value={shown(d ? String(attention.length + truncated) : null)}
          tone={attention.some((row) => row.severity === "blocker") ? "err" : attention.length ? "warn" : undefined}
          hint={!d ? undefined : attention.length === 0 ? "nothing is waiting on you" : "Review items"}
          onOpen={attention.length ? () => {
            attentionHeading.current?.focus({ preventScroll: true });
            attentionHeading.current?.scrollIntoView({ block: "start" });
          } : undefined}
        />
      </div>

      {attention.length > 0 && (
        <Panel title="Needs attention" className="dashboard-attention" headingRef={attentionHeading}>
          <AttentionList
            rows={attention}
            truncated={truncated}
            more="Fixing the ones above usually clears them."
          />
        </Panel>
      )}

      <QuickActions applicationId={s.application} />

      <Panel title="Traffic by resource">
        {!d ? (
          !data.error && <Skeleton rows={4} />
        ) : d.owner.topApis.length === 0 ? (
          <EmptyState
            title={`No traffic in ${env} over this window`}
            detail="Only resources with traffic appear here."
            action={wider && (
              <button type="button" className="btn sm" onClick={() => choose(wider.sinceMin)}>
                Show the last {wider.label}
              </button>
            )}
          />
        ) : (
          <table className="tbl">
            <thead>
              <tr>
                <th>Resource</th>
                <th className="num">Requests</th>
                <th className="num">Served</th>
                <th className="num">Refused</th>
                <th className="num">Failed</th>
                <th className="num">p95</th>
              </tr>
            </thead>
            <tbody>
              {d.owner.topApis.map((row) => (
                <tr key={row.resourceId || "unmatched"}>
                  <td>
                    {/* The estate's unmatched traffic has no resource to open, so it is text.
                        Everything else is a link — navigation, so an `<a>` that opens in a new tab
                        like any other — into that API's log lines for this same window. */}
                    {row.resourceId ? (
                      <Link to={trafficDrillHref(s.application, { id: row.resourceId, kind: row.kind }, d.sinceMin)}>
                        {row.name}
                      </Link>
                    ) : (
                      <span className="muted">{row.name}</span>
                    )}
                  </td>
                  <td className="num">{row.requests.toLocaleString()}</td>
                  <td className="num">{row.ok.toLocaleString()}</td>
                  <td className="num">{row.gatewayRejections.toLocaleString()}</td>
                  <td className="num">{row.upstreamErrors.toLocaleString()}</td>
                  <td className="num">{row.p95Ms === null ? "—" : formatDuration(row.p95Ms)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {d?.owner.traffic.truncated && (
          <p className="muted small">
            Telemetry is incomplete. Counts and percentiles reflect only the available reports.
          </p>
        )}
      </Panel>

      <IntegrationMap session={s} />

      <Panel
        title="Recent activity"
        actions={
          // The panel shows eight; the rest were reachable only from the sidebar.
          operations && operations.length > 8 ? (
            <Link className="btn sm" to={`/${s.application}/activity`}>All changes</Link>
          ) : undefined
        }
      >
        {/* A sentence rather than the list's empty state, whose action was a third Publish on this
            screen beside the quick action and the head's (ui-review D6). */}
        {operationsLoading ? (
          <Skeleton rows={3} />
        ) : !operations ? (
          <p className="muted">Activity unavailable.</p>
        ) : operations.length === 0 ? (
          <p className="muted">No changes yet. Publishing, configuring or promoting records one here.</p>
        ) : (
          <OperationList items={operations.slice(0, 8)} onChanged={reloadOperations} />
        )}
      </Panel>
    </>
  );
}

/** Words that mark an account rather than name a person: `ext.jan.novak@…`, `svc-…`. */
const NON_NAME = new Set(["ext", "extern", "external", "admin", "svc", "service"]);

/**
 * "Good afternoon, Jana", as the predecessor greeted: the first real word of the email's local part
 * (`firstname.lastname@`, skipping markers like `ext.` and numbers), else of the display name, else
 * the username — and "there" when none of them yields one.
 */
export function greetingFor(now: Date, user: { name?: string; email?: string | null; username?: string }): string {
  const hour = now.getHours();
  const part = hour < 12 ? "Good morning" : hour < 18 ? "Good afternoon" : "Good evening";
  const first = (tokens: string[]) =>
    tokens.map((t) => t.trim()).find((t) => t.length > 1 && !NON_NAME.has(t.toLowerCase()) && !/^\d+$/.test(t));
  const raw =
    (user.email ? first((user.email.split("@")[0] ?? "").split(/[._-]/)) : undefined) ??
    first((user.name ?? "").split(/[\s.,]+/)) ??
    user.username ??
    "there";
  const name = raw === "there" ? raw : raw.charAt(0).toUpperCase() + raw.slice(1).toLowerCase();
  return `${part}, ${name}`;
}

/** Where to start, grouped as the predecessor grouped it: APIs, Kafka. */
function QuickActions({ applicationId }: { applicationId: string }) {
  // Through the route table, so an address moved there moves here (ui/test/screens.test.ts).
  const href = (id: string) => addressOf(ROUTES.find((route) => route.id === id)!, applicationId);
  // No Global group: its "Browse the Catalog" and "Check health" were the sidebar's Catalog and
  // Health Status under other names, one click away on every screen. The predecessor had them; the
  // owner removed them (ui-review D6).
  const groups = [
    {
      label: "APIs",
      actions: [
        { icon: I.Upload, title: "Publish API", sub: "REST (OpenAPI) or SOAP (WSDL)", to: href("publish") },
        // A subscription is to a product, chosen in the Catalog (api-subscription-management). The
        // predecessor said "Subscribe to API"; renamed by the owner's decision (ui-review D11).
        { icon: I.Key, title: "Subscribe to a product", sub: "Find one in the Catalog and request access", to: href("catalog") },
      ],
    },
    {
      label: "Kafka",
      actions: [
        { icon: I.Upload, title: "Publish topic", sub: "Create a new Kafka topic", to: href("kafka-create") },
        { icon: I.Kafka, title: "Subscribe to topic", sub: "Request access to a published topic", to: href("kafka") },
      ],
    },
  ];
  return (
    <Panel title="Quick actions">
      <div className="qa-groups">
        {groups.map((group) => (
          <div key={group.label} className="qa-group">
            <div className="qa-group-label">{group.label}</div>
            <div className="qa-group-actions">
              {group.actions.map((action) => (
                <Link key={action.title} className="quick-action" to={action.to}>
                  <span className="qa-ic" aria-hidden="true"><action.icon size={16} /></span>
                  <span className="qa-text">
                    <span className="qa-title">{action.title}</span>
                    <span className="qa-sub">{action.sub}</span>
                  </span>
                </Link>
              ))}
            </div>
          </div>
        ))}
      </div>
    </Panel>
  );
}

/**
 * The window choice, remembered — or `null` until somebody makes one, so the deployment's default
 * applies.
 *
 * Somebody who works in six-hour windows should not have to reset the control on every visit, and
 * this is a display preference rather than a fact about the estate — so it lives in the browser.
 * Stored as minutes under a new key: the old one held an index into this list, and reading an old
 * `0` as minutes would have asked for an empty window.
 */
function useWindowChoice(): [number | null, (next: number) => void] {
  const [sinceMin, setSinceMin] = useState<number | null>(() => {
    const stored = Number(readLocal("portal-dashboard-since-min"));
    return WINDOWS.some((entry) => entry.sinceMin === stored) ? stored : null;
  });
  return [
    sinceMin,
    (next) => {
      savePreference("portal-dashboard-since-min", String(next));
      setSinceMin(next);
    },
  ];
}
function Kpi({
  label,
  value,
  hint,
  tone,
  delta,
  spark,
  onOpen,
}: {
  label: string;
  /** `null` while loading — the card keeps its size so the grid does not jump. */
  value: string | null;
  hint?: string;
  tone?: "ok" | "warn" | "err";
  delta?: ReactNode;
  spark?: ReactNode;
  onOpen?: () => void;
}) {
  const body = (
    <>
      <span className="kpi-label kpi-heading">{label}{onOpen && <span aria-hidden="true"><I.ChevRight size={16} /></span>}</span>
      <div className="kpi-value-row">
        {value === null ? (
          <span className="skl kpi-skl" aria-hidden="true" />
        ) : (
          <span className="kpi-value">{value}</span>
        )}
        {delta}
        {spark && <span className="kpi-spark">{spark}</span>}
      </div>
      {hint && <span className="kpi-label">{hint}</span>}
    </>
  );
  const className = `kpi-card ${tone ? `tone-${tone}` : ""} ${onOpen ? "is-actionable" : ""}`;
  // A card that navigates is a button; one that only reports is not. Making every card clickable
  // would put six tab stops on the page that do nothing.
  return onOpen ? (
    <button className={className} onClick={onOpen}>
      {body}
    </button>
  ) : (
    <div className={className}>{body}</div>
  );
}

/**
 * How a figure moved since the window before, or `null` when it did not or cannot be told.
 *
 * A percentage needs something to be a percentage *of*. Against three requests an ordinary morning
 * was "▲ 48,233%", which reads as an incident; so below ten, or past tenfold, it gives the figure
 * it started from instead (dashboard-health, "A trend is shown").
 */
export function trendOf(current: number | undefined, previous: number | undefined): { up: boolean; text: string } | null {
  if (current === undefined || previous === undefined || current === previous) return null;
  const up = current > previous;
  if (previous === 0) return { up, text: "new" };
  const percent = Math.round((Math.abs(current - previous) / previous) * 100);
  return { up, text: previous < 10 || percent >= 1000 ? `from ${previous.toLocaleString()}` : `${percent}%` };
}

/**
 * The change against the same window one step back.
 *
 * `undefined` when the previous window is not available — telemetry retention decides that, not
 * this component — and the card simply omits the line rather than showing a delta against zero.
 * `better` names which direction is good, because "requests up" and "failures up" are not the same
 * news even though they are the same arithmetic.
 */
function delta(
  current: number | undefined,
  previous: number | undefined,
  better: "more" | "fewer",
): ReactNode {
  const change = trendOf(current, previous);
  if (!change) return null;
  const { up, text: percent } = change;
  const good = better === "more" ? up : !up;
  return (
    <span className={`kpi-delta tone-${good ? "ok" : "err"}`}>
      <span className="kpi-delta-arrow">{up ? "▲" : "▼"}</span> {percent}
    </span>
  );
}

/**
 * A 60×20 sparkline of the request series.
 *
 * No axis and no labels on purpose: this is a shape, not a reading. The number beside it is the
 * reading, and anybody who wants the axis has the Traffic table below and the Logs tab under that.
 */
export function Sparkline({ series }: { series: Array<{ requests: number }> }) {
  if (series.length < 2) return null;
  const width = 60;
  const height = 20;
  const max = Math.max(...series.map((point) => point.requests), 1);
  const points = series
    .map((point, index) => {
      const x = (index / (series.length - 1)) * width;
      const y = height - (point.requests / max) * (height - 2) - 1;
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(" ");
  return (
    <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} aria-hidden="true">
      <polyline points={points} fill="none" stroke="currentColor" strokeWidth={1.5} opacity={0.55} />
    </svg>
  );
}
