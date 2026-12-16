import { expect, test, type Page } from "@playwright/test";
import { openPortal, watchErrors, expectNoErrors } from "./_helpers";

// Assert the chrome the reader sees. A redirect can hide an incorrect href, so also check
// the original link where the source already knows the destination's kind.
async function context(page: Page, section: string | null, back?: string, kind?: string) {
  const active = page.locator("aside [aria-current=page]");
  if (section) await expect(active).toHaveText(section);
  else await expect(active).toHaveCount(0);
  const trail = page.locator("nav.page-trail a");
  if (back) await expect(trail).toHaveAttribute("href", back);
  else await expect(trail).toHaveCount(0);
  if (kind) await expect(page.locator("main .api-kind-badge").first()).toHaveText(kind);
  await expect(page.locator("main h1")).not.toBeEmpty();
}

test("the topbar opens the simulation definition and keeps it through reload", async ({ page }) => {
  await openPortal(page);
  await page.locator("header a[href$='#term-simulated']").click();
  for (const reload of [false, true]) {
    if (reload) await page.reload();
    await context(page, "How this works");
    await expect(page.locator("#term-simulated")).toBeInViewport();
    await expect(page.locator("#term-simulated")).toBeFocused();
  }
});

for (const [url, title] of Object.entries({
  "/certificates": "Credentials", "/health": "Health Status", "/fixme": "Health Status", "/discover": "Catalog",
})) test(url + " selects its canonical sidebar entry", async ({ page }) => {
  await openPortal(page, url);
  await context(page, title);
  await expect(page.locator("main h1")).toHaveText(title);
});

for (const url of ["/catalog/%zz", "/apis/bad/extra/path"]) test("recovery for " + url, async ({ page }) => {
  const errors = watchErrors(page);
  await openPortal(page, url);
  await expect(page.locator("main h1")).toHaveText("Not found");
  await context(page, null);
  await expect(page.locator("main a[href*='publish']")).toHaveCount(0);
  await page.getByRole("link", { name: "Go back to the dashboard" }).click();
  await context(page, "Dashboard");
  expectNoErrors(errors);
});

async function owned(page: Page, proxy: boolean) {
  const { user } = await (await page.request.get("/api/me")).json();
  const { items } = await (await page.request.get("/api/resources")).json();
  const resource = items.find((r: any) => user.applications.includes(r.applicationId)
    && (proxy ? r.kafkaTopic : r.kind === "a2a" || r.kind === "mcp"));
  test.skip(!resource, "no matching resource in this user's applications");
  return resource;
}

test("the wrong proxy prefix recovers the normal resource and requested panel", async ({ page }) => {
  const r = await owned(page, false);
  await page.goto(`/${r.applicationId}/kafka-proxy/${r.id}/properties`);
  await expect(page).toHaveURL(new RegExp(`/${r.kind}/${r.id}/properties$`));
  await context(page, r.kind === "a2a" ? "A2A Agents" : "MCP Servers", `/${r.applicationId}/${r.kind}`, r.kind.toUpperCase());
  await expect(page.getByRole("tab", {name:"Properties"})).toHaveAttribute("aria-selected","true");
});

test("a stage link selects its policy before reading it and can be switched", async ({ page }) => {
  const { items } = await (await page.request.get("/api/resources")).json();
  const r = items.find((r: any) => r.kind === "rest" && !r.kafkaTopic && r.liveIn?.length > 1);
  test.skip(!r, "no multi-stage REST API");
  const [first, next] = r.liveIn;
  const base = `/${r.applicationId}/apis`;
  await page.goto(`${base}/${r.id}/policy?environment=${next}`);
  await context(page, "APIs", base, "REST");
  await expect(page.getByRole("tab", {name:"Policies"})).toHaveAttribute("aria-selected","true");
  const stages = page.getByRole("group", {name:"Environment",exact:true});
  await expect(stages.locator("[aria-pressed=true]")).toHaveText(next.toUpperCase());
  await stages.getByRole("button",{name:first.toUpperCase()}).click();
  await expect(page).toHaveURL(new RegExp("environment=" + first));
  await page.reload();
  await expect(stages.locator("[aria-pressed=true]")).toHaveText(first.toUpperCase());
});

test("an unprefixed Kafka proxy opens under its publisher", async ({ page }) => {
  const r = await owned(page, true);
  await page.goto("/kafka-proxy/" + r.id);
  await context(page, "Kafka REST Proxy", `/${r.applicationId}/kafka-proxy`, "KAFKA PROXY");
  await expect(page.locator("main h1")).toContainText(r.kafkaTopic);
});

for (const origin of ["products", "dashboard"]) test(origin + " links directly to the topic proxy", async ({ page }) => {
  const r = await owned(page, true);
  await page.goto(`/${r.applicationId}/${origin}`);
  if (origin === "dashboard") {
    await page.getByRole("button", {name:"Explore dependencies and migrations"}).click();
    await page.locator("details.integration-resource summary", {hasText:r.name}).first().click();
  }
  const link = page.locator(origin === "dashboard" ? ".integration-path a" : ".product-members a").filter({hasText:r.name}).first();
  const base = `/${r.applicationId}/kafka-proxy`;
  await expect(link).toHaveAttribute("href", base + "/" + r.id);
  await link.click();
  await context(page, "Kafka REST Proxy", base, "KAFKA PROXY");
});

test("a consumer sees the proxy kind through listing and subscription", async ({page}) => {
  const r = await owned(page, true);
  await page.goto("/catalog/" + r.id);
  await context(page,"Catalog","/catalog","KAFKA PROXY");
  await page.getByRole("link",{name:"New subscription",exact:true}).click();
  await context(page,"Catalog","/catalog","KAFKA PROXY");
  await expect(page.locator("h1")).toContainText("New subscription");
});

test("foreign applications are readable names without forbidden roster links", async ({page}) => {
  const { items } = await (await page.request.get("/api/applications")).json();
  test.skip(items.length < 2, "two applications needed");
  const me = await (await page.request.get("/api/me")).json();
  const reader = { ...me.user, applications:[items[0].id], isAdmin:false };
  await page.route("**/api/me", r => r.fulfill({ json:{...me,user:reader} }));
  const target = "/applications/" + items[1].id;
  await openPortal(page,"/applications");
  await expect(page.getByRole("cell",{name:items[1].name,exact:true})).toBeVisible();
  await expect(page.locator(`main a[href="${target}"]`)).toHaveCount(0);
  await page.goto(target);
  await expect(page.locator("main")).toContainText("application members");
  await context(page,null,"/applications");
  await page.locator("nav.page-trail a").click();
  await expect(page.locator("main h1")).toHaveText("Applications");
});

test("the fleet target selects the requested uptime environment", async ({ page }) => {
  const { environments } = await (await page.request.get("/api/health/synthetics?range=24h")).json();
  test.skip(environments.length < 2, "need two monitored stages");
  const stage = environments.at(-1).environment;
  await openPortal(page, "/fleet?environment=" + stage);
  await context(page, "Health Status");
  const groups = page.getByRole("group", { name: "Environment", exact: true });
  await expect(groups.first().locator("[aria-pressed=true]")).toHaveText(stage.toUpperCase());
});

test("a proxy outside the Kafka chain recovers through the topic list", async ({ page }) => {
  const r = await owned(page, true);
  const base = "/" + r.applicationId;
  await page.route("**/api/resources/" + r.id + "/editor?*", async route => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), published: false, stages: ["dev"] } });
  });
  await page.goto(base + "/kafka-proxy/" + r.id + "?environment=test");
  await context(page, "Kafka REST Proxy", base + "/kafka-proxy", "KAFKA PROXY");
  await page.getByRole("link", { name: "Open Kafka Topics →" }).click();
  await context(page, "Kafka Topics");
  await expect(page.locator("main h1")).toHaveText("Kafka Topics");
});

test("the dashboard explains off-chain topics without offering dead detail links", async ({ page }) => {
  const r = await owned(page, true);
  await page.goto("/" + r.applicationId + "/dashboard?environment=dev");
  await context(page, "Dashboard");
  await page.getByRole("button", { name: "Explore dependencies and migrations" }).click();
  const topic = page.locator("details.integration-resource").filter({ hasText: "No Kafka cluster" }).first();
  await topic.locator("summary").click();
  await expect(topic).toContainText("No Kafka cluster in this environment");
  await expect(page.locator("details.integration-resource a[href*='/kafka/']")).toHaveCount(0);
});

for (const origin of ["dashboard", "bookmark"]) test("a shared publisher needs no application prefix of its own from " + origin, async ({ page }) => {
  const { items } = await (await page.request.get("/api/applications")).json();
  const result = await page.request.get("/api/management/admin/integrations?environment=dev&page=0");
  test.skip(!result.ok(), "administrator needed");
  const shared = (await result.json()).resources.find((r: any) => r.managed && r.kind === "rest" &&
    !items.some((app: any) => app.id === r.owner));
  test.skip(!shared, "no platform-owned shared proxy");
  const base = "/" + items[0].id;
  await page.goto(base + "/dashboard?environment=dev");
  await context(page, "Dashboard");
  if (origin === "dashboard") {
    await page.getByRole("button", { name: "Explore dependencies and migrations" }).click();
    await page.getByLabel("All applications", { exact: true }).check();
    const row = page.locator("details.integration-resource").filter({ hasText: shared.name }).first();
    await row.locator(":scope > summary").click();
    await expect(row.locator('a[href="/applications/' + shared.owner + '"], a[href^="/' + shared.owner + '/"]')).toHaveCount(0);
    const link = row.locator(".integration-path a").filter({ hasText: shared.name });
    await expect(link).toHaveAttribute("href", base + "/apis/" + shared.id);
    await link.click();
  } else {
    await page.goto("/apis/" + shared.id);
  }
  await context(page, "APIs", base + "/apis", "REST");
  await expect(page.locator("main h1")).toContainText(shared.name);
});

test("a publisher opens its proxy subscriber with the Products trail and proxy badge", async ({ page }) => {
  const proxy = await owned(page, true);
  const { items } = await (await page.request.get("/api/products")).json();
  const { items: subscriptions } = await (await page.request.get("/api/subscriptions")).json();
  const product = items.find((p: any) => p.members[0]?.id === proxy.id && subscriptions.some((s: any) => s.productId === p.id));
  test.skip(!product, "no subscription for a proxy product");
  const subscription = subscriptions.find((s: any) => s.productId === product.id);
  const base = "/" + product.applicationId + "/products";
  await page.goto(base);
  await page.locator('main a[href$="/subscriptions/' + subscription.id + '"]').first().click();
  await context(page, "Products", base, "KAFKA PROXY");
  await expect(page.locator("main h1")).toContainText(product.name);
});

for (const [path, title] of Object.entries({
  policy: "Global policy", trust: "Trust", telemetry: "Telemetry",
})) test(title + " retains a bookmarked environment on reload", async ({ page }) => {
  const { user } = await (await page.request.get("/api/me")).json();
  test.skip(!user.isAdmin, "administrator needed");
  const errors = watchErrors(page);
  await page.goto("/" + path + "?environment=prod");
  for (const reload of [false, true]) {
    if (reload) await page.reload();
    await context(page, title);
    await expect(page.locator("main h1")).toHaveText(title);
    await expect(page.getByRole("group", { name: "Environment", exact: true })
      .locator("[aria-pressed=true]")).toHaveText("PROD");
  }
  expectNoErrors(errors);
});

test("a topic bookmark identifies the publisher alongside a different application", async ({ page }) => {
  const { user } = await (await page.request.get("/api/me")).json();
  const { items } = await (await page.request.get("/api/kafka/topics")).json();
  const topic = items.find((t: any) => t.schemaType && t.state === "ready" && user.applications.includes(t.applicationId));
  const other = user.applications.find((id: string) => id !== topic?.applicationId);
  test.skip(!other || !topic, "a topic owner with a second application is needed");
  const base = "/" + other + "/kafka";
  const errors = watchErrors(page);
  await page.goto(base + "/" + encodeURIComponent(topic.name) + "?environment=" + topic.environment);
  await context(page, "Kafka Topics", base);
  await expect(page.locator(".workspace-head .api-kind-badge")).toHaveAttribute("data-schema-type", topic.schemaType.toUpperCase());
  await expect(page.locator(".workspace-summary")).toContainText(topic.applicationName);
  await expect(page.getByRole("group", { name: "Environment", exact: true })
    .locator("[aria-pressed=true]")).toHaveText(topic.environment.toUpperCase());
  await page.locator("nav.page-trail a").click();
  await context(page, "Kafka Topics");
  expectNoErrors(errors);
});
