/**
 * The portal as its people use it: a real Chromium, signed in through the sign-in form, pressing the buttons.
 *
 * The browser runs in a container of its own (`compose-estate.sh browser`) and this driver steers it from outside, so what
 * the browser takes of a small machine is capped apart from the load. Every visit is a fresh browser profile that signs in
 * and logs out again: nothing is carried from one change to the next, and no session is left behind.
 *
 * RW_BROWSER     where it listens, e.g. ws://rw-browser:3000/; without it nothing here runs, and the churn has one way only
 * RW_PLAYWRIGHT  the directory of playwright-core, where the repository's own node_modules is not installed
 */
import type { Browser, BrowserContext, Locator, Page } from "playwright-core";
import { mkdirSync } from "node:fs";
import { endpointFromEnv } from "./client.ts";

export const BROWSER = process.env.RW_BROWSER;
/** Where a picture of the screen is left when a step of a visit failed: one for each action, the latest. */
const PICTURES = process.env.RW_PICTURES ?? ".data/rw-pictures";
/** How long a button or a text may take to appear: a screen of the soak's estate, with its hundreds of APIs, included. */
const PATIENCE = 30_000;

export type Sent = (method: string, path: string, status: number) => void;

/** One person at one browser, from signing in until logging out. */
export class Visit {
  constructor(readonly page: Page, private readonly context: BrowserContext, readonly who: string) {}

  /** Opens an address of the portal and waits until its screen has a title. */
  async open(path: string): Promise<Page> {
    await this.page.goto(path);
    await this.page.locator(".native-page-head h1").waitFor();
    return this.page;
  }
  /** Until a screen has drawn what it read: no grey bars, and nothing that says it is loading. */
  async settled(): Promise<void> {
    await this.page.waitForLoadState("networkidle").catch(() => {});
    await this.page.locator("main .skeleton").first().waitFor({ state: "detached" });
  }
  button = (name: string | RegExp, within: Page | Locator = this.page) => within.getByRole("button", { name, exact: typeof name === "string" });
  press = (name: string | RegExp, within: Page | Locator = this.page) => this.button(name, within).first().click();
  /** The field whose label begins so: a hint or "(optional)" under it belongs to the label too. */
  field = (label: string | RegExp, within: Page | Locator = this.page) => within.getByLabel(label).first();
  /** The one of several such fields that is on screen: a form that is folded away has its own. */
  shown = (label: string | RegExp) => this.page.getByLabel(label).filter({ visible: true }).first();
  /** The one on top, where a question lies over the form it is about. */
  dialog = () => this.page.getByRole("dialog").last();
  /** Until a dialog has closed: that is how a screen says its change was taken. One that stays says why in red. */
  async closed(dialog = this.dialog()): Promise<void> {
    await this.taken(dialog, () => dialog.waitFor({ state: "detached" }));
  }
  /** Waits for what shows that a change was taken, or throws what the screen says instead. */
  async taken(within: Page | Locator, shown: () => Promise<unknown>): Promise<void> {
    const refused = within.locator(".banner.err, .field-error").first();
    await Promise.race([shown(), refused.waitFor({ timeout: PATIENCE }).then(async () => {
      throw new Error(`the screen says: ${(await refused.innerText()).slice(0, 300)}`);
    }, () => new Promise<never>(() => {}))]);
  }
  /** What a deletion or another last step asks for: the section opened, the name typed, the button pressed. */
  async danger(what: string | RegExp, name: string, within: Page | Locator = this.page): Promise<void> {
    const zone = within.locator("details.danger-zone", { has: this.page.locator("summary").getByText(what, { exact: typeof what === "string" }) }).first();
    await zone.waitFor();
    if ((await zone.getAttribute("open")) === null) await zone.locator("summary").click();
    await zone.getByRole("textbox").fill(name);
    await zone.getByRole("button").last().click();
  }
  /**
   * Replaces all that a code editor holds: it draws only the lines on screen, so there is no value to set. Pasted, as people do:
   * text put in by the browser's own insertion is laid out line by line, and 73 kB of it held the page for minutes.
   */
  async write(text: string, within: Page | Locator = this.page): Promise<void> {
    await within.locator(".cm-content").first().click();
    await this.page.keyboard.press("ControlOrMeta+a");
    await this.page.evaluate((all) => navigator.clipboard.writeText(all), text);
    await this.page.keyboard.press("ControlOrMeta+v");
  }
  async leave(): Promise<void> {
    // An open dialog, or an edit that was not saved, holds the page: a fresh one has neither.
    if (await this.dialog().count()) await this.page.goto("/");
    await this.page.getByRole("button", { name: "Log out" }).click({ timeout: 10_000 });
    await this.page.locator("#login-username").waitFor({ timeout: 10_000 });
  }
  close = () => this.context.close();
}

export class Screens {
  private browser?: Browser;
  /** Told of every change a browser asked the portal for, with the answer: which routes the screens really use. */
  sent: Sent = () => {};
  /** The release the portal says it is, beside the bell: its API does not tell. */
  release = "";

  private async connected(): Promise<Browser> {
    if (this.browser?.isConnected()) return this.browser;
    const { chromium } = await import(process.env.RW_PLAYWRIGHT ?? "playwright-core") as typeof import("playwright-core");
    return (this.browser = await chromium.connect(BROWSER!, { timeout: 20_000 }));
  }

  /** Somebody's first visit, with a password that was given to them: the portal lets them no further before they choose their own. */
  first = (username: string, given: string, chosen: string, action: string): Promise<void> => this.visit(action, { username, password: given }, async () => {}, chosen);

  /** Signs somebody in, lets them work, and logs them out; `action` names the picture that is left when they fail. */
  async visit<T>(action: string, who: { username: string; password: string }, work: (visit: Visit) => Promise<T>, chosen?: string): Promise<T> {
    const context = await (await this.connected()).newContext({ baseURL: endpointFromEnv().publicUrl, ignoreHTTPSErrors: true, viewport: { width: 1440, height: 1000 }, permissions: ["clipboard-read", "clipboard-write"] });
    context.setDefaultTimeout(PATIENCE);
    try {
      const page = await context.newPage();
      const broken: string[] = [];
      page.on("pageerror", (err) => broken.push(err.message));
      page.on("response", (response) => {
        const request = response.request(), url = new URL(response.url());
        if (request.method() !== "GET" && url.pathname.startsWith("/api/")) this.sent(request.method(), url.pathname, response.status());
      });
      const visit = new Visit(page, context, who.username);
      try {
        await page.goto("/");
        await page.locator("#login-username").fill(who.username);
        await page.locator("#login-password").fill(who.password);
        await page.getByRole("button", { name: "Sign in" }).click();
        if (chosen) {
          await visit.taken(page, () => page.locator("#new-password").fill(chosen));
          await page.locator("#new-password-again").fill(chosen);
          await visit.press("Set my password");
        }
        await visit.taken(page, () => page.locator("aside.sidebar").waitFor());
        this.release = /^v\d+\.\d+\.\d+/.exec(await page.getByText(/^v\d+\.\d+\.\d+/).first().innerText())?.[0] ?? "";
        const result = await work(visit);
        if (broken.length) throw new Error(`the page threw: ${broken.join("; ").slice(0, 300)}`);
        // What the last press asked for is answered before the page goes away with it.
        await page.waitForLoadState("networkidle", { timeout: 5000 }).catch(() => {});
        await visit.leave();
        return result;
      } catch (err) {
        mkdirSync(PICTURES, { recursive: true });
        await page.screenshot({ path: `${PICTURES}/${action}.png`, timeout: 5000 }).catch(() => {});
        const where = new URL(page.url()).pathname;
        throw new Error(`${who.username} at ${where}: ${(err as Error).message.replace(/\u001b\[\d+m/g, "").replace(/\s+/g, " ").slice(0, 380)}`);
      }
    } finally {
      await context.close().catch(() => {});
    }
  }
  close = () => this.browser?.close();
}
