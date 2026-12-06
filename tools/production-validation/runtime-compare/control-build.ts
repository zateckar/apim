import assert from "node:assert/strict";
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";

// Run as a separate read-only process inside the running synthetic control-plane container.
const root = "/app";
const { loadConfig } = await import(`${root}/control-plane/src/config.ts`) as typeof import("../../../control-plane/src/config.ts");
const { buildConfig } = await import(`${root}/control-plane/src/config-build.ts`) as typeof import("../../../control-plane/src/config-build.ts");
const { canonicalJson } = await import(`${root}/shared/canonical.ts`) as typeof import("../../../shared/canonical.ts");
const settings = loadConfig();
const db = new Database(settings.dbPath, { readonly: true });
const kek = Buffer.from(readFileSync(settings.kekPath, "utf8").trim(), "base64");
assert.equal(kek.length, 32);
const instance = db.query<{ id: string; environment: string }, []>(
  "SELECT t.id, t.environment FROM gateway_instance g JOIN target t ON t.id = g.target_id WHERE t.environment = 'dev' LIMIT 1",
).get();
assert(instance);
const render = () => buildConfig(db, kek, instance.environment, settings, instance.id);
render();
const buildMs: number[] = [];
const encodeMs: number[] = [];
let wireBytes = 0;
let routeCount = 0;
for (let i = 0; i < 12; i++) {
  const at = performance.now();
  const config = render();
  buildMs.push(performance.now() - at);
  const encoding = performance.now();
  const text = canonicalJson(config);
  encodeMs.push(performance.now() - encoding);
  wireBytes = Buffer.byteLength(text);
  routeCount = config.routes.length;
  await Bun.sleep(200);
}
db.close();
console.log(JSON.stringify({ instances: 2, routeCount, wireBytes, buildMs, encodeMs }));
