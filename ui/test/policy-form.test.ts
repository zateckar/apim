import { describe, expect, test } from "bun:test";
import { POLICY_PHASES, UNIT_CATALOGUE } from "../../shared/policy.ts";
import { headerRulesOf, headerUnitOf, PHASES, summarize, unitsInPhase } from "../src/portal/PolicyForm.tsx";

/**
 * The policy form's two pure decisions: what a stored unit reads as, and what a collapsed row says.
 *
 * Both are worth asserting without a DOM because both used to be wrong in the same way — they
 * knew about `set` and `remove` and not about `append` and `skip`, so a unit doing three things
 * read as doing none and two of the four actions could only be edited through the raw JSON.
 */

describe("the pipeline sections", () => {
  test("head every phase a unit can declare, and only those", () => {
    expect(PHASES.map((phase) => phase.id)).toEqual([...POLICY_PHASES]);
  });

  test("every unit declares a phase the page heads and a position no other unit in it holds", () => {
    // The phase is a field of the unit's registry entry, so a new unit cannot be left unplaced —
    // but two units at one position would sort by accident, which is the order the page must not
    // claim.
    const headed = new Set<string>(PHASES.map((phase) => phase.id));
    for (const unit of UNIT_CATALOGUE) {
      expect(headed.has(unit.phase)).toBe(true);
      expect(Number.isFinite(unit.order)).toBe(true);
    }
    const positions = UNIT_CATALOGUE.map((unit) => `${unit.phase}:${unit.order}`);
    expect(new Set(positions).size).toBe(positions.length);
    const placed = PHASES.flatMap((phase) => unitsInPhase(UNIT_CATALOGUE, phase.id));
    expect(placed).toHaveLength(UNIT_CATALOGUE.length);
  });

  test("a catalogue entry from an older control plane is filed last under inbound, not dropped", () => {
    const legacy = [{ key: "x" }, { key: "y", phase: "inbound", order: 10 }] as never[];
    expect(unitsInPhase(legacy, "inbound").map((unit: { key: string }) => unit.key)).toEqual(["y", "x"]);
  });
});

describe("reading a header unit as a list of rules", () => {
  test("all four actions come back, in the order the gateway applies them", () => {
    const rules = headerRulesOf({
      skip: { "X-Default": "d" },
      append: { "X-Trace": "t" },
      set: { "X-Sub": "${subscription.name}" },
      remove: ["X-Internal"],
    });
    // The stored key order is whatever JSON.stringify happened to produce; the list is the
    // pipeline's order, because that is the thing the screen is claiming to show.
    expect(rules.map((rule) => rule.action)).toEqual(["remove", "set", "append", "skip"]);
    expect(rules[0]).toEqual({ action: "remove", name: "X-Internal", value: "" });
    expect(rules[3]).toEqual({ action: "skip", name: "X-Default", value: "d" });
  });

  test("an absent or empty unit is no rules rather than a crash", () => {
    expect(headerRulesOf(undefined)).toEqual([]);
    expect(headerRulesOf({})).toEqual([]);
  });

  test("a rule with no header name is dropped on the way back, and an untouched unit round-trips", () => {
    const stored = { remove: ["X-Internal"], set: { "X-Sub": "s" } };
    expect(headerUnitOf(headerRulesOf(stored))).toEqual(stored);

    // A row somebody is still filling in is not an instruction to the gateway.
    expect(
      headerUnitOf([
        { action: "set", name: "", value: "half-typed" },
        { action: "append", name: "X-Trace", value: "t" },
      ]),
    ).toEqual({ append: { "X-Trace": "t" } });
  });

  test("an action with nothing in it is omitted rather than written as an empty map", () => {
    // `{ set: {} }` and no `set` at all mean the same thing to the gateway and different things to
    // the workspace's Save, which compares documents to decide whether to cut a revision.
    expect(headerUnitOf([])).toEqual({});
    expect(headerUnitOf([{ action: "remove", name: "X-Internal", value: "" }])).toEqual({
      remove: ["X-Internal"],
    });
  });
});

describe("the collapsed row's summary", () => {
  test("counts every action that is present", () => {
    expect(
      summarize("headers.request", {
        remove: ["A", "B"],
        set: { C: "1" },
        append: { D: "2" },
        skip: { E: "3" },
      }),
    ).toBe("2 removed · 1 overwritten · 1 appended · 1 set if missing");
  });

  test("names only the actions in use, and says so when there are none", () => {
    expect(summarize("headers.response", { append: { "X-Trace": "t" } })).toBe("1 appended");
    // It used to read "0 sets · 0 removals" here, which counted two of the four and said nothing
    // about the unit being empty.
    expect(summarize("headers.response", {})).toBe("no rules");
  });

  test("a Kafka produce names its cluster, and says so when it has none", () => {
    expect(summarize("kafkaProduce", { clusterId: "lkc-1" })).toBe("cluster lkc-1");
    // The catalogue's default is an empty id; "clusterId " would read as a value.
    expect(summarize("kafkaProduce", { clusterId: "" })).toBe("no cluster");
  });
});
