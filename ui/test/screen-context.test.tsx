import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import * as components from "../src/components";
import * as routes from "../src/lib/routes";
import { sessionsHint } from "../src/views/AccountView";
import { sharedProxyAction } from "../src/portal/processes";
import { formatAgo } from "../src/lib/datetime";
import { GatewayDetailView } from "../src/views/GatewayDetailView";
import { ApplicationsView } from "../src/views/ApplicationsView";
import { UsersView } from "../src/views/UsersView";
import { CredentialsView } from "../src/views/CredentialsView";
import { Mailbox } from "../src/portal/notifications";
import { KindBadge } from "../src/portal/components/KindBadge";
import { SCREENS } from "../src/screens";
import { GatewayPicker } from "../src/portal/gateway-picker";
import type { User } from "../src/api";
import type { Session } from "../src/App";

const source = (file: string) => readFileSync(join(import.meta.dir, "../src", file + ".tsx"), "utf8");
const { matchRoute, resourceAddress, workspaceAddress } = routes;
const user = { id: "reader", applications: ["orders"], isAdmin: false } as User;
const session = { user, application: "orders", applicationName: (id: string) => id, environment: "dev" } as Session;

test("the simulation chip lands in the guide, including from the guide itself", () => {
  expect(matchRoute("/how#term-simulated").route.id).toBe("how");
  expect(matchRoute("/publish?kind=mcp#details").section).toBe("mcp");
  expect(source("portal/Portal")).toContain("scrollIntoView");
});
for (const [alias, section] of Object.entries({ health: "fleet", fixme: "fleet", discover: "catalog", certificates: "credentials" })) {
  test(alias + " retains its canonical sidebar entry", () => {
    expect(matchRoute("/" + alias).section).toBe(section);
  });
}
test("a broken escape cannot crash the router", () => {
  for (const id of ["%", "%zz", "%C0"]) expect(matchRoute("/catalog/" + id).route).toBe(routes.NOT_FOUND);
});
test("a missing page cannot borrow a sidebar highlight or a Publish action", () => {
  expect(matchRoute("/apis/missing/extra/path").section).toBe("");
});
test("a resource mistaken for a proxy recovers its kind and tab", () => {
  expect(workspaceAddress("/kafka-proxy/id/properties", "id", "a2a")).toBe("/a2a/id/properties");
});
test("unprefixed proxy links receive the same application correction as other resources", () => {
  expect(source("screens").split('"kafka-proxy-edit":')[1]!.split("credentials:")[0]).toContain("unprefixed=");
});
test("product and map proxy links use the real proxy path on the first click", () => {
  expect(resourceAddress({ id: "http topic", kind: "rest", kafkaTopic: "orders" }, "app")).toBe("/app/kafka-proxy/http%20topic");
  expect(source("views/ProductsView")).toContain("resourceAddress(resource ??");
  expect(source("portal/integrations")).toContain("kafkaTopic: r.topic");
});
test("explicit stages are validated against the destination chain", () => {
  const stage = (path: string) => routes.addressEnvironment(path, matchRoute(path).route, ["dev","test","prod"], ["test","prod"]);
  expect(stage("/apis/checkout/policy?environment=prod")).toBe("prod");
  expect(stage("/trust?environment=test")).toBe("test");
  expect(stage("/kafka/orders?environment=dev")).toBeNull();
  expect(stage("/policy?environment=invalid")).toBeNull();
  expect(stage("/catalog/r/subscribe?environment=prod")).toBeNull();
  expect(source("portal/Portal")).toContain("addressEnvironment(");
});
test("credential counts require both responses", () => {
  expect(renderToStaticMarkup(<CredentialsView session={session} />)).not.toContain("0 in DEV");
  expect(source("views/CredentialsView")).toContain("!held.read ?");
});
test("the application directory has no invented zero while loading", () => {
  expect(renderToStaticMarkup(<ApplicationsView user={user} unmappedGroups={[]} />)).not.toContain("0 applications");
});
test("People has no invented zero while loading", () => {
  expect(renderToStaticMarkup(<UsersView user={user} canCreate={false} />)).not.toContain("0 people");
});
test("a development-only directory does not promise local account creation", () => {
  expect(renderToStaticMarkup(<UsersView user={user} canCreate={false} />)).not.toContain("Local accounts are created here");
});
test("Mail waits for the actual transport", () => {
  expect(renderToStaticMarkup(<Mailbox session={session} tick={0} />)).not.toContain("Sent means");
});
test("a foreign application bookmark gives a member an explanation before reading a restricted roster", () => {
  const html = renderToStaticMarkup(<>{SCREENS.application!({session, match:matchRoute("/applications/other"), operations:null,operationsLoading:false,reloadOperations:()=>{},tick:0})}</>);
  expect(html).toContain("members");
  expect(html).toContain('href="/applications"');
});
test("Yours means membership, including for administrators", () => {
  expect(source("views/ApplicationsView")).toContain("user.applications.includes(application.id)");
});
test("a multi-application reader always knows who owns the resource", () => {
  expect(source("portal/apis")).toContain("s.application !== d.resource.applicationId");
  expect(source("portal/kafka")).toContain("s.application !== topic.applicationId");
});
test("a missing first shared release cannot be promoted from itself", () => {
  const result = sharedProxyAction({sharedResourceId:"old",environments:[{environment:"test", published:false}]}, "test");
  expect(result.label).not.toContain("Promote");
  expect(result.blocked).toContain("TEST");
});
test("the map avoids dead links for a Kafka record outside the Kafka chain", () => {
  expect(source("portal/integrations")).toContain("s.meta.kafkaChain.includes(s.environment)");
  expect(source("portal/integrations")).not.toContain("{t.partitions} partitions requested");
});
test("a legacy unpublished proxy offers a list when no valid topic stage exists", () => {
  expect(source("portal/apis")).toContain("hasKafkaStage");
});
test("a gateway names itself and its environment in the document heading", () => {
  expect(source("views/GatewayDetailView")).toContain("usePageTitle(");
  expect(renderToStaticMarkup(<GatewayDetailView environment="test" gateway="local" />)).not.toContain("undefined");
});
test("no invented password or directory on development sign-in", () => {
  expect(sessionsHint("dev")).not.toMatch(/password/);
  expect(source("views/UsersView")).toContain('row.provider === "oidc"');
});
test("the subscription guide and creation form describe product access", () => {
  expect(source("views/HowView")).toContain("Subscribe to a product");
  expect(source("views/ProductsView")).not.toContain("one key, everything");
});
test("the version guide distinguishes the saved contract and an uploaded replacement", () => {
  expect(source("views/HowView")).toContain("saved definition");
  expect(source("views/HowView")).not.toContain("definition on screen");
});
test("the general publish wizard only advertises its supported contracts", () => {
  expect(source("portal/dashboard")).not.toContain("OpenAPI, SOAP, MCP or A2A");
});
test("fresh health observations never say zero second ago", () => {
  expect(formatAgo(new Date().toISOString())).toBe("just now");
});
test("a proxy keeps its badge beyond the Catalog card", () => {
  expect(renderToStaticMarkup(<KindBadge kind="rest" kafkaTopic="orders" />)).toContain("KAFKA PROXY");
  expect(renderToStaticMarkup(<KindBadge kind="rest" />)).toContain("REST");
});

test("the fleet target applies a requested stage to uptime without preselecting a repair target", () => {
  expect(source("views/HealthView")).toContain('new URLSearchParams(location.search).get("environment")');
  expect(source("views/FixMePanel")).toContain("useState(s.environment)");
});
test("the schema prompt describes compatibility in terms of messages and readers", () => {
  expect(source("portal/kafka")).toContain("older messages, older readers");
});

test("administrator access cannot turn a system publisher into an application", () => {
  const admin = { ...session, applications: [{id:"orders"}], user: {...user, isAdmin:true} } as Session;
  expect(routes.canOpenApplication(admin, "platform")).toBe(false);
  expect(routes.canOpenApplication(admin, "orders")).toBe(true);
  expect(routes.canOpenApplication({...admin,user}, "orders")).toBe(true);
  expect(routes.canOpenApplication({...admin,user:{...user,applications:[]}}, "orders")).toBe(false);
});

test("keyboard focus on a disabled stage takes priority over a parked pointer", () => {
  const options = [
    { value: "dev" },
    { value: "test", disabled: true, reason: "Missing TEST" },
    { value: "prod", disabled: true, reason: "Missing PROD" },
  ];
  expect(components.disabledOptionReason(options, "prod", "dev")).toBe("Missing PROD");
  expect(components.disabledOptionReason(options, "prod", "test")).toBe("Missing PROD");
  expect(components.disabledOptionReason(options, "dev", "test")).toBe("Missing TEST");
  expect(components.disabledOptionReason(options, null, null)).toBeUndefined();
});

test("the gateway picker distinguishes HTTP proxy limits from direct gateways", () => {
  const direct = { name: "local", label: null, paused: false, addresses: [], nginx: null };
  const edge = { ...direct, name: "managed", nginx: {
    clientMaxBodyBytes: 50331648, clientBodyTimeoutSec: 180, proxyReadTimeoutSec: 250, proxySendTimeoutSec: 90,
  } };
  for (const localities of [[edge], [edge, direct]]) {
    const html = renderToStaticMarkup(
      <GatewayPicker localities={localities} selected={["managed"]} path="/orders"
        environment="test" onChange={() => {}} />,
    );
    for (const text of ["48 MiB", "Response idle 250 s", "Upload idle 180 s", "Proxy send idle 90 s"])
      expect(html).toContain(text);
    expect(html.includes("No NGINX HTTP proxy")).toBe(localities.length === 2);
  }
});

test("gateway rows include the Kafka operation once per network and keep ordinary base URLs", () => {
  const localities = [{
    name: "local", label: null, paused: false,
    addresses: [
      { network: "intranet" as const, url: "https://inside.example" },
      { network: "internet" as const, url: "https://outside.example" },
    ],
  }];
  const render = (kafkaTopic?: string, path = "/orders/v1") => renderToStaticMarkup(
    <GatewayPicker localities={localities} selected={["local"]} path={path}
      kafkaTopic={kafkaTopic} environment="test" onChange={() => {}} />,
  );
  const proxy = render("orders.created");
  const api = render();
  for (const { url, network } of localities[0]!.addresses) {
    expect(proxy.split(url + "/orders/v1/topics/orders.created")).toHaveLength(2);
    expect(api).toContain(url + "/orders/v1</code>");
    expect(proxy).toContain('aria-label="Copy the ' + network + ' address on local"');
  }
  expect(proxy.match(/POST/g)).toHaveLength(2);
  expect(render("orders.created", "")).not.toMatch(/POST|Copy|topics\//);
  expect(api).not.toMatch(/POST|topics\//);
});

test("standard clipboard and refresh controls have named icons without a visible label", () => {
  for (const [label, element] of [
    ["Copy the token", <components.CopyButton value="secret" what="the token" />],
    ["Refresh timeline", <components.RefreshButton label="Refresh timeline" onClick={() => {}} />],
  ] as const) {
    const html = renderToStaticMarkup(element);
    expect(html).toContain('aria-label="' + label + '"');
    expect(html).toContain('title="' + label + '"');
    expect(html).toContain("<svg");
    expect(html.replace(/<[^>]*>/g, "")).toBe("");
  }
});
