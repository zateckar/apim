// Run by qualify-scale.ts in a separate process. Its deadline cannot be delayed by a busy control loop.
import { CONFIG_VERSION } from "../shared/config-doc.ts";

let stop = false;
void Bun.stdin.text().then(() => {
  stop = true;
});
const samples: number[] = [];
let quotaSnapshot: string | undefined;
do {
  const started = performance.now();
  const response = await fetch(process.env.PROBE_URL + "/api/gateway/poll", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + process.env.PROBE_TOKEN },
    body: JSON.stringify({
      wireVersion: CONFIG_VERSION,
      acceptsChunks: true,
      acceptsQuotaGzip: true,
      acceptsQuotaPatch: true,
      quotaSnapshot,
      instance: { name: "deadline", runId: "external", activeDigest: null },
    }),
    signal: AbortSignal.timeout(10000),
  });
  const reply = await response.json();
  if (!response.ok || !(reply.manifest || reply.config)) throw Error("probe failed " + response.status);
  quotaSnapshot = reply.quotaSnapshot;
  samples.push(performance.now() - started);
  if (!stop) await Bun.sleep(1000);
} while (!stop);
console.log("independent polls", samples.length, "max ms", Math.round(Math.max(...samples)));
