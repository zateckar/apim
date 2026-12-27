import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { ROUTES, publishAddress } from "../src/lib/routes.ts";
import { attemptsNote, fixMeNoSteps, plural, subscriptionKeyChip } from "../src/lib/status.ts";
import { sessionsHint } from "../src/views/AccountView.tsx";
import { uncheckedLine } from "../src/views/TelemetryView.tsx";
import { workspaceTabLabel } from "../src/portal/apis.tsx";
import { ProductCard } from "../src/views/ProductsView.tsx";
import { SCREENS } from "../src/screens.tsx";
import { stageAbsentReason } from "../src/portal/Portal.tsx";
import { Segmented } from "../src/components.tsx";
import { ApplicationPicker } from "../src/portal/components/ApplicationPicker.tsx";
import { catalogAccessChip } from "../src/lib/status.ts";
import { LogsPanel } from "../src/views/LogsPanel.tsx";
import { OperationList, Redirect } from "../src/components.tsx";

/**
 * The defects the screen-by-screen review (`reports/ui-review.md`) found and fixed, one test each.
 *
 * Every one of these failed before its fix. Where the wrong thing was a sentence inside a screen
 * that only draws after a fetch, the sentence is asserted absent from the source instead — a static
 * render never reaches it, and a sentence that comes back is the regression.
 */

const SRC = join(import.meta.dir, "..", "src");
/** A file's code without its comments — the comments here quote the old wording on purpose. */
const source = (path: string) =>
  readFileSync(join(SRC, path), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/[^\n]*/g, "$1");

describe("the shell's words", () => {
  test("the workspace's route title names no kind, and a person's page is not a second Account", () => {
    const title = (id: string) => ROUTES.find((route) => route.id === id)!.title;
    expect(title("api")).toBe("Resource");
    expect(title("user")).toBe("Person");
    expect(title("account")).not.toBe(title("user"));
  });

  test("Subscriptions says a subscription is to a product", () => {
    expect(ROUTES.find((route) => route.id === "subscriptions")!.purpose).toMatch(/^The products /);
  });

  test("the head's Publish opens the wizard on the listing's kind", () => {
    expect(publishAddress("app", "a2a")).toBe("/app/publish?kind=a2a");
    expect(publishAddress("app", "mcp")).toBe("/app/publish?kind=mcp");
    expect(publishAddress("app", "apis")).toBe("/app/publish");
    expect(publishAddress("app")).toBe("/app/publish");
  });
});

describe("the environment switcher", () => {
  test("a proxy is not told to promote itself into a stage", () => {
    expect(stageAbsentReason("kafka-proxy-edit", "prod")).not.toMatch(/promote|stage it/);
    expect(stageAbsentReason("kafka-topic", "prod")).toMatch(/stage it there/);
    expect(stageAbsentReason("api", "prod")).toMatch(/promote it there/);
  });
});

describe("the resource workspace", () => {
  test("a proxy's properties tab is called Overview wherever Save names it", () => {
    expect(workspaceTabLabel("properties", true)).toBe("Overview");
    expect(workspaceTabLabel("properties")).toBe("Properties");
    // The three places that used to read the plain table directly.
    expect(source("portal/apis.tsx")).not.toMatch(/TAB_LABEL\[(?:t|blocker\.tab)\]/);
  });
});

describe("the workspace's Logs and History", () => {
  test("a reader who may not see the logs is told why, and sent where their own calls are", () => {
    const html = renderToStaticMarkup(<LogsPanel resourceId="res_1" environment="dev" canRead={false} onTry={() => {}} />);
    expect(html).toContain("Open the Playground");
    // It was the workspace's edit refusal — "only somebody in that application can change it".
    expect(html).not.toContain("belongs to");
    expect(html).not.toContain("change it");
  });

  test("History does not link each change to the page it is already on", () => {
    expect(source("portal/apis.tsx")).toMatch(/<OperationList items=\{operations\} linked=\{false\} onChanged=\{reloadOperations\} \/>/);
    const html = renderToStaticMarkup(
      <OperationList
        linked={false}
        items={[{ id: "op_1", kind: "configure", state: "complete", resourceId: "res_1", resourceKind: "a2a", resourceName: "Shelter", applicationId: "app", actor: "alice", environment: "dev", error: null, attempts: 1, result: null, createdAt: "2026-12-11T10:00:00Z", updatedAt: "2026-12-11T10:00:00Z" }]}
      />,
    );
    expect(html).not.toContain('href="/app/a2a/res_1"');
  });
});

describe("Products", () => {
  test("a product is not described as a bundle of APIs alone", () => {
    const html = renderToStaticMarkup(
      <ProductCard
        product={{ id: "p1", name: "Agents", applicationId: "app", members: [], capabilities: [] } as any}
        resources={[]}
        subscriptions={[]}
        subscriptionsKnown
        onChanged={() => {}}
      />,
    );
    expect(html).toContain("Nothing in this product yet.");
    expect(html).not.toMatch(/\bAPIs\b/);
  });
});

describe("a member's own person page", () => {
  test("is their account, not the administrator's controls for them", () => {
    const me = { user: { id: "u1", name: "Pavel", isAdmin: false } };
    const element = SCREENS.user!({
      match: { route: ROUTES.find((r) => r.id === "user")!, params: { userId: "u1" }, applicationId: null } as any,
      session: { user: me.user, me, reload: () => {} } as any,
      operations: [],
      operationsLoading: false,
      reloadOperations: () => {},
      tick: 0,
    }) as any;
    // By its own address, so the shell titles it "Your account" with no trail back to People, a
    // screen a member cannot open.
    expect(element.type).toBe(Redirect);
    expect(element.props.to).toBe("/account");
  });
});

describe("Your account", () => {
  test("only a local account is told to change its password here", () => {
    expect(sessionsHint("local")).toMatch(/change your password\.$/);
    expect(sessionsHint("oidc")).toMatch(/where you sign in\.$/);
  });
});

describe("External systems and FixMe", () => {
  test("an exchange still being retried is not called delivered", () => {
    expect(attemptsNote("retrying", 3)).not.toContain("Delivered");
    expect(attemptsNote("delivered", 3)).toBe("Delivered on attempt 3.");
    expect(attemptsNote("delivered", 1)).toBeNull();
  });

  test("a finished FixMe run without steps does not read as waiting", () => {
    expect(fixMeNoSteps("queued")).toContain("Waiting");
    expect(fixMeNoSteps("completed")).not.toContain("Waiting");
    expect(fixMeNoSteps("retrying")).not.toContain("Waiting");
  });
});

describe("Traffic", () => {
  test("unchecked requests are a count, not a share of a total nothing measures", () => {
    const line = uncheckedLine(1, 2);
    expect(line).toStartWith("1 request went unchecked");
    expect(line).toContain("2 reporting replicas");
    expect(line).not.toMatch(/\bof\b.*due a check/);
  });
});

describe("counts", () => {
  test("one day is one day", () => {
    expect(plural(1, "day")).toBe("1 day");
    expect(subscriptionKeyChip({ which: "primary", status: "ok", ageDays: 1 } as any)!.label).toBe("1 day");
    expect(subscriptionKeyChip({ which: "primary", status: "ageing", ageDays: 1 } as any)!.label).toBe("1 day");
  });
});

describe("sentences that were wrong", () => {
  // Each pair: the file, and the sentence the review found in it. They live inside screens that
  // only draw after a fetch, so they are held absent from the source.
  const gone: Array<[string, RegExp, string]> = [
    ["views/TrustView.tsx", /Every backend is fully verified/, "an empty exception list proves nothing about verification"],
    ["views/TrustView.tsx", /Administrator-only/, "members read the list"],
    ["portal/components/ApplicationPicker.tsx", /applications you are a member of/, "an administrator searches every application"],
    ["views/ApplicationsView.tsx", /applications\.length\} applications|rows\.length\} applications/, "\"1 applications\""],
    ["views/ApplicationsView.tsx", /resources: "APIs"/, "it counts every kind"],
    ["portal/kafka.tsx", /Add one on Certificates/, "the screen is Credentials"],
    ["portal/kafka.tsx", /days' retention/, "\"1 days' retention\""],
    ["portal/kafka-playground.tsx", /Confirm the write to \$\{[^}]+\} below/, "the confirmation is above"],
    ["portal/kafka-playground.tsx", /Consumer group ACL:/, "a tick for a check nothing made"],
  ];
  for (const [file, wrong, why] of gone) {
    test(`${file}: ${why}`, () => {
      expect(source(file)).not.toMatch(wrong);
    });
  }

  test("the Kafka playground does not ask for a grant that cannot be chosen", () => {
    // With no active grant, "choose one on the left" pointed at an empty list.
    expect(source("portal/kafka-playground.tsx")).toMatch(/active\.length === 0\s*\?\s*"None of your grants/);
  });
});

/**
 * The owner's decisions on the review's patterns (reports/ui-review.md, section D), held so an
 * element that was removed does not come back unnoticed. Each names the decision it carries out.
 */
describe("decisions D1–D11", () => {
  test("D2: the dashboard greets without restating the picker and the switcher", () => {
    expect(source("portal/dashboard.tsx")).not.toContain("happening across");
    expect(source("portal/dashboard.tsx")).not.toMatch(/hint=\{`in \$\{env\}`\}/);
  });

  test("D2: the workspace and topic heads name an owner different from the picker", () => {
    expect(source("portal/apis.tsx")).toContain("{ownerShown && <>{s.applicationName(d.resource.applicationId)}");
    expect(source("portal/kafka.tsx")).toContain("s.application !== topic.applicationId && <>{topic.applicationName}");
  });

  test("D3: the workspace head has no Answers-at box, and Properties no Public path copy", () => {
    expect(source("portal/apis.tsx")).not.toContain("Answers at");
    expect(source("portal/apis.tsx")).not.toContain('<input readOnly value={basePath} aria-label="Public path" />');
  });

  test("D4: a greyed stage keeps its reason off the page until it is pointed at or focused", () => {
    const html = renderToStaticMarkup(
      <Segmented
        label="Environment"
        value="dev"
        onChange={() => {}}
        options={[
          { value: "dev", label: "DEV" },
          { value: "prod", label: "PROD", disabled: true, reason: "Not in PROD yet." },
        ]}
      />,
    );
    expect(html).toContain('aria-disabled="true"');
    expect(html).not.toMatch(/disabled=""/);
    expect(html).toMatch(/class="seg-reason"[^>]*><\/span>/);
  });

  test("D4: a reader who cannot change a resource gets the banner, not three Read-onlys", () => {
    const apis = source("portal/apis.tsx");
    expect(apis).not.toContain('"Read-only"');
    expect(apis).not.toContain("Read-only — see the note above.");
    expect(apis).toContain("{saveTab && d.resource.canEdit && dirty.length > 0 && (");
  });

  test("D5: the simulation link remains available and Mail describes its own transport", () => {
    expect(source("portal/Portal.tsx")).toContain('to="/how#term-simulated"');
    expect(source("portal/Portal.tsx")).toContain('className="topbar-compact">Simulated');
    expect(source("portal/notifications.tsx")).toContain('feed.data.transport === "simulated"');
    expect(source("portal/processes.tsx")).not.toContain("The approval system is simulated");
  });

  test("D5: empty fields are absent, not announced", () => {
    expect(source("views/MarketView.tsx")).not.toContain("No summary provided.");
    expect(source("views/MarketListing.tsx")).not.toContain("No summary provided.");
    expect(source("views/MarketListing.tsx")).not.toContain("No description provided.");
    expect(source("portal/catalog.tsx")).not.toContain("No description written.");
  });

  test("D5: the uptime row does not restate its chart", () => {
    expect(source("views/UptimeRow.tsx")).not.toMatch(/peak \{/);
  });

  test("D6: one control per act", () => {
    expect(source("portal/Portal.tsx")).not.toContain('["apis", "mcp", "a2a", "dashboard"]');
    expect(source("views/MarketView.tsx")).not.toContain("catalog-result-open");
    // One link — the head's; its disabled twin is the same control when nothing can be subscribed to.
    expect((source("views/MarketListing.tsx").match(/>New subscription<\/Link>/g) ?? []).length).toBe(1);
    expect(source("portal/notifications.tsx")).not.toContain(">Open Mail<");
    expect(source("portal/apis.tsx")).not.toContain("still rolling out");
  });

  test("D7: no chip for the ordinary case, no stand-in icons, no repeated version", () => {
    expect(catalogAccessChip({ subscribed: false, products: [{}] })).toBeNull();
    expect(source("views/MarketView.tsx")).not.toContain("defaultIcon");
    expect(source("portal/kafka.tsx")).not.toContain(">Ver {");
  });

  test("D8: the closed application picker shows the name, not the LeanIX id", () => {
    const html = renderToStaticMarkup(
      <ApplicationPicker
        applications={[{ id: "app", name: "Orders", leanixId: "LX-1" } as any]}
        value="app"
        onChange={() => {}}
      />,
    );
    expect(html).toContain("Orders");
    expect(html).not.toContain("LX-1");
  });

  test("D9: every kind's list offers its versions", () => {
    expect(source("portal/catalog.tsx")).not.toMatch(/hideVersion=\{family\.kind/);
  });

  test("D10: one name for asking for a topic, the predecessor's", () => {
    expect(source("portal/kafka.tsx")).not.toContain("New subscription");
    expect(source("portal/kafka-playground.tsx")).not.toContain("Ask for access");
  });

  test("D11: the dashboard's quick action names what a subscription is to", () => {
    expect(source("portal/dashboard.tsx")).toContain('title: "Subscribe to a product"');
  });

  test("D6: the dashboard's quick actions do not repeat the sidebar's Catalog and Health Status", () => {
    const dashboard = source("portal/dashboard.tsx");
    expect(dashboard).not.toContain('label: "Global"');
    expect(dashboard).not.toContain('to: href("fleet")');
  });
});