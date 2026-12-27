import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { ApiError, answer, onSessionLost, refusal } from "../src/api";
import type { OperationState } from "../../shared/types.ts";
import { OperationList, ReadNotice } from "../src/components";
import { answered, failed, unread } from "../src/lib/async-state";
import { sameSentence } from "../src/lib/attention";
import { formatDuration } from "../src/lib/datetime";
import { attemptsNote, canCancelOperation, integrationEventChip, operationChip } from "../src/lib/status";
import { trendOf } from "../src/portal/dashboard";
import { pathParamsOf, retryAfterOf } from "../src/views/PlaygroundPanel";
import { chartSummary } from "../src/views/SyntheticsChart";
import { stripSummary, UptimeRow } from "../src/views/UptimeRow";
import { named } from "../src/views/UsageView";

/** The decisions of the portal's review of 2026-12-23. */

const SRC = join(import.meta.dir, "..", "src");
const read = (path: string) => readFileSync(join(SRC, path), "utf8").replaceAll("\r\n", "\n");
const walk = (dir: string): string[] =>
  readdirSync(join(SRC, dir)).flatMap((entry) => {
    const path = dir ? `${dir}/${entry}` : entry;
    return statSync(join(SRC, path)).isDirectory() ? walk(path) : /\.tsx?$/.test(entry) ? [path] : [];
  });

test("a call from the history brings back the object it was made for", () => {
  expect(pathParamsOf("/pets/{id}", "/sales/pets/v1/pets/42")).toEqual({ id: "42" });
  expect(pathParamsOf("/o/{a}/files/{b}.json", "/base/o/1%202/files/x%2Fy.json")).toEqual({ a: "1 2", b: "x/y" });
  expect(pathParamsOf("/", "/soap/v1")).toEqual({});
  expect(pathParamsOf("/pets/{id}", "/renamed/animals/42")).toEqual({});
});

describe("a refresh that fails (H8)", () => {
  const outage = new ApiError(503, "Service Unavailable", "down");
  test("keeps the last answer to the same question and says it failed", () => {
    expect(failed(answered("dev", [1]), "dev", outage, "down")).toEqual({ scope: "dev", data: [1], error: "down", cause: outage });
  });
  test("never puts one question's answer under another", () => {
    expect(failed(answered("dev", [1]), "test", outage, "down").data).toBeNull();
    expect(failed(unread("dev"), "dev", outage, "down").data).toBeNull();
  });
  test("drops what the reader may no longer see, or what is gone", () => {
    for (const status of [403, 404, 410]) {
      expect(failed(answered("dev", [1]), "dev", new ApiError(status, "", ""), "no").data).toBeNull();
    }
  });
  test("is announced with a way to try again, and says when older figures are on screen", () => {
    const base = { error: "down", cause: null, loading: false, reload: () => {} };
    expect(renderToStaticMarkup(<ReadNotice read={{ ...base, data: null }} />)).toContain("Try again");
    expect(renderToStaticMarkup(<ReadNotice read={{ ...base, data: null }} />)).not.toContain("last answer");
    expect(renderToStaticMarkup(<ReadNotice read={{ ...base, data: [] }} />)).toContain("last answer");
    expect(renderToStaticMarkup(<ReadNotice read={{ ...base, error: null, data: [] }} />)).toBe("");
  });

  /** The top-level arguments of the call whose `(` is at `from`. */
  function argumentsAt(text: string, from: number): string[] {
    const out: string[] = [];
    let depth = 0, start = from + 1, quote = "";
    for (let at = from; at < text.length; at++) {
      const char = text[at]!;
      if (quote) { if (char === quote && text[at - 1] !== "\\") quote = ""; continue; }
      if (char === '"' || char === "`") quote = char;
      else if ("([{".includes(char)) depth++;
      else if (")]}".includes(char)) {
        if (--depth === 0) { out.push(text.slice(start, at)); break; }
      } else if (char === "," && depth === 1) { out.push(text.slice(start, at)); start = at + 1; }
    }
    return out.map((arg) => arg.replace(/\/\/[^\n]*/g, "").trim()).filter(Boolean);
  }
  test("a read of one object or filter passes a scope, or the last one's answer would stay under it", () => {
    const CLOCKS = new Set(["tick", "reload", "updated"]);
    const offenders: string[] = [];
    let seen = 0;
    for (const path of walk("")) {
      const text = read(path);
      for (const match of text.matchAll(/(?<!function )\buseAsync(?:<[^(]*>)?\(/g)) {
        const args = argumentsAt(text, match.index! + match[0].length - 1);
        if (args.length < 2) continue;
        seen++;
        const dependencies = args[1]!.replace(/^\[|\]$/g, "").split(",").map((dep) => dep.trim()).filter(Boolean);
        if (args.length < 3 && dependencies.some((dep) => !CLOCKS.has(dep))) offenders.push(`${path}: ${args[1]}`);
      }
    }
    expect(seen).toBeGreaterThan(60);
    expect(offenders).toEqual([]);
  });
});

describe("a refused response", () => {
  const response = (status: number, statusText = "") => ({ status, statusText });
  test("keeps the control plane's own words", () => {
    const error = refusal(response(409), JSON.stringify({ title: "Conflict", detail: "An earlier change", code: "operation_pending" }));
    expect([error.status, error.title, error.detail]).toEqual([409, "Conflict", "An earlier change"]);
    expect(error.problem.code).toBe("operation_pending");
  });
  test("does not print a proxy's page", () => {
    const error = refusal(response(502), "<!doctype html><html><body>nginx</body></html>");
    expect(error.title).toBe("Bad Gateway");
    expect(error.detail).not.toContain("<");
  });
  test("keeps a plain sentence", () => {
    expect(refusal(response(503, "Service Unavailable"), "upstream is restarting").detail).toBe("upstream is restarting");
  });
  test("announces the end of the session from every client", () => {
    let told = 0;
    const off = onSessionLost(() => { told++; });
    refusal(response(401), JSON.stringify({ title: "Unauthorized", detail: "Sign in", code: "no_session" }));
    off();
    expect(told).toBe(1);
    expect(read("portal/client.ts")).toContain("refusal(response, text)");
  });
});

describe("cancelling a change", () => {
  const row = (state: OperationState, error: string | null = null) => ({
    id: "op1", kind: "configure", resourceId: "r", resourceName: "Orders", resourceKind: "rest",
    applicationId: "a", actor: "alice", environment: "dev", state, error, attempts: 0, result: null, createdAt: "2026-12-23T10:00:00Z", updatedAt: "2026-12-23T10:00:00Z",
  });
  test("is offered until the change is applied, and only where the list can be read again", () => {
    for (const state of ["queued", "retrying", "blocked"] as const) expect(canCancelOperation(state)).toBe(true);
    for (const state of ["applying", "waiting-for-gateways", "complete", "superseded"] as const) expect(canCancelOperation(state)).toBe(false);
    const html = (state: OperationState, onChanged?: () => void) => renderToStaticMarkup(<OperationList items={[row(state)]} onChanged={onChanged} />);
    expect(html("blocked", () => {})).toContain("Cancel change…");
    expect(html("complete", () => {})).not.toContain("Cancel change…");
    expect(html("blocked")).not.toContain("Cancel change…");
  });
  test("reads as cancelled afterwards, not as replaced", () => {
    expect(operationChip("superseded", "Cancelled by alice").label).toBe("Cancelled");
    expect(operationChip("superseded", null).label).toBe("Replaced");
  });
  test("a withdrawn approval request has a label and claims no delivery", () => {
    expect(integrationEventChip("cancelled").label).toBe("Withdrawn");
    expect(attemptsNote("cancelled", 3)).toBeNull();
  });
});

describe("figures", () => {
  test("a trend is a percentage only where there is something to take one of", () => {
    expect(trendOf(120, 100)).toEqual({ up: true, text: "20%" });
    expect(trendOf(50, 100)).toEqual({ up: false, text: "50%" });
    expect(trendOf(1450, 3)).toEqual({ up: true, text: "from 3" });
    expect(trendOf(5000, 100)).toEqual({ up: true, text: "from 100" });
    expect(trendOf(5, 0)).toEqual({ up: true, text: "new" });
    for (const pair of [[0, 0], [7, 7], [undefined, 1], [1, undefined]] as const) expect(trendOf(pair[0], pair[1])).toBeNull();
  });
  test("a duration does not round into the next unit's figure", () => {
    expect(formatDuration(999.6)).not.toBe("1000 ms");
    expect(formatDuration(59_970)).not.toBe("60.0 s");
    expect(formatDuration(59_900)).toBe("59.9 s");
  });
  test("a failure upstream is what the gateway counts as one, on every screen", () => {
    for (const path of ["portal/dashboard.tsx", "portal/catalog.tsx"]) {
      expect(read(path)).toContain("your backend answered 4xx or 5xx");
      expect(read(path)).not.toContain("5xx, or did not answer");
    }
  });
  test("the playground's wait is the server's, not the first number in its sentence", () => {
    const refused = (problem: object, status = 429) => new ApiError(status, "", "60 calls a minute", problem as any);
    expect(retryAfterOf(refused({ retryAfterSec: 12 }))).toBe(12);
    expect(retryAfterOf(refused({}))).toBeNull();
    expect(retryAfterOf(refused({ retryAfterSec: 12 }, 500))).toBeNull();
  });
  test("a missing version is left out rather than printed", () => {
    expect(named({ name: "Orders", version: null })).toBe("Orders");
    expect(named({ name: "Orders", version: "v1" })).toBe("Orders v1");
  });
});

test("one sentence true of several objects is said once, and only then", () => {
  const row = (id: string, detail: string, environment = "dev") =>
    ({ code: "x", severity: "info", environment, detail, subject: { id, name: id }, href: "/" }) as any;
  const groups = sameSentence([row("a", "No limit"), row("b", "No quota"), row("c", "No limit"), row("d", "No limit", "test")]);
  expect(groups.map((rows) => rows.map((each) => each.subject.id))).toEqual([["a", "c"], ["b"], ["d"]]);
});

test("a chart is also a sentence", () => {
  const bucket = (status: string, avgDurationMs: number | null) => ({ at: status, status, avgDurationMs }) as any;
  const buckets = [bucket("up", 20), bucket("down", null), bucket("empty", null), bucket("up", 5)];
  expect(stripSummary({ name: "orders", host: "orders.test", buckets })).toContain("2 up, 1 with failed checks, 1 with no data");
  expect(chartSummary(buckets)).toContain("lowest 5 ms, highest 20 ms, latest 5 ms");
  expect(chartSummary([])).toContain("nothing was measured");
});

test("one module draws code editors, in the portal's theme (H7)", () => {
  const importers = walk("").filter((path) => read(path).includes('from "@uiw/react-codemirror"'));
  expect(importers).toEqual(["portal/components/CodeEditor.tsx"]);
});

test("a reader who was not given the policy is not shown an empty one (M20)", () => {
  expect(read("portal/apis.tsx")).toContain('tab === "policies" && !hidden');
});

describe("the stylesheets", () => {
  test("an icon button is spared the legacy button's chrome (M23)", () => {
    expect(read("portal/portal.css")).not.toContain("button.danger:not(.btn)");
  });
  test("a shared class takes its colours from the theme (M22)", () => {
    // The scale itself, the old sidebar, the always-dark code block, the chart's marks and the
    // kind badges, which are dark on light in both themes.
    const SPARED = /^(:root|\.sidebar|\.teamswitch|\.pre\b|\.bar-|\.legend|\.spark|\.badge\.kind-)/;
    const css = read("styles.css").replace(/\/\*[\s\S]*?\*\//g, "");
    const offenders = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
      .filter(([, selector, body]) => /#[0-9a-f]{3,6}\b/i.test(body!) && !SPARED.test(selector!.trim()))
      .map(([, selector]) => selector!.trim());
    expect(offenders).toEqual([]);
  });

  const brand = read("portal/brand.css");
  /** Relative luminance of `oklch(L C H)` or `#rrggbb`. */
  function luminance(colour: string): number {
    const hex = /^#([0-9a-f]{6})$/i.exec(colour);
    let rgb: number[];
    if (hex) {
      rgb = [0, 2, 4].map((at) => parseInt(hex[1]!.slice(at, at + 2), 16) / 255).map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
    } else {
      const [, l, percent, c, h] = /oklch\(([\d.]+)(%?) ([\d.]+) ([\d.]+)/.exec(colour)!;
      const L = Number(l) / (percent ? 100 : 1), hue = (Number(h) * Math.PI) / 180;
      const a = Number(c) * Math.cos(hue), b = Number(c) * Math.sin(hue);
      const x = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
      const y = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
      const z = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
      rgb = [
        4.0767416621 * x - 3.3077115913 * y + 0.2309699292 * z,
        -1.2684380046 * x + 2.6097574011 * y - 0.3413193965 * z,
        -0.0041960863 * x - 0.7034186147 * y + 1.707614701 * z,
      ].map((v) => Math.min(1, Math.max(0, v)));
    }
    return 0.2126 * rgb[0]! + 0.7152 * rgb[1]! + 0.0722 * rgb[2]!;
  }
  const contrast = (one: string, other: string) => {
    const [high, low] = [luminance(one), luminance(other)].sort((p, q) => q - p);
    return (high! + 0.05) / (low! + 0.05);
  };
  const block = (start: string) => {
    const at = brand.indexOf(start);
    return Object.fromEntries([...brand.slice(at, brand.indexOf("\n}", at)).matchAll(/(--[\w-]+): ([^;]+);/g)].map((m) => [m[1]!, m[2]!]));
  };
  const light = block(":root {");
  const dark = { ...light, ...block(':root[data-theme="dark"] {') };
  const value = (tokens: Record<string, string>, name: string): string => {
    const found = tokens[name]!;
    const alias = /^var\((--[\w-]+)\)$/.exec(found);
    return alias ? value(tokens, alias[1]!) : found;
  };
  test("small text reaches 4.5:1 on the surfaces it is drawn on, in both themes", () => {
    const low: string[] = [];
    for (const [theme, tokens] of [["light", light], ["dark", dark]] as const) {
      const pairs = [
        ...["ok", "warn", "err", "info", "violet"].flatMap((tone) => [[`--${tone}`, `--${tone}-soft`], [`--${tone}`, "--surface"]]),
        ["--fg-muted", "--bg-muted"], ["--fg-subtle", "--bg-muted"], ["--fg-subtle", "--surface"], ["--surface", "--err"], ["--accent-fg", "--accent"],
      ];
      for (const [ink, paper] of pairs) {
        const ratio = contrast(value(tokens, ink!), value(tokens, paper!));
        if (ratio < 4.5) low.push(`${theme} ${ink} on ${paper}: ${ratio.toFixed(2)}`);
      }
    }
    for (const kind of ["mcp", "a2a"]) {
      const rule = new RegExp(`\\.api-kind-badge\\.${kind} \\{([^}]*)\\}`).exec(brand)![1]!;
      const [paper, ink] = [/background: (oklch\([^)]*\))/.exec(rule)![1]!, /\bcolor: (oklch\([^)]*\))/.exec(rule)![1]!];
      const ratio = contrast(paper, ink);
      if (ratio < 4.5) low.push(`${kind} badge: ${ratio.toFixed(2)}`);
    }
    expect(low).toEqual([]);
  });
  test("no screen skips a heading level", () => {
    expect(walk("").filter((path) => path.endsWith(".tsx") && /<h4\b/.test(read(path)))).toEqual([]);
  });
});

test("round 5: a page a proxy put in place of the answer is an error, not an empty answer", () => {
  expect(() => answer({ status: 200 }, "<html>Sign in</html>")).toThrow("not from the control plane");
  expect(answer({ status: 200 }, "")).toBeNull();
  expect(answer({ status: 200 }, '{"items":[]}')).toEqual({ items: [] });
});

test("round 5: the latest error is said on the interval it belongs to", () => {
  const bucket = (at: string, status: "up" | "down") => ({ at, status, total: 2, down: status === "down" ? 1 : 0, avgDurationMs: 5 });
  const monitor = { id: "m", name: "g", host: null, availability: 0.5, lastError: "tls handshake",
    buckets: [bucket("2026-12-23T09:00:00Z", "down"), bucket("2026-12-23T12:00:00Z", "up"), bucket("2026-12-23T21:00:00Z", "down"), bucket("2026-12-23T22:00:00Z", "up")] };
  const html = renderToStaticMarkup(<UptimeRow monitor={monitor as never} admin />);
  // Once as the mark's tooltip and once in the list for a reader who cannot hover.
  expect(html.split("tls handshake").length - 1).toBe(2);
});
