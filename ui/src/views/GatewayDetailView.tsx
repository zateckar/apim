import {
  api,
  type GatewayRow,
  type GatewaySettingsModel,
  type SettingDef,
  type SettingSource,
  type SyntheticsMonitor,
  type SyntheticsSnapshot,
} from "../api";
import { GatewayCapacity } from "./GatewayCapacity";
import { ReadNotice, RefreshButton, EmptyState, envLabel, Inline, Link, Notice, PageActions, Panel, Skeleton, StatusChip, useAsync, usePageTitle } from "../components";
import { PAUSED_CHIP } from "../lib/status";
import { nginxSummary } from "../lib/nginx";
import { Address, EditGatewayButton, PauseControl, Replicas } from "./GatewayParts";
import { formatValue, fromLayer } from "./GatewaySettingsView";
import { SimulatedNotice, UptimeRow } from "./UptimeRow";

/**
 * One gateway, on one page (administrators only).
 *
 * The Gateways list says what a gateway *is* — its addresses and its counts. Health Status says
 * whether the environment is serving what was published. The gateway's own page is where the rest of
 * the question is answered for one gateway: where it answers, which replicas are behind it and what
 * each is running, which settings are in force for it and which layer each one came from, how it has
 * been up, and whether its deployments are held. Every section reuses the piece that already draws
 * it elsewhere, so a replica looks the same here as on Health Status.
 *
 * The page reads the endpoints the other screens read, and adds none. A gateway is found in the list
 * `GET /api/gateways` answers, by its environment and name; its settings are the layer resolution
 * `GET /api/gateway-settings` already returns for each gateway; its uptime is the strip Health Status
 * draws for it, matched by name within its environment.
 */

interface GatewayList {
  items: GatewayRow[];
  environments: string[];
}

export function GatewayDetailView({ environment, gateway }: { environment: string; gateway: string }) {
  const gateways = useAsync(() => api.get<GatewayList>("/api/gateways"), []);
  const settings = useAsync(() => api.get<GatewaySettingsModel>("/api/gateway-settings"), []);
  // The same window Health Status opens on by default: a strip that disagrees with it would be read
  // as a second opinion about the same gateway.
  const uptime = useAsync(() => api.get<SyntheticsSnapshot>("/api/health/synthetics?range=24h"), []);
  const row = gateways.data ? gatewayNamed(gateways.data.items, environment, gateway) : null;
  usePageTitle(row ? `${gateway} · ${envLabel(environment)}` : null);
  const monitor = uptimeMonitorOf(uptime.data, environment, gateway);

  return (
    <>
      {row && (
        <PageActions>
          <Link className="btn sm" to={`/fleet?environment=${encodeURIComponent(environment)}`}>Health Status</Link>
        </PageActions>
      )}

      <ReadNotice read={gateways} />
      {gateways.loading && !gateways.data && <Skeleton rows={4} />}
      {gateways.data && !row && (
        <Panel>
          <EmptyState
            title={`No gateway named ${gateway} in ${envLabel(environment)}`}
            detail="It may have been removed, or the address may have a typo in the environment or the name."
            action={
              <Link className="btn primary" to="/gateways">
                Open Gateways
              </Link>
            }
          />
        </Panel>
      )}

      {row && (
        <>
          <Panel
            title="Addresses"
            hint="Every resource URL the portal shows a consumer for this gateway is built from these."
            actions={<EditGatewayButton row={row} onChanged={gateways.reload} />}
          >
            <dl className="kv">
              <dt>Internet address</dt>
              <dd>{row.publicUrl ? <Address url={row.publicUrl} /> : <span className="muted">Not published</span>}</dd>
              <dt>Intranet address</dt>
              <dd>{row.intranetUrl ? <Address url={row.intranetUrl} /> : <span className="muted">None</span>}</dd>
              <dt>Locality</dt>
              <dd>{row.label ?? <span className="muted">Not recorded</span>}</dd>
              <dt>Resources published</dt>
              <dd>{row.published}</dd>
              {row.nginx !== undefined && <>
                <dt>Declared HTTP proxy</dt>
                <dd>{nginxSummary(row.nginx)}</dd>
              </>}
            </dl>
            {row.addresses.length === 0 && (
              <Notice kind="warn">
                This gateway has no published address, so the portal has no URL to give consumers for the
                resources on it. Edit it to add one.
              </Notice>
            )}
          </Panel>

          <Panel
            title="Deployments"
            hint="Whether changes that include this gateway are being held."
            actions={row.paused && <StatusChip chip={PAUSED_CHIP} />}
          >
            <PauseControl row={row} onChanged={gateways.reload} />
            <GatewayCapacity environment={environment} gateway={gateway} />
          </Panel>

          <Panel
            title="Replicas"
            hint={`${row.liveReplicas} of ${row.replicas} answering, at most ${row.maxReplicas}. A replica's address is never published; consumers only ever call the gateway's address.`}
          >
            <Replicas row={row} onChanged={gateways.reload} />
          </Panel>

          <Panel
            title="Settings in force"
            hint="The value each setting resolves to for this gateway, and the layer it came from. Each is changed at the layer it belongs to."
            actions={
              settings.data && (
                <Link className="btn sm" to={`/gateway-settings?layer=gateway:${row.id}`}>
                  Edit at this gateway
                </Link>
              )
            }
          >
            <ReadNotice read={settings} />
            {settings.loading && !settings.data ? (
              <Skeleton rows={4} />
            ) : settings.data ? (
              <table>
                <thead>
                  <tr>
                    <th>Setting</th>
                    <th>In force</th>
                    <th>Comes from</th>
                  </tr>
                </thead>
                <tbody>
                  {settingsInForce(settings.data.defs, settings.data.effective.gateways[row.id] ?? {}, environment).map(
                    (entry) => (
                      <tr key={entry.key}>
                        <th scope="row" title={`Was ${entry.env} on each gateway container`}>
                          {entry.label}
                          <div className="muted small"><Inline text={entry.purpose} /></div>
                        </th>
                        <td>{entry.value}</td>
                        <td className="muted">{entry.from}</td>
                      </tr>
                    ),
                  )}
                </tbody>
              </table>
            ) : null}
          </Panel>

          <Panel title="Gateway uptime" hint="The last 24 hours, one mark per interval, as Health Status draws it.">
            {uptime.data?.simulated && <SimulatedNotice admin />}
            <ReadNotice read={uptime} asOf={uptime.data?.generatedAt} />
            {uptime.error && !uptime.data ? null : uptime.loading && !uptime.data ? (
              <Skeleton rows={1} />
            ) : monitor ? (
              <div className="uptime-bars">
                <UptimeRow monitor={monitor} admin />
              </div>
            ) : (
              <EmptyState
                title="No uptime recorded for this gateway in the last 24 hours"
                action={<RefreshButton label="Refresh uptime" onClick={uptime.reload} disabled={uptime.loading} />}
              />
            )}
          </Panel>
        </>
      )}
    </>
  );
}

/** The gateway's own row, found by its environment and name in the list the control plane returns. */
export function gatewayNamed(rows: GatewayRow[], environment: string, gateway: string): GatewayRow | null {
  return rows.find((row) => row.environment === environment && row.name === gateway) ?? null;
}

/**
 * The strip for one gateway. The synthetic snapshot names a monitor after its gateway and groups it
 * by environment, so the gateway is found by those two — the same two a person would read it by.
 */
export function uptimeMonitorOf(
  snapshot: SyntheticsSnapshot | null,
  environment: string,
  gateway: string,
): SyntheticsMonitor | null {
  return snapshot?.environments.find((group) => group.environment === environment)?.monitors.find(
    (monitor) => monitor.name === gateway,
  ) ?? null;
}

/**
 * Every setting as this gateway resolves it, with the layer each value came from. `effective` is the
 * gateway's own resolution, which already walks fleet, environment and gateway, so this names the
 * winner rather than recomputing it. A key the resolution does not carry falls back to the build's
 * default, the same as the settings screen does.
 */
export function settingsInForce(
  defs: Record<string, SettingDef>,
  effective: Record<string, SettingSource>,
  environment: string,
): Array<{ key: string; env: string; label: string; purpose: string; value: string; from: string }> {
  return Object.entries(defs).map(([key, def]) => {
    const source = effective[key];
    return {
      key,
      env: def.env,
      label: def.label,
      purpose: def.purpose,
      value: formatValue(def, source?.value ?? def.default),
      from: fromLayer(source?.scope ?? null, environment),
    };
  });
}
