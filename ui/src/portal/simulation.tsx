import { useEffect, useRef, useState } from "react";
import { api } from "../api";
import { Field, Notice, useAction } from "../components";

const decisions = {
  route: "The path selected a different route or no route. Check the published base path.",
  unsupported: "The replica cannot evaluate this route. Review gateway coverage.",
  network: "The client address is outside the configured ranges.",
  subscription: "The request stops at the subscription key check. Use an approved subscription in the playground.",
  identity: "The route requires identity checks. No credentials were supplied.",
  preconditions: "Preconditions need additional request context. Evaluation stopped here.",
  operation: "The method and path did not match a published operation.",
  partial: "The route and operation matched. Further checks are required.",
};

interface Result {
  pending?: boolean;
  instance: string;
  rev: number;
  digest: string;
  sources: Record<string, string>;
  decision: keyof typeof decisions;
}

export function Simulation({ endpoint }: { endpoint: string }) {
  const [method, setMethod] = useState("GET");
  const [ip, setIp] = useState("192.0.2.1");
  const [path, setPath] = useState("/");
  const [result, setResult] = useState<Result>();
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const action = useAction();
  return <details>
    <summary>Explain an anonymous REST request</summary>
    <p>Checks the active route on one replica. No credentials, query, payload or backend call.
      Quotas, capacity, body validation and upstream behaviour remain untested.</p>
    <form onSubmit={e => {
      e.preventDefault();
      if (action.busy) return;
      setResult(undefined);
      void action.run(async () => {
        const { id } = await api.post<{id: string}>(endpoint, { method, path, ip });
        const url = endpoint.replace("?", "/" + id + "?");
        for (let i = 0; i < 40; i++) {
          await new Promise(resolve => setTimeout(resolve, 1000));
          if (!mounted.current) return;
          const answer = await api.get<Result>(url);
          if (!answer.pending) { setResult(answer); return; }
        }
        throw new Error("No compatible replica answered. Check gateway convergence and poll version.");
      });
    }}>
      <fieldset disabled={action.busy} onChange={() => setResult(undefined)}>
        <legend>Request on the published base path</legend>
        <Field label="Method"><select value={method} onChange={e => setMethod(e.target.value)}>
          {["GET","POST","PUT","PATCH","HEAD","DELETE"].map(m => <option key={m}>{m}</option>)}
        </select></Field>
        <Field label="Relative path" hint="Use sample values only. Omit the query string.">
          <input required value={path} onChange={e => setPath(e.target.value)} />
        </Field>
        <Field label="Client IP"><input required value={ip} onChange={e => setIp(e.target.value)} /></Field>
        <button className="btn">{action.busy ? "Waiting for replica…" : "Simulate"}</button>
      </fieldset>
    </form>
    <Notice kind="error">{action.error}</Notice>
    {result && <div role="status">
      <p>{decisions[result.decision]}</p>
      <p>Revision {result.rev} · Replica {result.instance} · Digest {result.digest.slice(0, 15)}</p>
      <ul>{Object.entries(result.sources).map(([name, origin]) => <li key={name}>{name} · {origin}</li>)}</ul>
    </div>}
  </details>;
}
