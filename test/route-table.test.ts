import { expect, test } from "bun:test";
import { RouteTable } from "../data-plane/src/route-table.ts";
import { type ConfigRoute, type GatewayConfig } from "../shared/config-doc.ts";
import { hostKey, pathMatchesBase } from "../shared/routing.ts";

test("the route index preserves host precedence, root fallback, and path boundaries", () => {
  const declarations = [
    ["*", "/"], ["*", "/store"], ["*", "/store/admin/roles"], ["store.lab", "/store"],
    ["store.lab", "/store/admin"], ["root.lab", "/"], ["isolated.lab", "/reserved"],
    ...Array.from({ length: 1_000 }, (_, i) => ["*", `/it/team/api${i}/exchanges`]),
  ];
  const routes = declarations.map(([host, basePath]) => ({ host, basePath, operations: [] }) as unknown as ConfigRoute);
  const table = new RouteTable({ routes, subscriptions: [], certificates: [], trustAnchors: [] } as unknown as GatewayConfig);
  const previous = (host: string | null, path: string) => {
    const matches = table.routes.filter((route) => pathMatchesBase(path, route.basePath));
    return matches.find((route) => route.host === hostKey(host)) ?? matches.find((route) => route.host === "*") ?? null;
  };
  const hosts = ["STORE.lab:8080", "root.lab", "unrelated.lab", "isolated.lab", null];
  const paths = ["/", "/store", "/store/", "/storeX", "/Store", "/store/admin/roles/1", "/reserved",
    "/reserved/" + "deep/".repeat(500),
    ...Array.from({ length: 1_000 }, (_, i) => `/it/team/api${i}/exchanges/123`),
  ];
  for (const host of hosts) for (const path of paths) expect(table.match(host, path)).toBe(previous(host, path));
});
