/** The soak's table of what is managed, and in which way (realworld/features.ts), against the router and against what the soak does. */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createRouter } from "../control-plane/src/server.ts";
import { before, FEATURES, ORDER, routeOf } from "../realworld/features.ts";

const source = (file: string) => readFileSync(`${import.meta.dir}/../realworld/${file}`, "utf8");
const made = new Set([...source("churn.ts").matchAll(/^    async (\w+)\(\) \{$/gm), ...source("manage.ts").matchAll(/^    async (\w+)\(hand\) \{$/gm)].map((m) => m[1]!));
const order = new Set(ORDER.split(","));

describe("every change the control plane offers is tried, or says why not", () => {
  test("the table names each route that changes something, and no other", () => {
    const routes = createRouter().list().filter((r) => !["GET", "HEAD"].includes(r.method)).map((r) => `${r.method} ${r.pattern}`).sort();
    expect(routes.length).toBeGreaterThan(80);
    expect(FEATURES.map((f) => f.route).sort()).toEqual(routes);
  });
  test("whoever is named for it exists, and has a turn in that way", () => {
    for (const { route, api, screen } of FEATURES) {
      if (typeof api === "string") expect(`${route} ${api} ${made.has(api) && order.has(api)}`).toBe(`${route} ${api} true`);
      if (typeof screen === "string") expect(`${route} screen:${screen} ${made.has(screen) && order.has(`screen:${screen}`)}`).toBe(`${route} screen:${screen} true`);
      for (const why of [api, screen]) if (typeof why !== "string") expect(why.not.length).toBeGreaterThan(20);
    }
    expect([...order].filter((name) => !made.has(name.replace("screen:", "")))).toEqual([]);
    expect([...made].filter((name) => !order.has(name))).toEqual([]);
  });
  test("a request is told by its route, and a plain name before an id", () => {
    expect(routeOf("POST", "/api/notifications/read")).toBe("POST /api/notifications/read");
    expect(routeOf("POST", "/api/notifications/n1/read")).toBe("POST /api/notifications/:id/read");
    expect(routeOf("POST", "/api/trust/anchors/copy-from")).toBe("POST /api/trust/anchors/copy-from");
    expect(routeOf("POST", "/api/nothing")).toBeUndefined();
  });
  test("what a screen can do since a release is not asked of one before it", () => {
    expect([before("v1.6.4", "1.6.5"), before("v1.6.5", "1.6.5"), before("v1.10.0", "1.6.5"), before("", "1.6.5"), before("main", "1.6.5")]).toEqual([true, false, false, false, false]);
  });
});
