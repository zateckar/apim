import { nameError, NAME_HINT, NAME_PATTERN } from "../lib/form-validation";
import { useInventoryPage } from "../portal/InventoryPages";
import { listAll } from "../portal/client";
import { useState } from "react";
import type { Session } from "../App";
import { api, type Product, type Resource, type Subscription } from "../api";
import {
  ReadNotice,
  Unread,
  Action,
  DangerZone,
  Panel,
  EmptyState,
  TextField,
  Link,
  Notice,
  Skeleton,
  StatusChip,
  Term,
  useAction,
  useAsync,
  envLabel,
} from "../components";
import { blockedBecause, first, permit } from "../lib/capabilities";
import { subscriptionChip } from "../lib/status";
import { publisherSubscriptionAddress, resourceAddress } from "../lib/routes";

/**
 * My products (plan §9.7).
 *
 * A product is the unit a consumer subscribes to, and the reason it exists is worth restating on
 * the screen: a key issued per API would have to be reissued every time a bundle changed, so the
 * key belongs to the bundle. That makes "what is in this product" the decision an owner is really
 * making here, and "who has subscribed" the consequence they need to see beside it.
 *
 * That decision used to be made in a `<select multiple>`, on both the edit and the create form.
 * It is a checkbox list now, and the reason is the sentence the screen itself prints underneath:
 * removing an API takes it away from every subscriber at the next gateway poll. A multi-select
 * clears the whole selection on any un-modified click, shows the selection in a grey that all but
 * disappears when the control is not focused, and offers no way to tell "nothing is in this
 * product" from "I have just lost what was" — so the one control in the portal whose slip is felt
 * by other people's running code was the one that slipped most easily.
 */

/** One row of the members picker, shared by the edit and the create form. */
function MemberPicker({
  id,
  label,
  applicationId,
  selected,
  disabled,
  onChange,
}: {
  id: string;
  label: string;
  applicationId: string;
  selected: string[];
  disabled?: boolean;
  onChange: (next: string[]) => void;
}) {
  const [search, setSearch] = useState("");
  const page = useInventoryPage(JSON.stringify([applicationId, search]));
  const query = new URLSearchParams({ application: applicationId, counts: "1", q: search, ...page.query }).toString();
  const resources = useAsync(
    () => api.get<{ items: Resource[]; total: number }>("/api/resources?" + query),
    [query],
    query,
  );
  if (!search && resources.data?.total === 0) {
    // An empty state with the one thing that fills it, rather than a sentence that sends the reader
    // off to find the publish button themselves.
    return (
      <EmptyState
        title="Nothing to bundle yet"
        detail="This application publishes nothing yet. A product bundles what it publishes."
        action={<Link className="btn sm" to="/publish">Publish something</Link>}
      />
    );
  }
  return (
    <div className="pick-list" role="group" aria-labelledby={id}>
      <div className="pick-list-head">
        <strong id={id}>
          <Term name="api">{label}</Term>
        </strong>
        <span className="muted small">
          {selected.length} selected
        </span>
      </div>
      <TextField inputId={id + "-search"} label="Search by name" value={search} onChange={setSearch} />
      {resources.error ? <ReadNotice read={resources} /> : !resources.data ? (
        <Skeleton rows={3} />
      ) : resources.data.total === 0 ? <p>No matching APIs.</p> : null}
      <div className="pick-list-scroll">
        {resources.data?.items.map((resource) => {
          const on = selected.includes(resource.id);
          return (
            <label key={resource.id} className="pick-option">
              <input
                type="checkbox"
                checked={on}
                disabled={disabled}
                onChange={() =>
                  onChange(on ? selected.filter((r) => r !== resource.id) : [...selected, resource.id])
                }
              />
              <span className="pick-option-body">
                <span>
                  <strong>{resource.name}</strong>
                  <span className="muted"> {resource.apiVersion}</span>
                </span>
              </span>
            </label>
          );
        })}
      </div>
      {resources.data && page.controls(resources.data.total)}
    </div>
  );
}
export function ProductsView({ session }: { session: Session }) {
  const [creating, setCreating] = useState(false);
  const page = useInventoryPage(session.application);
  const query = new URLSearchParams({ application: session.application, details: "1", ...page.query }).toString();
  const products = useAsync(
    () => api.get<{ items: Product[]; total: number }>("/api/products?" + query),
    [query],
    query,
  );
  const ids = new URLSearchParams();
  for (const product of products.data?.items ?? []) ids.append("products", product.id);
  const selection = ids.toString();
  const subscriptions = useAsync(
    () =>
      selection ? listAll<Subscription>("/api/subscriptions?" + selection) : Promise.resolve({ items: [] }),
    [selection],
    selection,
  );
  const byProduct = new Map<string, Subscription[]>();
  for (const row of subscriptions.data?.items ?? []) {
    const list = byProduct.get(row.productId) ?? [];
    list.push(row);
    byProduct.set(row.productId, list);
  }

  if (!products.data) return <Unread read={products} rows={5} />;
  const shown = products.data.items.filter(product => product.applicationId === session.application);

  return (
    <>
      <ReadNotice read={products} />
      <div className="page-toolbar">
        <span className="muted">{products.data.total} {products.data.total === 1 ? "product" : "products"}</span>
        {/* Not while the list is empty: the empty state's "Create the first one" is the same act
            (ui-review D6). */}
        {(shown.length > 0 || creating) && (
          <button className={creating ? "btn" : "btn primary"} onClick={() => setCreating(!creating)}>{creating ? "Cancel" : "+ Create a product"}</button>
        )}
      </div>
      {creating && <div id="new-product">
        <NewProduct
          taken={products.data.items.map(product => product.name)}
          applicationId={session.application}
          onCreated={() => { setCreating(false); products.reload(); }}
        />
      </div>}
      {subscriptions.error && (
        <Notice kind="warn">
          Subscriber counts are unavailable ({subscriptions.error}); the products below are correct.
        </Notice>
      )}
      {/* No paragraph on what a publisher may do to a subscription: the subscription's own page says
          it beside Revoke, where it is acted on (ui-review D5). */}
      {shown.length === 0 ? (
        <EmptyState
          title="No products yet"
          detail="Until something is in a product, nobody can subscribe to it — a subscription is to a product, never to what is in it directly."
          action={
            <button
              className="btn primary sm"
              onClick={() => { setCreating(true); requestAnimationFrame(() => document.getElementById("new-product-name")?.focus()); }}
            >
              Create the first one
            </button>
          }
        />
      ) : (
        shown.map((product) => (
          <ProductCard
            key={product.id}
            product={product}
            subscriptions={byProduct.get(product.id)??[]}
            subscriptionsKnown={subscriptions.data !== null && !subscriptions.error}
            onChanged={() => {
              products.reload();
              subscriptions.reload();
            }}
          />
        ))
      )}
      {page.controls(products.data.total)}
    </>
  );
}

/** Exported for `ui/test/render.test.tsx`, which renders it without a control plane. */
export function ProductCard({
  product,
  resources = [],
  subscriptions,
  subscriptionsKnown,
  onChanged,
}: {
  product: Product;
  resources?: Resource[];
  subscriptions: Subscription[];
  subscriptionsKnown: boolean;
  onChanged: () => void;
}) {
  const canEdit = permit("members", product.capabilities, { application: product.applicationId });
  const [editing,setEditing]=useState(false);
  const stored = product.members.map((member) => member.id);
  const [members, setMembers] = useState(stored);
  // Follows the product, with what was added and removed here applied to it: seeded once, saving wrote an
  // old list over a change made in another window.
  const [seeded, setSeeded] = useState(stored);
  if (stored.join() !== seeded.join()) {
    setMembers([
      ...stored.filter((id) => !seeded.includes(id) || members.includes(id)),
      ...members.filter((id) => !seeded.includes(id) && !stored.includes(id)),
    ]);
    setSeeded(stored);
  }
  const action = useAction();
  const removal = useAction();
  const dirty =
    members.length !== product.members.length ||
    members.some((id) => !product.members.some((member) => member.id === id));
  // The control plane refuses a product with open subscriptions (api-subscription-management,
  // "A product is deleted"); said on the control before the attempt rather than as a 409 after it.
  const openCount = subscriptions.filter((row) => ["pending", "activating", "active", "revoking"].includes(row.state)).length;
  const canDelete = first(
    permit("delete", product.capabilities, { application: product.applicationId }),
    blockedBecause(
      openCount > 0,
      `${openCount} open subscription${openCount === 1 ? '' : 's'}. Cancel or revoke them and wait for confirmation to avoid an unexplained 404.`,
    ),
  );

  return (
    <Panel
      title={product.name}
      // It used to open "Owned by application_platform" — a raw id, and a redundant one: the
      // screen only lists products the selected application owns, so the answer was always the
      // application named in the picker two inches away.
      // Open ones: it counted revoked and rejected requests too, so a product nobody uses read "4 subscriptions".
      hint={subscriptionsKnown ? `${openCount} open subscription${openCount === 1 ? "" : "s"} across all environments.` : "Subscriber counts are unavailable."}
    >
      <Notice kind="error">{action.error}</Notice>
      <Notice kind="ok">{action.message}</Notice>

      <p className="product-members">
        {product.members.length === 0 ? "Nothing in this product yet." : product.members.map((member) => {
          const resource = resources.find((row) => row.id === member.id) ?? member;
          // Under the listing of its kind: a product bundles A2A agents and MCP servers too, and a
          // bare `/apis/` link opened an agent under APIs.
          return <Link key={member.id} to={resourceAddress(resource ?? { id: member.id }, product.applicationId)}>{resource?.name ?? member.id}{resource?.apiVersion ? ` · ${resource.apiVersion}` : ""}</Link>;
        })}
      </p>
      <details className="product-editor" onToggle={event=>setEditing(event.currentTarget.open)}>
        <summary>Edit what is in this product{dirty ? " · Unsaved changes" : ""}</summary>
        {editing && <MemberPicker
          id={`members-${product.id}`}
          label="In this product"
          applicationId={product.applicationId}
          selected={members}
          disabled={!canEdit.enabled}
          onChange={setMembers}
        />}
        <p className="muted small">
          Removing one stops every subscriber from calling it at the next gateway poll.
        </p>
        <Action
          permission={canEdit}
          className="primary"
          busy={action.busy || !dirty}
          onClick={async () => {
            await action.run(
              () => api.put(`/api/products/${product.id}/members`, { resourceIds: members, was: stored }),
              "Saved. Subscribers see the change at the next gateway poll.",
            );
            // Refused as well: the reason is most often a list changed elsewhere, which this reads.
            onChanged();
          }}
        >
          Save the contents
        </Action>
      </details>

      {subscriptionsKnown && subscriptions.length > 0 && (
        <>
          <h3 className="section-sub">Who has subscribed</h3>
          <table>
            <thead>
              <tr>
                <th>Application</th>
                <th>Environment</th>
                <th>State</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {subscriptions.map((subscription) => (
                <tr key={subscription.id}>
                  <td>{subscription.applicationName ?? subscription.applicationId}</td>
                  <td>
                    <span className="chip">{envLabel(subscription.environment)}</span>
                  </td>
                  <td>
                    <StatusChip chip={subscriptionChip(subscription.state, subscription.suspended)} />
                  </td>
                  <td className="right">
                    {/* It said "Withdraw it →" and did not withdraw anything: it opens the
                        subscription, where withdrawing is one of several things you can do. A
                        control names what it does. */}
                    <Link to={publisherSubscriptionAddress(product.applicationId, subscription.id)}>Open →</Link>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}

      {/* The endpoint existed and nothing offered it, so an empty bundle could only be left lying
          in the catalogue. Typed, like every other delete of a named object. */}
      <DangerZone
        what={`Delete ${product.name}`}
        name={product.name}
        consequence="It disappears from the catalogue. What is in it is not affected."
        permission={canDelete}
        busy={removal.busy}
        error={removal.error}
        onConfirm={async () => {
          const ok = await removal.run(() => api.del(`/api/products/${product.id}`));
          if (ok) onChanged();
        }}
      />
    </Panel>
  );
}

function NewProduct({
  taken,
  applicationId,
  onCreated,
}: {
  applicationId: string;
  taken: string[];
  onCreated: () => void;
}) {
  const [name, setName] = useState("");
  const [selected, setSelected] = useState<string[]>([]);
  const action = useAction();
  const problem = nameError(name) ?? (taken.includes(name) ? "A product with this name already exists. Choose another name." : null);

  return (
    <Panel
      title="Create a product"
      hint="A subscription gives access to every resource in this product in the requested environment."
    >
      <Notice kind="error">{action.error}</Notice>
      <TextField
        inputId="new-product-name"
        label="Name"
        value={name}
        onChange={setName}
        placeholder="orders-product"
        hint={NAME_HINT} error={name ? problem : null} pattern={NAME_PATTERN} maxLength={61}
      />
      <MemberPicker
        id="new-product-members"
        label="What to include"
        applicationId={applicationId}
        selected={selected}
        onChange={setSelected}
      />
      <div className="native-actions">
        <button
          className="btn primary"
          disabled={action.busy || Boolean(problem)}
          onClick={async () => {
            if (problem) return;
            const ok = await action.run(() =>
              api.post("/api/products", { name, applicationId, resourceIds: selected }),
            );
            if (ok) {
              setName("");
              setSelected([]);
              onCreated();
            }
          }}
        >
          Create product
        </button>
      </div>
    </Panel>
  );
}
