import { useState } from "react";
import { api } from "../api";
import { ReadNotice, envLabel, Field, Modal, Notice, Skeleton, useAction, useAsync } from "../components";
import { formatDateTime, formatDuration } from "../lib/datetime";

import type { Objective } from "../../../shared/objectives";

interface Measurements {
  objectives: Objective[];
  recovery: { failed: boolean; running: boolean; ageSec: number | null; drillMs: number | null;
    recoveryPoint: string | null; replicaConfigured: boolean; replicated: boolean; intervalSec: number } | null;
  since: string;
  traffic: { requests: number; availability: number | null; p95Ms: number | null; latest: string | null; partial: boolean };
  changes: { completed: number; total: number; promotions: number; promoted: number; meanMs: number | null };
  access: { meanDecisionMs: number | null; revoking: number; kafkaRevoking: number };
  integrations: { integration: string; waiting: number; oldest: string }[];
  upgrade: { mode: "automatic" | "paused" | "rollback"; revision: number; wire: number; ready: boolean; issues: string[]; replicas: {
    offered: number | null; name: string; gateway: string; blocked: boolean; stale: boolean; current: boolean; lastSeenAt: string | null;
  }[] };
}

// Mount only the tool the administrator opened. Inspecting dependencies must not
// poll readiness or trigger an estate-wide outbox scan.
export function ReadinessButton({ environment }: { environment: string }) {
  const [open, setOpen] = useState(false);
  const title = `Upgrade readiness · ${envLabel(environment)}`;
  return <>
    <button className="btn sm" aria-haspopup="dialog" onClick={() => setOpen(true)}>{title}</button>
    {open && <Modal title={title} close={() => setOpen(false)}>
      <Objectives key={environment} environment={environment} />
    </Modal>}
  </>;
}

export function OutboxButton() {
  const [open, setOpen] = useState(false);
  return <>
    <button className="btn sm" aria-haspopup="dialog" onClick={() => setOpen(true)}>Check estate outbox</button>
    {open && <Modal title="Integration outbox · All environments" close={() => setOpen(false)}>
      <Reconciliation />
    </Modal>}
  </>;
}

function Objectives({ environment }: { environment: string }) {
  const rollout = useAction();
  const [wire, setWire] = useState("");
  const [candidate, setCandidate] = useState("");
  const path = "/api/management/admin/objectives?environment=" + encodeURIComponent(environment) +
    (candidate ? "&candidateWire=" + encodeURIComponent(candidate) : "");
  const read = useAsync(() => api.get<Measurements>(path), [path], path);
  const data = read.data;
  return <section>
    <form className="page-toolbar" onSubmit={e => { e.preventDefault(); setCandidate(wire); if (wire === candidate) read.reload(); }}>
      <Field label="Candidate poll envelope version" hint="Versions 8 and 9 use configuration document 8. Leave empty to check the baseline.">
        <input type="number" min={1} value={wire} onChange={e => setWire(e.target.value)} />
      </Field>
      <button className="btn" disabled={read.loading}>Check readiness</button>
    </form>
    <ReadNotice read={read} />
    {read.loading && <Skeleton rows={3} />}
    {data && <>
      <Notice kind={data.upgrade.ready ? "ok" : "warn"}>
        Wire {candidate || data.upgrade.wire} · {data.upgrade.ready ? "Preflight passed" : data.upgrade.issues.join(", ")}
      </Notice>
      <details>
        <summary>Advisory objectives · {data.objectives.filter(o => o.met === false).length} missed · {data.objectives.filter(o => o.met === null).length} unknown</summary>
        <p>These reference targets do not block upgrades. No samples or an incomplete window means unknown.</p>
        <div className="integration-scroll"><table>
          <thead><tr><th>Indicator</th><th>Target</th><th>Measured</th><th>Result</th></tr></thead>
          <tbody>{data.objectives.map(o => <tr key={o.id}>
            <td>{o.label}</td><td>{o.direction} {o.target} {o.unit}</td>
            <td>{o.measured?.toLocaleString(undefined, {maximumFractionDigits: 4}) ?? "—"}</td>
            <td>{o.met === null ? "Unknown" : o.met ? "Met" : "Missed"}</td>
          </tr>)}</tbody>
        </table></div>
        <a href={path + "&format=prometheus"} target="_blank" rel="noreferrer">Open monitoring metrics</a>
      </details>
      <p>Since {formatDateTime(data.since)} · {data.traffic.requests} requests{data.traffic.partial && " or more (partial window)"} ·
        Non-5xx share {data.traffic.availability === null ? "unknown" : data.traffic.availability.toFixed(3) + "%"} ·
        p95 {formatDuration(data.traffic.p95Ms)} · Latest telemetry {data.traffic.latest ? formatDateTime(data.traffic.latest) : "unknown"}</p>
      <p>Completed changes {data.changes.completed}/{data.changes.total} · Promotions completed {data.changes.promoted}/{data.changes.promotions} ·
        Mean completion {formatDuration(data.changes.meanMs)} · Mean subscription decision {formatDuration(data.access.meanDecisionMs)}</p>
      {data.recovery ? <>
        <p>Scheduled backups every {data.recovery.intervalSec}s · {data.recovery.replicaConfigured ? "Replica required" : "Local only"}
          {data.recovery.running && " · In progress"}</p>
        <p>Last verified point · {data.recovery.recoveryPoint ? formatDateTime(data.recovery.recoveryPoint) : "None since startup"} ·
          {data.recovery.replicated && " Replica verified · "}
          Age {data.recovery.ageSec === null ? "unknown" : formatDuration(data.recovery.ageSec * 1000)} ·
          Database drill {formatDuration(data.recovery.drillMs)}</p>
        {data.recovery.failed && <Notice kind="error">Backup or drill failed. Check storage and key access.</Notice>}
        {data.recovery.ageSec !== null && data.recovery.ageSec > data.recovery.intervalSec * 2 &&
          <Notice kind="warn">The last verified recovery point is over two backup intervals old.</Notice>}
      </> : <p>Scheduled backups are off.</p>}
      <p>Pending revocations · {data.access.revoking} subscriptions · {data.access.kafkaRevoking} Kafka grants</p>
      <h3>{envLabel(environment)} · Diagnostic poll rollout · {data.upgrade.mode}</h3>
      <p>Pause keeps version 9 on previously offered replicas only. Rollback uses version 8 for all replicas and suspends simulations.
        Both modes continue to distribute configuration and revocations. Installed binaries stay unchanged.</p>
      <Notice kind="error">{rollout.error}</Notice>
      <div className="native-actions">
        {(["paused", "rollback", "automatic"] as const).map(mode =>
          <button type="button" className="btn sm" key={mode} disabled={mode === data.upgrade.mode || rollout.busy || read.loading}
            onClick={() => void rollout.run(async () => {
              await api.put("/api/management/admin/poll-rollout?environment=" + encodeURIComponent(environment),
                {mode, revision: data.upgrade.revision});
              read.reload();
            })}>
            {mode === "automatic" ? "Resume version 9" : mode === "paused" ? "Pause rollout" : "Roll back to version 8"}
          </button>)}
      </div>
      {data.upgrade.replicas.map(r => <p key={r.gateway + ":" + r.name}>
        {r.gateway} / {r.name} · Last offered {r.offered ?? "unknown"} · {r.blocked ? "Activation blocked" : r.stale ? "Stale" : r.current ? "Current" : "Behind"} ·
        {r.lastSeenAt ? formatDateTime(r.lastSeenAt) : "Never seen"}
      </p>)}
      {data.integrations.map(i => <p key={i.integration}>Estate-wide {i.integration} · {i.waiting} waiting since {formatDateTime(i.oldest)}</p>)}
    </>}
  </section>;
}

function Reconciliation() {
  const path = "/api/management/admin/reconciliation";
  const report = useAsync(() => api.get<{
    at: string; truncated: boolean; items: {
      digest: string; kind: string; subject: string; publisher: string; environment: string | null;
    }[];
  }>(path + "?refresh=1"), []);
  const repair = useAction();
  return <>
    <h3>Missing integration requests across all stages · {report.data?.items.length ?? "Unknown"}</h3>
    <p>Checks local requests against the outbox. Remote delivery is unverified.
      Restoring a missing request leaves approvals pending.</p>
    <Notice kind="error">{report.error}</Notice>
    <Notice kind="error">{repair.error}</Notice>
    <Notice kind="ok">{repair.message}</Notice>
    {report.data && <p>Checked {formatDateTime(report.data.at)}{report.data.truncated && " · First 50 shown"}</p>}
    <button className="btn sm" disabled={report.loading} onClick={report.reload}>Check outbox again</button>
    {report.data?.items.map(r => <p key={r.digest}>
      {r.kind} · {r.publisher} · {r.environment ?? "All stages"} · {r.subject}{" "}
      <button className="btn sm" disabled={repair.busy || report.loading} onClick={() => void repair.run(async () => {
        await api.post(path, {digest:r.digest});
        report.reload();
      }, "Missing request queued.")}>Restore missing request</button>
    </p>)}
  </>;
}
