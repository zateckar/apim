/**
 * Every route of the control plane that changes something, and who in the soak uses it: the action that does so through the management
 * API, and the one that makes a real browser do so at the portal's screens (churn.ts, manage.ts). Where one of the two does
 * not, it says why.
 *
 * It is held against the truth from two sides. test/soak-features.test.ts reads the router, so a new route has to be named here
 * before it ships; and the churn compares what was really sent in an action with what this says of it, so a step that quietly
 * stopped using its route fails there.
 */
export interface Feature { route: string; api: string | { not: string }; screen: string | { not: string }; /** The first release whose screen can do it. */ since?: string; /** Not in every round, and either way when it is. */ sometimes?: true }

const NO_SCREEN = { not: "the portal has no screen for it: the workspace saves, publishes and promotes with one command each" };
const feature = (route: string, api: Feature["api"], screen: Feature["screen"] = api): Feature => ({ route, api, screen });
const neither = (route: string, not: string) => feature(route, { not });

export const FEATURES: Feature[] = [
  // Signing in, and one's own account.
  feature("POST /api/auth/login", "people"),
  feature("POST /api/auth/password", "people"),
  feature("POST /api/auth/logout", { not: "an API user's session ends by itself" }, "people"),
  neither("POST /api/auth/dev-login", "a way in for development, off in any deployment"),
  feature("DELETE /api/my/sessions/:id", "people"),
  feature("POST /api/my/sessions/revoke-all", "people"),

  // People and applications.
  { ...feature("POST /api/users", { not: "one account a day for each way, by its first round: an account is never deleted" }), sometimes: true },
  feature("PATCH /api/users/:id", "people"),
  feature("POST /api/users/:id/password", "people"),
  feature("DELETE /api/users/:id/sessions", "people"),
  feature("PUT /api/users/:id/applications/:applicationId", "people"),
  feature("DELETE /api/users/:id/applications/:applicationId", "people"),
  feature("POST /api/applications", "people"),
  feature("PATCH /api/applications/:id", "people"),
  feature("DELETE /api/applications/:id", "people"),

  // Gateways.
  neither("POST /api/gateway/poll", "the gateways' own, used by each of them every few seconds"),
  feature("POST /api/gateways", "fleet"),
  feature("PATCH /api/gateways/:environment/:name", "fleet"),
  feature("DELETE /api/gateways/:environment/:name", "fleet"),
  feature("POST /api/targets/:environment/instances", "fleet"),
  feature("DELETE /api/instances/:id", "fleet"),
  feature("PATCH /api/gateway-settings", "settings"),
  feature("PUT /api/management/admin/poll-rollout", "estate"),

  // APIs, step by step, which only the API offers; and by one command, as the screens do.
  feature("POST /api/resources", "publish", NO_SCREEN),
  feature("PATCH /api/resources/:id", "version", NO_SCREEN),
  feature("POST /api/resources/:id/versions", "version", NO_SCREEN),
  feature("POST /api/resources/:id/revisions", "revision", NO_SCREEN),
  feature("PUT /api/resources/:id/routes", "publish", NO_SCREEN),
  feature("PUT /api/resources/:id/binding", "backend", NO_SCREEN),
  feature("PUT /api/resources/:id/policy/units/:unitKey", "policy", NO_SCREEN),
  feature("DELETE /api/resources/:id/policy/units/:unitKey", "policy", NO_SCREEN),
  feature("POST /api/resources/:id/policy/copy-from", "life", NO_SCREEN),
  feature("DELETE /api/resources/:id/releases", "retire", NO_SCREEN),
  feature("POST /api/resources/:restId/mcp-servers", { not: "made once, when the estate is" }, NO_SCREEN),
  feature("POST /api/resources/:id/regenerate", "mcp", NO_SCREEN),
  feature("POST /api/resources/:id/releases", "rollback"),
  // Until then the form sent no digest of what it replaces, and every correction made on it was answered 428 (found here, 2027-01-01).
  { ...feature("PUT /api/revisions/:id/spec", "life"), since: "1.6.5" },
  feature("POST /api/publish", "life"),
  feature("POST /api/resources/:id/configure", "life"),
  feature("POST /api/resources/:id/promote", "life"),
  feature("POST /api/resources/:id/promotion-schedules", "life"),
  feature("DELETE /api/resources/:id/promotion-schedules/:schedule", "life"),
  feature("POST /api/resources/:id/owner", "life"),
  feature("DELETE /api/resources/:id", "life"),
  feature("POST /api/operations/:id/cancel", "undo"),
  feature("POST /api/operations/:id/restore", "undo"),

  // Products, and access to them.
  feature("POST /api/products", "product"),
  feature("PUT /api/products/:id/members", "product"),
  feature("DELETE /api/products/:id", "product"),
  feature("POST /api/subscriptions", "product", { not: "the screens ask in the catalog, which has its own route" }),
  feature("POST /api/catalog/:productId/subscribe", "product"),
  feature("POST /api/integration-events/:id/decision", "product"),
  feature("POST /api/subscriptions/:id/reveal", "product"),
  feature("POST /api/subscriptions/:id/rotate", "rotate"),
  feature("DELETE /api/subscriptions/:id", "revoke"),

  // What an application keeps secret.
  feature("POST /api/credentials", "secret"),
  feature("POST /api/credentials/:id/rotate", "credential"),
  feature("DELETE /api/credentials/:id", "secret"),
  feature("POST /api/certificates", "secret"),
  feature("POST /api/certificates/:id/renew", "renewcert"),
  feature("DELETE /api/certificates/:id", "secret"),

  // Rules for every API.
  feature("POST /api/policy/global/rules", "globalrule"),
  feature("PUT /api/policy/global/rules/:ruleId", "globalrule"),
  feature("DELETE /api/policy/global/rules/:ruleId", "globalrule"),
  feature("PUT /api/policy/global/rules/:ruleId/exceptions/:id", "globalrule"),
  feature("DELETE /api/policy/global/rules/:ruleId/exceptions/:id", "globalrule"),
  feature("POST /api/policy/global/order", "rules"),
  feature("POST /api/policy/global/copy-from", "rules"),

  // Who is trusted, and what is not reached.
  feature("POST /api/trust/anchors/preview", "trust"),
  feature("POST /api/trust/anchors", "trust"),
  feature("POST /api/trust/anchors/copy-from", "trust"),
  feature("DELETE /api/trust/anchors/:id", "trust"),
  feature("POST /api/trust/deny-rules/preview", "trust"),
  feature("POST /api/trust/deny-rules", "trust"),
  feature("DELETE /api/trust/deny-rules/:id", "trust"),
  feature("POST /api/trust/exceptions", "exception"),
  feature("DELETE /api/trust/exceptions/:id", "exception"),
  feature("POST /api/trust/exceptions/:id/check", "exception"),

  // Trying out, and looking in.
  feature("POST /api/playground", "tryout"),
  feature("DELETE /api/playground/history/:id", "tryout"),
  feature("DELETE /api/playground/history", "tryout", { not: "the screen deletes one call at a time" }),
  feature("POST /api/playground/checks", "tryout"),
  feature("POST /api/playground/checks/:id/run", "tryout"),
  feature("DELETE /api/playground/checks/:id", "tryout"),
  feature("POST /api/logs/body-capture", "capture"),
  feature("DELETE /api/logs/body-capture/:id", "capture"),

  // Kafka.
  feature("POST /api/kafka/topics", "topic"),
  feature("PATCH /api/kafka/topics/:id", "topic"),
  feature("POST /api/kafka/topics/:id/stage", "topic"),
  feature("DELETE /api/kafka/topics/:id", "topic"),
  feature("POST /api/kafka/topics/:id/subscribe", "topic"),
  feature("DELETE /api/kafka/access/:id", "topic"),
  feature("POST /api/kafka/topics/:id/playground", "topic"),
  feature("POST /api/kafka/proxy/shared", "topic"),
  feature("POST /api/kafka/topics/:id/proxy", "topic"),

  // Messages, and the estate as a whole.
  feature("POST /api/notifications/read", "messages"),
  feature("POST /api/notifications/:id/read", "messages"),
  feature("PUT /api/management/admin/quality", "estate"),
  feature("POST /api/management/applications/:applicationId/resources/:id/simulations", "estate"),
  feature("POST /api/management/applications/:applicationId/resources/:id/migrations", "estate"),
  feature("POST /api/management/applications/:applicationId/resources/:id/acknowledgements", "estate"),
  feature("POST /api/applications/:id/integrations/:integration", "estate"),
  neither("POST /api/management/admin/reconciliation", "repairs a request that was lost on its way, which a sound control plane never has"),
  neither("POST /api/inactivity/targets/:id/review", "follows a gateway whose counts were lost"),
  neither("POST /api/inactivity/:kind/:id/restore", "follows 180 days without a call"),
  neither("POST /api/inactivity/api/:id/delete", "follows 180 days without a call, and a suspension"),
];

/** One change a minute, in turn: everything once through the API and once at the screens, and what changes the most traffic more often. */
export const ORDER = "policy,publish,screen:revision,mix,product,backend,outage,screen:policy,soap,rotate,screen:product,credential,mcp,refused,secret,screen:mix,settings,life,screen:rotate,publish,promote,people,rollback,version,screen:backend,reads,screen:life,retire,outage,trust,screen:soap,retire,revoke,screen:secret,mix,renewcert,tryout,screen:reads,retire,globalrule,fleet,exception,screen:people,revision,capture,screen:credential,policy,screen:trust,rules,screen:rollback,topic,screen:globalrule,mix,screen:fleet,messages,screen:revoke,undo,screen:tryout,screen:settings,estate,screen:topic,screen:renewcert,backend,screen:capture,screen:exception,screen:undo,screen:rules,screen:refused,screen:messages,screen:estate";

/** Whether a release comes before another one; what is no release is a build of today, and later than any. */
export const before = (version: string, than: string): boolean => /^v?\d+\.\d+\.\d+$/.test(version) && Bun.semver.order(version.replace(/^v/, ""), than) < 0;

const PATTERNS = FEATURES.map(({ route }) => {
  const [method, path] = route.split(" ") as [string, string];
  // The plain names first: `/read` is no id of a notification, nor `copy-from` one of an anchor.
  return { route, method, like: new RegExp(`^${path.replace(/:\w+/g, "[^/]+")}$`), names: path.split("/").filter((part) => !part.startsWith(":")).length };
}).sort((a, b) => b.names - a.names);
/** The route a request went to, as it is called above. */
export const routeOf = (method: string, path: string): string | undefined => PATTERNS.find((p) => p.method === method && p.like.test(path))?.route;