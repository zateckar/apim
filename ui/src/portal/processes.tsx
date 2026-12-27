import {useInventoryPage} from "./InventoryPages";
import { useState } from "react";
import * as I from "./icons";
import type { Session } from "../App";
import { api, type IntegrationEventView, type OperationView, type Subscription } from "../api";
import {
  ReadNotice,
  Unread,
  DangerZone,
  TextField,
  EmptyState,
  Field,
  Link,
  Modal,
  Notice,
  Panel,
  OperationList,
  PageActions,
  Segmented,
  StatusChip,
  Skeleton,
  envLabel,
  go,
  useAction,
  useAsync,
  RefreshButton,
} from "../components";
import { ALLOWED } from "../lib/capabilities";
import { formatDateTime } from "../lib/datetime";
import { subscribeHref } from "../lib/subscribe";
import { resourceAddress } from "../lib/routes";
import {
  integrationEventChip,
  kafkaGrantChip,
  operationChip,
  topicApiChip,
  subscriptionChip,
} from "../lib/status";
import { SubscriptionKeys } from "../views/SubscriptionKeys";
import { PemFields } from "../views/CredentialsView";
import { command } from "./client";
import { KindBadge } from "./components/KindBadge";
import { VersionEnvPicker } from "./components/VersionEnvPicker";
import { NewHttpProxyDialog } from "./kafka";
import { PLATFORM_APPLICATION_ID } from "../../../shared/kafka-proxy";
import type { OperationState } from "../../../shared/types";

export function Activity({ items, loading = false, onChanged }: { items: OperationView[] | null; loading?: boolean; onChanged?: () => void }) {
  const [scope, setScope] = useState<"all" | "active">("all");
  // The shell owns the error and retry. Filter counts need a successful inventory too.
  if (!items) return loading ? <Skeleton rows={4} /> : null;
  // The same definition as the topbar's count (portal-shell-navigation, "Activity is opened").
  const active = items.filter(item => !["complete", "superseded"].includes(item.state));
  // No title of its own: the page head already says "Activity", and a panel head reading "Changes
  // and deployment progress" above a filter reading "All changes" said it twice more.
  return <Panel className="activity-page" actions={
    <Segmented
      label="Activity filter"
      value={scope}
      onChange={setScope}
      options={[
        { value: "all", label: `All changes · ${items.length}` },
        { value: "active", label: `In progress · ${active.length}` },
      ]}
    />
  }>
    {scope === "active" && active.length === 0
      ? <EmptyState title="No changes in progress" detail="Every change has reached the gateways." action={<button className="btn sm" onClick={() => setScope("all")}>Show all changes</button>} />
      : <OperationList items={scope === "active" ? active : items} onChanged={onChanged} />}
  </Panel>;
}

/**
 * Whether the signed-in person is on the *consumer* side of this subscription.
 *
 * Only that side has keys. The publisher can see the row and can end the relationship; they cannot
 * read or replace the consumer's credentials, because a rotation of somebody else's key is an
 * outage at a moment of your choosing. The server enforces this — `/reveal` and `/rotate` both
 * check the consuming application — and this is only what stops the button being offered.
 */
function mine(s: Session, row: { applicationId: string }): boolean {
  return s.user.isAdmin || s.user.applications.includes(row.applicationId);
}

export function Subscriptions({
  session: s,
  tick,
  resourceId,
}: {
  session: Session;
  tick: number;
  resourceId?: string;
}) {
  const w = useAction();
  const [keyId, setKeyId] = useState<string | null>(null),
    [withdraw, setWithdraw] = useState<Subscription | null>(null),
    // The predecessor's search ("API or subscription id…") and state filter. The environment is the
    // shell's own switcher here, so it is not asked a second time.
    [search, setSearch] = useState(""),
    [stateFilter, setStateFilter] = useState("");
  const scope = {
    environment: s.environment,
    ...(resourceId ? { resource: resourceId } : { application: s.application }),
    q: search.trim(),
    state: stateFilter,
    counts: "1",
  };
  const page = useInventoryPage(JSON.stringify(scope));
  const query = new URLSearchParams({ ...scope, ...page.query }).toString();
  const data = useAsync(
    async () => ({
      query,
      ...(await api.get<{
        items: Subscription[];
        total: number;
        matched: number;
        nextCursor: string | null;
        states: Parameters<typeof subscriptionChip>[0][];
      }>("/api/subscriptions?" + query)),
    }),
    [tick, query],
    JSON.stringify([s.application, s.environment, resourceId]),
  );
  const rows = data.data?.items ?? [];
  const { total = 0, matched = 0, states = [] } = data.data ?? {};
  function subscribeAgain(r: { productId: string; environment: string;firstMemberId?:string }) {
    const member = resourceId ?? r.firstMemberId;
    return member ? subscribeHref(member, { product: r.productId, environment: r.environment }) : "/catalog";
  }
  const keyRow = rows.find((r) => r.id === keyId);
  if (!data.data) return <Unread read={data} rows={4} />;
  // The scope keeps the last list while the next one loads, so the search box is not taken away under
  // the reader's hands. When the next one fails, those rows answer an earlier filter and are not shown.
  const unanswered = Boolean(data.error) && data.data.query !== query;
  return (
    // The heading says how many and where, not "Subscriptions" again under an `<h1>Subscriptions`.
    // Where matters more here than anywhere else in the portal: a subscription is to a product in
    // one environment and its keys work only there, so a list that did not name the environment
    // was the empty state's own warning going unheeded by the populated case.
    <Panel
      className="subscription-list"
      title={
        unanswered || matched === total
          ? `${total} in ${envLabel(s.environment)}`
          : `${matched} of ${total} in ${envLabel(s.environment)}`
      }
      // Only when there is a list to head. An empty list is an `EmptyState`, and an empty state
      // carries the action by the house rule — so offering it here as well put two controls doing
      // one thing on the same screen, one of them three centimetres above the other.
      actions={
        total === 0 ? undefined : resourceId ? (
          // On an API's own workspace the question is never "which API" — it is already open — so
          // the answer to "how do I get a key for this" should not be a trip to the catalogue and
          // a search for the thing you are looking at. Owning an API is not the same as being one
          // of its callers, so a publisher testing their own route needs this too `[P1-10]`.
          //
          // Named for what is created, not for what it is against: a subscription is held against
          // a product, and "Subscribe to this API" said the one thing the whole model denies. A link
          // to the wizard, the one subscribe flow, opened on this environment.
          <Link className="btn primary" to={subscribeHref(resourceId, { environment: s.environment })}>
            <I.Key /> New subscription
          </Link>
        ) : (
          <Link className="btn" to="/catalog"><I.Search /> Find a product</Link>
        )
      }
    >
      <ReadNotice read={unanswered ? { ...data, data: null } : data} />
      {!resourceId && total > 0 && (
        <>
          {/* The predecessor's "How to use your subscription key", for the consumer this screen is
              for. The header is the API's own subscription-key unit, `X-Api-Key` unless its owner
              chose another, so the exact call is the catalog listing's to show. */}
          <details className="subscription-key-help">
            <summary>How to use your subscription key</summary>
            <p className="muted small">
              Send the subscription's primary key with every call, in the header the API asks for —{" "}
              <code>X-Api-Key</code> unless its owner chose another. The API's page in the Catalog shows
              its exact call. Keys work only in {envLabel(s.environment)}. To replace one, rotate the
              key your callers are not using, move them onto it, then rotate the other.
            </p>
            <pre className="pre">{`curl https://<gateway-host>/<api-base-path>/... \\\n  -H "X-Api-Key: $SUBSCRIPTION_KEY"`}</pre>
          </details>
          <div className="page-toolbar subscription-filters">
            <div className="catalog-search">
              <span aria-hidden="true"><I.Search /></span>
              <input
                type="search"
                aria-label="Search subscriptions"
                placeholder="Product, subscription id or purpose…"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
              />
            </div>
            <select aria-label="Subscription state" value={stateFilter} onChange={(event) => setStateFilter(event.target.value)}>
              <option value="">Any state</option>
              {states.map((state) => (
                <option key={state} value={state}>{subscriptionChip(state).label}</option>
              ))}
            </select>
          </div>
        </>
      )}
      {unanswered ? null : rows.length === 0 && total > 0 ? (
        <EmptyState
          title="No subscription matches"
          detail="Nothing in this list matches the search and state chosen."
          action={
            <button className="btn sm" onClick={() => { setSearch(""); setStateFilter(""); }}>
              Clear filters
            </button>
          }
        />
      ) : rows.length ? (
        /* One line per subscription, not a card each. A subscription is four short facts — which
           product, whose, what state, what for — and the list was giving each of them a line of
           its own at sixteen pixels, so three subscriptions filled a screen and the API workspace's
           own tab was mostly white space with two buttons in the corner (the estate's own
           screenshot). The facts are unchanged; they read across rather than down. */
        rows.map((r) => (
          <div className="native-row subscription-row" key={r.id}>
            <div>
              <div className="subscription-head">
                {/* The subscription's own screen — its keys, its history, the product behind it —
                    was reachable from the publisher's Products screen and from nowhere on the
                    consumer's own list. */}
                <Link to={`/subscriptions/${r.id}`}>
                  <strong>{r.productName ?? r.productId}</strong>
                </Link>
                <StatusChip chip={subscriptionChip(r.state, r.suspended)} />
                {/* Whose, only where it can be somebody else's. The Subscriptions screen lists the
                    selected application's own, so the name there was the picker's, repeated. */}
                {resourceId && <span className="muted small">{s.applicationName(r.applicationId)}</span>}
              </div>
              {/* The purpose is the one field of arbitrary length, so it is the one that is
                  clipped — with the whole of it on hover and in the row's own screen. */}
              <small className="subscription-purpose" title={r.purpose ?? undefined}>
                {r.purpose}
              </small>
              {/* What a row with no action is waiting on is its status chip's to say; a sentence
                  under it said the same thing again (ui-review D4). */}
            </div>
            <div className="native-actions">
              {["revoked", "rejected", "cancelled"].includes(r.state) &&
                mine(s, r) && (
                  // A link, because it goes somewhere: a button that navigated could not be opened
                  // in a new tab, and read to a screen reader as an action on this row.
                  <Link className="btn sm" to={subscribeAgain(r)}>
                    Subscribe again
                  </Link>
                )}
              {r.state === "active" && mine(s, r) && (
                <button className="btn sm" onClick={() => setKeyId(r.id)}>
                  <I.Key /> Keys
                </button>
              )}
              {["pending", "active", "activating"].includes(r.state) && (
                <button
                  className="btn sm"
                  disabled={w.busy}
                  onClick={() => setWithdraw(r)}
                >
                  {r.state === "pending" ? "Cancel request" : "Revoke"}
                </button>
              )}
            </div>
          </div>
        ))
      ) : (
        <EmptyState
          title={`No subscriptions in ${envLabel(s.environment)}`}
          // The rule is the same in every stage, so it is stated without naming one — the title
          // already says which stage is empty, and "DEV" in the sentence read as nonsense in DEV.
          detail="A subscription is to a product in one environment, and its keys work only there."
          action={
            resourceId ? (
              <Link className="btn primary sm" to={subscribeHref(resourceId, { environment: s.environment })}>
                New subscription
              </Link>
            ) : (
              <Link className="btn sm" to="/catalog">
                Find a product to subscribe to
              </Link>
            )
          }
        />
      )}
      {keyRow && (
        // The same panel the subscription's own screen shows. It used to be a second, smaller
        // implementation: it revealed both keys the moment you opened it, showed neither one's age,
        // and could rotate only the secondary — so the primary, the key everyone was actually
        // issued on day one, could not be replaced from the screen most people open.
        //
        // The row is looked up by id rather than held, so a rotation's reload refreshes the ages
        // under the reader without remounting the panel and throwing away the key it just minted.
        <Modal title={`Keys for ${keyRow.productName ?? keyRow.productId} in ${envLabel(keyRow.environment)}`} close={() => setKeyId(null)}>
          <SubscriptionKeys subscription={keyRow} onChanged={data.reload} />
        </Modal>
      )}
      {withdraw && (
        // A request nobody has decided yet is not access being taken away, and the dialog said it
        // was — of a subscription whose keys had never worked. The words follow the state
        // (api-subscription-management, "A request is withdrawn before it is decided"). The error is
        // the confirmation's own, drawn once inside it rather than again above it.
        <Modal
          title={withdraw.state === "pending" ? "Cancel this request" : "Revoke access"}
          close={() => setWithdraw(null)}
        >
          <DangerZone
            open
            what={withdraw.state === "pending" ? "Cancel this request" : "Revoke subscription"}
            name={withdraw.productName ?? withdraw.productId}
            consequence={
              withdraw.state === "pending"
                ? `${s.applicationName(withdraw.applicationId)}'s request is withdrawn before the publisher decides. Asking again means a new request.`
                : `${s.applicationName(withdraw.applicationId)}'s keys stop working once the gateways apply the change. A revoked subscription cannot be restored.`
            }
            // The row's own capabilities, as the subscription's screen reads them: an always-on
            // button here met a 403 from the server where that screen explained in advance.
            permission={
              (withdraw.capabilities ?? ["delete"]).includes("delete")
                ? ALLOWED
                : { enabled: false, reason: "Only the application holding the keys, or the publisher of the product, can end this." }
            }
            busy={w.busy}
            error={w.error}
            onConfirm={() =>
              w.run(async () => {
                await api.del(`/api/subscriptions/${withdraw.id}`);
                setWithdraw(null);
                data.reload();
              })
            }
          />
        </Modal>
      )}
      {!unanswered && page.controls(matched, data.data.nextCursor)}
    </Panel>
  );
}

// ------------------------------------------------------------------------------------ Approvals

/** A SkoNET request whose decision is still open — the outbox event *and* the access row agree. */
/** An integration event whose access request is still there to decide on. */
type ApprovalEvent = IntegrationEventView & { approval: NonNullable<IntegrationEventView["approval"]> };

export function awaitingDecision(event: { state: string; approval: { state: string } }): boolean {
  return event.state === "awaiting-decision" && event.approval.state === "pending";
}

/**
 * The environment filter's options, each with how many requests it holds.
 *
 * Approvals is not environment-scoped any more (routes.ts): a request waiting in PROD was invisible
 * to a publisher whose switcher was on DEV. So the environment is the reader's filter on this
 * screen rather than the shell's, and every option says how many requests it would show — a filter
 * that hides part of a queue has to say how much it is hiding.
 */
export function approvalFilterOptions(
  rows: Array<{ approval: { environment: string } }>,
  chain: string[],
): Array<{ value: string; label: string }> {
  return [
    { value: "all", label: `All · ${rows.length}` },
    ...chain.map((environment) => ({
      value: environment,
      label: `${envLabel(environment)} · ${rows.filter((row) => row.approval.environment === environment).length}`,
    })),
  ];
}

export function Approvals({
  session: s,
  tick,
}: {
  session: Session;
  tick: number;
}) {
  const data = useAsync(
      () =>
        api.get<{ items: IntegrationEventView[] }>(
          `/api/integration-events?integration=skonet&applicationId=${encodeURIComponent(s.application)}`,
        ),
      [s.application, tick],
      s.application,
    ),
    w = useAction();
  const [environment, setEnvironment] = useState("all");
  const [selected, setSelected] = useState<ApprovalEvent | null>(null),
    [reason, setReason] = useState("");
  // An event whose access row has gone (`approval: null`) has nothing to decide and nothing to name.
  const all = data.data?.items.filter((e): e is ApprovalEvent => e.integration === "skonet" && e.approval !== null) ?? [];
  const shown = environment === "all" ? all : all.filter((e) => e.approval.environment === environment);
  const awaiting = shown.filter(awaitingDecision);
  const decided = shown.filter((e) => !awaitingDecision(e));
  if (!data.data) return <Unread read={data} rows={4} />;
  const row = (e: ApprovalEvent) => {
    const open = awaitingDecision(e);
    return (
      <div className={open ? "native-row is-awaiting" : "native-row"} key={e.id}>
        <div>
          <div className="approval-head">
            <strong>{e.approval.name}</strong>
            <span className="chip">{e.kind === "kafka.request" ? "Kafka topic" : "Product"}</span>
            <span className="chip">{envLabel(e.approval.environment)}</span>
            <StatusChip chip={open ? integrationEventChip(e.state) : e.kind === "kafka.request" ? kafkaGrantChip(e.approval.state) : subscriptionChip(e.approval.state)} />
          </div>
          <small>
            {s.applicationName(e.payload.consumer ?? "")} · asked {formatDateTime(e.created_at)}
          </small>
          {/* The purpose once: in the review dialog for a request still waiting, where it is
              decided on, and on the row for one already decided (ui-review D5). */}
          {!open && <p>{e.payload.purpose}</p>}
        </div>
        {open && (
          // `btn sm`, not the primary it was: one primary per section, and a queue of five requests
          // was five of them. What marks a row as waiting is the row (`is-awaiting`), not its button.
          <button
            className="btn sm"
            onClick={() => {
              setSelected(e);
              setReason("");
              // The action is shared by every row, so a failure on the last request reviewed was
              // shown again on the next one before anything had been tried.
              w.setError(null);
            }}
          >
            Review <I.ChevRight />
          </button>
        )}
      </div>
    );
  };
  return (
    <Panel
      className="approval-list"
      title="Access requests"
      // "Simulated" is the topbar's to say, once, for every screen (ui-review D5).
      hint="Approved access is set up automatically."
      actions={
        all.length === 0 ? undefined : (
          <Segmented
            label="Environment filter"
            value={environment}
            onChange={setEnvironment}
            options={approvalFilterOptions(all, s.meta.chain)}
          />
        )
      }
    >
      <ReadNotice read={data} />
      {all.length === 0 ? (
        <EmptyState
          title="No access requests"
          detail="Requests to use what this application publishes arrive here. Nobody can ask for an API that is in no product."
          action={<Link className="btn sm" to={`/${s.application}/products`}>Open Products</Link>}
        />
      ) : (
        <>
          {/* Waiting first and apart. The list was one run in outbox order, so the requests that
              needed somebody were interleaved with every decision ever made. */}
          <h3>Awaiting a decision · {awaiting.length}</h3>
          {awaiting.map(row)}
          {shown.length === 0 && (
            <p className="muted">No requests in {envLabel(environment)}.{" "}
              <button className="btn sm" onClick={() => setEnvironment("all")}>Show all requests</button>
            </p>
          )}
          {decided.length > 0 && (
            <>
              <h3>Decided</h3>
              {decided.map(row)}
            </>
          )}
        </>
      )}
      {selected && all.some(entry => entry.id === selected.id && awaitingDecision(entry)) && (
        <Modal title="Review access request" close={() => setSelected(null)}>
          <div className="kv-list">
            <div className="kv">
              <span className="k">{selected.kind === "kafka.request" ? "Kafka topic" : "Product"}</span>
              <span className="v">{selected.approval.name}</span>
            </div>
            <div className="kv">
              <span className="k">Requested by</span>
              <span className="v">{s.applicationName(selected.payload.consumer ?? "")}</span>
            </div>
            <div className="kv">
              <span className="k">Environment</span>
              <span className="v">{envLabel(selected.approval.environment)}</span>
            </div>
            {/* Who the broker will bind the ACL to, and everything approving grants: a Kafka request
                is one decision for all of its operations (kafka-workspace). */}
            {selected.kind === "kafka.request" && selected.approval.principal && (
              <>
                <div className="kv">
                  <span className="k">Principal</span>
                  <span className="v mono">{selected.approval.principal} · {selected.approval.authType === "mtls" ? "mTLS" : "OAuth"}</span>
                </div>
                <div className="kv">
                  <span className="k">Operations</span>
                  <span className="v">{(selected.approval.operations ?? []).map((op: string) => op.toUpperCase()).join(", ")}</span>
                </div>
              </>
            )}
          </div>
          <p>{selected.payload.purpose}</p>
          <Field label="Reason (optional)" hint="Recorded with the decision.">
            <textarea
              value={reason}
              onChange={(e) => setReason(e.target.value)}
            />
          </Field>
          <Notice kind="error">{w.error}</Notice>
          <div className="native-actions">
            {(["approved", "rejected"] as const).map((decision) => (
              <button
                key={decision}
                className={decision === "approved" ? "btn primary" : "btn"}
                disabled={w.busy}
                onClick={() =>
                  void w.run(async () => {
                    await api.post(
                      `/api/integration-events/${selected.id}/decision`,
                      { decision, reason },
                    );
                    setSelected(null);
                    data.reload();
                  })
                }
              >
                {decision === "approved" ? "Approve" : "Reject"}
              </button>
            ))}
          </div>
        </Modal>
      )}
    </Panel>
  );
}

// ----------------------------------------------------------------------------- Kafka REST Proxy

interface SharedStage {
  environment: string;
  published: boolean;
  urls: string[];
  operation: { id: string; state: string; error: string | null } | null;
  keyReady: boolean;
  /** An administrator's only: the Kafka REST Proxy the shared proxy calls, and the cluster. */
  backendUrl?: string | null;
  clusterId?: string | null;
  /** The platform's super-user certificate the shared proxy and the control plane present. */
  certificateId?: string | null;
  /** The stage's identity provider, where a topic's OAuth writers' tokens are checked. */
  oauthIssuerRef?: string | null;
}
interface ProxyTopic {
  id: string;
  name: string;
  environment: string;
  applicationId: string;
  applicationName: string;
  schemaType: string | null;
  certificateId: string | null;
  certificateName: string | null;
  canEdit: boolean;
  apiResourceId: string | null;
  apiVersion: string | null;
  published: boolean;
  blockers: string[];
}
interface ProxyStatus {
  sharedResourceId: string | null;
  environments: SharedStage[];
  topics: ProxyTopic[];
  /** An administrator's only: the issuers the integrations file registers. */
  issuers?: string[];
}

/**
 * What the shared-proxy button does in this environment, said on the button: publish it where the
 * chain starts, promote it one stage on, or point the one that is here somewhere else. `null` when
 * nothing can be done here yet, with the reason in `blocked`.
 */
export function sharedProxyAction(
  status: { sharedResourceId: string | null; environments: Array<Pick<SharedStage, "environment" | "published">> },
  environment: string,
): { label: string; blocked: string | null } {
  const index = status.environments.findIndex((e) => e.environment === environment);
  const here = status.environments[index];
  const first = status.environments[0]?.environment ?? environment;
  if (!status.sharedResourceId)
    return index === 0
      ? { label: "Publish the shared proxy", blocked: null }
      : { label: "Publish the shared proxy", blocked: `It starts in ${envLabel(first)}; set it up there first.` };
  if (here?.published) return { label: "Save", blocked: null };
  if (index === 0) return {
    label: "Publish the shared proxy",
    blocked: `The existing shared proxy has no release in ${envLabel(first)}. An administrator must restore its first release before promotion.`,
  };
  const previous = status.environments[index - 1];
  return previous?.published
    ? { label: `Promote to ${envLabel(environment)}`, blocked: null }
    : { label: `Promote to ${envLabel(environment)}`, blocked: `Set it up in ${envLabel(previous?.environment ?? first)} first.` };
}

/**
 * What a topic's row offers on this screen (kafka-rest-proxy, "The Kafka REST Proxy screen"). One
 * decision, named, so the rules are tested rather than read out of JSX: open the API it has, create
 * one from this stage's topic, carry the one the stage before has into this stage — or why none of
 * those is possible yet. Each stage's proxy is made from that stage's topic, as the predecessor
 * portal's are, so PROD needs no TEST proxy first; `apiBefore` says the stage before has one.
 */
export function topicApiAction(
  topic: Pick<ProxyTopic, "published" | "apiResourceId" | "blockers" | "canEdit">,
  stage: { published: boolean; apiBefore: boolean } | undefined,
): { kind: "open" | "create" | "promote" | "none"; reason: string | null } {
  if (topic.published) return { kind: "open", reason: null };
  if (topic.blockers.length > 0) return { kind: "none", reason: topic.blockers[0]! };
  if (!stage?.published)
    return { kind: "none", reason: "The shared Kafka proxy is not published here yet. An administrator sets it up above." };
  if (!topic.canEdit) return { kind: "none", reason: "Only the topic's owner can give it an API." };
  if (!topic.apiResourceId) return { kind: "create", reason: null };
  return stage.apiBefore
    ? { kind: "promote", reason: null }
    : { kind: "none", reason: "This topic's HTTP proxy was created in a later stage first, so it cannot also be made here." };
}

/** Whether `topic`'s API answers in the Kafka stage before `environment`. */
export function apiInStageBefore(
  topics: ReadonlyArray<Pick<ProxyTopic, "name" | "environment" | "published">>,
  topic: string,
  environment: string,
  chain: readonly string[],
): boolean {
  const before = chain[chain.indexOf(environment) - 1];
  return before !== undefined && topics.some((t) => t.name === topic && t.environment === before && t.published);
}

/**
 * One row of the Kafka REST Proxy list: a topic's HTTP proxy, with the stages it answers in. One
 * row per topic, not per stage — the version and stage chevrons say where it is, as the topic list
 * and the API list do.
 */
export interface ProxyRow {
  topic: string;
  apiResourceId: string;
  apiVersion: string;
  stages: Set<string>;
  canEdit: boolean;
}

/** The selected application's proxies, one row per topic that has an API, in name order. */
export function proxyRows(topics: ReadonlyArray<Pick<ProxyTopic, "name" | "applicationId" | "apiResourceId" | "apiVersion" | "published" | "environment" | "canEdit">>, application: string): ProxyRow[] {
  const rows = new Map<string, ProxyRow>();
  for (const t of topics) {
    if (t.applicationId !== application || !t.apiResourceId) continue;
    const row = rows.get(t.name) ?? { topic: t.name, apiResourceId: t.apiResourceId, apiVersion: t.apiVersion ?? "v1", stages: new Set<string>(), canEdit: t.canEdit };
    if (t.published) row.stages.add(t.environment);
    rows.set(t.name, row);
  }
  return [...rows.values()].sort((a, b) => a.topic.localeCompare(b.topic));
}

/**
 * What a row's delete removes (kafka-rest-proxy, "The Kafka REST Proxy screen"): the proxy in its
 * most-promoted stage, as the predecessor's list does. A proxy here is one API across its stages,
 * and a stage it has been promoted into is not taken back out of the chain one stage at a time; so
 * a proxy in one stage is deleted, and one in two is refused with the reason, rather than leaving a
 * PROD that still answers behind a list that says it is gone.
 */
export function proxyDeleteTarget(row: Pick<ProxyRow, "stages" | "canEdit">, chain: readonly string[]): { stage: string | null; blocked: string | null } {
  const stage = [...chain].reverse().find((s) => row.stages.has(s)) ?? null;
  if (!row.canEdit) return { stage, blocked: "Only the topic's owner can delete its HTTP proxy." };
  if (row.stages.size > 1)
    return {
      stage,
      blocked: `It answers in ${[...row.stages].map(envLabel).join(" and ")}: one API carried through the stages, which is retired whole on its own page rather than one stage at a time.`,
    };
  return { stage, blocked: null };
}

/**
 * What still stops the super-user upload (kafka-rest-proxy, "The super-user certificate is uploaded
 * in place"), or `null`: the certificate store's own name rule, a name the platform already holds
 * here, and the certificate and key it cannot be used without. The server checks all of it again,
 * and that the key matches.
 */
export function superUserUploadProblem(
  draft: { name: string; certPem: string; keyPem: string },
  taken: readonly string[],
): string | null {
  const name = draft.name.trim().toLowerCase();
  if (!name) return "Give it a name.";
  if (!/^[a-z0-9][a-z0-9-]{1,60}$/.test(name)) return "Name: 2–61 lowercase letters, digits or hyphens.";
  if (taken.includes(name)) return `The Integration Portal already has a certificate named ${name} here.`;
  if (!draft.certPem.includes("BEGIN CERTIFICATE")) return "Paste the certificate in PEM.";
  if (!/BEGIN (RSA |EC |ENCRYPTED )?PRIVATE KEY/.test(draft.keyPem)) return "Paste its private key in PEM.";
  return null;
}

/**
 * The platform's super-user certificate, uploaded where it is needed rather than on another
 * application's Certificates page (the Integration Portal is nobody's application to select). It
 * lands as the platform's certificate in this stage, exactly as Certificates would store it, and is
 * picked for the shared proxy at once.
 */
function SuperUserUpload({
  environment,
  taken,
  close,
  onUploaded,
}: {
  environment: string;
  taken: readonly string[];
  close: () => void;
  onUploaded: (id: string) => void;
}) {
  const w = useAction();
  const [draft, setDraft] = useState({ name: "kafka-super-user", certPem: "", chainPem: "", keyPem: "" });
  const problem = superUserUploadProblem(draft, taken);
  return (
    <Modal title={`Upload the super-user certificate for ${envLabel(environment)}`} close={close}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (problem) return;
          void w.run(async () => {
            const created = await api.post<{ id: string }>("/api/certificates", {
              environment,
              applicationId: PLATFORM_APPLICATION_ID,
              name: draft.name.trim().toLowerCase(),
              certPem: draft.certPem,
              chainPem: draft.chainPem.trim() ? draft.chainPem : null,
              keyPem: draft.keyPem,
            });
            onUploaded(created.id);
          });
        }}
      >
        <p className="hint">
          The certificate the mTLS front before the Kafka REST Proxy admits. It is stored as the Integration Portal's, in{" "}
          {envLabel(environment)} only; its key is encrypted on arrival and never shown again.
        </p>
        <Notice kind="error">{w.error}</Notice>
        <TextField label="Name" value={draft.name} onChange={(name) => setDraft({ ...draft, name })} required maxLength={61} />
        <PemFields
          certPem={draft.certPem}
          chainPem={draft.chainPem}
          keyPem={draft.keyPem}
          onCert={(certPem) => setDraft({ ...draft, certPem })}
          onChain={(chainPem) => setDraft({ ...draft, chainPem })}
          onKey={(keyPem) => setDraft({ ...draft, keyPem })}
        />
        <div className="native-actions">
          <span className="action">
            <button className="btn primary" disabled={w.busy || Boolean(problem)}>
              {w.busy ? "Uploading…" : "Upload and use"}
            </button>
            {problem && <span className="action-reason">{problem}</span>}
          </span>
          <button type="button" className="btn" onClick={close}>Cancel</button>
        </div>
      </form>
    </Modal>
  );
}

/** Deleting a topic's HTTP proxy, with the topic's name typed back. */
function DeleteProxyDialog({ row, chain, close, onDeleted }: { row: ProxyRow; chain: readonly string[]; close: () => void; onDeleted: () => void }) {
  const w = useAction();
  const target = proxyDeleteTarget(row, chain);
  const where = envLabel(target.stage);
  return (
    <Modal title={`Delete the HTTP proxy of ${row.topic} in ${where}?`} close={close}>
      <DangerZone
        open
        what={`Delete in ${where}`}
        name={row.topic}
        consequence={`Producers calling it in ${where} are refused from the next gateway poll. Subscriptions to the products that sell it stay, and stop reaching it. The topic and its messages stay.`}
        permission={target.blocked ? { enabled: false, reason: target.blocked } : ALLOWED}
        busy={w.busy}
        error={w.error ?? target.blocked}
        onConfirm={() =>
          void w.run(async () => {
            await api.del(`/api/resources/${row.apiResourceId}`);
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

/**
 * The Kafka REST Proxy screen (kafka-rest-proxy): the selected application's topics produced to over
 * HTTP, each through an API generated from the topic's schema.
 *
 * The predecessor's list — one row per proxy with its version and stages, Refresh and New HTTP Proxy
 * in the head. Underneath it the one thing every proxy depends on: the shared proxy, the portal's
 * own API in front of the Kafka REST Proxy, which an administrator sets up per stage. It is said
 * only when it matters — not set up here, or to an administrator who may change it — because to
 * everybody else, on a working estate, it is plumbing. A consumer never comes here: a topic's API is
 * in the Catalog, and is subscribed to like any other.
 */
export function KafkaProxy({ session: s, tick }: { session: Session; tick: number }) {
  const status = useAsync(() => api.get<ProxyStatus>("/api/kafka/proxy"), [tick]),
    w = useAction();
  const [creating, setCreating] = useState(false);
  const [deleting, setDeleting] = useState<ProxyRow | null>(null);
  const [uploading, setUploading] = useState(false);
  // The administrator's two fields, held apart from the refresh underneath them.
  const [draft, setDraft] = useState<{ backendUrl: string; clusterId: string; certificateId: string; oauthIssuerRef: string } | null>(null);
  // The platform's certificates here: the super user is one of them (kafka-rest-proxy).
  const platformCerts = useAsync(
    () =>
      s.user.isAdmin
        ? api.get<{ items: Array<{ id: string; name: string; subject: string; applicationId: string; expired: boolean }> }>(
            `/api/certificates?environment=${encodeURIComponent(s.environment)}`,
          )
        : Promise.resolve({ items: [] }),
    [s.environment, tick],
    s.environment,
  );
  if (!status.data) return <Unread read={status} rows={4} />;
  const data = status.data;
  // The shared proxy and every topic's API exist only where a Kafka cluster does.
  if (!s.meta.kafkaChain.includes(s.environment))
    return (
      <Panel>
        <EmptyState
          title={`Kafka has no ${envLabel(s.environment)}`}
          detail={`Topics, the shared proxy and their HTTP APIs live in ${s.meta.kafkaChain.map(envLabel).join(" and ")}.`}
          action={
            <button type="button" className="btn primary" onClick={() => s.setEnvironment(s.meta.kafkaChain[0]!)}>
              Open {envLabel(s.meta.kafkaChain[0])}
            </button>
          }
        />
      </Panel>
    );
  const index = data.environments.findIndex((e) => e.environment === s.environment);
  const here = data.environments[index];
  const form = draft ?? {
    backendUrl: here?.backendUrl ?? "",
    clusterId: here?.clusterId ?? "",
    certificateId: here?.certificateId ?? "",
    oauthIssuerRef: here?.oauthIssuerRef ?? "",
  };
  const platformOwned = (platformCerts.data?.items ?? []).filter((c) => c.applicationId === PLATFORM_APPLICATION_ID);
  const superUsers = platformOwned.filter((c) => !c.expired);
  const action = sharedProxyAction(data, s.environment);
  const busyOperation = here?.operation && !["complete", "superseded"].includes(here.operation.state) ? here.operation : null;
  const rows = proxyRows(data.topics, s.application);
  // What New HTTP Proxy offers here: this application's JSON topics in this stage with no proxy yet
  // that it could create or promote — or that lack only the certificate the dialog asks for.
  const candidates = data.topics
    .filter((t) => t.environment === s.environment && t.applicationId === s.application && t.canEdit && !t.published && t.schemaType === "json")
    .filter((t) => {
      const blockers = t.blockers.filter((b) => !/certificate/i.test(b));
      const next = topicApiAction(
        { ...t, blockers },
        here ? { published: here.published, apiBefore: apiInStageBefore(data.topics, t.name, s.environment, s.meta.kafkaChain) } : undefined,
      );
      return next.kind === "create" || next.kind === "promote";
    });
  const kafka = `/${s.application}/kafka`;
  const open = (row: ProxyRow, environment: string) => {
    s.setEnvironment(environment);
    go(resourceAddress({ id: row.apiResourceId, kafkaTopic: row.topic }, s.application));
  };

  const sharedFields = s.user.isAdmin && (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void w.run(async () => {
          await command("/api/kafka/proxy/shared", {
            environment: s.environment,
            ...form,
            certificateId: form.certificateId || null,
            oauthIssuerRef: form.oauthIssuerRef || null,
          });
          setDraft(null);
          status.reload();
        });
      }}
    >
      <TextField
        label="Kafka REST Proxy URL"
        type="url"
        required
        value={form.backendUrl}
        onChange={(backendUrl) => setDraft({ ...form, backendUrl })}
        placeholder="https://kafka-rest.example:8082"
        hint="The Confluent REST Proxy (v3) this environment produces through."
      />
      <TextField
        label="Cluster id"
        required
        pattern="[A-Za-z0-9._\-]{1,255}"
        value={form.clusterId}
        onChange={(clusterId) => setDraft({ ...form, clusterId })}
        hint="The Kafka cluster's id, as GET /v3/clusters on that proxy reports it."
      />
      <Field
        label="Super-user certificate"
        hint="The portal's own certificate, which produces and manages topics and ACLs. Required for an https address."
      >
        <select value={form.certificateId} onChange={(e) => setDraft({ ...form, certificateId: e.target.value })}>
          <option value="">— None (plain HTTP) —</option>
          {superUsers.map((c) => (
            <option key={c.id} value={c.id}>{c.name} · {c.subject.replace(/\n/g, ", ")}</option>
          ))}
        </select>
      </Field>
      <Notice kind="warn">{platformCerts.error && `Certificates could not be read: ${platformCerts.error}`}</Notice>
      <p className="hint">
        {platformCerts.data && superUsers.length === 0
          ? `The Integration Portal has no usable certificate in ${envLabel(s.environment)} yet. `
          : "A new or renewed one? "}
        <button type="button" className="btn sm" onClick={() => setUploading(true)}>
          <I.Plus /> Upload a certificate
        </button>
      </p>
      <Field
        label="OAuth issuer"
        hint="Checks the tokens of a topic's OAuth writers. Without one, only mTLS writers can produce."
      >
        <select value={form.oauthIssuerRef} onChange={(e) => setDraft({ ...form, oauthIssuerRef: e.target.value })}>
          <option value="">— None (mTLS writers only) —</option>
          {(data.issuers ?? []).map((issuer) => (
            <option key={issuer} value={issuer}>{issuer}</option>
          ))}
        </select>
      </Field>
      {action.blocked && <p className="hint">{action.blocked}</p>}
      <Notice kind="error">{w.error}</Notice>
      <div className="native-actions">
        <button className="btn primary" disabled={w.busy || Boolean(action.blocked) || !form.backendUrl || !form.clusterId || (form.backendUrl.startsWith("https:") && !form.certificateId)}>
          {action.label}
        </button>
        {data.sharedResourceId && (
          <Link className="btn" to={resourceAddress({ id: data.sharedResourceId }, s.application)}>Open the shared proxy's API</Link>
        )}
      </div>
    </form>
  );
  // Beside the form, not in it: a dialog's submit still bubbles through React to an enclosing form,
  // even out of a portal, and would publish the shared proxy with the upload.
  const sharedForm = sharedFields && (
    <>
      {sharedFields}
      {uploading && (
        <SuperUserUpload
          environment={s.environment}
          taken={platformOwned.map((c) => c.name)}
          close={() => setUploading(false)}
          onUploaded={(certificateId) => {
            setUploading(false);
            setDraft({ ...form, certificateId });
            platformCerts.reload();
          }}
        />
      )}
    </>
  );

  return (
    <>
      <PageActions>
        <RefreshButton onClick={() => status.reload()} disabled={status.loading} />
        <button type="button" className="btn primary" disabled={!here?.published} onClick={() => setCreating(true)} aria-describedby={!here?.published ? "shared-proxy-required" : undefined}>
          <I.Plus /> New HTTP Proxy
        </button>
      </PageActions>
      <ReadNotice read={status} />
      {/* One statement of what is missing, by who can act on it, and the reason New HTTP Proxy is disabled:
          a member was told to publish the shared proxy, then told an administrator does (ui-review M). */}
      {!here?.published && (
        <Panel
          title={`Shared Kafka proxy in ${envLabel(s.environment)}`}
          hint="The portal's own API in front of the Kafka REST Proxy. Every topic's proxy calls it with the portal's key; no application subscribes to it."
          // A chip only while a change is under way. "Not set up" as a chip said what the sentence
          // in the panel says (ui-review D4).
          actions={busyOperation ? <StatusChip chip={operationChip(busyOperation.state as OperationState)} /> : undefined}
        >
          {here?.operation?.error && <Notice kind="warn">{here.operation.error}</Notice>}
          <p id="shared-proxy-required" className="muted">
            Not set up in {envLabel(s.environment)} yet. {s.user.isAdmin
              ? "Until it is, no topic can have an HTTP proxy."
              : "A platform administrator sets it up; until then no topic can have an HTTP proxy."}
          </p>
          {sharedForm}
        </Panel>
      )}
      <Panel className="kafka-topic-list" flush>
        {rows.length === 0 ? (
          <EmptyState
            title={`${s.applicationName(s.application)} has no HTTP proxies yet`}
            detail="A proxy is made from a JSON topic: consumers POST JSON to it instead of speaking the Kafka protocol."
            action={<Link className="btn sm" to={kafka}>Open Kafka Topics</Link>}
          />
        ) : (
          <table className="tbl kafka-topic-table proxy-table">
            <thead>
              <tr>
                <th>Proxy</th>
                <th className="kafka-topic-where">
                  <span className="sr-only">Version and stages</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr className="workspace-row" key={row.topic}>
                  <td>
                    <div className="api-name-cell">
                      <KindBadge kind="kproxy" />
                      <div className="kafka-topic-name">
                        <Link className="di-name" to={resourceAddress({ id: row.apiResourceId, kafkaTopic: row.topic }, s.application)}>
                          {row.topic}
                        </Link>
                      </div>
                    </div>
                  </td>
                  <td className="kafka-topic-where">
                    <VersionEnvPicker
                      selectedVersion={row.apiVersion}
                      versions={[row.apiVersion]}
                      chain={s.meta.kafkaChain}
                      availableEnvironments={row.stages}
                      onSelectVersion={() => {}}
                      onSelectEnvironment={(environment) => open(row, environment)}
                      trailing={
                        row.canEdit ? (
                          <button
                            type="button"
                            className="icon-btn danger workspace-row-delete"
                            aria-label={`Delete the HTTP proxy of ${row.topic}`}
                            title={`Delete the HTTP proxy of ${row.topic}`}
                            onClick={() => setDeleting(row)}
                          >
                            <I.Trash size={14} />
                          </button>
                        ) : null
                      }
                    />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Panel>
      {here?.published && s.user.isAdmin && (
        <details className="kafka-shared-proxy">
          <summary className="muted small">Shared Kafka proxy in {envLabel(s.environment)} — published, answering on {here.urls.length} gateway address{here.urls.length === 1 ? "" : "es"}</summary>
          <Panel title={`Shared Kafka proxy in ${envLabel(s.environment)}`} hint="Every topic's proxy calls it with the portal's key. Only an administrator changes where it produces to.">
            {here.operation?.error && <Notice kind="warn">{here.operation.error}</Notice>}
            {sharedForm}
          </Panel>
        </details>
      )}
      <p className="muted small">
        Other applications' proxies are in the <Link to="/catalog">Catalog</Link>, where they are subscribed to like any API.
      </p>
      {deleting && (
        <DeleteProxyDialog
          row={deleting}
          chain={s.meta.kafkaChain}
          close={() => setDeleting(null)}
          onDeleted={() => {
            setDeleting(null);
            status.reload();
          }}
        />
      )}
      {creating && (
        <NewHttpProxyDialog
          environment={s.environment}
          topics={candidates}
          session={s}
          close={() => setCreating(false)}
          onCreated={() => status.reload()}
        />
      )}
    </>
  );
}