/**
 * The steps a person takes at the portal's screens (screens.ts) for what the churn otherwise does with one API call.
 *
 * The screens are no thin cover over the same calls: the workspace's Save sends one whole configuration
 * (`/api/resources/:id/configure`) where an API user writes units, bindings and releases one by one, and the wizard, the New
 * version and the Promote dialogs each have a route of their own. So a change made here is another test than the same change
 * made through the API, and both are held against the same gateway.
 */
import { readFileSync } from "node:fs";
import type { Locator } from "playwright-core";
import { UNIT_CATALOGUE } from "../shared/policy.ts";
import type { Client } from "./client.ts";
import { Screens, type Visit } from "./screens.ts";

/** The portal's own table of addresses, as text: it takes in the icons, which only a browser's build can. A new screen is read from its first day. */
const ADDRESSES = [...readFileSync(`${import.meta.dir}/../ui/src/lib/routes.ts`, "utf8").matchAll(/patterns: \[\s*"(\/[^":]*)"/g)].map((m) => m[1]!).filter((address) => address !== "/404");
const TITLES: Record<string, string> = Object.fromEntries(UNIT_CATALOGUE.map(({ key, title }) => [key, title]));

/** The innermost part of a screen that has this text and a button of that name: a row, a card, a list item. */
export const row = (v: Visit, text: string, button: string): Locator => {
  const has = (what: string) => `contains(concat(normalize-space(.),' ',@aria-label), ${JSON.stringify(what)})`;
  return v.page.locator(`xpath=(//main//*[contains(normalize-space(.), ${JSON.stringify(text)})][.//button[${has(button)}]])[last()]`);
};
/** Presses what opens a dialog's or a section's last step and waits until it is gone again. */
const gone = (v: Visit, what: Locator) => v.taken(v.page, () => what.waitFor({ state: "detached" }));
const saved = async (v: Visit) => {
  const save = v.button("Save changes");
  await save.click();
  // The screen is drawn anew from what was stored, and then there is nothing to save.
  await gone(v, save);
};
const at = (environment: string) => (environment === "dev" ? "" : `?environment=${environment}`);

export class Hands {
  readonly screens = new Screens();
  /** What is being done, for the picture that is left when it fails. */
  action = "visit";

  as = <T>(who: Client, work: (v: Visit) => Promise<T>): Promise<T> => this.screens.visit(this.action, who.person, work);

  /** An API's own policy, whole, in the editor under Advanced settings. */
  policy = (who: Client, id: string, policy: Record<string, unknown>, environment = "dev") => this.as(who, async (v) => {
    await v.open(`/apis/${id}/policies${at(environment)}`);
    const advanced = v.page.locator("details.workspace-advanced");
    await advanced.locator("summary").click();
    await v.write(JSON.stringify(policy, null, 2), advanced);
    await saved(v);
  });
  /** A new definition, pasted over the old one: saving it releases it. */
  definition = (who: Client, id: string, spec: unknown) => this.as(who, async (v) => {
    await v.open(`/apis/${id}/definition`);
    await v.write(typeof spec === "string" ? spec : JSON.stringify(spec, null, 2), v.page.getByRole("tabpanel"));
    await saved(v);
  });
  backend = (who: Client, id: string, url: string) => this.as(who, async (v) => {
    await v.open(`/apis/${id}/properties`);
    const field = v.field("Backend 1 URL");
    // Left there by a driver that was stopped between the two halves: with nothing changed the screen offers nothing to save.
    if (await field.inputValue() === url) return;
    await field.fill(url);
    await saved(v);
  });
  describe = (who: Client, id: string, text: string, environment = "dev") => this.as(who, async (v) => {
    await v.open(`/apis/${id}/properties${at(environment)}`);
    await v.page.getByRole("textbox", { name: "Description" }).fill(text);
    await saved(v);
  });
  rollback = (who: Client, id: string, rev: number) => this.as(who, async (v) => {
    await v.open(`/apis/${id}/revisions`);
    await v.press("Roll back", v.page.locator("tr", { has: v.page.getByText(new RegExp(`^(rev |r)?${rev}$`)) }));
    await v.press("Check what this would do");
    await v.press("Confirm the rollback");
    await v.taken(v.page, () => v.button("Done").click());
  });
  /** Access asked for in the catalog; the subscription's id, out of the address of its page. */
  subscribe = (who: Client, api: string, product: string, environment: string) => this.as(who, async (v) => {
    await v.open(`/catalog/${api}/subscribe?product=${product}&environment=${environment}`);
    await v.field("What will you use it for?").fill("The soak asks for access on the screen");
    await v.button(/^(Request access|Subscribe)$/).last().click();
    const link = v.page.getByRole("link", { name: "Open the subscription" });
    await v.taken(v.page, () => link.waitFor());
    return /\/subscriptions\/([\w-]+)/.exec((await link.getAttribute("href")) ?? "")![1]!;
  });
  /** The publisher's answer, on the Approvals screen. */
  decide = (who: Client, product: string, answer: "Approve" | "Reject") => this.as(who, async (v) => {
    await v.open("/rw_platform/approvals");
    await row(v, product, "Review").getByRole("button", { name: "Review" }).click();
    const dialog = v.dialog();
    const why = dialog.getByRole("textbox");
    if (await why.count()) await why.first().fill("decided on the screen by the soak");
    await v.press(answer, dialog);
    await v.closed(dialog);
  });
  /** A key of a subscription as its page shows it, after `Rotate` where asked. */
  key = (who: Client, subscription: string, rotate = false) => this.as(who, async (v) => {
    await v.open(`/subscriptions/${subscription}`);
    const line = v.page.locator("tr", { hasText: /^Primary/ });
    if (rotate) {
      await v.press("Rotate", line);
      await v.press("Rotate primary key", line);
    } else await v.press("Reveal", line);
    const code = line.locator("code");
    await v.taken(v.page, () => code.waitFor());
    return (await code.textContent())!.trim();
  });
  /** The consumer gives access back, on the subscription's own page. */
  withdraw = (who: Client, subscription: string, application: string) => this.as(who, async (v) => {
    await v.open(`/subscriptions/${subscription}`);
    await v.danger("Revoke this subscription", application);
    await v.taken(v.page, () => v.page.getByText(/Revok(ed|ing)/).first().waitFor());
  });
  /** A new secret for a credential, or a new certificate and key, by the row of its name. */
  renew = (who: Client, name: string, fields: Array<[label: RegExp, value: string]>) => this.as(who, async (v) => {
    await v.open("/rw_platform/credentials");
    await row(v, name, "Rotate").getByRole("button", { name: /^(Rotate|Renew)/ }).first().click();
    for (const [label, value] of fields) await v.field(label, v.dialog()).fill(value);
    await v.button(/^(Rotate|Renew)/, v.dialog()).last().click();
    await v.closed();
  });

  /** A rule for every API in dev that sets one header. */
  addRule = (who: Client, unit: string, name: string, value: string) => this.as(who, async (v) => {
    await v.open("/policy");
    await v.press("Add a rule");
    await v.dialog().getByRole("button", { name: new RegExp(`^${TITLES[unit]}`) }).click();
    await v.press("Add a header rule");
    await v.field("Header name").fill(name);
    await v.field("Header value").fill(value);
    await v.press("Review…");
    await v.press("Add the rule", v.dialog());
    await v.closed();
  });
  turnRule = (who: Client, unit: string, on: boolean) => this.as(who, async (v) => {
    await v.open("/policy");
    await v.press(`Switch ${on ? "on" : "off"} ${TITLES[unit]}`);
    await v.press(`Switch it ${on ? "on" : "off"}`, v.dialog());
    await v.closed();
  });
  removeRule = (who: Client, unit: string) => this.as(who, async (v) => {
    await v.open("/policy");
    await v.press(`Remove ${TITLES[unit]}`);
    await v.press("Remove the rule", v.dialog());
    await v.closed();
  });
  /** One API excepted from a rule for all, or held to it again, on its own Policies tab. */
  exceptRule = (who: Client, id: string, unit: string, excepted: boolean) => this.as(who, async (v) => {
    await v.open(`/apis/${id}/policies`);
    if (!excepted) await v.press(`End the exception from ${TITLES[unit]}`);
    else {
      await v.press(`Make an exception from ${TITLES[unit]}`);
      await v.field(/^(Reason|Why)/).fill("the soak excepts one API");
      await v.press("Review…");
    }
    await v.press(excepted ? "Make the exception" : "End the exception", v.dialog());
    await v.closed();
  });
  private exceptions = (who: Client, work: (v: Visit) => Promise<void>) => this.as(who, async (v) => {
    await v.open("/trust");
    await v.press("TLS exceptions");
    await work(v);
  });
  endException = (who: Client, api: string) => this.exceptions(who, async (v) => {
    const line = v.page.locator("tr", { hasText: api }).first();
    await v.press(/^Re-check/, line);
    // It asks the backend itself, which for a broken one takes until it gives up.
    await v.taken(v.page, () => v.button(/^Re-check/, line).and(v.page.locator(":enabled")).waitFor());
    await v.press(/^Revoke/, line);
    await v.danger("Revoke this exception", `${api} v1`);
    await v.taken(v.page, () => line.waitFor({ state: "detached" }));
  });
  exception = (who: Client, api: { id: string; name: string }, mode: string, pin?: string) => this.exceptions(who, async (v) => {
    await v.press("Add an exception");
    const resource = v.field("Resource");
    await resource.selectOption(api.id);
    await v.field(/^Expires in/).fill("30");
    await v.field({ pin: "Pin one certificate", "skip-hostname": "Skip the hostname check", insecure: "Skip verification entirely" }[mode]!).check();
    if (pin) await v.field(/^Pinned SHA-256/).fill(pin.replace(/:/g, ""));
    if (mode === "insecure") await v.field(/^Type /).fill(/Type (.+) to confirm/.exec(await v.page.locator("label", { hasText: /^Type / }).first().innerText())![1]!);
    await v.field("Reason").fill("the soak shows what an exception lets through");
    await v.press("Create exception");
    await v.taken(v.page, () => v.page.locator("tr", { hasText: api.name }).first().waitFor());
  });
  serverTiming = (who: Client, on: boolean) => this.as(who, async (v) => {
    await v.open("/gateway-settings");
    await v.field("Applies to").selectOption("environment:dev");
    const setting = v.page.getByRole("combobox", { name: /Server-Timing/i }).first();
    await setting.selectOption(on ? "true" : "false");
    await v.press(/^Save 1 change/);
    await v.taken(v.page, () => v.button(/^Save \d+ change/).waitFor({ state: "detached" }));
  });
  /** What somebody without rights finds at screens that are not theirs: words that say so, and nothing to press. */
  trespass = (who: Client, api: string) => this.as(who, async (v) => {
    for (const address of ["/users", "/applications", "/gateways", "/gateway-settings", "/policy", "/trust", "/audit", "/integrations"]) {
      await v.open(address);
      await v.settled();
      const offered = v.page.locator("main").getByRole("button", { name: /^(Create|Add a|Mint|Remove|Delete|Revoke|Pause|Switch|Block)/ }).and(v.page.locator(":enabled"));
      if (await offered.count()) throw new Error(`${address} offers "${await offered.first().innerText()}" to ${who.username}`);
    }
    await v.open(`/apis/${api}/properties`);
    await v.settled();
    const field = v.page.getByRole("textbox", { name: "Description" });
    if (await field.count() && await field.isEditable()) throw new Error(`${who.username} can write into another application's API`);
  });
  /** Opens every screen of the portal as an administrator and every tab of an API as its publisher, and says how many: none may be empty, or say that something could not be read. */
  everyScreen = async (publisher: Client, root: Client, api: string): Promise<number> => {
    const tabs = ["definition", "properties", "logs", "subscriptions", "policies", "revisions", "history", "playground"].map((tab) => `/apis/${api}/${tab}`);
    const look = (addresses: string[]) => async (v: Visit) => {
      for (const address of addresses) {
        await v.open(address);
        await v.settled();
        const main = v.page.locator("main");
        // True now and then of zeta's gateway, which is kept near its limits. Gateways up to sha-30ae3dc also say it of the
        // zip bomb (edge-profiles.ts), which is larger than the limit of a body.
        const wrong = main.locator(".banner.err").filter({ hasNotText: "validation budget was full" });
        if (await wrong.count()) throw new Error(`${address} says: ${(await wrong.first().innerText()).slice(0, 200)}`);
        if ((await main.innerText()).trim().length < 40) throw new Error(`${address} is empty`);
      }
    };
    await this.as(root, look(ADDRESSES));
    await this.as(publisher, look(tabs));
    return ADDRESSES.length + tabs.length;
  };
}