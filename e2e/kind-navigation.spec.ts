import { expect, test, type Page } from "@playwright/test";
import { expectNoErrors, openPortal, watchErrors } from "./_helpers";

/**
 * An MCP server or A2A agent opened from somewhere other than its own listing lands under that
 * listing.
 *
 * Products, Activity, a workspace's History and the bell all wrote `/apis/<id>` for every kind
 * (ui-review, the A2A-under-APIs pattern). The workspace then corrected the address after it had read
 * the resource, so the page *looked* right a moment later — which is why only a browser, asserting
 * three things that must agree, catches it coming back: the sidebar entry lit, the trail's way back,
 * and the kind badge in the head.
 *
 * Read-only: every spec reads the estate, follows one link and asserts. Nothing is changed.
 */

const LISTING: Record<string, string> = { mcp: "MCP Servers", a2a: "A2A Agents" };
const BADGE: Record<string, string> = { mcp: "MCP", a2a: "A2A" };

async function expectUnderItsKind(page: Page, kind: "mcp" | "a2a") {
  await expect(page).toHaveURL(new RegExp(`/${kind}/`));
  await expect(page.locator("aside.sidebar [aria-current=page]")).toHaveText(LISTING[kind]!);
  await expect(page.locator("nav.page-trail")).toHaveText(LISTING[kind]!);
  await expect(page.locator(".workspace-head .api-kind-badge").first()).toHaveText(BADGE[kind]!);
}

/** One of the signed-in user's MCP servers or A2A agents, with the application that owns it. */
async function mineOfKind(page: Page) {
  const me = await (await page.request.get("/api/me")).json();
  const mine = new Set<string>(me.user?.applications ?? []);
  const resources = await (await page.request.get("/api/resources")).json();
  return ((resources.items ?? []) as Array<{ id: string; name: string; kind: string; applicationId: string }>).filter(
    (row) => (row.kind === "mcp" || row.kind === "a2a") && mine.has(row.applicationId),
  );
}

test("an agent or server opened from its product lands under its own listing", async ({ page }) => {
  const errors = watchErrors(page);
  await openPortal(page);
  const candidates = await mineOfKind(page);
  const products = await (await page.request.get("/api/products")).json();
  const product = ((products.items ?? []) as Array<{ applicationId: string; members: Array<{ id: string }> }>).find((p) =>
    p.members.some((m) => candidates.some((c) => c.id === m.id && c.applicationId === p.applicationId)),
  );
  test.skip(!product, "no product of the user's holds an MCP server or A2A agent");
  const member = candidates.find((c) => product!.members.some((m) => m.id === c.id))!;

  await page.goto(`/${product!.applicationId}/products`);
  const link = page.locator(".product-members a", { hasText: member.name }).first();
  // The link itself, before it is followed: the workspace rewrites a kind-blind address once it has
  // loaded, so asserting only where the reader ends up would pass with the bug back in.
  await expect(link).toHaveAttribute("href", new RegExp(`/${member.kind}/${member.id}$`));
  await link.click();
  await expectUnderItsKind(page, member.kind as "mcp" | "a2a");

  expectNoErrors(errors);
});

test("an agent or server opened from Activity lands under its own listing", async ({ page }) => {
  const errors = watchErrors(page);
  await openPortal(page);
  const candidates = await mineOfKind(page);
  let found: { application: string; operation: { resourceId: string; resourceKind: string } } | null = null;
  for (const application of new Set(candidates.map((c) => c.applicationId))) {
    const operations = await (await page.request.get(`/api/operations?applicationId=${encodeURIComponent(application)}`)).json();
    const operation = (operations.items ?? []).find((o: any) => o.resourceKind === "mcp" || o.resourceKind === "a2a");
    if (operation) { found = { application, operation }; break; }
  }
  test.skip(!found, "no change to an MCP server or A2A agent is in Activity");

  await page.goto(`/${found!.application}/activity`);
  await page.locator(`main a[href*="/${found!.operation.resourceKind}/${found!.operation.resourceId}"]`).first().click();
  await expectUnderItsKind(page, found!.operation.resourceKind as "mcp" | "a2a");

  expectNoErrors(errors);
});

test("a notification about an agent or server links under its own listing", async ({ page }) => {
  const errors = watchErrors(page);
  await openPortal(page);
  const candidates = await mineOfKind(page);
  let href: string | null = null;
  for (const application of new Set(candidates.map((c) => c.applicationId))) {
    const feed = await (await page.request.get(`/api/notifications?applicationId=${encodeURIComponent(application)}&limit=100`)).json();
    const ids = new Set(candidates.map((c) => c.id));
    const item = (feed.items ?? []).find((n: any) => typeof n.href === "string" && [...ids].some((id) => n.href.endsWith(`/${id}`)));
    if (item) { href = item.href; break; }
  }
  test.skip(!href, "no notification names an MCP server or A2A agent");

  // What the bell and the mailbox follow. The server wrote `/apis/<id>` for every kind.
  expect(href).toMatch(/\/(mcp|a2a)\/[^/]+$/);
  await page.goto(href!);
  await expectUnderItsKind(page, href!.includes("/a2a/") ? "a2a" : "mcp");

  expectNoErrors(errors);
});
