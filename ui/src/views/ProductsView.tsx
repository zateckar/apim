import { nameError, NAME_HINT, NAME_PATTERN } from "../lib/form-validation";
import { listAll } from "../portal/client";
import { useState } from "react";
import type { Session } from "../App";
import { api, type Product, type Resource, type Subscription } from "../api";
import {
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
  resources,
  selected,
  disabled,
  onChange,
}: {
  id: string;
  label: string;
  resources: Resource[];
  selected: string[];
  disabled?: boolean;
  onChange: (next: string[]) => void;
}) {
  if (resources.length === 0) {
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
          {selected.length} of {resources.length} selected
        </span>
      </div>
      <div className="pick-list-scroll">
        {resources.map((resource) => {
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
    </div>
  );
}
export function ProductsView({ session }: { session: Session }) {
  const [creating, setCreating] = useState(false);
  const products = useAsync(() => listAll<Product>("/api/products"), []);
  const resources = useAsync(() => listAll<Resource>("/api/resources?application=mine"), []);
  const subscriptions = useAsync(() => api.get<{ items: Subscription[] }>("/api/subscriptions"), []);

  // `resources` feeds the members picker and `subscriptions` the counts; either failing leaves a
  // screen that looks like an owner with no APIs and no subscribers, which is a different story.
  if (products.error || resources.error) {
    return <Notice kind="error">{products.error ?? resources.error}</Notice>;
  }
  if (!products.data || !resources.data) return <Skeleton rows={5} />;
  const shown = products.data.items.filter(product => product.applicationId === session.application);

  return (
    <>
      <div className="page-toolbar">
        <span className="muted">{shown.length} {shown.length === 1 ? "product" : "products"}</span>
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
          resources={resources.data.items.filter(r => r.applicationId === session.application)}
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
            resources={resources.data!.items.filter(r => r.applicationId === session.application)}
            subscriptions={(subscriptions.data?.items ?? []).filter(
              (row) => row.productId === product.id,
            )}
            subscriptionsKnown={subscriptions.data !== null && !subscriptions.error}
            onChanged={() => {
              products.reload();
              subscriptions.reload();
            }}
          />
        ))
      )}


    </>
  );
}

/** Exported for `ui/test/render.test.tsx`, which renders it without a control plane. */
export function ProductCard({
  product,
  resources,
  subscriptions,
  subscriptionsKnown,
  onChanged,
}: {
  product: Product;
  resources: Resource[];
  subscriptions: Subscription[];
  subscriptionsKnown: boolean;
  onChanged: () => void;
}) {
  const canEdit = permit("members", product.capabilities, { application: product.applicationId });
  const [members, setMembers] = useState(product.members.map((member) => member.id));
  const action = useAction();
  const removal = useAction();
  const dirty =
    members.length !== product.members.length ||
    members.some((id) => !product.members.some((member) => member.id === id));
  // The control plane refuses a product with active subscriptions (api-subscription-management,
  // "A product is deleted"); said on the control before the attempt rather than as a 409 after it.
  const active = subscriptions.filter((row) => row.state === "active").length;
  const canDelete = first(
    permit("delete", product.capabilities, { application: product.applicationId }),
    blockedBecause(
      active > 0,
      `${active} active subscription${active === 1 ? "" : "s"} still use${active === 1 ? "s" : ""} it. Revoke ${active === 1 ? "it" : "them"} first — their next call would become an unexplained 404.`,
    ),
  );

  return (
    <Panel
      title={product.name}
      // It used to open "Owned by application_platform" — a raw id, and a redundant one: the
      // screen only lists products the selected application owns, so the answer was always the
      // application named in the picker two inches away.
      hint={subscriptionsKnown ? `${subscriptions.length} subscription${subscriptions.length === 1 ? "" : "s"} across all environments.` : "Subscriber counts are unavailable."}
    >
      <Notice kind="error">{action.error}</Notice>
      <Notice kind="ok">{action.message}</Notice>

      <p className="product-members">
        {product.members.length === 0 ? "Nothing in this product yet." : product.members.map((member) => {
          const resource = resources.find((row) => row.id === member.id);
          // Under the listing of its kind: a product bundles A2A agents and MCP servers too, and a
          // bare `/apis/` link opened an agent under APIs.
          return <Link key={member.id} to={resourceAddress({ id: member.id, kind: resource?.kind }, product.applicationId)}>{resource?.name ?? member.id}{resource?.apiVersion ? ` · ${resource.apiVersion}` : ""}</Link>;
        })}
      </p>
      <details className="product-editor">
        <summary>Edit what is in this product{dirty ? " · Unsaved changes" : ""}</summary>
        <MemberPicker
          id={`members-${product.id}`}
          label="In this product"
          resources={resources}
          selected={members}
          disabled={!canEdit.enabled}
          onChange={setMembers}
        />
        <p className="muted small">
          Removing one stops every subscriber from calling it at the next gateway poll.
        </p>
        <Action
          permission={canEdit}
          className="primary"
          busy={action.busy || !dirty}
          onClick={async () => {
            const ok = await action.run(
              () => api.put(`/api/products/${product.id}/members`, { resourceIds: members }),
              "Saved. Subscribers see the change at the next gateway poll.",
            );
            if (ok) onChanged();
          }}
        >
          Save the contents
        </Action>
      </details>

      <h4 className="section-sub">Who has subscribed</h4>
      {!subscriptionsKnown ? <p className="muted">Subscriptions have not been loaded.</p> : subscriptions.length === 0 ? (
        <p className="muted small">
          Nobody yet. It appears in the <Link to="/catalog">Catalog</Link> for anybody allowed to see
          what is in it.
        </p>
      ) : (
        <>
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
                    <StatusChip chip={subscriptionChip(subscription.state)} />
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
  resources,
  onCreated,
}: {
  applicationId: string;
  taken: string[];
  resources: Resource[];
  onCreated: () => void;
}) {
  const [name, setName] = useState("");
  const [selected, setSelected] = useState<string[]>([]);
  const action = useAction();
  const problem = nameError(name) ?? (taken.includes(name) ? "A product with this name already exists. Choose another name." : null);

  return (
    <Panel
      title="Create a product"
      hint="Bundle what a consumer would want together. One subscription, one key, everything in it."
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
        resources={resources}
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
