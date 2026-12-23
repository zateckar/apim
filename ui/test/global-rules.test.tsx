import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { RuleImpact } from "../../shared/global-rules.ts";
import { callLimits } from "../src/api.ts";
import { appliedRuleChip } from "../src/lib/status.ts";
import { ImpactReport, overruledByUnit, ruleFlags } from "../src/portal/global-rules.tsx";

/**
 * What an administrator is told before a global rule changes, and what an owner is told about a
 * setting of theirs that a rule holds down (api-policy-controls).
 */

const units = [
  { key: "timeoutMs", title: "Timeout" },
  { key: "headers.request", title: "Request headers" },
  { key: "auth.jwt", title: "Validate JWT" },
];
const nothing: RuleImpact = {
  apis: 12, changed: 0, conflicts: [], callers: [], skipped: [], overruled: [], shadowed: [], notes: [], needsConfirmation: false,
};
const said = (impact: Partial<RuleImpact>) =>
  renderToStaticMarkup(<ImpactReport impact={{ ...nothing, ...impact }} environment="dev" units={units} />).replace(/<[^>]+>/g, "");
const orders = { resourceId: "a", resourceName: "Orders v1" };

describe("what a change to a rule would do", () => {
  test("a change nobody notices says so", () => {
    expect(said({})).toBe("None of the 12 resources in DEV runs a different policy after this.");
  });

  test("callers that need no credential are named apart from callers that need another one", () => {
    const text = said({ changed: 2, callers: [{ ...orders, how: "open" }, { resourceId: "b", resourceName: "Stock v1", how: "changed" }] });
    expect(text).toContain("1 resource could be called without any credential.Orders v1");
    expect(text).toContain("The callers of 1 resource will have to authenticate differently.Stock v1");
  });

  test("a refusal names the resource and the reason", () => {
    expect(said({ conflicts: [{ ...orders, errors: ["retries needs a pool"] }] })).toContain("Orders v1 · retries needs a pool");
  });

  test("a resource with two overruled settings is counted once and both are listed", () => {
    const entry = { ...orders, ruleUnit: "headers.request", why: "fixed" as const, unit: "headers.request" };
    const text = said({ overruled: [{ ...entry, label: "header X-User" }, { ...entry, label: "header X-Trace" }] });
    expect(text).toContain("1 resource set something");
    expect(text).toContain("header X-User, by Request headers");
    expect(text).toContain("header X-Trace, by Request headers");
  });

  test("a long list is cut and says how much is left", () => {
    const callers = Array.from({ length: 11 }, (_, i) => ({ resourceId: `r${i}`, resourceName: `API ${i}`, how: "open" as const }));
    expect(said({ callers })).toContain("and 3 more");
  });

  test("a rule that loses to a later one names it", () => {
    expect(said({ shadowed: [{ unit: "timeoutMs", label: "timeout", by: "timeoutMs" }] })).toContain("loses to the later rule Timeout");
    expect(said({ shadowed: [{ unit: "timeoutMs", label: "timeout", by: null }] })).toContain("loses to the platform");
  });

  test("DELETE carries its flags in the address, and none when there are none", () => {
    expect(ruleFlags({ dryRun: true })).toBe("&dryRun=1");
    expect(ruleFlags({ confirm: true })).toBe("&confirm=1");
    expect(ruleFlags({})).toBe("");
  });
});

describe("one API under the rules", () => {
  test("each of its policies says which part does not run, and why", () => {
    const by = overruledByUnit(
      [
        { unit: "headers.request", label: "header X-User", ruleUnit: "headers.request", why: "fixed" },
        { unit: "headers.request", label: "header X-Trace", ruleUnit: "headers.request", why: "fixed" },
        { unit: "timeoutMs", label: "timeoutMs", ruleUnit: "timeoutMs", why: "limit" },
      ],
      units,
    );
    expect(by["headers.request"]).toBe(
      "header X-User is decided by the global rule Request headers, so it does not run. " +
        "header X-Trace is decided by the global rule Request headers, so it does not run.",
    );
    expect(by.timeoutMs).toBe("This value is not as strict as the global rule Timeout, so it does not run.");
  });

  test("an exception is never drawn as the rule applying normally", () => {
    expect(appliedRuleChip("applies", false).label).toBe("Applies");
    expect(appliedRuleChip("applies", true).tone).toBe("warn");
    expect(appliedRuleChip("off", true).label).toBe("Exception: off");
  });

  test("one limit and several read the same way", () => {
    expect(callLimits({ rateLimit: { calls: 5, periodSec: 1 } }, "rateLimit")).toEqual([{ calls: 5, periodSec: 1 }]);
    expect(callLimits({ quota: [{ calls: 1, periodSec: 60 }, { calls: 9, periodSec: 600 }] }, "quota")).toHaveLength(2);
    expect(callLimits(null, "quota")).toEqual([]);
  });
});
