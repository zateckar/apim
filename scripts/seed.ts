/**
 * Seeds the control plane and writes:
 *   .env.local          shared settings, loaded automatically by Bun from the directory it runs in
 *   .data/env/<name>    one file per gateway, each with its own token and port
 *
 * A token never reaches argv (review V1-12), so `stack.sh` starts each gateway (the gateway,
 * data-plane/) with the variables of `.data/env/<name>` in its environment. Re-runnable: it
 * mints fresh tokens each time.
 *
 * Since v6 the gateways' ceilings are seeded into the *database* as fleet settings rather than
 * into those files, because that is where they live now.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { loadConfig } from "../control-plane/src/config.ts";
import { DEV_USERS } from "../control-plane/src/principals.ts";
import { seedBaseline, SEED_APPLICATIONS } from "../control-plane/src/seed.ts";
import { createApp } from "../control-plane/src/server.ts";
import { writeSettingOverrides } from "../control-plane/src/settings.ts";

const config = loadConfig({ authProviders: ["dev"] });
const app = createApp(config);
const { instances } = seedBaseline(app);

const shared = [
  "# written by scripts/seed.ts - Bun loads this automatically from the directory it runs in",
  "# The local stack signs in through the development bypass: three named users, no passwords.",
  "# A deployment sets AUTH_PROVIDERS=oidc or local,oidc instead - see README.md.",
  "AUTH_PROVIDERS=dev",
  "PORT=8080",
  "PUBLIC_URL=http://localhost:8080",
  "DB_PATH=.data/apim.sqlite",
  "KEK_PATH=.data/kek.key",
  `PROMOTION_CHAIN=${config.promotionChain.join(",")}`,
  "TARGETS_FILE=config/targets.json",
  "INTEGRATIONS_FILE=config/integrations.json",
  "UI_DIST=ui/dist",
  "UI_DEV_ORIGIN=http://localhost:5173",
  "INSTANCE_STALE_AFTER_SEC=30",
  "MAX_SPEC_BYTES=5242880",
  "TELEMETRY_FLUSH_INTERVAL_SEC=5",
  "TELEMETRY_RETENTION_HOURS=48",
  "",
  "# shared gateway settings; per-gateway token and port live in .data/env/<name>",
  "GATEWAY_CP_URL=http://localhost:8080",
  "POLL_INTERVAL_SEC=2",
  "TRUSTED_PROXY_CIDRS=",
  "",
  "# The ceilings, the caches and the counters are the control plane's since v6, and are seeded",
  "# into the database rather than written here - one place for the whole fleet, changeable from",
  "# the portal without restarting anything. Setting one of them here is a startup failure that",
  "# names it and says where it went.",
  "",
  "# upstreams the demo publishes: REST/SOAP/SSE/WebSocket, an MCP server, an A2A agent",
  "BACKEND_PORT=9080",
  "BACKEND_SEED=1",
  "MCP_PORT=9085",
  "A2A_PORT=9086",
  "",
].join("\n");
writeFileSync(".env.local", shared);

/**
 * One fleet setting, so a local stack's Gateway settings screen shows an override beside the defaults: twice the
 * default number of requests at once. Fleet scope, so every gateway in every environment inherits it. Overriding it
 * for a single environment or a single gateway is what the other two layers are for.
 */
writeSettingOverrides(
  app.db,
  {
    scope: "fleet",
    scopeId: "",
    values: {
      // At least (peak rps x the worst backend latency you intend to absorb rather than shed).
      // 2000 rps against a backend degraded to 4 s is 8000 requests held at once.
      maxConcurrentRequests: 8192,
    },
  },
  "seed",
  app.config.promotionChain,
);

mkdirSync(".data/env", { recursive: true });
for (const instance of instances) {
  writeFileSync(
    `.data/env/${instance.name}`,
    [
      `# gateway ${instance.name} (${instance.environment}) - written by scripts/seed.ts`,
      `DP_NAME=${instance.name}`,
      `DP_PORT=${instance.port}`,
      "GATEWAY_CP_URL=http://localhost:8080",
      `GATEWAY_TOKEN=${instance.token}`,
      `GATEWAY_CONFIG_CACHE=.data/dp-${instance.name}-config.json`,
      // Per gateway, and it must be: two processes sharing one artifact cache directory would race
      // on the same file names, and the key material beside it is written 0600 (deviation D22).
      `GATEWAY_ARTIFACT_CACHE=.data/dp-${instance.name}-artifacts`,
      "POLL_INTERVAL_SEC=2",
      "TRUSTED_PROXY_CIDRS=",
      "",
    ].join("\n"),
  );
}

console.log(
  `seeded ${SEED_APPLICATIONS.length} applications, ${DEV_USERS.length} dev users, ` +
    `${config.promotionChain.length} environments (${config.promotionChain.join(" -> ")})`,
);
console.log("");
console.log("gateway            environment  port  env file");
for (const instance of instances) {
  console.log(
    `${instance.name.padEnd(18)} ${instance.environment.padEnd(12)} ${String(instance.port).padEnd(5)} .data/env/${instance.name}`,
  );
}
console.log("");
console.log("next:  pwsh -File scripts/stack.ps1 -Up     (5 upstreams + control plane + 4 gateways)");
console.log("       pwsh -File scripts/demo.ps1          (the walkthrough)");
app.db.close();
