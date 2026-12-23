import { useState } from "react";
import { httpUrlError } from "../lib/form-validation";
import { formatDateTime } from "../lib/datetime";
import * as I from "../portal/icons";
import { api, type FleetHealth, type GatewayRow } from "../api";
import {
  ReadNotice,
  CopyButton,
  Digest,
  DangerZone,
  EmptyState,
  envLabel,
  Modal,
  Notice,
  Skeleton,
  StatusChip,
  TextField,
  useAction,
  useAsync,
  IconButton,
} from "../components";
import { ALLOWED } from "../lib/capabilities";
import { replicaChip, tlsHandshakeSummary } from "../lib/status";

/**
 * The pieces more than one gateway screen draws: the replica table (on Health Status and on a
 * gateway's own page), minting and revoking replicas, editing a gateway's addresses, and pausing
 * its deployments. They were written inside the Gateways screen and copied into Health Status's
 * per-gateway table; one copy here means the two places cannot disagree about what a replica is
 * called, which chip it wears or what a pause holds.
 *
 * This is a domain module, not a second component vocabulary: the generic pieces (`Notice`,
 * `Panel`, `Modal`, `DangerZone`, the async hooks) still come from `components.tsx`.
 */

/** The gateway and replica name rule, as the control plane enforces it. */
export const NAME_RULE = /^[a-z0-9][a-z0-9-]{0,31}$/;
export const NAME_HINT = "1–32 lowercase letters, digits or hyphens.";

export type Instance = FleetHealth["instances"][number];

/** A published address, and the button that copies it — it is about to be pasted into a proxy or a ticket. */
export function Address({ url }: { url: string }) {
  return (
    <span className="copy-row">
      <code>{url}</code>
      <CopyButton value={url} what={url} />
    </span>
  );
}

/** Why a replica refused its document, when it has said so on the poll. */
export function refusal(instance: Pick<Instance, "process">): string | null {
  const blocked = instance.process?.activationBlocked;
  return typeof blocked === "string" ? blocked : null;
}

/**
 * One gateway's replicas, one row each: the config digest it has activated, when it was last seen,
 * its request count, its key-exchange mix where it terminates TLS itself, and its state. `digest` is
 * the gateway's own document, not the environment's: an on-premise replica serving a subset is
 * current, not behind. With `onRevoke`, each live replica gets a Revoke button.
 */
export function ReplicaTable({
  digest,
  instances,
  onRevoke,
}: {
  digest?: string;
  instances: Instance[];
  onRevoke?: (instance: Instance) => void;
}) {
  // Only where a replica terminates TLS itself; behind a proxy the handshake is the proxy's and
  // there is nothing to show.
  const direct = instances.some((instance) => tlsHandshakeSummary(instance.process?.tlsHandshakes) !== null);
  return (
    <table>
      <thead>
        <tr>
          <th>Replica</th>
          <th>Active config</th>
          <th>Last seen</th>
          <th>Requests</th>
          {direct && <th title="Direct TLS handshakes since the replica started, by key exchange">TLS key exchange</th>}
          <th>State</th>
          {onRevoke && <th />}
        </tr>
      </thead>
      <tbody>
        {instances.map((instance) => {
          // Why it is behind, rather than leaving it looking merely slow to converge: a config whose
          // artifacts or certificates are not available is never activated, and the replica keeps
          // serving the last good one (plan `[R1-21]`).
          const refused = refusal(instance);
          const held=instance.process?.telemetrySeriesHeld;
          const limit=instance.process?.telemetrySeriesLimit;
          const queued=instance.process?.quotaReportQueued;
          const age=instance.process?.quotaReportAgeMs;
          return (
            <tr key={instance.id}>
              <td>{instance.name}</td>
              <td>
                <Digest value={instance.configDigest} />
                {refused && <p className="field-error">Not activated: {refused}</p>}
                {typeof held==="number" && typeof limit==="number" && held>=limit && (
                  <p className="field-error">Telemetry at capacity · {held.toLocaleString()} series held</p>
                )}
                {typeof queued==="number" && queued>0 && typeof age==="number" && age>=5000 && (
                  <p className="muted small">{queued.toLocaleString()} quota updates queued for {Math.floor(age/1000)} s</p>
                )}
              </td>
              <td className="muted">{instance.lastSeenAt ? formatDateTime(instance.lastSeenAt) : "never"}</td>
              <td className="muted">
                {(instance.process?.requestsTotal as number | undefined)?.toLocaleString() ?? "—"}
              </td>
              {/* Not muted: the classical count is the figure somebody reads before choosing
                  post-quantum only, and grey made it the quietest thing on the row. */}
              {direct && <td>{tlsHandshakeSummary(instance.process?.tlsHandshakes) ?? "—"}</td>}
              <td>
                <StatusChip
                  chip={replicaChip({
                    revoked: instance.revoked,
                    stale: instance.stale,
                    current: instance.configDigest === digest,
                    refused,
                  })}
                />
              </td>
              {onRevoke && (
                <td>
                  {!instance.revoked && (
                    <button className="btn sm danger" onClick={() => onRevoke(instance)}>
                      Revoke…
                    </button>
                  )}
                </td>
              )}
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

/** Edit a gateway's addresses and locality: a dialog behind a button, so a page is read rather than edited in place. */
export function EditGatewayButton({
  row,
  onChanged,
}: {
  row: GatewayRow;
  onChanged: () => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <IconButton icon={I.Edit} label={`Edit gateway ${row.name}`} onClick={() => setOpen(true)} />
      {open && <EditGateway row={row} close={() => setOpen(false)} onChanged={onChanged} />}
    </>
  );
}

function EditGateway({ row, close, onChanged }: { row: GatewayRow; close: () => void; onChanged: () => void }) {
  const action = useAction();
  const [publicUrl, setPublicUrl] = useState(row.publicUrl ?? "");
  const [intranetUrl, setIntranetUrl] = useState(row.intranetUrl ?? "");
  const [label, setLabel] = useState(row.label ?? "");

  const dirty =
    (row.publicUrl ?? "") !== publicUrl ||
    (row.intranetUrl ?? "") !== intranetUrl ||
    (row.label ?? "") !== label;
  const addressChanged = (row.publicUrl ?? "") !== publicUrl || (row.intranetUrl ?? "") !== intranetUrl;

  return (
    <Modal title={`Edit ${row.name} in ${envLabel(row.environment)}`} close={close}>
      <TextField
        label="Internet address (optional)"
        type="url"
        value={publicUrl}
        onChange={setPublicUrl}
        error={httpUrlError(publicUrl, true)}
        placeholder="https://gateway.example.com"
        hint="The reverse proxy in front of this gateway's replicas: an origin with an optional path prefix, no query string."
      />
      <TextField
        label="Intranet address (optional)"
        type="url"
        value={intranetUrl}
        onChange={setIntranetUrl}
        error={httpUrlError(intranetUrl, true)}
        placeholder="https://gateway.internal"
        hint="The same gateway's inside-only name, if it has one. An API published here is reachable at both."
      />
      <TextField label="Locality (optional)" value={label} onChange={setLabel} placeholder="Mladá Boleslav" hint="Where this deployment physically is." />
      {addressChanged && (
        <Notice kind="warn">
          Every API URL the portal shows consumers for this gateway is built from these addresses, so
          saving changes what they are told to call. It does not move any traffic by itself.
        </Notice>
      )}
      <Notice kind="error">{action.error}</Notice>
      <div className="native-actions">
        <button className="btn" onClick={close}>
          Cancel
        </button>
        <button
          className="btn primary"
          disabled={action.busy || !dirty || Boolean(httpUrlError(publicUrl, true) || httpUrlError(intranetUrl, true))}
          onClick={async () => {
            const ok = await action.run(() =>
              api.patch(`/api/gateways/${row.environment}/${row.name}`, {
                publicUrl: publicUrl.trim() || null,
                intranetUrl: intranetUrl.trim() || null,
                label: label.trim() || null,
              }),
            );
            if (ok) {
              onChanged();
              close();
            }
          }}
        >
          <I.Save /> Save changes
        </button>
      </div>
    </Modal>
  );
}

/**
 * Pause or resume one gateway's deployments. Resuming is one click, because it is the safe direction:
 * held changes go out and nothing stops. Pausing asks first.
 */
export function PauseControl({ row, onChanged }: { row: GatewayRow; onChanged: () => void }) {
  const resume = useAction();
  const [pausing, setPausing] = useState(false);
  return (
    <>
      <div className="native-actions">
        {row.paused ? (
          <button
            className="btn sm"
            disabled={resume.busy}
            onClick={async () => {
              const ok = await resume.run(() =>
                api.patch(`/api/gateways/${row.environment}/${row.name}`, { paused: false }),
              );
              if (ok) onChanged();
            }}
          >
            Resume deployments
          </button>
        ) : (
          <button className="btn sm" onClick={() => setPausing(true)}>
            Pause deployments…
          </button>
        )}
      </div>
      <Notice kind="error">{resume.error}</Notice>
      {pausing && <PauseGateway row={row} close={() => setPausing(false)} onChanged={onChanged} />}
    </>
  );
}

/**
 * Pausing holds every deployment that includes this gateway — and, because a change published on
 * two gateways must not land on one of them (control-plane-surface, "The environment cannot take
 * the change"), every change that names it alongside another. That is a consequence worth one
 * sentence and a second click; it is not a deletion, so it does not ask for the name.
 */
function PauseGateway({ row, close, onChanged }: { row: GatewayRow; close: () => void; onChanged: () => void }) {
  const action = useAction();
  return (
    <Modal title={`Pause deployments to ${row.name}?`} close={close}>
      <p>
        {row.name} keeps serving what it already has. Publishes, policy changes and promotions in{" "}
        {envLabel(row.environment)} that include it are held until it is resumed, and then continue
        on their own.
      </p>
      <Notice kind="error">{action.error}</Notice>
      <div className="native-actions">
        <button className="btn" onClick={close}>
          Keep deploying
        </button>
        <button
          className="btn primary"
          disabled={action.busy}
          onClick={async () => {
            const ok = await action.run(() =>
              api.patch(`/api/gateways/${row.environment}/${row.name}`, { paused: true }),
            );
            if (ok) {
              onChanged();
              close();
            }
          }}
        >
          Pause deployments
        </button>
      </div>
    </Modal>
  );
}

/**
 * The replicas behind one gateway, with mint and revoke: mint a token, watch it converge, revoke it.
 * It reads the environment's health itself, and filters it to this gateway, because that endpoint
 * answers for the whole environment.
 */
export function Replicas({ row, onChanged }: { row: GatewayRow; onChanged: () => void }) {
  const { environment, name: gateway, maxReplicas: max } = row;
  const health = useAsync(
    () => api.get<FleetHealth>(`/api/targets/${environment}/health`),
    [environment],
    environment,
  );
  const [minting, setMinting] = useState(false);
  const [revoking, setRevoking] = useState<Instance | null>(null);

  const instances = (health.data?.instances ?? []).filter((i) => i.gateway === gateway);
  const digest = health.data?.gateways.find((g) => g.name === gateway)?.configDigest;
  const liveCount = instances.filter((i) => !i.revoked).length;
  const atCeiling = liveCount >= max;
  const refresh = () => {
    health.reload();
    onChanged();
  };

  return (
    <>
      {/* A failed read is not a gateway without replicas: "Nothing serves this gateway" was said of
          one that was serving (review 2026-12-23 §M21). */}
      <ReadNotice read={health} />
      {!health.data ? (
        !health.error && <Skeleton rows={2} />
      ) : instances.length === 0 ? (
        <EmptyState
          title="No replicas yet"
          detail="Nothing serves this gateway until a replica is started with a token minted here."
          action={
            <button className="btn primary" disabled={Boolean(health.error)} onClick={() => setMinting(true)}>
              Mint a replica token
            </button>
          }
        />
      ) : (
        <>
          <ReplicaTable digest={digest} instances={instances} onRevoke={setRevoking} />
          <div className="row wrap">
            <button className="btn" disabled={atCeiling || Boolean(health.error)} onClick={() => setMinting(true)}>
              Mint a replica token
            </button>
            {/* Disabled with the reason beside it, not only in a tooltip (plan §9.4). */}
            {atCeiling && (
              <span className="action-reason">
                {gateway} is at its ceiling of {max} replicas; revoke one first.
              </span>
            )}
          </div>
        </>
      )}

      {minting && (
        <MintReplica
          row={row}
          suggested={`${gateway}-${liveCount + 1}`}
          taken={instances.filter((i) => !i.revoked).map((i) => i.name)}
          close={() => setMinting(false)}
          onMinted={refresh}
        />
      )}
      {revoking && (
        <RevokeReplica
          instance={revoking}
          gateway={gateway}
          close={() => setRevoking(null)}
          onRevoked={refresh}
        />
      )}
    </>
  );
}

/**
 * Minting, and the one time the token is ever shown.
 *
 * The token is in the dialog rather than a banner under the table, because a banner outlives the
 * moment it matters and stays on the page for anybody who walks past; closing the dialog is the
 * point after which it is gone. There was no copy button, so a 40-character secret was a
 * triple-click and a hope.
 */
function MintReplica({
  row,
  suggested,
  taken,
  close,
  onMinted,
}: {
  row: GatewayRow;
  suggested: string;
  taken: string[];
  close: () => void;
  onMinted: () => void;
}) {
  const action = useAction();
  const [name, setName] = useState(suggested);
  const [minted, setMinted] = useState<{ name: string; token: string } | null>(null);
  const nameProblem = !NAME_RULE.test(name.trim()) ? `Use ${NAME_HINT.toLowerCase()}` : taken.includes(name.trim()) ? "An active replica already uses this name." : null;

  if (minted) {
    return (
      <Modal title={`Token for ${minted.name}`} close={close}>
        <Notice kind="warn">
          Copy it now. It is not shown again — only its hash is stored — and a lost token means
          revoking this replica and minting another.
        </Notice>
        <div className="copy-row">
          <code>{minted.token}</code>
          <CopyButton value={minted.token} what="the replica token" />
        </div>
        <p className="hint">
          Start the replica with <code>DP_NAME={minted.name}</code> and this token in the file{" "}
          <code>GATEWAY_TOKEN_FILE</code> names (README.md, <em>Enrolling a gateway</em>), then put it
          behind {row.name}'s proxy. Consumers are never given the replica's own address.
        </p>
        <div className="native-actions">
          <button className="btn primary" onClick={close}>
            Done
          </button>
        </div>
      </Modal>
    );
  }

  return (
    <Modal title={`Mint a replica token for ${row.name} in ${envLabel(row.environment)}`} close={close}>
      <TextField label="Replica name" value={name} onChange={setName} hint={NAME_HINT} error={name ? nameProblem : null} maxLength={32} />
      <Notice kind="error">{action.error}</Notice>
      <div className="native-actions">
        <button className="btn" onClick={close}>
          Cancel
        </button>
        <button
          className="btn primary"
          disabled={action.busy || Boolean(nameProblem)}
          onClick={async () => {
            const ok = await action.run(async () =>
              setMinted(
                await api.post<{ name: string; token: string }>(`/api/targets/${row.environment}/instances`, {
                  name: name.trim(),
                  gateway: row.name,
                }),
              ),
            );
            if (ok) onMinted();
          }}
        >
          Mint token
        </button>
      </div>
    </Modal>
  );
}

/** Revoking a replica's token: final, and named, so it is the typed confirmation (plan §9.4). */
function RevokeReplica({
  instance,
  gateway,
  close,
  onRevoked,
}: {
  instance: Instance;
  gateway: string;
  close: () => void;
  onRevoked: () => void;
}) {
  const action = useAction();
  return (
    <Modal title={`Revoke ${instance.name}?`} close={close}>
      <DangerZone
        open
        what={`Revoke ${instance.name}`}
        name={instance.name}
        consequence={`It stops serving ${gateway} at its next poll and cannot be un-revoked; mint a new token to replace it.`}
        permission={ALLOWED}
        busy={action.busy}
        error={action.error}
        onConfirm={async () => {
          const ok = await action.run(() => api.del(`/api/instances/${instance.id}`));
          if (ok) {
            onRevoked();
            close();
          }
        }}
      />
      <div className="native-actions">
        <button className="btn" onClick={close}>
          Keep it
        </button>
      </div>
    </Modal>
  );
}
