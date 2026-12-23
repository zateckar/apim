/**
 * load.ts at a rate one process cannot offer: several of them share it, and the reports are added up. A
 * latency is the worst process's percentile, not the percentile of all.
 *
 *   RW_RPS=1200 RW_DURATION_SEC=60 RW_PROCESSES=6 bun realworld/fleet.ts
 */
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const RPS = Number(process.env.RW_RPS ?? 1000);
const PROCESSES = Number(process.env.RW_PROCESSES ?? 6);
const IN_FLIGHT = Number(process.env.RW_MAX_IN_FLIGHT ?? 3000);
const dir = mkdtempSync(join(tmpdir(), "rw-fleet-"));
const run = process.env.RW_RUN_ID ?? `F${Date.now().toString(36)}`;

const children = Array.from({ length: PROCESSES }, (_, i) => Bun.spawn([process.execPath, join(import.meta.dir, "load.ts")], {
  stdout: "ignore",
  stderr: "inherit",
  env: {
    ...process.env,
    RW_RPS: String(RPS / PROCESSES),
    RW_MAX_IN_FLIGHT: String(Math.ceil(IN_FLIGHT / PROCESSES)),
    RW_RUN_ID: `${run}-${i}`,
    RW_REPORT: join(dir, `${i}.json`),
  },
}));
const codes = await Promise.all(children.map((child) => child.exited));
if (codes.some((code) => code !== 0)) throw new Error(`a driver process failed: ${codes.join(", ")}`);

const reports = codes.map((_, i) => JSON.parse(readFileSync(join(dir, `${i}.json`), "utf8")));
const sum = (pick: (r: any) => number) => reports.reduce((total, r) => total + pick(r), 0);
const profiles = new Map<string, any>();
for (const report of reports) for (const row of report.rows) {
  const into = profiles.get(row.profile) ?? { count: 0, bad: 0, refused: 0, p50: 0, p95: 0, p99: 0, samples: [] };
  into.count += row.count;
  into.bad += row.fail + row.errors;
  into.refused += row.refused;
  for (const p of ["p50", "p95", "p99"]) into[p] = Math.max(into[p], row[p]);
  into.samples.push(...row.samples);
  profiles.set(row.profile, into);
}
const lost = sum((r) => r.totals.fail + r.totals.errors);
console.log(`[fleet] ${run}: ${sum((r) => r.totals.count)} exchanges, ${lost} failed, ${sum((r) => r.totals.refused)} refused properly, ${sum((r) => r.shed)} not sent, ${sum((r) => r.late)} late, ` +
  `${sum((r) => r.achievedRps)}/s of ${RPS}/s; writes audited ${sum((r) => r.audit.checked)}, not once ${sum((r) => r.audit.wrong.length)}`);
const slowest = [...profiles].sort((a, b) => b[1].p99 - a[1].p99);
for (const [name, row] of process.env.RW_ALL_PROFILES ? slowest : slowest.filter(([, row]) => row.bad).concat(slowest.slice(0, 6)))
  console.log(`  ${name.padEnd(24)} ${String(row.count).padStart(6)} failed ${row.bad} refused ${row.refused}  p50 ${row.p50} p95 ${row.p95} p99 ${row.p99}${row.samples.slice(0, 3).map((s: string) => `\n      ${s}`).join("")}`);
process.exit(lost ? 1 : 0);
