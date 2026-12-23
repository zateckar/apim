/** One gateway setting for the whole fleet: bun realworld/setting.ts maxConcurrentRequests 4096 */
import { admin } from "./estate.ts";

const [name, value] = process.argv.slice(2);
if (!name || value === undefined) throw new Error("usage: setting.ts <name> <value|null>");
await (await admin()).patch("/api/gateway-settings", { scope: "fleet", scopeId: "", values: { [name]: JSON.parse(value) } });
console.log(`[setting] ${name} = ${value}`);
