import { useEffect, useId, useMemo, useState, type ReactNode } from "react";
import { json as jsonLanguage } from "@codemirror/lang-json";
import { CodeEditor } from "./components/CodeEditor";
import { EditorView } from "@codemirror/view";
import { resourceAddress } from "../lib/routes";
import type { Session } from "../App";
import { api } from "../api";
import {
  ReadNotice,
  Unread,
  WorkspaceTabs,
  CopyButton,
  DangerZone,
  EmptyState,
  Field,
  Link,
  Modal,
  Notice,
  PageActions,
  Panel,
  Segmented,
  Skeleton,
  StatusChip,
  envLabel,
  go,
  useAction,
  useAsync,
  useLeaveGuard,
  usePageTitle,
  Stepper,
  RefreshButton,
} from "../components";
import { ALLOWED } from "../lib/capabilities";
import { kafkaGrantChip, kafkaTopicChip, plural, topicApiChip } from "../lib/status";
import {
  grantSections,
  companionRows,
  matchesSearch,
  mibToBytes,
  openingStage,
  sizeFallbackReason,
  topicSizeCheck,
  type KafkaLimits,
  splitPublishedSubscribed,
  stageAction,
  topicListRows,
  withAutomatic,
  type GrantRow,
  type TopicListRow,
  type TopicRow,
  type UnownedTopicList,
} from "../lib/kafka";
import {
  BLANK_SCHEMAS,
  TOPIC_COMPATIBILITIES,
  TOPIC_LIMITS,
  TOPIC_OPERATIONS,
  TOPIC_SIZES,
  TOPIC_SIZE_RULES,
  MIB,
  buildTopicName,
  displayNameError,
  footprintBytes,
  mibLabel,
  minInsyncMax,
  retentionLimitBytes,
  principalError,
  prettySchema,
  schemaCheck,
  versionError,
  wikiLinkError,
  type TopicSize,
} from "../../../shared/kafka";
import { DomainPicker } from "./apis";
import { command } from "./client";
import * as I from "./icons";
import { KafkaTopicBadge } from "./components/KindBadge";
import { VersionEnvPicker } from "./components/VersionEnvPicker";
import { MarkdownEditor } from "./components/MarkdownEditor";
import { DescriptionMarkdown } from "./components/DescriptionMarkdown";
import { KafkaPlayground } from "./kafka-playground";

/**
 * Kafka Topics (kafka-workspace): the list, the create wizard, and one topic's page.
 *
 * The shape is the predecessor portal's, which is what people who produce to these topics already
 * know: one row per topic with its versions and the stages each is in; a three-step wizard whose
 * first step is the schema, because a topic is its schema; and a topic page with the schema and
 * size, who may read and write it, and a playground to try it as one of those grants.
 *
 * The stages are Kafka's — `meta.kafkaChain`, TEST and PROD — not the API chain: there is no DEV
 * cluster. One thing differs on purpose: the stage a topic page shows is the shell's switcher, so a
 * topic and an API move between stages with the same control, and DEV is disabled there.
 */

const SCHEMA_TYPES = [
  { value: "json", label: "JSON" },
  { value: "avro", label: "AVRO" },
  { value: "protobuf", label: "PROTOBUF" },
] as const;

const AUTH_LABEL: Record<string, string> = { mtls: "mTLS", oauth: "OAuth" };

function topicAddress(application: string, name: string, tab?: string): string {
  return `/${application}/kafka/${encodeURIComponent(name)}${tab ? `/${tab}` : ""}`;
}

function sizing(t: Pick<TopicRow, "partitions" | "replication" | "consumers">): string {
  const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;
  return `${plural(t.partitions, "partition")} · ${plural(t.replication, "replica")} · ${plural(t.consumers, "consumer")}`;
}

function domainOf(t: { domain: string | null; subdomain: string | null }): string {
  return t.domain ? `${t.domain}${t.subdomain ? ` / ${t.subdomain}` : ""}` : "no domain";
}

// ------------------------------------------------------------------------------------ the list

/**
 * `companion` says a DESCRIBE or DELETE came with its parent, so it is folded under it with no
 * action; one asked for on its own is an ordinary grant (review 2026-12-11 §K2).
 */
const isCompanion = (g: GrantRow) => g.companion === true;

/** A topic's navigation fields (`?summary=1`): its versions and stages, with no schema or API (§K12). */
type TopicSummary = Pick<TopicRow, "id" | "name" | "environment" | "state" | "applicationId" | "family" | "version" | "displayName">;

export function KafkaTopics({ session: s, tick }: { session: Session; tick: number }) {
  const topics = useAsync(() => api.get<{ items: TopicRow[] }>("/api/kafka/topics"), [tick]);
  const access = useAsync(() => api.get<{ items: GrantRow[] }>("/api/kafka/access"), [tick]);
  const [side, setSide] = useState<"published" | "subscribed">("published");
  const [search, setSearch] = useState("");
  const [subscribing, setSubscribing] = useState(false);
  const rows = useMemo(() => topicListRows(topics.data?.items ?? []), [topics.data]);
  const { published, subscribed } = useMemo(
    () => splitPublishedSubscribed(rows, access.data?.items ?? [], s.application),
    [rows, access.data, s.application],
  );
  const shown = (side === "published" ? published : subscribed).filter((row) => matchesSearch(row, search));
  const reload = () => {
    topics.reload();
    access.reload();
  };

  return (
    <>
      <PageActions>
        <RefreshButton onClick={reload} disabled={topics.loading} />
        <button type="button" className="btn" onClick={() => setSubscribing(true)}>
          Subscribe to Topic
        </button>
        <Link className="btn primary" to={`/${s.application}/kafka/new`}>
          <I.Plus /> Create Topic
        </Link>
      </PageActions>
      <Panel
        className="kafka-topic-list"
        flush
        actions={
          <>
            <div className="catalog-search">
              <span aria-hidden="true"><I.Search /></span>
              <input
                aria-label="Search topics"
                type="search"
                placeholder="Search topic or owner…"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
              />
            </div>
            <Segmented
              label="Which topics to show"
              value={side}
              onChange={setSide}
              options={[
                { value: "published", label: topics.data ? `Published ${published.length}` : "Published" },
                { value: "subscribed", label: topics.data && access.data ? `Subscribed ${subscribed.length}` : "Subscribed" },
              ]}
            />
          </>
        }
      >
        {/* One failure said once: both reads fail together when the control plane is unreachable, and the
            access list only decides the Subscribed side. */}
        <ReadNotice read={topics} />
        {!topics.error && <ReadNotice read={access} />}
        {!topics.data || (side === "subscribed" && !access.data) ? (
          topics.error || (side === "subscribed" && access.error) ? null : <Skeleton rows={4} />
        ) : shown.length === 0 ? (
          search.trim() ? (
            <EmptyState
              title={`No topic matches “${search.trim()}”`}
              detail="The search covers titles, topic names, owners and domains."
              action={<button type="button" className="btn sm" onClick={() => setSearch("")}>Clear the search</button>}
            />
          ) : side === "published" ? (
            <EmptyState
              title={`${s.applicationName(s.application)} publishes no topics yet`}
              detail={`A topic is created in ${envLabel(s.meta.kafkaChain[0])} with its schema, then staged to ${envLabel(s.meta.kafkaChain.at(-1))} from its page.`}
              action={<Link className="btn sm" to={`/${s.application}/kafka/new`}>Create Topic</Link>}
            />
          ) : (
            <EmptyState
              title={`${s.applicationName(s.application)} consumes no other application's topics`}
              detail="Access is asked for per principal — a certificate's DN or an OAuth client id — and the topic's owner approves it."
              action={<button type="button" className="btn sm" onClick={() => setSubscribing(true)}>Subscribe to Topic</button>}
            />
          )
        ) : (
          <table className="tbl kafka-topic-table">
            <thead>
              <tr>
                <th>Topic</th>
                <th className="kafka-topic-where">
                  <span className="sr-only">Version and stages</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {shown.map((row) => (
                <TopicListEntry key={row.key} row={row} session={s} subscribed={side === "subscribed"} onChanged={reload} />
              ))}
            </tbody>
          </table>
        )}
      </Panel>
      {subscribing && (
        <SubscribeDialog
          session={s}
          topics={topics.data?.items ?? []}
          close={() => setSubscribing(false)}
          onDone={reload}
        />
      )}
      {s.user.isAdmin && <UnownedTopics search={search} tick={tick} />}
    </>
  );
}

/**
 * What the brokers hold that no application owns (kafka-workspace, "An administrator sees the
 * broker's other topics"). Read-only, and drawn only where a stage names a real broker.
 */
function UnownedTopics({ search, tick }: { search: string; tick: number }) {
  const unowned = useAsync(() => api.get<UnownedTopicList>("/api/kafka/unowned"), [tick]);
  if (unowned.data?.stages.length === 0) return null;
  const items = unowned.data?.items ?? [];
  const shown = items.filter((t) => t.name.toLowerCase().includes(search.trim().toLowerCase()));
  return (
    <Panel
      title={unowned.data ? `Other topics on the broker (${items.length})` : "Other topics on the broker"}
      hint="Created outside the portal, so no application owns them. Only administrators see this list, and the portal does not change these topics."
      actions={<RefreshButton onClick={unowned.reload} disabled={unowned.loading} />}
    >
      <ReadNotice read={unowned} />
      {unowned.data?.stages.map(
        (stage) =>
          stage.error && (
            <Notice key={stage.environment} kind="error">
              {`${envLabel(stage.environment)} could not be read: ${stage.error}`}
            </Notice>
          ),
      )}
      {!unowned.data ? (
        unowned.error ? null : <Skeleton rows={3} />
      ) : shown.length === 0 ? (
        unowned.data.stages.every((stage) => stage.error) ? null : (
          <EmptyState
            title={items.length ? `No other topic matches “${search.trim()}”` : "Every topic on the broker belongs to an application"}
            action={<button type="button" className="btn sm" onClick={unowned.reload}>Check again</button>}
          />
        )
      ) : (
        <table className="tbl">
          <thead>
            <tr>
              <th>Topic</th>
              <th>Stage</th>
              <th>Partitions</th>
              <th>Replicas</th>
            </tr>
          </thead>
          <tbody>
            {shown.map((t) => (
              <tr key={`${t.environment}/${t.name}`}>
                <td>
                  <span className="mono">{t.name}</span>
                  {t.internal && <span className="muted small"> · Kafka's own</span>}
                </td>
                <td>{envLabel(t.environment)}</td>
                <td>{t.partitions}</td>
                <td>{t.replication}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Panel>
  );
}

function TopicListEntry({
  row,
  session: s,
  subscribed,
  onChanged,
}: {
  row: TopicListRow;
  session: Session;
  subscribed: boolean;
  onChanged: () => void;
}) {
  const [selected, setSelected] = useState(row.versions[0]!.version);
  const [deleting, setDeleting] = useState(false);
  const version = row.versions.find((v) => v.version === selected) ?? row.versions[0]!;
  const stage = openingStage(version, s.meta.kafkaChain, s.environment);
  const topic = version.rows.get(stage)!;
  const open = (environment: string, tab?: string) => {
    s.setEnvironment(environment);
    go(topicAddress(s.application, version.name, tab));
  };
  return (
    <tr className="workspace-row">
      <td>
        <div className="api-name-cell">
          <KafkaTopicBadge schemaType={topic.schemaType} />
          <div className="kafka-topic-name">
            <Link className="di-name" to={topicAddress(s.application, version.name)}>
              {row.displayName}
            </Link>
            <span className="mono small">{version.name}</span>
            <span className="muted small">
              {sizing(topic)}
              {subscribed && ` · by ${row.applicationName}`}
            </span>
          </div>
          {/* Only when it is news: a ready topic is the normal case. */}
          {topic.state !== "ready" && <StatusChip chip={kafkaTopicChip(topic.state as "provisioning")} />}
        </div>
      </td>
      <td className="kafka-topic-where">
        <VersionEnvPicker
          selectedVersion={selected}
          versions={row.versions.map((v) => v.version)}
          chain={s.meta.kafkaChain}
          availableEnvironments={new Set(version.rows.keys())}
          onSelectVersion={setSelected}
          onSelectEnvironment={(environment) => open(environment)}
          trailing={
            subscribed ? (
              <button type="button" className="btn sm kafka-row-playground" onClick={() => open(stage, "playground")}>
                <I.Play size={14} /> Test in Playground
              </button>
            ) : topic.canEdit ? (
              <button
                type="button"
                className="icon-btn danger workspace-row-delete"
                aria-label={`Delete ${version.name} in ${envLabel(stage)}`}
                title={`Delete ${version.name} in ${envLabel(stage)}`}
                onClick={() => setDeleting(true)}
              >
                <I.Trash size={14} />
              </button>
            ) : null
          }
        />
        {deleting && (
          <DeleteTopicDialog
            topic={topic}
            close={() => setDeleting(false)}
            onDeleted={() => {
              setDeleting(false);
              onChanged();
            }}
          />
        )}
      </td>
    </tr>
  );
}

/**
 * Deleting a topic in one stage, with its name typed back. One stage, the one the row is showing:
 * a topic in PROD that consumers read from is not deleted by somebody tidying up DEV.
 */
function DeleteTopicDialog({ topic, close, onDeleted }: { topic: TopicRow; close: () => void; onDeleted: () => void }) {
  const w = useAction();
  return (
    <Modal title={`Delete ${topic.name} in ${envLabel(topic.environment)}?`} close={close}>
      <DangerZone
        open
        what={`Delete in ${envLabel(topic.environment)}`}
        name={topic.name}
        consequence={`The topic and its messages in ${envLabel(topic.environment)} go with it, and the name is not reused there. Every grant on it has to be revoked first, and an HTTP API retired.`}
        permission={topic.canEdit ? ALLOWED : { enabled: false, reason: "Only the topic's owner can delete it." }}
        busy={w.busy}
        error={w.error}
        onConfirm={() =>
          void w.run(async () => {
            await api.del(`/api/kafka/topics/${topic.id}`);
            onDeleted();
          })
        }
      />
      <div className="native-actions">
        <button type="button" className="btn" onClick={close}>Cancel</button>
      </div>
    </Modal>
  );
}

// ------------------------------------------------------------------------- asking for access

/**
 * Ask for access to a topic, for one principal (kafka-workspace, "Access is granted to a principal,
 * one operation at a time"). The operations are checked together and decided together; READ gets a
 * consumer group of its own, which the Subscriptions tab shows once the broker has it.
 */
function SubscribeDialog({
  session: s,
  topics,
  preset,
  close,
  onDone,
}: {
  session: Session;
  topics: readonly TopicRow[];
  preset?: TopicRow;
  close: () => void;
  onDone: () => void;
}) {
  const ready = topics.filter((t) => t.state === "ready");
  const names = [...new Set(ready.map((t) => t.name))].sort();
  const [search, setSearch] = useState("");
  const [name, setName] = useState(preset?.name ?? "");
  const stages = s.meta.kafkaChain.filter((environment) => ready.some((t) => t.name === name && t.environment === environment));
  const [environment, setEnvironment] = useState(preset?.environment ?? s.environment);
  const target = ready.find((t) => t.name === name && t.environment === environment) ?? null;
  const [authType, setAuthType] = useState<"mtls" | "oauth">("mtls");
  const [principal, setPrincipal] = useState("");
  const [operations, setOperations] = useState<string[]>(["read"]);
  const [purpose, setPurpose] = useState("");
  const [result, setResult] = useState<{ state: string; owner: string } | null>(null);
  const w = useAction();
  const certificates = useAsync(
    () =>
      stages.includes(environment)
        ? api.get<{ items: Array<{ id: string; name: string; subject: string; applicationId: string; expired: boolean }> }>(
            `/api/certificates?environment=${encodeURIComponent(environment)}`,
          )
        : Promise.resolve({ items: [] }),
    [environment, stages.includes(environment)],
    `${environment}:${stages.includes(environment)}`,
  );
  const subjects = (certificates.data?.items ?? []).filter((c) => c.applicationId === s.application && !c.expired);
  const listId = useId();
  useEffect(() => {
    // A topic chosen in a stage it is not in moves to one it is in, rather than leaving a dead select.
    if (name && !stages.includes(environment) && stages.length) setEnvironment(stages.includes(s.environment) ? s.environment : stages[0]!);
  }, [name, stages.join(",")]);

  const problem = !target
    ? "Choose a topic and a stage it is in."
    : principalError(authType, principal) ??
      (operations.length === 0
        ? "Choose Read, Write or both."
        : target.applicationId !== s.application && (purpose.trim().length < 3 || purpose.trim().length > 500)
          ? "A purpose of 3–500 characters: what this principal will do with the topic."
          : null);

  if (result)
    return (
      <Modal title="Access requested" close={close}>
        <p>
          <StatusChip chip={kafkaGrantChip(result.state as "pending")} />{" "}
          {result.state === "pending"
            ? `Sent to ${result.owner} for approval. Their decision appears on the topic's Subscriptions tab and in Mail.`
            : "Your own topic, so no approval is needed. The broker applies it within seconds."}
        </p>
        <div className="native-actions">
          <button type="button" className="btn primary" onClick={close}>Done</button>
        </div>
      </Modal>
    );

  const own = target ? target.applicationId === s.application : false;
  const toggle = (operation: "read" | "write") =>
    setOperations((current) => (current.includes(operation) ? current.filter((op) => op !== operation) : [...current, operation]));
  return (
    <Modal title="Subscribe To Topic" close={close}>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (problem || !target) return;
          void w.run(async () => {
            const response = await api.post<{ state: string }>(`/api/kafka/topics/${target.id}/subscribe`, {
              applicationId: s.application,
              // The owner's own access is decided by nobody, so nobody reads a purpose; the server
              // still records one (kafka-workspace, "An application asks for access").
              purpose: own && !purpose.trim() ? `${s.applicationName(s.application)}'s own access to its topic` : purpose.trim(),
              authType,
              principal: principal.trim(),
              operations: withAutomatic(operations),
            });
            setResult({ state: response.state, owner: target.applicationName });
            onDone();
          });
        }}
      >
        {target && (
          <p>
            {own
              ? `You own this topic — access will be granted immediately for ${s.applicationName(s.application)} (no approval needed).`
              : `${target.applicationName} owns this topic — they approve access for ${s.applicationName(s.application)} before it is granted.`}
          </p>
        )}
        {preset ? (
          <Field label="Topic">
            <code className="kafka-built-name">
              {preset.displayName} · {preset.version ?? "—"}
              <br />
              <span className="muted">{preset.name} · owner: {preset.applicationName}</span>
            </code>
          </Field>
        ) : (
          <>
            <Field label="Find a topic">
              <input type="search" value={search} placeholder="Name, title or owner…" onChange={(e) => setSearch(e.target.value)} />
            </Field>
            <Field label="Topic">
              <select required value={name} onChange={(e) => setName(e.target.value)}>
                <option value="">— Select a topic —</option>
                {names
                  .filter((n) => {
                    const t = ready.find((r) => r.name === n)!;
                    return `${n} ${t.displayName} ${t.applicationName}`.toLowerCase().includes(search.trim().toLowerCase());
                  })
                  .map((n) => {
                    const t = ready.find((r) => r.name === n)!;
                    return (
                      <option key={n} value={n}>
                        {t.displayName} — {n} ({t.applicationName})
                      </option>
                    );
                  })}
              </select>
            </Field>
          </>
        )}
        {preset || stages.length <= 1 ? (
          <Field label="Environment" hint={preset ? undefined : "Access is granted per stage, like a subscription's keys."}>
            <code className="kafka-built-name">{envLabel(environment)}</code>
          </Field>
        ) : (
          <Field label="Environment" hint="Access is granted per stage, like a subscription's keys.">
            <select value={environment} onChange={(e) => setEnvironment(e.target.value)}>
              {s.meta.kafkaChain.map((stage) => (
                <option key={stage} value={stage} disabled={!stages.includes(stage)}>
                  {envLabel(stage)}{stages.includes(stage) ? "" : " — the topic is not here"}
                </option>
              ))}
            </select>
          </Field>
        )}
        <h3>How does your app authenticate to Kafka?</h3>
        <Segmented
          label="How does your app authenticate to Kafka?"
          value={authType}
          onChange={setAuthType}
          options={[
            { value: "mtls", label: "mTLS (client certificate)" },
            { value: "oauth", label: "OAuth (client credentials)" },
          ]}
        />
        <Field
          label={authType === "mtls" ? "Certificate DN" : "OAuth client id"}
          hint={
            authType === "mtls"
              ? "The exact Distinguished Name of the client certificate your app presents to Kafka — the broker ACL is bound to this DN, so it must match your cert exactly. Kafka reads the DN in RFC 2253 format; get the correct string with:"
              : "The client id your identity provider issued to the consuming service — the token's subject, which the broker binds the ACL to."
          }
        >
          <input
            className="mono"
            required
            list={authType === "mtls" ? listId : undefined}
            value={principal}
            placeholder={authType === "mtls" ? "CN=ABC123X,O=SKODA AUTO a.s." : "orders-consumer"}
            onChange={(e) => setPrincipal(e.target.value)}
          />
        </Field>
        {authType === "mtls" && <code className="kafka-built-name">openssl x509 -in certificate.crt -noout -subject -nameopt RFC2253</code>}
        <datalist id={listId}>
          {subjects.map((c) => (
            <option key={c.id} value={c.subject}>{c.name}</option>
          ))}
        </datalist>
        <Notice kind="warn">{certificates.error && `Certificates could not be read: ${certificates.error}`}</Notice>
        <h3>Access</h3>
        <div className="gateway-toggle-pair" role="group" aria-label="Access">
          {ACCESS_TILES.map((tile) => {
            const on = tile.auto ? withAutomatic(operations).includes(tile.operation) : operations.includes(tile.operation);
            return (
              <button
                key={tile.operation}
                type="button"
                className={`gateway-toggle ${on ? "on" : "off"}${tile.auto ? " locked" : ""}`}
                aria-pressed={on}
                disabled={tile.auto}
                title={tile.auto ? tile.detail : undefined}
                onClick={() => !tile.auto && toggle(tile.operation as "read" | "write")}
              >
                <span className="dot" aria-hidden="true">{on ? <I.Check size={14} /> : <I.X size={14} />}</span>
                <span className="lbl">
                  <span className="lbl-line">{tile.title}</span>
                  <span className="lbl-sub">{tile.detail}</span>
                </span>
                <span className="state">{tile.auto ? "Auto" : on ? "On" : "Off"}</span>
              </button>
            );
          })}
        </div>
        {!own && target && (
          <Field label="Purpose" hint="3–500 characters. The topic's owner reads this when deciding.">
            <textarea required minLength={3} maxLength={500} value={purpose} onChange={(e) => setPurpose(e.target.value)} />
          </Field>
        )}
        <Notice kind="error">{w.error}</Notice>
        {problem && <p className="muted">Still needed: {problem}</p>}
        <div className="native-actions">
          <button type="button" className="btn" onClick={close}>Cancel</button>
          <button className="btn primary" disabled={w.busy || Boolean(problem)}>
            Subscribe
          </button>
        </div>
      </form>
    </Modal>
  );
}

/**
 * The four operations as the predecessor drew them: Read and Write are chosen, Describe comes with
 * either and Delete with Write (kafka-workspace, "Access is granted to a principal").
 */
const ACCESS_TILES = [
  { operation: "read", title: "Read", detail: "Subscribe your app as a consumer", auto: false },
  { operation: "write", title: "Write", detail: "Produce messages to the topic", auto: false },
  { operation: "describe", title: "Describe", detail: "Topic and cluster metadata · comes with Read or Write", auto: true },
  { operation: "delete", title: "Delete", detail: "Purge records from the topic · comes with Write", auto: true },
] as const;

// ------------------------------------------------------------------------------- the wizard

const CREATE_STEPS = ["Schema", "Topic", "Review"] as const;

/** The schema editor's language: JSON for JSON and Avro (an Avro schema is JSON), none for Protobuf. */
function languageFor(type: string) {
  return type === "protobuf" ? [EditorView.lineWrapping] : [jsonLanguage(), EditorView.lineWrapping];
}

function SchemaCheckChip({ type, text, topic }: { type: string; text: string; topic: string }) {
  if (!text.trim()) return null;
  const check = schemaCheck(type, text, topic || "topic");
  return (
    <span className={`chip ${check.level === "ok" ? "ok" : check.level === "warn" ? "warn" : "err"}`} role="status">
      {check.level === "ok" ? <I.Check size={12} /> : <I.Alert size={12} />} {check.message}
    </span>
  );
}

/**
 * The create wizard (kafka-workspace, "A topic is created by a wizard"): the schema first, then the
 * name — built by the convention from the domain, the application, a display name and a version —
 * and the size, then a review of exactly what will be created. Created in Kafka's first stage, TEST.
 */
export function KafkaCreate({ session: s }: { session: Session }) {
  const first = s.meta.kafkaChain[0]!;
  const [step, setStep] = useState(0);
  const [schemaType, setSchemaType] = useState<"json" | "avro" | "protobuf">("json");
  const [compatibility, setCompatibility] = useState("");
  const [definition, setDefinition] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [version, setVersion] = useState("v1");
  const [taxonomy, setTaxonomy] = useState({ domain: "", subdomain: "" });
  const [size, setSize] = useState<TopicSize | "custom">("S");
  const [custom, setCustom] = useState({ partitions: 8, replication: 2, retentionDays: 1 });
  const [retentionMib, setRetentionMib] = useState("250");
  const [description, setDescription] = useState("");
  const [wikiLink, setWikiLink] = useState("");
  const [created, setCreated] = useState<string | null>(null);
  const w = useAction();
  const existing = useAsync(() => api.get<{ items: TopicRow[] }>("/api/kafka/topics"), []);
  const name = buildTopicName({
    domain: taxonomy.domain,
    subdomain: taxonomy.subdomain,
    application: s.applicationName(s.application),
    displayName,
    version,
  });
  const numbers = size === "custom" ? custom : TOPIC_SIZES[size];
  const limits = useAsync(() => api.get<KafkaLimits>(`/api/kafka/limits?environment=${first}`), [first], first);
  // A preset takes the largest cap its shape allows (the server's own default); Custom says it.
  const retentionBytes =
    size === "custom"
      ? mibToBytes(retentionMib)
      : Math.min(TOPIC_SIZES[size].retentionBytes, retentionLimitBytes(numbers.partitions, numbers.replication));
  const shape = { partitions: numbers.partitions, replication: numbers.replication, retentionBytes, minInsyncReplicas: null };
  const sized = topicSizeCheck(shape, retentionBytes === null ? 0 : footprintBytes(retentionBytes, shape.partitions, shape.replication), limits.data);
  const check = schemaCheck(schemaType, definition, name || "topic");
  const taken = name ? existing.data?.items.find((t) => t.name === name) : undefined;
  const started = Boolean(definition.trim() || displayName.trim() || taxonomy.domain || description.trim());
  useLeaveGuard(started && created === null, "the topic you were creating");
  useEffect(() => {
    if (created === null) return;
    s.setEnvironment(first);
    go(topicAddress(s.application, created));
  }, [created]);

  function missing(at: number): string | null {
    if (at === 0) {
      if (!definition.trim()) return "A schema — paste one, upload a file, or start from the blank template.";
      if (check.level === "error") return check.message;
      return null;
    }
    if (at === 1) {
      // `displayNameError` names its own field; the version's rule does not.
      const nameProblem = displayNameError(displayName);
      if (nameProblem) return nameProblem;
      if (versionError(version)) return `Version: ${versionError(version)}`;
      if (!taxonomy.domain) return "A domain. It is the first segment of the topic's name.";
      if (!name) return "A name — the display name needs at least one letter or digit.";
      if (existing.loading) return "Checking existing names…";
      if (existing.error) return "Reload the existing names before continuing.";
      if (taken)
        return taken.state === "deleted"
          ? `${name} was deleted; a name is not reused. Choose another version.`
          : `${name} already exists. Open it, or choose another version.`;
      for (const field of ["partitions", "replication", "retentionDays"] as const) {
        const { min, max } = TOPIC_LIMITS[field];
        const value = numbers[field];
        if (!Number.isInteger(value) || value < min || value > max) return `${field}: ${min}–${max}`;
      }
      if (retentionBytes === null) return "A retention size in MiB per partition.";
      if (limits.loading) return "Reading the cluster's free space…";
      const fallback = size === "custom" ? null : sizeFallbackReason(numbers, limits.data);
      if (fallback) return fallback;
      if (sized.problem) return sized.problem;
      const wiki = wikiLinkError(wikiLink);
      if (wiki) return wiki;
      return null;
    }
    return null;
  }
  const reachable = CREATE_STEPS.findIndex((_, at) => missing(at) !== null);
  const furthest = reachable === -1 ? CREATE_STEPS.length - 1 : reachable;
  const at = Math.min(step, furthest);
  const last = CREATE_STEPS.length - 1;
  const blocked = missing(at);

  return (
    <Panel title={`First stage · ${envLabel(first)}`} className="publish-flow kafka-create">
      <Stepper steps={[...CREATE_STEPS]} current={at} furthest={furthest} onSelect={setStep} />
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (blocked || w.busy) return;
          if (at !== last) return setStep(at + 1);
          void w.run(async () => {
            const response = await api.post<{ name: string }>("/api/kafka/topics", {
              applicationId: s.application,
              displayName: displayName.trim(),
              version,
              domain: taxonomy.domain,
              subdomain: taxonomy.subdomain || null,
              ...(size === "custom" ? { ...custom, retentionBytes } : { size }),
              schemaType,
              schemaDefinition: definition,
              compatibility: compatibility || null,
              description,
              wikiLink: wikiLink.trim() || null,
            });
            setCreated(response.name);
          });
        }}
      >
        <Notice kind="error">{w.error}</Notice>

        {at === 0 && (
          <div>
            <div>
              <div className="native-form-grid">
                <Field label="Type">
                  <select
                    value={schemaType}
                    onChange={(e) => {
                      const next = e.target.value as typeof schemaType;
                      // Untouched template → the new type's template; written text is the author's.
                      if (!definition.trim() || definition === BLANK_SCHEMAS[schemaType]) setDefinition(BLANK_SCHEMAS[next]);
                      setSchemaType(next);
                    }}
                  >
                    {SCHEMA_TYPES.map((t) => (
                      <option key={t.value} value={t.value}>{t.label}</option>
                    ))}
                  </select>
                </Field>
                <Field label="Compatibility" hint="Choose whether new schemas must support older messages, older readers, or both.">
                  <select value={compatibility} onChange={(e) => setCompatibility(e.target.value)}>
                    <option value="">(default)</option>
                    {TOPIC_COMPATIBILITIES.map((c) => (
                      <option key={c} value={c}>{c}</option>
                    ))}
                  </select>
                </Field>
              </div>
              <Field label="Upload a schema file">
                <input
                  type="file"
                  accept={schemaType === "protobuf" ? ".proto,.txt" : ".json,.avsc,.txt"}
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    if (file) void w.run(async () => setDefinition(prettySchema(schemaType, await file.text())));
                  }}
                />
              </Field>
              {/* The template and Clear beside the editor's label: they were a side card titled "Start
                  from scratch" holding two buttons and a sentence (ui-review D5). */}
              <div className="kafka-schema-head">
                <span className="lbl">Or paste the definition</span>
                <span className="native-actions">
                  <button type="button" className="btn sm" onClick={() => setDefinition(BLANK_SCHEMAS[schemaType])}>
                    Blank {schemaType.toUpperCase()} template
                  </button>
                  <button type="button" className="btn sm ghost" onClick={() => setDefinition("")} disabled={!definition}>
                    Clear
                  </button>
                  <SchemaCheckChip type={schemaType} text={definition} topic={name} />
                </span>
              </div>
              <CodeEditor
                aria-label="Schema definition"
                value={definition}
                extensions={languageFor(schemaType)}
                minHeight="320px"
                maxHeight="560px"
                onChange={setDefinition}
              />
            </div>

          </div>
        )}

        {at === 1 && (
          <>
            <div className="native-form-grid">
              <Field label="Display name" hint="What people call it. The topic's name is built from it.">
                <input required value={displayName} maxLength={80} placeholder="Order created" onChange={(e) => setDisplayName(e.target.value)} />
              </Field>
              <Field label="Version" hint="v1 for a new topic; a new version is a new topic beside the old one.">
                <input required value={version} maxLength={4} onChange={(e) => setVersion(e.target.value)} />
              </Field>
            </div>
            <DomainPicker domain={taxonomy.domain} subdomain={taxonomy.subdomain} onChange={setTaxonomy} />
            <Field label="Topic name" hint="domain _ sub-domain _ application _ name _ version. Fixed once created.">
              <code className="kafka-built-name">{name || "…"}</code>
            </Field>
            <div className="native-field">
              <span className="lbl">Size</span>
              <Segmented
                label="Size"
                value={size}
                onChange={setSize}
                options={[
                  ...(Object.keys(TOPIC_SIZES) as TopicSize[]).map((key) => {
                    const reason = sizeFallbackReason(TOPIC_SIZES[key], limits.data);
                    return {
                      value: key,
                      label: `${key} · ${TOPIC_SIZES[key].partitions} partitions`,
                      disabled: Boolean(reason),
                      ...(reason ? { reason } : {}),
                    };
                  }),
                  { value: "custom" as const, label: "Custom" },
                ]}
              />
            </div>
            <ReadNotice read={limits} />
            {limits.data?.capacityChecked && !limits.data.capacity && (
              <Notice kind="warn">
                {limits.data.capacityReason ?? "The cluster's free space cannot be read right now."} Only size S can be
                created until it can — at most {TOPIC_SIZE_RULES.fallback.partitions} partitions and replication{" "}
                {TOPIC_SIZE_RULES.fallback.replication}.
              </Notice>
            )}
            <div className="native-form-grid">
              {(["partitions", "replication", "retentionDays"] as const).map((field) => (
                <Field
                  key={field}
                  label={field === "retentionDays" ? "Retention (days)" : field === "replication" ? "Replication" : "Partitions"}
                  hint={
                    field === "partitions"
                      ? "Can only be increased later."
                      : field === "replication"
                        ? "Fixed once created."
                        : `${TOPIC_LIMITS.retentionDays.min}–${TOPIC_LIMITS.retentionDays.max} days.`
                  }
                >
                  <input
                    type="number"
                    min={TOPIC_LIMITS[field].min}
                    max={TOPIC_LIMITS[field].max}
                    disabled={size !== "custom"}
                    value={numbers[field]}
                    onChange={(e) => setCustom({ ...custom, [field]: Number(e.target.value) })}
                  />
                </Field>
              ))}
              <Field
                label="Retention size (MiB per partition)"
                hint={`${TOPIC_SIZE_RULES.minRetentionMib} MiB to ${mibLabel(sized.limit)} with this shape; segments are half of it.`}
              >
                <input
                  type="number"
                  min={TOPIC_SIZE_RULES.minRetentionMib}
                  step="any"
                  disabled={size !== "custom"}
                  value={size === "custom" ? retentionMib : retentionBytes === null ? "" : String(Math.floor((retentionBytes / MIB) * 10) / 10)}
                  onChange={(e) => setRetentionMib(e.target.value)}
                />
              </Field>
            </div>
            {sized.footprint !== null && (
              <p className="hint">
                Up to {mibLabel(sized.footprint)} on the cluster's disks: {mibLabel(retentionBytes ?? 0)} and one{" "}
                {mibLabel(sized.segment ?? 0)} segment per partition, on each of {numbers.replication} replicas.
                {limits.data?.capacity && ` ${mibLabel(limits.data.capacity.available)} free.`}
              </p>
            )}
            {/* Not a `Field`: the editor's toolbar is buttons, and a label around it clicks the first. */}
            <div className="native-field">
              <span className="lbl">Description</span>
              <MarkdownEditor value={description} onChange={setDescription} rows={5} ariaLabel="Description" />
            </div>
            <Field label="Wiki link" hint="Optional: the page a consumer opens for the rest of the story.">
              <input type="url" value={wikiLink} placeholder="https://wiki.example/…" onChange={(e) => setWikiLink(e.target.value)} />
            </Field>
          </>
        )}

        {at === 2 && (
          <div className="kv-list">
            <div className="kv"><span className="k">Name</span><span className="v mono">{name}</span></div>
            <div className="kv"><span className="k">Display name</span><span className="v">{displayName.trim()}</span></div>
            <div className="kv"><span className="k">Owner</span><span className="v">{s.applicationName(s.application)}</span></div>
            <div className="kv"><span className="k">Domain</span><span className="v">{domainOf({ domain: taxonomy.domain, subdomain: taxonomy.subdomain || null })}</span></div>
            <div className="kv"><span className="k">Stage</span><span className="v">{envLabel(first)}</span></div>
            <div className="kv"><span className="k">Size</span><span className="v">{numbers.partitions} partitions · {numbers.replication} replicas · {plural(numbers.retentionDays, "day")} retention</span></div>
            <div className="kv"><span className="k">Retention size</span><span className="v">{mibLabel(retentionBytes ?? 0)} per partition · segments of {mibLabel(sized.segment ?? 0)} · up to {mibLabel(sized.footprint ?? 0)} on disk</span></div>
            <div className="kv"><span className="k">Schema</span><span className="v">{schemaType.toUpperCase()} · {compatibility || "registry default"} · subject <span className="mono">{name}-value</span> v1</span></div>
            {wikiLink.trim() && <div className="kv"><span className="k">Wiki</span><span className="v">{wikiLink.trim()}</span></div>}
          </div>
        )}

        {blocked && <p className="muted">Still needed: {blocked}</p>}
        {check.level === "warn" && at === 0 && <p className="hint">{check.message}</p>}
        <div className="native-actions">
          {at > 0 ? (
            <button type="button" className="btn" onClick={() => setStep(at - 1)}>Back</button>
          ) : (
            <Link className="btn" to={`/${s.application}/kafka`}>Back to Topics</Link>
          )}
          {at < last ? (
            <button type="submit" className="btn primary" disabled={Boolean(blocked)}>
              Next: {CREATE_STEPS[at + 1]}
            </button>
          ) : (
            <button type="submit" className="btn primary" disabled={w.busy || Boolean(blocked)}>
              {w.busy ? "Creating…" : `Create in ${envLabel(first)}`}
            </button>
          )}
        </div>
      </form>
    </Panel>
  );
}

// ------------------------------------------------------------------------------ one topic

const TOPIC_TABS = ["schema", "subscriptions", "playground"] as const;
type TopicTab = (typeof TOPIC_TABS)[number];
const TOPIC_TAB_LABEL: Record<TopicTab, string> = {
  schema: "Schema & Properties",
  subscriptions: "Subscriptions",
  playground: "Playground",
};

export function KafkaTopic({
  name,
  tab: asked,
  session: s,
  tick,
}: {
  name: string;
  tab?: string;
  session: Session;
  tick: number;
}) {
  // The page loads what it shows (review 2026-12-11 §K12): this name's topic in each stage, the grants on
  // this one topic by its id — everybody's, not only the reader's — and the light list of versions the
  // navigation draws. Not the estate's schemas, nor its whole access list.
  const named = useAsync(() => api.get<{ items: TopicRow[] }>(`/api/kafka/topics?name=${encodeURIComponent(name)}`), [name, tick], name);
  const navigation = useAsync(() => api.get<{ items: TopicSummary[] }>("/api/kafka/topics?summary=1"), [tick]);
  const tab = TOPIC_TABS.includes(asked as TopicTab) ? asked as TopicTab : "schema";
  const setTab = (next: TopicTab) => {
    if (next !== tab) go(topicAddress(s.application, name, next));
  };
  const [dialog, setDialog] = useState<"stage" | "proxy" | "repair" | null>(null);
  const tabId = useId();
  const rows = (named.data?.items ?? []).filter((t) => t.state !== "deleted");
  const topic = rows.find((t) => t.environment === s.environment) ?? null;
  const access = useAsync(
    () => (topic ? api.get<{ items: GrantRow[] }>(`/api/kafka/access?topicId=${encodeURIComponent(topic.id)}`) : Promise.resolve({ items: [] as GrantRow[] })),
    [tick],
    topic?.id,
  );
  usePageTitle(topic?.displayName ?? rows[0]?.displayName ?? name);
  const reload = () => {
    named.reload();
    navigation.reload();
    access.reload();
  };

  if (!named.data) return <Unread read={named} rows={6} />;
  if (rows.length === 0)
    return (
      <Panel>
        <EmptyState
          title={`There is no topic called ${name}`}
          detail="It may have been deleted, or the address is incomplete."
          action={<Link className="btn primary" to={`/${s.application}/kafka`}>Back to Kafka Topics</Link>}
        />
      </Panel>
    );
  if (!topic) {
    const here = s.meta.kafkaChain.filter((environment) => rows.some((t) => t.environment === environment));
    const clustered = s.meta.kafkaChain.includes(s.environment);
    return (
      <Panel>
        <EmptyState
          title={clustered ? `Not in ${envLabel(s.environment)}` : `Kafka has no ${envLabel(s.environment)}`}
          // One sentence: the title says where it is not, the action where it is. Two sentences
          // repeated both (ui-review D4).
          detail={
            clustered
              ? "A topic reaches a stage by being staged from the one before it."
              : `Kafka's stages are ${s.meta.kafkaChain.map(envLabel).join(" and ")}.`
          }
          action={<button type="button" className="btn primary" onClick={() => s.setEnvironment(here.at(-1)!)}>Open in {envLabel(here.at(-1))}</button>}
        />
      </Panel>
    );
  }

  const present = new Set(rows.map((t) => t.environment));
  const stage = stageAction(topic, s.meta.kafkaChain, present);
  const all = navigation.data?.items ?? [];
  const siblings = [...new Set(all.filter((t) => t.family === topic.family && t.applicationId === topic.applicationId && t.state !== "deleted").map((t) => t.name))];
  // The API answers this topic's grants whole, for any reader, so nothing is filtered here.
  const grants = access.data?.items ?? [];

  return (
    <div className="api-workspace kafka-workspace">
      <div className="workspace-head">
        <div className="workspace-identity">
          <p className="workspace-summary">
            {s.application !== topic.applicationId && <>{topic.applicationName} · </>}
            <KafkaTopicBadge schemaType={topic.schemaType} /> · {domainOf(topic)}{" "}
            <StatusChip chip={topic.state === "ready" ? { label: "Published", tone: "live", title: `ready in ${envLabel(topic.environment)}` } : kafkaTopicChip(topic.state as "provisioning")} />
          </p>
          <div className="copy-row workspace-url">
            <code>{topic.name}</code>
            <CopyButton value={topic.name} what="the topic name" />
          </div>
        </div>
        <div className="native-actions">
          {siblings.length > 1 ? (
            <label className="workspace-version">
              <span className="lbl">Version</span>
              <select aria-label="Version" value={topic.name} onChange={(e) => go(topicAddress(s.application, e.target.value))}>
                {siblings.map((sibling) => (
                  <option key={sibling} value={sibling}>{all.find((t) => t.name === sibling)?.version ?? sibling}</option>
                ))}
              </select>
            </label>
          ) : null /* No "Ver v1" chip: the version ends the name above it (ui-review D7). */}
          {topic.wikiLink && (
            <a className="btn" href={topic.wikiLink} target="_blank" rel="noopener noreferrer">Open wiki ↗</a>
          )}
          {/* Once the API exists the control opens it: the topic is where the proxy is made, the API
              is where its traffic is read (kafka-rest-proxy, "The API is created from the topic's page"). */}
          {topic.canEdit && topic.schemaType === "json" &&
            (topic.apiPublished && topic.apiResourceId ? (
              <Link className="btn" to={resourceAddress({ id: topic.apiResourceId, kafkaTopic: topic.name }, topic.applicationId)} ariaLabel="Open this stage's HTTP proxy">
                <I.Globe size={16} /> HTTP Proxy exists
              </Link>
            ) : (
              <button type="button" className="btn" onClick={() => setDialog("proxy")}>
                <I.Globe size={16} /> Create HTTP Proxy
              </button>
            ))}
          {topic.canEdit && topic.apiPublished && topic.apiBlockers.some((reason) => /certificate/i.test(reason)) && (
            <button type="button" className="btn" onClick={() => setDialog("repair")}>Replace certificate</button>
          )}
          {topic.canEdit && topic.schemaType !== "json" && (
            <span className="hint">Only JSON topics support HTTP proxies.</span>
          )}
          {stage.next && topic.canEdit && (
            <span className="action">
              <button type="button" className="btn primary" disabled={Boolean(stage.reason)} title={stage.reason ?? undefined} onClick={() => setDialog("stage")}>
                Stage to {envLabel(stage.next)}
              </button>
              {stage.reason && <span className="action-reason">{stage.reason}</span>}
            </span>
          )}
        </div>
      </div>
      <ReadNotice read={access} />
      <ReadNotice read={navigation} />
      {topic.state === "deleting" && (
        <Notice kind="info">
          This topic was deleted, and the broker still has to confirm it. It stays here until the broker does.
        </Notice>
      )}
      {!topic.canEdit && topic.state !== "deleting" && (
        <Notice kind="info">
          {topic.applicationName} owns this topic. You can read everything here, ask for access on Subscriptions and try your grants in the Playground.
        </Notice>
      )}
      <WorkspaceTabs tabs={TOPIC_TABS} tab={tab} tabId={tabId} label="Topic panels"
        tabLabel={t => TOPIC_TAB_LABEL[t]} setTab={setTab} />
      <div role="tabpanel" className="workspace-panel" id={`${tabId}-panel`} aria-labelledby={`${tabId}-${tab}`} tabIndex={0}>
        {tab === "schema" && <SchemaTab key={topic.id} topic={topic} onSaved={reload} />}
        {tab !== "schema" && !access.data && !access.error && <Skeleton rows={3} />}
        {tab === "subscriptions" && access.data && (
          <SubscriptionsTab topic={topic} grants={grants} session={s} topics={rows} onChanged={reload} />
        )}
        {tab === "playground" && access.data && <KafkaPlayground
          key={JSON.stringify([s.user.id, s.application, topic.id, topic.environment])}
          topic={topic} grants={grants} session={s} />}
      </div>
      {dialog === "stage" && stage.next && (
        <StageDialog topic={topic} next={stage.next} session={s} close={() => setDialog(null)} onStaged={reload} />
      )}
      {(dialog === "proxy" || dialog === "repair") && (
        <NewHttpProxyDialog
          repair={dialog === "repair"}
          environment={topic.environment}
          topics={[{ ...topic, blockers: topic.apiBlockers }]}
          session={s}
          close={() => setDialog(null)}
          onCreated={reload}
        />
      )}
    </div>
  );
}

// ------------------------------------------------------------------------ schema & properties

function SchemaTab({ topic, onSaved }: { topic: TopicRow; onSaved: () => void }) {
  const [schemaNote, setSchemaNote] = useState<string | null>(null);
  return (
    <div className="split-cols kafka-schema-tab">
      <div>
        <SchemaCard key={topic.schemaVersion} topic={topic} onSaved={onSaved} note={schemaNote} setNote={setSchemaNote} />
        <DetailsCard topic={topic} onSaved={onSaved} />
      </div>
      <PropertiesCard topic={topic} onSaved={onSaved} />
    </div>
  );
}

function SchemaCard({ topic, onSaved, note, setNote }: {
  topic: TopicRow;
  onSaved: () => void;
  note: string | null;
  setNote: (note: string | null) => void;
}) {
  const stored = {
    type: topic.schemaType ?? "json",
    compatibility: topic.compatibility ?? "",
    definition: topic.schemaDefinition ?? "",
  };
  const [type, setType] = useState(stored.type);
  const [compatibility, setCompatibility] = useState(stored.compatibility);
  const [definition, setDefinition] = useState(stored.definition);
  const w = useAction();
  const dirty = type !== stored.type || compatibility !== stored.compatibility || definition !== stored.definition;
  useLeaveGuard(dirty, `the schema of ${topic.name} in ${envLabel(topic.environment)}`);
  const check = schemaCheck(type, definition, topic.name);
  const definitionChanged = type !== stored.type || definition !== stored.definition;
  const refusal =
    !topic.canEdit
      ? null
      : definitionChanged && check.level === "error"
        ? check.message
        : topic.apiPublished && type !== "json"
          ? "This topic has an HTTP API here, which needs a JSON schema. Retire the API first."
          : null;
  return (
    <Panel
      title="Schema"
      actions={<span className="chip">{topic.schemaVersion ? `Version ${topic.schemaVersion}` : "No version yet"}</span>}
    >
      <div className="native-form-grid">
        <Field label="Type">
          <select value={type} disabled={!topic.canEdit} onChange={(e) => setType(e.target.value)}>
            {SCHEMA_TYPES.map((t) => (
              <option key={t.value} value={t.value}>{t.label}</option>
            ))}
          </select>
        </Field>
        <Field label="Compatibility">
          <select value={compatibility} disabled={!topic.canEdit} onChange={(e) => setCompatibility(e.target.value)}>
            <option value="">(default)</option>
            {TOPIC_COMPATIBILITIES.map((c) => (
              <option key={c} value={c}>{c}</option>
            ))}
          </select>
        </Field>
      </div>
      <div className="kafka-schema-head">
        <span className="lbl">Definition</span>
        <SchemaCheckChip type={type} text={definition} topic={topic.name} />
      </div>
      <CodeEditor
        aria-label="Schema definition"
        value={definition}
        editable={topic.canEdit}
        extensions={languageFor(type)}
        minHeight="280px"
        maxHeight="560px"
        onChange={setDefinition}
      />
      {topic.apiPublished && definitionChanged && (
        <p className="hint">This topic has an HTTP API here; saving regenerates its definition, and the change reaches the gateways like any other.</p>
      )}
      {refusal && <p className="field-error">{refusal}</p>}
      <Notice kind="error">{w.error}</Notice>
      <Notice kind="ok">{!dirty && note}</Notice>
      {topic.canEdit && (
        <div className="native-actions">
          <button
            type="button"
            className="btn primary"
            disabled={w.busy || !dirty || Boolean(refusal)}
            onClick={() =>
              void w.run(async () => {
                const saved = await api.patch<{ schemaVersion: number; operation: unknown }>(`/api/kafka/topics/${topic.id}`, {
                  schemaType: type,
                  ...(definitionChanged ? { schemaDefinition: definition } : {}),
                  compatibility: compatibility || null,
                });
                setNote(
                  saved.operation
                    ? `Saved as version ${saved.schemaVersion}. The topic's HTTP API is being regenerated; Activity shows it reaching the gateways.`
                    : `Saved as version ${saved.schemaVersion}.`,
                );
                onSaved();
              })
            }
          >
            <I.Save /> Save
          </button>
          <span className="muted small">
            Saving registers a new schema version for subject <span className="mono">{topic.subject}</span>.
          </span>
        </div>
      )}
    </Panel>
  );
}

function PropertiesCard({ topic, onSaved }: { topic: TopicRow; onSaved: () => void }) {
  const stored = {
    partitions: topic.partitions,
    retentionDays: topic.retentionDays === null ? "" : String(topic.retentionDays),
    minInsync: topic.minInsyncReplicas === null ? "" : String(topic.minInsyncReplicas),
    retentionMib: topic.retentionBytes === null ? "" : String(Number((topic.retentionBytes / MIB).toFixed(3))),
  };
  const [partitions, setPartitions] = useState(stored.partitions);
  const [retentionDays, setRetentionDays] = useState(stored.retentionDays);
  const [minInsync, setMinInsync] = useState(stored.minInsync);
  const [retentionMib, setRetentionMib] = useState(stored.retentionMib);
  const w = useAction();
  const limits = useAsync(
    () => (topic.canEdit ? api.get<KafkaLimits>(`/api/kafka/limits?environment=${topic.environment}`) : Promise.resolve(null)),
    [topic.environment, topic.canEdit],
    `${topic.environment}:${topic.canEdit}`,
  );
  // By what it stands for and not by how it is written, or a size typed with more decimals than are shown
  // stayed an unsaved change after it was saved.
  const capChanged =
    retentionMib !== stored.retentionMib && (mibToBytes(retentionMib) ?? Number.NaN) !== topic.retentionBytes;
  const dirty =
    partitions !== stored.partitions || retentionDays !== stored.retentionDays || minInsync !== stored.minInsync || capChanged;
  useLeaveGuard(dirty, `the properties of ${topic.name} in ${envLabel(topic.environment)}`);
  // The cap the server will keep: the one typed, or — with more partitions sharing the budget — the
  // stored one shrunk to what the new count allows (kafka-workspace, "Topic size limits…").
  const retentionBytes = capChanged
    ? mibToBytes(retentionMib)
    : partitions === topic.partitions
      ? topic.retentionBytes
      : Math.min(topic.retentionBytes ?? Infinity, retentionLimitBytes(partitions, topic.replication));
  const before = topic.retentionBytes === null ? 0 : footprintBytes(topic.retentionBytes, topic.partitions, topic.replication);
  const sized = topicSizeCheck(
    { partitions, replication: topic.replication, retentionBytes, minInsyncReplicas: minInsync ? Number(minInsync) : null },
    (retentionBytes === null ? 0 : footprintBytes(retentionBytes, partitions, topic.replication)) - before,
    limits.data,
  );
  const problem =
    !Number.isInteger(partitions) || partitions < topic.partitions || partitions > TOPIC_LIMITS.partitions.max
      ? `Partitions: ${topic.partitions}–${TOPIC_LIMITS.partitions.max}. A partition cannot be taken away.`
      : retentionDays && (Number(retentionDays) < 1 || Number(retentionDays) > TOPIC_LIMITS.retentionDays.max || !Number.isInteger(Number(retentionDays)))
        ? `Retention: 1–${TOPIC_LIMITS.retentionDays.max} days, or empty for the broker's default.`
        : minInsync && (Number(minInsync) < 1 || !Number.isInteger(Number(minInsync)))
          ? `min.insync.replicas: 1–${minInsyncMax(topic.replication)} — or empty for the broker's default.`
          : capChanged && retentionBytes === null
            ? "Retention size: a number of MiB per partition."
            : dirty
              ? sized.problem
              : null;
  if (!topic.canEdit)
    return (
      <Panel title="Properties">
        <div className="kv-list">
          <div className="kv"><span className="k">Partitions</span><span className="v">{topic.partitions}</span></div>
          <div className="kv"><span className="k">Replication</span><span className="v">{topic.replication}</span></div>
          <div className="kv"><span className="k">Retention</span><span className="v">{topic.retentionDays === null ? "broker default" : plural(topic.retentionDays, "day")}</span></div>
          <div className="kv"><span className="k">min.insync.replicas</span><span className="v">{topic.minInsyncReplicas ?? "broker default"}</span></div>
          <div className="kv"><span className="k">Retention size</span><span className="v">{topic.retentionBytes === null ? "broker default" : `${mibLabel(topic.retentionBytes)} per partition · segments of ${mibLabel(topic.segmentBytes ?? 0)}`}</span></div>
          <div className="kv"><span className="k">Consumers</span><span className="v">{topic.consumers}</span></div>
        </div>
      </Panel>
    );
  return (
    <Panel title="Properties">
      <Field label="Partitions" hint="Can only be increased.">
        <input type="number" min={topic.partitions} max={TOPIC_LIMITS.partitions.max} value={partitions} onChange={(e) => setPartitions(Number(e.target.value))} />
      </Field>
      <Field label="Replication" hint="Fixed when the topic was created.">
        <input type="number" value={topic.replication} readOnly disabled />
      </Field>
      <Field label="Retention (days)" hint="Empty for the broker's default.">
        <input type="number" min={1} max={TOPIC_LIMITS.retentionDays.max} value={retentionDays} onChange={(e) => setRetentionDays(e.target.value)} />
      </Field>
      <Field label="min.insync.replicas" hint={`At most ${minInsyncMax(topic.replication)}, so one replica can be down. Empty for the broker's default.`}>
        <input type="number" min={1} max={minInsyncMax(topic.replication)} value={minInsync} onChange={(e) => setMinInsync(e.target.value)} />
      </Field>
      <Field
        label="Retention size (MiB per partition)"
        hint={`${TOPIC_SIZE_RULES.minRetentionMib} MiB to ${mibLabel(sized.limit)} with ${partitions} partitions; segments are half of it.`}
      >
        <input type="number" min={TOPIC_SIZE_RULES.minRetentionMib} step="any" value={retentionMib} placeholder="broker default" onChange={(e) => setRetentionMib(e.target.value)} />
      </Field>
      {dirty && sized.footprint !== null && (
        <p className="hint">
          Up to {mibLabel(sized.footprint)} on the cluster's disks
          {retentionBytes !== null && !capChanged && retentionBytes !== topic.retentionBytes && `, the cap shrinking to ${mibLabel(retentionBytes)} per partition`}.
          {limits.data?.capacity && ` ${mibLabel(limits.data.capacity.available)} free.`}
        </p>
      )}
      <ReadNotice read={limits} />
      {problem && <p className="field-error">{problem}</p>}
      <Notice kind="error">{w.error}</Notice>
      {/* Said, because the form looks the same after a save as before it. */}
      <Notice kind="ok">{dirty ? null : w.message}</Notice>
      <div className="native-actions">
        <button
          type="button"
          className="btn primary"
          disabled={w.busy || !dirty || Boolean(problem)}
          onClick={() =>
            void w.run(async () => {
              await api.patch(`/api/kafka/topics/${topic.id}`, {
                partitions,
                retentionDays: retentionDays ? Number(retentionDays) : null,
                minInsyncReplicas: minInsync ? Number(minInsync) : null,
                ...(capChanged ? { retentionBytes } : {}),
              });
              onSaved();
            }, "Saved.")
          }
        >
          <I.Save /> Save
        </button>
      </div>
    </Panel>
  );
}

function DetailsCard({ topic, onSaved }: { topic: TopicRow; onSaved: () => void }) {
  const [description, setDescription] = useState(topic.description ?? "");
  const [wikiLink, setWikiLink] = useState(topic.wikiLink ?? "");
  const w = useAction();
  const dirty = description !== (topic.description ?? "") || wikiLink !== (topic.wikiLink ?? "");
  useLeaveGuard(dirty, `the description of ${topic.name}`);
  const problem = wikiLinkError(wikiLink);
  if (!topic.canEdit)
    return (
      <Panel title="Details">
        {topic.description ? <DescriptionMarkdown source={topic.description} /> : <p className="muted">No description written.</p>}
        {topic.wikiLink && (
          <p>
            <a href={topic.wikiLink} target="_blank" rel="noopener noreferrer">{topic.wikiLink} ↗</a>
          </p>
        )}
      </Panel>
    );
  return (
    <Panel title="Details">
      <div className="native-field">
        <span className="lbl">Description</span>
        <MarkdownEditor value={description} onChange={setDescription} rows={6} ariaLabel="Description" />
      </div>
      <div className="native-field">
        <span className="lbl">Wiki link</span>
        <div className="copy-row">
          <input type="url" aria-label="Wiki link" value={wikiLink} placeholder="https://wiki.example/…" onChange={(e) => setWikiLink(e.target.value)} />
          {wikiLink && !problem && (
            <a className="btn sm" href={wikiLink} target="_blank" rel="noopener noreferrer">Open ↗</a>
          )}
        </div>
      </div>
      {problem && <p className="field-error">{problem}</p>}
      <Notice kind="error">{w.error}</Notice>
      {/* Said, because the form looks the same after a save as before it. */}
      <Notice kind="ok">{dirty ? null : w.message}</Notice>
      <div className="native-actions">
        <button
          type="button"
          className="btn primary"
          disabled={w.busy || !dirty || Boolean(problem)}
          onClick={() =>
            void w.run(async () => {
              await api.patch(`/api/kafka/topics/${topic.id}`, { description, wikiLink: wikiLink.trim() || null });
              onSaved();
            }, "Saved.")
          }
        >
          <I.Save /> Save
        </button>
      </div>
    </Panel>
  );
}

// ---------------------------------------------------------------------------- subscriptions

function SubscriptionsTab({
  topic,
  grants,
  topics,
  session: s,
  onChanged,
}: {
  topic: TopicRow;
  grants: GrantRow[];
  topics: TopicRow[];
  session: Session;
  onChanged: () => void;
}) {
  const [asking, setAsking] = useState(false);
  const [revoking, setRevoking] = useState<GrantRow | null>(null);
  const mine = grants.filter((g) => g.applicationId === s.application);
  const sections = grantSections(mine);
  const others = grantSections(grants.filter((g) => g.applicationId !== s.application));
  const count =
    sections.read.length +
    sections.write.length +
    companionRows(sections.other.filter(isCompanion)).length +
    sections.other.filter((g) => !isCompanion(g)).length;
  const owner = topic.canEdit && topic.applicationId === s.application;
  const connection = useAsync(
    () => api.get<{ bootstrap: string | null; variable: string; listeners: Array<{ authType: string; port: number; address: string | null }> }>(
      `/api/kafka/connection?environment=${encodeURIComponent(topic.environment)}`,
    ),
    [topic.environment],
    topic.environment,
  );

  const action = (g: GrantRow) =>
    ["pending", "activating", "active"].includes(g.state) ? (
      <button
        type="button"
        className="icon-btn danger"
        aria-label={g.state === "pending" ? `Cancel the request for ${g.principal ?? "this grant"}` : `Revoke ${g.operation.toUpperCase()} for ${g.principal ?? "this grant"}`}
        title={g.state === "pending" ? "Cancel the request" : "Revoke"}
        onClick={() => setRevoking(g)}
      >
        <I.Trash size={14} />
      </button>
    ) : null;
  const principalCell = (g: Pick<GrantRow, "principal">) =>
    g.principal ? <span className="mono small">{g.principal}</span> : <span className="muted small">granted before principals — no principal recorded</span>;

  return (
    <>
      <Panel
        title={`${plural(count, "subscription")} for ${s.applicationName(s.application)}`}
        hint={`Access in ${envLabel(topic.environment)}. Each operation is its own grant; a READ has its own consumer group.`}
        actions={
          // Disabled with the reason beside it, not a button that simply does nothing.
          <span className="action">
            <button type="button" className="btn sm primary" onClick={() => setAsking(true)} disabled={topic.state !== "ready"}>
              <I.Plus /> Subscribe to Topic
            </button>
            {topic.state !== "ready" && (
              <span className="action-reason">
                {topic.state === "deleting"
                  ? `The topic is being deleted in ${envLabel(topic.environment)}.`
                  : `The topic is not ready in ${envLabel(topic.environment)} yet.`}
              </span>
            )}
          </span>
        }
        flush
      >
        <GrantSections sections={sections} action={action} principalCell={principalCell} />
      </Panel>

      {/* Who else uses the topic, for everybody to see (kafka-workspace, "Other apps' subscriptions"):
          the owner can revoke them — a topic cannot be deleted while anybody holds it — and anyone
          else reads them. */}
      <Panel
        title="Other apps' subscriptions"
        hint={
          owner
            ? "Who else may read or write this topic here. A pending request is decided on Approvals."
            : "Read-only: only the topic's owner can revoke another application's access."
        }
        flush
      >
        <GrantSections
          sections={others}
          withApp={(g) => g.applicationName ?? s.applicationName(g.applicationId)}
          action={(g) =>
            !owner ? null : g.state === "pending" ? <Link className="btn sm" to={`/${s.application}/approvals`}>Review</Link> : action(g)
          }
          principalCell={principalCell}
          empty={`Nobody else holds access to this topic in ${envLabel(topic.environment)}.`}
        />
      </Panel>
      <Panel title="Connection" hint={`Where a client connects to ${envLabel(topic.environment)}'s cluster.`}>
        <ReadNotice read={connection} />
        {connection.data && (
          <div className="kv-list">
            {connection.data.listeners.map((listener) => (
              <div className="kv" key={listener.authType}>
                <span className="k">{AUTH_LABEL[listener.authType]} bootstrap</span>
                <span className="v">
                  {listener.address ? (
                    <span className="copy-row"><code>{listener.address}</code><CopyButton value={listener.address} what={`the ${AUTH_LABEL[listener.authType]} bootstrap address`} /></span>
                  ) : (
                    // The variable is for whoever can set it; a member is told who to ask. An
                    // administrator was told to ask an administrator (ui-review M, Kafka Topic).
                    <span className="muted">
                      not configured yet (port {listener.port}) —{" "}
                      {s.user.isAdmin ? <>set <code>{connection.data!.variable}</code> on the control plane</> : "ask a platform administrator for the address"}
                    </span>
                  )}
                </span>
              </div>
            ))}
          </div>
        )}
      </Panel>

      {asking && <SubscribeDialog session={s} topics={topics} preset={topic} close={() => setAsking(false)} onDone={onChanged} />}
      {revoking && (
        <RevokeDialog grant={revoking} topic={topic} session={s} close={() => setRevoking(null)} onDone={() => { setRevoking(null); onChanged(); }} />
      )}
    </>
  );
}

/**
 * The three sections of a grant list (kafka-workspace, "The Subscriptions tab"): READ with its
 * consumer group, WRITE, and the DESCRIBE / DELETE companions folded per principal with no state
 * and no action of their own. `withApp` adds the application column for other apps' grants.
 */
function GrantSections({
  sections,
  action,
  principalCell,
  withApp,
  empty,
}: {
  sections: ReturnType<typeof grantSections>;
  action: (g: GrantRow) => ReactNode;
  principalCell: (g: Pick<GrantRow, "principal">) => ReactNode;
  withApp?: (g: Pick<GrantRow, "applicationId" | "applicationName">) => string;
  empty?: string;
}) {
  // Companions fold per principal with no state or action; a DESCRIBE or DELETE asked for on its own is
  // a grant of its own, listed with its state and revoked like any other (review 2026-12-11 §K2).
  const companions = companionRows(sections.other.filter(isCompanion));
  const standalone = sections.other.filter((g) => !isCompanion(g));
  if (empty && sections.read.length + sections.write.length + companions.length + standalone.length === 0)
    return <p className="muted kafka-grant-none">{empty}</p>;
  // A companion has no state and no action of its own, so a table of nothing else drew two empty columns.
  const stated = standalone.length > 0;
  const app = (g: Pick<GrantRow, "applicationId" | "applicationName">) => (withApp ? <td>{withApp(g)}</td> : null);
  const appHead = withApp ? <th>Application</th> : null;
  return (
    <>
      <h3 className="kafka-grant-head">Read</h3>
      {sections.read.length ? (
        <table className="tbl">
          <thead><tr>{appHead}<th>Principal</th><th>Group ID</th><th>Auth</th><th>State</th><th /></tr></thead>
          <tbody>
            {sections.read.map((g) => (
              <tr key={g.id}>
                {app(g)}
                <td>{principalCell(g)}</td>
                <td>
                  {g.groupId ? (
                    <span className="copy-row"><code>{g.groupId}</code><CopyButton value={g.groupId} what="the consumer group" /></span>
                  ) : "—"}
                </td>
                <td>{AUTH_LABEL[g.authType ?? ""] ?? "—"}</td>
                <td><StatusChip chip={kafkaGrantChip(g.state as "active")} /></td>
                <td className="row-end">{action(g)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <p className="muted kafka-grant-none">No READ grants here.</p>
      )}
      <h3 className="kafka-grant-head">Write</h3>
      {sections.write.length ? (
        <table className="tbl">
          <thead><tr>{appHead}<th>Principal</th><th>Auth</th><th>State</th><th /></tr></thead>
          <tbody>
            {sections.write.map((g) => (
              <tr key={g.id}>
                {app(g)}
                <td>{principalCell(g)}</td>
                <td>{AUTH_LABEL[g.authType ?? ""] ?? "—"}</td>
                <td><StatusChip chip={kafkaGrantChip(g.state as "active")} /></td>
                <td className="row-end">{action(g)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <p className="muted kafka-grant-none">No WRITE grants here.</p>
      )}
      <h3 className="kafka-grant-head">Delete / Describe</h3>
      {companions.length || standalone.length ? (
        <table className="tbl">
          <thead><tr>{appHead}<th>Principal</th><th>Auth</th><th>Permissions</th>{stated && <><th>State</th><th /></>}</tr></thead>
          <tbody>
            {companions.map((row) => (
              <tr key={row.key}>
                {app(row)}
                <td>{principalCell(row)}</td>
                <td>{AUTH_LABEL[row.authType ?? ""] ?? "—"}</td>
                <td>{row.operations.map((op) => <span key={op} className="chip">{op.toUpperCase()}</span>)}</td>
                {stated && <><td /><td /></>}
              </tr>
            ))}
            {standalone.map((g) => (
              <tr key={g.id}>
                {app(g)}
                <td>{principalCell(g)}</td>
                <td>{AUTH_LABEL[g.authType ?? ""] ?? "—"}</td>
                <td><span className="chip">{g.operation.toUpperCase()}</span></td>
                <td><StatusChip chip={kafkaGrantChip(g.state as "active")} /></td>
                <td className="row-end">{action(g)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <p className="muted kafka-grant-none">No Delete / Describe grants — they come with Read and Write and go with the last of them.</p>
      )}
    </>
  );
}

function RevokeDialog({
  grant,
  topic,
  session: s,
  close,
  onDone,
}: {
  grant: GrantRow;
  topic: TopicRow;
  session: Session;
  close: () => void;
  onDone: () => void;
}) {
  const w = useAction();
  const pending = grant.state === "pending";
  const whose = grant.applicationId === s.application ? s.applicationName(s.application) : grant.applicationName ?? s.applicationName(grant.applicationId);
  return (
    <Modal title={pending ? "Cancel this request" : `Revoke ${grant.operation.toUpperCase()}`} close={close}>
      <DangerZone
        open
        what={pending ? "Cancel the request" : "Revoke access"}
        name={topic.name}
        consequence={
          pending
            ? "The whole request is withdrawn — every operation asked for with it — before the owner decides."
            : `${whose} loses ${grant.operation.toUpperCase()} for ${grant.principal ?? "this grant"} in ${envLabel(topic.environment)}. The other operations stay, except DESCRIBE, which goes with the last READ or WRITE, and DELETE, which goes with the last WRITE. Revoked access cannot be restored; asking again is a new request.`
        }
        permission={ALLOWED}
        busy={w.busy}
        error={w.error}
        onConfirm={() =>
          void w.run(async () => {
            await api.del(`/api/kafka/access/${grant.id}`);
            onDone();
          })
        }
      />
    </Modal>
  );
}

// ------------------------------------------------------------------------ stage and proxy

function StageDialog({
  topic,
  next,
  session: s,
  close,
  onStaged,
}: {
  topic: TopicRow;
  next: string;
  session: Session;
  close: () => void;
  onStaged: () => void;
}) {
  const w = useAction();
  const [done, setDone] = useState(false);
  return (
    <Modal title={`Stage ${topic.name} to ${envLabel(next)}`} close={close}>
      {done ? (
        <>
          <p>
            <StatusChip chip={kafkaTopicChip("provisioning")} /> The broker is creating it in {envLabel(next)}. Access there is asked
            for separately — grants do not travel.
          </p>
          <div className="native-actions">
            <button type="button" className="btn" onClick={close}>Stay in {envLabel(topic.environment)}</button>
            <button type="button" className="btn primary" onClick={() => { close(); s.setEnvironment(next); }}>Open in {envLabel(next)}</button>
          </div>
        </>
      ) : (
        <>
          <p>
            Creates <span className="mono">{topic.name}</span> in {envLabel(next)} with the same {topic.partitions} partitions,
            replication {topic.replication}, {topic.retentionDays === null ? "the broker's retention" : `${topic.retentionDays} day${topic.retentionDays === 1 ? "'s" : "s'"} retention`},
            description and schema ({topic.schemaType?.toUpperCase() ?? "none"}
            {topic.schemaVersion ? ", as version 1 there" : ""}).
          </p>
          <p className="muted small">
            Not carried: grants — each stage's access is asked for and approved on its own — and the HTTP proxy's certificate, which
            belongs to one stage.
          </p>
          <Notice kind="error">{w.error}</Notice>
          <div className="native-actions">
            <button type="button" className="btn" onClick={close}>Cancel</button>
            <button
              type="button"
              className="btn primary"
              disabled={w.busy}
              onClick={() =>
                void w.run(async () => {
                  await api.post(`/api/kafka/topics/${topic.id}/stage`);
                  setDone(true);
                  onStaged();
                })
              }
            >
              Stage to {envLabel(next)}
            </button>
          </div>
        </>
      )}
    </Modal>
  );
}

/** What the New HTTP Proxy dialog needs of a topic — the topic page's row and the REST Proxy screen's both have it. */
export interface ProxyCandidate {
  id: string;
  name: string;
  environment: string;
  applicationId: string;
  applicationName: string;
  certificateId: string | null;
  /** `topicApiBlockers`, as the control plane said them. */
  blockers: string[];
}

/**
 * New HTTP Proxy (kafka-rest-proxy, "The API is created from the topic's page"): an API generated
 * from a JSON topic's schema, in the topic's stage, produced to through the shared Kafka proxy.
 *
 * The predecessor's dialog, which names the topic and nothing else. Opened from a topic it names
 * that topic; opened from Kafka REST Proxy it offers the application's topics that can still have
 * one. The one thing it may also ask is the client certificate, and only when the topic has none
 * that is still usable — the proxy presents it to the shared proxy, and it is saved on the topic.
 */
export function NewHttpProxyDialog({
  repair = false,
  environment,
  topics,
  session: s,
  close,
  onCreated,
}: {
  environment: string;
  repair?: boolean;
  topics: ProxyCandidate[];
  session: Session;
  close: () => void;
  onCreated: (created: ProxyCandidate) => void;
}) {
  const [topicId, setTopicId] = useState(topics.length === 1 ? topics[0]!.id : "");
  const topic = topics.find((t) => t.id === topicId) ?? null;
  const needsCertificate = repair || Boolean(topic?.blockers.some((b) => /certificate/i.test(b)));
  const certificates = useAsync(
    () =>
      needsCertificate
        ? api.get<{ items: Array<{ id: string; name: string; applicationId: string; expired: boolean }> }>(
            `/api/certificates?environment=${encodeURIComponent(environment)}`,
          )
        : Promise.resolve({ items: [] }),
    [environment, needsCertificate],
    `${environment}:${needsCertificate}`,
  );
  const usable = (certificates.data?.items ?? []).filter((c) => c.applicationId === topic?.applicationId && !c.expired);
  const [certificateId, setCertificateId] = useState("");
  const w = useAction();
  // What still stands in the way once the certificate chosen here is counted.
  const blockers = (topic?.blockers ?? []).filter((b) => !(needsCertificate && certificateId && /certificate/i.test(b)));
  const ENV = envLabel(environment);
  const last = s.meta.kafkaChain.at(-1);
  return (
    <Modal title={repair ? "Replace certificate" : "New HTTP Proxy"} close={close}>
      {repair ? (
        <p>Saving updates this topic’s HTTP proxy in {ENV}. Follow deployment in Activity.</p>
      ) : <p>
        Creates an HTTP API on <strong>{ENV}</strong> that produces JSON messages to a Kafka topic — consumers can POST JSON
        instead of speaking the Kafka protocol. Only JSON topics can be proxied.
        {last && last !== environment && ` For ${envLabel(last)}, open the topic on ${envLabel(last)} and create its proxy there.`}
      </p>}
      {topics.length === 1 ? (
        <Field label="Topic">
          <div className="readonly-value mono">{topics[0]!.name}</div>
        </Field>
      ) : (
        <Field label="Topic" hint={`${s.applicationName(s.application)}'s JSON topics in ${ENV} that have no HTTP proxy yet.`}>
          <select value={topicId} onChange={(e) => setTopicId(e.target.value)}>
            <option value="">— Select a topic —</option>
            {topics.map((t) => (
              <option key={t.id} value={t.id}>{t.name}</option>
            ))}
          </select>
        </Field>
      )}
      {needsCertificate && (
        <>
          <Field label="Client certificate" hint={`The proxy presents it to the shared Kafka proxy — one of ${topic?.applicationName}'s in ${ENV}. It is saved on the topic.`}>
            <select value={certificateId} onChange={(e) => setCertificateId(e.target.value)}>
              <option value="">— Select a certificate —</option>
              {usable.map((c) => (
                <option key={c.id} value={c.id}>{c.name}</option>
              ))}
            </select>
          </Field>
          <Notice kind="warn">{certificates.error && `Certificates could not be read: ${certificates.error}`}</Notice>
          {certificates.data && usable.length === 0 && (
            <p className="hint">
              No certificate in {ENV} yet. <Link to={`/${topic?.applicationId ?? s.application}/credentials`}>Add one on Credentials</Link>
            </p>
          )}
        </>
      )}
      {blockers.length > 0 && (
        <ul className="plain">
          {blockers.map((b) => <li key={b} className="muted small">{b}</li>)}
        </ul>
      )}
      <Notice kind="error">{w.error}</Notice>
      <div className="native-actions">
        <button type="button" className="btn" onClick={close}>Cancel</button>
        <button
          type="button"
          className="btn primary"
          disabled={w.busy || !topic || blockers.length > 0 || (needsCertificate && !usable.some(c => c.id === certificateId))}
          onClick={() =>
            void w.run(async () => {
              if (needsCertificate && certificateId) await api.patch(`/api/kafka/topics/${topic!.id}`, { certificateId });
              if (!repair) await command(`/api/kafka/topics/${topic!.id}/proxy`, {});
              onCreated(topic!);
              close();
            })
          }
        >
          {repair ? "Save certificate" : "Create HTTP Proxy"}
        </button>
      </div>
    </Modal>
  );
}
