import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import {
  Action,
  AttentionList,
  DangerZone,
  EmptyState,
  Stepper,
  StatusChip,
  Term,
  TICK_BUSY_MS,
  TICK_IDLE_MS,
  tickIntervalMs,
} from "../src/components.tsx";
import { HowView } from "../src/views/HowView.tsx";
import { Publish } from "../src/portal/apis.tsx";
import { Requested } from "../src/views/SubscribeWizard.tsx";
import { ALLOWED, permit } from "../src/lib/capabilities.ts";
import { GLOSSARY, REQUIRED_TERMS } from "../src/lib/glossary.ts";
import { releaseChip } from "../src/lib/status.ts";
import type { AttentionRow } from "../../shared/attention.ts";
import type { MarketListingDetail, Meta, Resource } from "../src/api.ts";
import { ProductCard } from "../src/views/ProductsView.tsx";

/**
 * What the components promise, rendered.
 *
 * `renderToStaticMarkup` does not run effects, so what is asserted here is deliberately the part
 * that does not depend on a fetch: the affordances the plan's §9.4 rules are about. Anything that
 * needs a live control plane is asserted in `test/` against the real one instead — D30 rules out
 * pretending a browser was driven.
 *
 * The publish wizard reads `?kind=` in a lazy initialiser — that is how the shell's **Publish API**
 * button opens it on MCP or A2A — and a lazy initialiser *does* run under a static render, so the
 * one browser global it needs is stubbed rather than the screen changed to suit the test.
 */

Object.defineProperty(globalThis, "location", {
  configurable: true,
  value: { search: "" },
});

const meta: Meta = {
  environments: [{ environment: "dev", instances: 1, liveInstances: 1 }],
  chain: ["dev", "test", "prod"],
  kafkaChain: ["test", "prod"],
  kinds: ["rest", "soap", "mcp", "a2a"],
  policyUnits: [],
  authProviders: ["dev"],
  publicUrl: "http://localhost:8080",
  telemetryRetentionHours: 48,
};

const user = {
  id: "u1",
  name: "Alice Novak",
  roles: ["publisher"],
  applications: ["application_platform"],
  isAdmin: false,
};

const session = {
  user,
  meta,
  applications: [{ id: "application_platform", name: "Platform Application", mine: true }],
  application: "application_platform",
  setApplication: () => {},
  applicationName: (id: string) => (id === "application_platform" ? "Platform Application" : id),
  environment: "dev",
  setEnvironment: () => {},
  reload: () => {},
  me: { user, applications: [], mustChangePassword: false, claimsStale: false, unmappedGroups: [] },
};

/** React escapes text nodes, so a definition with an apostrophe in it is not a substring as authored. */
function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#x27;");
}

function row(over: Partial<AttentionRow> = {}): AttentionRow {
  return {
    code: "no-route",
    severity: "blocker",
    subject: { kind: "resource", id: "res_1", name: "petstore v1" },
    environment: "dev",
    detail: "petstore v1 has no route in DEV, so no request can reach it.",
    href: "/apis/res_1/routing",
    ...over,
  };
}

describe("the components keep their promises", () => {
  test("an empty state names the next action", () => {
    const html = renderToStaticMarkup(
      <EmptyState
        title="No subscriptions yet"
        detail="Subscribing is what gives an application a key."
        action={<a href="/catalog">Find an API →</a>}
      />,
    );
    expect(html).toContain("No subscriptions yet");
    // A dead end on a first visit is where people give up, so an empty state carries a control.
    expect(html).toMatch(/<a [^>]*href="\/catalog"/);
  });

  test("an action the caller cannot perform is disabled, with the reason visible", () => {
    const refused = permit("edit", ["read"], { application: "Orders" });
    const html = renderToStaticMarkup(
      <Action permission={refused} onClick={() => {}}>
        Change this
      </Action>,
    );
    expect(html).toContain("disabled");
    // Not only in the tooltip: a title attribute is invisible to a reader who is not hovering.
    expect(html).toContain("action-reason");
    expect(html).toContain("the Orders application");
    expect(renderToStaticMarkup(<Action permission={ALLOWED} onClick={() => {}}>Go</Action>)).not.toContain(
      "disabled",
    );
  });

  test("an attention row shows its severity, its sentence and the screen that fixes it", () => {
    const html = renderToStaticMarkup(
      <AttentionList rows={[row(), row({ code: "key-ageing", severity: "info" })]} truncated={3} />,
    );
    expect(html).toContain("Not working");
    expect(html).toContain("Worth knowing");
    expect(html).toContain("no route in DEV");
    expect(html).toContain('href="/apis/res_1/routing"');
    expect(html).toContain("Set a route");
    // Every list is bounded, and says so rather than silently ending.
    expect(html).toContain("3 more not shown");
  });

  test("an attention list with nothing in it renders nothing", () => {
    expect(renderToStaticMarkup(<AttentionList rows={[]} />)).toBe("");
  });

  test("a status chip carries the underlying state in its title", () => {
    const html = renderToStaticMarkup(<StatusChip chip={releaseChip("stale")} />);
    expect(html).toContain("Needs confirming");
    expect(html).toContain("tone-stop");
    expect(html).toContain("stale");
  });

  test("a term carries its definition", () => {
    const html = renderToStaticMarkup(<Term name="quota" />);
    expect(html).toContain("<abbr");
    expect(html).toContain(GLOSSARY.quota!.definition.slice(0, 30));
  });

  test("a term the glossary has never heard of renders its children rather than nothing", () => {
    expect(renderToStaticMarkup(<Term name="wormhole">wormholes</Term>)).toBe("wormholes");
  });

  test("a stepper says where you are, what is behind and what is ahead", () => {
    const html = renderToStaticMarkup(<Stepper steps={["One", "Two", "Three"]} current={1} />);
    expect(html).toContain('class="step done"');
    expect(html).toContain('aria-current="step"');
    expect(html).toContain('class="step todo"');
  });

  test("nothing destructive without typing the name back", () => {
    const html = renderToStaticMarkup(
      <DangerZone
        what="Delete petstore"
        name="petstore"
        consequence="Every gateway stops serving it."
        permission={ALLOWED}
        onConfirm={() => {}}
      />,
    );
    // Folded shut, so the button is never what a mis-aimed click lands on.
    expect(html).toContain("<details");
    expect(html).not.toContain("<details open");
    expect(html).toContain("Type <strong>petstore</strong>");
    // Disabled until the typed name matches, which it cannot on the first render.
    expect(html).toContain("disabled");
  });
});

describe("the wizards", () => {
  test("publishing has three steps and refuses to start empty-handed", () => {
    const html = renderToStaticMarkup(<Publish session={session as never} />);
    // "Route", not "Route and sell": the step no longer asks for a product, because an API sold on
    // its own gets one without being asked.
    for (const label of ["Identify", "Define", "Route"]) {
      expect(html, label).toContain(label);
    }
    expect(html).toContain('class="stepper"');
    // A fresh form, nothing typed: the primary control is disabled rather than producing a 400.
    expect(html).toContain("Next: Define");
    expect(html).toMatch(/<button type="submit" class="btn primary" disabled=""/);
    // And the reason is a sentence on the screen rather than a title attribute on the dead button.
    // It names the field; the rule for a name is the hint under it, once (ui-review D23).
    expect(html).toContain("Still needed: A name.");
    expect(html.match(/2–61 lowercase letters/g)).toHaveLength(1);
    // And no second list of the three steps above the stepper.
    expect(html).not.toContain("Required to publish");
    expect(html.match(/Identify/g)).toHaveLength(1);
    // Everything past the first step is out of reach until the step before it is answered, and it is
    // disabled rather than hidden — so the shape of what is being asked is visible from screen one.
    expect(html.match(/class="step [^"]*"[^>]*disabled=""/g) ?? []).toHaveLength(2);
  });

  /**
   * A new version used to be a wizard of its own at `/apis/:id/version`. It is a dialog on the API
   * workspace now (`NewVersion` in `portal/apis.tsx`), opened from the screen it copies — so what is
   * left to assert here is the identifier it prefills and the path it derives, which is what the two
   * versions serving at once actually depend on. Both are asserted in `portal.test.tsx`.
   */
});

/**
 * Publishing has no end *screen* to assert: it is one transaction, and the caller is returned to
 * the API's workspace where the deployment is visible. What the wizard promises before the button —
 * the address a consumer will call — is asserted above and in `test/publish.test.ts` against the
 * same derivation the control plane validates with.
 */
describe("what a journey ends with", () => {
  /*
   * The old assertion here was that the panel showed the key under "this is the only time the key
   * is shown". It passed while the flow could not work: the component was handed a key by the test
   * and `undefined` by the wizard, because creating a subscription deliberately does not return one
   * and `/reveal` refuses until the state is `active`. What is asserted now is the thing the panel
   * is actually for — which wait this is, and where the key will come from.
   */
  const state = (subscriptionState: string) => {
    const listing = {
      id: "res_1",
      title: "petstore",
      apiVersion: "v1",
      kind: "rest",
      summary: null,
      description: null,
      tags: [],
      icon: null,
      docsUrl: null,
      applicationId: "application_platform",
      lifecycle: "active",
      endpoints: [{ environment: "dev", host: "*", basePath: "/petstore/v1", live: true,
        urls: [{ gateway: "managed", network: "intranet", url: "http://gw.dev.internal/petstore/v1" }] }],
      products: [],
      operations: [],
      versions: [],
      subscriptions: [],
    } as unknown as MarketListingDetail;
    return renderToStaticMarkup(
      <Requested
        state={subscriptionState}
        warnings={["petstore v0 is retired and will not accept new traffic patterns"]}
        subscriptionId="sub_1"
        listing={listing}
        environment="dev"
        resourceId="res_1"
      />,
    );
  };

  test("subscribing shows configured addresses and points to the consumer's calling guidance", () => {
    const html = state("pending");
    // The key is not on this page and the panel must not imply it was.
    expect(html).not.toContain("only time the key is shown");
    expect(html).toContain("revealed once the subscription is active");
    expect(html).toContain("http://gw.dev.internal/petstore/v1");
    expect(html).toContain("Intranet");
    // An address is a thing somebody pastes elsewhere, so it has a copy button beside it.
    expect(html).toContain("Copy the intranet address");
    expect(html).not.toContain("X-Api-Key");
    expect(html).not.toContain("gateway-host");
    // Links that navigate are links, drawn as the house buttons — one of them the primary.
    expect(html).toMatch(/<a href="\/subscriptions\/sub_1" class="btn primary"/);
    expect(html).toContain('href="/catalog/res_1?tab=start"');
  });

  test("it names which of the two waits this is", () => {
    expect(state("pending")).toContain("The publisher decides");
    expect(state("activating")).toContain("nobody to ask");
  });

  test("a retired member of the product is still reported after the call succeeds", () => {
    expect(state("pending")).toContain("petstore v0 is retired");
  });
});

describe("how this works", () => {
  const html = renderToStaticMarkup(<HowView user={{ ...user, isAdmin: true }} />);
  const asMember = renderToStaticMarkup(<HowView user={user} />);
  const MEMBER_JOURNEYS = [
    "Publish an API",
    "Promote it to the next environment",
    "Publish a new version",
    "Subscribe to a product",
    "Call it from here",
  ];
  const ADMIN_JOURNEYS = ["Run the platform", "Let somebody in"];

  test("carries every journey for an administrator, and says how many", () => {
    for (const journey of [...MEMBER_JOURNEYS, ...ADMIN_JOURNEYS]) {
      expect(html, journey).toContain(journey);
    }
    expect(html).toContain(`${MEMBER_JOURNEYS.length + ADMIN_JOURNEYS.length} things you can do here`);
  });

  test("shows a member only the journeys a member can finish, and counts only those", () => {
    // Two Start buttons into screens that would then say "this is for administrators" were two of
    // seven promises the page could not keep.
    for (const journey of MEMBER_JOURNEYS) expect(asMember, journey).toContain(journey);
    for (const journey of ADMIN_JOURNEYS) expect(asMember, journey).not.toContain(journey);
    expect(asMember).toContain(`${MEMBER_JOURNEYS.length} things you can do here`);
  });

  test("writes no inline style", () => {
    expect(html).not.toContain("style=");
  });

  test("describes the actual publishing and access sequence", () => {
    expect(html).toContain("deploys the saved configuration");
    expect(html).toContain("a DEV key never works in PROD");
    // Every screen's purpose, now listed here rather than under every title (ui-review D1).
    expect(html).toContain("Where things are");
    expect(html).toContain("Choose the backend and gateways in Route");
    expect(html).toContain("reveal its key after access becomes active");
    expect(html).not.toContain("The key, shown once");
  });

  test("renders the whole glossary from the same table the tooltips read", () => {
    for (const key of REQUIRED_TERMS) {
      const entry = GLOSSARY[key]!;
      expect(html, key).toContain(escapeHtml(entry.definition));
      expect(html, key).toContain(`id="term-${key.replace(/\s+/g, "-")}"`);
    }
  });
});

/**
 * The shell's clock, as a decision table.
 *
 * The cadence is asserted here rather than by watching a browser, because what matters is the
 * rule and not a stopwatch reading: one clock, stopped when nobody is looking, fast only while
 * something is converging. It was a flat three seconds in every tab, and every screen's query
 * hangs off it — five requests every three seconds per open portal, changed or not.
 */
describe("links into the workspace", () => {
  test("a product's members open under their own kind's listing", () => {
    // An A2A agent in a product linked to `/apis/:id`, so the sidebar lit APIs and the trail went
    // back to APIs. One member of every kind, so a new kind without a section fails here too.
    const kinds = ["rest", "soap", "mcp", "a2a"] as const;
    const resources = kinds.map(
      (kind) => ({ id: `res_${kind}`, kind, name: kind, apiVersion: "v1", applicationId: "application_platform" }) as Resource,
    );
    const html = renderToStaticMarkup(
      <ProductCard
        product={{
          id: "prd_1",
          name: "mixed-product",
          applicationId: "application_platform",
          members: resources.map((resource) => ({ id: resource.id, name: resource.name })),
          capabilities: [],
        }}
        resources={resources}
        subscriptions={[]}
        subscriptionsKnown
        onChanged={() => {}}
      />,
    );
    expect(html).toContain('href="/application_platform/apis/res_rest"');
    expect(html).toContain('href="/application_platform/apis/res_soap"');
    expect(html).toContain('href="/application_platform/mcp/res_mcp"');
    expect(html).toContain('href="/application_platform/a2a/res_a2a"');
  });
});

describe("the shell's ticker", () => {
  test("does not run at all in a hidden tab", () => {
    expect(tickIntervalMs(false, true)).toBeNull();
    expect(tickIntervalMs(true, true)).toBeNull();
  });

  test("is fast only while something is reaching the gateways", () => {
    expect(tickIntervalMs(true, false)).toBe(TICK_BUSY_MS);
    expect(tickIntervalMs(false, false)).toBe(TICK_IDLE_MS);
  });

  test("idles at least an order of magnitude slower than it converges", () => {
    // The number itself may move; a hundred idle portals polling every few seconds may not.
    expect(TICK_IDLE_MS).toBeGreaterThanOrEqual(TICK_BUSY_MS * 10);
  });
});
