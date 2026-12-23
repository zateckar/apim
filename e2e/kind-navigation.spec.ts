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

test("a resource that does not exist says so under the listing it was asked for", async ({ page }) => {
  const app = await openPortal(page);
  for (const [section, listing] of Object.entries({ apis: "APIs", ...LISTING })) {
    await page.goto(`/${app}/${section}/res_missing`);
    await expect(page.getByText("There is no such resource")).toBeVisible();
    await expect(page.getByRole("button", { name: "Try again" })).toHaveCount(0);
    await expect(page.getByText("Every stage is offered")).toHaveCount(0);
    await expect(page.locator("aside [aria-current=page]")).toHaveText(listing);
    await expect(page.locator("nav.page-trail a")).toHaveAttribute("href", `/${app}/${section}`);
    // Nothing was read, so no kind may be claimed.
    await expect(page.locator("main .api-kind-badge")).toHaveCount(0);
  }
});

for (const kind of ["mcp", "a2a"] as const) {
  test(`Publish from ${kind} retains the kind on reload`, async ({ page }) => {
    const app = await openPortal(page);
    await page.goto(`/${app}/${kind}`);
    await page.locator(".native-page-head a[href*='/publish']").click();
    for (const reload of [false, true]) {
      if (reload) await page.reload();
      await expect(page.locator("aside [aria-current=page]")).toHaveText(LISTING[kind]!);
      await expect(page.locator("nav.page-trail a")).toHaveAttribute("href", `/${app}/${kind}`);
      await expect(page.locator("main .api-kind-badge")).toHaveText(BADGE[kind]!);
      await expect(page.locator("h1")).toContainText(BADGE[kind]!);
    }
  });
}

test("a topic keeps its tab, owner listing and schema badge through Back", async ({ page }) => {
  const app = await openPortal(page);
  const { items } = await (await page.request.get("/api/kafka/topics")).json();
  const topic = items.find((row: any) => row.applicationId === app && row.schemaType && row.state === "ready");
  test.skip(!topic, "no ready topic for this application");
  await page.goto(`/${app}/kafka/${encodeURIComponent(topic.name)}`);
  await page.getByRole("group", { name: "Environment" }).getByRole("button", { name: topic.environment.toUpperCase() }).click();
  const badge = page.locator(".workspace-head .api-kind-badge");
  await expect(badge).toHaveAttribute("data-schema-type", topic.schemaType.toUpperCase());
  await page.getByRole("tab", { name: "Subscriptions" }).click();
  await expect(page).toHaveURL(/\/subscriptions$/);
  await page.keyboard.press("ArrowRight");
  await expect(page).toHaveURL(/\/playground$/);
  await page.goBack();
  await expect(page.getByRole("tab", { name: "Subscriptions" })).toHaveAttribute("aria-selected", "true");
  await expect(page.locator("aside [aria-current=page]")).toHaveText("Kafka Topics");
  await expect(page.locator("nav.page-trail a")).toHaveAttribute("href", `/${app}/kafka`);
  await expect(badge).toHaveAttribute("data-schema-type", topic.schemaType.toUpperCase());
});

test("Products opens a subscription with the publisher's trail and the member's kind", async ({ page }) => {
  await openPortal(page);
  const { items } = await (await page.request.get("/api/products")).json();
  const subscriptions = await (await page.request.get("/api/subscriptions")).json();
  const product = items.find((row: any) => row.members.length && subscriptions.items.some((s: any) => s.productId === row.id));
  test.skip(!product, "no populated product with a subscriber");
  const subscription = subscriptions.items.find((row: any) => row.productId === product.id);
  const products = `/${product.applicationId}/products`;
  await page.goto(products);
  await page.locator(`main a[href$="/subscriptions/${subscription.id}"]`).first().click();
  await expect(page.locator("aside [aria-current=page]")).toHaveText("Products");
  await expect(page.locator("nav.page-trail a")).toHaveAttribute("href", products);
  await expect(page.locator("h1")).toContainText(product.name);
  const member = await (await page.request.get(`/api/catalog/${product.members[0].id}`)).json();
  await expect(page.locator("main .api-kind-badge").first()).toHaveText(member.kafkaTopic ? "KAFKA PROXY" : member.kind.toUpperCase());
});

test("Subscribe again carries the previous product and stage into the Catalog", async ({ page }) => {
  await openPortal(page);
  const { items } = await (await page.request.get("/api/subscriptions")).json();
  const previous = items.find((row: any) => row.viewerIs === "consumer" && ["revoked", "rejected", "cancelled"].includes(row.state));
  test.skip(!previous, "no terminal subscription");
  await page.goto(`/${previous.applicationId}/subscriptions`);
  await page.getByRole("group", { name: "Environment" }).getByRole("button", { name: previous.environment.toUpperCase() }).click();
  const row = page.locator(".subscription-row").filter({ has: page.locator(`a[href$="/${previous.id}"]`) });
  await row.getByRole("link", { name: "Subscribe again" }).click();
  await expect(page.locator("aside [aria-current=page]")).toHaveText("Catalog");
  await expect(page.locator("nav.page-trail a")).toHaveAttribute("href", "/catalog");
  await expect(page.locator("h1")).toContainText("New subscription");
  const resourceId = new URL(page.url()).pathname.split("/")[2];
  const listing = await (await page.request.get(`/api/catalog/${resourceId}`)).json();
  await expect(page.locator("main .api-kind-badge").first()).toHaveText(listing.kafkaTopic ? "KAFKA PROXY" : listing.kind.toUpperCase());
  expect(new URL(page.url()).searchParams.get("product")).toBe(previous.productId);
  await expect(page.locator("main [aria-pressed=true]").first()).toHaveText(previous.environment.toUpperCase());
});

test("Call it from here starts in the Catalog and opens a listing with its kind", async ({ page }) => {
  await openPortal(page, "/how");
  await page.locator("main header").filter({ hasText: "Call it from here" }).getByRole("link").click();
  await expect(page.locator("aside [aria-current=page]")).toHaveText("Catalog");
  const card = page.locator("article.listing").first();
  const badge = await card.locator(".api-kind-badge").first().innerText();
  await card.locator("a").first().click();
  await expect(page.locator("nav.page-trail a")).toHaveAttribute("href", "/catalog");
  await expect(page.locator("main .api-kind-badge").first()).toHaveText(badge);
});

test("the resource total opens the application's mixed resource count", async ({ page }) => {
  const app = await openPortal(page);
  await page.goto(`/${app}/dashboard`);
  await page.getByRole("button", { name: /^Resources\b/ }).click();
  await expect(page).toHaveURL(new RegExp(`/applications/${app}$`));
  await expect(page.locator("aside [aria-current=page]")).toHaveText("Applications");
  await expect(page.locator("nav.page-trail a")).toHaveAttribute("href", "/applications");
  // An application aggregates kinds. Its equivalent of the kind badge is the ownership breakdown.
  await expect(page.locator(".ownership-summary")).toContainText("Resources");
});

test("a legacy proxy link offers a Kafka stage under the proxy listing", async ({ page }) => {
  await openPortal(page);
  const { items } = await (await page.request.get("/api/resources")).json();
  const proxy = items.find((item: any) => item.kafkaTopic);
  test.skip(!proxy, "no HTTP proxy");
  const base = `/${proxy.applicationId}`;
  await page.goto(`${base}/apis/${proxy.id}`);
  await expect(page.locator("aside [aria-current=page]")).toHaveText("Kafka REST Proxy");
  await expect(page.locator("nav.page-trail a")).toHaveAttribute("href", base + "/kafka-proxy");
  await expect(page.locator("main .api-kind-badge").first()).toHaveText(/Kafka proxy/i);
  await expect(page.getByRole("heading", { level: 1 })).toContainText(proxy.kafkaTopic);
  await page.getByRole("button", { name: "Open TEST" }).click();
  await expect(page.getByRole("group", { name: "Environment" }).getByRole("button", { name: "TEST" })).toHaveAttribute("aria-pressed", "true");
});

test("a publisher's old subscriber bookmark recovers the owning Products trail", async ({ page }) => {
  await openPortal(page);
  const { items } = await (await page.request.get("/api/products")).json();
  const data = await (await page.request.get("/api/subscriptions")).json();
  const product = items.find((row: any) => row.members.length && data.items.some((s: any) => s.productId === row.id));
  test.skip(!product, "no populated product with a subscriber");
  const subscription = data.items.find((row: any) => row.productId === product.id);
  // The suite's administrator can be both parties. Reproduce the publisher-only response locally.
  await page.route(url => url.pathname === "/api/subscriptions" &&
    (!url.searchParams.has("id") || url.searchParams.get("id") === subscription.id), route =>
    route.fulfill({ json: { ...data, items: [{ ...subscription, viewerIs: "publisher" }] } }));
  const base = `/${product.applicationId}`;
  await page.goto(`${base}/subscriptions/${subscription.id}`);
  await expect(page.locator("aside [aria-current=page]")).toHaveText("Products");
  await expect(page.locator("nav.page-trail a")).toHaveAttribute("href", base + "/products");
  await expect(page.locator("main dt").filter({ hasText: "key owner" })).toHaveCount(1);
  const member = await (await page.request.get(`/api/catalog/${product.members[0].id}`)).json();
  await expect(page.locator("main .api-kind-badge").first()).toHaveText(member.kafkaTopic ? "KAFKA PROXY" : member.kind.toUpperCase());
});
