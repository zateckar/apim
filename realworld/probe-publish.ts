/**
 * One API published step by step with each call timed: where a publish's time goes on an estate of
 * the current size. Leaves the API in place (named rw-probe-<time>) unless RW_PROBE_DELETE=1.
 */
import { endpointFromEnv } from "./client.ts";
import { loadState, person, release, setUnits } from "./estate.ts";
import { KEY_HEADER, ORIGIN_A, PUBLISHER_APP, restSpec } from "./profiles.ts";

const state = loadState();
const publisher = await person(state, "rw-publisher");
const name = `rw-probe-${Date.now().toString(36)}`;
const t = async <T>(label: string, work: () => Promise<T>): Promise<T> => {
  const started = performance.now();
  const result = await work();
  console.log(`${label.padEnd(22)} ${Math.round(performance.now() - started)} ms`);
  return result;
};
const { id } = await t("create", () => publisher.post<{ id: string }>("/api/resources", { kind: "rest", name, applicationId: PUBLISHER_APP, apiVersion: "v1", domain: "IT", subdomain: "Solution" }));
const revision = await t("revision", () => publisher.post<{ rev: number }>(`/api/resources/${id}/revisions`, { spec: restSpec("probe", 14) }));
await t("route", () => publisher.put(`/api/resources/${id}/routes`, { environment: "dev", host: "*", basePath: `/it/solution/${name}/v1` }));
await t("binding", () => publisher.put(`/api/resources/${id}/binding`, { environment: "dev", urls: [ORIGIN_A] }));
await t("unit subscriptionKey", () => setUnits(publisher, id, "dev", { "auth.subscriptionKey": { in: "header", name: KEY_HEADER } }));
await t("unit rewrite", () => setUnits(publisher, id, "dev", { rewrite: { stripBasePath: true } }));
await t("release dry-run", () => publisher.post(`/api/resources/${id}/releases?dryRun=1`, { revision: revision.rev, environment: "dev" }));
await t("release", () => release(publisher, id, revision.rev, "dev"));
await t("health dev", () => publisher.get("/api/targets/dev/health"));
await t("catalogue list", () => publisher.get("/api/resources?limit=50"));
await t("resource read", () => publisher.get(`/api/resources/${id}`));
if (process.env.RW_PROBE_DELETE === "1") {
  await t("withdraw", () => publisher.request("DELETE", `/api/resources/${id}/releases?environment=dev`));
  await t("delete", () => publisher.request("DELETE", `/api/resources/${id}`));
}
void endpointFromEnv;
