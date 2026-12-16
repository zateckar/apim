import { useState } from "react";
import { Field, Notice } from "../components";
import type { HistoryEntry } from "../lib/kafka";
import { readFailure, validReadCheck, type ReadCheck } from "../lib/kafka-checks";
import { PLAYGROUND_MAX_MESSAGES } from "../../../shared/kafka";

export function KafkaReadChecks({storageKey, entry}: { storageKey: string; entry: HistoryEntry | null }) {
  const key = storageKey + ":read-checks";
  const [checks, setChecks] = useState<ReadCheck[]>(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(key) ?? "[]");
      return Array.isArray(saved) ? saved.slice(0, 25).filter(validReadCheck) : [];
    } catch { return []; }
  });
  const [error, setError] = useState("");
  function store(next: ReadCheck[]) {
    try {
      localStorage.setItem(key, JSON.stringify(next));
      setChecks(next);
      setError("");
      return true;
    } catch { setError("Browser storage unavailable. Checks unchanged."); return false; }
  }
  return <details>
    <summary>Read checks · {checks.length}</summary>
    <p>These checks run on the selected read in this browser. Each record must match. No request is sent.</p>
    {checks.map(check => <div key={check.name}>
      <strong>{check.name}</strong> · {readFailure(check, entry) ?? "Passed"}
      <button className="btn sm" type="button" onClick={() => store(checks.filter(c => c !== check))}>Remove {check.name}</button>
    </div>)}
    <form onSubmit={event => {
      event.preventDefault();
      const raw = new FormData(event.currentTarget);
      try {
        const check = {name: String(raw.get("name")).trim(), minimum: Number(raw.get("minimum")),
          header: String(raw.get("header")).trim(), fields: JSON.parse(String(raw.get("fields")) || "{}")};
        if (!validReadCheck(check)) throw new Error();
        if (checks.some(c => c.name === check.name)) return setError("Choose a different name.");
        if (store([...checks, check])) event.currentTarget.reset();
      } catch { setError("Check the record count, header name and JSON field types."); }
    }}>
      <Field label="Check name"><input name="name" required maxLength={80}/></Field>
      <Field label="Minimum records"><input name="minimum" type="number" min={1} max={PLAYGROUND_MAX_MESSAGES} defaultValue={1} required /></Field>
      <Field label="Required header (optional)"><input name="header" maxLength={80}/></Field>
      <Field label="JSON field types (optional)" hint='Use JSON pointers, e.g. {"/id":"string"}.'>
        <input name="fields" maxLength={2048}/>
      </Field>
      <Notice kind="error">{error}</Notice>
      <button className="btn sm" disabled={checks.length >= 25}>Save read check</button>
    </form>
  </details>;
}
