import type { SyntheticsBucket, SyntheticsMonitor } from "../api";
import { Notice } from "../components";
import { formatDateTimeShort } from "../lib/datetime";
import { plural } from "../lib/status";
import { SyntheticsChart } from "./SyntheticsChart";

/**
 * One gateway's uptime strip: availability and response time over the window, one mark per interval,
 * and the response-time chart beneath. Health Status draws one per gateway; a gateway's own page draws
 * its one, so the two cannot disagree about what a mark means.
 */
export function UptimeRow({ monitor, admin }: { monitor: SyntheticsMonitor; admin: boolean }) {
  // Three readings of the series, not four: the availability, the strip and the response-time
  // chart. An "avg N ms · peak N ms" line restated the chart beneath it (ui-review D5).
  const down = monitor.buckets.filter((bucket) => bucket.status === "down");
  return (
    <div className="uptime-row">
      <div className="uptime-row-head">
        <span className="uptime-name" title={monitor.host ? `${monitor.name} — ${monitor.host}` : monitor.name}>
          {monitor.host ?? monitor.name}
        </span>
        {monitor.availability !== null && (
          <span className="uptime-stats">{(monitor.availability * 100).toFixed(2)}% up</span>
        )}
      </div>
      <div className="uptime-surface">
        {/* Ninety-six coloured marks whose only words were tooltips. The strip is one image with a
            sentence, and the intervals somebody would hover for are listed for a reader who cannot
            (review 2026-12-23 §M27). */}
        <div className="uptime-strip" role="img" aria-label={stripSummary(monitor)}>
          {monitor.buckets.map((bucket) => (
            <span
              key={bucket.at}
              className={`uptime-mark ${bucket.status}`}
              title={markTitle(monitor, bucket, admin)}
            />
          ))}
        </div>
        {down.length > 0 && (
          <ul className="sr-only" aria-label={`Failed intervals for ${monitor.host ?? monitor.name}`}>
            {down.map((bucket) => <li key={bucket.at}>{markTitle(monitor, bucket, admin)}</li>)}
          </ul>
        )}
        <SyntheticsChart monitorId={monitor.id} buckets={monitor.buckets} />
      </div>
    </div>
  );
}

/** The strip as a sentence: how many intervals, and how many of each. */
export function stripSummary(monitor: Pick<SyntheticsMonitor, "name" | "host" | "buckets">): string {
  const count = (status: SyntheticsBucket["status"]) => monitor.buckets.filter((b) => b.status === status).length;
  return `Availability of ${monitor.host ?? monitor.name} over ${plural(monitor.buckets.length, "interval")}: ` +
    `${count("up")} up, ${count("down")} with failed checks, ${count("empty")} with no data.`;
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
  // The newest failure's text, so only on the newest failed interval: the others failed for reasons of their own.
  const newest = monitor.buckets.filter((b) => b.status === "down").at(-1);
  if (admin && bucket === newest && monitor.lastError) extra.push(`Latest error: ${monitor.lastError}`);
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
