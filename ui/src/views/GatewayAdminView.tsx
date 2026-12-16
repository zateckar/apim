import { httpUrlError } from "../lib/form-validation";
import * as I from "../portal/icons";
import { ReadinessButton } from "../portal/objectives";
import { useState } from "react";
import { api, type GatewayRow } from "../api";
import {
  DangerZone,
  EmptyState,
  envLabel,
  Link,
  Modal,
  Notice,
  Panel,
  Skeleton,
  StatusChip,
  TextField,
  useAction,
  useAsync,
} from "../components";
import { ALLOWED } from "../lib/capabilities";
import { PAUSED_CHIP } from "../lib/status";
import { Address, EditGatewayButton, NAME_HINT, NAME_RULE, PauseControl } from "./GatewayParts";

/**
 * Gateway management (admin).
 *
 * The model this screen makes visible, because until now nothing did:
 *
 *  - **A gateway** serves one environment in one locality — a managed one in the cloud, an
 *    on-premise one in a data centre — and an environment may have several. It has one or two
 *    *published addresses*: the TLS-terminating L7 reverse proxy in front of it, and, where the
 *    same deployment answers on a second DNS name reachable only from inside, that one too. Those
 *    addresses are what every API URL in this portal is built from.
 *  - **A replica** is one process behind that proxy. Replicas are how a gateway scales and are an
 *    operational fact, not an address: a consumer given a replica's URL is holding something that
 *    stops working the next time the fleet is resized. They are listed, minted and revoked on the
 *    gateway's own page, and nobody else is shown them at all.
 *
 * Health lives on its own screen, and what one gateway is running lives on that gateway's page. This
 * one is where a gateway comes into existence, gets its addresses, is paused and removed, and where
 * each one is opened from.
 *
 * Every change is behind a button that opens a dialog. The screen used to draw each gateway's
 * address form and a mint form open, always, so a page an administrator came to *read* was three
 * editable boxes per gateway, and a pause — which holds every deployment to that gateway — was one
 * unconfirmed click beside Save.
 */
interface GatewayList {
  items: GatewayRow[];
  environments: string[];
}

export function GatewayAdminView() {
  const gateways = useAsync(() => api.get<GatewayList>("/api/gateways"), []);
  const environments = gateways.data?.environments ?? [];
  const [adding, setAdding] = useState<string | null>(null);

  return (
    <>
      {/* No heading: the shell renders the screen's title and its one-line purpose from the route
          table, and repeating the title here reads as the page having started over. */}
      <header className="page">
        <div>
          <p className="muted">
            A resource says which of an environment's gateways it answers on. Whether each one is
            healthy and up to date is on <Link to="/fleet">Health Status</Link>; open a gateway to
            see its replicas and the settings in force for it.
          </p>
        </div>
      </header>

      <Notice kind="error">{gateways.error}</Notice>
      {gateways.loading && !gateways.data && <Skeleton rows={4} />}
      {environments.map((environment) => {
        const rows = (gateways.data?.items ?? []).filter((g) => g.environment === environment);
        return (
          <section key={environment} className="gateway-env">
            <div className="page-toolbar">
              <h3>{envLabel(environment)}</h3>
              <ReadinessButton environment={environment} />
            </div>
            {rows.length === 0 ? (
              <EmptyState
                title={`No gateway in ${envLabel(environment)}`}
                detail="Nothing promoted to this environment is served until a gateway exists, and there is no address to publish for it."
                action={
                  <button className="btn primary" onClick={() => setAdding(environment)}>
                    <I.Plus /> Add a gateway
                  </button>
                }
              />
            ) : (
              <>
                {rows.map((row) => (
                  <Gateway key={row.id} row={row} onChanged={gateways.reload} />
                ))}
                <button className="btn" onClick={() => setAdding(environment)}>
                  <I.Plus /> Add a gateway to {envLabel(environment)}
                </button>
              </>
            )}
          </section>
        );
      })}

      {adding && (
        <AddGateway
          environment={adding}
          taken={(gateways.data?.items ?? []).filter((g) => g.environment === adding).map((g) => g.name)}
          close={() => setAdding(null)}
          onChanged={gateways.reload}
        />
      )}
    </>
  );
}

function AddGateway({
  environment,
  taken,
  close,
  onChanged,
}: {
  environment: string;
  taken: string[];
  close: () => void;
  onChanged: () => void;
}) {
  const action = useAction();
  const [name, setName] = useState("");
  const [label, setLabel] = useState("");
  const [publicUrl, setPublicUrl] = useState("");
  const [intranetUrl, setIntranetUrl] = useState("");

  const nameProblem = !NAME_RULE.test(name.trim()) ? `Use ${NAME_HINT.toLowerCase()}` : taken.includes(name.trim()) ? "This gateway name is already used in this environment." : null;
  const invalid = Boolean(nameProblem || httpUrlError(publicUrl, true) || httpUrlError(intranetUrl, true));

  return (
    <Modal title={`Add a gateway to ${envLabel(environment)}`} close={close}>
      <TextField
        label="Name"
        value={name}
        onChange={setName}
        error={name ? nameProblem : null}
        maxLength={32}
        placeholder="managed"
        hint={`${NAME_HINT} Use the same name in every environment this gateway exists in: a publish carries it along the promotion chain.${taken.length > 0 ? ` Already taken here: ${taken.join(", ")}.` : ""}`}
      />
      <TextField label="Locality (optional)" value={label} onChange={setLabel} placeholder="Mladá Boleslav" hint="Where this deployment physically is, so it can be told apart by more than its name." />
      <TextField label="Internet address (optional)" type="url" value={publicUrl} onChange={setPublicUrl} error={httpUrlError(publicUrl, true)} placeholder="https://gateway.example.com" />
      <TextField label="Intranet address (optional)" type="url" value={intranetUrl} onChange={setIntranetUrl} error={httpUrlError(intranetUrl, true)} placeholder="https://gateway.internal" />
      <p className="hint">
        It starts empty: nothing already published in {envLabel(environment)} moves onto it. Each resource
        arrives here when somebody publishes or promotes it onto this gateway.
      </p>
      <Notice kind="error">{action.error}</Notice>
      <div className="native-actions">
        <button className="btn" onClick={close}>
          Cancel
        </button>
        <button
          className="btn primary"
          disabled={action.busy || invalid}
          onClick={async () => {
            const ok = await action.run(() =>
              api.post("/api/gateways", {
                environment,
                name: name.trim(),
                label: label.trim() || null,
                publicUrl: publicUrl.trim() || null,
                intranetUrl: intranetUrl.trim() || null,
              }),
            );
            if (ok) {
              onChanged();
              close();
            }
          }}
        >
          Add gateway
        </button>
      </div>
    </Modal>
  );
}

/**
 * One gateway in the list: its addresses and counts, and the controls that belong to the gateway as
 * a whole. Its replicas are not drawn here — they are on the gateway's own page, which is what the
 * title's "Open" link goes to.
 */
function Gateway({ row, onChanged }: { row: GatewayRow; onChanged: () => void }) {
  const remove = useAction();

  return (
    <Panel
      title={`${row.name}${row.label ? ` · ${row.label}` : ""}`}
      actions={
        <div className="native-actions">
          {row.paused && <StatusChip chip={PAUSED_CHIP} />}
          <Link
            className="btn sm"
            to={`/gateways/${row.environment}/${row.name}`}
            ariaLabel={`Open ${row.name} in ${envLabel(row.environment)}`}
          >
            Open
          </Link>
          <EditGatewayButton row={row} onChanged={onChanged} />
        </div>
      }
    >
      <dl className="kv">
        <dt>Internet address</dt>
        <dd>{row.publicUrl ? <Address url={row.publicUrl} /> : <span className="muted">Not published</span>}</dd>
        <dt>Intranet address</dt>
        <dd>{row.intranetUrl ? <Address url={row.intranetUrl} /> : <span className="muted">None</span>}</dd>
        <dt>Resources published</dt>
        <dd>{row.published}</dd>
        <dt>Replicas answering</dt>
        <dd>
          {row.liveReplicas} of {row.replicas}
          <span className="muted"> · at most {row.maxReplicas}</span>
        </dd>
      </dl>
      {row.addresses.length === 0 && (
        <Notice kind="warn">
          This gateway has no published address, so the portal has no URL to give consumers for the
          resources on it. Edit it to add one.
        </Notice>
      )}

      {/* Resuming is the safe direction — held changes go out, nothing stops — so it is one click. */}
      <PauseControl row={row} onChanged={onChanged} />

      <DangerZone
        what={`Remove the ${row.name} gateway from ${envLabel(row.environment)}`}
        name={row.name}
        consequence="Everything published on this gateway stops being served there. It is refused while any replica is un-revoked or any resource is still published on it."
        permission={ALLOWED}
        busy={remove.busy}
        error={remove.error}
        onConfirm={async () => {
          const ok = await remove.run(() => api.del(`/api/gateways/${row.environment}/${row.name}`));
          if (ok) onChanged();
        }}
      />
    </Panel>
  );
}
