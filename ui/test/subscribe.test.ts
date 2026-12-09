import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { subscribeAsk, subscribeHref, subscribeOutcome } from "../src/lib/subscribe.ts";

/**
 * The one subscribe flow (api-subscription-management, "There is one subscribe flow"): what the
 * submit button says, where the entry points go, and what the wizard's address asks for.
 */

const source = (...path: string[]) => readFileSync(join(import.meta.dir, "..", "src", ...path), "utf8");

describe("what the submit button says", () => {
  test("an application's own product is granted at once, so the button says Subscribe", () => {
    expect(subscribeOutcome("application_platform", "application_platform")).toEqual({
      automatic: true,
      submit: "Subscribe",
    });
  });

  test("another application's product waits for its publisher, so the button says Request access", () => {
    expect(subscribeOutcome("application_orders", "application_platform")).toEqual({
      automatic: false,
      submit: "Request access",
    });
  });
});

describe("where a control that starts a subscription goes", () => {
  test("a bare link names only the resource", () => {
    expect(subscribeHref("res_1")).toBe("/catalog/res_1/subscribe");
  });

  test("a link that knows the environment and product carries them as a query", () => {
    expect(subscribeHref("res_1", { environment: "test", product: "prod_orders" })).toBe(
      "/catalog/res_1/subscribe?environment=test&product=prod_orders",
    );
  });

  test("the resource id is encoded, so an id cannot add a path segment", () => {
    expect(subscribeHref("a/b")).toBe("/catalog/a%2Fb/subscribe");
  });

  test("what a link carries is what the wizard reads back", () => {
    const href = subscribeHref("res_1", { environment: "prod", product: "p 1" });
    const search = href.slice(href.indexOf("?"));
    expect(subscribeAsk(search, ["dev", "test", "prod"])).toEqual({ environment: "prod", product: "p 1" });
  });
});

describe("what the wizard's address asks for", () => {
  const chain = ["dev", "test", "prod"];

  test("nothing asked means nothing preselected", () => {
    expect(subscribeAsk("", chain)).toEqual({});
  });

  test("an environment the portal does not know is dropped, not preselected", () => {
    expect(subscribeAsk("?environment=staging", chain)).toEqual({});
    expect(subscribeAsk("?environment=PROD", chain)).toEqual({});
  });

  test("a product is passed through, and the wizard checks it against the resource's products", () => {
    expect(subscribeAsk("?product=p_9", chain)).toEqual({ product: "p_9" });
  });
});

describe("there is one subscribe flow", () => {
  test("no module still defines the dialog that competed with the wizard", () => {
    for (const path of [["portal", "processes.tsx"], ["portal", "apis.tsx"], ["views", "PlaygroundPanel.tsx"]]) {
      expect(source(...path), path.join("/")).not.toContain("SubscribeDialog");
    }
    expect(source("portal", "processes.tsx")).not.toContain("/api/subscriptions\", {");
  });

  test("the Subscriptions screen's controls link to the wizard rather than opening anything", () => {
    const subscriptions = source("portal", "processes.tsx").split("export function Subscriptions")[1]!;
    expect(subscriptions).not.toContain("setSubscribing");
    expect(subscriptions.match(/subscribeHref\(resourceId/g)?.length).toBe(2);
  });
});
