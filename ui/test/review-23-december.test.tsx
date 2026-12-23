import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { GATEWAY_SETTING_DEFS } from "../../shared/gateway-settings.ts";
import { Inline } from "../src/components";
import { stageAction } from "../src/lib/kafka";
import { MarkdownEditor } from "../src/portal/components/MarkdownEditor";
import { GatewayPicker } from "../src/portal/gateway-picker";
import { GLOSSARY } from "../src/lib/glossary";
import { EnvironmentCard } from "../src/views/HealthView";
import { hasEnded, memberLabel } from "../src/views/SubscriptionView";
import { TrustAnchors } from "../src/views/TrustAnchors";
import { environmentsLabel, reportingNote } from "../src/views/UsageView";

/** The element-by-element review of 2026-12-23 (`reports/ui-review.md`, section M). */

const source = (path: string) => readFileSync(join(import.meta.dir, "..", "src", path), "utf8").replaceAll("\r\n", "\n");

describe("a subscription that is over", () => {
  test("is one whose keys will never work again, and one being revoked is not there yet", () => {
    expect((["revoked", "rejected", "cancelled"] as const).every(hasEnded)).toBe(true);
    expect((["pending", "activating", "active", "revoking"] as const).some(hasEnded)).toBe(false);
  });

  test("shows no keys, no limits, no address and no Revoke, and offers to subscribe again", () => {
    const view = source("views/SubscriptionView.tsx");
    expect(view).toContain('{!asPublisher && !ended && (\n        <Panel title="Keys"');
    expect(view).toContain('{consumer && !ended && (\n        <Panel title="Quota usage"');
    expect(view).toContain('{!ended && <Panel title={pending ? "Cancel the request" : "Revoke access"}>');
    expect(view).toContain("{ended ? null : target.failed ? (");
    expect(view).toMatch(/ended && consumer && members\[0\] && \([\s\S]{0,120}subscribeHref\(/);
  });

  test("a limit names the version it belongs to, so v1 and v2 of one API are told apart", () => {
    const member = { id: "res_1", name: "checkout" };
    expect(memberLabel({ member, listing: { title: "checkout", apiVersion: "v2" } })).toBe("checkout v2");
    expect(memberLabel({ member, listing: null })).toBe("checkout");
  });
});

describe("Kafka", () => {
  const topic = { state: "ready", canEdit: true, environment: "test" } as const;

  test("a topic already in the last stage is not told to stage it further", () => {
    expect(stageAction(topic, ["test", "prod"], new Set(["test", "prod"]))).toEqual({ next: "prod", reason: "Already in PROD." });
    // Where there is a stage after that one, the way on is still said.
    expect(stageAction(topic, ["test", "accept", "prod"], new Set(["test", "accept"])).reason).toContain("stage it further");
  });

  test("the missing shared proxy is said once, and only an administrator is told to set it up", () => {
    const list = source("portal/processes.tsx");
    expect(list).not.toContain("Publish the shared Kafka proxy in");
    expect(list.match(/id="shared-proxy-required"/g)).toHaveLength(1);
    expect(list).toContain("A platform administrator sets it up; until then no topic can have an HTTP proxy.");
  });

  test("an administrator is told which setting is missing, not to ask an administrator", () => {
    expect(source("portal/kafka.tsx")).toMatch(/s\.user\.isAdmin \? <>set <code>\{connection\.data!\.variable\}<\/code>/);
  });

  test("a table of companion permissions alone has no State column", () => {
    expect(source("portal/kafka.tsx")).toContain("{stated && <><th>State</th><th /></>}");
  });
});

describe("a reader who may not change a resource", () => {
  test("is given no formatting tools, and can still see the preview", () => {
    const html = renderToStaticMarkup(<MarkdownEditor value="x" onChange={() => {}} disabled />);
    expect(html).not.toContain('aria-label="Bold"');
    expect(html).toContain("Preview");
    expect(renderToStaticMarkup(<MarkdownEditor value="x" onChange={() => {}} />)).toContain('aria-label="Bold"');
  });

  test("is not told how to tick a gateway", () => {
    const gateways = ["managed", "onprem"].map((name) => ({ name, label: "", addresses: [], reporting: true })) as never[];
    const draw = (disabled: boolean) => renderToStaticMarkup(
      <GatewayPicker localities={gateways} selected={["managed"]} path="/x" environment="dev" onChange={() => {}} disabled={disabled} />,
    );
    expect(draw(true)).not.toContain("cannot be unticked");
    expect(draw(false)).toContain("cannot be unticked");
  });

  test("is told about the hidden backends and policy only where those would be", () => {
    expect(source("portal/apis.tsx")).toContain('{hidden && (tab === "properties" || tab === "policies") && (');
  });

  test("is not told the authorities are listed when they are not", () => {
    const html = renderToStaticMarkup(<TrustAnchors meta={{} as never} environment="dev" isAdmin={false} />);
    expect(html).not.toContain("You can see the current state here");
    expect(html).toContain("only they can list them");
  });
});

describe("an object that does not exist", () => {
  test("has a not-found state in the workspace and in the Catalog, with no Try again", () => {
    expect(source("portal/apis.tsx")).toContain('title="There is no such resource"');
    expect(source("views/MarketListing.tsx")).toContain("There is no such resource in the Catalog");
    // The shell stays quiet too: it said every stage was offered for a resource that is not there.
    expect(source("portal/Portal.tsx")).toContain("reach.cause instanceof ApiError && reach.cause.status === 404");
  });
});

describe("Usage", () => {
  test("lists environments in promotion order", () => {
    expect(environmentsLabel("dev, prod, test", ["dev", "test", "prod"])).toBe("DEV, TEST, PROD");
    expect(environmentsLabel("old, prod", ["dev", "test", "prod"])).toBe("PROD, OLD");
  });

  test("speaks of a paused decision only when there is one, and asks only an administrator to look", () => {
    const blind = { stage: "observing", observed: null, checked: -1 } as const;
    expect(reportingNote({ ...blind, observed: 1, checked: 2 }, true, true)).toBeNull();
    expect(reportingNote(blind, true, true)).toContain("Check gateway reporting");
    expect(reportingNote(blind, true, false)).toBe("Decision paused until its gateways report again.");
    expect(reportingNote(blind, false, false)).toBe("Gateway reporting is incomplete");
    // The status beside it already reads "Incomplete data".
    expect(reportingNote({ ...blind, stage: "unknown" }, false, true)).toBeNull();
  });

  test("an empty list with no filter does not blame a filter", () => {
    expect(source("views/UsageView.tsx")).toContain("No APIs or subscriptions to track yet");
  });
});

test("a setting's code markers are drawn as code", () => {
  expect(renderToStaticMarkup(<Inline text="for an unknown `kid`." />)).toBe("for an unknown <code>kid</code>.");
  const marked = Object.values(GATEWAY_SETTING_DEFS).filter((def) => def.purpose.includes("`"));
  expect(marked.length).toBeGreaterThan(0);
  for (const def of marked) expect(renderToStaticMarkup(<Inline text={def.purpose} />), def.purpose).not.toContain("`");
  // The two screens that draw a purpose.
  expect(source("views/GatewaySettingsView.tsx")).toContain("<Inline text={def.purpose} />");
  expect(source("views/GatewayDetailView.tsx")).toContain("<Inline text={entry.purpose} />");
});

test("an operation with no schema is not blamed on an unsupported one", () => {
  const view = source("views/GlobalPolicyView.tsx");
  expect(view).toContain("No schema: the definition declares no message to check");
  expect(view).not.toContain("the definition uses a schema keyword or a WSDL");
});

test("the audit does not claim to show the whole log over a failed read", () => {
  expect(source("views/AuditView.tsx")).toContain('{filtered || error ? "" : "Showing the whole audit log, newest first."}');
});

test("a product counts the subscriptions somebody still has", () => {
  const view = source("views/ProductsView.tsx");
  expect(view).toContain("${openCount} open subscription");
  expect(view).not.toContain("${subscriptions.length} subscription");
});

test("a log line names its consumer", () => {
  expect(source("views/LogsPanel.tsx")).toContain("applicationName(entry.consumerApplicationId)");
});

describe("the approved removals (ui-review D19 to D22)", () => {
  test("D19: a failed read of the changes is said only where changes are drawn", () => {
    const shell = source("portal/Portal.tsx");
    expect(shell).toContain("operations.error && SHOWS_CHANGES.has(route.id)");
    expect(shell).toContain('new Set(["dashboard", "activity", "api", "kafka-proxy-edit"])');
    // Every screen the registry hands the changes to is one of them, and no other.
    const handed = [...source("screens.tsx").matchAll(/^  "?([\w-]+)"?: \(\{[^}]*\boperations\b[^}]*\}\)/gm)].map((match) => match[1]!);
    expect(handed.sort()).toEqual(["activity", "api", "dashboard", "kafka-proxy-edit"]);
  });

  test("D20: a definition is in the glossary, not above every table", () => {
    const revisions = source("views/RevisionsPanel.tsx");
    expect(revisions).not.toContain("A version has its own public address");
    expect(revisions).not.toContain("A rollback is a release of an older revision");
    expect(source("portal/apis.tsx")).not.toContain("Every change to this");
    expect(source("views/GlobalPolicyView.tsx")).not.toContain("A global rule applies to every resource in");
    expect(source("views/PlaygroundPanel.tsx")).not.toContain("The key is not in this list");
    expect(GLOSSARY.release!.definition).toContain("A rollback releases an older revision again");
    expect(GLOSSARY["global policy"]!.definition).toContain("the later one decides");
  });

  test("D21: what cannot be used now is not drawn, and what is not permitted still is", () => {
    const revisions = source("views/RevisionsPanel.tsx");
    expect(revisions).toContain("if (!draft) return null;");
    expect(revisions).toContain("{canEdit.reason}");
    const workspace = source("portal/apis.tsx");
    expect(workspace).toContain('{canBalance && <Field label="How calls are spread across the backends">');
    expect(workspace).not.toContain("Add a second backend to choose between");
    expect(source("views/TrustAnchors.tsx")).toContain("if (sources.length === 0) return <ReadNotice read={source} />;");
    // The formatting advice goes with the tools it describes.
    expect(renderToStaticMarkup(<MarkdownEditor value="x" onChange={() => {}} disabled />)).not.toContain("headings, lists");
  });

  test("D22: a fact is said once on a screen", () => {
    expect(source("views/SubscriptionView.tsx")).not.toContain("<dt>Product</dt>");
    expect(source("portal/PolicyForm.tsx")).not.toContain("switched off: kept exactly as");
    expect(source("portal/apis.tsx")).not.toContain("`Not in ${ENV}`");
    expect(source("portal/dashboard.tsx")).not.toContain("Open your APIs");
    expect(source("views/UsersView.tsx")).not.toContain('title="User directory"');
    expect(source("views/ApplicationsView.tsx")).not.toContain('title="Who owns what"');
    expect(source("views/GatewaySettingsView.tsx")).toMatch(/row \? `Inherit from [^\n]+: "Inherit"\}/);
  });

  test("D24: a healthy environment still says that a gateway refused its configuration", () => {
    const card = (refused: string[]) => renderToStaticMarkup(
      <EnvironmentCard rollup={{ environment: "dev", status: "healthy", up: 2, down: 0, disabled: 0, total: 2, impact: [], refused }} />,
    );
    expect(card([])).not.toContain("refused");
    expect(card(["local", "onprem"])).toContain("Current configuration refused: local, onprem. Recent changes may not be live there.");
    expect(card(["local"])).toContain("Healthy");
  });

  test("the repair of missing requests is not named after its table", () => {
    expect(source("portal/objectives.tsx")).toContain(">Check for missing requests</button>");
  });
});
