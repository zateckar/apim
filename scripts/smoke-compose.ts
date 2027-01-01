/**
 * The browser's and the caller's half of scripts/smoke-compose.sh: sign in as the bootstrap administrator,
 * publish one API, subscribe to it and call it, all through the TLS ingress.
 */
export {};

const PORTAL = "https://portal.apim.test:18443";
const GATEWAY = "https://api.apim.test:18443";
// Inside the network the ingress listens on 443; the names and the Host header keep the published port.
const reach = (url: string) => url.replace(":18443", "");

let cookie = "";
async function api<T = any>(method: string, path: string, body?: unknown): Promise<T> {
  const response = await fetch(reach(PORTAL) + path, {
    method,
    headers: {
      host: new URL(PORTAL).host,
      origin: PORTAL,
      cookie,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const set = response.headers.getSetCookie();
  if (set.length) {
    if (!set.every((value) => /; Secure/i.test(value))) throw new Error("a cookie without Secure behind TLS");
    cookie = set.map((value) => value.split(";")[0]).join("; ");
  }
  const text = await response.text();
  if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${text.slice(0, 500)}`);
  return text ? JSON.parse(text) : (undefined as T);
}
const call = (path: string, headers: Record<string, string> = {}) =>
  fetch(reach(GATEWAY) + path, { headers: { host: new URL(GATEWAY).host, ...headers } });

async function until(what: string, check: () => Promise<boolean>): Promise<void> {
  const end = performance.now() + 60_000;
  while (performance.now() < end) {
    if (await check()) return void console.log(`ok  ${what}`);
    await Bun.sleep(500);
  }
  throw new Error(`timed out: ${what}`);
}
function check(what: string, passed: boolean): void {
  if (!passed) throw new Error(`failed: ${what}`);
  console.log(`ok  ${what}`);
}

const password = process.env.SMOKE_PASSWORD!;
await api("POST", "/api/auth/login", { username: "smoke", password });
const changed = `${password}-changed`;
await api("POST", "/api/auth/password", { newPassword: changed });
await api("POST", "/api/auth/login", { username: "smoke", password: changed });
console.log("ok  the bootstrap administrator signs in and replaces the first password");

const refused = async (path: string) => (await call(path)).status;
check("readiness and gauges are not public", (await refused("/readyz")) === 404 && (await refused("/healthz")) === 404);

const anonymous = async (response: Response) =>
  response.headers.get("server") === "APIM" && !(await response.text()).includes("nginx");
check("the ingress does not name NGINX, in an answer or in a refusal of its own",
  (await anonymous(await fetch(reach(PORTAL) + "/", { headers: { host: new URL(PORTAL).host } }))) &&
  (await anonymous(await call("/readyz"))));

await api("POST", "/api/applications", { id: "smoke", name: "Smoke" });
const { id } = await api("POST", "/api/resources", {
  kind: "rest", name: "smoke", applicationId: "smoke", apiVersion: "v1", domain: "IT", subdomain: "Solution",
});
const { rev } = await api("POST", `/api/resources/${id}/revisions`, {
  spec: {
    openapi: "3.0.3",
    info: { title: "smoke", version: "1.0.0" },
    paths: { "/": { get: { operationId: "getRoot", responses: { "200": { description: "ok" } } } } },
  },
});
const basePath = "/it/solution/smoke";
await api("PUT", `/api/resources/${id}/routes`, { environment: "dev", host: "*", basePath });
const loopback = await api("PUT", `/api/resources/${id}/binding`, { environment: "dev", urls: ["http://127.0.0.1:8080"] })
  .then(() => "accepted", (error: Error) => error.message);
check("a loopback backend is refused", / 4\d\d /.test(loopback));
await api("PUT", `/api/resources/${id}/binding`, { environment: "dev", urls: ["http://origin"] });
await api("PUT", `/api/resources/${id}/policy/units/rewrite?environment=dev`, { value: { stripBasePath: true } });
const product = await api("POST", "/api/products", { name: "smoke", applicationId: "smoke", resourceIds: [id] });
await api("POST", `/api/resources/${id}/releases`, { revision: rev, environment: "dev" });

const subscription = await api("POST", "/api/subscriptions", {
  productId: product.id, applicationId: "smoke", environment: "dev", purpose: "Deployment smoke test",
});
await until("the subscription is active", async () => {
  const { items } = await api(`GET`, `/api/subscriptions?product=${product.id}&application=smoke&environment=dev`);
  return items.find((item: { id: string }) => item.id === subscription.id)?.state === "active";
});
const { primaryKey } = await api("POST", `/api/subscriptions/${subscription.id}/reveal`);
const policy = await api("GET", `/api/resources/${id}/policy?environment=dev`);
const named = JSON.stringify(policy).match(/"auth\.subscriptionKey"[^}]*?"name":"([^"]+)"/)?.[1] ?? "X-Api-Key";
await until(`a call with the key in ${named} reaches the backend`, async () => {
  const response = await call(`${basePath}/`, { [named]: primaryKey });
  return response.status === 200 && (await response.text()).includes("nginx");
});
check("a call without a key is refused", (await refused(`${basePath}/`)) === 401);
if (process.env.BUNDLE_TEST) await Bun.write("/probe-header", `${named}: ${primaryKey}\n`);
