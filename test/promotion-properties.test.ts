import { expect, test } from "bun:test";
import { mergePromotedPolicy, type StageUnit } from "../control-plane/src/promotion.ts";

// Exhaust all three-unit combinations. Each source unit is missing, old or changed.
// Each destination is absent, seeded or local. Include null to exercise explicit disabling.
test("promotion preserves local overrides and converges independently of enumeration order", () => {
  for (let pattern = 0; pattern < 9 ** 3; pattern++) {
    const source = new Map<string, unknown>();
    const target = new Map<string, StageUnit>();
    const expected = new Map<string, StageUnit>();
    let bits = pattern;
    for (const key of ["cors", "rewrite", "auth.subscriptionKey"]) {
      const upstream = bits % 3;
      const downstream = Math.floor(bits / 3) % 3;
      bits = Math.floor(bits / 9);
      if (upstream) source.set(key, upstream === 1 ? { enabled: true } : null);
      if (downstream) target.set(key, {
        value: { enabled: true }, origin: downstream === 1 ? "seeded" : "local",
        seededFrom: downstream === 1 ? "dev" : null,
      });
      if (downstream === 2) expected.set(key, target.get(key)!);
      else if (upstream) expected.set(key, { value: source.get(key), origin: "seeded", seededFrom: "dev" });
    }
    const result = mergePromotedPolicy(source, target, "dev", "test");
    expect(result.units).toEqual(expected);
    const reverse = mergePromotedPolicy(new Map([...source].reverse()), new Map([...target].reverse()), "dev", "test");
    expect(reverse.units).toEqual(expected);
    const again = mergePromotedPolicy(source, result.units, "dev", "test");
    expect(again.units).toEqual(expected);
    expect([...again.create, ...again.update, ...again.remove]).toHaveLength(0);
  }
});
