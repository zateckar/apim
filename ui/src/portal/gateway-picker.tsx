import { useId } from "react";
import { type Locality } from "../api";
import { CopyButton, Link, StatusChip, envLabel } from "../components";
import { localityChip } from "../lib/status";
import { nginxSummary } from "../lib/nginx";

/**
 * Which of an environment's gateways an API answers on, and what it answers at on each.
 *
 * An environment can be served from more than one place — a managed gateway in the cloud, an
 * on-premise one — and the choice is per API and per environment. It is a checkbox list rather
 * than a dropdown because the answer is usually "both", and it refuses to reach zero: an API on
 * no gateway has an address nobody can call, which is not a state anyone means to be in.
 *
 * **The addresses are the final ones.** This control and a separate preview below it used to be
 * two components, so every gateway's origin was listed once bare and once with the base path
 * appended — the same URL twice, ten lines apart, differing by the only part that was worth
 * reading. There is one list now, and each line is what a consumer will actually call. A consumer
 * inside the network and one outside are given different names for the same gateway, so a gateway
 * with two addresses has two lines rather than an "internal or external" the reader has to
 * resolve themselves.
 */
export function GatewayPicker({
  localities,
  admin = false,
  selected,
  path,
  kafkaTopic,
  environment,
  onChange,
  disabled,
}: {
  localities: Locality[];
  admin?: boolean;
  selected: string[];
  /** The base path the API answers at, appended to each address so the line is callable. */
  path: string;
  /** A proxy publishes a topic operation, so its URL includes the topic on every network. */
  kafkaTopic?: string | null;
  environment: string;
  onChange: (next: string[]) => void;
  disabled?: boolean;
}) {
  const group = useId();
  if (localities.length === 0) {
    return (
      <p className="muted">
        {envLabel(environment)} has no gateway.{" "}
        {admin ? <Link to="/gateways">Add a gateway</Link> : (
          <>Ask an administrator to add one. <Link to="/fleet">Check Health Status</Link></>
        )}
      </p>
    );
  }
  const addresses = (locality: Locality) => {
    if (!locality.addresses.length || (kafkaTopic && !path)) {
      return <li className="muted small">No published address yet</li>;
    }
    return locality.addresses.map(({ network, url }) => {
      const base = url.replace(/\/+$/, "") + path;
      const target = kafkaTopic ? `${base.replace(/\/+$/, "")}/topics/${kafkaTopic}` : base;
      return (
        <li key={network + url} className="copy-row">
          <span className="chip">{network === "intranet" ? "Intranet" : "Internet"}</span>
          <code>{kafkaTopic && <strong>POST </strong>}{target}</code>
          <CopyButton value={target} what={`the ${network} address on ${locality.name}`} />
        </li>
      );
    });
  };

  // With one gateway there is no choice to make, so a checkbox would be one that cannot be
  // unticked. The addresses are the point either way, so they are all that is drawn.
  if (localities.length === 1) {
    const only = localities[0]!;
    return (
      <div className="gateway-list">
        <p className="muted">
          Answers on <strong>{only.name}</strong>
          {only.label ? ` · ${only.label}` : ""} — the only gateway {envLabel(environment)} has.
        </p>
        <ul className="url-list">{addresses(only)}</ul>
        {only.nginx !== undefined && <p className="muted small">{nginxSummary(only.nginx)}</p>}
      </div>
    );
  }
  return (
    <div className="gateway-list">
      <div className="pick-list-head">
        <strong>Gateways</strong>
        <span className="muted small">
          {selected.length} of {localities.length} selected · {envLabel(environment)}
        </span>
      </div>
      {localities.map((locality) => {
        const on = selected.includes(locality.name);
        // The last one standing cannot be unticked; the reason is on the line below the list.
        const locked = on && selected.length === 1;
        return (
          <div key={locality.name} className={on ? "pick-option on" : "pick-option"}>
            <input
              id={group + locality.name}
              type="checkbox"
              checked={on}
              disabled={disabled || locked}
              onChange={() =>
                onChange(
                  on
                    ? selected.filter((n) => n !== locality.name)
                    : [...selected, locality.name].sort(),
                )
              }
            />
            <div className="pick-option-body">
              <label htmlFor={group + locality.name}>
                <strong>{locality.name}</strong>
                {locality.label ? <span className="muted"> · {locality.label}</span> : null}
                {" "}
                <StatusChip chip={localityChip(locality)} />
              </label>
              <ul className="url-list">{addresses(locality)}</ul>
              {locality.nginx !== undefined && <p className="muted small">{nginxSummary(locality.nginx)}</p>}
            </div>
          </div>
        );
      })}
      {!disabled && (
        <p className="hint">
          It must be published on at least one gateway, so the last one ticked cannot be unticked.
        </p>
      )}
    </div>
  );
}
