/** Response assertions are independent of request credentials and of the transport. */
export interface Expectations {
  status: number;
  header?: string;
  // Required response fields form a small structural schema, using RFC 6901 paths.
  fields?: Record<string, "boolean" | "string" | "number" | "null" | "array" | "object">;
  equals?: Record<string, string | boolean | number | null>;
}

export interface SavedCheck {
  id: string;
  collection: string;
  name: string;
  operationId: string;
  environment: string;
  schedule: "manual" | "hourly" | "promotion";
  expected: Expectations;
  pathParams: Record<string, string>;
  last: CheckOutcome | null;
}

export interface CheckOutcome {
  at: string;
  status: number | null;
  durationMs: number | null;
  failures: string[];
}

/**
 * A number past 2^53 - 1 is not the one that was written: JSON.parse gives its neighbours the same value, so
 * 9007199254740993 passed for 9007199254740992 (review 2027-01-01). Neither side of a comparison may be one.
 */
function exact(value: number): boolean {
  return Math.abs(value) <= Number.MAX_SAFE_INTEGER;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function validExpectations(value: unknown): value is Expectations {
  if (!record(value) || typeof value.status !== "number" || !Number.isInteger(value.status) ||
    value.status < 100 || value.status > 599 || Object.keys(value).some(k => !["status","header","fields","equals"].includes(k))) return false;
  if (value.header !== undefined && (typeof value.header !== "string" || !/^[a-zA-Z0-9-]{1,80}$/.test(value.header))) return false;
  for (const kind of ["fields","equals"]) {
    const rules = value[kind];
    if (rules === undefined) continue;
    if (!record(rules) || Object.keys(rules).length > 32) return false;
    for (const [pointer, expected] of Object.entries(rules)) {
      if ((pointer && !pointer.startsWith("/")) || pointer.length > 200 || /~(?![01])/.test(pointer)) return false;
      if (kind === "fields") {
        if (typeof expected !== "string" || !["boolean","string","number","null","array","object"].includes(expected)) return false;
      } else if (expected !== null && typeof expected !== "string" && typeof expected !== "boolean" &&
                 !(typeof expected === "number" && exact(expected))) return false;
    }
  }
  return true;
}

function read(root: unknown, path: string): unknown {
  let value = root;
  if (path === "") return root;
  for (const p of path.slice(1).split("/")) {
    const key = p.replaceAll("~1","/").replaceAll("~0","~");
    if (value === null || typeof value !== "object" || !Object.hasOwn(value, key)) return undefined;
    if (Array.isArray(value) && !/^(0|[1-9][0-9]*)$/.test(key)) return undefined;
    value = (value as Record<string,unknown>)[key];
  }
  return value;
}

export function evaluate(expected: Expectations, status: number | null, headers: Record<string,string>, body: string | null, truncated: boolean) {
  const failures: string[] = [];
  if (status !== expected.status) failures.push("HTTP status");
  if (expected.header && !Object.keys(headers).some(h => h.toLowerCase() === expected.header!.toLowerCase())) failures.push("Missing header");
  if (expected.fields || expected.equals) {
    if (truncated || body === null) return [...failures, "Incomplete response"];
    let json;
    try { json = JSON.parse(body); } catch { return [...failures, "Invalid JSON"]; }
    for (const [path, type] of Object.entries(expected.fields ?? {})) {
      const actual = read(json, path);
      if ((Array.isArray(actual) ? "array" : actual === null ? "null" : typeof actual) !== type) failures.push("Type at " + (path || "root"));
    }
    for (const [path, value] of Object.entries(expected.equals ?? {})) {
      const actual = read(json, path);
      if (typeof value === "number" && typeof actual === "number" && !exact(actual)) {
        failures.push("Number too large to compare at " + (path || "root"));
      } else if (actual !== value) failures.push("Value at " + (path || "root"));
    }
  }
  return failures;
}
