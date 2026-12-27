import type { ReactNode } from "react";
import type { Session } from "./App";
import type { OperationView } from "./api";
import { EmptyState, Link, Panel, Redirect } from "./components";
import type { Match } from "./lib/routes";
import { Publish, Editor } from "./portal/apis";
import { Catalog } from "./portal/catalog";
import { Dashboard } from "./portal/dashboard";
import { Subscriptions, Approvals, KafkaProxy, Activity } from "./portal/processes";
import { KafkaCreate, KafkaTopic, KafkaTopics } from "./portal/kafka";
import { Mailbox } from "./portal/notifications";
import { AccountView } from "./views/AccountView";
import { ApplicationsView, ApplicationView } from "./views/ApplicationsView";
import { AuditView } from "./views/AuditView";
import { CredentialsView } from "./views/CredentialsView";
import { ExternalSystemsView } from "./views/ExternalSystemsView";
import { FixMePanel } from "./views/FixMePanel";
import { GatewayAdminView } from "./views/GatewayAdminView";
import { GatewayDetailView } from "./views/GatewayDetailView";
import { GatewaySettingsView } from "./views/GatewaySettingsView";
import { GatewayView } from "./views/GatewayView";
import { GlobalPolicyView } from "./views/GlobalPolicyView";
import { HealthView } from "./views/HealthView";
import { HowView } from "./views/HowView";
import { MarketListing } from "./views/MarketListing";
import { MarketView } from "./views/MarketView";
import { ProductsView } from "./views/ProductsView";
import { SubscribeWizard } from "./views/SubscribeWizard";
import { SubscriptionView } from "./views/SubscriptionView";
import { UsageView } from "./views/UsageView";
import { TelemetryView } from "./views/TelemetryView";
import { TrustView } from "./views/TrustView";
import { UsersView, UserView } from "./views/UsersView";

/**
 * Which component answers which route id — the other half of `lib/routes.ts`, and the only place a
 * screen is chosen.
 *
 * This replaced two things that had to agree and did not: a `switch` here in `App.tsx` over the
 * route table, and a ternary ladder in the shell over its own list of sections. A screen existed in
 * both, in one, or in neither, and the difference was invisible until somebody followed a link. A
 * record keyed by route id cannot drift that way — `screens.test.ts` asserts it covers the table
 * exactly, so a new route without a screen and a screen without a route both fail the build.
 *
 * Every entry is one expression. Anything longer than that belongs in the component, not here.
 */

export interface ScreenContext {
  match: Match;
  /** The session, with `application` already resolved to the one the address named. */
  session: Session;
  /** Operations for the selected application, polled once by the shell and shared. */
  operations: OperationView[] | null;
  /** True until the shell's first read of those operations has answered, so a screen can tell
   *  "nothing yet" from "not asked yet". */
  operationsLoading: boolean;
  /** Reads them again, for the screen that has just changed one. */
  reloadOperations: () => void;
  /** The shell's clock. A screen that has to re-read after somebody's action depends on it. */
  tick: number;
}

export const SCREENS: Record<string, (context: ScreenContext) => ReactNode> = {
  // ------------------------------------------------------------------ the selected application
  dashboard: ({ session, operations, operationsLoading, reloadOperations, tick }) => (
    <Dashboard session={session} operations={operations} operationsLoading={operationsLoading} reloadOperations={reloadOperations} tick={tick} />
  ),
  apis: ({ session, tick }) => <Catalog session={session} section="apis" tick={tick} />,
  mcp: ({ session, tick }) => <Catalog session={session} section="mcp" tick={tick} />,
  a2a: ({ session, tick }) => <Catalog session={session} section="a2a" tick={tick} />,
  api: ({ match, session, operations, operationsLoading, reloadOperations, tick }) => (
    <Editor
      // Remounted per API and per environment: everything on the workspace is per environment, and
      // a form that kept its state across the switch would show one environment's values under the
      // other one's heading.
      key={`${match.params.resourceId}:${session.environment}`}
      id={match.params.resourceId!}
      tab={match.params.tab}
      unprefixed={match.applicationId === null}
      session={session}
      operations={operations}
      operationsLoading={operationsLoading}
      reloadOperations={reloadOperations}
      tick={tick}
    />
  ),
  publish: ({ session }) => <Publish session={session} />,
  products: ({ session }) => <ProductsView key={session.application} session={session} />,
  subscriptions: ({ session, tick }) => <Subscriptions session={session} tick={tick} />,
  subscription: ({ match }) => <SubscriptionView subscriptionId={match.params.subscriptionId!} />,
  approvals: ({ session, tick }) => <Approvals session={session} tick={tick} />,
  kafka: ({ session, tick }) => <KafkaTopics session={session} tick={tick} />,
  "kafka-create": ({ session }) => <KafkaCreate session={session} />,
  "kafka-topic": ({ match, session, tick }) => (
    <KafkaTopic name={match.params.topic!} tab={match.params.tab} session={session} tick={tick} />
  ),
  "kafka-proxy": ({ session, tick }) => <KafkaProxy session={session} tick={tick} />,
  // The same workspace in its proxy mode, which it takes from the resource itself.
  "kafka-proxy-edit": ({ match, session, operations, operationsLoading, reloadOperations, tick }) => (
    <Editor
      unprefixed={match.applicationId === null}
      key={`${match.params.resourceId}:${session.environment}`}
      id={match.params.resourceId!}
      tab={match.params.tab}
      session={session}
      operations={operations}
      operationsLoading={operationsLoading}
      reloadOperations={reloadOperations}
      tick={tick}
    />
  ),
  credentials: ({ session }) => (
    <CredentialsView key={`${session.application}:${session.environment}`} session={session} />
  ),
  mail: ({ session, tick }) => <Mailbox session={session} tick={tick} />,
  activity: ({ operations, operationsLoading, reloadOperations }) => (
    <Activity items={operations} loading={operationsLoading} onChanged={reloadOperations} />
  ),

  // ------------------------------------------------------------------ the same for everybody
  catalog: ({ session }) => (
    <MarketView user={session.user} meta={session.meta} applications={session.applications} />
  ),
  listing: ({ match, session }) => (
    <MarketListing
      resourceId={match.params.resourceId!}
      user={session.user}
      meta={session.meta}
      applications={session.applications}
    />
  ),
  subscribe: ({ match, session }) => (
    <SubscribeWizard resourceId={match.params.resourceId!} session={session} />
  ),
  how: ({ session }) => <HowView user={session.user} />,
  account: ({ session }) => <AccountView me={session.me} reload={session.reload} />,

  // ------------------------------------------------------------------ running the estate
  fleet: ({ session }) => (
    <>
      {/* Open to everybody: which environment is healthy decides whether a publisher promotes this
          afternoon, and a screen only admins could read made them ask in chat. FixMe is the
          "and if it is not, make it so" half of the same question. The convergence detail below
          them is the part that stays gated. */}
      <HealthView user={session.user} />
      <FixMePanel session={session} />
      {session.user.isAdmin && <GatewayView user={session.user} meta={session.meta} />}
    </>
  ),
  // An administrator's screens, reached by a member only through a typed address or an old link.
  // They say whose they are and point at the open screen that answers a member's question, rather
  // than a paragraph of prose with nowhere to go.
  gateways: ({ session }) =>
    session.user.isAdmin ? <GatewayAdminView /> : <AdministratorsOnly />,
  // Keyed on the address so moving from one gateway to another discards its half-read state.
  gateway: ({ match, session }) =>
    session.user.isAdmin ? (
      <GatewayDetailView
        key={`${match.params.environment}/${match.params.gateway}`}
        environment={match.params.environment!}
        gateway={match.params.gateway!}
      />
    ) : (
      <AdministratorsOnly />
    ),
  "gateway-settings": ({ session }) =>
    session.user.isAdmin ? <GatewaySettingsView /> : <AdministratorsOnly answer="settings" />,
  integrations: ({ session }) =>
    session.user.isAdmin ? <ExternalSystemsView session={session} /> : <AdministratorsOnly answer="integrations" />,
  applications: ({ session }) => (
    <ApplicationsView user={session.user} unmappedGroups={session.me.unmappedGroups ?? []} />
  ),
  application: ({ match, session }) =>
    session.user.isAdmin || session.user.applications.includes(match.params.applicationId!) ? (
      <ApplicationView applicationId={match.params.applicationId!} user={session.user} />
    ) : (
      <Panel>
        <EmptyState
          title={session.applicationName(match.params.applicationId!)}
          detail="Only application members and administrators can open this roster."
          action={<Link to="/applications">View applications</Link>}
        />
      </Panel>
    ),
  users: ({ session }) =>
    session.user.isAdmin ? (
      <UsersView user={session.user} canCreate={session.meta.authProviders.includes("local")} />
    ) : (
      <AdministratorsOnly answer="people" />
    ),
  // A member's own address is their account page. It used to open the administrator's view of
  // them — role, memberships, Disable — whose every control the server then refused (ui-review,
  // Person).
  user: ({ match, session }) =>
    session.user.isAdmin ? (
      <UserView userId={match.params.userId!} me={session.user} />
    ) : match.params.userId === session.user.id ? (
      <Redirect to="/account" />
    ) : (
      <AdministratorsOnly answer="people" />
    ),
  usage: ({ session }) => <UsageView key={typeof location==="undefined"?"":location.search} admin={session.user.isAdmin} chain={session.meta.chain} />,
  telemetry: ({ session }) =>
    session.user.isAdmin ? (
      <TelemetryView meta={session.meta} environment={session.environment} />
    ) : (
      <AdministratorsOnly answer="traffic" />
    ),
  "global-policy": ({ session }) => (
    <GlobalPolicyView meta={session.meta} user={session.user} environment={session.environment} />
  ),
  trust: ({ session }) => (
    <TrustView meta={session.meta} user={session.user} environment={session.environment} />
  ),
  audit: ({ session }) => (session.user.isAdmin ? <AuditView /> : <AdministratorsOnly answer="audit" />),

  // ------------------------------------------------------------------ and the address that is not
  "not-found": () => (
    <Panel>
      <EmptyState title="This page could not be found" detail="The address may be incomplete or the page may have moved." action={<Link className="btn primary" to="/">Go back to the dashboard</Link>} />
    </Panel>
  ),
};

/**
 * What a member meets at an administrator's address (platform-administration, "A member deep-links
 * into any other administration screen"): whose screen it is, and the open screen that answers the
 * question a member arrives with. People, Telemetry and Audit used to render their chrome around a
 * raw "403 Forbidden" banner — "0 people", an empty chart — which read as an estate with nothing
 * in it rather than as a screen that is not theirs.
 */
const MEMBER_ANSWER = {
  settings: {
    detail: "Ask an administrator to change gateway settings. To check availability, see Gateway uptime on Health Status.",
    to: "/fleet",
    label: "Open Health Status",
  },
  integrations: {
    detail: "Ask an administrator about integration settings or exchange records. Health Status shows External systems and lets you run Diagnose and repair for your application.",
    to: "/fleet",
    label: "Open Health Status",
  },
  gateways: {
    detail: "Whether each environment's gateways are serving what was published is on Health Status, which is open to everybody.",
    to: "/fleet",
    label: "Open Health Status",
  },
  traffic: {
    detail: "Your own application's traffic — served, refused and failed — is on its dashboard.",
    to: "/dashboard",
    label: "Open the dashboard",
  },
  audit: {
    detail: "What your application changed, and how far each change has reached the gateways, is on Activity.",
    to: "/activity",
    label: "Open Activity",
  },
  people: {
    detail: "Who is in your applications, and how you got there, is on your account.",
    to: "/account",
    label: "Open your account",
  },
} as const;

function AdministratorsOnly({ answer = "gateways" }: { answer?: keyof typeof MEMBER_ANSWER }) {
  const { detail, to, label } = MEMBER_ANSWER[answer];
  return (
    <Panel>
      <EmptyState
        title="This screen is for administrators"
        detail={detail}
        action={<Link className="btn primary" to={to}>{label}</Link>}
      />
    </Panel>
  );
}

/** The screen for a match, or the not-found card. Never null: an address always renders something. */
export function screenFor(context: ScreenContext): ReactNode {
  return (SCREENS[context.match.route.id] ?? SCREENS["not-found"]!)(context);
}
