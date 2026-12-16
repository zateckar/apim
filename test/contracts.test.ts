import { expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { makeCp, poll } from "./helpers.ts";
import { createRouter } from "../control-plane/src/server.ts";
import { MIGRATIONS } from "../control-plane/src/db.ts";
import { rustWire } from "../scripts/generate-wire.ts";
import { OPERATION_OVERRIDABLE, POLICY_UNITS } from "../shared/policy.ts";

const spec = readFileSync("openspec/project.md","utf8");
const tokens = (s: string) => Array.from(s.matchAll(/`([^`]+)`/g), m => m[1]!);

test("the documented policy vocabulary follows the executable registry", () => {
  const section = spec.split("### Policy Vocabulary")[1]!;
  const units = section.split("POLICY_UNITS =")[1]!.split("```")[0]!;
  expect(units.split("·").map(unit => unit.trim())).toEqual([...POLICY_UNITS]);
  const overrides = section.split("- `OPERATION_OVERRIDABLE`")[1]!.split("(")[0]!;
  expect(tokens(overrides)).toEqual([...OPERATION_OVERRIDABLE]);
});

test("the environment map covers literal settings and control plane defaults", () => {
  const section = spec.split("## Environment Variables")[1]!.split("### Gateway Settings")[0]!;
  const [control, gateway] = section.split("### Data Plane");
  const config = readFileSync("control-plane/src/config.ts", "utf8");
  const settings = new Set(tokens(control!));
  for (const [, name] of config.matchAll(/(?:process\.env\.|(?:intFromEnv|boolFromEnv|required)\(\s*")([A-Z][A-Z_0-9]+)/g)) {
    expect(settings, name).toContain(name!);
  }
  const defaults = new Map(control!.split("\n").filter(line => line.startsWith("| `")).map(line => {
    const [, name, value] = line.split("|");
    return [tokens(name!)[0], tokens(value!)[0]];
  }));
  for (const [, name, raw] of config.matchAll(/(?:int|bool)FromEnv\(\s*"(\w+)",\s*(true|false|[\d_]+(?:\s*\*\s*[\d_]+)*)\s*,?\s*\)/g)) {
    const expected = raw === "true" || raw === "false" ? Number(raw === "true")
      : raw!.replaceAll("_", "").split("*").reduce((n, factor) => n * Number(factor), 1);
    const [digits, unit] = defaults.get(name)?.split(" ") ?? [];
    const scale = unit === "MiB" ? 1024 ** 2 : unit === "KiB" ? 1024 : 1;
    expect(Number(digits?.replaceAll("_", "")) * scale, name).toBe(expected);
  }
  const rustSettings = new Set(tokens(gateway!));
  for (const path of new Bun.Glob("**/*.rs").scanSync("data-plane-rust/src")) {
    if (/^tests[\\/]/.test(path)) continue;
    const source = readFileSync("data-plane-rust/src/" + path, "utf8");
    for (const [, name] of source.matchAll(/env::var(?:_os)?\("([A-Z][A-Z_0-9]+)"/g)) {
      expect(rustSettings, name).toContain(name!);
    }
  }
});

test("the management map covers each method and path in both directions", () => {
  const section = spec.split("## Control-Plane Endpoint Map")[1]!.split("## Data-Plane Endpoint Map")[0]!;
  const documented = new Set<string>();
  for (const line of section.split("\n")) {
    if (!/^\| (GET|POST|DELETE|PUT|PATCH)/.test(line)) continue;
    const [, methods, paths] = line.split("|");
    for (const path of tokens(paths!).filter(p => p.startsWith("/"))) {
      for (const method of methods!.match(/[A-Z]+/g)!) documented.add(method + " " + path);
    }
  }
  const actual = createRouter().list().map(r => r.method + " " + r.pattern);
  expect([...documented].sort()).toEqual(actual.sort());
});

test("all migrations are registered once in order and the generated wire module is current", () => {
  const files = readdirSync("control-plane/migrations").filter(f => f.endsWith(".sql"));
  expect(MIGRATIONS.map(m => m.file).sort()).toEqual(files.sort());
  expect(MIGRATIONS.map(m => m.version)).toEqual(files.map((_,i) => i+1));
  expect(readFileSync("data-plane-rust/src/wire.rs","utf8").replaceAll("\r\n","\n")).toBe(rustWire());
});

test("every advertised capability, rollout and membership combination agrees with the Lean model", async () => {
  const cp = makeCp();
  try {
    const replica = cp.instances.find(i => i.token === cp.token)!;
    const vectors = readFileSync("test/poll-vectors.txt","utf8").trim().split(/\r?\n/);
    expect(vectors).toHaveLength(12);
    for (const vector of vectors) {
      const [mode, supported, pinned, version] = vector.split(" ");
      cp.app.db.run("INSERT OR REPLACE INTO poll_rollout(environment,revision,mode,pinned_json) VALUES('dev',1,?,?)",
        [mode!,JSON.stringify(pinned === "true" ? [replica.id] : [])]);
      const { payload } = await poll(cp, { rawBody: JSON.stringify({
        wireVersion: 8, acceptsPollVersion: supported === "true" ? 9 : undefined,
        instance: {runId:"model",activeDigest:null},
      }) });
      expect(payload!.wireVersion).toBe(Number(version));
    }
  } finally { cp.close(); }
});
