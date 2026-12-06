import assert from "node:assert/strict";
import { Control, type Estate } from "./estate.ts";

const [input, output] = process.argv.slice(2);
assert(input && output, "usage: estate-soap-prepare.ts INPUT_MANIFEST OUTPUT_MANIFEST");
const estate: Estate = await Bun.file(input).json();
const selected = estate.apis.filter(api => api.kind === "soap" && api.profile === "both");
assert(selected.length > 10);
const admin = new Control();
await admin.login("alice");
await admin.request("PATCH", "/api/gateway-settings", {
  scope: "fleet", values: { maxBodyBytes: 48 * 1024 * 1024, accessLog: false },
});
const owner = new Control();
await owner.login("pavel");
for (const api of selected.slice(0, 3)) {
  await owner.request("PUT", `/api/resources/${api.id}/policy/units/validate?environment=dev`, { value: {
    request: "blocking", response: "blocking", always: { maxBodyBytes: 48 * 1024 * 1024 },
  } });
}
await Bun.write(output, JSON.stringify({ apis: selected, oversizedPaths: selected.slice(0, 3).map(api => api.path) }, null, 2));
console.log(`Prepared ${selected.length} blocking SOAP routes, including three with a 48 MiB policy cap.`);
