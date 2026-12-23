import { useState } from "react";
import type { Session } from "../App";
import { api } from "../api";
import { ReadNotice, RefreshButton, EmptyState, Field, Link, RosterLink, Notice, Panel, Skeleton, useAction, useAsync } from "../components";
import { canOpenApplication, resourceAddress } from "../lib/routes";
import { Simulation } from "./simulation";
import { ReadinessButton, OutboxButton } from "./objectives";
import { formatDateTime } from "../lib/datetime";
import { migrationDateError } from "../lib/form-validation";
import { listAll } from "./client";
import { QUALITY_ACTIONS, type Check, type Impact, type Integration, type IntegrationPage } from "../../../shared/integrations";

export function ConsumerImpact({ impact }: { impact: Impact }) {
  const active = impact.consumers.filter(c => c.state === "active");
  return <>
    <p>{active.length} active {active.length === 1 ? "subscription" : "subscriptions"} shown · Requests since {formatDateTime(impact.since)}.
      Counts cover the whole resource. Unknown means no observation is available.</p>
    {impact.truncated && <Notice kind="warn">Partial results. More dependencies exist.</Notice>}
    {impact.consumers.length > 0 && <div className="integration-scroll">
      <table>
        <thead><tr><th>Application</th><th>Product</th><th>Access</th><th>Requests</th><th>Last window</th>
          {impact.notice && <th>Migration</th>}</tr></thead>
        <tbody>{impact.consumers.map(c => <tr key={c.id}>
          <td><RosterLink id={c.applicationId}>{c.name}</RosterLink></td>
          <td>{c.product}</td><td>{c.state}</td><td>{c.requests ?? "Unknown"}</td>
          <td>{c.lastWindow ? formatDateTime(c.lastWindow) : "Unknown"}</td>
          {impact.notice && <td>{c.acknowledged ? "Acknowledged" : "Awaiting receipt"} · {c.successorAccess ? "Successor subscribed" : "Access unconfirmed"}</td>}
        </tr>)}</tbody>
      </table>
    </div>}
  </>;
}

function QualitySettings({ checks, reload }: { checks: Check[]; reload: () => void }) {
  const [selected, set] = useState(checks);
  const action = useAction();
  return <details>
    <summary>Estate quality checks</summary>
    <fieldset><legend>Checks applied to every application</legend>
      {(Object.keys(QUALITY_ACTIONS) as Check[]).map(k => <label key={k}>
        <input type="checkbox" checked={selected.includes(k)} onChange={e =>
          set(e.target.checked ? [...selected,k] : selected.filter(c => c !== k))} /> {k}
      </label>)}
    </fieldset>
    <Notice kind="error">{action.error}</Notice>
    <Notice kind="ok">{action.message}</Notice>
    <button className="btn" disabled={action.busy || !selected.length} onClick={() => void action.run(async () => {
      await api.put("/api/management/admin/quality", { checks: selected });
      reload();
    }, "Quality checks saved.")}>Apply to estate</button>
  </details>;
}

interface Target { id: string; name: string; apiVersion: string; applicationId: string; lifecycle: string }

function Announce({ resource, endpoint, reload }: { resource: Integration; endpoint: string; reload: () => void }) {
  const targets = useAsync(() => listAll<Target>("/api/resources"), []);
  const [successorId, setSuccessor] = useState("");
  const [targetDate, setDate] = useState("");
  const dateError = migrationDateError(targetDate);
  const action = useAction();
  return <div>
    <Notice kind="error">{targets.error}</Notice>
    <Notice kind="error">{action.error !== dateError ? action.error : null}</Notice>
    <Notice kind="ok">{action.message}</Notice>
    <div className="native-form-grid">
      <Field label="Successor">
        <select value={successorId} onChange={e => setSuccessor(e.target.value)}>
          <option value="">Select an active resource</option>
          {targets.data?.items.filter(t => t.id !== resource.id && t.applicationId === resource.owner &&
            t.lifecycle === "active").map(t => <option key={t.id} value={t.id}>{t.name} {t.apiVersion}</option>)}
        </select>
      </Field>
      <Field label="Migrate by (UTC)" hint="Choose a future date." error={targetDate ? dateError : null}>
        <input type="date" required value={targetDate} onChange={e => { setDate(e.target.value); action.setError(null); }} />
      </Field>
    </div>
    <p className="muted">Each active consumer application receives an email. Access and retirement dates stay unchanged.</p>
    <button className="btn" disabled={!successorId || !!dateError || action.busy} onClick={() => void action.run(async () => {
      const error = migrationDateError(targetDate);
      if (error) throw new Error(error);
      await api.post(endpoint, { successorId, targetDate });
      reload();
    }, "Migration announcement saved.")}>Announce migration</button>
  </div>;
}

function Dependency({ resource: r, session: s, reload }: { resource: Integration; session: Session; reload: () => void }) {
  const [announce, setAnnounce] = useState(false);
  const action = useAction();
  const endpoint = (app: string, operation: string) =>
    `/api/management/applications/${encodeURIComponent(app)}/resources/${encodeURIComponent(r.id)}/${operation}?environment=${encodeURIComponent(s.environment)}`;
  const mine = r.consumers.find(c => c.applicationId === s.application && c.state === "active");
  const selectable = canOpenApplication(s, r.owner);
  const products = (label: string) => selectable
    ? <Link to={`/${r.owner}/products`}>{label}</Link>
    : label;
  const url = r.managed ? resourceAddress({ id: r.id, kind: r.kind, kafkaTopic: r.topic }, selectable ? r.owner : s.application) : `/catalog/${encodeURIComponent(r.id)}`;
  const q = r.quality;
  return <details className="integration-resource">
    <summary>{r.name} · {r.publisher}{q && ` · ${q.passed}/${q.total} checks passed`}
      {r.notice && ` · Migrate by ${r.notice.targetDate}`}</summary>
    <div className="integration-path">
      <RosterLink id={r.owner}>{r.publisher}</RosterLink>
      <span>publishes →</span><Link to={url}>{r.name}</Link>
      {r.products.length > 0 && <><span>via →</span>{products(r.products.join(", "))}</>}
      {r.consumers.length > 0 && <><span>→</span><span>{[...new Set(r.consumers.map(c => c.name))].join(", ")}</span></>}
    </div>
    {r.sourceId && <p>Generated from <Link to={`/catalog/${encodeURIComponent(r.sourceId)}`}>source API</Link></p>}
    {r.topic && <p>Produces to {s.meta.kafkaChain.includes(s.environment)
      ? <Link to={`/${r.owner}/kafka/${encodeURIComponent(r.topic)}`}>{r.topic}</Link>
      : r.topic} through the shared proxy</p>}
    {[...r.origins, ...r.references].map((item,i) => <div key={i}>{item}</div>)}
    {q && <ul>
      {q.findings.map(k => <li key={k}>
        {k === "ownership" ? <RosterLink id={r.owner}>{selectable ? QUALITY_ACTIONS[k] : "No application roster for this publisher"}</RosterLink>
          : k === "consumers" ? products(QUALITY_ACTIONS[k])
          : <Link to={url}>{QUALITY_ACTIONS[k]}</Link>}
      </li>)}
      {q.unknown.map(k => <li key={k}>{k} · insufficient evidence</li>)}
    </ul>}
    {r.notice && <>
      <Notice kind="warn">Move to <Link to={`/catalog/${r.notice.successorId}`}>{r.notice.name}</Link> by {r.notice.targetDate}.
        {r.notice.targetDate <= new Date().toISOString().slice(0,10) && " The migration date has arrived."}</Notice>
      {mine && !mine.successorAccess && <Link to={`/catalog/${r.notice.successorId}/subscribe`}>Request successor access</Link>}
      <Notice kind="error">{action.error}</Notice>
      {mine && !mine.acknowledged && <button className="btn" disabled={action.busy} onClick={() => void action.run(async () => {
        await api.post(endpoint(s.application, "acknowledgements"), { noticeId: r.notice!.id });
        reload();
      })}>Acknowledge migration</button>}
    </>}
    <ConsumerImpact impact={r} />
    {r.managed && r.kind === "rest" && <Simulation key={endpoint(r.owner, "simulations")} endpoint={endpoint(r.owner, "simulations")} />}
    {r.managed && <button className="btn" aria-expanded={announce} onClick={() => setAnnounce(!announce)}>{announce ? "Close announcement" : "Plan migration"}</button>}
    {announce && r.managed && <Announce resource={r} endpoint={endpoint(r.owner, "migrations")} reload={reload} />}
  </details>;
}

function MapPage({ session: s, estate }: { session: Session; estate: boolean }) {
  const [page, setPage] = useState(0);
  const scope = estate ? "admin" : `applications/${encodeURIComponent(s.application)}`;
  const url = `/api/management/${scope}/integrations?environment=${encodeURIComponent(s.environment)}&page=${page}`;
  const result = useAsync(() => api.get<IntegrationPage>(url), [url], url);
  const data = result.data;
  return <>
    <ReadNotice read={result} />
    {result.loading && !data && <Skeleton rows={3} />}
    {data && !data.resources.length && !data.topics.length && <EmptyState title="No integrations on this page"
      detail="Browse the catalog to find a resource." action={<Link to="/catalog">Open catalog</Link>} />}
    {data?.resources.map(resource => <Dependency key={resource.id} resource={resource} session={s} reload={result.reload} />)}
    {data?.topics.map(t => <details className="integration-resource" key={t.id}>
      <summary>{t.name} · Kafka · {t.state}</summary>
      <p>{t.publisher} → {s.meta.kafkaChain.includes(s.environment)
        ? <Link to={`/${s.application}/kafka/${encodeURIComponent(t.name)}`}>{t.name}</Link>
        : <>{t.name} · No Kafka cluster in this environment</>}</p>
      {t.certificate && <p>Certificate {t.certificate} · {t.certificateUsable ? "Usable" : "Review certificate"}</p>}
      <p>{t.partitions} {t.partitions === 1 ? "partition" : "partitions"} requested · {t.simulated ? "Simulated broker" : "Connected stage"}</p>
      {t.observation ? <>
        <p>Observed {formatDateTime(t.observation.at)} · Topic {t.observation.existence} · Partitions {t.observation.partitions ?? "unknown"} · Schema {t.observation.schema}</p>
        <p>Literal topic grants · Missing {t.observation.missingGrants ?? "unknown"} · Additional {t.observation.extraGrants ?? "unknown"}</p>
      </> : !t.simulated && <p>No broker observation available.</p>}
      {t.grants.map((g,i) => <p key={i}>{g.name} · {g.operation} · {g.state}</p>)}
      {t.truncated && <Notice kind="warn">Showing the first 100 grants.</Notice>}
    </details>)}
    <div className="page-toolbar">
      <button className="btn sm" disabled={result.loading || page === 0} onClick={() => setPage(page-1)}>Previous</button>
      <span>Page {page+1}</span>
      <button className="btn sm" disabled={result.loading || !data?.more} onClick={() => setPage(page+1)}>Next</button>
      <RefreshButton label="Refresh integrations" onClick={result.reload} disabled={result.loading} />
    </div>
    {estate && data && <QualitySettings checks={data.checks} reload={result.reload} />}
  </>;
}

export function IntegrationMap({ session: s }: { session: Session }) {
  const [open, setOpen] = useState(false);
  const [estate, setEstate] = useState(false);
  const all = estate && s.user.isAdmin;
  return <Panel title="Integrations">
    <div className="page-toolbar">
      <button className="btn" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? "Hide dependencies" : "Explore dependencies and migrations"}</button>
      {open && s.user.isAdmin && <label><input type="checkbox" checked={all} onChange={e => setEstate(e.target.checked)} /> All applications</label>}
    </div>
    {open && <MapPage key={`${s.application}:${s.environment}:${all}`} session={s} estate={all} />}
    {s.user.isAdmin && <div className="native-actions integration-admin">
      <strong>Administration</strong>
      <ReadinessButton environment={s.environment} />
      <OutboxButton />
    </div>}
  </Panel>;
}
