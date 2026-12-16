import { api, type EnvironmentsView, type FleetHealth, type Meta, type User } from "../api";
import { Digest, EmptyState, envLabel, Link, Notice, Panel, Skeleton, StatusChip, useAsync } from "../components";
import { gatewaySyncChip, PAUSED_CHIP, plural, tlsHandshakeSummary } from "../lib/status";
import { ReplicaTable } from "./GatewayParts";

/**
 * Health Status's administrators' detail: what each environment's gateways are *doing*. Nothing on
 * this screen changes the estate — adding a gateway, publishing its hostname and minting a
 * replica's token live on the admin **Gateways** screen, because "is it healthy" and "does it
 * exist" are different questions and merging them left the second one with no page of its own.
 *
 * The in-sync flag lags exactly one poll, by design: a replica reports the digest it has
 * *activated*, so the control plane learns about a new config on the poll after the one that
 * delivered it (design section 8.7).
 *
 * Replicas are listed under the gateway they belong to rather than in one table per environment
 * with a "Gateway" column: a disagreement between replicas lives in one gateway, and the
 * environment-wide table made the reader do the grouping.
 */
type Instance = FleetHealth["instances"][number];
type GatewayHealth = FleetHealth["gateways"][number];

function Fleet({ environment }: { environment: string }) {
  const health = useAsync(
    () => api.get<FleetHealth>(`/api/targets/${environment}/health`),
    [environment],
  );
  const fleet = health.data;

  return (
    <Panel
      title={envLabel(environment)}
      className="replica-environment"
      actions={
        fleet && (
          <div className="native-actions">
            {/* "In sync" counts every replica that has not been revoked, not only the ones
                answering. Counting only the live ones let a killed replica improve the headline
                (finding 10). */}
            <StatusChip
              chip={gatewaySyncChip({
                inSync: fleet.inSync,
                expectedReplicas: fleet.expectedInstances,
                behindReplicas: fleet.behindInstances,
              })}
            />
            <span className="chip">
              {fleet.liveInstances} of {plural(fleet.expectedInstances, "replica")} answering
            </span>
          </div>
        )
      }
    >
      <Notice kind="error">{health.error}</Notice>
      {!fleet && !health.error && <Skeleton rows={3} />}
      {fleet && (
        <>
          <p className="muted small">
            {plural(fleet.routes, "route")} · {plural(fleet.subscriptions, "subscription")}
          </p>
          {/* One section per gateway: an environment can be served from several localities, and a
              disagreement between replicas lives in one of them rather than in the environment. */}
          {fleet.gateways.map((gateway) => (
            <GatewaySection
              key={gateway.name}
              environment={environment}
              gateway={gateway}
              instances={fleet.instances.filter((instance) => instance.gateway === gateway.name)}
            />
          ))}
        </>
      )}
    </Panel>
  );
}

function GatewaySection({
  environment,
  gateway,
  instances,
}: {
  environment: string;
  gateway: GatewayHealth;
  instances: Instance[];
}) {
  // The same test ReplicaTable uses to decide whether it draws the TLS column, so the hint below
  // appears exactly when the column does.
  const direct = instances.some((instance) => tlsHandshakeSummary(instance.process?.tlsHandshakes) !== null);
  return (
    <section className="workspace-section">
      <h4>
        {/* The page for this gateway is where its replicas are minted and its settings are read. */}
        <Link to={`/gateways/${environment}/${gateway.name}`}>{gateway.name}</Link>
        {gateway.label ? ` · ${gateway.label}` : ""}
      </h4>
      <div className="row wrap">
        <StatusChip chip={gatewaySyncChip(gateway)} />
        {gateway.paused && <StatusChip chip={PAUSED_CHIP} />}
        <span className="chip">{plural(gateway.routes, "route")}</span>
        <span className="muted small">
          config <Digest value={gateway.configDigest} />
        </span>
      </div>
      <p className="hint">
        {gateway.addresses.length > 0 ? (
          <>
            Published at{" "}
            {gateway.addresses.map((address, index) => (
              <span key={address.url}>
                {index > 0 ? " and " : ""}
                <code>{address.url}</code> ({address.network})
              </span>
            ))}
            .
          </>
        ) : (
          <>
            No published address, so consumers have no URL for the APIs on it.{" "}
            <Link to="/gateways">Add one on Gateways</Link>.
          </>
        )}
      </p>

      {/* Against its own gateway's document, not the environment's: an on-premise replica serving a
          subset is current, not behind. */}
      {instances.length === 0 ? (
        <EmptyState
          title="No replicas registered"
          detail="Nothing serves this gateway until a replica is started with a minted token."
          action={
            <Link className="btn" to={`/gateways/${environment}/${gateway.name}`}>
              Mint a token on the gateway's page
            </Link>
          }
        />
      ) : (
        <div className="diagnostic-scroll" role="region" aria-label={`Replicas for ${gateway.name} in ${envLabel(environment)}`} tabIndex={0}>
          <ReplicaTable digest={gateway.configDigest} instances={instances} />
        </div>
      )}
      {/* Said under the table, not only in the header's tooltip, which a keyboard or a touch screen
          never shows — and the counts are cumulative, so two replicas started a month apart are not
          comparable without knowing that. */}
      {direct && instances.length > 0 && (
        <p className="hint">
          TLS key exchange counts this replica's direct TLS handshakes since it last started.
          Post-quantum only would refuse every classical one; choose it on{" "}
          <Link to="/gateway-settings">Gateway settings</Link>.
        </p>
      )}
    </section>
  );
}

/**
 * The rate-limit arithmetic, read from the fleet rather than from the session's cached meta.
 *
 * An aside rather than a card. It is reference — the same sentence every time, true whether or not
 * anything is wrong — and as a panel of its own at the foot of a status page it had the same weight
 * as "what each replica is running", which is the thing somebody came here to read. It is handed
 * the inventory the screen already read rather than asking for it a second time, so one failure is
 * one banner.
 */
function RateLimitArithmetic({ items }: { items: EnvironmentsView["items"] }) {
  const serving = items.filter(item => item.liveInstances > 0);
  if (!serving.length) return null;
  return (
    <details className="page-aside">
      <summary>How a rate limit adds up</summary>
      <p className="hint">
        Rate limiting is counted per replica, with no coordination between them, so the ceiling
        across a fleet is <code>calls × replicas</code>:
      </p>
      <ul>
        {serving.map((item) => (
          <li key={item.environment}>
            <strong>{envLabel(item.environment)}</strong>: {item.liveInstances} replica
            {item.liveInstances === 1 ? "" : "s"} answering of {item.instances} — a limit of{" "}
            <code>N</code> calls admits up to <code>N × {item.liveInstances}</code> across the
            fleet right now.
          </li>
        ))}
      </ul>
    </details>
  );
}

// `meta` and `user` are the screen registry's props; the detail is administrators' only, so there
// is no second audience to phrase anything for.
export function GatewayView(_props: { meta: Meta; user: User }) {
  const environments = useAsync(() => api.get<EnvironmentsView>("/api/environments"), []);
  const items = environments.data?.items ?? [];

  return (
    <>
      <header className="page">
        <div>
          {/* Named for what it shows rather than for the screen it sits on: the shell already
              renders "Health Status" above it, and a second heading with the same words reads as
              the page having started over. This is the detail underneath the summary. */}
          <h2>What each replica is running</h2>
          <p className="muted">
            Which configuration each replica has applied, and anything it refused. A replica keeps
            serving its last good configuration through a control-plane outage; a revoked token
            stops it at the next poll.
          </p>
        </div>
      </header>

      <Notice kind="error">{environments.error}</Notice>
      {environments.loading && !environments.data && <Skeleton rows={3} />}
      {items.map((item) =>
        item.hasTarget ? (
          <Fleet key={item.environment} environment={item.environment} />
        ) : (
          <Panel key={item.environment} title={envLabel(item.environment)}>
            <EmptyState
              title={`No gateway in ${envLabel(item.environment)}`}
              detail="Nothing published to this environment is served until a gateway exists."
              action={
                <Link className="btn" to="/gateways">
                  Add a gateway
                </Link>
              }
            />
          </Panel>
        ),
      )}

      {environments.data && <RateLimitArithmetic items={items} />}
    </>
  );
}
