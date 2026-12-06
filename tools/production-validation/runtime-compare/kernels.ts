import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { RouteTable } from "../../../data-plane/src/route-table.ts";
import type { ConfigRoute, GatewayConfig } from "../../../shared/config-doc.ts";
import { readJsonBounded } from "../../../shared/json-reader.ts";
import { SchemaCompiler, validate } from "../../../shared/jsonschema.ts";
import { hostKey, pathMatchesBase } from "../../../shared/routing.ts";

const [baseline, baselineSchema, output] = process.argv.slice(2);
assert(baseline && baselineSchema && output, "usage: kernels.ts BASELINE_JSON_READER BASELINE_JSON_SCHEMA OUTPUT");
const { readJsonBounded: previousJson } = await import(pathToFileURL(baseline).href) as typeof import("../../../shared/json-reader.ts");
const { validate: previousSchema } = await import(pathToFileURL(baselineSchema).href) as typeof import("../../../shared/jsonschema.ts");

const routes = Array.from({ length: 1_000 }, (_, i) => ({
  host: "*", basePath: `/it/solution/estate-${i.toString().padStart(4, "0")}`, operations: [],
})) as unknown as ConfigRoute[];
const table = new RouteTable({ routes, subscriptions: [], certificates: [], trustAnchors: [] } as unknown as GatewayConfig);
const paths = routes.map(route => route.basePath + "/read");
function previousRoute(host: string, path: string) {
  const key = hostKey(host);
  let wildcard: ConfigRoute | null = null;
  for (const route of table.routes) {
    if (!pathMatchesBase(path, route.basePath)) continue;
    if (route.host === key) return route;
    if (route.host === "*" && !wildcard) wildcard = route;
  }
  return wildcard;
}

let checksum = 0;
function measure<T>(items: T[], iterations: number, before: (item: T) => unknown, after: (item: T) => unknown) {
  const phase = (check: (item: T) => unknown) => {
    const time = performance.now();
    for (let i = 0; i < iterations; i++) if (check(items[i % items.length]!)) checksum++;
    return performance.now() - time;
  };
  phase(before);
  phase(after);
  const baselineMs: number[] = [];
  const candidateMs: number[] = [];
  for (let i = 0; i < 4; i++) {
    if (i % 2 === 0) {
      baselineMs.push(phase(before));
      candidateMs.push(phase(after));
    } else {
      candidateMs.push(phase(after));
      baselineMs.push(phase(before));
    }
  }
  return { iterations, baselineMs, candidateMs };
}

const host = "127.0.0.1:19181";
const small = JSON.stringify({ id: 1, title: "issue", rows: [] });
const batch = JSON.stringify({ id: 1, title: "issue", rows: Array.from({ length: 2048 }, (_, id) => ({ id, message: "x".repeat(224) })) });
const longText = JSON.stringify({ description: "x".repeat(512 * 1024) });
const escaped = JSON.stringify({ description: 'é"x\\\t'.repeat(32768) });
const compiler = new SchemaCompiler({ dialect: "oas-3.0", components: {} });
const definition = compiler.hoist({
  type: "object", required: ["id", "title", "rows"], properties: {
    id: { type: "integer" }, title: { type: "string", maxLength: 128 },
    rows: { type: "array", items: { type: "object", required: ["id", "message"], properties: {
      id: { type: "integer" }, message: { type: "string", minLength: 1, maxLength: 512 },
    } } },
  },
}, "benchmark");
const batchValue = JSON.parse(batch);
const result = {
  routes: measure(paths, 30_000, path => previousRoute(host, path), path => table.match(host, path)),
  jsonSmall: measure([small], 400_000, previousJson, readJsonBounded),
  jsonBatch: measure([batch], 200, previousJson, readJsonBounded),
  jsonLongText: measure([longText], 300, previousJson, readJsonBounded),
  jsonEscaped: measure([escaped], 120, previousJson, readJsonBounded),
  schemaBatch: measure([batchValue], 200, value => previousSchema(value, compiler.defs[definition]!, compiler.defs).ok,
    value => validate(value, compiler.defs[definition]!, compiler.defs).ok),
  checksum,
};
writeFileSync(output, JSON.stringify(result, null, 2));
console.log(JSON.stringify(result));
