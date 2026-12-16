import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ROUTES } from "../src/lib/routes";

const source = (file: string) => readFileSync(join(import.meta.dir, "../src", file), "utf8")
  .replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

describe("portal review follow-up", () => {
  test("the common workspace describes all resource kinds", () => {
    expect(ROUTES.find(r => r.id === "api")?.purpose).toMatch(/resource/i);
  });
  test("topic tabs derive selection from the address and navigate through the leave guard", () => {
    const topic = source("portal/kafka.tsx");
    expect(topic).not.toContain("useState<TopicTab>");
    expect(topic).toContain("go(topicAddress(s.application, name, next))");
  });
  test("an access failure cannot hide published topics or misreport the subscribed count", () => {
    const topic = source("portal/kafka.tsx");
    expect(topic).toContain('side === "subscribed" && !access.data');
    expect(topic).not.toContain('label: `Subscribed ${subscribed.length}`');
  });
  test("schema save feedback outlives the version-keyed editor", () => {
    const topic = source("portal/kafka.tsx");
    expect(topic.indexOf("const [schemaNote")).toBeGreaterThan(0);
    expect(topic.indexOf("const [schemaNote")).toBeLessThan(topic.indexOf("<SchemaCard"));
  });
  test("the subscription panel counts subscriptions for the acting application", () => {
    expect(source("portal/kafka.tsx")).toContain('plural(count, "subscription")');
  });
  test("the shared proxy must be published before its creation dialog can open", () => {
    expect(source("portal/processes.tsx")).toMatch(/disabled=\{!here\?\.published\}[^>]*onClick=\{\(\) => setCreating\(true\)/);
  });
  test("broker failures are not all described as refusals", () => {
    expect(source("portal/kafka-playground.tsx")).not.toContain('"Refused"');
  });
  test("a legacy proxy has no editable workspace outside Kafka stages", () => {
    expect(source("portal/apis.tsx")).toMatch(/kafkaTopic && !s\.meta\.kafkaChain\.includes\(s\.environment\)/);
  });
  test("a proxy's page uses the topic title from the list", () => {
    expect(source("portal/apis.tsx")).toContain("usePageTitle(proxy ? d.resource.kafkaTopic");
    expect(source("portal/processes.tsx")).toContain("{row.topic}");
  });
  test("the save bar waits for edits", () => {
    expect(source("portal/apis.tsx")).toMatch(/saveTab && d\.resource\.canEdit && dirty\.length > 0/);
  });
  test("a new version copies the saved definition and identifies excluded edits", () => {
    expect(source("portal/apis.tsx")).toMatch(/<NewVersion[\s\S]*?spec=\{prettyDefinition\(d\.definition/);
    expect(source("portal/apis.tsx")).toContain("are excluded from the new version");
  });
  test("one backend always submits the rule shown in the selector", () => {
    expect(source("portal/apis.tsx")).toContain('const rule = canBalance ? selectedRule : "failover"');
  });
  test("the publisher reads who owns the keys in subscription details", () => {
    const detail = source("views/SubscriptionView.tsx");
    expect(detail).toContain('asPublisher ? "Application (key owner)" : "Application"');
    expect(detail).not.toContain('<Panel title="Keys">');
  });
  test("empty mail has no body placeholder", () => {
    expect(source("portal/notifications.tsx")).not.toMatch(/carried no body/);
  });
  test("the dashboard has one retry action and names the full resource population", () => {
    const dashboard = source("portal/dashboard.tsx");
    expect(dashboard).not.toContain("Try again");
    expect(dashboard).toContain('label="Published resources"');
    expect(dashboard).toContain('title="Traffic by resource"');
  });
  test("a missing gateway has no introduction claiming it is serving", () => {
    const view = source("views/GatewayDetailView.tsx");
    expect(view).toMatch(/\{row && \([\s\S]*?<header className="page">/);
  });
  test("the repair trigger describes both parts of the operation", () => {
    expect(source("views/FixMePanel.tsx")).toContain("Diagnose and repair ${name} in ${envLabel(environment)}`");
  });
  test("a truncated domain read discloses its own limit", () => {
    const domain = source("views/MarketView.tsx").split("function DomainSection")[1]!;
    expect(domain).toContain("listing.data?.truncated");
    expect(domain).toContain('plural(shown.length, "resource")');
  });
  test("a new host rule preview clears the preceding result on retry", () => {
    expect(source("views/TrustView.tsx")).toMatch(/dry\.run\(async \(\) => \{\s*setPreview\(null\)/);
  });
  test("a topic with a published proxy can repair the certificate without creating another proxy", () => {
    const topic = source("portal/kafka.tsx");
    expect(topic).toContain("if (!repair) await command");
    expect(topic).toContain("Replace certificate");
  });
  test("the capped subscription list is counted with its omitted rows", () => {
    expect(source("portal/dashboard.tsx")).toContain("d.consumer.subscriptions.length + d.consumer.subscriptionsTruncated");
  });
  test("a revision comparison can include skills as well as operations", () => {
    expect(source("views/RevisionsPanel.tsx")).toContain("Contract item");
  });
  test("the publisher opens a subscriber with a trail to Products", () => {
    expect(source("views/ProductsView.tsx")).toContain("publisherSubscriptionAddress(product.applicationId, subscription.id)");
  });
  test("the Try it journey begins in the Catalog", () => {
    expect(source("views/HowView.tsx").split('title: "Call it from here"')[1]?.split("ends:")[1]?.split("},")[0]).toContain('to: "/catalog"');
  });
  test("a subscription can be requested again for the same product and stage", () => {
    expect(source("portal/processes.tsx")).toContain("product: r.productId");
  });
  test("chevrons can expose their unavailable reason to keyboard readers", () => {
    expect(source("portal/components/VersionEnvPicker.tsx")).toContain("aria-disabled={!available");
  });
  test("a zero-replica environment has no rate limit calculation", () => {
    expect(source("views/GatewayView.tsx")).toContain("item.liveInstances > 0");
  });
  test("key and rotation dialogs identify their target and actions", () => {
    expect(source("portal/processes.tsx")).toContain("Keys for ${keyRow.productName");
    expect(source("views/CredentialsView.tsx")).not.toContain('"Replace it"');
  });
  test("a proxy log view does not direct the reader to a nonexistent Playground", () => {
    const logs = source("views/LogsPanel.tsx");
    expect(logs).not.toContain("call the API from the Playground tab");
    expect(logs).toContain("onTry ?");
  });
});

import { matchRoute, parentOf } from "../src/lib/routes";

for (const kind of ["mcp", "a2a", "apis"]) {
  test("Publish keeps the listing for " + kind, () => {
    const match = matchRoute("/app/publish?kind=" + kind, [{ id: "app" }]);
    expect(match.section).toBe(kind);
    expect(parentOf(match, "app")?.address).toBe("/app/" + kind);
  });
}

test("publisher and consumer URLs use the same subscription screen with distinct trails", () => {
  for (const section of ["products", "subscriptions"]) {
    const match = matchRoute(section === "products" ? "/products/subscriptions/sub_1" : "/subscriptions/sub_1");
    expect(match.route.id).toBe("subscription");
    expect(parentOf(match, "app")?.address).toBe("/app/" + section);
  }
});

test("revision history provides a way to read older pages", () => {
  expect(source("views/RevisionsPanel.tsx")).toContain("Load older revisions");
});

test("the guide describes recent mail and both states of approvals", () => {
  const purpose = (id: string) => ROUTES.find(route => route.id === id)?.purpose;
  expect(purpose("mail")).toMatch(/recent/i);
  expect(purpose("approvals")).toMatch(/decided/i);
});

test("a publisher following a legacy bookmark recovers the owning product context", () => {
  expect(source("views/SubscriptionView.tsx")).toContain("publisherSubscriptionAddress(product.applicationId, subscription.id)");
});

test("a topic's live schema result and connection errors stay scoped to the current panel", () => {
  expect(source("portal/kafka.tsx")).toContain('tab === "playground" && access.data');
});

test("a subscribed inventory row exposes the product and stage without a tooltip", () => {
  expect(source("portal/catalog.tsx")).toContain("via {via.products.join");
});

test("ownership counts name the Kafka records included in the server total", () => {
  expect(source("views/ApplicationsView.tsx")).toContain("Activity and Kafka records");
});

test("no-gateway help sends administrators and members to screens they can use", () => {
  expect(source("portal/gateway-picker.tsx")).toContain('admin ? <Link to="/gateways">');
});

test("an integration without exchange records explains the omission", () => {
  expect(source("views/ExternalSystemsView.tsx")).toContain("no entry in Recent exchanges");
});

test("an absent shared proxy gives the disabled creation control a reason", () => {
  expect(source("portal/processes.tsx")).toContain('id="shared-proxy-required"');
});

test("a health link names the screen it opens", () => {
  expect(source("views/HealthView.tsx")).toContain('to="/telemetry">Telemetry');
});

test("New version accepts an optional replacement definition and retains the documentation link", () => {
  const dialog = source("portal/apis.tsx").split("function NewVersion(")[1]!;
  expect(dialog).toContain('type="file"');
  expect(dialog).toContain("replacement ? await replacement.text() : spec");
  expect(dialog).toContain('d.resource.kind === "soap" ? definition : parse(definition)');
  expect(dialog).toContain("docsUrl: d.resource.docsUrl");
});

test("Latest uses its one visible count for both read limits", () => {
  const panel = source("portal/kafka-playground.tsx");
  expect(panel).toContain('const readLimit = position === "latest" ? count : maxMessages');
  expect(panel).toContain("maxMessages: readLimit");
  expect(panel).toMatch(/position !== "latest" && \(\s*<Field label="Max messages"/);
  expect(panel).toContain("!Number.isInteger(readLimit)");
});

test("restricted settings and integrations explain the relevant member alternative", () => {
  const screens = source("screens.tsx");
  expect(screens).toContain('<AdministratorsOnly answer="settings"');
  expect(screens).toContain('<AdministratorsOnly answer="integrations"');
  expect(screens).toContain("Gateway uptime");
  expect(screens).toContain("Diagnose and repair");
});

test("New version identifies the exact saved resource for catalog metadata", () => {
  const dialog = source("portal/apis.tsx").split("function NewVersion(")[1]!;
  expect(dialog).toContain("sourceResourceId: d.resource.id");
});
