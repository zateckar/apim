// Separate from the shared read-only Playwright suite. This fixture owns the outbox and never drains it.
import { chromium, expect, type Page } from "@playwright/test";
import { resolve } from "node:path";
import { startServer } from "../control-plane/src/server.ts";
import { makeCp, poll, publishApi } from "./helpers.ts";

const cp = makeCp({ uiDist: resolve("ui/dist") });
try {
  const api = await publishApi(cp, { name: "journey-current", backendUrl: "https://example.com" });
  const next = await publishApi(cp, { name: "journey-next", backendUrl: "https://example.com", subscribe: false });
  const admin = await cp.login("alice");
  const server = startServer(cp.app, cp.router, "127.0.0.1");
  try {
    const baseURL = `http://127.0.0.1:${server.port}`;
    cp.app.config.publicUrl = baseURL;
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage({ baseURL });
      page.setDefaultTimeout(7000);
      const errors: string[] = [];
      page.on("pageerror", e => errors.push(e.message));
      async function signIn(cookie: string) {
        const [name, value] = cookie.split("=");
        await page.context().addCookies([{ name: name!, value: value!, url: baseURL }]);
      }
      await signIn(api.pavel);
      await page.goto("/application_platform/dashboard");
      const map = page.getByRole("button", { name: "Explore dependencies and migrations" });
      await map.press("Enter");
      await expect(page.getByRole("button", { name: "Hide dependencies" })).toHaveAttribute("aria-expanded", "true");
      const row = page.locator("details.integration-resource").filter({ hasText: api.name });
      await row.locator(":scope > summary").press("Space");
      await row.getByText("Explain an anonymous REST request").press("Space");
      await row.getByLabel("Relative path").fill("/orders/42");
      const [submission] = await Promise.all([
        page.waitForResponse(r => r.url().includes("/simulations?") && r.request().method() === "POST"),
        row.getByRole("button", { name: "Simulate" }).press("Enter"),
      ]);
      expect(submission.status()).toBe(202);
      const digest = (await poll(cp)).payload!.digest;
      const simulate = (id?: string) => poll(cp, { rawBody: JSON.stringify({
        wireVersion: 8, acceptsPollVersion: 9, instance: { runId: "browser", activeDigest: digest },
        simulationResult: id ? { id, decision: "subscription" } : undefined,
      }) });
      const job = (await simulate()).payload!.simulation!;
      expect(job.path.endsWith("/orders/42")).toBe(true);
      await simulate(job.id);
      await expect(row.getByText(/stops at the subscription key check/)).toBeVisible();
      await row.getByRole("button", { name: "Plan migration" }).click();
      await row.getByLabel("Successor").selectOption(next.resourceId);
      const deadline = row.getByLabel("Migrate by (UTC)");
      await deadline.fill("2025-01-10");
      await expect(deadline).toHaveAttribute("aria-invalid", "true");
      await expect(row.getByRole("button", { name: "Announce migration" })).toBeDisabled();
      await deadline.fill("2099-12-01");
      await row.getByRole("button", { name: "Announce migration" }).click();
      await expect(row.getByText("Migration announcement saved.")).toBeVisible();
      await expect(row.locator(":scope > summary")).toContainText("2099-12-01");

      await page.goto("/application_platform/apis/" + api.resourceId);
      const tabs = page.locator(".workspace-tabs").getByRole("tab");
      await tabs.first().press("End");
      await expect(tabs.last()).toBeFocused();
      await tabs.last().press("ArrowRight");
      await expect(tabs.first()).toHaveAttribute("aria-selected", "true");
      await page.getByRole("button", { name: /Promote to / }).click();
      const dialog = page.getByRole("dialog");
      await dialog.getByLabel(/backend URL/).fill("https://example.com");
      const schedule = dialog.getByLabel(/Schedule promotion/);
      await schedule.fill("2025-01-10T12:00");
      await expect(schedule).toHaveAccessibleDescription(/at least one minute ahead/);
      await expect(dialog.getByRole("button", { name: "Schedule and notify consumers" })).toBeDisabled();
      const planned = new Date(Date.now() + 24*3600000);
      await schedule.fill(planned.toISOString().slice(0,16));
      const [scheduled] = await Promise.all([
        page.waitForResponse(r => r.url().endsWith("/promotion-schedules") && r.request().method() === "POST"),
        dialog.getByRole("button", { name: "Schedule and notify consumers" }).click(),
      ]);
      if (!scheduled.ok()) throw new Error(await scheduled.text());
      await dialog.getByRole("button", { name: "Cancel scheduled promotion" }).click();
      await expect(dialog.getByText(/Last schedule.*cancelled/)).toBeVisible();

      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto("/application_platform/publish");
      const define = page.getByRole("button", { name: "Next: Define" });
      await expect(define).toBeDisabled();
      await expect(page.getByText("Still needed: A name.")).toBeVisible();
      await page.getByLabel("API name").fill("journey-mobile");
      await page.getByText("SOAP", { exact: true }).last().click();
      await page.getByLabel("Domain", { exact: true }).selectOption({ index: 1 });
      await define.click();
      await expect(page.getByText("WSDL. Or paste it below.")).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

      await page.setViewportSize({ width: 1280, height: 900 });
      await signIn(api.clara);
      await page.goto("/application_orders/dashboard");
      await map.click();
      await row.locator(":scope > summary").press("Space");
      await expect(row.getByRole("button", { name: "Plan migration" })).toHaveCount(0);
      await row.getByRole("button", { name: "Acknowledge migration" }).press("Enter");
      await expect(row.getByText("Acknowledged · Access unconfirmed")).toBeVisible();
      await row.getByRole("link", { name: "Request successor access" }).click();
      await expect(page).toHaveURL(baseURL + "/catalog/" + next.resourceId + "/subscribe");

      // Force one missing metadata request in this disposable database only.
      cp.app.db.run("DELETE FROM integration_event WHERE integration='leanix' AND kind='metadata' AND subject='application_platform'");
      await signIn(admin);
      await page.goto("/application_platform/dashboard");
      await map.click();
      await page.getByRole("checkbox", { name:"All applications",exact:true }).check();
      await expect(page.getByText(/Diagnostic poll rollout/)).toHaveCount(0);
      await page.getByRole("button", {name:"Check for missing requests"}).click();
      const request = page.locator("p").filter({hasText:/metadata.*application_platform/});
      await request.getByRole("button", {name:"Restore missing request"}).click();
      await expect(page.getByText("Missing request queued.")).toBeVisible();
      await expect(request).toHaveCount(0);
      await page.keyboard.press("Escape");
      await page.getByRole("button", {name:"Upgrade readiness · DEV"}).click();
      await page.getByRole("button", { name:"Pause rollout" }).click();
      await expect(page.getByText(/Diagnostic poll rollout · paused/)).toBeVisible();
      await page.getByRole("button", { name:"Roll back to version 8" }).click();
      await expect(page.getByText(/Diagnostic poll rollout · rollback/)).toBeVisible();
      await checkPortalLayout(page, api.resourceId);
      await checkReadFailures(page);
      // Exercise credential and confirmation isolation without any broker or identity-provider call.
      const topic = { id:"fixture", name:"fixture.v1", displayName:"Fixture", family:"fixture",
        applicationId:"application_platform", environment:"dev", state:"ready", simulated:false, partitions:2 };
      await page.route("**/api/meta", async route => {
        const response = await route.fetch();
        await route.fulfill({response, json:{...await response.json(), kafkaChain:["dev"]}});
      });
      await page.route("**/api/kafka/**", async route => {
        const url = new URL(route.request().url());
        if (route.request().method() === "POST" && url.pathname === "/api/kafka/topics/fixture/playground")
          return route.fulfill({ json: {} }); // No record acknowledgement. Never contact a broker.
        if (route.request().method() !== "GET") throw new Error("Unexpected Kafka write");
        if (url.pathname === "/api/kafka/connection") return route.fulfill({json:{oauthTesting:true}});
        const items = url.pathname.endsWith("/access")
          ? ["one","two"].map(id => ({ id, applicationId:topic.applicationId, state:"active",
            authType:"oauth", principal:"client-"+id, operation:"write" }))
          : [topic];
        await route.fulfill({json:{items}});
      });
      await page.goto("/application_platform/kafka/fixture.v1/playground");
      const playground = page.locator(".kafka-playground");
      const secret = playground.locator('input[type="password"]');
      const confirmWrite = playground.getByRole("checkbox");
      await secret.fill("sample-input");
      await confirmWrite.check();
      await playground.locator("textarea.pg-body").fill("changed");
      await expect(confirmWrite).not.toBeChecked();
      await confirmWrite.check();
      await playground.getByRole("button", {name:/client-two/}).click();
      await expect(secret).toHaveValue("");
      await expect(confirmWrite).not.toBeChecked();
      await secret.fill("sample-input-two");
      await confirmWrite.check();
      await playground.getByRole("button", {name:/Write to /}).click();
      await expect(page.locator(".pg-history-table")).toContainText("Unconfirmed");
      await expect(confirmWrite).not.toBeChecked();
      await expect(playground.getByRole("button", {name:/Write to /})).toBeDisabled();
      expect(await page.evaluate(() => JSON.stringify(localStorage).includes("sample-input"))).toBe(false);
      // Browsers can deny the localStorage getter even with a valid login cookie.
      await page.addInitScript(() => {
        Object.defineProperty(window, "localStorage", {
          get() { throw new DOMException("Storage denied", "SecurityError"); },
        });
      });
      await page.reload();
      await expect(secret).toBeVisible();
      await page.getByRole("button", { name: "Switch to dark theme" }).click();
      await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
      const [logout] = await Promise.all([
        page.waitForResponse(r => r.url().endsWith("/api/auth/logout") && r.request().method() === "POST"),
        page.getByRole("button", { name: "Log out" }).click(),
      ]);
      expect(logout.ok()).toBe(true);
      expect(errors).toEqual([]);
      console.log("Publisher, mobile, consumer, request simulation, calendar, administrator and Kafka form journeys passed");
    } finally { await browser.close(); }
  } finally { await server.stop(true); }
} finally { cp.close(); }

async function checkPortalLayout(page: Page, resourceId: string) {
  await page.goto("/application_platform/dashboard");
  await page.getByRole("button", { name: /Needs attention/ }).press("Enter");
  await expect(page.locator(".dashboard-attention h2")).toBeFocused();
  await expect(page.locator(".dashboard-attention h2")).toBeInViewport();

  const account = page.getByRole("link", { name: /Your account/ });
  await expect(account).toBeVisible();
  expect(await account.evaluate(el => el.clientWidth)).toBeGreaterThan(100);
  await page.goto("/application_platform/mail");
  await expect(page.getByText(/simulated mail transport/)).toBeVisible();
  for (const width of [320, 390, 700, 701, 768, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await expect(page.getByRole("link", { name: /External systems simulated/ })).toBeInViewport({ ratio: 1 });
    await expect(page.locator(".notif-btn")).toBeInViewport({ ratio: 1 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
  }
  await page.getByRole("button", { name: "Toggle navigation" }).click();
  await expect(account).toBeInViewport();
  await account.press("Enter");
  await expect(page).toHaveURL(/\/account$/);
  await page.getByRole("button", { name: "Toggle navigation" }).click();
  await expect(page.locator(".nav-backdrop")).toBeVisible();
  await page.setViewportSize({ width: 1024, height: 844 });
  await expect(page.locator(".nav-backdrop")).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => document.body.style.overflow)).toBe("");
  await page.getByRole("button", { name: "Log out" }).press("Tab");
  await expect(page.getByRole("link", { name: /External systems simulated/ })).toBeFocused();

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/application_platform/apis/" + resourceId);
  await page.getByRole("tab", { name: "Logs" }).click();
  const logs = page.getByRole("region", { name: "Request log results" });
  await logs.press("ArrowRight");
  await expect.poll(() => logs.evaluate(el => el.scrollLeft)).toBeGreaterThan(0);
  await page.getByRole("tab", { name: "Playground" }).click();
  const send = page.locator(".pg-send button");
  await expect(send).toHaveAccessibleDescription(/rate limit and quota/);
  expect(await page.locator("#pg-consequence").evaluate(el =>
    el.getBoundingClientRect().right <= el.parentElement!.getBoundingClientRect().right)).toBe(true);
  await page.goto("/fleet");
  const replicas = page.getByRole("region", { name: /Replicas for/ }).first();
  await replicas.press("ArrowRight");
  await expect.poll(() => replicas.evaluate(el => el.scrollLeft)).toBeGreaterThan(0);
  await page.goto("/gateways");
  await page.getByRole("button", { name: "Upgrade readiness · TEST" }).click();
  await expect(page.getByRole("dialog", { name: "Upgrade readiness · TEST" })).toBeVisible();
  await page.setViewportSize({ width: 1280, height: 900 });
}

async function checkReadFailures(page: Page) {
  const operations = "**/api/operations?*";
  const failure = { status: 503, json: { title: "Unavailable", detail: "Read failed" } };
  const retry = page.getByRole("button", { name: "Retry activity" });
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  await page.route(operations, async route => {
    await pending;
    await route.fulfill(failure);
  });
  await page.goto("/application_orders/activity");
  await expect(page.locator("main .skeleton").first()).toBeVisible();
  await expect(page.getByText(/All changes · 0|No changes yet/)).toHaveCount(0);
  release();
  await expect(retry).toBeVisible();
  await page.goto("/application_platform/dashboard");
  await expect(retry).toBeVisible();
  await expect(page.getByText(/everything has converged|No changes yet/)).toHaveCount(0);
  await page.goto("/application_platform/activity");
  await expect(retry).toBeVisible();
  await expect(page.getByText(/All changes · 0|No changes yet/)).toHaveCount(0);
  await page.unroute(operations);
  await page.route(operations, route => route.fulfill({ json: { items: [] } }));
  await retry.click();
  await expect(page.getByText("All changes · 0")).toBeVisible();
  await expect(page.getByText("No changes yet")).toBeVisible();
  await page.unroute(operations);

  const resources = "**/api/resources?*";
  await page.route(resources, route => route.fulfill(failure));
  await page.goto("/application_platform/apis");
  await expect(page.getByText("Read failed")).toBeVisible();
  await expect(page.getByText("0 APIs")).toHaveCount(0);
  await page.unroute(resources);
  await page.getByRole("button", { name: "Try again" }).click();
  const search = page.getByLabel("Search this application's APIs");
  await search.fill("absent-resource");
  await page.getByRole("button", { name: "Clear the filters" }).click();
  await expect(search).toHaveValue("");

  // A quiet summary must not erase a separate error or the independent replica evidence.
  const consumers = "**/api/telemetry/consumers?*";
  await page.route(consumers, route => route.fulfill(failure));
  await page.goto("/telemetry");
  await expect(page.getByText("No traffic in this window", { exact: true })).toBeVisible();
  await expect(page.getByText("Read failed")).toBeVisible();
  await expect(page.getByText("By replica", { exact: true })).toBeVisible();
  await page.unroute(consumers);
  await page.getByRole("button", { name: "Refresh telemetry" }).click();
  await expect(page.getByText("By consumer", { exact: true })).toHaveCount(0);
  await expect(page.getByText("By resource", { exact: true })).toHaveCount(0);
}
