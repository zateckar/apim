import assert from "node:assert/strict";
import type { Estate } from "./estate.ts";

const [manifest, base, container, expected] = process.argv.slice(2);
assert(manifest && base && container && (expected === "complete" || expected === "reset"),
  "usage: estate-gateway-stop.ts MANIFEST BASE_URL CONTAINER complete|reset");
const baseline = expected === "reset";
const catalog: Estate = await Bun.file(manifest).json();
const api = catalog.apis.find(route => route.profile === "slow");
assert(api);
const begin = performance.now();
const result = fetch(base + api.path + "/read", { signal: AbortSignal.timeout(145_000) }).then(async response => {
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("x-lab-origin"), "estate");
  assert.equal(await response.text(), '{"id":1,"title":"issue","rows":[]}');
  return { outcome: "complete", ms: performance.now() - begin };
}, error => ({ outcome: "reset", ms: performance.now() - begin, error: String(error) }));
let inFlight = 0;
while (performance.now() - begin < 3000) {
  const { process } = await (await fetch(base + "/healthz", { signal: AbortSignal.timeout(1000) })).json();
  inFlight = process.inFlight;
  if (inFlight === 1) break;
  await Bun.sleep(20);
}
assert.equal(inFlight, 1);
const stopAt = new Date().toISOString();
const stop = Bun.spawn(["docker", "stop", container], { stdout: "ignore", stderr: "inherit" });
await Bun.sleep(1000);
const stoppedAccepting = await fetch(base + "/readyz", { keepalive: false, signal: AbortSignal.timeout(1000) }).then(() => false, () => true);
const measured = await result;
const stopStatus = await stop.exited;
const state = Bun.spawnSync(["docker", "inspect", "-f", "{{.State.ExitCode}}", container]);
assert.equal(state.exitCode, 0);
const containerExit = Number(state.stdout.toString().trim());
console.log(JSON.stringify({ stopAt, inFlight, stoppedAccepting, stopStatus, containerExit, ...measured }));
assert.equal(measured.outcome, expected);
assert.equal(stoppedAccepting, true);
assert.equal(stopStatus, 0);
assert.equal(containerExit, 0);
assert(baseline ? measured.ms < 120_000 : measured.ms >= 119_000);
