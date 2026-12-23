import { browserStorage, removeLocal } from "../lib/storage";
import { useRef, useState } from "react";
import type { Session } from "../App";
import { KafkaReadChecks } from "./kafka-read-checks";
import { ApiError, api } from "../api";
import { ReadNotice, EmptyState, Field, Link, Notice, Panel, Segmented, StatusChip, envLabel, useAction, useAsync } from "../components";
import { formatDateTime } from "../lib/datetime";
import {
  historyWriter,
  certificatesFor,
  historyKey,
  readHistory,
  kafkaRecords,
  incompleteResult,
  type GrantRow,
  type HistoryEntry,
  type TopicRow,
} from "../lib/kafka";
import { kafkaGrantChip } from "../lib/status";
import { PLAYGROUND_MAX_HEADERS, PLAYGROUND_MAX_MESSAGES, PLAYGROUND_MAX_VALUE } from "../../../shared/kafka";
import * as I from "./icons";

/**
 * The Kafka playground (kafka-playground): one read or one write, as one of this application's own
 * grants on the topic — against the stage's real broker over the Kafka protocol where the stage
 * has one, against the simulated broker elsewhere.
 *
 * The grant is who is asking. It is chosen on the left, and the credential the broker checks for it
 * is chosen on the right — an mTLS grant is tried with one of the application's certificates whose
 * subject *is* that grant's DN, and an OAuth grant with its client id and secret, exchanged at the
 * stage's identity provider. The secret lives in this component's state only: never in the history,
 * never in storage. A test that could read as anybody would say nothing about whether the consumer
 * it stands for can.
 *
 * Reads are group-less on purpose: joining the grant's consumer group from here would move the
 * offsets of the real client reading through it.
 */

interface Certificate {
  id: string;
  name: string;
  subject: string;
  applicationId: string;
  expired: boolean;
}

/** The pill in front of a failure: the stage the control plane attributed it to. */
const STAGE_LABEL: Record<string, string> = {
  tls: "TLS",
  auth: "AUTH",
  authorization: "ACL",
  timeout: "TIMEOUT",
  network: "NETWORK",
  unknown: "KAFKA",
};

type Position = "latest" | "earliest" | "offset" | "timestamp";

const AUTH_LABEL: Record<string, string> = { mtls: "mTLS", oauth: "OAuth" };

export function KafkaPlayground({ topic, grants, session: s }: { topic: TopicRow; grants: GrantRow[]; session: Session }) {
  const mine = grants.filter((g) => g.applicationId === s.application && (g.operation === "read" || g.operation === "write"));
  const active = mine.filter((g) => g.state === "active");
  const [grantId, setGrantId] = useState(active[0]?.id ?? "");
  const grant = active.find((g) => g.id === grantId) ?? null;
  const operation = (grant?.operation ?? "read") as "read" | "write";
  const certificates = useAsync(
    () =>
      mine.some((g) => g.authType === "mtls")
        ? api.get<{ items: Certificate[] }>(`/api/certificates?environment=${encodeURIComponent(topic.environment)}`)
        : Promise.resolve({ items: [] as Certificate[] }),
    [topic.environment, mine.some(g => g.authType === "mtls")],
    `${topic.environment}:${mine.some(g => g.authType === "mtls")}`,
  );
  const matching = grant?.authType === "mtls" && grant.principal ? certificatesFor(certificates.data?.items ?? [], s.application, grant.principal) : [];
  const [certificateId, setCertificateId] = useState("");
  const chosenCertificate = matching.find((c) => c.id === certificateId) ?? matching[0] ?? null;
  // OAuth against a real broker: whether this stage has an identity provider to exchange the
  // client's credentials at, and the secret itself — for this page only.
  const real = topic.simulated === false;
  const connection = useAsync(
    () =>
      real && mine.some((g) => g.authType === "oauth")
        ? api.get<{ oauthTesting?: boolean }>(`/api/kafka/connection?environment=${encodeURIComponent(topic.environment)}`)
        : Promise.resolve({ oauthTesting: true }),
    [topic.environment, real, mine.some(g => g.authType === "oauth")],
    `${topic.environment}:${real}:${mine.some(g => g.authType === "oauth")}`,
  );
  const oauthOff = real && connection.data?.oauthTesting === false;
  const [clientSecret, setClientSecret] = useState("");

  const [partition, setPartition] = useState("");
  const [position, setPosition] = useState<Position>("latest");
  const [count, setCount] = useState(20);
  const [offset, setOffset] = useState(0);
  const [from, setFrom] = useState("");
  const [maxMessages, setMaxMessages] = useState(PLAYGROUND_MAX_MESSAGES);
  const readLimit = position === "latest" ? count : maxMessages;
  const [key, setKey] = useState("");
  const [headers, setHeaders] = useState<Array<{ key: string; value: string }>>([]);
  const [value, setValue] = useState("");
  const [prodConfirmed, setProdConfirmed] = useState(false);
  // A grant can change through a refresh as well as an explicit click. Never carry the
  // previous principal's credential or consent across that boundary.
  const identity = JSON.stringify([grant?.id, grant?.principal, grant?.authType, operation, real]);
  const [credentialFor, setCredentialFor] = useState(identity);
  if (credentialFor !== identity) {
    setCredentialFor(identity);
    setClientSecret("");
    setCertificateId("");
    setProdConfirmed(false);
  }
  const draft = [partition, key, headers, value, chosenCertificate?.id] as const;
  const [previousDraft, setPreviousDraft] = useState(draft);
  if (draft.some((field, index) => field !== previousDraft[index])) {
    setPreviousDraft(draft);
    setProdConfirmed(false);
  }
  const [result, setResult] = useState<HistoryEntry | null>(null);
  const storageKey = historyKey(s.user.id, s.application, topic.environment, topic.name);
  const [history, setHistory] = useState<HistoryEntry[]>(() => readHistory(browserStorage(), storageKey));
  const [clearError, setClearError] = useState("");
  const [shown, setShown] = useState<HistoryEntry | null>(null);
  // The history belongs to the signed-in user and this application (review 2026-12-11 §W13). When
  // either changes, this page shows that one's history, and not the one it was showing before.
  const [loadedFor, setLoadedFor] = useState(storageKey);
  const current = useRef(storageKey);
  current.current = storageKey;
  if (loadedFor !== storageKey) {
    setLoadedFor(storageKey);
    setHistory(readHistory(browserStorage(), storageKey));
    setShown(null);
    setResult(null);
  }
  const w = useAction();
  // The last stage is the one real consumers read; a write there is said out loud before it is sent.
  const lastStage = topic.environment === s.meta.kafkaChain.at(-1);

  /** Switch between reading and writing by choosing the same principal's grant for the other one. */
  function chooseOperation(next: "read" | "write") {
    const candidates = active.filter((g) => g.operation === next);
    const same = candidates.find((g) => g.principal === grant?.principal) ?? candidates[0];
    if (same) setGrantId(same.id);
  }

  // With no active grant the list on the left is empty, and "choose one of your active grants on
  // the left" pointed at nothing (ui-review, Kafka playground).
  const problem = !grant
    ? active.length === 0
      ? "None of your grants here is active yet."
      : "Choose one of your active grants on the left."
    : grant.authType === "mtls" && !chosenCertificate
      ? "An mTLS grant is tested with a certificate whose subject is its principal."
      : grant.authType === "oauth" && oauthOff
        ? `OAuth testing isn't enabled for ${envLabel(topic.environment)} yet.`
        : grant.authType === "oauth" && real && !clientSecret
          ? "The OAuth client's secret."
          : operation === "write" && value.length > PLAYGROUND_MAX_VALUE
        ? `The value is over ${PLAYGROUND_MAX_VALUE} characters.`
        : operation === "write" && lastStage && !prodConfirmed
          ? `Confirm the write to ${envLabel(topic.environment)} above.`
          : operation === "read" && (!Number.isInteger(readLimit) || readLimit < 1 || readLimit > PLAYGROUND_MAX_MESSAGES)
            ? `Choose a whole number of messages from 1 to ${PLAYGROUND_MAX_MESSAGES}.`
          : operation === "read" && position === "offset" && partition === ""
            ? "An offset belongs to one partition — choose it."
            : operation === "read" && position === "timestamp" && !from
              ? "Choose the time to read from."
              : null;

  function send() {
    if (!grant || problem || w.busy) return;
    if (operation === "write") setProdConfirmed(false);
    const request: Record<string, unknown> =
      operation === "write"
        ? {
            partition: partition === "" ? null : Number(partition),
            key: key || null,
            headers: headers.filter((h) => h.key.trim()),
            value,
          }
        : {
            partition: partition === "" ? null : Number(partition),
            position:
              position === "latest"
                ? { kind: "latest", count }
                : position === "offset"
                  ? { kind: "offset", offset }
                  : position === "timestamp"
                    ? { kind: "timestamp", at: new Date(from).toISOString() }
                    : { kind: "earliest" },
            maxMessages: readLimit,
          };
    void w.run(async () => {
      const record = historyWriter(browserStorage(), storageKey);
      const entry: HistoryEntry = {
        id: crypto.randomUUID(),
        at: new Date().toISOString(),
        topic: topic.name,
        environment: topic.environment,
        action: operation === "write" ? "produce" : "consume",
        principal: grant.principal,
        operation: grant.operation,
        // The certificate by name, never its material: the history is kept in this browser.
        request: { ...request, ...(chosenCertificate && grant.authType === "mtls" ? { certificate: chosenCertificate.name } : {}) },
        ok: false,
        summary: "",
        response: null,
      };
      try {
        const response = await api.post<unknown>(
          `/api/kafka/topics/${topic.id}/playground`,
          {
            applicationId: s.application,
            accessId: grant.id,
            action: entry.action,
            certificateId: grant.authType === "mtls" ? chosenCertificate?.id : undefined,
            // Sent with this request and kept nowhere else: not in `entry`, not in storage.
            ...(grant.authType === "oauth" && real ? { clientId: grant.principal, clientSecret } : {}),
            ...request,
          },
        );
        const records = kafkaRecords(entry.action, response);
        if (!records) {
          Object.assign(entry, incompleteResult(entry.action));
          return;
        }
        entry.ok = true;
        entry.response = response;
        entry.summary = entry.action === "produce"
          ? `Written to partition ${records[0]!.partition} at offset ${records[0]!.offset}`
          : `${records.length} message${records.length === 1 ? "" : "s"}`;
      } catch (error) {
        const stage = error instanceof ApiError ? error.problem.stage : undefined;
        entry.summary =
          error instanceof ApiError && error.status === 429
            ? "Too many playground requests in flight right now — try again in a moment."
            : `${typeof stage === "string" ? `[${STAGE_LABEL[stage] ?? STAGE_LABEL.unknown}] ` : ""}${error instanceof Error ? error.message : String(error)}`;
        throw error;
      } finally {
        // Kept under the key it was sent with, even if the reader has moved on; shown only where it belongs.
        const next = record(entry);
        if (next && current.current === storageKey) {
          setHistory(next);
          setResult(entry);
          setShown(null);
        }
      }
    });
  }

  if (mine.length === 0)
    return (
      <Panel>
        <EmptyState
          title={`${s.applicationName(s.application)} holds no READ or WRITE grant here`}
          detail={`The playground reads and writes as one of your grants on ${topic.name} in ${envLabel(topic.environment)}, so there has to be one first.`}
          action={<Link className="btn sm" to={`/${s.application}/kafka/${encodeURIComponent(topic.name)}/subscriptions`}>Subscribe to Topic</Link>}
        />
      </Panel>
    );

  const view = shown ?? result;
  return (
    <>
      <div className="pg-console kafka-playground">
        <div className="pg-ops" role="group" aria-label="Your grants">
          <span className="lbl">Your grants</span>
          <div className="pg-ops-list">
            {mine.map((g) => (
              <button
                key={g.id}
                type="button"
                className={g.id === grantId ? "pg-op active" : "pg-op"}
                disabled={g.state !== "active"}
                aria-pressed={g.id === grantId}
                onClick={() => setGrantId(g.id)}
              >
                <span className="pg-op-label">
                  <span className="mono small">{g.principal ?? "granted before principals"}</span>
                  <span className="muted small">
                    {AUTH_LABEL[g.authType ?? ""] ?? "—"} · {g.operation.toUpperCase()}
                  </span>
                </span>
                <StatusChip chip={kafkaGrantChip(g.state as "active")} />
              </button>
            ))}
          </div>
        </div>
        <div className="pg-main">
          <Panel title="Credentials">
            {!grant ? (
              <p className="muted">None of your grants here is active yet.</p>
            ) : grant.authType === "mtls" ? (
              <>
                <ReadNotice read={certificates} />
                {certificates.data && matching.length === 0 ? (
                  <Notice kind="warn">
                    No uploaded certificate matches <span className="mono">{grant.principal}</span> in {envLabel(topic.environment)}.{" "}
                    <Link className="btn sm" to={`/${s.application}/credentials`}>Go to Credentials</Link>
                  </Notice>
                ) : (
                  <Field label="Client certificate" hint="One of yours whose subject is the grant's principal.">
                    <select value={chosenCertificate?.id ?? ""} onChange={(e) => setCertificateId(e.target.value)}>
                      {matching.map((c) => (
                        <option key={c.id} value={c.id}>{c.name}</option>
                      ))}
                    </select>
                  </Field>
                )}
              </>
            ) : grant.authType === "oauth" && !real ? (
              <p className="muted">
                OAuth client <span className="mono">{grant.principal}</span>. The simulated broker checks the grant by client id; no
                secret is asked for.
              </p>
            ) : grant.authType === "oauth" && oauthOff ? (
              <Notice kind="info">OAuth testing isn't enabled for this environment yet.</Notice>
            ) : grant.authType === "oauth" ? (
              <>
                <ReadNotice read={connection} />
                <Field label="Client id" hint="The grant's principal: the broker checks the token's subject against it.">
                  <input className="mono" value={grant.principal ?? ""} readOnly />
                </Field>
                <Field label="Client secret" hint="Exchanged at the identity provider for a token. Kept on this page only, never in the history.">
                  <input type="password" autoComplete="off" value={clientSecret} onChange={(e) => {
                    setClientSecret(e.target.value);
                    setProdConfirmed(false);
                  }} />
                </Field>
              </>
            ) : (
              <p className="muted">Granted before principals existed: nothing is checked but the grant itself.</p>
            )}
          </Panel>
          <Panel title="Request">
            <div className="native-field">
              <span className="lbl">Operation</span>
              <Segmented
                label="Operation"
                value={operation}
                onChange={chooseOperation}
                options={(["read", "write"] as const).map((op) => {
                  const available = active.some((g) => g.operation === op);
                  return {
                    value: op,
                    label: op === "read" ? "Read" : "Write",
                    disabled: !available,
                    reason: available ? undefined : `No active ${op.toUpperCase()} grant — ask for one on Subscriptions.`,
                  };
                })}
              />
            </div>
            <div className="native-form-grid">
              <Field
                label="Partition"
                hint={operation === "read" ? "Leave blank to read across all partitions." : "Blank: by the key's hash, or round-robin without a key."}
              >
                <select value={partition} onChange={(e) => setPartition(e.target.value)}>
                  <option value="">{operation === "read" ? "All partitions" : "Automatic"}</option>
                  {Array.from({ length: topic.partitions }, (_, index) => (
                    <option key={index} value={String(index)}>{index}</option>
                  ))}
                </select>
              </Field>
              {operation === "read" && (
                <>
                  <Field label="Position">
                    <select value={position} onChange={(e) => setPosition(e.target.value as Position)}>
                      <option value="latest">Latest messages</option>
                      <option value="earliest">Earliest</option>
                      <option value="offset">From offset</option>
                      <option value="timestamp">From time</option>
                    </select>
                  </Field>
                  {position === "latest" && (
                    <Field label="How many" hint={`At most ${PLAYGROUND_MAX_MESSAGES}.`}>
                      <input type="number" min={1} max={PLAYGROUND_MAX_MESSAGES} value={count} onChange={(e) => setCount(Number(e.target.value))} />
                    </Field>
                  )}
                  {position === "offset" && (
                    <Field label="Offset">
                      <input type="number" min={0} value={offset} onChange={(e) => setOffset(Number(e.target.value))} />
                    </Field>
                  )}
                  {position === "timestamp" && (
                    <Field label="From">
                      <input type="datetime-local" value={from} onChange={(e) => setFrom(e.target.value)} />
                    </Field>
                  )}
                  {position !== "latest" && (
                    <Field label="Max messages" hint={`At most ${PLAYGROUND_MAX_MESSAGES}.`}>
                      <input type="number" min={1} max={PLAYGROUND_MAX_MESSAGES} value={maxMessages} onChange={(e) => setMaxMessages(Number(e.target.value))} />
                    </Field>
                  )}
                </>
              )}
            </div>
            {operation === "read" && grant?.groupId && (
              <p className="hint">
                Consumer group <span className="mono">{grant.groupId}</span> (not used by this test — reads are group-less)
              </p>
            )}
            {operation === "write" && (
              <>
                <Field label="Key" hint="Optional. Records with one key stay on one partition, in order.">
                  <input className="mono" value={key} maxLength={1024} onChange={(e) => setKey(e.target.value)} />
                </Field>
                <div className="pg-kv-block">
                  <span className="lbl">Headers</span>
                  <div className="pg-kv">
                    {headers.map((header, index) => (
                      <div className="pg-kv-row" key={index}>
                        <input className="pg-kv-key" aria-label={`Header ${index + 1} name`} value={header.key} onChange={(e) => setHeaders(headers.map((h, i) => (i === index ? { ...h, key: e.target.value } : h)))} />
                        <input className="pg-kv-val" aria-label={`Header ${index + 1} value`} value={header.value} onChange={(e) => setHeaders(headers.map((h, i) => (i === index ? { ...h, value: e.target.value } : h)))} />
                        <button type="button" className="pg-kv-del" aria-label={`Remove header ${index + 1}`} onClick={() => setHeaders(headers.filter((_, i) => i !== index))}>
                          <I.X size={12} />
                        </button>
                      </div>
                    ))}
                    {headers.length < PLAYGROUND_MAX_HEADERS && (
                      <button type="button" className="pg-kv-add" onClick={() => setHeaders([...headers, { key: "", value: "" }])}>
                        + Add header
                      </button>
                    )}
                  </div>
                </div>
                <Field label="Value" hint={topic.schemaType ? `The record's value, as ${topic.schemaType.toUpperCase()} would carry it.` : "The record's value."}>
                  <textarea className="mono pg-body" rows={8} spellCheck={false} value={value} onChange={(e) => setValue(e.target.value)} />
                </Field>
                {lastStage && (
                  <label className="choice-option kafka-prod-confirm">
                    <input type="checkbox" checked={prodConfirmed} onChange={(e) => setProdConfirmed(e.target.checked)} />
                    <span>This writes a record to {envLabel(topic.environment)}, where real consumers read. Send it.</span>
                  </label>
                )}
              </>
            )}
            {problem && grant && <p className="muted">Still needed: {problem}</p>}
            <div className="native-actions">
              <button type="button" className="btn primary" disabled={w.busy || Boolean(problem)} onClick={send}>
                {operation === "read" ? <><I.Download /> Read</> : <><I.Upload /> {lastStage ? `Write to ${envLabel(topic.environment)}` : "Write"}</>}
              </button>
              <span className="muted small">{real ? `${envLabel(topic.environment)}'s broker, over the Kafka protocol as this grant's principal.` : "Simulated broker."}</span>
            </div>
          </Panel>
          <Panel title="Result">
            <Notice kind="error">{w.error}</Notice>
            {operation === "read" && <KafkaReadChecks key={storageKey} storageKey={storageKey} entry={view} />}
            {!view ? (
              <p className="muted">Send a read or write to see the result here.</p>
            ) : (
              <>
                {/* The form may be on another grant by the time the answer is read. */}
                {view.principal && <p className="muted small">Sent as <span className="mono">{view.principal}</span></p>}
                <PlaygroundResult entry={view} />
              </>
            )}
          </Panel>
        </div>
      </div>
      <Panel
        title={`Request history · ${history.length}`}
        hint="Kept in this browser for you and this application only, cleared on sign-out, and never with a credential in it."
        actions={
          history.length > 0 ? (
            <button
              type="button"
              className="btn sm"
              onClick={() => {
                setClearError(removeLocal(storageKey) ? "" : "History cleared from this page. Browser storage could not be cleared.");
                setHistory([]);
                setShown(null);
              }}
            >
              Clear
            </button>
          ) : undefined
        }
        flush
      >
        <Notice kind="error">{clearError}</Notice>
        {history.length === 0 ? (
          <p className="muted kafka-grant-none">Nothing sent from this browser yet.</p>
        ) : (
          <table className="tbl pg-history-table">
            <thead><tr><th>When</th><th>Operation</th><th>Principal</th><th>Result</th><th /></tr></thead>
            <tbody>
              {history.map((entry) => (
                <tr key={entry.id} className={shown?.id === entry.id ? "history-row current" : "history-row"}>
                  <td className="pg-history-when">{formatDateTime(entry.at)}</td>
                  <td>{entry.action === "produce" ? "Write" : "Read"}</td>
                  <td className="mono small">{entry.principal ?? "—"}</td>
                  <td>
                    <HistoryOutcome entry={entry} />
                  </td>
                  <td className="row-end">
                    <button type="button" className="btn sm" onClick={() => setShown(entry)}>Show</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Panel>
    </>
  );
}

function HistoryOutcome({ entry }: { entry: HistoryEntry }) {
  const label = entry.ok === null ? (entry.action === "produce" ? "Unconfirmed" : "Incomplete") : entry.ok ? "OK" : "Failed";
  return <><span className={entry.ok ? "chip ok" : "chip err"}>{label}</span> {entry.summary}</>;
}

function PlaygroundResult({ entry }: { entry: HistoryEntry }) {
  if (entry.omitted || !entry.ok)
    return (
      <p>
        <HistoryOutcome entry={entry} />
        {entry.omitted && <span className="muted small"> The response was too large to keep in the history.</span>}
      </p>
    );
  const records = kafkaRecords(entry.action, entry.response);
  if (!records) return <Notice kind="error">{incompleteResult(entry.action).summary}</Notice>;
  return (
    <div className="pg-response">
      <div className="pg-response-head">
        <span className="chip ok">{entry.action === "produce" ? "Written" : "Read"}</span>
        <span className="pg-time">{formatDateTime(entry.at)}</span>
        <span className="muted small">{entry.summary}</span>
      </div>
      {records.length === 0 ? (
        <p className="muted">No messages at that position. Choose Earliest under Position to read from the start of the topic.</p>
      ) : (
        <table className="tbl">
          <thead><tr><th>Partition</th><th>Offset</th><th>Key</th><th>Timestamp</th><th>Value</th></tr></thead>
          <tbody>
            {records.map((record) => (
              <tr key={`${record.partition}:${record.offset}`}>
                <td className="num">{record.partition}</td>
                <td className="num">{record.offset}</td>
                <td className="mono small">{record.key ?? "—"}</td>
                <td>{record.timestamp ? formatDateTime(record.timestamp) : "—"}</td>
                <td className="mono small kafka-record-value">
                  {record.valueEncoding === "base64" && <span className="chip neutral">base64</span>} {record.value}
                  {record.valueTruncated && <span className="muted small"> … first 64 KiB only</span>}
                  {record.headers.length > 0 && (
                    <span className="muted small"> · {record.headers.map((h) => `${h.key}=${h.value}`).join(", ")}</span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}
