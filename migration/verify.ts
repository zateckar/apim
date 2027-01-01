/**
 * Asks the gateway whether the old keys open the new APIs, without a single request reaching a backend.
 *
 * It calls an address no contract declares. The gateway checks the key before it looks for the operation
 * (data-plane-gateway, "Apply the pipeline in a fixed order"), so a missing or unknown key answers 401
 * and a good one 404. An API that needs no key, one that checks more than
 * the key and a SOAP one cannot be asked this way, and are counted instead of guessed at.
 */
import { pool } from "./azure.ts";
import type { Secrets } from "./export.ts";
import type { ApiPlan, Plan } from "./plan.ts";

export interface ProbeResult {
  passed: number;
  failed: string[];
  /** APIs whose answer to an unknown address says nothing about the key. */
  untested: string[];
}

const NOWHERE = "/migration-probe-no-such-operation";

/** What else could refuse the probe before the operation is looked for, or let it through. */
export const testable = (api: ApiPlan) =>
  api.kind === "rest" && api.keyHeader !== null && !Object.keys(api.policy).some((unit) => (unit.startsWith("auth.") && unit !== "auth.subscriptionKey") || unit === "ipAllow" || unit === "preconditions");

export async function probe(
  plan: Plan,
  secrets: Secrets,
  gateway: string,
  send: (url: string, init: RequestInit) => Promise<Response> = fetch,
): Promise<ProbeResult> {
  const result: ProbeResult = { passed: 0, failed: [], untested: [] };
  const ask = async (api: ApiPlan, key: string | null) => {
    const response = await send(`${gateway.replace(/\/+$/, "")}${api.basePath}${NOWHERE}`, {
      headers: key === null ? {} : { [api.keyHeader!]: key },
      redirect: "manual",
      signal: AbortSignal.timeout(20_000),
    });
    await response.body?.cancel();
    return response.status;
  };
  const expect = async (what: string, wanted: number, work: () => Promise<number>) => {
    try {
      const status = await work();
      if (status === wanted) result.passed++;
      else result.failed.push(`${what}: answered ${status}, expected ${wanted}`);
    } catch (err) {
      result.failed.push(`${what}: ${(err as Error).message}`);
    }
  };

  const apis = plan.apis.filter((api) => api.ready);
  const bySource = new Map(apis.map((api) => [api.source, api]));
  const members = new Map<string, string[]>([
    ...apis.map((api) => [api.productName, [api.source]] as [string, string[]]),
    ...plan.products.map((product) => [product.name, product.apis] as [string, string[]]),
  ]);
  for (const api of apis) if (!testable(api)) result.untested.push(api.source);

  await pool(apis.filter(testable), 8, (api) => expect(`${api.source} without a key`, 401, () => ask(api, null)));
  const calls = plan.subscriptions
    .filter((item) => item.ready && item.approved)
    .flatMap((item) => {
      const keys = secrets.subscriptions[item.source];
      const targets = (members.get(item.productName) ?? []).map((id) => bySource.get(id)).filter((api) => api !== undefined && testable(api)) as ApiPlan[];
      return targets.flatMap((api) => (["primary", "secondary"] as const).flatMap((slot) => (keys?.[slot] ? [{ api, key: keys[slot], what: `${item.source}, ${slot} key, on ${api.source}` }] : [])));
    });
  await pool(calls, 8, ({ api, key, what }) => expect(what, 404, () => ask(api, key)));
  return result;
}
