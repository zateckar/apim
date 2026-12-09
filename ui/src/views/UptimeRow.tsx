import type { SyntheticsBucket, SyntheticsMonitor } from "../api";
import { Notice } from "../components";
import { formatDateTimeShort } from "../lib/datetime";
import { SyntheticsChart } from "./SyntheticsChart";

/**
 * One gateway's uptime strip: availability and response time over the window, one mark per interval,
 * and the response-time chart beneath. Health Status draws one per gateway; a gateway's own page draws
 * its one, so the two cannot disagree about what a mark means.
 */
export function UptimeRow({ monitor, admin }: { monitor: SyntheticsMonitor; admin: boolean }) {
  const durations = monitor.buckets
    .map((bucket) => bucket.avgDurationMs)
    .filter((value): value is number => value !== null);
  const stats =
    durations.length === 0
      ? null
      : {
          avg: Math.round(durations.reduce((sum, value) => sum + value, 0) / durations.length),
          peak: Math.max(...durations),
        };
  return (
    <div className="uptime-row">
      <div className="uptime-row-head">
        <span className="uptime-name" title={monitor.host ? `${monitor.name} — ${monitor.host}` : monitor.name}>
          {monitor.host ?? monitor.name}
        </span>
        {monitor.availability !== null && (
          <span className="uptime-stats">{(monitor.availability * 100).toFixed(2)}% up</span>
        )}
        {stats && (
          <span className="uptime-stats">
            avg {stats.avg} ms · peak {stats.peak} ms
          </span>
        )}
      </div>
      <div className="uptime-surface">
        <div className="uptime-strip">
          {monitor.buckets.map((bucket) => (
            <span
              key={bucket.at}
              className={`uptime-mark ${bucket.status}`}
              title={markTitle(monitor, bucket, admin)}
            />
          ))}
        </div>
        <SyntheticsChart monitorId={monitor.id} buckets={monitor.buckets} />
      </div>
    </div>
  );
}

/**
 * One mark's tooltip. `empty` says "no data" rather than a count, because the difference between
 * "nobody checked" and "every check passed" is the one thing a grey mark has to convey.
 */
function markTitle(monitor: SyntheticsMonitor, bucket: SyntheticsBucket, admin: boolean): string {
  const time = formatDateTimeShort(bucket.at);
  if (bucket.status === "empty") return `${time} — no data`;
  const base =
    bucket.status === "down"
      ? `${time} — ${bucket.down}/${bucket.total} checks failed`
      : `${time} — all ${bucket.total} checks up`;
  const extra: string[] = [];
  if (bucket.avgDurationMs !== null) extra.push(`avg response ${bucket.avgDurationMs} ms`);
  if (admin && bucket.status === "down" && monitor.lastError) extra.push(monitor.lastError);
  return extra.length > 0 ? `${base}\n${extra.join("\n")}` : base;
}

/**
 * The synthetic strips are simulated when no log provider is configured. Said on every screen that
 * draws them, so nobody reads a generated history as a measurement. The fix is a variable on the
 * control plane's host, which only an administrator can act on, so the instruction is for them alone.
 */
export function SimulatedNotice({ admin }: { admin: boolean }) {
  return (
    <Notice kind="warn">
      These strips are <strong>simulated</strong>: nothing was checked, and the history is
      generated from the registered gateways.
      {admin && (
        <>
          {" "}Set <code>LOGS_PROVIDER=elk</code> with <code>ELK_URL</code> to read the real
          uptime index.
        </>
      )}
    </Notice>
  );
}
