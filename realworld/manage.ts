/**
 * What people manage in the control plane beside the life of a live API (churn.ts), each in both ways: through the management API,
 * and by hand at the portal's screens. One function serves both, so what is checked afterwards, at the portal and at the
 * gateway, is the same: `hand` only says who does it.
 *
 *   product   a product is made, changed, asked for, refused, asked for again, allowed, used, given back and deleted
 *   secret    a credential and a certificate: added, replaced, deleted
 *   people    an account and an application: made, changed, given and refused rights, signed out, shut out, let in again
 *   trust     an authority and a blocked host: previewed, added, copied, in force, deleted
 *   fleet     a gateway beside the others: added, changed, paused, resumed, given a replica's token, and removed with it
 *   life      an API through the commands the screens use: published, changed, corrected, a second version, a promotion planned,
 *             called off and made, given to another application, deleted
 *   undo      a change called off while a paused gateway has not taken it, and limits put back to what they were
 *   tryout    the playground, its history, and a saved check
 *   capture   an hour of recorded bodies, begun and ended
 *   rules     two rules for every API: put in another order, and copied to the next environment
 *   topic     a Kafka topic: made, changed, staged, access given and taken, a message sent, its HTTP proxy, deleted
 *   mcp       an MCP server is generated from a REST API and called; the REST API gains a parameter, and the server regenerated
 *             from it offers that once it is released. Through the API only, as the portal has no screen for it
 *   messages  the mail: one read, and all of it
 *   estate    quality checks, a migration announced and acknowledged, a call explained, the roll-out of the poll's version
 *
 * All they make is called rw-tmp-…, and each first clears what one before it left behind. Two accounts a day are made, one for each
 * way, as an account can be shut out and never deleted.
 */
import { readFileSync } from "node:fs";
import { QUALITY_ACTIONS } from "../shared/integrations.ts";
import { Client, waitFor } from "./client.ts";
import { PKI, publishOne, release, subscribeOne, type EstateApi, type State } from "./estate.ts";
import { before } from "./features.ts";
import { row, type Hands } from "./hands.ts";
import { DOMAINS, ORIGIN_A, ORIGIN_B, placed, PROFILES, PUBLISHER_APP, restSpec } from "./profiles.ts";
import type { Visit } from "./screens.ts";
import { mint } from "./wire.ts";

type Outcome = { api?: string; apiMs: number; propagationMs?: number; skipped?: boolean };
export type Way = (hand: boolean) => Promise<Outcome>;
type Items<T> = { items: T[] };

export interface Ground {
  state: State;
  publisher: Client;
  partner: Client;
  consumer: Client;
  root: Client;
  hands: Hands;
  salt: string;
  /** A call to an address below a dev gateway, or to another environment; with `rpc`, that JSON-RPC message is posted. */
  reach(path: string, key?: string, environment?: string, rpc?: { method: string; params?: unknown }): Promise<Response>;
  propagated(what: string, probe: () => Promise<Response>, accept: (r: Response, body: string) => boolean, stable?: number): Promise<number>;
  pick(profile: string, predicate?: (a: EstateApi) => boolean): EstateApi | undefined;
}

const PARTNER_APP = "rw_partner";
const command = () => ({ "idempotency-key": crypto.randomUUID() });
const must = (what: string, held: unknown) => { if (!held) throw new Error(`${what}: not so`); };
const exactly = (name: string) => new RegExp(`^${name}$`);

export function manage(g: Ground): Record<string, Way> {
  const { state, publisher, partner, consumer, root, hands, salt, propagated, reach } = g;
  // What the driver calls "…-v2" is the second version of another at the portal, so no screen lists it under that name.
  const pick = (profile: string) => g.pick(profile, (a) => !a.name.endsWith("-v2"));
  let n = 0;
  const named = (what: string) => `rw-tmp-${what}-${salt}${++n}`;
  const page = (v: Visit) => v.page;
  /** Brings one name of a long list on the screen: by its search where it has one, else page by page. */
  const found = async (v: Visit, name: string) => {
    await v.settled();
    const search = page(v).locator("main input[type=search]").first();
    if (await search.count()) await search.fill(name);
    const next = page(v).getByRole("navigation", { name: "List pages" }).last().getByRole("button", { name: "Next" });
    for (let i = 0; i < 40 && !(await page(v).getByText(name).count()) && await next.count() && await next.isEnabled(); i++) { await next.click(); await v.settled(); }
    await page(v).getByText(name).first().waitFor();
  };
  const list = async <T>(who: Client, path: string) => (await who.get<Items<T>>(path)).items;
  /** Removes what an earlier round of this kind left: whatever it was stopped in the middle of. */
  const swept = async <T extends { id: string; name: string }>(who: Client, path: string, what: string, remove: (one: T) => Promise<unknown>) => {
    for (const one of (await list<T>(who, path)).filter((x) => x.name.startsWith(`rw-tmp-${what}-`))) await remove(one).catch(() => {});
  };
  const gone = async (who: Client, path: string) => { for (const until = Date.now() + 60_000; ; await Bun.sleep(1000)) { const r = await who.request("DELETE", path); if (r.status < 300 || r.status === 404) return; if (Date.now() > until) throw new Error(`DELETE ${path} → ${r.status} ${r.text.slice(0, 200)}`); } };
  const subscriptionsOf = (who: Client, product: string) => list<{ id: string; state: string }>(who, `/api/subscriptions?product=${product}`);
  const dropProduct = async (id: string) => {
    for (const s of await subscriptionsOf(root, id)) if (!["revoked", "rejected", "cancelled", "revoking"].includes(s.state)) await root.request("DELETE", `/api/subscriptions/${s.id}`);
    // An administrator's to do: the product of an API that was given away went with it.
    await gone(root, `/api/products/${id}`);
  };
  const approval = (subject: string) => waitFor("the request for access", async () => (await list<{ id: string; integration: string; subject: string; state: string }>(publisher, "/api/integration-events")).find((e) => e.integration === "skonet" && e.subject === subject && e.state === "awaiting-decision"));
  const becomes = (product: string, id: string, wanted: string) => waitFor(`the subscription to be ${wanted}`, async () => (await subscriptionsOf(root, product)).find((s) => s.id === id)?.state === wanted, { timeoutMs: 120_000 });
  const timed = async (work: () => Promise<unknown>) => { const t0 = Date.now(); await work(); return Date.now() - t0; };

  /** An API of its own for what follows, through the command the wizard uses. */
  const plain = PROFILES.find((p) => p.name === "rest-plain")!;
  const spec = (extra?: string) => {
    const document = restSpec("Real-world enterprise REST", 14) as { paths: Record<string, unknown> };
    if (extra) document.paths[`/fast/${extra}`] = { get: { operationId: extra.replace(/\W/g, ""), responses: { "200": { description: "OK" } } } };
    return document;
  };
  const backendOf = (name: string) => (placed(name, plain, { urls: [ORIGIN_A] }) as { urls: string[] }).urls[0]!;
  interface Found { id: string; name: string; apiVersion: string; applicationId: string }
  const apis = async (name: string) => (await list<Found>(root, `/api/resources?limit=100&q=${name}`)).filter((r) => r.name === name);
  const sweepApis = async (what: string) => {
    for (const one of (await list<Found>(root, `/api/resources?limit=100&q=rw-tmp-${what}`)).filter((r) => r.name.startsWith(`rw-tmp-${what}-`))) await gone(root, `/api/resources/${one.id}`).catch(() => {});
    await swept(root, `/api/products?q=rw-tmp-${what}&limit=100`, what, (p) => dropProduct(p.id));
  };
  const publishByCommand = async (name: string) => {
    await publisher.post("/api/publish", { applicationId: PUBLISHER_APP, name, kind: "rest", apiVersion: "v1", description: "made by the soak", backendUrl: backendOf(name), domain: "IT", subdomain: "Solution", spec: spec() }, command());
  };
  const productOf = async (name: string) => waitFor(`the product of ${name}`, async () => (await list<{ id: string; name: string }>(publisher, `/api/products?q=${name}`))[0]);
  const editor = (id: string, environment = "dev") => publisher.request<{ resource: { etag: string }; settings: { policy: Record<string, unknown> } }>("GET", `/api/resources/${id}/editor?environment=${environment}`).then((r) => r.body);
  const configure = async (id: string, body: Record<string, unknown>, environment = "dev") => publisher.post<{ id: string }>(`/api/resources/${id}/configure`, { environment, ...body }, { ...command(), "if-match": (await editor(id, environment)).resource.etag });
  const change = async (hand: boolean, id: string, policy: Record<string, unknown>, environment = "dev") => {
    const whole = { ...(await editor(id, environment)).settings.policy, ...policy };
    return hand ? hands.policy(publisher, id, whole, environment) : configure(id, { policy: whole }, environment);
  };
  /** Its route is written when the operation is carried out, a moment after the command was taken. */
  const addressOf = async (id: string) => (await waitFor("the route", async () => (await list<{ environment: string; basePath: string }>(publisher, `/api/resources/${id}/routes`)).find((r) => r.environment === "dev"))).basePath;

  return {
    async product(hand) {
      await swept(publisher, "/api/products?q=rw-tmp-product&limit=100", "product", (p) => dropProduct(p.id));
      const name = named("product");
      const [one, two] = [pick("rest-plain")!, pick("rest-latency") ?? pick("rest-nostrip")!];
      const serves = (api: EstateApi, key: string) => () => reach(`${api.basePath}/fast`, key);
      const apiMs = await timed(() => hand
        ? hands.as(publisher, async (v) => {
            await v.open("/rw_platform/products");
            await v.press(/Create a product/);
            await page(v).locator("#new-product-name").fill(name);
            await v.field("Search by name").fill(one.name);
            await page(v).getByRole("checkbox", { name: exactly(`${one.name} v1`) }).check();
            await v.press("Create product");
            await v.taken(page(v), () => page(v).locator("#new-product-name").waitFor({ state: "detached" }));
          })
        : publisher.post("/api/products", { name, applicationId: PUBLISHER_APP, resourceIds: [one.id] }));
      const product = await productOf(name);
      try {
        // Turned down first, so a refusal is seen to open nothing; then asked for the other way the API has.
        const ask = async (way: "catalog" | "subscriptions") => hand
          ? hands.subscribe(partner, one.id, product.id, "dev")
          : (await partner.post<{ id: string }>(way === "catalog" ? `/api/catalog/${product.id}/subscribe` : "/api/subscriptions", { ...(way === "catalog" ? {} : { productId: product.id }), applicationId: PARTNER_APP, environment: "dev", purpose: "The soak asks for access" })).id;
        const decide = async (id: string, decision: "approved" | "rejected") => {
          const event = await approval(id);
          if (hand) await hands.decide(publisher, name, decision === "approved" ? "Approve" : "Reject");
          else await publisher.post(`/api/integration-events/${event.id}/decision`, { decision, reason: "decided by the soak" });
        };
        const refused = await ask("catalog");
        await decide(refused, "rejected");
        await becomes(product.id, refused, "rejected");
        const given = await ask("subscriptions");
        await decide(given, "approved");
        await becomes(product.id, given, "active");
        const key = hand ? await hands.key(partner, given) : (await partner.post<{ primaryKey: string }>(`/api/subscriptions/${given}/reveal`)).primaryKey;
        const propagationMs = await propagated(`the key of ${name}`, serves(one, key), (r) => r.status === 200);
        if (hand) await hands.as(publisher, async (v) => {
          await v.open("/rw_platform/products");
          await found(v, name);
          const card = page(v).locator(".card, section, article, li, details", { hasText: name }).filter({ has: page(v).getByText("Edit what is in this product") }).last();
          await card.getByText("Edit what is in this product").click();
          const box = page(v).getByRole("checkbox", { name: exactly(`${two.name} v1`) });
          if (!(await box.count())) await v.field("Search by name").fill(two.name);
          await box.check();
          await v.press("Save the contents");
          await v.taken(page(v), () => page(v).getByText(/^Saved/).first().waitFor());
        });
        else await publisher.put(`/api/products/${product.id}/members`, { resourceIds: [one.id, two.id] });
        await propagated(`${two.name} in ${name}`, serves(two, key), (r) => r.status === 200);
        if (hand) await hands.withdraw(partner, given, "RW Partner"); else await partner.del(`/api/subscriptions/${given}`);
        await propagated(`the access to ${name} given back`, serves(one, key), (r) => r.status === 401);
        // Every gateway of the environment has to confirm it, and the product is held until then.
        await becomes(product.id, given, "revoked");
        if (hand) await hands.as(publisher, async (v) => { await v.open("/rw_platform/products"); await found(v, name); await v.danger(`Delete ${name}`, name); await v.taken(page(v), () => page(v).getByText(name).first().waitFor({ state: "detached" })); });
        else await publisher.del(`/api/products/${product.id}`);
        must(`${name} is deleted`, !(await list<{ id: string }>(publisher, `/api/products?q=${name}`)).length);
        return { api: name, apiMs, propagationMs };
      } finally {
        await dropProduct(product.id).catch(() => {});
      }
    },

    async secret(hand) {
      await swept(publisher, "/api/credentials?environment=dev", "secret", (c) => publisher.del(`/api/credentials/${c.id}`));
      await swept(publisher, "/api/certificates?environment=dev", "secret", (c) => publisher.del(`/api/certificates/${c.id}`));
      const credential = named("secret"), certificate = named("secret");
      const first = await mint(PKI, "rw-tmp-client");
      // A renewal has to end later than what it renews, and a certificate counts in seconds.
      await Bun.sleep(1100);
      const second = await mint(PKI, "rw-tmp-client");
      const of = async (kind: "credentials" | "certificates", name: string) => (await list<{ id: string; name: string; thumbprint?: string; notAfter?: string }>(publisher, `/api/${kind}?environment=dev`)).find((x) => x.name === name);
      const add = (name: string, kind: string, fields: Array<[RegExp, string]>) => hands.as(publisher, async (v) => {
        await v.open("/rw_platform/credentials");
        await v.press(/^Add( a credential)?$/);
        await v.field("What kind", v.dialog()).selectOption(kind);
        await v.field("Name", v.dialog()).fill(name);
        for (const [label, value] of fields) await v.field(label, v.dialog()).fill(value);
        await v.press("Add credential", v.dialog());
        await v.closed();
      });
      const drop = (name: string) => hands.as(publisher, async (v) => {
        await v.open("/rw_platform/credentials");
        await v.danger(`Delete ${name}`, name);
        await v.taken(page(v), () => page(v).locator("main").getByText(name, { exact: true }).first().waitFor({ state: "detached" }));
      });
      const apiMs = await timed(() => hand
        ? add(credential, "basic", [[/^Username/, "rw-user"], [/^Password/, "rw-first"]])
        : publisher.post("/api/credentials", { environment: "dev", applicationId: PUBLISHER_APP, name: credential, kind: "basic", principal: "rw-user", secret: "rw-first" }));
      const { id } = (await of("credentials", credential))!;
      if (hand) await hands.renew(publisher, credential, [[/^Username/, "rw-other"], [/^New password/, "rw-second"]]);
      else await publisher.post(`/api/credentials/${id}/rotate`, { principal: "rw-other", secret: "rw-second" });
      if (hand) await add(certificate, "certificate", [[/^Certificate \(PEM\)/, first.certPem], [/^Private key/, first.keyPem]]);
      else await publisher.post("/api/certificates", { environment: "dev", applicationId: PUBLISHER_APP, name: certificate, certPem: first.certPem, chainPem: null, keyPem: first.keyPem });
      const before = (await of("certificates", certificate))!;
      if (hand) await hands.renew(publisher, certificate, [[/^Certificate \(PEM\)/, second.certPem], [/^Private key/, second.keyPem]]);
      else await publisher.post(`/api/certificates/${before.id}/renew`, { certPem: second.certPem, chainPem: null, keyPem: second.keyPem });
      must("the renewed certificate is another", JSON.stringify(await of("certificates", certificate)) !== JSON.stringify(before));
      if (hand) { await drop(credential); await drop(certificate); }
      else { await publisher.del(`/api/credentials/${id}`); await publisher.del(`/api/certificates/${before.id}`); }
      must("both are deleted", !(await of("credentials", credential)) && !(await of("certificates", certificate)));
      return { api: credential, apiMs };
    },

    async people(hand) {
      interface Account { id: string; username: string; disabled?: boolean; role?: string }
      const username = `rw-guest-${new Date().toISOString().slice(0, 10).replace(/-/g, "")}-${hand ? "screen" : "api"}`;
      const account = async () => (await list<Account>(root, "/api/users")).find((u) => u.username === username);
      const secret = (what: string) => `Rw-${what}-${crypto.randomUUID()}`;
      const given = secret("given"), chosen = secret("chosen"), again = secret("again");
      const there = await account();
      const apiMs = await timed(async () => {
        if (there) {
          // The day's account again: let in, with a password somebody else gave it, as a new one is.
          await root.patch(`/api/users/${there.id}`, { disabled: false, role: "member" }, { "if-match": "*" });
          await root.post(`/api/users/${there.id}/password`, { password: given });
        } else if (hand) await hands.as(root, async (v) => {
          await v.open("/users");
          await v.press("Create a local account");
          await v.field("Username").fill(username);
          await v.shown(/^Name/).fill("RW guest");
          await v.field(/^Email/).fill(`${username}@rw.example`);
          await v.field("First password").fill(given);
          await v.press("Create the account");
          await v.taken(page(v), () => page(v).getByText(username).first().waitFor());
        });
        else await root.post("/api/users", { username, displayName: "RW guest", email: `${username}@rw.example`, password: given });
      });
      const { id } = await waitFor(`the account ${username}`, account);
      const user = (work: (v: Visit) => Promise<unknown>) => hands.as(root, async (v) => { await v.open(`/users/${id}`); await work(v); });
      const guest = new Client(root.endpoint, username, given);
      const signsIn = async (password: string) => { const c = new Client(root.endpoint, username, password); try { await c.login(); return c; } catch { return null; } };
      /** What the account may do, asked with the session it has. */
      const may = async (path: string) => (await guest.request("GET", path)).status;
      try {
        if (hand) await hands.screens.first(username, given, chosen, hands.action);
        else { await guest.login(); await guest.changePassword(chosen); }
        guest.password = chosen;
        await guest.login();
        must("an account without rights sees no accounts", (await may("/api/users")) === 403);

        if (hand) await user(async (v) => { await v.press(/^Make an administrator…/); await v.press("Make an administrator"); await v.button("Make a member").waitFor(); });
        else await root.patch(`/api/users/${id}`, { role: "admin" }, { "if-match": "*" });
        must("an administrator sees the accounts", (await may("/api/users")) === 200);
        if (hand) await user(async (v) => { await v.press("Make a member"); await v.button(/^Make an administrator/).first().waitFor(); });
        else await root.patch(`/api/users/${id}`, { role: "member" }, { "if-match": "*" });
        must("and a member does not", (await may("/api/users")) === 403);

        const label = `RW guest ${salt}${++n}`;
        if (hand) await user(async (v) => { await v.shown(/^Name/).fill(label); await v.press("Save"); await v.taken(page(v), () => page(v).getByRole("heading", { name: label }).first().waitFor()); });
        else await root.patch(`/api/users/${id}`, { displayName: label }, { "if-match": "*" });

        // An application of its own; the account joins it from its own page, leaves it on the application's, and the other way round.
        await swept(root, "/api/applications", "app", (a) => root.del(`/api/applications/${a.id}`));
        const name = named("app"), renamed = named("app");
        if (hand) await hands.as(root, async (v) => { await v.open("/applications"); await v.press("Create an application"); await v.shown(/^Name/).fill(name); await v.press("Create application"); await v.taken(page(v), () => page(v).getByText(name).first().waitFor()); });
        else await root.post("/api/applications", { name });
        const application = (await list<{ id: string; name: string }>(root, "/api/applications")).find((a) => a.name === name)!;
        const member = async () => (await guest.request("GET", "/api/me")).text.includes(application.id);
        const onApplication = (work: (v: Visit) => Promise<unknown>) => hands.as(root, async (v) => { await v.open(`/applications/${application.id}`); await work(v); });
        const leaves = async (v: Visit, what: string) => { await row(v, what, "Remove").getByRole("button", { name: /^Remove/ }).first().click(); await v.press("Remove", v.dialog()); await v.closed(); };
        if (hand) await user(async (v) => { await page(v).locator("#grant-application").selectOption(application.id); await v.press("Add"); await v.taken(page(v), () => row(v, name, "Remove").waitFor()); });
        else await root.put(`/api/users/${id}/applications/${application.id}`);
        must("the account is in the application", await member());
        if (hand) await onApplication((v) => leaves(v, label)); else await root.del(`/api/users/${id}/applications/${application.id}`);
        must("and no more", !(await member()));
        if (hand) {
          await onApplication(async (v) => { await page(v).locator("#add-member-search").fill(username); await row(v, username, "Add").getByRole("button", { name: /^Add/ }).first().click(); await v.taken(page(v), () => row(v, label, "Remove").waitFor()); });
          await user((v) => leaves(v, name));
          await onApplication(async (v) => { await v.shown(/^Name/).fill(renamed); await v.press("Save"); await v.taken(page(v), () => page(v).getByRole("heading", { name: renamed }).first().waitFor()); await v.danger(`Delete ${renamed}`, renamed); await v.taken(page(v), () => page(v).waitForURL((url) => !url.pathname.includes(application.id))); });
        } else {
          await root.patch(`/api/applications/${application.id}`, { name: renamed }, { "if-match": "*" });
          await root.del(`/api/applications/${application.id}`);
        }
        must("the application is deleted", !(await list<{ id: string }>(root, "/api/applications")).some((a) => a.id === application.id));

        // Its own sessions: one ended, then all but the one that asks.
        const other = (await signsIn(chosen))!, third = (await signsIn(chosen))!;
        if (hand) await hands.as(guest, async (v) => {
          await v.open("/account");
          await page(v).locator("main").getByRole("button", { name: "Revoke", exact: true }).first().click();
          await Bun.sleep(1000);
          await v.press(/^Revoke every other session/);
          await v.press(/^Revoke \d+ sessions?$/, v.dialog());
          await v.closed();
        });
        else {
          const mine = await list<{ id: string; current: boolean }>(other, "/api/my/sessions");
          await other.del(`/api/my/sessions/${mine.find((s) => !s.current)!.id}`);
          await other.post("/api/my/sessions/revoke-all");
        }
        must("no session but its own is left", (await third.alive()) === false);

        if (hand) await user(async (v) => { await v.field(/^A new password for/).fill(again); await v.press("Set it"); await v.taken(page(v), () => page(v).getByText("Must change password").waitFor()); });
        else await root.post(`/api/users/${id}/password`, { password: again });
        must("the old password is no more", !(await signsIn(chosen)));
        const late = await signsIn(again);
        must("and the new one is", late);
        if (hand) await user(async (v) => { await v.press(/^Revoke every session \(/); await v.press("Revoke every session"); await Bun.sleep(1000); });
        else await root.del(`/api/users/${id}/sessions`);
        must("an administrator signed the account out", (await late!.alive()) === false);

        const shut = () => hand ? user(async (v) => { await v.danger(/^Disable /, username); await v.taken(page(v), () => v.button("Let them back in").waitFor()); }) : root.patch(`/api/users/${id}`, { disabled: true }, { "if-match": "*" });
        await shut();
        must("a disabled account cannot sign in", !(await signsIn(again)));
        if (hand) await user(async (v) => { await v.press("Let them back in"); await v.taken(page(v), () => v.button("Let them back in").waitFor({ state: "detached" })); });
        else await root.patch(`/api/users/${id}`, { disabled: false }, { "if-match": "*" });
        must("and can when it is let back in", await signsIn(again));
        return { api: username, apiMs };
      } finally {
        await root.request("PATCH", `/api/users/${id}`, { disabled: true, role: "member" }, { "if-match": "*" });
      }
    },

    async trust(hand) {
      interface Anchor { id: string; name: string }
      const environments = ["test", "prod"];
      for (const environment of environments) await swept<Anchor>(root, `/api/trust/anchors?environment=${environment}`, "anchor", (a) => root.del(`/api/trust/anchors/${a.id}`));
      interface Rule { id: string; hostPattern: string }
      const rules = () => list<Rule>(root, "/api/trust/deny-rules");
      for (const rule of (await rules()).filter((r) => r.hostPattern.startsWith("rw-tmp-"))) await root.del(`/api/trust/deny-rules/${rule.id}`);
      const name = named("anchor"), pem = readFileSync(`${PKI}/foreign-ca.pem`, "utf8"), host = `${named("host")}.invalid`, reason = "the soak blocks a host that does not exist";
      const anchor = async (environment: string) => (await list<Anchor>(root, `/api/trust/anchors?environment=${environment}`)).find((a) => a.name === name);
      const trust = (environment: string, work: (v: Visit) => Promise<unknown>) => hands.as(root, async (v) => { await v.open(`/trust?environment=${environment}`); await work(v); });
      const apiMs = await timed(async () => {
        if (hand) return trust("test", async (v) => {
          const add = v.button(/^(Add|Register) an? /);
          if (await add.count()) await add.first().click();
          await v.field("Certificate (PEM)").fill(pem);
          await v.press("Read this certificate");
          await v.field("Name it").fill(name);
          await v.button(/^(Register|Trust)/).last().click();
          await v.taken(page(v), () => row(v, name, "Delete").waitFor());
        });
        const seen = await root.post<{ subject: string }>("/api/trust/anchors/preview", { pem });
        must("the certificate is read before it is trusted", JSON.stringify(seen).includes("somebody else"));
        await root.post("/api/trust/anchors", { environment: "test", name, pem });
      });
      const { id } = (await anchor("test"))!;
      if (hand) await trust("prod", async (v) => {
        const open = v.button(/^Copy from/);
        if (await open.count()) await open.first().click();
        await v.field(/^From/).selectOption("test");
        await page(v).getByRole("checkbox", { name: new RegExp(name) }).check();
        await v.press("Show me what this would do");
        await v.press(/^Copy into PROD/);
        await v.taken(page(v), () => row(v, name, "Delete").waitFor());
      });
      else { await root.post("/api/trust/anchors/copy-from", { fromEnvironment: "test", environment: "prod", ids: [id] }); await root.post("/api/trust/anchors/copy-from", { fromEnvironment: "test", environment: "prod", ids: [id], dryRun: false }); }
      must("the copy is there", await anchor("prod"));
      for (const environment of environments) {
        if (hand) await trust(environment, async (v) => { await row(v, name, "Delete").getByRole("button", { name: /^Delete/ }).first().click(); await v.danger("Delete this authority", name); await v.taken(page(v), () => page(v).locator("main").getByText(name).first().waitFor({ state: "detached" })); });
        else await root.del(`/api/trust/anchors/${(await anchor(environment))!.id}`);
        must(`the authority is no more trusted in ${environment}`, !(await anchor(environment)));
      }

      if (hand) await trust("dev", async (v) => {
        await v.press("Blocked backends");
        await v.press("Block a host");
        await v.field("Host pattern").fill(host);
        await v.field("Reason").fill(reason);
        await v.press("What would this block?");
        await page(v).getByText(/blocks nothing that is running/).waitFor();
        await v.press("Block this host");
        await v.taken(page(v), () => row(v, host, "Delete").waitFor());
      });
      else { await root.post("/api/trust/deny-rules/preview", { hostPattern: host, environment: null, scheme: null }); await root.post("/api/trust/deny-rules", { hostPattern: host, environment: null, scheme: null, reason }); }
      const api = pick("rest-plain")!;
      const refused = await publisher.request("PUT", `/api/resources/${api.id}/binding`, { environment: "dev", urls: [`http://${host}`] });
      must(`a backend at a blocked host is refused (${refused.status} ${refused.text.slice(0, 120)})`, refused.status >= 400 && refused.text.includes(reason));
      const rule = (await rules()).find((r) => r.hostPattern === host)!;
      if (hand) await trust("dev", async (v) => { await v.press("Blocked backends"); await row(v, host, "Delete").getByRole("button", { name: /^Delete/ }).first().click(); await v.danger("Delete this rule", host); await v.taken(page(v), () => page(v).locator("main").getByText(host).first().waitFor({ state: "detached" })); });
      else await root.del(`/api/trust/deny-rules/${rule.id}`);
      must("the host is blocked no more", !(await rules()).some((r) => r.hostPattern === host));

      return { api: name, apiMs };
    },

    async fleet(hand) {
      interface Gateway { environment: string; name: string; label: string | null; paused: boolean }
      const all = () => list<Gateway>(root, "/api/gateways");
      // A replica that is listed and never comes holds up every change in its environment, so none is left, whatever happened.
      const clear = async () => {
        interface Replica { id: string; gateway: string; revoked: boolean }
        const { instances } = await waitFor("the replicas of test", () => root.get<{ instances: Replica[] }>("/api/targets/test/health"));
        for (const replica of instances.filter((i) => i.gateway.startsWith("rw-tmp-") && !i.revoked)) await root.request("DELETE", `/api/instances/${replica.id}`);
        for (const g of (await all()).filter((g) => g.name.startsWith("rw-tmp-"))) await root.request("DELETE", `/api/gateways/${g.environment}/${g.name}`);
      };
      await clear();
      const name = named("gw").slice(0, 30), path = `/api/gateways/test/${name}`, label = "made by the soak";
      const mine = async () => (await all()).find((g) => g.name === name);
      const gateways = (work: (v: Visit) => Promise<unknown>, at = "/gateways?environment=test") => hands.as(root, async (v) => { await v.open(at); await work(v); });
      const apiMs = await timed(() => hand
        ? gateways(async (v) => { await v.press("Add a gateway to TEST"); await v.shown(/^Name/).fill(name); await v.press("Add gateway"); await v.taken(page(v), () => page(v).getByText(name).first().waitFor()); })
        : root.post("/api/gateways", { environment: "test", name, label: null, publicUrl: null, intranetUrl: null }));
      try {
        const press = (what: RegExp, v: Visit) => row(v, name, what.source.replace(/[^\w ]/g, "")).getByRole("button", { name: what }).first().click();
        if (hand) await gateways(async (v) => { await v.press(`Edit gateway ${name}`); await v.field(/^Locality/).fill(label); await v.press("Save changes"); await v.taken(page(v), () => page(v).getByText(label).first().waitFor()); });
        else await root.patch(path, { label });
        must("the gateway has its label", (await mine())?.label === label);
        if (hand) await gateways(async (v) => { await press(/^Pause deployments/, v); await v.press("Pause deployments"); await v.taken(page(v), () => row(v, name, "Resume deployments").waitFor()); });
        else await root.patch(path, { paused: true });
        must("the gateway is paused", (await mine())?.paused);
        if (hand) await gateways(async (v) => { await press(/^Resume deployments/, v); await v.taken(page(v), () => row(v, name, "Pause deployments").waitFor()); });
        else await root.patch(path, { paused: false });
        must("and is not any more", !(await mine())?.paused);
        const replica = `${name}-1`;
        const token = hand
          ? await hands.as(root, async (v) => { await v.open(`/gateways/test/${name}`); await v.press("Mint a replica token"); await v.field("Replica name").fill(replica); await v.press("Mint token"); const code = page(v).locator("code", { hasText: /^[\w.-]{30,}$/ }).first(); await v.taken(page(v), () => code.waitFor()); const text = (await code.textContent())!.trim(); await v.press("Done"); return text; })
          : (await root.post<{ token: string }>("/api/targets/test/instances", { name: replica, gateway: name })).token;
        const poll = () => fetch(`${root.endpoint.url}/api/gateway/poll`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: "{}", signal: AbortSignal.timeout(20_000), tls: root.endpoint.ca ? { ca: root.endpoint.ca } : undefined } as RequestInit).then(async (r) => { await r.arrayBuffer(); return r.status; });
        must("the token is known", (await poll()) !== 401);
        const instance = await waitFor("the replica to be listed", async () => (await root.get<{ instances: Array<{ id: string; name: string }> }>("/api/targets/test/health")).instances.find((i) => i.name === replica));
        if (hand) await gateways(async (v) => { await row(v, replica, "Revoke").getByRole("button", { name: /^Revoke/ }).first().click(); await v.danger(`Revoke ${replica}`, replica); await Bun.sleep(1500); }, `/gateways/test/${name}`);
        else await root.del(`/api/instances/${instance.id}`);
        must("the revoked token is not known", (await poll()) === 401);
        if (hand) await gateways(async (v) => { await v.danger(`Remove the ${name} gateway from TEST`, name); await v.taken(page(v), () => page(v).locator("main").getByText(name).first().waitFor({ state: "detached" })); }); else await root.del(path);
        must("the gateway is removed", !(await mine()));
        return { api: name, apiMs };
      } finally {
        await clear();
      }
    },

    async life(hand) {
      await sweepApis("life");
      const name = named("life");
      const of = async (version: string) => waitFor(`${name} ${version}`, async () => (await apis(name)).find((r) => r.apiVersion === version));
      const apiMs = await timed(() => hand
        ? hands.as(publisher, async (v) => {
            await v.open("/rw_platform/publish");
            await v.field("API name").fill(name);
            await v.field("Domain").selectOption("IT");
            await v.field(/^Sub-domain/).selectOption("Solution");
            await v.press("Next: Define");
            await v.write(JSON.stringify(spec(), null, 2));
            await v.press("Next: Route");
            await v.field("DEV backend URL").fill(backendOf(name));
            await v.press("Publish to DEV");
            await v.taken(page(v), () => page(v).waitForURL(/\/apis\/res_/));
          })
        : publishByCommand(name));
      const v1 = await of("v1"), address = await addressOf(v1.id), product = await productOf(name);
      const { primaryKey: key, subscriptionId } = await subscribeOne(publisher, consumer, product.id, "dev");
      try {
        const propagationMs = await propagated(`${name} served`, () => reach(`${address}/fast`, key), (r) => r.status === 200);
        // Its words and its policy, in one change or in two.
        const marker = `life-${salt}-${++n}`, header = { "headers.response": { set: { "x-rw-life": marker } } };
        if (hand) await hands.describe(publisher, v1.id, marker); else await configure(v1.id, { description: marker });
        await change(hand, v1.id, header);
        await propagated(`${marker} on ${name}`, () => reach(`${address}/fast`, key), (r) => r.headers.get("x-rw-life") === marker);

        // A revision that is not out yet may still be corrected; then it is released as corrected.
        await publisher.post(`/api/resources/${v1.id}/revisions`, { spec: spec("mistaken") });
        const newest = (await list<{ id: string; rev: number; versionDigest: string }>(publisher, `/api/resources/${v1.id}/revisions`)).sort((a, b) => b.rev - a.rev)[0]!;
        const correct = () => publisher.ok("PUT", `/api/revisions/${newest.id}/spec`, { spec: spec("corrected") }, [200], { "if-match": `"${newest.versionDigest}"` });
        if (hand) await hands.as(publisher, async (v) => {
          await v.open(`/apis/${v1.id}/revisions`);
          const box = page(v).locator("#correct-spec");
          if (!(await box.isVisible())) await page(v).getByText("Correct the newest revision").first().click();
          await box.fill(JSON.stringify(spec("corrected")));
          await v.press(`Replace revision ${newest.rev}`);
          await v.taken(page(v), () => page(v).getByText(/now carries the definition/).first().waitFor());
        }).catch(async (err: Error) => {
          // A portal from before the repair refuses what its own form sends (features.ts, `since`): then the API has to.
          if (!/If-Match is required/.test(err.message) || !before(hands.screens.release, "1.6.5")) throw err;
          await correct();
        });
        else await correct();
        await release(publisher, v1.id, newest.rev, "dev");
        await propagated(`the corrected r${newest.rev} of ${name}`, () => reach(`${address}/fast/corrected`, key), (r) => r.status === 200);
        must("the mistake is nowhere", (await reach(`${address}/fast/mistaken`, key)).status === 404);

        if (hand) await hands.as(publisher, async (v) => {
          await v.open(`/apis/${v1.id}/properties`);
          await v.press("New version");
          await v.press("Publish v2 to DEV", v.dialog());
          await v.closed();
        });
        else {
          const now = (await publisher.get<{ settings: { policy: unknown; backend: { pool: unknown; rule?: string }; gateways: string[] } }>(`/api/resources/${v1.id}/editor?environment=dev`)).settings;
          await publisher.post("/api/publish", { applicationId: PUBLISHER_APP, name, kind: "rest", apiVersion: "v2", sourceResourceId: v1.id, productId: product.id, domain: "IT", subdomain: "Solution", pool: now.backend.pool, rule: now.backend.rule ?? "failover", gateways: now.gateways, policy: now.policy, spec: spec() }, command());
        }
        const v2 = await of("v2"), second = await addressOf(v2.id);
        await propagated(`${name} v2 under the same key`, () => reach(`${second}/fast`, key), (r) => r.status === 200);

        // To test: planned for later, called off, then at once.
        const due = new Date(Date.now() + 3 * 86_400_000);
        const pending = async () => (await publisher.get<{ latest: null | { id: string; state: string } }>(`/api/resources/${v1.id}/promotion-schedules?environment=test`)).latest;
        if (hand) await hands.as(publisher, async (v) => {
          await v.open(`/apis/${v1.id}/properties`);
          await v.press("Promote to TEST");
          const dialog = v.dialog();
          await v.field(/^TEST backend URL/, dialog).fill(backendOf(name));
          await v.field(/^Schedule promotion/, dialog).fill(due.toISOString().slice(0, 16));
          await v.press("Schedule and notify consumers", dialog);
          await v.taken(dialog, () => v.button("Cancel scheduled promotion", dialog).waitFor());
          must("the promotion is planned", (await pending())?.state === "pending");
          await v.press("Cancel scheduled promotion", dialog);
          await v.taken(dialog, () => v.button("Cancel scheduled promotion", dialog).waitFor({ state: "detached" }));
          must("and called off", (await pending())?.state === "cancelled");
          await v.field(/^TEST backend URL/, dialog).fill(backendOf(name));
          await v.press("Promote to TEST", dialog);
          await v.closed(dialog);
        });
        else {
          const { reviewDigest } = await publisher.get<{ reviewDigest: string }>(`/api/resources/${v1.id}/promotion-preview?to=test`);
          const gateways = (await publisher.get<{ settings: { gateways: string[] } }>(`/api/resources/${v1.id}/editor?environment=dev`)).settings.gateways;
          await publisher.post(`/api/resources/${v1.id}/promotion-schedules`, { environment: "test", backendUrl: backendOf(name), gateways, reviewDigest, dueAt: due.toISOString() }, command());
          must("the promotion is planned", (await pending())?.state === "pending");
          await publisher.del(`/api/resources/${v1.id}/promotion-schedules/${(await pending())!.id}`);
          must("and called off", (await pending())?.state === "cancelled");
          await publisher.post(`/api/resources/${v1.id}/promote`, { environment: "test", backendUrl: backendOf(name), gateways }, command());
        }
        // Without a key: 401 says the gateways of test have the route, where there are any.
        if (await livesIn("test")) await propagated(`${name} in test`, () => reach(`${address}/fast`, undefined, "test"), (r) => r.status === 401);
        if (!hand) {
          await publisher.post(`/api/resources/${v1.id}/policy/copy-from`, { fromEnvironment: "dev", environment: "test", units: ["headers.response"] });
          must("the policy is copied", JSON.stringify(await publisher.get(`/api/resources/${v1.id}/policy?environment=test`)).includes(marker));
        }

        // Given to another application, both versions at once, which then deletes them. An administrator's to do, as nobody is in both.
        if (hand) await hands.as(root, async (v) => {
          await v.open("/rw_platform/apis");
          await v.field("Search this application's APIs").fill(name);
          await v.press(`Change who owns ${name}`);
          await v.field("New owner", v.dialog()).selectOption(PARTNER_APP);
          await v.field(/^Why/, v.dialog()).fill("the soak gives an API away");
          await v.press("Hand it over", v.dialog());
          await v.taken(v.dialog(), () => v.button("Done", v.dialog()).click());
        });
        else await root.post(`/api/resources/${v1.id}/owner`, { applicationId: PARTNER_APP, reason: "the soak gives an API away" }, { ...command(), "if-match": (await editor(v1.id)).resource.etag });
        must("both versions have a new owner", (await apis(name)).every((r) => r.applicationId === PARTNER_APP));
        must("whose they were can change them no more", (await publisher.request("PATCH", `/api/resources/${v1.id}`, { description: "mine" }, { "if-match": "*" })).status === 403);
        for (const version of ["v2", "v1"]) {
          if (hand) await hands.as(partner, async (v) => {
            await v.open(`/${PARTNER_APP}/apis`);
            await v.field("Search this application's APIs").fill(name);
            await v.press(`Delete ${name} ${version}`);
            await v.dialog().getByRole("textbox").fill(name);
            await v.dialog().locator("details.danger-zone button, .danger-zone button").last().click();
            await v.closed();
          });
          else await partner.del(`/api/resources/${version === "v1" ? v1.id : v2.id}`);
        }
        await propagated(`${name} deleted`, () => reach(`${address}/fast`, key), (r) => r.status === 404 || r.status === 401);
        must("no version is left", !(await apis(name)).length);
        return { api: name, apiMs, propagationMs };
      } finally {
        await consumer.request("DELETE", `/api/subscriptions/${subscriptionId}`);
        await sweepApis("life");
      }
    },

    async undo(hand) {
      await sweepApis("undo");
      const name = named("undo");
      const pause = (paused: boolean) => root.patch("/api/gateways/test/managed", { paused });
      await publishByCommand(name);
      const { id } = await waitFor(name, async () => (await apis(name))[0]);
      type Operation = { id: string; state: string; createdAt: string; kind: string; environment: string };
      const operations = async () => (await list<Operation & { resourceId: string }>(publisher, `/api/operations?limit=100&resource=${id}`)).filter((o) => o.resourceId === id);
      const settled = (what: string) => waitFor(`${what} to be done`, async () => (await operations()).every((o) => ["complete", "superseded", "failed"].includes(o.state)), { timeoutMs: 120_000 });
      const limitOf = async () => (await editor(id)).settings.policy.timeoutMs;
      const limit = (timeoutMs: number) => ({ timeoutMs });
      try {
        await settled("the publication");
        await configure(id, { policy: { ...(await editor(id)).settings.policy, ...limit(5000) } });
        await settled("the first limit");
        const good = (await operations()).sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0]!;
        await configure(id, { policy: { ...(await editor(id)).settings.policy, ...limit(7000) } });
        await settled("the second limit");
        const apiMs = await timed(async () => {
          if (hand) return hands.as(publisher, async (v) => {
            await v.open(`/apis/${id}/history`);
            // The newest first: the last but one has the limit that was right.
            const change = page(v).locator("details", { has: page(v).getByText("Change timeline") }).nth(1);
            await change.locator("summary").click();
            await v.press("Preview operating limits", change);
            await v.press("Restore these limits", change);
            await v.taken(page(v), async () => { await waitFor("the limit to be put back", async () => (await limitOf()) === 5000); });
          });
          const { digest } = await publisher.post<{ digest: string }>(`/api/operations/${good.id}/restore`, { preview: true });
          await publisher.post(`/api/operations/${good.id}/restore`, { digest }, { ...command(), "if-match": (await editor(id)).resource.etag });
        });
        must("the limit is what it was", (await limitOf()) === 5000);
        await settled("the restored limit");

        if (!(await livesIn("test"))) return { api: name, apiMs };
        await publisher.post(`/api/resources/${id}/promote`, { environment: "test", backendUrl: backendOf(name) }, command());
        await settled("the promotion");
        await pause(true);
        try {
          await configure(id, { policy: { ...(await editor(id, "test")).settings.policy, ...limit(9000) } }, "test");
          const waiting = await waitFor("the change to wait", async () => (await operations()).find((o) => o.environment === "test" && !["complete", "superseded", "failed"].includes(o.state)));
          if (hand) await hands.as(publisher, async (v) => {
            await v.open(`/apis/${id}/history?environment=test`);
            await v.press(/^Cancel change/);
            await v.press("Cancel change", v.dialog());
            // What the list says in red under the change is why it waits, not a refusal: only the question may say one.
            await v.closed();
            await waitFor("the change to be called off", async () => (await operations()).find((o) => o.id === waiting.id)?.state === "superseded");
          });
          else await publisher.post(`/api/operations/${waiting.id}/cancel`);
          must("the change is called off", (await operations()).find((o) => o.id === waiting.id)?.state === "superseded");
        } finally {
          await pause(false);
        }
        return { api: name, apiMs };
      } finally {
        await sweepApis("undo");
      }
    },

    async tryout(hand) {
      const api = pick("rest-plain")!;
      const subscription = state.keys[api.productId!]!.dev!.subscriptionId;
      const at = `/api/playground/history?resourceId=${api.id}&environment=dev`;
      interface Call { id: string }
      const history = async () => { const b = await consumer.get<{ items?: Call[] } | Call[]>(at); return Array.isArray(b) ? b : b.items ?? []; };
      interface Check { id: string; name: string }
      const checks = () => list<Check>(consumer, "/api/playground/checks");
      for (const check of (await checks()).filter((c) => c.name.startsWith("rw-tmp-"))) await consumer.del(`/api/playground/checks/${check.id}`);
      await consumer.request("DELETE", `/api/playground/history?resourceId=${api.id}&environment=dev`);
      const name = named("check");
      const apiMs = await timed(async () => {
        if (hand) return hands.as(consumer, async (v) => {
          await v.open(`/apis/${api.id}/playground`);
          await v.field("Operation").selectOption("fast");
          const as = v.field("Call as");
          if (await as.count()) await as.selectOption(subscription);
          await v.press("Send");
          await v.taken(page(v), () => page(v).getByText(/\b200\b/).first().waitFor());
          await v.button(/^Delete the GET .* call from your history/).first().click();
          await v.taken(page(v), () => v.button(/^Delete the GET .* call from your history/).first().waitFor({ state: "detached" }));
          await page(v).getByText("Save or compare checks").click();
          await v.field("Collection").fill("soak");
          await v.field("Check name").fill(name);
          await v.press("Save fast in DEV");
          await v.taken(page(v), () => page(v).getByText(name).first().waitFor());
          await v.press("Run in DEV", row(v, name, "Run in DEV"));
          await v.taken(page(v), () => row(v, name, "Run in DEV").getByText(/pass/i).first().waitFor());
          await v.danger(/^Delete check/, name, row(v, name, "Run in DEV"));
          await v.taken(page(v), () => page(v).getByText(name).first().waitFor({ state: "detached" }));
        });
        const sent = await consumer.post<{ response: { status: number | null } }>("/api/playground", { resourceId: api.id, environment: "dev", subscriptionId: subscription, keyKind: "primary", operationId: "fast", pathParams: {}, query: [], headers: [], body: null });
        must(`the playground's call is served (${JSON.stringify(sent.response).slice(0, 160)})`, sent.response.status === 200);
        await consumer.del(`/api/playground/history/${(await history())[0]!.id}`);
        must("the call is out of the history", !(await history()).length);
        await consumer.del(at);
        const { id } = await consumer.post<Check>("/api/playground/checks", { resourceId: api.id, environment: "dev", operationId: "fast", subscriptionId: subscription, name, collection: "soak", schedule: "manual", expected: { status: 200 }, pathParams: {} });
        const ran = await consumer.post<{ status: number; failures: unknown[] }>(`/api/playground/checks/${id}/run`);
        must(`the check passes (${JSON.stringify(ran).slice(0, 160)})`, ran.status === 200 && !ran.failures.length);
        await consumer.del(`/api/playground/checks/${id}`);
      });
      must("the check is deleted", !(await checks()).some((c) => c.name === name));
      return { api: api.name, apiMs };
    },

    async capture(hand) {
      const api = pick("rest-plain")!, reason = "the soak looks at what one API is sent";
      interface Window { id: string; resourceId: string }
      const open = async () => (await list<Window>(publisher, "/api/logs/body-capture")).filter((w) => w.resourceId === api.id);
      for (const w of await open()) await publisher.del(`/api/logs/body-capture/${w.id}`);
      try {
        const apiMs = await timed(() => hand
          ? hands.as(publisher, async (v) => { await v.open(`/apis/${api.id}/logs`); await v.press(/^Capture bodies for an hour/); await v.field("Why").fill(reason); await v.press("Start capturing"); await v.taken(page(v), () => v.button("Stop capturing").waitFor()); must("bodies are recorded", (await open()).length === 1); await v.press("Stop capturing"); await v.taken(page(v), () => v.button("Stop capturing").waitFor({ state: "detached" })); })
          : publisher.post("/api/logs/body-capture", { resourceId: api.id, environment: "dev", reason }));
        if (!hand) await publisher.del(`/api/logs/body-capture/${(await open())[0]!.id}`);
        must("and no more", !(await open()).length);
        return { api: api.name, apiMs };
      } finally {
        for (const w of await open()) await publisher.request("DELETE", `/api/logs/body-capture/${w.id}`);
      }
    },

    async rules(hand) {
      interface Rule { id: string; unit: string; value: { set?: Record<string, string> } }
      const rules = async (environment: string) => (await root.get<{ rules: Rule[] }>(`/api/policy/global?environment=${environment}`)).rules;
      const mine = async (environment: string) => (await rules(environment)).filter((r) => r.value?.set?.["x-rw-rule"]);
      const clear = async () => { for (const environment of ["test", "prod"]) for (const rule of await mine(environment)) await root.del(`/api/policy/global/rules/${rule.id}?environment=${environment}&confirm=1`); };
      await clear();
      const marker = `rule-${salt}-${++n}`;
      try {
        for (const unit of ["headers.request", "headers.response"]) await root.post("/api/policy/global/rules?environment=test", { unit, value: { set: { "x-rw-rule": marker } }, confirm: true });
        const before = await rules("test");
        const apiMs = await timed(async () => {
          if (hand) return hands.as(root, async (v) => {
            await v.open("/policy?environment=test");
            await v.press("Move Response headers earlier");
            const sure = v.button("Move it");
            await v.taken(page(v), async () => { for (let i = 0; i < 100; i++) { if (await sure.count()) await sure.first().click().catch(() => {}); if ((await rules("test")).map((r) => r.id).join() !== before.map((r) => r.id).join()) return; await Bun.sleep(300); } throw new Error("the order did not change"); });
          });
          const ids = before.map((r) => r.id);
          await root.post("/api/policy/global/order?environment=test", { rules: [...ids.slice(0, -2), ids.at(-1), ids.at(-2)], confirm: true });
        });
        must("the order is another", (await rules("test")).map((r) => r.id).join() !== before.map((r) => r.id).join());
        if (hand) await hands.as(root, async (v) => {
          await v.open("/policy?environment=prod");
          await v.field("Copy from").selectOption("test");
          await v.press("Show what would change…");
          await v.press("Copy the rules");
          await v.taken(page(v), async () => { await waitFor("the rules to be copied", async () => (await mine("prod")).length === 2); });
        });
        else await root.post("/api/policy/global/copy-from?environment=prod", { from: "test", confirm: true });
        must("the next environment has them too", (await mine("prod")).length === 2);
        return { api: marker, apiMs };
      } finally {
        await clear();
      }
    },

    async topic(hand) {
      interface Topic { id: string; name: string; environment: string; state: string; displayName: string; certificateId?: string | null }
      const all = async () => (await list<Topic>(publisher, "/api/kafka/topics")).filter((t) => t.state !== "deleted" && /rw-?tmp/i.test(t.displayName));
      const proxies = async () => (await list<Found>(root, "/api/resources?limit=100&q=rwtmp")).filter((r) => /rw-?tmp-?topic/.test(r.name));
      // A topic somebody may still use is not deleted, so their access goes first.
      const given = async (t: Topic) => { for (const a of await list<{ id: string; state: string; operation: string; applicationId: string }>(partner, `/api/kafka/access?topicId=${t.id}`)) if (a.applicationId === PARTNER_APP && ["read", "write"].includes(a.operation) && !["revoked", "revoking", "rejected", "cancelled"].includes(a.state)) await partner.request("DELETE", `/api/kafka/access/${a.id}`); };
      const clear = async () => { for (const t of await all()) await given(t); for (const r of await proxies()) await gone(root, `/api/resources/${r.id}`).catch(() => {}); for (const t of (await all()).sort((a) => (a.environment === "prod" ? -1 : 1))) await gone(publisher, `/api/kafka/topics/${t.id}`).catch(() => {}); };
      await clear();
      const displayName = `rwtmp topic ${salt}${++n}`, schema = (field: string) => JSON.stringify({ $schema: "http://json-schema.org/draft-07/schema#", title: "Soak", type: "object", properties: { id: { type: "string" }, [field]: { type: "string" } }, required: ["id"] }, null, 2);
      const mine = async (environment = "test") => (await all()).find((t) => t.displayName === displayName && t.environment === environment);
      const ready = (environment: string) => waitFor(`the topic in ${environment}`, async () => { const t = await mine(environment); return t?.state === "ready" && t; }, { timeoutMs: 120_000 });
      const at = (t: Topic, tab: string) => `/rw_platform/kafka/${t.name}/${tab}?environment=${t.environment}`;
      try {
        const apiMs = await timed(() => hand
          ? hands.as(publisher, async (v) => {
              await v.open("/rw_platform/kafka/new?environment=test");
              await v.press("Blank JSON template");
              await v.press("Next: Topic");
              await v.field("Display name").fill(displayName);
              await v.field("Domain").selectOption("IT");
              await v.press("Next: Review");
              await v.press("Create in TEST");
              await v.taken(page(v), async () => { await waitFor("the topic", () => mine()); });
            })
          : publisher.post("/api/kafka/topics", { applicationId: PUBLISHER_APP, displayName, version: "v1", domain: "IT", subdomain: null, size: "S", schemaType: "json", schemaDefinition: schema("note"), compatibility: null, description: "made by the soak", wikiLink: null }));
        const topic = await ready("test");
        if (hand) await hands.as(publisher, async (v) => {
          await v.open(at(topic, "details"));
          const words = page(v).getByRole("textbox", { name: "Description" });
          await words.fill("changed on the screen by the soak");
          const save = v.button("Save").and(page(v).locator(":enabled"));
          await save.first().click();
          await v.taken(page(v), async () => { await waitFor("the description", async () => JSON.stringify(await publisher.get("/api/kafka/topics")).includes("changed on the screen by the soak")); });
        });
        else { await publisher.patch(`/api/kafka/topics/${topic.id}`, { description: "changed by the soak" }); await publisher.patch(`/api/kafka/topics/${topic.id}`, { schemaType: "json", schemaDefinition: schema("more"), compatibility: null }); }
        await ready("test");

        interface Grant { id: string; state: string; operation: string; applicationId: string }
        const grants = async () => (await list<Grant>(partner, `/api/kafka/access?topicId=${topic.id}`)).filter((a) => a.applicationId === PARTNER_APP);
        if (hand) await hands.as(partner, async (v) => {
          await v.open(at(topic, "subscriptions").replace("rw_platform", PARTNER_APP));
          await v.press(/^Subscribe( to topic)?$/i);
          const dialog = v.dialog();
          await dialog.getByText(/OAuth/).first().click();
          await v.field("OAuth client id", dialog).fill("rw-soak-client");
          await dialog.getByRole("group", { name: "Access" }).getByRole("button", { name: /^Write/ }).first().click();
          await v.field("Purpose", dialog).fill("The soak asks for a topic");
          await v.press("Subscribe", dialog);
          await v.taken(dialog, () => v.button("Done", dialog).click());
        });
        else await partner.post(`/api/kafka/topics/${topic.id}/subscribe`, { applicationId: PARTNER_APP, purpose: "The soak asks for a topic", authType: "oauth", principal: "rw-soak-client", operations: ["read", "write"] });
        const subjects = new Set((await grants()).map((a) => a.id));
        interface Event { id: string; subject: string; state: string }
        const asked = async () => (await list<Event>(publisher, "/api/integration-events")).filter((e) => subjects.has(e.subject) && e.state === "awaiting-decision");
        await waitFor("the requests for the topic", async () => (await asked()).length > 0);
        for (let left = await asked(); left.length; left = await asked()) {
          if (hand) await hands.decide(publisher, topic.name, "Approve"); else await publisher.post(`/api/integration-events/${left[0]!.id}/decision`, { decision: "approved" });
        }
        await waitFor("the access to the topic", async () => (await grants()).every((a) => a.state === "active"), { timeoutMs: 120_000 });
        const write = (await grants()).find((a) => a.operation === "write")!;
        if (hand) await hands.as(partner, async (v) => {
          await v.open(at(topic, "playground").replace("rw_platform", PARTNER_APP));
          await v.press(/rw-soak-client.*WRITE/);
          const message = page(v).locator("main .cm-content");
          if (await message.count()) await v.write('{"id":"1"}'); else await page(v).locator("main textarea").last().fill('{"id":"1"}');
          // The first of that name chooses what to do, the last does it.
          await v.button("Write").last().click();
          await v.taken(page(v), () => page(v).locator("main").getByText(/offset/i).first().waitFor());
        });
        else await partner.post(`/api/kafka/topics/${topic.id}/playground`, { applicationId: PARTNER_APP, accessId: write.id, action: "produce", value: '{"id":"1"}' });
        for (const grant of (await grants()).filter((a) => ["read", "write"].includes(a.operation))) {
          if (hand) await hands.as(partner, async (v) => { await v.open(at(topic, "subscriptions").replace("rw_platform", PARTNER_APP)); await v.button(new RegExp(`^Revoke ${grant.operation.toUpperCase()} for rw-soak-client`)).first().click(); await v.danger("Revoke access", topic.name); await v.taken(page(v), async () => { await waitFor("the access to end", async () => ["revoked", "revoking"].includes((await grants()).find((a) => a.id === grant.id)?.state ?? "revoked")); }); });
          else await partner.del(`/api/kafka/access/${grant.id}`);
        }

        // Its HTTP proxy, which needs the portal's own before it, and a certificate of the topic's owner.
        const shared = { environment: "test", backendUrl: `${ORIGIN_B}/kafka`, clusterId: "rw-cluster" };
        if (hand) await hands.as(root, async (v) => {
          await v.open("/rw_platform/kafka-proxy?environment=test");
          const url = v.field("Kafka REST Proxy URL");
          if (!(await url.isVisible())) await page(v).getByText(/^Shared Kafka proxy/).first().click();
          await url.fill(shared.backendUrl);
          await v.field("Cluster id").fill(shared.clusterId);
          await v.button(/^(Save|Publish the shared proxy)$/).last().click();
          await v.taken(page(v), () => Bun.sleep(1500));
        });
        else await root.post("/api/kafka/proxy/shared", shared, command());
        // `published` is true as soon as it is asked for; a topic's proxy needs the address, which it has once it is released.
        await waitFor("the shared proxy", async () => (await root.get<{ environments: Array<{ environment: string; urls: string[] }> }>("/api/kafka/proxy")).environments.find((e) => e.environment === "test")?.urls.length, { timeoutMs: 90_000 });
        const certificate = state.certificates.test!;
        if (hand) await hands.as(publisher, async (v) => {
          await v.open("/rw_platform/kafka-proxy?environment=test");
          await v.press(/New HTTP Proxy/);
          const dialog = v.dialog();
          await v.field("Client certificate", dialog).waitFor();
          // The only topic there is stands as text.
          const which = dialog.locator("select", { has: page(v).locator("option", { hasText: topic.name }) });
          if (await which.count()) await which.selectOption({ label: topic.name });
          await v.field("Client certificate", dialog).selectOption(certificate);
          await v.press("Create HTTP Proxy", dialog);
          await v.closed(dialog);
        });
        else { await publisher.patch(`/api/kafka/topics/${topic.id}`, { certificateId: certificate }); await publisher.post(`/api/kafka/topics/${topic.id}/proxy`, {}, command()); }
        const proxy = await waitFor("the topic's HTTP proxy", async () => (await publisher.get<{ topics: Array<{ name: string; apiResourceId: string | null }> }>("/api/kafka/proxy")).topics.find((t) => t.name === topic.name)?.apiResourceId);
        await gone(publisher, `/api/resources/${proxy}`);

        if (hand) await hands.as(publisher, async (v) => { await v.open(at(topic, "details")); await v.press("Stage to PROD"); const sure = v.dialog().getByRole("button", { name: "Stage to PROD" }); await (await sure.count() ? sure : v.button("Stage to PROD").last()).click(); await v.taken(page(v), async () => { await waitFor("the topic in prod", () => mine("prod")); }); });
        else await publisher.post(`/api/kafka/topics/${topic.id}/stage`);
        await ready("prod");
        for (const environment of ["prod", "test"]) {
          const t = (await mine(environment))!;
          if (hand) await hands.as(publisher, async (v) => { await v.open(`/rw_platform/kafka?environment=${environment}`); await v.button(new RegExp(`^Delete .* in ${environment.toUpperCase()}`)).and(page(v).locator(`[aria-label*="${topic.name}"], [aria-label*="${displayName}"]`)).first().click(); await v.danger(`Delete in ${environment.toUpperCase()}`, topic.name); await v.taken(page(v), async () => { await waitFor("the topic to go", async () => !(await mine(environment)) || (await mine(environment))!.state === "deleting"); }); });
          else await publisher.del(`/api/kafka/topics/${t.id}`);
        }
        await waitFor("the topic to be gone", async () => !(await mine("test")) && !(await mine("prod")), { timeoutMs: 120_000 });
        return { api: topic.name, apiMs };
      } finally {
        await clear();
      }
    },

    async mcp(hand) {
      must("it is done through the API, as the portal has no screen for it", !hand);
      await sweepApis("mcp");
      const name = named("mcp"), param = `churn${salt}${n}`;
      // The estate need not hold one (RW_FEATURES), so this one is its own; what it is generated from is called …-src.
      const api = await publishOne(publisher, state, { index: -1, name, profile: PROFILES.find((p) => p.name === "mcp-from-rest")!, domain: DOMAINS[0]!, operations: 14 });
      const product = await publisher.post<{ id: string }>("/api/products", { name, applicationId: PUBLISHER_APP, resourceIds: [api.id] });
      try {
        const { primaryKey: key } = await subscribeOne(publisher, consumer, product.id, "dev");
        const tools = () => reach(api.basePath, key, "dev", { method: "tools/list" });
        await propagated(`${name} served`, tools, (r, body) => r.status === 200 && body.includes('"getItem"'));
        const item = await reach(api.basePath, key, "dev", { method: "tools/call", params: { name: "getItem", arguments: { id: "7" } } });
        must(`a tool's call becomes one of the REST API (${item.status})`, item.status === 200 && (await item.text()).includes("item 7"));

        const t0 = Date.now();
        const rest = (await publisher.get<{ generatedFrom?: { resourceId: string } }>(`/api/resources/${api.id}`)).generatedFrom?.resourceId;
        must(`${name} says which REST API it was generated from`, rest);
        const document = restSpec("Real-world items REST", 14) as { paths: Record<string, { get?: { parameters: unknown[] } }> };
        document.paths["/items/{id}"]!.get!.parameters.push({ name: param, in: "query", required: false, schema: { type: "string" } });
        await publisher.post(`/api/resources/${rest}/revisions`, { spec: document });
        const regenerated = await publisher.post<{ rev: number; unchanged?: boolean }>(`/api/resources/${api.id}/regenerate`);
        must("a new parameter makes a new revision", !regenerated.unchanged);
        must("which offers nothing before it is released", !(await (await tools()).text()).includes(param));
        await release(publisher, api.id, regenerated.rev, "dev");
        const apiMs = Date.now() - t0;
        const propagationMs = await propagated(`${param} in ${name}'s tools`, tools, (r, body) => r.status === 200 && body.includes(param));
        return { api: name, apiMs, propagationMs };
      } finally {
        await dropProduct(product.id).catch(() => {});
        await sweepApis("mcp");
      }
    },

    async messages(hand) {
      interface Message { id: string; at: string; applicationId: string; read: boolean }
      // Every approval of the others writes to both. Each way reads another one's, or the first would leave the second nothing.
      const [reader, application] = hand ? [partner, PARTNER_APP] : [consumer, "rw_consumer"];
      const mail = async () => (await list<Message>(reader, `/api/notifications?applicationId=${application}&limit=100`));
      const unread = async () => (await mail()).filter((m) => !m.read);
      const newest = (await mail())[0];
      // By hand one is opened, and there has to be another for the button that reads all.
      if (!newest || (await unread()).length < (hand ? 2 : 1)) return { apiMs: 0, skipped: true };
      const apiMs = await timed(async () => {
        if (hand) return hands.as(reader, async (v) => {
          await v.open(`/${application}/mail`);
          const item = v.button(/^Unread: /).first();
          await item.click();
          await Bun.sleep(1000);
          await v.open(`/${application}/mail`);
          const all = v.button("Mark all read");
          // Once more where a message came between: the button means what the page showed when it was pressed.
          await v.taken(page(v), async () => { await waitFor("all mail to be read", async () => { if (!(await unread()).some((m) => m.at <= newest.at)) return true; if (await all.isEnabled()) await all.click(); return false; }, { timeoutMs: 20_000 }); });
        });
        await reader.post(`/api/notifications/${(await unread())[0]!.id}/read`);
        await reader.post("/api/notifications/read", { applicationId: newest.applicationId, upTo: newest.at });
      });
      must("nothing is unread", !(await unread()).filter((m) => m.at <= newest.at).length);
      return { api: newest.applicationId, apiMs };
    },

    async estate(hand) {
      const [from, to] = [pick("rest-plain")!, pick("rest-latency") ?? pick("rest-nostrip")!];
      // Another day each time: the same announcement made again is the one that was acknowledged already.
      const day = new Date(Date.now() + (60 + Math.floor(Math.random() * 600)) * 86_400_000).toISOString().slice(0, 10);
      const at = (application: string) => `/api/management/applications/${application}/resources/${from.id}`;
      interface Integration { id: string; name: string; notice: { id: string } | null }
      // By its id: another version has the same name, and one that is released nowhere is answered by no gateway.
      const map = (v: Visit) => v.page.locator(`details.integration-resource:has(.integration-path a[href*="${from.id}"])`).first();
      const explore = async (v: Visit, application: string) => {
        await v.open(`/${application}/dashboard`);
        await v.press("Explore dependencies and migrations");
        for (let i = 0; i < 200 && !(await map(v).count()); i++) { await Bun.sleep(700); const next = v.button("Next"); if (!(await map(v).count()) && await next.count() && await next.isEnabled()) await next.click(); }
        await map(v).locator("summary").first().click();
      };
      const apiMs = await timed(async () => {
        if (hand) return hands.as(publisher, async (v) => {
          await explore(v, PUBLISHER_APP);
          await map(v).getByText("Explain an anonymous REST request").click();
          await v.field("Relative path", map(v)).fill("/fast");
          await v.field("Client IP", map(v)).fill("203.0.113.7");
          await v.press("Simulate", map(v));
          await v.taken(map(v), async () => { const waiting = v.button("Waiting for replica…", map(v)); await waiting.waitFor({ timeout: 5000 }).catch(() => {}); await waiting.waitFor({ state: "detached", timeout: 60_000 }); });
          await v.press("Plan migration", map(v));
          await v.field("Successor", map(v)).selectOption(to.id);
          await v.field(/^Migrate by/, map(v)).fill(day);
          await v.press("Announce migration", map(v));
          await v.taken(map(v), () => map(v).getByText(new RegExp(`by ${day}`)).first().waitFor());
        });
        const { id } = await publisher.post<{ id: string }>(`${at(PUBLISHER_APP)}/simulations?environment=dev`, { method: "GET", path: "/fast", ip: "203.0.113.7" });
        must("the call to be explained has a number", id);
        await publisher.post(`${at(PUBLISHER_APP)}/migrations?environment=dev`, { successorId: to.id, targetDate: day });
      });
      const notice = await waitFor("the announcement to reach the consumer", async () => {
        for (let p = 0; p < 200; p++) { const { resources, more } = await consumer.get<{ resources: Integration[]; more?: boolean }>(`/api/management/applications/rw_consumer/integrations?environment=dev&page=${p}`); const hit = resources.find((i) => i.id === from.id); if (hit) return hit.notice; if (!more) return null; }
        return null;
      });
      if (hand) await hands.as(consumer, async (v) => { await explore(v, "rw_consumer"); await v.press("Acknowledge migration", map(v)); await v.taken(map(v), () => v.button("Acknowledge migration", map(v)).waitFor({ state: "detached" })); });
      else await consumer.post(`${at("rw_consumer")}/acknowledgements?environment=dev`, { noticeId: notice!.id });

      // All of the checks, which is what is set where nobody chose otherwise.
      const objectives = async () => (await root.get<{ upgrade: { mode: string; revision: number } }>("/api/management/admin/objectives?environment=test")).upgrade;
      const roll = (mode: "paused" | "automatic") => async (v: Visit) => { await waitFor(`the roll-out to be ${mode}`, async () => { if ((await objectives()).mode === mode) return true; await v.button(mode === "paused" ? "Pause rollout" : "Resume version 9").click({ timeout: 5000 }); await Bun.sleep(1000); return (await objectives()).mode === mode; }, { timeoutMs: 120_000, intervalMs: 3000 }); };
      if (hand) await hands.as(root, async (v) => {
        await v.open("/dashboard");
        await v.press("Explore dependencies and migrations");
        await v.field("All applications").check();
        await page(v).getByText("Estate quality checks").click();
        for (const box of await page(v).locator("details", { has: page(v).getByText("Estate quality checks") }).getByRole("checkbox").all()) await box.check();
        await v.press("Apply to estate");
        await Bun.sleep(1500);
        await v.open("/gateways?environment=test");
        await v.press("Upgrade readiness · TEST");
        await roll("paused")(v);
        await roll("automatic")(v);
      });
      // What another system says of the application, asked anew.
      if (hand) await hands.as(root, async (v) => { await v.open("/integrations"); await v.press(/LeanIX/); await Bun.sleep(1500); });
      else await publisher.post(`/api/applications/${PUBLISHER_APP}/integrations/leanix`, {});
      if (!hand) {
        await root.put("/api/management/admin/quality", { checks: Object.keys(QUALITY_ACTIONS) });
        // Going on waits until every gateway there has what it should, which a topic just deleted holds up for a moment.
        for (const mode of ["paused", "automatic"]) await waitFor(`the roll-out to be ${mode}`, async () => (await root.request("PUT", "/api/management/admin/poll-rollout?environment=test", { mode, revision: (await objectives()).revision })).status === 200, { timeoutMs: 120_000, intervalMs: 3000 });
      }
      must("the roll-out goes on by itself", (await objectives()).mode === "automatic");
      return { api: from.name, apiMs };
    },
  };

  /** Whether a gateway of that environment is running: in a small estate test and prod have none. */
  async function livesIn(environment: string): Promise<boolean> {
    return (await root.get<{ environments: Array<{ environment: string; liveInstances: number }> }>("/api/meta")).environments.some((e) => e.environment === environment && e.liveInstances > 0);
  }
}