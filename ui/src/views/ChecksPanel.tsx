import { useState } from "react";
import { api } from "../api";
import { RefreshButton, DangerZone, Field, Notice, Panel, TextField, envLabel, useAction, useAsync } from "../components";
import { validExpectations, type SavedCheck } from "../../../shared/checks";

export function ChecksPanel({ resourceId, environment, operationId, subscriptionId, pathParams, eligible }: {
  resourceId: string; environment: string; operationId: string; subscriptionId: string; pathParams: Record<string,string>; eligible: boolean;
}) {
  const [open, set] = useState(false);
  return <Panel title="Integration checks">
    <button className="btn sm" aria-expanded={open} onClick={() => set(!open)}>{open ? "Hide checks" : "Save or compare checks"}</button>
    {open && <Collection resourceId={resourceId} environment={environment} subscriptionId={subscriptionId} operationId={operationId} pathParams={pathParams} eligible={eligible} />}
  </Panel>;
}

function Collection({ resourceId, environment, operationId, subscriptionId, pathParams, eligible }: Parameters<typeof ChecksPanel>[0]) {
  const [collection, setCollection] = useState("Smoke");
  const [name, setName] = useState("");
  const [schedule, setSchedule] = useState("manual");
  const [rules, setRules] = useState('{"status":200}');
  const action = useAction();
  const path = "/api/playground/checks";
  const list = useAsync(() => api.get<{ items: SavedCheck[] }>(path + "?resourceId=" + encodeURIComponent(resourceId)), [resourceId], resourceId);
  return <>
    <p>Compare the last run per environment. Each run uses the default gateway and the selected subscription’s primary key where required. It counts against quota.</p>
    <Notice kind="error">{action.error ?? list.error}</Notice>
    <Notice kind="ok">{action.message}</Notice>
    {eligible ? <form onSubmit={event => {
      event.preventDefault();
      void action.run(async () => {
        const expected = JSON.parse(rules);
        if (!validExpectations(expected)) throw new Error("Check the expected status, header or JSON fields. Numbers beyond 9007199254740991 cannot be compared exactly.");
        await api.post(path, { resourceId, environment, subscriptionId: subscriptionId || null, operationId, collection, name, schedule, expected, pathParams });
        list.reload();
      }, "Check saved.");
    }}>
      <div className="native-form-grid">
        <TextField label="Collection" value={collection} onChange={setCollection} required maxLength={80} />
        <TextField label="Check name" value={name} onChange={setName} required maxLength={80} />
        <Field label="Run">
          <select value={schedule} onChange={e => setSchedule(e.target.value)}>
            <option value="manual">Manually</option><option value="hourly">Hourly</option>
            <option value="promotion">After a completed promotion</option>
          </select>
        </Field>
      </div>
      {Object.keys(pathParams).length > 0 && <p>These path values will be saved for {envLabel(environment)}.
        Use sample IDs only. <code>{JSON.stringify(pathParams)}</code></p>}
      <Field label="Expectations (JSON)" hint="Use non-sensitive values only. A refusal may be the expected status.">
        <textarea value={rules} onChange={e => setRules(e.target.value)} />
      </Field>
      <details><summary>Example with response checks</summary>
        <pre>{'{"status":200,"header":"content-type","fields":{"/items":"array"},"equals":{"/ok":true}}'}</pre>
      </details>
      <button className="btn" disabled={action.busy}>Save {operationId} in {envLabel(environment)}</button>
    </form> : <p>To save a replayable check, choose a REST GET or HEAD without custom headers, query values or body.</p>}
    <RefreshButton label="Refresh results" onClick={list.reload} disabled={list.loading} />
    {list.data?.items.map(c => <div key={c.id} className="integration-resource">
      <strong>{c.collection} / {c.name} · {envLabel(c.environment)}</strong>
      <p>{c.operationId} · {c.schedule} · {c.last ?
        `${new Date(c.last.at).toLocaleString()} · ${c.last.status ?? "No response"} · ${c.last.failures.join(", ") || "Passed"}` : "No runs yet"}</p>
      <details><summary>Expectations</summary><code>{JSON.stringify({ pathParams: c.pathParams, expected: c.expected })}</code></details>
      <button className="btn sm" disabled={action.busy} onClick={() => void action.run(async () => {
        await api.post(path + "/" + c.id + "/run");
        list.reload();
      })}>Run in {envLabel(c.environment)}</button>
      <DangerZone what="Delete check" name={c.name} permission={{ enabled: true, reason: null }} busy={action.busy}
        consequence="This removes the saved check and stops future runs." onConfirm={() => void action.run(async () => {
          await api.del(path + "/" + c.id);
          list.reload();
        })} />
    </div>)}
  </>;
}
