// Run after building the portal. This server and all destructive fixtures are disposable.
import { chromium, expect } from "@playwright/test";
import { resolve } from "node:path";
import { startServer } from "../control-plane/src/server.ts";
import { coverage, history, sweep } from "./inactivity-fixtures.ts";
import { DAY } from "../control-plane/src/inactivity.ts";
import { makeCp, poll, publishApi } from "./helpers.ts";

const cp = makeCp({ uiDist: resolve("ui/dist") });
try {
  const subject = await publishApi(cp, { name: "parcel-tracking", backendUrl: "https://example.test" });
  const admin = await cp.login("alice");
  cp.app.config.inactivity.enabled = true;
  const now = Date.now();
  const start = now - 350 * DAY;
  cp.app.db.run("UPDATE release SET released_at=?", [new Date(start).toISOString()]);
  history(cp, start);
  for (const days of [181, 212, 213, 304]) sweep(cp, start + days * DAY);
  coverage(cp, now);
  const server = startServer(cp.app, cp.router, "127.0.0.1");
  try {
    const baseURL = "http://127.0.0.1:" + server.port;
    cp.app.config.publicUrl = baseURL;
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage({ baseURL });
      page.setDefaultTimeout(6000);
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      async function signIn(cookie: string) {
        const [name, value] = cookie.split("=");
        await page.context().addCookies([{ name: name!, value: value!, url: baseURL }]);
      }
      await signIn(admin);
      await page.goto("/usage");
      const records = page.getByRole("region", { name: "Usage records" });
      await expect(records.getByRole("row")).toHaveCount(3);
      await records.getByRole("button", { name: "Subscriptions" }).click();
      await expect(records.getByRole("row")).toHaveCount(2);
      await expect(records).toContainText(subject.name + "-product");
      await page.getByRole("button", { name: "Clear filters" }).click();
      await page.getByLabel("Usage status").selectOption("review");
      await expect(records.getByRole("row")).toHaveCount(2);
      await records.getByText("Review deletion").click();
      const dialog = page.getByRole("dialog");
      await expect(dialog).toContainText("revisions 1");
      const remove = dialog.getByRole("button", { name: "Delete this API" });
      await expect(remove).toBeDisabled();
      await dialog.getByLabel("Name", { exact: true }).fill(subject.name);
      await expect(remove).toBeEnabled();
      await dialog.getByRole("button", { name: "Cancel" }).click();
      await signIn(subject.clara);
      await page.goto("/usage?id=" + subject.subscriptionId);
      await expect(records.getByRole("row")).toHaveCount(2);
      for (const width of [390, 1280]) {
        await page.setViewportSize({ width, height: 810 });
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
        await expect(records.getByText("Reactivate")).toBeInViewport();
      }
      await records.getByText("Reactivate").click();
      await expect(records.getByText("Reactivate")).toHaveCount(0);
      await expect(page.getByText(/Reactivated\. Gateways/)).toBeVisible();
      await signIn(subject.pavel);
      await page.goto("/usage?id=" + subject.resourceId);
      await expect(records.getByText("Review deletion")).toHaveCount(0);
      await records.getByText("Reactivate").click();
      await expect(page.getByText(/Reactivated\. Gateways/)).toBeVisible();
      await poll(cp, {
        activeDigest: "old",
        usage: { seq: 1, more: false, check: 0, calls: [], lost: true },
      });
      await page.reload();
      const review = page.getByRole("button", { name: /restart observation/i });
      await expect(review).toHaveCount(0);
      await signIn(admin);
      await page.goto("/usage");
      await expect(review).toHaveCount(1);
      await review.click();
      await expect(review).toHaveCount(0);
      await expect(page.getByText("Observation restarted for affected items.")).toBeVisible();
      expect(errors).toEqual([]);
      console.log("Usage browser checks passed");
    } finally {
      await browser.close();
    }
  } finally {
    await server.stop(true);
  }
} finally {
  cp.close();
}
