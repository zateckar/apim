import { useState } from "react";
import { api } from "../api";
import { ReadNotice, Notice, useAsync } from "../components";

interface Capacity {
  documentBytes: number;
  maxDocumentBytes: number;
  artifactBytes: number;
  estimatedSnapshotHeadroomBytes: number;
  withinLimit: boolean;
  requiresUpgrade: boolean;
  legacyOrUnknown: string[];
}

const mib = (n: number) => (n / 1048576).toFixed(2) + " MiB";

function Budget({ path }: { path: string }) {
  const read = useAsync(() => api.get<Capacity>(path), [path], path);
  const c = read.data;
  return (
    <>
      <button className="btn sm" disabled={read.loading} onClick={read.reload}>
        {read.loading ? "Checking…" : "Check again"}
      </button>
      {read.error && <ReadNotice read={read} />}
      {c && (
        <>
          <dl className="kv">
            <dt>Gateway document</dt>
            <dd>
              {mib(c.documentBytes)} of {mib(c.maxDocumentBytes)}
            </dd>
            <dt>Unique validation artifacts</dt>
            <dd>{mib(c.artifactBytes)}</dd>
            <dt>Estimated disk cache headroom</dt>
            <dd>{mib(c.estimatedSnapshotHeadroomBytes)} before certificates and metadata</dd>
          </dl>
          {!c.withinLimit && (
            <Notice kind="error">
              This document exceeds the delivery limit. Split routes across gateways.
            </Notice>
          )}
          {c.estimatedSnapshotHeadroomBytes < 0 && (
            <Notice kind="warn">The snapshot is too large for offline recovery.</Notice>
          )}
          {c.requiresUpgrade && (
            <Notice kind="warn">Check chunk support before rollout on {c.legacyOrUnknown.join(", ")}.</Notice>
          )}
        </>
      )}
    </>
  );
}

export function GatewayCapacity({ environment, gateway }: { environment: string; gateway: string }) {
  const [open, setOpen] = useState(false);
  return (
    <details onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>Check delivery and recovery capacity</summary>
      {open && (
        <Budget
          path={
            "/api/gateways/" +
            encodeURIComponent(environment) +
            "/" +
            encodeURIComponent(gateway) +
            "/capacity"
          }
        />
      )}
    </details>
  );
}
