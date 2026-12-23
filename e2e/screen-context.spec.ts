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
  test.skip((await page.request.get(url)).status() === 400, "an ingress refuses a malformed address before the portal sees it");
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

const environment = (page: Page) => page.getByRole("group", { name: "Environment", exact: true });

test("the ordinary workspace names the version once and retains the first publication action", async ({ page }) => {
  const r = await owned(page, false);
  await page.route("**/api/resources/" + r.id + "/editor?*", async route => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), published: false, stages: [] } });
  });
  const base = "/" + r.applicationId + "/";
  await page.goto(base + r.kind + "/" + r.id + "?environment=dev");
  await context(page, r.kind === "a2a" ? "A2A Agents" : "MCP Servers", base + r.kind, r.kind.toUpperCase());
  await expect(page.locator("main h1")).toHaveText(r.name + " " + r.apiVersion);
  await expect(page.locator(".workspace-summary")).not.toContainText("· " + r.apiVersion + " ·");
  const empty = page.locator(".workspace-panel .empty").first();
  await expect(empty).toContainText("Not published to DEV");
  await expect(empty.locator("p")).toHaveCount(0);
  await empty.getByRole("link", { name: /^Publish/ }).click();
  await context(page, r.kind === "a2a" ? "A2A Agents" : "MCP Servers", base + r.kind, r.kind.toUpperCase());
});

test("a workspace with sibling versions retains version navigation", async ({ page }) => {
  const { items } = await (await page.request.get("/api/resources")).json();
  const r = items.find((a: any) => a.kind === "rest" && !a.kafkaTopic && a.family &&
    items.some((b: any) => b.id !== a.id && b.family === a.family && b.applicationId === a.applicationId));
  test.skip(!r, "no multi-version REST API");
  const base = "/" + r.applicationId + "/apis";
  await page.goto(base + "/" + r.id);
  const versions = page.getByRole("combobox", { name: "Version", exact: true });
  await expect(versions).toHaveValue(r.id);
  const next = await versions.locator('option:not([value="' + r.id + '"])').first().getAttribute("value");
  await versions.selectOption(next!);
  await expect(versions).toHaveValue(next!);
  await expect(page.locator("main h1")).toContainText(items.find((a: any) => a.id === next).apiVersion);
  await context(page, "APIs", base, "REST");
});

test("an eligible topic in an empty proxy list has one creation trigger and a topic link", async ({ page }) => {
  const app = await openPortal(page);
  await page.route("**/api/kafka/proxy", async route => {
    const response = await route.fetch();
    const json = await response.json();
    json.environments.find((s: any) => s.environment === "test").published = true;
    json.topics = [{
      id: "sample", name: "orders.created", environment: "test", applicationId: app, canEdit: true,
      published: false, apiResourceId: null, schemaType: "json", blockers: [],
    }];
    await route.fulfill({ response, json });
  });
  await page.goto("/" + app + "/kafka-proxy?environment=test");
  await context(page, "Kafka REST Proxy");
  const create = page.getByRole("button", { name: "New HTTP Proxy", exact: true });
  await expect(create).toHaveCount(1);
  await create.click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.keyboard.press("Escape");
  const topics = page.getByRole("link", { name: "Open Kafka Topics", exact: true });
  await expect(topics).toHaveAttribute("href", "/" + app + "/kafka");
  await topics.click();
  await context(page, "Kafka Topics");
  // The list shows all stages per topic. It has no page-wide stage selection.
  await expect(environment(page)).toHaveCount(0);
});

test("gateway identity and the Health Status destination agree even with no uptime", async ({ page }) => {
  const { items } = await (await page.request.get("/api/gateways")).json();
  const gateway = items?.find((g: any) => g.environment !== "dev") ?? items?.[0];
  test.skip(!gateway, "admin with a gateway needed");
  const errors = watchErrors(page);
  const stage = gateway.environment;
  let reads = 0;
  await page.route("**/api/health/synthetics?*", async route => {
    if (++reads === 1) return route.fulfill({ status: 503, json: { detail: "No report" } });
    if (reads === 2) return route.fulfill({ json: { environments: [] } });
    await route.continue();
  });
  await page.goto("/gateways/" + stage + "/" + encodeURIComponent(gateway.name));
  await context(page, "Gateways", "/gateways");
  await expect(page.locator("main h1")).toHaveText(gateway.name + " · " + stage.toUpperCase());
  await page.getByRole("button", { name: "Try again" }).click();
  const refresh = page.getByRole("button", { name: "Refresh uptime" });
  await expect(refresh).toBeVisible();
  const health = page.locator("main").getByRole("link", { name: /Health Status/ });
  await expect(health).toHaveCount(1);
  await expect(health).toHaveAttribute("href", "/fleet?environment=" + stage);
  await refresh.click();
  await expect.poll(() => reads).toBeGreaterThan(2);
  await health.click();
  await context(page, "Health Status");
  expectNoErrors(errors);
});

test("a proxy moves the sole stage selector between the shell and its published workspace", async ({ page }) => {
  const proxy = await owned(page, true);
  const base = "/" + proxy.applicationId + "/kafka-proxy";
  const editor = "/api/resources/" + proxy.id + "/editor?environment=";
  const source = await (await page.request.get(editor + proxy.liveIn[0])).json();
  const errors = watchErrors(page);
  const group = environment(page);
  const head = page.locator(".native-page-head");
  const local = page.locator(".workspace-head");
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  let mode = "published";
  await page.route("**/api/resources/" + proxy.id + "/environments", route =>
    route.fulfill({ json: { environments: mode === "both" ? ["test", "prod"] : ["test"] } }));
  await page.route("**" + editor + "*", async route => {
    await wait;
    if (mode === "error") return route.fulfill({ status: 503, json: { detail: "Editor unavailable" } });
    await route.fulfill({ json: { ...source, stages: mode === "both" ? ["test", "prod"] : ["test"], published: mode !== "missing" } });
  });
  const url = base + "/" + proxy.id + "?environment=test";
  await page.goto(url);
  await expect(head.getByRole("group", { name: "Environment" })).toHaveCount(1);
  release();
  await context(page, "Kafka REST Proxy", base, "KAFKA PROXY");
  await expect(local.getByRole("group", { name: "Environment" })).toHaveCount(1);
  await expect(group).toHaveCount(1);
  await expect(head.getByRole("group", { name: "Environment" })).toHaveCount(0);
  const testStage = group.getByRole("button", { name: "TEST", exact: true });
  const prod = group.getByRole("button", { name: "PROD", exact: true });
  await expect(testStage).toHaveAttribute("aria-pressed", "true");
  await expect(prod).toBeDisabled();
  await prod.hover();
  await expect(prod).toHaveAccessibleDescription(/Not in PROD.*topic/);
  await testStage.hover();
  await testStage.focus();
  await page.keyboard.press("Tab");
  await expect(prod).toBeFocused();
  await expect(prod).toHaveAccessibleDescription(/Not in PROD.*topic/);
  await page.keyboard.press("Enter");
  await expect(testStage).toHaveAttribute("aria-pressed", "true");
  await page.keyboard.press("Tab");
  await expect(page.locator(".workspace-environment .seg-reason")).toBeHidden();
  await page.locator("nav.page-trail a").click();
  await context(page, "Kafka REST Proxy");
  await expect(head.getByRole("group", { name: "Environment" })).toHaveCount(1);
  for (mode of ["error", "missing"]) {
    await page.goto(url);
    await expect(page.locator(mode === "error" ? "main [role=alert]" : ".workspace-panel .empty").first()).toBeVisible();
    await expect(group).toHaveCount(1);
    await expect(head.getByRole("group", { name: "Environment" })).toHaveCount(1);
    await expect(local.locator(".env-buttons")).toHaveCount(0);
  }
  mode = "both";
  await page.goto(url);
  await expect(local.locator(".env-buttons")).toHaveCount(1);
  await prod.click();
  await expect(page).toHaveURL(/environment=prod/);
  await expect(local.locator("[aria-pressed=true]")).toHaveText("PROD");
  await expect(group).toHaveCount(1);
  expectNoErrors(errors);
});

for (const kind of ["rest", "soap", "mcp", "a2a"]) test(kind + " lists addresses only by gateway in Properties", async ({ page }) => {
  const { items } = await (await page.request.get("/api/resources")).json();
  const r = items.find((item: any) => item.kind === kind && !item.kafkaTopic && item.liveIn?.length);
  test.skip(!r, "no published " + kind);
  const section = kind === "rest" || kind === "soap" ? "apis" : kind;
  await page.goto(`/${r.applicationId}/${section}/${r.id}/properties?environment=${r.liveIn[0]}`);
  const list = page.locator(".gateway-list");
  await expect(list).toHaveCount(1);
  await expect(page.locator(".workspace-head")).not.toContainText(/https?:\/\//);
  await expect(page.locator(".workspace-head .copy-btn")).toHaveCount(0);
  const rows = list.locator(".copy-row");
  test.skip(!await rows.count(), "no published gateway address");
  for (const row of await rows.all()) {
    await expect(row.locator("code")).toHaveText(/^https?:\/\//);
    const copy = row.getByRole("button", { name: /^Copy the (intranet|internet) address on / });
    await expect(copy).toHaveText("");
    await expect(copy.locator("svg")).toBeVisible();
  }
});

test("Kafka copy uses the selected row's URL without POST and leaves gateway selection alone", async ({ page }) => {
  const proxy = await owned(page, true);
  const editor = "/api/resources/" + proxy.id + "/editor?environment=";
  const source = await (await page.request.get(editor + proxy.liveIn[0])).json();
  const gateways = [
    { name: "east", addresses: [{ network: "intranet", url: "https://inside.example" }, { network: "internet", url: "https://outside.example" }] },
    { name: "west", addresses: [{ network: "internet", url: "https://west.example" }] },
  ];
  await page.route("**/api/meta", async route => {
    const response = await route.fetch();
    const meta = await response.json();
    meta.environments.find((e: any) => e.environment === "test").localities = gateways;
    await route.fulfill({ response, json: meta });
  });
  await page.route("**/api/resources/" + proxy.id + "/environments", route =>
    route.fulfill({ json: { environments: ["test"] } }));
  await page.route("**" + editor + "*", route => route.fulfill({ json: {
    ...source, stages: ["test"], published: true, kafka: { ...source.kafka, certificateValid: true },
    settings: { ...source.settings, basePath: "/proxy/v1", gateways: ["east", "west"] },
  } }));
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "clipboard", { value: {
      writeText: async (value: string) => {
        if (document.body.dataset.reject) throw new Error("Denied");
        document.body.dataset.copied = value;
      },
    } });
  });
  await page.goto(`/${proxy.applicationId}/kafka-proxy/${proxy.id}?environment=test`);
  const head = page.locator(".workspace-head");
  const refresh = head.getByRole("button", { name: "Refresh", exact: true });
  await expect(refresh).toHaveText("");
  await expect(refresh.locator("svg")).toBeVisible();
  await expect(head).not.toContainText(/https?:\/\/|\/topics\//);
  const list = page.locator(".gateway-list");
  await expect(list.locator(".copy-row")).toHaveCount(3);
  for (const { name, addresses } of gateways) {
    for (const { network, url } of addresses) {
      const expected = url + "/proxy/v1/topics/" + proxy.kafkaTopic;
      const row = list.locator(".copy-row").filter({ hasText: expected });
      await expect(row.locator("code")).toHaveText("POST " + expected);
      const label = "Copy the " + network + " address on " + name;
      const copy = row.getByRole("button", { name: label });
      await expect(copy).toHaveAttribute("title", label);
      await expect(copy).toHaveText("");
      await copy.press("Enter");
      await expect(page.locator("body")).toHaveAttribute("data-copied", expected);
      await expect(row.getByRole("status")).toHaveText("Copied");
      await expect(list.locator("input:checked")).toHaveCount(2);
    }
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await page.evaluate(() => { document.body.dataset.reject = "yes"; });
  await list.getByRole("button", { name: "Copy the internet address on west" }).click();
  await expect(list.getByText(/Copy failed/)).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await expect(list.locator("input:checked")).toHaveCount(2);
});
