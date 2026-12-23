import {
  api,
  callLimits,
  type EffectivePolicyView,
  type MarketListingDetail,
  type Product,
  type Subscription,
  type SubscriptionUsage,
} from "../api";
import { publisherSubscriptionAddress } from "../lib/routes";
import { subscribeHref } from "../lib/subscribe";
import { SubscriptionKeys } from "./SubscriptionKeys";
import {
  ReadNotice,
  Unread,
  Panel,
  CopyButton,
  Redirect,
  DangerZone,
  EmptyState,
  Link,
  Notice,
  Skeleton,
  StatusChip,
  envLabel,
  useAction,
  useAsync,
  usePageTitle,
} from "../components";
import { ALLOWED } from "../lib/capabilities";
import { formatDateTime } from "../lib/datetime";
import { endpointChip, plural, subscriptionChip } from "../lib/status";
import { listAll } from "../portal/client";
import { inDoubleQuotes } from "../../../shared/shell";
import { KindBadge, type Kind } from "../portal/components/KindBadge";

/**
 * The states that still have something to end, which is what `DELETE /api/subscriptions/:id`
 * accepts: a request can be cancelled, an approved or live one revoked. `revoking` is already on
 * its way out and the three terminal states are over, so for those the control plane returns the
 * row unchanged — a button that reported success and changed nothing.
 */
const ENDABLE = ["pending", "activating", "active"];

/** The states in which calling it is, or is about to be, a thing somebody does. */
const CALLABLE = ["pending", "activating", "active"];

/**
 * Over: its keys do not work and never will again. The page used to go on as if they did — live
 * addresses under "What it may call", key ages with rotation advice, limits, and a disabled Revoke
 * (ui-review M, Subscription). `revoking` is not here: the gateways may still accept its keys.
 */
export const hasEnded = (state: Subscription["state"]): boolean =>
  state === "revoked" || state === "rejected" || state === "cancelled";

/** How an API asks for its key: the `auth.subscriptionKey` unit, as the gateway will be served it. */
export interface KeyUnit {
  in: "header" | "query";
  name: string;
  /** `Bearer`: the header carries `Bearer <key>` rather than the bare key. */
  scheme?: string;
}

/** The header value a caller sends, with `placeholder` standing for the key. */
export function keyHeaderValue(key: KeyUnit, placeholder: string): string {
  return key.scheme ? `${key.scheme} ${placeholder}` : placeholder;
}

/**
 * A call somebody can paste, against an address the gateway actually publishes.
 *
 * Built here rather than taken from the listing's `example`, because that one is for whichever
 * environment the API happens to be live in first and uses `<gateway-host>` when the route has no
 * host — the one thing the reader cannot guess. The subscription names its environment, and the
 * listing names every published address in it.
 *
 * Double quotes, so `$SUBSCRIPTION_KEY` is expanded by the shell it is pasted into. The key goes
 * where the API's own unit says (api-subscription-management, "Show a consumer how to use the
 * key"), and nowhere at all when the API asks for none — an invented header is worse than none.
 */
export function callExample(
  kind: string,
  url: string,
  key: KeyUnit | null,
  operations: ReadonlyArray<{ method?: string; path?: string }> = [],
): string {
  const base = inDoubleQuotes(url.replace(/\/$/, ""));
  const query = key?.in === "query" ? `?${inDoubleQuotes(key.name)}=$SUBSCRIPTION_KEY` : "";
  const header =
    key?.in === "header" ? ` -H "${inDoubleQuotes(`${key.name}: ${keyHeaderValue(key, "")}`)}$SUBSCRIPTION_KEY"` : "";
  if (kind === "mcp") {
    return `curl -X POST "${base}${query}"${header} -H "content-type: application/json" \\\n  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}'`;
  }
  if (kind === "a2a") {
    return `curl -X POST "${base}${query}"${header} -H "content-type: application/json" \\\n  -d '{"jsonrpc":"2.0","id":1,"method":"message/send","params":{"message":{"role":"user","kind":"message","parts":[{"kind":"text","text":"hello"}]}}}'`;
  }
  if (kind === "soap") {
    return `curl -X POST "${base}${query}"${header} -H "content-type: text/xml; charset=utf-8" \\\n  --data-binary @request.xml`;
  }
  // A GET with no path parameters works as pasted; anything else needs a body or a value somebody
  // has to fill in, so the base address is the honest fallback.
  const get = operations.find(
    (operation) => operation.method?.toUpperCase() === "GET" && operation.path && !/\{[^}]+\}/.test(operation.path),
  );
  return `curl "${base}${inDoubleQuotes(get?.path ?? "")}${query}"${header}`;
}

/** A period exactly, in the largest unit that divides it: `30 days`, `1 hour`, `90 seconds`. */
export function periodLabel(seconds: number): string {
  for (const [size, name] of [[86400, "day"], [3600, "hour"], [60, "minute"]] as const) {
    if (seconds >= size && seconds % size === 0) {
      const n = seconds / size;
      return n === 1 ? `1 ${name}` : `${n.toLocaleString()} ${name}s`;
    }
  }
  return seconds === 1 ? "1 second" : `${seconds.toLocaleString()} seconds`;
}

/** `per minute`, `per 30 days` — the way a limit is read aloud. */
export function perPeriod(seconds: number): string {
  const label = periodLabel(seconds);
  return label.startsWith("1 ") ? `per ${label.slice(2)}` : `per ${label}`;
}

/** How long until a window resets, to the unit a reader plans in. Approximate on purpose. */
function resetsIn(seconds: number): string {
  if (seconds >= 86400) return plural(Math.round(seconds / 86400), "day");
  if (seconds >= 3600) return `${Math.round(seconds / 3600)} h`;
  if (seconds >= 60) return `${Math.round(seconds / 60)} min`;
  return `${seconds} s`;
}

/**
 * One subscription, on its own address.
 *
 * The *list* of subscriptions is the shell's own screen; this is the only thing under
 * `ui/src/views/` that `/subscriptions/…` still reaches, because the keys, the entitlements and the
 * spend are all here and none of them are on a list.
 *
 * One application's access to one product: its keys, what it may call and how, and what it has
 * spent. "What it may call" was promised by the route's own purpose line and by the spec and was
 * not on the screen — a reader with a key in hand still had to go and find the address it worked at.
 */
export function SubscriptionView({ subscriptionId }: { subscriptionId: string }) {
  const list = useAsync(() => api.get<{ items: Subscription[] }>("/api/subscriptions?id="+encodeURIComponent(subscriptionId)+"&limit=1"), [subscriptionId], subscriptionId);
  const action = useAction();
  const subscription = list.data?.items.find((row) => row.id === subscriptionId);
  usePageTitle(
    subscription ? `${subscription.productName ?? subscription.productId} in ${envLabel(subscription.environment)}` : null,
  );

  if (!list.data) return <Unread read={list} rows={5} />;
  if (!subscription) {
    return (
      <EmptyState
        title="No such subscription"
        detail="It may have been deleted, or you are on neither side of it — neither the application that holds the keys nor the application that publishes the product."
        action={<Link to="/subscriptions">Back to my subscriptions →</Link>}
      />
    );
  }

  // A publisher reaches this page from their own product. They may end the relationship and may not
  // reach inside it, so the keys card is absent rather than present-and-refusing: every control on
  // it would 403, and a row of buttons that all fail teaches the opposite of the rule.
  const asPublisher = subscription.viewerIs === "publisher";
  // A request nobody has decided yet is cancelled, not revoked: nothing was granted, so nothing is
  // being taken away, and the two words mean different things to whoever reads the audit later.
  const pending = subscription.state === "pending";
  const environment = envLabel(subscription.environment);
  const ended = hasEnded(subscription.state);

  return (
    <>
      <ReadNotice read={list} />
      {subscription.suspended && <Notice kind="warn">Access is suspended for inactivity. {!asPublisher &&
        <Link to={"/usage?id="+encodeURIComponent(subscription.id)}>Review usage and reactivate</Link>}</Notice>}
      <div className="object-head subscription-resource-head">
        <dl className="kv">
          <dt>State</dt>
          <dd><StatusChip chip={subscriptionChip(subscription.state, subscription.suspended)} /></dd>
          <dt>{asPublisher ? "Application (key owner)" : "Application"}</dt>
          <dd>{subscription.applicationName ?? subscription.applicationId}</dd>
          {/* No product and no environment: the title is the two of them (ui-review D22). */}
          {subscription.purpose && (
            <>
              <dt>Purpose</dt>
              <dd>{subscription.purpose}</dd>
            </>
          )}
          {subscription.createdAt && (
            <>
              <dt>Requested</dt>
              <dd>{formatDateTime(subscription.createdAt)}</dd>
            </>
          )}
        </dl>
      </div>

      {!asPublisher && !ended && (
        <Panel title="Keys" hint="Two keys, so one can be replaced while your callers use the other.">
          <SubscriptionKeys subscription={subscription} onChanged={list.reload} />
        </Panel>
      )}

      <Entitlements subscription={subscription} consumer={!asPublisher} />

      {!ended && <Panel title={pending ? "Cancel the request" : "Revoke access"}>
        <DangerZone
          what={pending ? "Cancel this request" : "Revoke this subscription"}
          name={subscription.applicationName ?? subscription.id}
          consequence={
            pending
              ? "The request is withdrawn before the publisher decides, and cannot be restored. Asking again means a new request."
              : asPublisher
                ? "Their keys stop working once the gateways apply the change, and cannot be brought back. They get an email saying that access was withdrawn, and the audit log records that you did it."
                : "The keys stop working once the gateways apply the change, and cannot be brought back. Subscribing again issues new ones."
          }
          permission={
            // Only `revoking` is left here: the request is in flight and not yet done. A
            // subscription that is over has no such panel at all.
            !ENDABLE.includes(subscription.state)
              ? {
                  enabled: false,
                  reason: "This subscription is being revoked — the gateways have not stopped accepting its keys yet.",
                }
              : (subscription.capabilities ?? []).includes("delete")
                ? ALLOWED
                : {
                    enabled: false,
                    reason:
                      "You are on neither side of this subscription: the application holding the keys is not yours, and neither is the product it calls.",
                  }
          }
          busy={action.busy}
          error={action.error}
          onConfirm={async () => {
            const ok = await action.run(() => api.del(`/api/subscriptions/${subscription.id}`));
            if (ok) list.reload();
          }}
        />
      </Panel>}
    </>
  );
}

interface CallTarget {
  member: { id: string; name: string };
  listing: MarketListingDetail | null;
  /** The effective policy document in the subscription's environment; `null` when it could not be read. */
  document: Record<string, unknown> | null;
  failed: string | null;
}

/**
 * What the subscription reaches, how to call each of it, and what has been spent against it. One
 * component because the three questions are answered from the same reads: the product's members,
 * each member's listing for its addresses, and each member's effective policy for its key and its
 * limits.
 */
function Entitlements({ subscription, consumer }: { subscription: Subscription; consumer: boolean }) {
  const environment = envLabel(subscription.environment);
  const products = useAsync(() => listAll<Product>("/api/products?id="+encodeURIComponent(subscription.productId)), [subscription.productId], subscription.productId);
  const product = products.data?.items.find((entry) => entry.id === subscription.productId) ?? null;
  const members = product?.members ?? [];
  const memberIds = members.map((member) => member.id).join(",");
  const targets = useAsync(
    () =>
      Promise.all(
        members.map(async (member): Promise<CallTarget> => {
          // Each API on its own: one that cannot be read must not hide the others.
          const [listing, policy] = await Promise.allSettled([
            api.get<MarketListingDetail>(`/api/catalog/${member.id}`),
            api.get<EffectivePolicyView>(
              `/api/resources/${member.id}/policy/effective?environment=${encodeURIComponent(subscription.environment)}`,
            ),
          ]);
          return {
            member,
            listing: listing.status === "fulfilled" ? listing.value : null,
            document: policy.status === "fulfilled" ? policy.value.document : null,
            failed:
              listing.status === "rejected"
                ? String((listing.reason as Error)?.message ?? listing.reason)
                : null,
          };
        }),
      ),
    [product?.id, memberIds, subscription.environment],
    `${product?.id}:${memberIds}:${subscription.environment}`,
  );
  const ended = hasEnded(subscription.state);
  // The usage endpoint answers the consumer only; a publisher would read a 404 as "no such thing".
  const usage = useAsync(
    () =>
      consumer && !ended
        ? api.get<SubscriptionUsage>(`/api/subscriptions/${subscription.id}/usage`)
        : Promise.resolve(null),
    [subscription.id, consumer, ended],
    `${subscription.id}:${consumer}:${ended}`,
  );
  const callable = !subscription.suspended && CALLABLE.includes(subscription.state);
  if (!consumer && product) {
    const publisher = publisherSubscriptionAddress(product.applicationId, subscription.id);
    if (location.pathname !== publisher) return <Redirect to={publisher} />;
  }

  return (
    <>
      <Panel
        title={ended ? "What it covered" : "What it may call"}
        // The list offers Subscribe again on an ended row; this page left the reader with a disabled
        // Revoke instead. It needs a member to open the wizard on, so an emptied product has none.
        actions={ended && consumer && members[0] && (
          <Link className="btn sm" to={subscribeHref(members[0].id, { product: subscription.productId, environment: subscription.environment })}>Subscribe again</Link>
        )}
        hint={
          ended
            ? `It was ${subscriptionChip(subscription.state).label.toLowerCase()}, so its keys call nothing in ${environment}.`
            : consumer && callable
            ? `The resources in ${subscription.productName}, at their addresses in ${environment}. Set SUBSCRIPTION_KEY to one of the keys above before running an example.`
            : `The resources in ${subscription.productName}, at their addresses in ${environment}.`
        }
      >
        <ReadNotice read={products} />
        <ReadNotice read={targets} />
        {products.loading || (product && targets.loading && !targets.data) ? (
          <Skeleton rows={3} />
        ) : !product ? (
          !products.error && (
            <p className="muted">The product is no longer listed, so what it contains cannot be shown.</p>
          )
        ) : members.length === 0 ? (
          <p className="muted">
            {subscription.productName} holds no resources at the moment, so this subscription reaches nothing.
          </p>
        ) : (
          (targets.data ?? []).map((target) => (
            <CallTargetBlock
              key={target.member.id}
              target={target}
              environment={subscription.environment}
              showCall={consumer && callable}
              ended={ended}
            />
          ))
        )}
      </Panel>

      {consumer && !ended && (
        <Panel title="Quota usage" hint={`Counted across every gateway in ${environment} — the number the gateway enforces. Not a billing record.`}>
          <ReadNotice read={usage} />
          {!usage.data ? (
            !usage.error && <Skeleton rows={2} />
          ) : usage.data.windows.length === 0 ? (
            <p className="muted">Nothing used in the current quota windows.</p>
          ) : (
            <table>
              <thead>
                <tr>
                  <th>Counted for</th>
                  <th>Window</th>
                  <th className="right">Used</th>
                  <th className="right">Resets in</th>
                </tr>
              </thead>
              <tbody>
                {usage.data.windows.map((window) => {
                  const limit = window.limit ?? null;
                  return (
                    <tr key={`${window.scopeKind}-${window.scopeId}-${window.periodSec}`}>
                      <td>{scopeLabel(window, targets.data ?? [])}</td>
                      <td>{periodLabel(window.periodSec)}</td>
                      <td className="right">
                        {window.used.toLocaleString()}
                        {limit !== null && <span className="muted"> of {limit.toLocaleString()}</span>}
                      </td>
                      <td className="right">{resetsIn(window.resetsInSec)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
          <RateLimits targets={targets.data ?? []} />
        </Panel>
      )}
    </>
  );
}

function CallTargetBlock({
  target,
  environment,
  showCall,
  ended,
}: {
  target: CallTarget;
  environment: string;
  showCall: boolean;
  /** Named and linked only: an address here would say it can still be called. */
  ended: boolean;
}) {
  const { member, listing, document } = target;
  const endpoint = listing?.endpoints.find((entry) => entry.environment === environment);
  const key = (document?.["auth.subscriptionKey"] as KeyUnit | undefined) ?? null;
  const url = endpoint?.urls[0]?.url;
  return (
    <section className="call-target">
      <h3>
        <Link to={`/catalog/${member.id}`}>{listing?.title ?? member.name}</Link>
        {listing && <span className="mono muted">{listing.apiVersion}</span>}
        {listing && <KindBadge kind={listing.kind as Kind} kafkaTopic={listing.kafkaTopic} />}
        {listing && !ended && <StatusChip chip={endpointChip(Boolean(endpoint?.live))} />}
      </h3>
      {ended ? null : target.failed ? (
        <p className="muted">Its listing could not be read: {target.failed}</p>
      ) : !endpoint?.live ? (
        <p className="muted">Not released in {envLabel(environment)} yet, so there is nothing to call there.</p>
      ) : endpoint.urls.length === 0 ? (
        <p className="muted">No gateway in {envLabel(environment)} publishes an address for it yet.</p>
      ) : (
        <>
          <ul className="url-list">
            {endpoint.urls.map((entry) => (
              <li key={`${entry.gateway}:${entry.url}`}>
                <span className="chip">{entry.network === "intranet" ? "Intranet" : "Internet"}</span>
                <div className="copy-row">
                  <code>{entry.url}</code>
                  <CopyButton value={entry.url} what={`the ${entry.network} address`} />
                </div>
              </li>
            ))}
          </ul>
          {showCall && (
            <>
              <p className="small">
                {document === null ? (
                  <span className="muted">Where it expects the key could not be read. Its listing shows how to call it.</span>
                ) : key === null ? (
                  <>It asks for no subscription key in {envLabel(environment)}.</>
                ) : key.in === "header" ? (
                  <>Send the key in the <code>{key.name}</code> header{key.scheme && <>, as <code>{keyHeaderValue(key, "<key>")}</code></>}.</>
                ) : (
                  <>Send the key as the <code>{key.name}</code> query parameter.</>
                )}
              </p>
              {document !== null && url && (
                <CallExample text={callExample(listing!.kind, url, key, listing!.operations)} />
              )}
            </>
          )}
        </>
      )}
    </section>
  );
}

/** A copyable block of shell. Exported for the listing's Getting started, which shows the same thing. */
export function CallExample({ text }: { text: string }) {
  return (
    <div className="copy-row copy-block">
      <pre className="pre">{text}</pre>
      <CopyButton value={text} what="the example call" />
    </div>
  );
}

/**
 * A member as a limit names it. With its version: a product holding v1 and v2 listed "checkout" twice,
 * with two different limits and nothing to say which was whose (ui-review M, Subscription).
 */
export function memberLabel(target: Pick<CallTarget, "member"> & { listing: Pick<MarketListingDetail, "title" | "apiVersion"> | null }): string {
  return target.listing ? `${target.listing.title} ${target.listing.apiVersion}` : target.member.name;
}

/** What a quota window is counted for, by name rather than by id. */
function scopeLabel(window: SubscriptionUsage["windows"][number], targets: CallTarget[]): string {
  const name = (id: string) => {
    const target = targets.find((entry) => entry.member.id === id);
    return target ? memberLabel(target) : id;
  };
  if (window.scopeKind === "product") return "The whole product";
  if (window.scopeKind === "operation") {
    const [resourceId, ...operation] = window.scopeId.split(":");
    return `${name(resourceId!)} · ${operation.join(":")}`;
  }
  return name(window.scopeId);
}

/**
 * Rate limits are counted on each gateway instance separately, so the ceiling a consumer can reach
 * is the limit times the instances serving it. The spec requires that said rather than hidden
 * (api-subscription-management, "Usage is read"); a reader who load-tests against one instance and
 * then meets the real one should not be surprised in either direction.
 */
function RateLimits({ targets }: { targets: CallTarget[] }) {
  const limited = targets
    .map((target) => ({
      target,
      limits: callLimits(target.document, "rateLimit"),
    }))
    .filter((entry) => entry.limits.length > 0);
  if (limited.length === 0) return null;
  return (
    <>
      <h3>Rate limits</h3>
      <ul className="plain">
        {limited.map(({ target, limits }) => (
          <li key={target.member.id}>
            <strong>{memberLabel(target)}</strong>: {" "}
            {limits.map((limit) => `${limit.calls.toLocaleString()} calls ${perPeriod(limit.periodSec)}`).join(", and ")} on each gateway instance, so the total across instances is that many times higher.
          </li>
        ))}
      </ul>
    </>
  );
}
