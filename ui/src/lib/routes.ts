/**
 * Every address the portal answers on, in one table.
 *
 * There used to be two. This file declared the screens and `App.tsx` rendered them from a `switch`,
 * while the branded shell kept a second list of sections, a second map of titles and a ternary
 * ladder of its own — so a screen could be in the table, linked in the sidebar, and still arrive
 * somewhere else, and three separate places had to agree before an address worked. They did not:
 * `/apis/:id/:tab` dropped its tab, and two screens rendered under one title.
 *
 * Now the table is the whole of it. It says what a screen is called, what it is for, where it hangs,
 * who is offered a link to it and which chrome it wants; `screens.tsx` says which component answers
 * each `id`; `portal/Portal.tsx` draws the frame around whatever comes back. Nothing else routes.
 *
 * The rule "every screen has a title and a one-line purpose" is enforced structurally: the shell
 * renders the title and How this works lists sidebar purposes. The route tests assert the
 * property over every route rather than over every component.
 */

import { aResourceNoun, resourceNoun, resourceSection } from "../../../shared/resource-kind";

/**
 * The sidebar's groups, in the order they are drawn. A group with no title is drawn bare.
 *
 * There was an "Other" group, which is where a screen went when nobody had decided where it
 * belonged: credentials, the external-systems console, mail and activity. Each has a home now —
 * credentials are what an application's APIs present, mail and activity are the application's own
 * record, and the external-systems console is an administrator's, not a member's.
 */
export type NavGroup = "Overview" | "API" | "Kafka" | "Global" | "Administration";

export const NAV_GROUPS: ReadonlyArray<{ group: NavGroup; title: string | null }> = [
  { group: "Overview", title: null },
  { group: "API", title: "API" },
  { group: "Kafka", title: "Kafka" },
  { group: "Global", title: "Global" },
  // "Admin", the predecessor's heading for the same group; the id stays the descriptive word.
  { group: "Administration", title: "Admin" },
];

export interface RouteDef {
  id: string;
  /**
   * Every address this screen answers on. The first is canonical — the one the sidebar writes and
   * the one a test resolves the route by. The rest are addresses somebody already has: a bookmark,
   * a link written before the shell, an attention row from the control plane. A kept address costs
   * one string here; losing it costs somebody a working link.
   *
   * `:name` captures a segment. Matched longest-literal-first, so `/apis/new` is the wizard and not
   * an API whose id is "new".
   */
  patterns: string[];
  title: string;
  /** One line for the navigation guide describing what this screen is for and to whom. */
  purpose: string;
  /**
   * `application` screens hang off the selected application and the sidebar writes them as
   * `/:applicationId/…`, because an API, a product and a subscription each belong to exactly one.
   * `global` screens are the same whoever is reading. Both shapes also resolve without the prefix.
   */
  scope: "application" | "global";
  /** Exactly one environment selector per scoped screen, hosted in the shell or workspace. */
  environmentScoped?: boolean;
  /** The sidebar entry. Absent for a screen you arrive at rather than navigate to. */
  nav?: { group: NavGroup; label: string; icon: keyof typeof import("../portal/icons") };
  /**
   * The list a detail screen was opened from, by route id. The page head writes it as the trail
   * above the title — one link back, in place of an eyebrow that repeated the application name the
   * picker and the breadcrumb were already showing.
   */
  parent?: string;
  /**
   * The sidebar offers this only to an administrator. It gates the *link*, not the screen: the
   * shell hides authority it cannot exercise, and the control plane refuses what it must on every
   * request. A screen that is open to everybody with an admin-only panel inside it says so itself.
   */
  adminOnly?: boolean;
  /**
   * A screen written before the branded shell, which brings no table styling of its own. The shell
   * wraps it in `.native-legacy` (see `portal.css`) so its tables, buttons and banners inherit the
   * estate's. Not a to-do list: some of these screens are simply plain, and plain is correct.
   */
  plainChrome?: boolean;
}

export const ROUTES: RouteDef[] = [
  // ------------------------------------------------------------------ the selected application
  {
    id: "dashboard",
    environmentScoped: true,
    // `/` is the address the browser opens on and the one the logo returns to. It resolves to the
    // selected application's dashboard rather than to an estate-wide home, because every question
    // this portal answers is asked about one application at a time.
    patterns: ["/dashboard", "/"],
    title: "Dashboard",
    purpose: "What needs your attention in this application, and what you can do next.",
    scope: "application",
    nav: { group: "Overview", label: "Dashboard", icon: "Dashboard" },
  },
  {
    id: "apis",
    // Environment-scoped because each row's health is the shell's environment's (workspace-api-catalog).
    environmentScoped: true,
    patterns: ["/apis"],
    title: "APIs",
    purpose:
      "The REST and SOAP APIs this application publishes or subscribes to, and where each version is live.",
    scope: "application",
    nav: { group: "API", label: "APIs", icon: "Api" },
  },
  {
    id: "mcp",
    environmentScoped: true,
    patterns: ["/mcp"],
    title: "MCP Servers",
    purpose:
      "The MCP servers this application publishes or subscribes to, and the tools each one offers.",
    scope: "application",
    nav: { group: "API", label: "MCP Servers", icon: "Link" },
  },
  {
    id: "a2a",
    environmentScoped: true,
    patterns: ["/a2a"],
    title: "A2A Agents",
    purpose:
      "The A2A agents this application publishes or subscribes to, and the skills each one advertises.",
    scope: "application",
    nav: { group: "API", label: "A2A Agents", icon: "Bot" },
  },
  {
    id: "api",
    environmentScoped: true,
    /**
     * One workspace, four addresses. `apis`, `mcp` and `a2a` are three listings of the same objects
     * and each writes the row it opens under its own section, so the sidebar highlights the list
     * the reader came from. The fourth carries a tab, because the control plane's attention rows
     * link straight to the panel that fixes the problem (`/apis/:id/policy`, `/apis/:id/routing`).
     * That segment used to be parsed off and thrown away, so every one of those rows landed on
     * Definition instead.
     *
     * `/discover/:id` is deliberately **not** here. The catalog opens somebody else's API as the
     * read-only listing at `/catalog/:resourceId` rather than as the publisher's editor, so an
     * address under the catalogue that answered with the editor would contradict the screen.
     */
    patterns: [
      "/apis/:resourceId",
      "/apis/:resourceId/:tab",
      "/mcp/:resourceId",
      "/mcp/:resourceId/:tab",
      "/a2a/:resourceId",
      "/a2a/:resourceId/:tab",
    ],
    // What the head says until the resource has named itself, and for good if it cannot be read.
    // Not "API": the same workspace holds MCP servers and A2A agents.
    title: "Resource",
    parent: "apis",
    purpose: "The resource’s definition, releases and settings in each environment.",
    scope: "application",
  },
  {
    id: "publish",
    // `/apis/new` is what "Publish an API" on How this works has always linked to.
    patterns: ["/publish", "/apis/new"],
    title: "Publish an API",
    parent: "apis",
    purpose: "Import a definition, say where it is routed and what it forwards to, then release it.",
    scope: "application",
  },
  {
    id: "products",
    patterns: ["/products"],
    title: "Products",
    purpose: "The bundles consumers subscribe to, and who has subscribed to them.",
    scope: "application",
    nav: { group: "API", label: "Products", icon: "Tag" },
    plainChrome: true,
  },
  {
    id: "subscriptions",
    environmentScoped: true,
    patterns: ["/subscriptions"],
    title: "Subscriptions",
    purpose: "The products this application subscribes to, in each environment, and their keys.",
    scope: "application",
    nav: { group: "API", label: "Subscriptions", icon: "Key" },
  },
  {
    id: "subscription",
    patterns: ["/subscriptions/:subscriptionId", "/products/subscriptions/:subscriptionId"],
    title: "Subscription",
    parent: "subscriptions",
    purpose:
      "This application's access to one product: its keys, what it may call, and what it has spent.",
    scope: "application",
    plainChrome: true,
  },
  {
    id: "approvals",
    // Not environment-scoped: a request waiting in PROD was invisible to a publisher whose switcher
    // happened to be on DEV, and a queue that hides part of itself is not a queue. Every request is
    // listed with its environment instead.
    patterns: ["/approvals"],
    title: "Approvals",
    purpose: "Pending and decided requests for products and Kafka topics this application publishes.",
    scope: "application",
    nav: { group: "API", label: "Approvals", icon: "Check" },
  },
  {
    id: "kafka",
    // Not environment-scoped: each row says which stages its topic is in, the way the API list does,
    // and a list filtered by the switcher hid a PROD topic from anybody looking at DEV.
    patterns: ["/kafka"],
    title: "Kafka Topics",
    purpose: "The topics this application publishes or consumes, and where each version is.",
    scope: "application",
    nav: { group: "Kafka", label: "Kafka Topics", icon: "Kafka" },
  },
  {
    id: "kafka-create",
    patterns: ["/kafka/new"],
    title: "Create Kafka Topic",
    parent: "kafka",
    purpose: "Give the topic its schema, name it by the convention and size it, then create it in TEST.",
    scope: "application",
  },
  {
    id: "kafka-topic",
    environmentScoped: true,
    // By name, not by row id: a topic is one row per stage under one name, and the switcher chooses
    // the stage. The tab is in the address so a link can land on the subscriptions or the playground.
    patterns: ["/kafka/:topic", "/kafka/:topic/:tab"],
    title: "Kafka Topic",
    parent: "kafka",
    purpose: "One topic in one stage: its schema and size, who may read and write it, and a playground to try it.",
    scope: "application",
  },
  {
    id: "kafka-proxy",
    environmentScoped: true,
    patterns: ["/kafka-proxy"],
    title: "Kafka REST Proxy",
    purpose: "Producing to this application's topics over HTTP, through an API generated from each topic's schema.",
    scope: "application",
    nav: { group: "Kafka", label: "Kafka REST Proxy", icon: "Globe" },
  },
  {
    id: "kafka-proxy-edit",
    environmentScoped: true,
    // A proxy's own page, as the predecessor portal has it (kafka-rest-proxy, "The proxy's own
    // page"): the API workspace in its proxy mode, under the Kafka REST Proxy list. The generic
    // `/apis/:id` address of a proxy is replaced by this one when it opens.
    patterns: ["/kafka-proxy/:resourceId", "/kafka-proxy/:resourceId/:tab"],
    title: "Kafka HTTP Proxy",
    parent: "kafka-proxy",
    purpose: "One topic's HTTP proxy in one stage: the topic it produces to, its gateways, its policies and who subscribes.",
    scope: "application",
  },
  {
    id: "credentials",
    environmentScoped: true,
    // `/certificates` was its own screen until certificates joined the rest of what an application
    // holds. Kept as an address rather than redirected: a link in a ticket or a wiki page should
    // land on the screen that now answers the question, not on "page not found".
    patterns: ["/credentials", "/certificates"],
    title: "Credentials",
    purpose:
      "The usernames, keys, secrets and client certificates this application's APIs use, held encrypted and never shown again.",
    scope: "application",
    nav: { group: "API", label: "Credentials", icon: "Lock" },
  },
  {
    id: "mail",
    // The bell's headlines are a summary; this is the message. Navigable in its own right because
    // "what was that mail about" is a question people arrive with, not one they only ever reach by
    // opening a popover first.
    patterns: ["/mail"],
    title: "Mail",
    purpose: "Recent messages about this application and their delivery status.",
    scope: "application",
    nav: { group: "Overview", label: "Mail", icon: "Mail" },
  },
  {
    id: "activity",
    patterns: ["/activity"],
    title: "Activity",
    purpose: "Changes this application has made, and how far each one has reached the gateways.",
    scope: "application",
    nav: { group: "Overview", label: "Activity", icon: "Clock" },
  },

  // ------------------------------------------------------------------ the same for everybody
  {
    id: "catalog",
    /**
     * There were two catalogues. The shell drew its own cross-application list at `/discover` by
     * filtering `/api/resources` in the browser, while this one asks `/api/catalog` — which is
     * where the ranking, the facet counts, the Kafka topics and the honest `truncated` flag live.
     * Two screens under one title, and only one of them implemented what the spec says a catalogue
     * does. `/discover` is a bookmark now, and it costs one string here to keep it working.
     */
    patterns: ["/catalog", "/discover"],
    title: "Catalog",
    purpose:
      "Every resource you are allowed to see, what it does, and how to start calling it.",
    scope: "global",
    nav: { group: "Global", label: "Catalog", icon: "Search" },
    plainChrome: true,
  },
  {
    id: "listing",
    patterns: ["/catalog/:resourceId"],
    title: "Resource",
    parent: "catalog",
    purpose: "What this resource does, how to subscribe, and how to call it.",
    scope: "global",
    plainChrome: true,
  },
  {
    id: "subscribe",
    patterns: ["/catalog/:resourceId/subscribe"],
    title: "Subscribe",
    parent: "catalog",
    purpose: "Choose an environment and request access for the selected application.",
    scope: "global",
    plainChrome: true,
  },
  {
    id: "fleet",
    // `/health` is what the shell linked before the route table named this screen `/fleet`, and
    // `/fleet?environment=…` is what every attention row about an instance still writes.
    // `/fixme` was FixMe's own screen. FixMe diagnoses a deployment and repairs it, which is an
    // answer to "is this environment healthy" — so it is a section of this screen now, and its old
    // address lands here.
    patterns: ["/fleet", "/health", "/fixme"],
    title: "Health Status",
    purpose:
      "Whether each environment's gateways are serving what was published, and a diagnose-and-repair run when one is not.",
    scope: "global",
    // Open to everybody, link and screen. Which environment is healthy decides whether a publisher
    // promotes this afternoon, and a link only administrators were offered made everybody else ask
    // in chat. The replica-level convergence detail inside it is still an administrator's.
    nav: { group: "Global", label: "Health Status", icon: "Activity" },
    plainChrome: true,
  },
  {
    id: "usage",
    patterns: ["/usage"],
    title: "Usage",
    purpose: "See when APIs and subscriptions were last used and restore suspended access.",
    scope: "global",
    nav: { group: "Global", label: "Usage", icon: "Usage" },
    plainChrome: true,
  },
  {
    id: "how",
    patterns: ["/how"],
    title: "How this works",
    purpose: "The workflows available here, the two-tier model behind them, and every term defined.",
    scope: "global",
    nav: { group: "Global", label: "How this works", icon: "Book" },
    plainChrome: true,
  },
  {
    id: "account",
    patterns: ["/account"],
    title: "Your account",
    purpose: "How you sign in, which applications you are in, and where else you are signed in.",
    scope: "global",
    // Not in the sidebar: the signed-in name at the foot of it is the link, which is where every
    // other product puts it, and a sidebar entry above that name was the same link twice.
    plainChrome: true,
  },

  // ------------------------------------------------------------------ running the estate
  {
    id: "integrations",
    // Not "Integrations", which reads as a development slug for the thing this portal *is*. This is
    // the console for the systems around it — Kafka, SkoNET, email, the directory, FixMe, LeanIX and
    // log search — and it is an administrator's: a member meets each of them where it matters
    // (approvals, mail, Health Status), not as a list of transports.
    patterns: ["/integrations"],
    title: "External systems",
    purpose: "The systems around this portal, whether each is real or simulated, and what each was last asked.",
    scope: "global",
    nav: { group: "Administration", label: "External systems", icon: "Plug" },
    adminOnly: true,
    plainChrome: true,
  },
  {
    id: "gateways",
    patterns: ["/gateways"],
    title: "Gateways",
    purpose:
      "Add a gateway, publish the hostname consumers call it on, and mint or revoke the replicas behind it.",
    scope: "global",
    nav: { group: "Administration", label: "Gateways", icon: "Server" },
    adminOnly: true,
    plainChrome: true,
  },
  {
    // One gateway's own page. Reached from the Gateways list, a Health Status section or a gateway
    // name on Gateway settings, so it has no sidebar entry of its own. Not `adminOnly`: that flag
    // gates a sidebar link and requires an Administration entry; the screen itself answers a member
    // with the open screen that answers their question (screens.tsx, AdministratorsOnly).
    id: "gateway",
    patterns: ["/gateways/:environment/:gateway"],
    title: "Gateway",
    parent: "gateways",
    purpose:
      "One gateway: where it answers, its replicas, the settings in force for it and where each comes from, and its uptime.",
    scope: "global",
    plainChrome: true,
  },
  {
    id: "gateway-settings",
    patterns: ["/gateway-settings"],
    title: "Gateway settings",
    purpose:
      "The ceilings, caches and counters every gateway enforces — set once for the fleet, an environment or one gateway.",
    scope: "global",
    nav: { group: "Administration", label: "Gateway settings", icon: "Settings" },
    adminOnly: true,
    plainChrome: true,
  },
  {
    id: "applications",
    patterns: ["/applications"],
    title: "Applications",
    purpose: "Who owns what. Every API, product and subscription belongs to exactly one application.",
    scope: "global",
    nav: { group: "Administration", label: "Applications", icon: "Apps" },
    adminOnly: true,
    plainChrome: true,
  },
  {
    id: "application",
    patterns: ["/applications/:applicationId"],
    title: "Application",
    parent: "applications",
    purpose: "One application: who is in it, how they got there, and what it owns.",
    scope: "global",
    plainChrome: true,
  },
  {
    id: "users",
    patterns: ["/users"],
    title: "People",
    purpose: "Everybody this portal knows, how they sign in, and what each of them can do.",
    scope: "global",
    nav: { group: "Administration", label: "People", icon: "Users" },
    adminOnly: true,
    plainChrome: true,
  },
  {
    id: "user",
    patterns: ["/users/:userId"],
    // "Person", not "Account": "Your account" is the reader's own screen, and two screens called
    // Account read as one.
    title: "Person",
    parent: "users",
    purpose: "One account: how they sign in, which applications they are in, and where they are signed in.",
    scope: "global",
    plainChrome: true,
  },
  {
    id: "telemetry",
    environmentScoped: true,
    patterns: ["/telemetry"],
    title: "Telemetry",
    purpose: "Calls per minute across the estate: served, refused by the gateway, and failed upstream.",
    scope: "global",
    nav: { group: "Administration", label: "Telemetry", icon: "Chart" },
    adminOnly: true,
    plainChrome: true,
  },
  {
    id: "global-policy",
    environmentScoped: true,
    patterns: ["/policy"],
    title: "Global policy",
    purpose: "Rules that apply to every resource in an environment, in order, and the ones excused from them.",
    scope: "global",
    nav: { group: "Administration", label: "Global policy", icon: "Shield" },
    adminOnly: true,
    plainChrome: true,
  },
  {
    id: "trust",
    environmentScoped: true,
    patterns: ["/trust"],
    title: "Trust",
    purpose:
      "The certificate authorities each environment's gateways trust, the identities they present, and every exception that is still open.",
    scope: "global",
    nav: { group: "Administration", label: "Trust", icon: "Cert" },
    adminOnly: true,
    plainChrome: true,
  },
  {
    id: "audit",
    patterns: ["/audit"],
    title: "Audit",
    purpose: "Who changed what, when, and what happened as a result.",
    scope: "global",
    nav: { group: "Administration", label: "Audit", icon: "Eye" },
    adminOnly: true,
    plainChrome: true,
  },
];

export const NOT_FOUND: RouteDef = {
  id: "not-found",
  patterns: ["/404"],
  title: "Not found",
  purpose: "That address does not match anything in the portal.",
  scope: "global",
  plainChrome: true,
};

export interface Match {
  route: RouteDef;
  params: Record<string, string>;
  /** The application the address named, when it named one the reader is allowed to open. */
  applicationId: string | null;
  /** Canonical sidebar section, including for aliases. Unmatched addresses have none. */
  section: string;
}

/** `[pattern, route]`, longest literal prefix first, so `/apis/new` beats `/apis/:resourceId`. */
const ORDERED: Array<[string[], RouteDef]> = ROUTES.flatMap((route) =>
  route.patterns.map((pattern) => [split(pattern), route] as [string[], RouteDef]),
).sort(([a], [b]) => literalScore(b) - literalScore(a));

function literalScore(segments: string[]): number {
  return segments.reduce((score, segment) => score + (segment.startsWith(":") ? 1 : 10), 0);
}

function split(path: string): string[] {
  return path.split(/[?#]/, 1)[0]!.split("/").filter(Boolean);
}

/**
 * Which screen an address is asking for.
 *
 * Two shapes reach here and both are legitimate. `/:applicationId/apis/:resourceId` is what the
 * sidebar writes. `/apis/:resourceId` is what everything written before the shell became
 * application-scoped writes — an attention row, the "Used by" link on a certificate, a colleague's
 * bookmark. The application prefix is stripped when the first segment names one, and what is left
 * is matched the same way either way, so neither shape can quietly resolve to a different screen
 * than the other.
 */
export function matchRoute(path: string, applications: ReadonlyArray<{ id: string }> = []): Match {
  const parts = split(path);
  const named = applications.find((application) => application.id === parts[0]) ?? null;
  const rest = named ? parts.slice(1) : parts;

  for (const [pattern, route] of ORDERED) {
    if (pattern.length !== rest.length) continue;
    const params: Record<string, string> = {};
    let ok = true;
    for (let i = 0; i < pattern.length; i++) {
      const expected = pattern[i]!;
      const actual = rest[i]!;
      if (expected.startsWith(":")) {
        try {
          params[expected.slice(1)] = decodeURIComponent(actual);
        } catch {
          // A truncated percent escape is a broken bookmark. Keep the recovery screen usable.
          ok = false;
          break;
        }
      } else if (expected !== actual) {
        ok = false;
        break;
      }
    }
    if (ok) {
      const section = route.id === "publish"
        ? resourceSection(new URLSearchParams(path.split("#")[0]!.split("?")[1]).get("kind"))
        : route.nav ? split(route.patterns[0]!)[0]! : rest[0] ?? "dashboard";
      return { route, params, applicationId: named?.id ?? null, section };
    }
  }
  return { route: NOT_FOUND, params: {}, applicationId: named?.id ?? null, section: "" };
}

/** The platform publishes a shared API but has no entry in the application picker. */
export function canOpenApplication(
  session: { applications: readonly { id: string }[]; user: { isAdmin: boolean; applications: readonly string[] } },
  id: string,
): boolean {
  return session.applications.some((app) => app.id === id) &&
    (session.user.isAdmin || session.user.applications.includes(id));
}

/** An explicit attention link takes precedence over the current stage, only on scoped pages. */
export function addressEnvironment(
  path: string, route: RouteDef, chain: readonly string[], kafkaChain: readonly string[],
): string | null {
  if (!route.environmentScoped) return null;
  const asked = new URLSearchParams(path.split("#")[0]!.split("?")[1]).get("environment");
  return asked && (onKafkaStages(route) ? kafkaChain : chain).includes(asked) ? asked : null;
}

/** The canonical address of a screen — the first pattern, which is the one the sidebar writes. */
export function addressOf(route: RouteDef, applicationId?: string | null): string {
  const canonical = route.patterns[0]!;
  return route.scope === "application" && applicationId
    ? `/${applicationId}${canonical === "/" ? "/dashboard" : canonical}`
    : canonical;
}

/**
 * The listing a resource of this kind is opened under, and what it is called. Both live in
 * `shared/` because the control plane writes links and sentences about resources too.
 *
 * The section was written out inline wherever somebody remembered it — the wizard after
 * publishing, the catalogue's chevrons — and as a bare `/apis/${id}` everywhere else, so an A2A
 * agent opened from its product landed under APIs: the APIs entry lit, the trail back to APIs.
 * `hygiene.test.ts` now fails on a workspace address written anywhere but here.
 */
export { aResourceNoun, resourceNoun, resourceSection };

/**
 * Whether a screen's environments are Kafka's (TEST and PROD) rather than the API chain's.
 *
 * Every screen under the sidebar's Kafka group, decided from that group rather than from a list of
 * route ids: the shell's list named the topic and the proxy list and forgot a proxy's own page, so
 * that page offered DEV — which Kafka does not have — and greyed nothing (ui-review, Kafka proxy).
 */
export function onKafkaStages(route: RouteDef): boolean {
  const group = (candidate: RouteDef | undefined): NavGroup | undefined =>
    candidate?.nav?.group ?? (candidate?.parent ? group(ROUTES.find((r) => r.id === candidate.parent)) : undefined);
  return route.environmentScoped === true && group(route) === "Kafka";
}

/**
 * The publishing wizard, opened on the kind it should publish. The workspace's "Publish an API →"
 * opened it on REST from an MCP server's page; the shell's head button already passed `?kind=`.
 */
export function publishAddress(applicationId: string, kind?: string | null): string {
  const section = resourceSection(kind);
  return `/${applicationId}/publish${section === "apis" ? "" : `?kind=${section}`}`;
}

/** The publisher returns to the product that contains the subscriber. */
export function publisherSubscriptionAddress(application: string, subscription: string): string {
  return `/${encodeURIComponent(application)}/products/subscriptions/${encodeURIComponent(subscription)}`;
}

/** The workspace address of one resource, under its kind's listing and, given one, its owner. */
export function resourceAddress(
  resource: { id: string; kind?: string | null; kafkaTopic?: string | null },
  applicationId?: string | null,
): string {
  const section = resource.kafkaTopic ? "kafka-proxy" : resourceSection(resource.kind);
  const path = `/${section}/${encodeURIComponent(resource.id)}`;
  return applicationId ? `/${applicationId}${path}` : path;
}

/**
 * The same workspace address under the listing the resource's kind belongs to, or `null` when it
 * already is. For the links that cannot know the kind — an attention row, a Trust or Telemetry row,
 * an old bookmark — the workspace corrects the address once it has read the resource, the way it
 * already does for a missing application prefix and a Kafka proxy.
 */
export function workspaceAddress(path: string, id: string, kind: string): string | null {
  const parts = path.split("/");
  const want = resourceSection(kind);
  // `/<section>/<id>…` or `/<application>/<section>/<id>…`: the leading "" is parts[0].
  for (const at of [1, 2]) {
    const section = parts[at];
    if ((section === "apis" || section === "mcp" || section === "a2a" || section === "kafka-proxy") && decodeURIComponent(parts[at + 1] ?? "") === id) {
      if (section === want) return null;
      parts[at] = want;
      return parts.join("/");
    }
  }
  return null;
}

/**
 * Where the application picker lands you, so that switching applications while comparing two of
 * them does not throw the reader back to a dashboard every time.
 *
 *  - a list that belongs to an application — APIs, Products, Mail — is the same list under the new
 *    one, so it stays open;
 *  - a screen that is the same for everybody — Trust, the catalog, your account — is not about the
 *    application at all, so the address does not move;
 *  - one *object* — an API's workspace, one subscription — belongs to the application that was
 *    selected, and there is nothing to carry across, so the new application's dashboard is the
 *    honest answer rather than an id that will not resolve.
 */
export function switchApplication(route: RouteDef, path: string, next: string): string {
  if (route.scope !== "application") return path;
  return route.patterns[0]!.includes("/:") ? `/${next}/dashboard` : addressOf(route, next);
}

/**
 * The list a detail screen was opened from, and its address — the page head's one-link trail.
 *
 * The workspace declares `apis` but is reached from three lists, and the trail goes back to the one
 * the reader came from, the same rule the sidebar's highlight follows.
 */
export function parentOf(
  match: Match,
  applicationId: string | null,
): { route: RouteDef; address: string } | null {
  if (!match.route.parent) return null;
  const listed = ROUTES.find(
    (route) => route.nav && route.patterns[0] === `/${match.section}` && route.scope === match.route.scope,
  );
  const parent =
    listed && ["api", "publish", "subscription"].includes(match.route.id)
      ? listed
      : ROUTES.find((route) => route.id === match.route.parent);
  if (!parent) return null;
  return { route: parent, address: addressOf(parent, applicationId) };
}

/** The screens a caller of this authority may be offered a link to. */
export function navigable(isAdmin: boolean): RouteDef[] {
  return ROUTES.filter((route) => route.nav && (!route.adminOnly || isAdmin));
}

/**
 * The sidebar, as data: the groups in order, each with the routes it holds. The shell draws this
 * and adds nothing to it, so a screen leaves the navigation by losing its `nav` and in no other
 * way — there is no second list to forget.
 */
export function navigation(isAdmin: boolean): Array<{ title: string | null; routes: RouteDef[] }> {
  return NAV_GROUPS.map(({ group, title }) => ({
    title,
    routes: navigable(isAdmin).filter((route) => route.nav!.group === group),
  })).filter((entry) => entry.routes.length > 0);
}
