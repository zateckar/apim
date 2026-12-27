import { readLocal, savePreference } from "../lib/storage";
import { Fragment, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { Session } from "../App";
import { ApiError, api, signOut, type OperationView } from "../api";
import {
  type EnvironmentSlot,
  EnvironmentSlotProvider,
  LeaveDialog,
  Link,
  Notice,
  PageActionsProvider,
  ApplicationNameProvider,
  RosterAccessProvider,
  replaceAddress,
  PageTitleProvider,
  Segmented,
  envLabel,
  go,
  useAction,
  useAsync,
  useTicker,
  whenLeaving,
} from "../components";
import { addressEnvironment, addressOf, canOpenApplication, matchRoute, navigation, onKafkaStages, parentOf, publishAddress, switchApplication, type RouteDef } from "../lib/routes";
import { screenFor } from "../screens";
import * as I from "./icons";
import { NotificationsBell } from "./notifications";
import { ApplicationPicker } from "./components/ApplicationPicker";
import { ChangeLog } from "./components/ChangeLog";
import { portalVersion } from "../lib/changelog";
import { define } from "../lib/glossary";

/**
 * The frame around every screen, and nothing else.
 *
 * The shell used to route as well as draw: its own path parser, its own map of titles, its own list
 * of sidebar entries and a ternary ladder choosing the component. All four have moved into
 * `lib/routes.ts` and `screens.tsx`, because four lists that had to agree is four lists that could
 * disagree — and did. What is left here is the chrome: which application, which environment, what
 * is in flight, what changed since you were last here, and where the one screen goes.
 */
/**
 * Why a stage on the switcher is greyed, by what is on screen. A topic is staged and a resource
 * promoted; a topic's HTTP proxy is neither — each stage's is created on that stage's topic — and
 * it was told to "promote it there from the stage before" (ui-review, Kafka proxy).
 */
export function stageAbsentReason(routeId: string, environment: string): string {
  const stage = envLabel(environment);
  if (routeId === "kafka-topic") return `Not in ${stage} yet — stage it there from the stage before.`;
  if (routeId === "kafka-proxy-edit") return `Not in ${stage} — create it on the topic's ${stage} stage.`;
  return `Not in ${stage} yet — promote it there from the stage before.`;
}

/** The routes whose screen draws the application's changes, so a failed read of them is theirs to say. */
const SHOWS_CHANGES = new Set(["dashboard", "activity", "api", "kafka-proxy-edit"]);

export function Portal({ session: s, path }: { session: Session; path: string }) {
  const match = matchRoute(path, s.applications);
  const { route, section, applicationId: named } = match;

  // An address may name an application the reader is not in. The picker's selection stands in then,
  // rather than the screen rendering somebody else's estate — the control plane would refuse it
  // anyway, and a 403 is a worse answer than the application you were already looking at.
  const authorized = named !== null && canOpenApplication(s, named);
  const applicationId = authorized ? named : s.application;
  // Resolve before any panel asks for data. A manual switch also updates a stage-specific bookmark.
  const requested = addressEnvironment(path, route, s.meta.chain, s.meta.kafkaChain);
  const effective: Session = {
    ...s,
    application: applicationId,
    environment: requested ?? s.environment,
    setEnvironment(next) {
      if (requested && requested !== next) {
        const url = new URL(location.href);
        url.searchParams.set("environment", next);
        replaceAddress(url.pathname + url.search + url.hash);
      }
      s.setEnvironment(next);
    },
  };
  useEffect(() => {
    if (requested && requested !== s.environment) s.setEnvironment(requested);
  }, [requested]);

  // pushState does not perform native fragment scrolling. The guide is mounted by this point.
  useEffect(() => {
    const target = document.getElementById(location.hash.slice(1));
    if (target) {
      target.focus({ preventScroll: true });
      target.scrollIntoView({ block: "center" });
    }
  }, [path]);

  useEffect(() => {
    if (authorized && named !== s.application) {
      s.setApplication(named!);
      savePreference("portal-application", named!);
    }
  }, [named]);

  // The one clock, and what decides how fast it runs. A change still reaching the gateways is worth
  // watching every few seconds; an estate with nothing in flight is not, and the shell's tick is the
  // dependency almost every screen's query hangs off (see `useTicker`).
  const [converging, setConverging] = useState(false);
  const tick = useTicker(converging);
  const operations = useAsync(
    () =>
      api.get<{ items: OperationView[] }>(
        `/api/operations?applicationId=${encodeURIComponent(applicationId)}`,
      ),
    [applicationId, tick],
    applicationId,
  );
  /**
   * Which environments the resource on screen is actually in.
   *
   * The switcher is the shell's, so the shell asks — one read keyed by the resource, not by the
   * environment, so switching stage does not re-shape the control doing the switching. `tick`
   * refreshes it, which is how a stage a promotion has just reached becomes selectable without a
   * reload. Every other screen answers `null`, and `null` means "offer the whole chain".
   */
  // A topic's HTTP proxy is a resource too, so its page asks the same question its workspace does.
  const resourceId =
    route.id === "api" || route.id === "kafka-proxy-edit" ? (match.params.resourceId ?? null) : null;
  // A topic is one row per stage under one name, so the stages it is in are the rows that exist
  // (kafka-workspace, "A topic is staged along the chain") — the same question, asked of the topic list.
  const topicName = route.id === "kafka-topic" ? (match.params.topic ?? null) : null;
  const kafkaScreen = onKafkaStages(route);
  const reachScope = resourceId ? `api:${resourceId}` : topicName ? `kafka:${topicName}` : "";
  const reach = useAsync(
    () =>
      resourceId
        ? api.get<{ environments: string[] }>(
            `/api/resources/${encodeURIComponent(resourceId)}/environments`,
          )
        : topicName
          ? api
              .get<{ items: Array<{ environment: string; state: string }> }>(
                `/api/kafka/topics?name=${encodeURIComponent(topicName)}`,
              )
              .then((r) => ({ environments: r.items.filter((t) => t.state !== "deleted").map((t) => t.environment) }))
          : Promise.resolve(null),
    [reachScope, tick],
    reachScope,
  );
  // A published proxy mounts a host beside Refresh. Keep one selector and one change path
  // even when the editor unloads or the selected stage has no publication.
  const [environmentSlot, setEnvironmentSlot] = useState<EnvironmentSlot | null>(null);
  // Not an earlier answer after a failed read: the hint under the title says every stage is offered then.
  const reachable = (reach.error ? null : reach.data?.environments) ?? environmentSlot?.stages ?? null;
  // A topic's proxy hosts the selector and is an API, but it is only ever in the Kafka stages.
  const chain = kafkaScreen || environmentSlot ? s.meta.kafkaChain : s.meta.chain;
  const selector = route.environmentScoped && (
    <Segmented
      label="Environment"
      value={effective.environment}
      chevrons={!!environmentSlot}
      onChange={(next) => {
        if (next !== effective.environment) whenLeaving(() => effective.setEnvironment(next));
      }}
      options={chain.map((environment) => {
        // The current stage stays operable. While availability is unknown, offer the chain.
        const absent = reachable !== null && environment !== effective.environment && !reachable.includes(environment);
        return {
          value: environment,
          label: envLabel(environment),
          disabled: absent,
          reason: absent ? stageAbsentReason(route.id, environment) : undefined,
        };
      })}
    />
  );
  // Where a detail screen's own controls go (see `PageActions`).
  const [actionsSlot, setActionsSlot] = useState<HTMLElement | null>(null);
  const [theme, setTheme] = useState(() => readLocal("portal-theme") ?? "light");
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    savePreference("portal-theme", theme);
  }, [theme]);
  const [navOpen, setNavOpen] = useState(false);
  const [changes, setChanges] = useState(false);
  const menuButton = useRef<HTMLButtonElement>(null);
  const sidebar = useRef<HTMLElement>(null);
  // The object a detail screen is about, once it has loaded it (see `usePageTitle`).
  const [objectTitle, setObjectTitle] = useState<string | null>(null);
  const title = objectTitle ?? route.title;
  const parent = parentOf(match, applicationId);
  // A topic tab is a navigation within the same object. Preserve the focused tab and its data.
  const screenKey = topicName ? `topic:${topicName}` : path.split("#")[0];
  useEffect(() => {
    document.title = `${title} · Integration Portal`;
  }, [title]);
  useEffect(() => setNavOpen(false), [path]);
  // The menu scrolls inside the sidebar, so on an ordinary laptop the entry for the page on screen
  // could be half under its lower edge, or below it (review 2026-12-23, Low). Only the menu moves.
  useEffect(() => {
    const here = sidebar.current?.querySelector<HTMLElement>('nav [aria-current="page"]');
    const menu = here?.closest("nav");
    if (!here || !menu) return;
    const entry = here.getBoundingClientRect(), box = menu.getBoundingClientRect(), room = 48;
    if (entry.bottom > box.bottom - room) menu.scrollTop += entry.bottom - box.bottom + room;
    else if (entry.top < box.top) menu.scrollTop -= box.top - entry.top + room;
  }, [path]);
  useEffect(() => {
    if (!navOpen) return;
    // Rotating a phone can turn the drawer into a permanent sidebar without navigating.
    const mobile = window.matchMedia("(max-width: 700px)");
    if (!mobile.matches) { setNavOpen(false); return; }
    const onResize = () => { if (!mobile.matches) setNavOpen(false); };
    mobile.addEventListener("change", onResize);
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    sidebar.current?.querySelector<HTMLElement>("button, a")?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") { setNavOpen(false); menuButton.current?.focus(); }
      if (!mobile.matches || event.key !== "Tab") return;
      const controls = Array.from(sidebar.current?.querySelectorAll<HTMLElement>("a[href], button:not(:disabled), input") ?? []);
      const first = controls[0], last = controls.at(-1);
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
    };
    document.addEventListener("keydown", onKey);
    return () => {
      mobile.removeEventListener("change", onResize);
      document.body.style.overflow = previousOverflow;
      document.removeEventListener("keydown", onKey);
    };
  }, [navOpen]);

  const items = operations.data?.items ?? null;
  const active = items?.filter((o) => !["complete", "superseded"].includes(o.state)) ?? [];
  const activityLabel = active.length === 1 ? "1 change rolling out" : `${active.length} changes rolling out`;
  useEffect(() => setConverging(active.length > 0), [active.length]);
  const signout = useAction();

  /** A sidebar entry. Highlighted by section, so an API's workspace lights up the list it came from. */
  function navItem(entry: RouteDef) {
    const url = addressOf(entry, applicationId);
    const Icon = I[entry.nav!.icon];
    const first = entry.patterns[0]!.split("/").filter(Boolean)[0] ?? "dashboard";
    return (
      <a
        key={entry.id}
        className={`nav-item ${section === first ? "active" : ""}`}
        href={url}
        aria-current={section === first ? "page" : undefined}
        onClick={(event) => {
          if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
          event.preventDefault();
          setNavOpen(false);
          go(url);
        }}
      >
        <span className="nav-icon" aria-hidden="true"><Icon size={18} /></span>
        {entry.nav!.label}
      </a>
    );
  }

  const screen = screenFor({
    match, session: effective, operations: items, operationsLoading: operations.loading && !operations.data,
    reloadOperations: operations.reload, tick,
  });
  return (
    <div className={`native-portal ${navOpen ? "nav-open" : ""}`}>
      <a className="skip-link" href="#main-content">Skip to content</a>
      {navOpen && <button className="nav-backdrop" aria-label="Close navigation" onClick={() => { setNavOpen(false); menuButton.current?.focus(); }} />}
      <aside className="sidebar" id="portal-navigation" ref={sidebar}>
        <div className="brand">
          {/* The predecessor's mark, from `ui/public`, which `.sidebar .brand .logo` is drawn for:
              the round 32px PNG on the brand band (brand.css). */}
          <img className="logo" src="/SkodaLogo.png" alt="" aria-hidden="true" />
          <div className="name">Integration Portal</div>
        </div>
        <ApplicationPicker
          applications={s.applications.filter(
            (a) => s.user.isAdmin || s.user.applications.includes(a.id),
          )}
          value={applicationId}
          onChange={(next) =>
            whenLeaving(() => {
              s.setApplication(next);
              savePreference("portal-application", next);
              go(switchApplication(route, path, next));
            })
          }
        />
        <nav aria-label="Application navigation">
          {navigation(s.user.isAdmin).map((group, index) => (
            <div className="nav-section" key={group.title ?? `group-${index}`}>
              {group.title && <div className="nav-group-title">{group.title}</div>}
              {group.routes.map(navItem)}
            </div>
          ))}
        </nav>
        <div className="user">
          {/* The name is the way to your account, as it is in every other product; the sidebar
              entry that used to sit above it was the same link twice. "Member", not "Developer":
              membership of an application is what the authorization rule actually turns on. */}
          {/* The predecessor's three lines — name, the directory's username with the ADMIN marker,
              and the email — so a person on a shared screen can see which account is signed in. */}
          <Link to="/account" className="info" ariaLabel={`Your account — ${s.user.name}`}>
            <span className="n" title={s.user.name}>{s.user.name}</span>
            <span className="u" title={s.user.username ?? s.user.id}>
              {s.user.username ?? s.user.id}
              {s.user.isAdmin ? <span className="user-admin">ADMIN</span> : <span className="sr-only"> · Member</span>}
            </span>
            {s.user.email && <span className="e" title={s.user.email}>{s.user.email}</span>}
          </Link>
          <button
            className="btn logout"
            disabled={signout.busy}
            onClick={() =>
              void signout.run(async () => {
                const r = await signOut();
                if (r.endSessionUrl) location.href = r.endSessionUrl;
                else s.reload();
              })
            }
          >
            <I.Logout size={14} /> <span>Log out</span>
          </button>
        </div>
        <Notice kind="error">{signout.error}</Notice>
      </aside>
      <div className="native-main">
        <header className="topbar">
          <button
            className="btn sm mobile-menu"
            ref={menuButton}
            aria-label="Toggle navigation"
            aria-expanded={navOpen}
            aria-controls="portal-navigation"
            onClick={() => setNavOpen(!navOpen)}
          >
            <I.Menu />
          </button>
          {/* No breadcrumb here. It said "<application> / <title>", which the picker and the page
              head were already saying a few centimetres away — three copies of the application
              name on every screen, and a title drawn twice. The page head's trail is the one place
              that says where this screen hangs. */}
          <span className="topbar-spacer" />
          <div className="native-actions">
            {/* Keep the glossary link available even when only the short label fits. */}
            <Link
              className="chip neutral"
              to="/how#term-simulated"
              ariaLabel={`External systems simulated. ${define("simulated")!.definition}`}
            >
              <span className="topbar-full">External systems simulated</span>
              <span className="topbar-compact">Simulated</span>
            </Link>
            {/* The version is a button because it answers a question: what changed since the last
                time I was here. A chip that only states a number leaves that question unanswered
                and the answer in a file nobody using the portal can open. */}
            <button
              className="btn ghost sm topbar-version"
              aria-label={`Portal version ${portalVersion()} — what changed`}
              onClick={() => setChanges(true)}
            >
              v{portalVersion()}
            </button>
            <button
              className="btn ghost sm icon-only"
              aria-label={`Switch to ${theme === "light" ? "dark" : "light"} theme`}
              title={`Switch to ${theme === "light" ? "dark" : "light"} theme`}
              onClick={() => setTheme(theme === "light" ? "dark" : "light")}
            >
              {theme === "light" ? <I.Moon /> : <I.Sun />}
            </button>
            {/* Deployments in flight, which is a different question from "what happened that I
                have not seen" — that one is the bell's, and it counts unread rather than active.
                A link, because it goes somewhere; and absent at zero, because a permanent "0"
                beside the bell read as a second, broken notification count. */}
            {active.length > 0 && (
              <Link to={`/${applicationId}/activity`} className="btn ghost sm has-activity" ariaLabel={activityLabel}>
                <I.Activity /> <span className="topbar-full">{activityLabel}</span>
                <span className="topbar-compact">{active.length}</span>
              </Link>
            )}
            <NotificationsBell key={applicationId} applicationId={applicationId} tick={tick} />
          </div>
        </header>
        {changes && <ChangeLog close={() => setChanges(false)} />}
        <LeaveDialog />
        <main className="native-content" id="main-content" tabIndex={-1}>
          <div className="native-page-head">
            <div>
              {/* The trail: one link back to the list a detail screen was opened from. A list
                  screen has none — the sidebar already says where it is. */}
              {parent && (
                <nav className="page-trail" aria-label="Breadcrumb">
                  <Link to={parent.address}>
                    <I.ChevLeft size={14} /> {parent.route.title}
                  </Link>
                </nav>
              )}
              <h1>{title}</h1>
              {/* No purpose line. Every route still declares one, and How this works lists them;
                  under the title it was the same sentence on every object of a route, and named
                  the wrong kind on most of them (ui-review D1). */}
            </div>
            <div className="native-actions">
              {environmentSlot ? createPortal(selector, environmentSlot.element) : selector}
              <span className="page-actions-slot" ref={setActionsSlot} />{/* PageActions portal here */}
              {/* Not on the wizard itself: `/apis/new` is under the APIs section, and the button
                  linked to the page it was drawn on. Not on the dashboard either, whose quick
                  actions carry the predecessor's Publish (ui-review D6). */}
              {["apis", "mcp", "a2a"].includes(section) && route.id !== "api" && route.id !== "publish" && applicationId && (
                <Link
                  className="btn primary"
                  to={publishAddress(applicationId, section)}
                >
                  <I.Plus />
                  {/* The link already carries the section into the wizard as `?kind=`; saying
                      "Publish API" while doing so put the wrong noun on two of the three screens
                      it appears on. */}
                  {section === "mcp"
                    ? "Publish MCP server"
                    : section === "a2a"
                      ? "Publish A2A agent"
                      : "Publish API"}
                </Link>
              )}
            </div>
          </div>
          {/* Where the read of which stages this API is in failed. It degrades to the safe answer —
              every stage offered — so this is a line, not a banner. */}
          {/* Not for a resource that does not exist: the screen says that, and no stage is "offered" of it. */}
          {reach.error && !(reach.cause instanceof ApiError && reach.cause.status === 404) && !environmentSlot?.stages && (
            <p className="hint">Every stage is offered: which ones this is in could not be read — {reach.error}</p>
          )}
          {/* Only where changes are drawn. The read is the shell's, so its failure used to stand on
              Audit and Trust too, which use none of it (ui-review D19). */}
          {operations.error && SHOWS_CHANGES.has(route.id) && (
            <Notice kind="error">
              Activity unavailable. {operations.error}{" "}
              <button className="btn sm" disabled={operations.loading} onClick={operations.reload}>Retry activity</button>
            </Notice>
          )}
          {/* Screens written before this shell bring no table styling of their own; `.native-legacy`
              lends them the estate's. Which ones need it is declared in the route table. */}
          <EnvironmentSlotProvider value={setEnvironmentSlot}>
            <PageTitleProvider value={setObjectTitle}>
              <PageActionsProvider value={actionsSlot}>
                <ApplicationNameProvider value={s.applicationName}>
                  <RosterAccessProvider value={(id) => canOpenApplication(s, id)}>
                    <Fragment key={`${screenKey}:${applicationId}:${route.environmentScoped ? effective.environment : ""}`}>
                      {route.plainChrome ? <div className="native-legacy">{screen}</div> : screen}
                    </Fragment>
                  </RosterAccessProvider>
                </ApplicationNameProvider>
              </PageActionsProvider>
            </PageTitleProvider>
          </EnvironmentSlotProvider>
        </main>
      </div>
    </div>
  );
}
