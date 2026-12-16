import { describe, expect, test } from "bun:test";
import { NAME_PATTERN, nameError, versionError, httpUrlError, integerError, migrationDateError, promotionTimeError } from "../src/lib/form-validation";

describe("form constraints before submission", () => {
  test("native patterns compile with browser Unicode sets semantics", () => {
    const native = new RegExp(`^(?:${NAME_PATTERN})$`, "v");
    expect(native.test("checkout-api")).toBe(true);
    expect(native.test("bad/name")).toBe(false);
  });
  test("versions accept only the positive integer v series", () => {
    for (const version of ["v1", "v2", "v123", `v${"9".repeat(31)}`]) expect(versionError(version)).toBeNull();
    for (const version of ["", "XXX", "V1", "v0", "v01", "v1.0", "v-2", "2024-01", " v2", `v${"9".repeat(32)}`]) expect(versionError(version)).not.toBeNull();
  });
  test("slugs and URLs explain invalid input", () => {
    expect(nameError("checkout-api")).toBeNull();
    for (const name of ["a", "Checkout", "has spaces", "-leading", "a".repeat(62)]) expect(nameError(name)).not.toBeNull();
    for (const url of ["http://localhost:8080", "https://backend.internal/path"]) expect(httpUrlError(url)).toBeNull();
    for (const url of ["", "backend.internal", "ftp://files.example.com", "https://user:pass@example.com"]) expect(httpUrlError(url)).not.toBeNull();
    expect(httpUrlError("", true)).toBeNull();
  });
  test("integer bounds reject fractions and non-finite values", () => {
    for (const value of [0, 1.5, 101, NaN, Infinity]) expect(integerError(value, 1, 100)).not.toBeNull();
    expect(integerError(1, 1, 100)).toBeNull();
    expect(integerError(100, 1, 100)).toBeNull();
  });
});

describe("portal calendar boundaries", () => {
  test("promotion accepts an empty schedule and both inclusive local time limits", () => {
    const local = "2026-07-12T12:15";
    const due = new Date(local).getTime();
    const month = 30 * 86_400_000;
    expect(promotionTimeError("")).toBeNull();
    expect(promotionTimeError(local, due - 59_999)).toMatch(/minute/);
    expect(promotionTimeError(local, due - 60_000)).toBeNull();
    expect(promotionTimeError(local, due - month)).toBeNull();
    expect(promotionTimeError(local, due - month - 1)).toMatch(/30 days/);
    expect(promotionTimeError("2026-02-29T10:00")).toMatch(/existing/);
    expect(promotionTimeError("invalid")).toMatch(/existing/);
  });

  test("migration uses the next UTC date even immediately before midnight", () => {
    const midnight = Date.parse("2028-02-29T00:00:00Z");
    expect(migrationDateError("2028-02-29", midnight - 1)).toBeNull();
    expect(migrationDateError("2028-02-29", midnight)).toMatch(/UTC/);
    for (const invalid of ["", "2028-02-28", "2028-02-30", "2028-04-31", "2028-03-1"]) {
      expect(migrationDateError(invalid, midnight)).not.toBeNull();
    }
  });
});
