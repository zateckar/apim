import { describe, expect, test } from "bun:test";
import { canonicalJson } from "../shared/canonical.ts";
import { EFFECTS, type Atom } from "../shared/policy-effects.ts";
import { resolvePolicy, sameEffect, withoutRepeats, type GlobalRule, type OwnerMay, type PolicyLevels } from "../shared/policy-resolve.ts";
import { parseOperationUnitKey, POLICY_UNITS, validateDocument, type PolicyUnitKey } from "../shared/policy.ts";
import { KEY, limit, OPERATIONS, VALUES } from "./policy-samples.ts";

/**
 * The layered rules (api-policy-controls, "Resolve policy rules by level, then by order"). The named
 * cases are the collisions the design was drawn from; the pairs and the generated sets are there for
 * the ones nobody thought of.
 */
let nextId = 0;
const rule = (unit: string, value: unknown, ownerMay: OwnerMay = "fixed"): GlobalRule => ({ id: `g${nextId++}`, unit, value, ownerMay });
const resolve = (global: GlobalRule[], own: Record<string, unknown> = {}, more: Partial<PolicyLevels> = {}) =>
  resolvePolicy({ global, own, kind: "rest", ...more });

describe("rules meet by effect, not by spelling", () => {
  test("X-User is X-user and is not X-Users", () => {
    const same = resolve([rule("headers.request", { set: { "X-User": "global" } })], { "headers.request": { set: { "x-user": "own" } } });
    expect(same.document["headers.request"]).toEqual({ set: { "X-User": "global" } });
    expect(same.overruled).toMatchObject([{ unit: "headers.request", label: "header x-user", why: "fixed" }]);

    const other = resolve([rule("headers.request", { set: { "X-User": "global" } })], { "headers.request": { set: { "X-Users": "own" } } });
    expect(other.document["headers.request"]).toEqual({ set: { "X-User": "global", "X-Users": "own" } });
    expect(other.overruled).toEqual([]);
  });

  test("a default written out is the same rule as one left out", () => {
    const rules = [rule("auth.subscriptionKey", KEY)];
    const { overruled } = resolve(rules, { "auth.subscriptionKey": { in: "header", name: "x-api-key", forwardCredentials: false } });
    expect(overruled).toEqual([]);
    expect(sameEffect("ipAllow", ["10.1.2.3/8"], ["10.0.0.0/8", "10.4.0.0/16"])).toBe(true);
    expect(withoutRepeats({ "auth.subscriptionKey": { name: "X-API-KEY", in: "header" }, timeoutMs: 5 }, rules)).toEqual({ timeoutMs: 5 });
  });

  test("a whole repeated list names every header, and two different removals both apply", () => {
    const { document } = resolve([rule("headers.request", { remove: ["X-Internal"] })], { "headers.request": { remove: ["x-internal", "X-Debug"] } });
    expect(document["headers.request"]).toEqual({ remove: ["X-Internal", "X-Debug"] });
  });

  test("two appends to one header both arrive, and two cookies do not become one", () => {
    const append = (name: string, text: string) => ({ append: { [name]: text } });
    expect(resolve([rule("headers.response", append("Link", "a"))], { "headers.response": append("link", "b") }).document["headers.response"]).toEqual(append("Link", "a, b"));
    expect(resolve([rule("headers.response", append("Set-Cookie", "a=1"))], { "headers.response": append("Set-Cookie", "b=2") }).overruled).toHaveLength(1);
  });

  test("a rule meets another unit that writes the same header", () => {
    const backend = { type: "api-key", credentialRef: "x", in: "header", name: "x-USER" };
    const removed = resolve([rule("headers.request", { remove: ["X-User"] })], { backendAuth: backend });
    expect(removed.document.backendAuth).toBeUndefined();
    expect(removed.overruled).toMatchObject([{ unit: "backendAuth", ruleUnit: "headers.request" }]);
    const cors = resolve([rule("cors", { origins: ["https://a.example"] })], { "headers.response": { set: { "Access-Control-Allow-Origin": "*", "X-Ok": "1" } } });
    expect(cors.document["headers.response"]).toEqual({ set: { "X-Ok": "1" } });
  });

  test("two global rules the gateway can honour together both stand", () => {
    const cors = rule("cors", { origins: ["https://a.example"] });
    const header = rule("headers.response", { set: { "Access-Control-Allow-Origin": "*" } });
    expect(resolve([cors, header]).document).toMatchObject({ cors: cors.value as object, "headers.response": header.value as object });
    expect(resolve([header, cors]).document["headers.response"]).toBeUndefined();
    // A token check and introspection ask two questions about one token, so neither switches the other off.
    const token = [rule("auth.jwt", { issuerRef: "corp" }), rule("auth.introspection", { issuerRef: "corp" })];
    expect(Object.keys(resolve(token).document).sort()).toEqual(["auth.introspection", "auth.jwt"]);
    expect(Object.keys(resolve([token[0]!], { "auth.introspection": { issuerRef: "corp" } }).document).sort()).toEqual(["auth.introspection", "auth.jwt"]);
    expect(resolve([rule("auth.jwt", { issuerRef: "corp" })], { "auth.basic": { credentialRef: "x" } }).overruled).toHaveLength(1);
  });

  test("a value a global rule removes cannot be copied out under another name", () => {
    const own = { "headers.request": { set: { "X-Copy": "${header.X-User}", "X-Fine": "1" } } };
    const { document, overruled } = resolve([rule("headers.request", { remove: ["X-User"] })], own);
    expect(document["headers.request"]).toEqual({ remove: ["X-User"], set: { "X-Fine": "1" } });
    expect(overruled).toMatchObject([{ label: "header X-Copy" }]);
    expect(resolve([rule("auth.subscriptionKey", KEY)], { "headers.request": { set: { "X-Copy": "${header.x-api-key}" } } }).overruled).toHaveLength(1);
  });

  test("a JSON pointer meets its parents, its children and a rename that lands on it", () => {
    const global = [rule("transform", { reshape: { remove: ["/secret"] } })];
    for (const reshape of [{ set: { "/secret/deep": 1 } }, { rename: { "/other": "secret" } }, { set: { "/secret": 1 } }]) {
      expect(resolve(global, { transform: { reshape } }).overruled).toHaveLength(1);
    }
    expect(resolve(global, { transform: { reshape: { remove: ["/secrets"] } } }).document.transform).toEqual({ reshape: { remove: ["/secret", "/secrets"] } });
    const other = resolve(global, { transform: { reshape: { select: "/data", set: { "/a": 1 } } } });
    expect(other.document.transform).toEqual({ reshape: { remove: ["/secret"] } });
  });
});

describe("what an owner may do", () => {
  test("fixed, stricter and replace on one number", () => {
    const at = (may: OwnerMay, own: number) => resolve([rule("timeoutMs", 5000, may)], { timeoutMs: own });
    expect([at("fixed", 1000).document.timeoutMs, at("fixed", 1000).overruled.length]).toEqual([5000, 1]);
    expect([at("stricter", 1000).document.timeoutMs, at("stricter", 1000).overruled.length]).toEqual([1000, 0]);
    expect([at("stricter", 9000).document.timeoutMs, at("stricter", 9000).overruled[0]!.why]).toEqual([5000, "limit"]);
    expect([at("replace", 9000).document.timeoutMs, at("replace", 9000).overruled.length]).toEqual([9000, 0]);
  });

  test("limits of different periods are both kept, and replacing replaces the unit", () => {
    const both = resolve([rule("auth.subscriptionKey", KEY), rule("rateLimit", limit(100), "stricter")], { rateLimit: limit(1000, 3600) });
    expect(both.document.rateLimit as unknown).toEqual([limit(100), limit(1000, 3600)]);
    expect(resolve([rule("auth.subscriptionKey", KEY), rule("rateLimit", limit(100), "replace")], { rateLimit: limit(1000, 3600) }).document.rateLimit).toEqual(limit(1000, 3600) as never);
  });

  test("a token check adds scopes, never an issuer or an audience", () => {
    const global = [rule("auth.jwt", { issuerRef: "corp", requiredScopes: ["read"] }, "stricter")];
    expect(resolve(global, { "auth.jwt": { issuerRef: "corp", requiredScopes: ["write"] } }).document["auth.jwt"]).toEqual({ issuerRef: "corp", requiredScopes: ["read", "write"] });
    const wider = resolve(global, { "auth.jwt": { issuerRef: "corp", audience: ["anything"], forwardCredentials: true } });
    expect(wider.document["auth.jwt"]).toEqual({ issuerRef: "corp", requiredScopes: ["read"] });
    expect(wider.overruled.map((entry) => entry.label).sort()).toEqual(["forwarding the token", "token audience"]);
    const elsewhere = resolve(global, { "auth.jwt": { issuerRef: "mine", requiredScopes: ["write"] } });
    expect(elsewhere.document["auth.jwt"]).toEqual({ issuerRef: "corp", requiredScopes: ["read"] });
    expect(elsewhere.overruled).toHaveLength(2);
  });

  test("a replacement that cannot stand leaves the rule it was to replace", () => {
    const global = [rule("auth.basic", { credentialRef: "corp" }), rule("auth.jwt", { issuerRef: "corp", headerName: "X-Token" }, "replace")];
    const { document } = resolve(global, { "auth.jwt": { issuerRef: "mine", requiredScopes: ["a"] } });
    expect(document["auth.jwt"]).toEqual({ issuerRef: "corp", headerName: "X-Token" });
  });

  test("addresses and certificate lists intersect, and nothing in common keeps the global one", () => {
    const at = (own: string[]) => resolve([rule("ipAllow", ["10.0.0.0/8"], "stricter")], { ipAllow: own });
    expect(at(["10.1.0.0/16"]).document.ipAllow).toEqual(["10.1.0.0/16"]);
    expect([at(["10.1.0.0/16", "192.168.0.0/16"]).document.ipAllow, at(["10.1.0.0/16", "192.168.0.0/16"]).overruled.length]).toEqual([["10.1.0.0/16"], 1]);
    expect([at(["192.168.0.0/16"]).document.ipAllow, at(["192.168.0.0/16"]).overruled.length]).toEqual([["10.0.0.0/8"], 1]);
  });

  test("blocking validation covers the parts the rule did not spell out", () => {
    const global = [rule("validate", { request: "blocking" }, "stricter")];
    const { document, overruled } = resolve(global, { validate: { request: "blocking", body: false, response: "warning", sample: { rate: 0.1 } } });
    expect(document.validate).toEqual({ request: "blocking", response: "warning", sample: { rate: 0.1 } });
    expect(overruled.map((entry) => entry.label)).toEqual(["validation of the body"]);
  });
});

describe("operations and order", () => {
  test("one operation's setting cannot get around a global rule", () => {
    const global = [rule("validate", { request: "blocking" }, "stricter"), rule("timeoutMs", 5000, "stricter")];
    const { document, overruled } = resolve(global, {
      timeoutMs: 1000,
      'operations["a"].validate': { request: "disabled", downgradeReason: "legacy caller" },
      'operations["a"].timeoutMs': 200_000,
      'operations["b"].timeoutMs': 3000,
    });
    expect(document['operations["a"].validate']).toEqual({ request: "blocking" });
    expect(document['operations["a"].timeoutMs']).toBe(5000);
    expect(document['operations["b"].timeoutMs']).toBe(3000);
    expect(document.timeoutMs).toBe(1000);
    expect(overruled.map((entry) => entry.unit)).toEqual(['operations["a"].validate', 'operations["a"].timeoutMs']);
  });

  test("a later global rule wins over an earlier one, and says so", () => {
    const [first, second] = [rule("headers.response", { set: { "X-A": "1", "X-B": "1" } }), rule("headers.response", { set: { "x-a": "2" } })];
    const { document, shadowed } = resolve([first, second]);
    expect(document["headers.response"]).toEqual({ set: { "X-B": "1", "x-a": "2" } });
    expect(shadowed).toEqual([{ rule: first.id, label: "header X-A", by: second.id }]);
    expect(resolve([second, first]).document["headers.response"]).toEqual({ set: { "X-A": "1", "X-B": "1" } });
  });

  test("a stored rule that cannot be read costs itself and nothing else", () => {
    const { document, skipped } = resolve([rule("ipAllow", 5), rule("timeoutMs", 5000)], { cors: { origins: ["*"] } });
    expect(document).toEqual({ timeoutMs: 5000, cors: { origins: ["*"] } } as never);
    expect(skipped).toMatchObject([{ unit: "ipAllow", reason: expect.stringContaining("cannot be read") }]);
  });

  test("the platform's units stand above both", () => {
    const platform = { "auth.subscriptionKey": { ...KEY, forwardCredentials: true } };
    const { document, shadowed, overruled } = resolve([rule("auth.subscriptionKey", { in: "query", name: "key" })], { "auth.subscriptionKey": KEY }, { platform });
    expect(document["auth.subscriptionKey"]).toEqual(platform["auth.subscriptionKey"] as never);
    expect([shadowed[0]!.by, overruled.length]).toEqual([null, 0]);
  });

  test("a rule that cannot run on the API is left out by name, whatever order the rules are in", () => {
    const soap = rule("errorFormat", { shape: "soap-fault" });
    const counted = rule("rateLimit", limit(10));
    expect(resolve([soap, counted]).skipped.map((entry) => entry.rule)).toEqual([soap.id, counted.id]);
    const { document, skipped } = resolve([soap, counted, rule("auth.subscriptionKey", KEY)]);
    expect(skipped).toMatchObject([{ rule: soap.id, reason: expect.stringContaining("soap-fault") }]);
    expect(document.rateLimit).toEqual(limit(10) as never);
  });

  test("what is off does not apply, and nothing combined is returned as it was written", () => {
    expect(resolve([], { timeoutMs: 5, disabled: ["timeoutMs"] }).document).toEqual({});
    const written = { "headers.request": { skip: { b: "1" }, set: { B: "2" }, remove: ["B"] } };
    expect(resolve([rule("timeoutMs", 9)], written).document["headers.request"]).toBe(written["headers.request"] as never);
  });
});

// ------------------------------------------------------------------ every pair, and many at once

const own = (unit: string, value: unknown) => validateDocument({ [unit]: value }, { kind: "rest" }).filter((problem) => !problem.includes("subscription")).length === 0;

const splitOf = (unit: string, value: unknown): Atom[] => EFFECTS[unit as PolicyUnitKey].split(value);
const meets = (a?: string[], b?: string[]) => a?.some((name) => b?.includes(name)) ?? false;

/** Everything the levels promise about one result, checked from the outside. */
function check(levels: PolicyLevels) {
  const result = resolvePolicy(levels);
  const say = () => canonicalJson({ levels, result });
  expect(canonicalJson(resolvePolicy(structuredClone(levels)))).toBe(canonicalJson(result));

  const ran = levels.global.filter((entry) => !result.skipped.some((skip) => skip.rule === entry.id));
  for (const entry of ran) {
    if (entry.ownerMay === "replace") continue;
    for (const promised of splitOf(entry.unit, entry.value)) {
      if (result.shadowed.some((shadow) => shadow.rule === entry.id && shadow.label === promised.label)) continue;
      const places = [entry.unit, ...Object.keys(result.document).filter((key) => parseOperationUnitKey(key)?.unit === entry.unit && !promised.target.startsWith("always."))];
      for (const place of places) {
        if (place !== entry.unit && (entry.unit === "rateLimit" || entry.unit === "quota")) continue;
        const held = result.document[place] === undefined ? undefined : splitOf(entry.unit, result.document[place]).find((atom) => atom.target === promised.target);
        if (!held) {
          // Warning-mode sampling goes when an owner makes the direction blocking, which is stricter.
          if (promised.target === "sample") continue;
          throw new Error(`lost ${entry.unit} ${promised.target} at ${place}: ${say()}`);
        }
        if (held.key === promised.key) continue;
        const effects = EFFECTS[entry.unit as PolicyUnitKey];
        const appended = effects.merge && canonicalJson(held.value).includes((promised.value as { append?: string }).append ?? "\n");
        const stricter = entry.ownerMay === "stricter" && effects.tighten?.(promised.target, promised.value, held.value);
        const kept = stricter !== undefined && stricter !== false && stricter !== null && canonicalJson(stricter) === canonicalJson(held.value);
        if (!appended && !kept) throw new Error(`weakened ${entry.unit} ${promised.target} at ${place}: ${say()}`);
      }
      // Nothing the API wrote touches the same thing from another unit.
      for (const [key, value] of Object.entries(result.document)) {
        const unit = parseOperationUnitKey(key)?.unit ?? key;
        if (unit === entry.unit || levels.own[key] === undefined || levels.global.some((other) => other.unit === unit)) continue;
        for (const atom of splitOf(unit, value)) {
          if (meets(atom.touches, promised.touches) || meets(atom.reads, promised.hides)) throw new Error(`${key} undoes ${entry.unit}: ${say()}`);
        }
      }
    }
  }
  // What the owner wrote and was not told about is there.
  for (const [key, value] of Object.entries(levels.own)) {
    if (result.overruled.some((entry) => entry.unit === key)) continue;
    const unit = parseOperationUnitKey(key)?.unit ?? key;
    const there = result.document[key] === undefined ? [] : splitOf(unit, result.document[key]);
    for (const atom of splitOf(unit, value)) {
      if (!there.some((held) => held.target === atom.target)) {
        if (atom.target === "sample" || (key !== unit && atom.target.startsWith("always."))) continue;
        throw new Error(`silently dropped ${key} ${atom.target}: ${say()}`);
      }
    }
  }
  const alone = new Set(validateDocument(resolvePolicy({ ...levels, global: [] }).document, { kind: levels.kind, operations: levels.operations, resolved: true }));
  const problems = validateDocument(result.document, { kind: levels.kind, operations: levels.operations, resolved: true }).filter((problem) => !alone.has(problem));
  if (problems.length > 0) throw new Error(`invalid: ${problems[0]} ${say()}`);
  return result;
}

describe("combinations", () => {
  test("every value of every unit has the same effect after it is split and joined", () => {
    expect(Object.keys(EFFECTS).sort()).toEqual([...POLICY_UNITS].sort());
    for (const unit of POLICY_UNITS) {
      for (const value of VALUES[unit]) {
        const again = EFFECTS[unit].join(splitOf(unit, value));
        expect({ unit, same: sameEffect(unit, value, again) }).toEqual({ unit, same: true });
      }
    }
  });

  test("every pair of units, global over global and global over the API's own", () => {
    let pairs = 0;
    for (const above of POLICY_UNITS) for (const below of POLICY_UNITS) {
      for (const first of VALUES[above]) for (const second of VALUES[below]) {
        for (const may of ["fixed", "stricter", "replace"] as const) {
          check({ global: [rule(above, first, may)], own: own(below, second) ? { [below]: second } : {}, kind: "rest", operations: OPERATIONS });
          pairs++;
        }
        check({ global: [rule(below, second), rule(above, first)], own: {}, kind: "soap" });
      }
    }
    expect(pairs).toBeGreaterThan(14_000);
  });

  test("random sets of rules at every level", () => {
    let state = 0x2f6e2b1;
    const random = (below: number) => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return Math.floor((state / 2 ** 32) * below);
    };
    const pick = <T>(items: readonly T[]) => items[random(items.length)]!;
    for (let round = 0; round < 4000; round++) {
      const global = Array.from({ length: random(7) }, () => {
        const unit = pick(POLICY_UNITS);
        return rule(unit, pick(VALUES[unit]), pick(["fixed", "stricter", "replace"] as const));
      });
      const mine: Record<string, unknown> = {};
      for (let n = random(6); n > 0; n--) {
        const unit = pick(POLICY_UNITS);
        const value = pick(VALUES[unit]);
        if (own(unit, value)) mine[unit] = value;
      }
      for (const unit of ["validate", "timeoutMs", "rewrite", "cache", "rateLimit"] as const) {
        const value = pick(VALUES[unit]);
        if (random(5) === 0 && !(unit === "validate" && "always" in (value as object))) mine[`operations["${pick(["a", "b"])}"].${unit}`] = value;
      }
      const levels: PolicyLevels = { global, own: mine, kind: pick(["rest", "soap", "mcp"]), operations: OPERATIONS };
      const result = check(levels);
      // Taking the answer as the API's own rules changes nothing, once appends have been appended.
      const appends = canonicalJson(levels).includes('"append"');
      const lists = Array.isArray(result.document.rateLimit) || Array.isArray(result.document.quota);
      if (!appends && !lists && result.skipped.length === 0) {
        const again = resolvePolicy({ ...levels, own: result.document });
        if (canonicalJson(again.document) !== canonicalJson(result.document) && !global.some((entry) => entry.ownerMay === "replace")) {
          throw new Error(`not settled: ${canonicalJson({ levels, first: result.document, second: again.document })}`);
        }
      }
    }
    // Four thousand rounds take two seconds alone and passed the default five on a busy machine.
  }, 30_000);
});
