import { useState } from "react";
import { resourceAddress } from "../lib/routes";
import { plural } from "../lib/status";
import { api } from "../api";
import {
  DangerZone,
  envLabel,
  EmptyState,
  Field,
  Link,
  Modal,
  Notice,
  Panel,
  ReadNotice,
  RefreshButton,
  Skeleton,
  TextField,
  useAction,
  useAsync,
} from "../components";
import { ALLOWED } from "../lib/capabilities";
import { formatDateTime } from "../lib/datetime";
import { useInventoryPage } from "../portal/InventoryPages";

const stages = {
  "late-use": "Suspended with recent calls",
  idle: "Unused",
  warned: "Suspension pending",
  suspended: "Suspended",
  final: "Final notice",
  review: "Deletion review",
  used: "Used",
  observing: "Observing",
  unknown: "Incomplete data",
};
interface Item {
  id: string;
  kind: "api" | "subscription";
  name: string;
  version: string | null;
  owner: string;
  application: string;
  environments: string;
  observed: number | null;
  checked?: number;
  check_id?: number | null;
  verified_ms: number;
  delivered_ms: number | null;
  confirmed_ms: number | null;
  last_used: number | null;
  suspended: number | null;
  stage: keyof typeof stages;
  deadline: number | null;
  notice_id: string | null;
  impact: null | {
    confirmation: string;
    revisions: { rev: number; draft: number }[];
    products: { name: string; subscriptions: number }[];
  };
}
/** A name with its version, when it has one: a subscription does not, and read "Orders null". */
export const named = (item: { name: string; version: string | null }) =>
  item.version ? item.name + " " + item.version : item.name;

interface Page {
  gaps?: { environment: string; target: string; name: string; reason: string }[];
  holds?: { id: string; environment: string; name: string; incident: string; at_ms: number }[];
  total: number;
  nextCursor: string | null;
  items: Item[];
  policy: {
    enabled: boolean;
    idleDays: number;
    warningDays: number;
    suspendedDays: number;
    finalDays: number;
  };
}
const stamp = (time: number) => formatDateTime(new Date(time).toISOString());

export function deadlineLabel(row: Pick<Item, "stage" | "deadline">) {
  if (!row.deadline) return "";
  const event =
    row.stage === "warned"
      ? "Earliest suspension"
      : row.stage === "suspended"
        ? "Earliest final notice"
        : row.stage === "final" || row.stage === "review"
          ? "Review from"
          : "";
  return event ? event + " " + stamp(row.deadline) : "";
}

/** In promotion order, as every other screen lists them; the answer has them by name. */
export function environmentsLabel(environments: string, chain: readonly string[]): string {
  const at = (name: string) => (chain.includes(name) ? chain.indexOf(name) : chain.length);
  return environments.split(", ").sort((a, b) => at(a) - at(b)).map((name) => envLabel(name)).join(", ");
}

/**
 * What incomplete reporting means for this row, or nothing. With automation off no decision exists to
 * pause, and only an administrator can look at a gateway (ui-review M, Usage).
 */
export function reportingNote(row: Pick<Item, "stage" | "observed" | "checked">, enabled: boolean, admin: boolean): string | null {
  if (row.observed !== null && row.checked !== -1) return null;
  if (!enabled) return row.stage === "unknown" ? null : "Gateway reporting is incomplete";
  return admin ? "Decision paused. Check gateway reporting and configuration." : "Decision paused until its gateways report again.";
}

export function UsageView({ admin, chain }: { admin: boolean; chain: readonly string[] }) {
  const params = new URLSearchParams(typeof location === "undefined" ? "" : location.search);
  const id = params.get("id") ?? "";
  const [kind, setKind] = useState("");
  const [stage, setStage] = useState("");
  const [q, setQ] = useState("");
  const [resource, setResource] = useState<Item | null>(null);
  const [deleting, setDeleting] = useState<Item | null>(null);
  const work = useAction();
  const filters = {
    kind: resource ? "subscription" : kind,
    stage,
    q: q.trim(),
    id: resource ? "" : id,
    resource: resource?.id ?? "",
  };
  const page = useInventoryPage(JSON.stringify(filters));
  const query = new URLSearchParams({ ...filters, ...page.query }).toString();
  const data = useAsync(() => api.get<Page>("/api/inactivity?" + query), [query], query);
  const policy = data.data?.policy;
  function reset() {
    setResource(null);
    setKind("");
    setStage("");
    setQ("");
  }
  async function restore(row: Item) {
    const ok = await work.run(
      () => api.post("/api/inactivity/" + row.kind + "/" + row.id + "/restore", { notice: row.notice_id }),
      row.suspended
        ? "Reactivated. Gateways apply the change on their next poll. Any expired keys or withdrawn releases remain unavailable."
        : "The inactivity period has restarted.",
    );
    if (ok) data.reload();
  }
  async function remove(row: Item) {
    const ok = await work.run(
      () =>
        api.post("/api/inactivity/api/" + row.id + "/delete", {
          name: row.name,
          confirmation: row.impact?.confirmation,
        }),
      "API deleted.",
    );
    if (ok) {
      setDeleting(null);
      data.reload();
    }
  }
  const clear = id ? (
    <Link className="btn" to="/usage">
      Show all usage
    </Link>
  ) : (
    <button className="btn" onClick={reset}>
      Clear filters
    </button>
  );
  return (
    <>
      <div className="directory-toolbar usage-filters">
        {!id && (
          <TextField
            label="Search"
            value={q}
            placeholder="Name, application or environment"
            onChange={setQ}
          />
        )}
        {!id && !resource && (
          <Field label="Type">
            <select value={kind} onChange={(e) => setKind(e.target.value)}>
              <option value="">All types</option>
              <option value="api">APIs</option>
              <option value="subscription">Subscriptions</option>
            </select>
          </Field>
        )}
        {!id && (
          <Field label="Usage status">
            <select value={stage} onChange={(e) => setStage(e.target.value)}>
              <option value="">All statuses</option>
              {Object.entries(stages).map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
          </Field>
        )}
        {(id || kind || stage || q || resource) && clear}
        <RefreshButton label="Refresh usage" onClick={data.reload} disabled={data.loading} />
      </div>
      <ReadNotice read={data} />
      <Notice kind="error">{!deleting && work.error}</Notice>
      <Notice kind="ok">{work.message}</Notice>
      {admin &&
        data.data?.holds?.map((h) => (
          <Notice key={h.incident} kind="error">
            {h.environment} / {h.name} lost usage evidence at {stamp(h.at_ms)}. Check the gateway journal and
            traffic before restarting observation. Existing suspensions remain in place.
            <button
              className="btn"
              onClick={async () => {
                if (
                  await work.run(
                    () => api.post("/api/inactivity/targets/" + h.id + "/review", { incident: h.incident }),
                    "Observation restarted for affected items.",
                  )
                )
                  data.reload();
              }}
            >
              Reviewed · restart observation
            </button>
          </Notice>
        ))}
      {admin && !!data.data?.gaps?.length && (
        <details>
          <summary>Gateways missing usage evidence ({data.data.gaps.length})</summary>
          <p>
            Restore reporting or upgrade the gateway. Retire a stale replica in the fleet only after draining
            traffic.
          </p>
          <ul>
            {data.data.gaps.map((g) => (
              <li key={[g.environment, g.target, g.name].join("/")}>
                {g.environment} / {g.target} / {g.name} · {g.reason}
              </li>
            ))}
          </ul>
        </details>
      )}
      {data.loading && !data.data && <Skeleton />}
      {data.data && policy && (
        <Panel
          title={
            resource
              ? "Subscriptions covering " + named(resource)
              : (admin ? "All applications" : "My applications") + " · " + data.data.total
          }
          hint={
            policy.enabled
              ? "After " +
                plural(policy.idleDays, "day") +
                " without use, owners get " +
                plural(policy.warningDays, "day") +
                " to prevent automatic suspension."
              : "Observation only. Items are marked unused after " +
                plural(policy.idleDays, "day") +
                " without use. Warnings and automatic suspension are off."
          }
        >
          {resource && <p>Last use includes calls to any API in each product.</p>}
          {data.data.items.length === 0 ? (
            <EmptyState
              title={id || kind || stage || q || resource ? "No matching APIs or subscriptions" : "No APIs or subscriptions to track yet"}
              detail="Usage covers published REST and SOAP APIs and approved subscriptions."
              action={id || kind || stage || q || resource ? clear : <Link className="btn" to="/catalog">Open the Catalog</Link>}
            />
          ) : (
            <div className="usage-table" tabIndex={0} role="region" aria-label="Usage records">
              <table>
                <thead>
                  <tr>
                    <th>API or subscription</th>
                    <th>Owner</th>
                    <th>Environment</th>
                    <th>Last use</th>
                    <th>Status</th>
                    <th>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {data.data.items.map((row) => (
                    <tr key={row.kind + row.id}>
                      <td>
                        <Link
                          to={
                            row.kind === "api"
                              ? resourceAddress({ id: row.id }, row.owner)
                              : "/" + row.owner + "/subscriptions/" + row.id
                          }
                        >
                          {row.name} {row.version}
                        </Link>
                        <div className="small muted">
                          {row.kind === "api" ? "API" : "Product subscription"}
                        </div>
                      </td>
                      <td data-label="Owner">{row.application}</td>
                      <td data-label="Environment">
                        {row.environments ? environmentsLabel(row.environments, chain) : "Withdrawn"}
                      </td>
                      <td data-label="Last use">
                        <div>
                          {row.last_used ? stamp(row.last_used) : "None observed"}
                          {/* From the first whole day: "0 verified idle days" on every row said nothing. */}
                          {!row.suspended && row.verified_ms >= 86400000 && (
                            <div className="small muted">
                              {plural(Math.floor(row.verified_ms / 86400000), "day")} confirmed without use
                            </div>
                          )}
                        </div>
                      </td>
                      <td data-label="Status">
                        <div>
                          <strong>
                            {row.stage === "suspended" && row.kind === "api" && !row.confirmed_ms
                              ? "Suspension requested"
                              : stages[row.stage]}
                          </strong>
                          {row.check_id && row.stage === "warned" && (
                            <div className="small muted">Checking for new calls</div>
                          )}
                          {reportingNote(row, policy.enabled, admin) && (
                            <div className="small muted">{reportingNote(row, policy.enabled, admin)}</div>
                          )}
                          {row.suspended && (
                            <div className="small muted">
                              {row.confirmed_ms
                                ? "Confirmed " + stamp(row.confirmed_ms)
                                : "Requested " + stamp(row.suspended)}
                            </div>
                          )}
                          {row.kind === "api" && row.suspended && !row.confirmed_ms && (
                            <div className="small muted">Awaiting gateway confirmation</div>
                          )}
                          {row.notice_id && !row.delivered_ms && (
                            <div className="small muted">Awaiting email handoff</div>
                          )}
                          {policy.enabled && <div className="small muted">{deadlineLabel(row)}</div>}
                        </div>
                      </td>
                      <td>
                        <div className="native-actions">
                          {row.kind === "api" && admin && (
                            <button
                              className="btn sm"
                              onClick={() => {
                                reset();
                                setResource(row);
                              }}
                            >
                              Subscriptions
                            </button>
                          )}
                          {(row.suspended || row.stage === "warned") && (
                            <button className="btn sm" disabled={work.busy} onClick={() => void restore(row)}>
                              {row.suspended ? "Reactivate" : "Keep active"}
                            </button>
                          )}
                          {row.impact && (
                            <button
                              className="btn sm danger"
                              onClick={() => {
                                work.setError(null);
                                setDeleting(row);
                              }}
                            >
                              Review deletion
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {page.controls(data.data.total, data.data.nextCursor)}
          <details className="muted small">
            <summary>How usage and suspension work</summary>
            <p>
              API use covers all environments of one version. A subscription covers every API in its product
              in one environment. Reporting gaps pause observation and preserve verified idle time. New calls
              restart the idle period.
            </p>
            <p>
              Late calls automatically restore eligible access. If validation fails, deletion stays on hold.
            </p>
            <p>
              When enforcement is enabled, owners receive a warning in Mail before suspension. API owners
              receive a final notice at least {plural(policy.suspendedDays, "day")} after gateways confirm
              removal. An administrator may confirm deletion at least {plural(policy.finalDays, "day")} after
              the mail relay accepts that notice. Subscriptions remain recoverable.
            </p>
          </details>
        </Panel>
      )}
      {deleting?.impact && (
        <Modal
          title={"Delete " + named(deleting) + "?"}
          close={() => setDeleting(null)}
        >
          <DangerZone
            open
            what="Delete this API"
            name={deleting.name}
            permission={ALLOWED}
            busy={work.busy}
            error={work.error}
            consequence={
              "This permanently deletes this version and revisions " +
              deleting.impact.revisions.map((r) => r.rev + (r.draft ? " (draft)" : "")).join(", ") +
              " across " +
              (deleting.environments || "all environments") +
              ". Affected products and subscription counts include " +
              (deleting.impact.products.map((p) => p.name + " (" + p.subscriptions + ")").join(", ") ||
                "no products") +
              ". Other members remain available."
            }
            onConfirm={() => void remove(deleting)}
          />
          <button className="btn" disabled={work.busy} onClick={() => setDeleting(null)}>
            Cancel
          </button>
        </Modal>
      )}
    </>
  );
}
