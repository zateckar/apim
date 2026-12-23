import { Fragment } from "react";
import type { User } from "../api";
import { Panel, Link, Term } from "../components";
import { define, GLOSSARY, type GlossaryEntry } from "../lib/glossary";
import { addressOf, navigation } from "../lib/routes";

/**
 * "How this works" (plan §9.5).
 *
 * One page rather than a tour: D30 rules out anything that claims to have watched a person use the
 * portal, and a page can be read in any order, linked to from an error message, and kept honest by
 * the same test that keeps the tooltips honest. The glossary at the bottom is rendered from
 * `glossary.ts` — the same table `<Term>` reads — so the page and the tooltips cannot drift.
 */

/**
 * `adminOnly` journeys are drawn only for an administrator. "Run the platform" and "Let somebody in"
 * were shown to every member, each with a Start button into a screen that would then tell them it
 * was not theirs — two of seven "things you can do here" that the reader could not do.
 */
const JOURNEYS: Array<{ title: string; who: string; steps: string[]; ends: string; to?: string; adminOnly?: boolean }> = [
  {
    title: "Publish an API",
    who: "You have a definition and you want other applications to be able to call it.",
    steps: [
      "Identify the API: choose its name, type, version and domain to preview its published path.",
      "Define its contract by uploading, pasting or importing a definition.",
      "Choose the backend and gateways in Route, review their URLs, then publish to the first environment.",
    ],
    ends: "The API is live in DEV, with its address shown, and in a product of its own that consumers can subscribe to. You can try it, add a policy, bundle it with other APIs, or promote it.",
    to: "/apis/new",
  },
  {
    title: "Promote it to the next environment",
    who: "It works in DEV and you want it in TEST, then PROD.",
    steps: [
      "Save changes in the source environment, then choose Promote to the next environment.",
      "Supply the target backend URL for its first promotion; existing target backend settings are retained unless you replace them.",
      "Promote, then follow deployment progress in Activity.",
    ],
    ends: "That revision is live in the next environment. Its policies, route and backend there are that environment's own.",
    to: "/apis",
  },
  {
    title: "Publish a new version",
    who: "The contract has changed in a way that would break the callers you already have.",
    steps: [
      "Choose the new version identifier — v2 beside v1.",
      "Review the new path and choose its product. Use the saved definition or upload a replacement. The portal copies saved backends, gateways and policies.",
      "Publish to the first environment. The old version keeps serving.",
    ],
    ends: "Two versions with separate paths. Versions in the same product share its subscriptions.",
    to: "/apis",
  },
  {
    title: "Subscribe to a product",
    who: "You want to call something somebody else publishes.",
    steps: [
      "Catalog uses the application selected in the sidebar for your subscription.",
      "Choose the environment. Keys are per environment, so a DEV key never works in PROD.",
      "Describe what you will use it for, check the product and limits if needed, and subscribe.",
    ],
    ends: "A pending or activating subscription. Open the subscription to reveal its key after access becomes active.",
    to: "/catalog",
  },
  {
    title: "Call it from here",
    who: "You want to see a real response before writing any code.",
    steps: [
      "Open the resource, choose Try it, and pick an operation.",
      "Choose the subscription to call with. The key is added by the portal and never reaches your browser.",
      "Send. The request goes through the gateway like any other call.",
    ],
    ends: "A response, and an entry in your own history you can send again or compare with another environment.",
    to: "/catalog",
  },
  {
    title: "Run the platform",
    who: "You are an administrator.",
    steps: [
      "Register the certificate authority that signed your internal backends, once per environment, so the gateways verify them instead of skipping the check.",
      "Add a global rule when every API in an environment should have the same control, and say what owners may change about it.",
      "Mint or revoke a gateway instance, and read what each one is running.",
    ],
    ends: "The change, and what it will do at the next poll of every gateway in that environment.",
    to: "/trust",
    adminOnly: true,
  },
  {
    title: "Let somebody in",
    who: "You are an administrator and a new colleague needs access.",
    steps: [
      "If they sign in through the identity provider, they get an account here the first time they arrive — you do not create one.",
      "Put them in an application. Membership is what lets somebody publish and change; it is not a label.",
      "An application can also be granted by an identity provider group, which the portal matches to it by name.",
    ],
    ends: "They can act on that application's APIs at their very next request — nobody has to sign out and back in.",
    to: "/users",
    adminOnly: true,
  },
];

const GROUP_LABEL: Record<GlossaryEntry["group"], string> = {
  publishing: "Publishing",
  consuming: "Consuming",
  policy: "Policy",
  operating: "Operating",
  identity: "Who you are",
};

export function HowView({ user }: { user: User }) {
  const journeys = JOURNEYS.filter((journey) => !journey.adminOnly || user.isAdmin);
  return (
    <>
      {/* One paragraph: it said the same thing three times — deploy, then promote deploys, then "so
          a key from DEV does not work in PROD" (ui-review D5). */}
      <Panel title="The one thing worth knowing first">
        <p>
          Releases, access and limits are per <Term name="environment">environment</Term>. <Term name="promote">Promoting</Term>{" "}
          deploys the saved configuration into the next one, and a subscription, its keys and its
          limits hold in one environment only — a DEV key never works in PROD.
        </p>
      </Panel>

      {/* The count is the rendered list's, so it cannot claim a journey the reader was not shown
          (portal-shell-navigation, "How this works is opened"). */}
      <Panel title={`${journeys.length} things you can do here`}>
        <div className="journey-grid">
          {journeys.map((journey, index) => (
            <div key={journey.title} className="unit journey">
              <header>
                <h3><span className="journey-number">{index + 1}</span>{journey.title}</h3>
                {journey.to && (
                  <Link to={journey.to} className="btn sm">
                    Start →
                  </Link>
                )}
              </header>
              <p className="desc">{journey.who}</p>
              <ol className="small journey-steps">
                {journey.steps.map((step) => (
                  <li key={step}>{step}</li>
                ))}
              </ol>
              <p className="small muted journey-ends">
                <strong>Ends with:</strong> {journey.ends}
              </p>
            </div>
          ))}
        </div>
      </Panel>

      {/* Each screen's one-line purpose, from the route table. It was drawn under every screen's
          title, the same sentence on every object of a route — on an A2A agent, "One API: …" — and
          read by nobody who had been there once (ui-review D1). It is kept here, where somebody
          finding their way round the portal looks for it. */}
      <Panel title="Where things are">
        {navigation(user.isAdmin).map((group) => (
          <div key={group.title ?? "top"} className="glossary-group">
            {group.title && <h3 className="glossary-group-title">{group.title}</h3>}
            <dl className="glossary">
              {group.routes.map((route) => (
                <Fragment key={route.id}>
                  <dt><Link to={addressOf(route)}>{route.title}</Link></dt>
                  <dd>{route.purpose}</dd>
                </Fragment>
              ))}
            </dl>
          </div>
        ))}
      </Panel>

      <Panel
        title="Every word this portal uses"
        hint="The same definitions the tooltips show — hover any underlined word anywhere in the portal."
      >
        {(Object.keys(GROUP_LABEL) as Array<GlossaryEntry["group"]>).map((group) => {
          const entries = Object.entries(GLOSSARY)
            .filter(([, entry]) => entry.group === group)
            .sort(([a], [b]) => a.localeCompare(b));
          return (
            <div key={group} className="glossary-group">
              <h3 className="glossary-group-title">{GROUP_LABEL[group]}</h3>
              <dl className="glossary">
                {entries.map(([key, entry]) => (
                  <Fragment key={key}>
                    <dt tabIndex={-1} id={`term-${key.replace(/\s+/g, "-")}`}>{entry.term}</dt>
                    <dd>
                      {entry.definition}
                      {entry.see && entry.see.length > 0 && (
                        <span className="muted small">
                          {" "}
                          See also: {entry.see.map((other) => define(other)?.term ?? other).join(", ")}.
                        </span>
                      )}
                    </dd>
                  </Fragment>
                ))}
              </dl>
            </div>
          );
        })}
      </Panel>
    </>
  );
}