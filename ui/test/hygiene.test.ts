import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { UNIT_CATALOGUE } from "../../shared/policy.ts";

/**
 * Keyboard and contrast basics (plan §9.4).
 *
 * A `<div onClick>` is invisible to the keyboard and to a screen reader: it looks like a control to
 * a person with a mouse and does not exist to anybody else. The rule is that every clickable thing
 * is a real `button` or `a`, and this test greps for the exceptions rather than trusting review.
 */

const SRC = join(import.meta.dir, "..", "src");

function files(dir: string, extension: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) out.push(...files(path, extension));
    else if (entry.endsWith(extension)) out.push(path);
  }
  return out;
}

/**
 * The JSX tag an attribute belongs to: the last `<name` before it. Matching the *name* rather than
 * the bare `<` matters — `length < 2` in a `disabled={…}` two lines above would otherwise be read
 * as the opening bracket and report a real `<button>` as an offender.
 */
function owningTag(text: string, at: number): string {
  let tag = "";
  for (const match of text.slice(0, at).matchAll(/<([A-Za-z][A-Za-z0-9.]*)/g)) tag = match[1]!;
  return tag;
}

/**
 * The source with its comments blanked out, keeping every offset and line break so that a reported
 * line number still points at the right line. A rule about what the code *does* should not fire on
 * a comment explaining why it does not do it.
 */
function withoutComments(text: string): string {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, (block) => block.replace(/[^\n]/g, " "))
    .replace(/(^|[^:])\/\/[^\n]*/g, (line, lead: string) => lead + " ".repeat(line.length - lead.length));
}

/**
 * The end of a JSX opening tag that starts at `from`. The naive "first `>`" is wrong the moment an
 * attribute holds an element — `action={<Link>…</Link>}` — so nested braces and quoted strings are
 * skipped over.
 */
function closingOf(text: string, from: number): number {
  let depth = 0;
  let quote = "";
  for (let at = from; at < text.length; at++) {
    const char = text[at]!;
    if (quote) {
      if (char === quote) quote = "";
      continue;
    }
    if (char === '"' || char === "'" || char === "`") quote = char;
    else if (char === "{") depth++;
    else if (char === "}") depth--;
    else if (char === ">" && depth === 0) return at + 1;
  }
  return text.length;
}

/** `button` and `a` are interactive; a capitalised name is a component, which we hold to the rule. */
function isInteractive(tag: string): boolean {
  return tag === "button" || tag === "a" || /^[A-Z]/.test(tag);
}

describe("interaction hygiene", () => {
  const sources = files(SRC, ".tsx");

  test("there is something to check", () => {
    expect(sources.length).toBeGreaterThan(5);
  });

  test("nothing is clickable that a keyboard cannot reach", () => {
    const offenders: string[] = [];
    for (const file of sources) {
      const text = readFileSync(file, "utf8");
      for (const match of text.matchAll(/\bonClick=/g)) {
        const tag = owningTag(text, match.index!);
        if (!isInteractive(tag)) {
          const line = text.slice(0, match.index!).split("\n").length;
          offenders.push(`${relative(SRC, file)}:${line} <${tag} onClick>`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  test("no colour is written into a view — the tone scale is the only vocabulary", () => {
    // A hex literal in a view is a status colour that means something on one screen and nothing on
    // the next. `styles.css` holds the tokens; `lib/status.ts` decides which one applies.
    const offenders: string[] = [];
    for (const file of sources) {
      const text = readFileSync(file, "utf8");
      for (const match of text.matchAll(/#[0-9a-fA-F]{6}\b/g)) {
        const line = text.slice(0, match.index!).split("\n").length;
        offenders.push(`${relative(SRC, file)}:${line} ${match[0]}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  test("every empty state names the next action", () => {
    // Rendering each list view would need a control plane; what the rule is really about is
    // structural, and holds for every empty state whether or not a test drives it: an
    // `<EmptyState>` without an `action` is a dead end, which is where a first visit ends.
    const offenders: string[] = [];
    for (const file of sources) {
      const text = readFileSync(file, "utf8");
      for (const match of text.matchAll(/<EmptyState\b/g)) {
        const element = text.slice(match.index!, closingOf(text, match.index!));
        if (!/\baction=/.test(element)) {
          const line = text.slice(0, match.index!).split("\n").length;
          offenders.push(`${relative(SRC, file)}:${line} <EmptyState> with no action`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  /**
   * The boxes the rule above can be walked around, and the reason each is named here.
   *
   * The branded screens used to have an `Empty` of their own that took bare children and carried no
   * action — the same box with the rule switched off, which is why half the interface was never
   * covered. It is gone, and so is the `.notice` banner that duplicated `.banner`. `.card` is here
   * for a different reason: a hand-rolled `<section className="card">` with its own head and body
   * is how the second section component was written seven times over, and each copy was free to get
   * the padding wrong. All of them come back the same way — somebody writes the class directly
   * instead of reaching for the component. This is the test that notices.
   *
   * `card` is matched as a whole class token rather than a word, so `kpi-card`, `policy-card`,
   * `discover-card` and `health-env-card` — which are their own components, not sections — do not
   * trip it. `banner` likewise, so the sign-in card's `signin-banner` — the brand band carrying the
   * wordmark, shared with the predecessor — is not taken for the notice banner.
   */
  const ONE_VOCABULARY = [
    { pattern: /className="[^"]*\bempty\b/g, use: "<EmptyState title detail action>" },
    { pattern: /className="[^"]*\bnotice\b/g, use: "<Notice kind>" },
    { pattern: /className="(?:[^"]*\s)?banner(?:\s[^"]*)?"/g, use: "<Notice kind>" },
    { pattern: /className="(?:[^"]*\s)?card(?:-head|-body)?(?:\s[^"]*)?"/g, use: "<Panel title>" },
  ];

  test("the empty state, the banner and the section are components, not classes anybody can write", () => {
    const offenders: string[] = [];
    for (const file of sources) {
      // `components.tsx` is where those two classes are allowed to be written: it is the one place
      // that renders them, and a rule that forbade it there would forbid the components existing.
      if (relative(SRC, file) === "components.tsx") continue;
      const text = withoutComments(readFileSync(file, "utf8"));
      for (const { pattern, use } of ONE_VOCABULARY) {
        for (const match of text.matchAll(pattern)) {
          const line = text.slice(0, match.index!).split("\n").length;
          offenders.push(`${relative(SRC, file)}:${line} writes ${match[0]} — use ${use}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  test("nothing destructive happens behind a browser confirm", () => {
    // `confirm()` is a modal that says "Are you sure?" and nothing else: no consequence, no object
    // name, and one stray Return away from a deletion. §9.4 asks for the name typed back instead.
    const offenders: string[] = [];
    for (const file of sources) {
      const text = withoutComments(readFileSync(file, "utf8"));
      for (const match of text.matchAll(/(?<![.\w])confirm\s*\(/g)) {
        const line = text.slice(0, match.index!).split("\n").length;
        offenders.push(`${relative(SRC, file)}:${line} confirm()`);
      }
    }
    expect(offenders).toEqual([]);
  });

  /**
   * The deletes that are *not* the removal of a named object, and why each is exempt from typing
   * the name back. Anything not listed here has to sit inside a `DangerZone`, so a new delete
   * fails this test until somebody has decided which of the two it is.
   */
  const NOT_AN_OBJECT_DELETE = [
    {
      file: "views/PlaygroundPanel.tsx",
      endpoint: "/api/playground/history/",
      why: "one entry of the caller's own console history — it removes a record, not a thing anybody depends on",
    },
    {
      file: "views/GlobalPolicyView.tsx",
      endpoint: "/api/policy/global/rules/",
      why: "removing a global rule: a rule has no name of its own to type back, and the dialog before it lists every API that would change, read from the control plane",
    },
    {
      file: "portal/global-rules.tsx",
      endpoint: "${endpoint(rule.id)}",
      why: "ending an exception from a global rule: it puts the rule back on one API, and the dialog before it says what that changes",
    },
    {
      file: "views/AccountView.tsx",
      endpoint: "/api/my/sessions/",
      why: "ending one of the caller's own sessions — the safe direction, and the one control that has to be fast when somebody does not recognise a row",
    },
    {
      file: "views/UsersView.tsx",
      endpoint: "/sessions",
      why: "signing somebody out, which is a containment action rather than a deletion: nothing is lost and they can sign in again",
    },
    {
      file: "views/UsersView.tsx",
      endpoint: "/applications/",
      why: "revoking an application membership, which the button beside it grants back — and which the response itself explains when the directory will simply re-add it",
    },
    {
      file: "views/LogsPanel.tsx",
      endpoint: "/api/logs/body-capture/",
      why: "closing a body-capture window early, which deletes nothing: the row is dated rather than removed, and stopping the capture is always the safe direction — a typed confirmation between somebody and 'stop writing bodies to the log index' would be a guard pointing the wrong way",
    },
  ];

  test("every delete of a named object goes through the typed confirmation", () => {
    const offenders: string[] = [];
    for (const file of sources) {
      const name = relative(SRC, file).replaceAll("\\", "/");
      const text = withoutComments(readFileSync(file, "utf8"));
      // The optional type argument is not cosmetic: `api.del<{ note: string }>(…)` was invisible to
      // the original pattern, so a delete could have been added behind one and this rule would have
      // reported nothing at all.
      for (const match of text.matchAll(/\bapi\.del(?:<[^>]*>)?\(\s*`([^`]*)`/g)) {
        const endpoint = match[1]!;
        const exempt = NOT_AN_OBJECT_DELETE.some(
          (row) => row.file === name && endpoint.includes(row.endpoint),
        );
        if (exempt) continue;
        // The handler this call sits in: `onConfirm` is `DangerZone`'s, and nothing else has one.
        const handlers = [...text.slice(0, match.index!).matchAll(/\bon(Click|Confirm)\s*=/g)];
        if (handlers.at(-1)?.[1] !== "Confirm") {
          const line = text.slice(0, match.index!).split("\n").length;
          offenders.push(`${name}:${line} deletes ${endpoint} outside a DangerZone`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  test("the exemption list has not gone stale", () => {
    // An entry that no longer matches anything is an exemption nobody is checking.
    for (const row of NOT_AN_OBJECT_DELETE) {
      const text = readFileSync(join(SRC, ...row.file.split("/")), "utf8");
      expect(text, row.file).toContain(row.endpoint);
    }
  });

  test("every request that can fail renders its error where it happened", () => {
    // `useAsync`/`useAction` both carry an `error`. A binding whose error is never read fails
    // silently — a spinner that stops, or a button that does nothing when pressed.
    const offenders: string[] = [];
    for (const file of sources) {
      const text = readFileSync(file, "utf8");
      for (const match of text.matchAll(/\bconst (\w+) = use(?:Action|Async)\b/g)) {
        const name = match[1]!;
        // Either this file renders the error, or it hands the whole handle to a child that does —
        // and that child is held to the same rule by the `.error` read on its own prop name.
        const read =
          new RegExp(`\\b${name}\\.error\\b`).test(text) || new RegExp(`=\\{${name}\\}`).test(text);
        if (!read) {
          const line = text.slice(0, match.index!).split("\n").length;
          offenders.push(`${relative(SRC, file)}:${line} ${name}.error is never rendered`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  test("a failed read always offers another try", () => {
    // `ReadNotice` is the error with *Try again*, and says when what is under it is an older answer.
    // Written as a bare banner, the same failure was a dead end on some screens and not on others
    // (ui-review M: Audit, Usage, Kafka Topics).
    const offenders: string[] = [];
    for (const file of sources) {
      const text = withoutComments(readFileSync(file, "utf8"));
      for (const match of text.matchAll(/\bconst (\w+) = useAsync\b/g)) {
        const at = text.search(new RegExp(`<Notice kind="error">\\{\\s*${match[1]}\\.error\\b`));
        if (at >= 0) offenders.push(`${relative(SRC, file)}:${text.slice(0, at).split("\n").length} ${match[1]}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  test("a label is written as it is meant to read, never capitalised by the stylesheet", () => {
    // `text-transform: capitalize` turned "Activity and Kafka records" into "Activity And Kafka Records".
    // The taxonomy's domain names are the one exception: they are data, stored in one case.
    const css = readFileSync(join(SRC, "portal", "brand.css"), "utf8");
    const rules = [...css.matchAll(/([^{}]+)\{[^{}]*text-transform:\s*capitalize[^{}]*\}/g)].map((rule) => rule[1]!.trim().split("\n").at(-1));
    expect(rules).toEqual([".native-portal .domain-name"]);
  });

  test("there is one shared component module", () => {
    // `portal/common.tsx` used to be the second one, and which components a screen got was decided
    // by which file it happened to import: `Field` took `children` in one and `value`/`onChange` in
    // the other, `Empty` escaped the rule `EmptyState` is held to, and the same failed request was
    // a pastel box on one screen and a themed banner on the next. A second module comes back by
    // somebody exporting one of these names from somewhere else, which is what this looks for.
    //
    // `Card` and `Status` are on the list without being components any more: they are the names the
    // second section component and the raw-column-value chip had, and the ones anybody would reach
    // for when writing them again.
    const SHARED = /\bexport function (Notice|EmptyState|Field|TextField|Panel|Card|Modal|Status|DangerZone|Skeleton|Action|useAction|useAsync|OperationList)\b/;
    const offenders: string[] = [];
    for (const file of sources) {
      const name = relative(SRC, file).replaceAll("\\", "/");
      if (name === "components.tsx") continue;
      const match = SHARED.exec(readFileSync(file, "utf8"));
      if (match) offenders.push(`${name} exports ${match[1]}`);
    }
    expect(offenders).toEqual([]);
  });

  /**
   * What the per-screen consistency pass removed, held to by structure rather than by memory.
   * Each of these came back at least once in the history before there was a test for it.
   */
  test("a reader is not shown the design history or the words the portal stopped using", () => {
    // Citations belong in comments, where they explain a decision to the next developer; on a
    // screen they are words a member cannot act on. "Developer" was the footer's role word before
    // membership was the thing the authorization rule turns on (portal-shell-navigation), and APIM
    // is the product this portal is not built on (CLAUDE.md, "No Azure").
    const BANNED = [
      { pattern: /\bdesign section\b/gi, why: "a design citation" },
      { pattern: /\bdeviation D\d+/gi, why: "a design deviation id" },
      // Not inside a name: `SG-APIM-ORDERS` is how the directory's groups are called, not a product.
      { pattern: /(?<![-\w])APIM(?![-\w])/g, why: "an Azure product name" },
      { pattern: /\bDeveloper\b/g, why: "the old role word — say Member" },
      { pattern: /\b(?:plan|design) §\s?\d/g, why: "a plan citation" },
    ];
    const offenders: string[] = [];
    for (const file of sources) {
      const text = withoutComments(readFileSync(file, "utf8"));
      for (const { pattern, why } of BANNED) {
        for (const match of text.matchAll(pattern)) {
          const line = text.slice(0, match.index!).split("\n").length;
          offenders.push(`${relative(SRC, file)}:${line} "${match[0]}" — ${why}`);
        }
      }
    }
    // The unit vocabulary's descriptions are served, not bundled, and both policy tiers print them
    // under every unit — "(design section 5.7)" sat under Rate limit on both after the screens were
    // clean.
    for (const unit of UNIT_CATALOGUE) {
      for (const { pattern, why } of BANNED) {
        for (const match of unit.description.matchAll(pattern)) {
          offenders.push(`UNIT_CATALOGUE ${unit.key} "${match[0]}" — ${why}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  test("a button modifier is never written without the button it modifies", () => {
    // `className="ghost small"` and `"danger small"` were a second button vocabulary: the same
    // intent drawn at a different size and radius on every screen that invented it. The house
    // button is `btn` and the modifier rides on it — or `icon-btn`, the icon-only button, which
    // brand.css gives its own `.danger` hover.
    const offenders: string[] = [];
    for (const file of sources) {
      const text = withoutComments(readFileSync(file, "utf8"));
      for (const match of text.matchAll(/<(button|a|Link)\b[^>]*?className="([^"]*)"/g)) {
        const classes = match[2]!.split(/\s+/);
        const based = classes.includes("btn") || classes.includes("icon-btn");
        if (classes.some((name) => ["primary", "danger", "ghost"].includes(name)) && !based) {
          const line = text.slice(0, match.index!).split("\n").length;
          offenders.push(`${relative(SRC, file)}:${line} <${match[1]} className="${match[2]}">`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  test("the banned section classes cannot come back through a template literal either", () => {
    // The rule above reads `className="…"`. A `className={\`empty ${x}\`}` walked straight past it.
    const offenders: string[] = [];
    for (const file of sources) {
      if (relative(SRC, file) === "components.tsx") continue;
      const text = withoutComments(readFileSync(file, "utf8"));
      for (const match of text.matchAll(/className=\{`([^`]*)`\}/g)) {
        const literal = match[1]!.replace(/\$\{[^}]*\}/g, " ");
        const hit = /(?:^|\s)(empty|notice|banner|card)(?:\s|$)/.exec(literal);
        if (hit) {
          const line = text.slice(0, match.index!).split("\n").length;
          offenders.push(`${relative(SRC, file)}:${line} writes "${hit[1]}" in a template class`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  test("an environment is written through envLabel, one way everywhere", () => {
    // DEV / TEST / PROD. It was upper case in the shell, lower case in the listing and whatever the
    // row carried in a table — three spellings of one stage on one screen.
    const offenders: string[] = [];
    for (const file of sources) {
      if (relative(SRC, file) === "components.tsx") continue;
      const text = withoutComments(readFileSync(file, "utf8"));
      for (const match of text.matchAll(/\b(?:environment|env|stage|target)\??\.toUpperCase\(\)/g)) {
        const line = text.slice(0, match.index!).split("\n").length;
        offenders.push(`${relative(SRC, file)}:${line} ${match[0]} — use envLabel()`);
      }
    }
    expect(offenders).toEqual([]);
  });

  test("a resource's workspace address is written by resourceAddress, never by hand", () => {
    // An A2A agent opened from its product, its activity row, its traffic row or its version select
    // landed under APIs — the APIs entry lit, the trail back to APIs — because each of those links
    // was a template that remembered one listing (ui-review, "hand-built addresses"). The workspace
    // now corrects a wrong section after it has read the resource, which hid the defect rather than
    // fixing it: the reader still saw the wrong section first. `lib/routes.ts` owns the mapping.
    const offenders: string[] = [];
    for (const file of [...sources, ...files(join(SRC, "lib"), ".ts")]) {
      if (relative(SRC, file) === join("lib", "routes.ts")) continue;
      const text = withoutComments(readFileSync(file, "utf8"));
      for (const match of text.matchAll(/\/(?:apis|mcp|a2a|kafka-proxy)\/\$\{|["'`]\/(?:apis|mcp|a2a|kafka-proxy)\/["'`]\s*\+/g)) {
        const line = text.slice(0, match.index!).split("\n").length;
        offenders.push(`${relative(SRC, file)}:${line} ${match[0]} — use resourceAddress()`);
      }
    }
    expect(offenders).toEqual([]);
  });

  test("a revision's definition is replaced only with the digest of the one it replaces", () => {
    // The server answers 428 without it, and the one form that corrects a revision sent none: no correction made on the
    // screen was ever taken (found by the soak's browser, 2027-01-01).
    const offenders: string[] = [];
    let found = 0;
    for (const file of sources) {
      for (const call of readFileSync(file, "utf8").matchAll(/api\.put\(`\/api\/revisions\/\$\{[^}]+\}\/spec`.*/g)) {
        found++;
        if (!call[0].includes("versionDigest")) offenders.push(`${relative(SRC, file)}: ${call[0]}`);
      }
    }
    expect(found).toBeGreaterThan(0);
    expect(offenders).toEqual([]);
  });

  test("key rotation is never advised in a fixed order", () => {
    // Subscriptions said "rotate the secondary first, move your callers to it, then rotate the
    // primary" while the keys panel below it said "rotate the key your callers are not using". For a
    // consumer whose callers are on the secondary, the first is an outage (ui-review, Subscriptions).
    // Which key is idle is the consumer's fact, so no sentence may name one.
    const offenders: string[] = [];
    for (const file of sources) {
      const text = withoutComments(readFileSync(file, "utf8"));
      for (const match of text.matchAll(/rotate the (?:primary|secondary)\b/gi)) {
        const line = text.slice(0, match.index!).split("\n").length;
        offenders.push(`${relative(SRC, file)}:${line} "${match[0]}"`);
      }
    }
    expect(offenders).toEqual([]);
  });

  test("a count of days goes through plural()", () => {
    // "1 days retention", "1 days' retention", a key "1 days" old, a certificate that "expires in
    // 1 days": the same hard-coded plural in eight places (ui-review, Kafka and Subscriptions). A
    // range ("1–30 days") is exempt — it is never one.
    const offenders: string[] = [];
    for (const file of sources) {
      const text = withoutComments(readFileSync(file, "utf8"));
      for (const match of text.matchAll(/(?<![–$])\$?\{[^{}\n]+\} days\b/g)) {
        const line = text.slice(0, match.index!).split("\n").length;
        offenders.push(`${relative(SRC, file)}:${line} "${match[0]}"`);
      }
    }
    expect(offenders).toEqual([]);
  });

  test("a screen that shows every kind of resource does not call each one an API", () => {
    // The workspace, its panels and the policy form render REST and SOAP APIs, MCP servers, A2A
    // agents and Kafka HTTP proxies alike, and said "this API", "for a MCP API" and "API workspace
    // panels" to all of them (ui-review, "wrong noun"). The noun comes from resourceNoun(kind).
    const EVERY_KIND = [
      join("portal", "apis.tsx"),
      join("portal", "PolicyForm.tsx"),
      join("views", "LogsPanel.tsx"),
      join("views", "PlaygroundPanel.tsx"),
      join("views", "RevisionsPanel.tsx"),
      "components.tsx",
    ];
    const offenders: string[] = [];
    for (const name of EVERY_KIND) {
      const text = withoutComments(readFileSync(join(SRC, name), "utf8"));
      for (const match of text.matchAll(/\b(?:[Tt]his|[Aa]n?|[Oo]ne) API\b(?! key)|\bAPI workspace\b|\b[A-Za-z}]+ API\b(?=["`])|\} API\b/g)) {
        const line = text.slice(0, match.index!).split("\n").length;
        offenders.push(`${name}:${line} "${match[0]}" — use resourceNoun(kind)`);
      }
    }
    expect(offenders).toEqual([]);
  });

  test("every tone the views use exists in the stylesheet", () => {
    const css = readFileSync(join(SRC, "styles.css"), "utf8");
    const declared = new Set([...css.matchAll(/\.tone-([a-z]+)\b/g)].map((match) => match[1]!));
    expect(declared.size).toBeGreaterThan(3);
    for (const file of [...sources, ...files(join(SRC, "lib"), ".ts")]) {
      const text = readFileSync(file, "utf8");
      for (const match of text.matchAll(/tone-\$\{[^}]+\}|tone-([a-z]+)/g)) {
        if (match[1]) expect(declared, `${relative(SRC, file)}: ${match[0]}`).toContain(match[1]);
      }
    }
  });
});

test("no explicit any in the interface: a type the compiler cannot check is a check that never runs", () => {
  // An `any` annotation, cast, generic default or union member switches the compiler off for the value
  // it touches, so none may be written in `ui/src`. The patterns are the places a type can sit, and each
  // needs the word to end where a type would: the English word in a string or in JSX text does not match.
  const EXPLICIT_ANY = [
    /:\s*any\b(?![ \t]+[A-Za-z])/g,
    /\bas any\b(?![ \t]+[A-Za-z])/g,
    /<any\s*[,>]/g,
    /,\s*any\s*>/g,
    /=\s*any\s*>/g,
    /\bany\[\]/g,
    /[|&]\s*any\b(?![ \t]+[A-Za-z])/g,
  ];
  const offenders: string[] = [];
  for (const file of [...files(SRC, ".ts"), ...files(SRC, ".tsx")]) {
    const text = withoutComments(readFileSync(file, "utf8"));
    for (const pattern of EXPLICIT_ANY) {
      for (const match of text.matchAll(pattern)) {
        const line = text.slice(0, match.index!).split("\n").length;
        offenders.push(`${relative(SRC, file)}:${line} "${match[0].trim()}"`);
      }
    }
  }
  expect(offenders).toEqual([]);
});

test("mixed resource controls use neutral labels, including accessible names", () => {
  for (const file of ["views/TrustView.tsx", "portal/components/VersionEnvPicker.tsx", "views/LogsPanel.tsx", "portal/dashboard.tsx"]) {
    const source = withoutComments(readFileSync(join(SRC, file), "utf8"));
    expect(source, file).not.toMatch(/(?:aria-)?label="(?:API version|API|Published APIs)"|Choose an API|call the API|Traffic by API|<th>API<\/th>/i);
  }
});

test("topic panel changes use the same guarded address for clicks and arrow keys", () => {
  const topic = withoutComments(readFileSync(join(SRC, "portal/kafka.tsx"), "utf8"));
  expect(topic).not.toMatch(/useState<TopicTab>|history\.(pushState|replaceState)/);
  expect(topic).toContain("go(topicAddress(");
});

test("every resource inventory uses the same noun across mixed-kind rows", () => {
  for (const file of ["GatewayAdminView", "GatewayDetailView", "GlobalPolicyView", "SubscriptionView"]) {
    const source = withoutComments(readFileSync(join(SRC, "views", file + ".tsx"), "utf8"));
    expect(source, file).not.toMatch(/APIs published|The APIs in |holds no APIs|every API in |APIs in \{/i);
  }
});

test("publisher subscription links go through the route builder", () => {
  for (const file of files(SRC, ".tsx")) {
    expect(withoutComments(readFileSync(file, "utf8")), relative(SRC, file)).not.toContain("/products/subscriptions/");
  }
  expect(readFileSync(join(SRC, "views/ProductsView.tsx"), "utf8")).toContain("publisherSubscriptionAddress(");
});

test("Catalog detail and subscription badges keep the Kafka topic discriminator", () => {
  for (const file of ["MarketView", "MarketListing", "SubscribeWizard", "SubscriptionView"]) {
    const text = withoutComments(readFileSync(join(SRC, "views", file + ".tsx"), "utf8"));
    for (const tag of text.match(/<KindBadge\b[^>]+>/g) ?? []) {
      expect(tag, file).toContain("kafkaTopic=");
    }
  }
});

test("member-facing roster links must check roster access", () => {
  for (const file of ["views/ApplicationsView.tsx", "views/TrustView.tsx", "portal/integrations.tsx"]) {
    const text = withoutComments(readFileSync(join(SRC, file), "utf8"));
    expect(text, file).not.toMatch(/<Link\s+to=\{\x60\/applications\/\$\{/);
  }
});

test("owner visibility follows the selected application across workspaces", () => {
  for (const screen of ["apis", "kafka"]) {
    const source = withoutComments(readFileSync(join(SRC, "portal", screen + ".tsx"), "utf8"));
    expect(source).not.toMatch(/!s\.user\.applications\??\.includes\((?:topic|d\.resource)\.applicationId\)/);
  }
});
test("guidance describes subscriptions to products and does not promise a single key", () => {
  for (const file of files(SRC, ".tsx")) {
    const source = withoutComments(readFileSync(file, "utf8"));
    expect(source, relative(SRC, file)).not.toMatch(/subscribe to (?:a resource|an API)\b|one subscription, one key/i);
  }
});

test("the dependency map and unprefixed corrections only navigate to selectable applications", () => {
  for (const screen of ["portal/Portal", "portal/integrations", "portal/apis"]) {
    const source = withoutComments(readFileSync(join(SRC, screen + ".tsx"), "utf8"));
    expect(source, screen).toContain("canOpenApplication(");
    expect(source, screen).not.toContain("/applications/$" + "{r.owner}");
  }
});

test("the workspace summary does not repeat the version from the heading", () => {
  const editor = withoutComments(readFileSync(join(SRC, "portal/apis.tsx"), "utf8"));
  expect(editor).not.toMatch(/<KindBadge[^>]*\/>\s*·\s*\{d\.resource\.apiVersion\}/);
  expect(editor).toContain("versions.length > 1");
});

test("first publication has an action without a second absence sentence", () => {
  const editor = withoutComments(readFileSync(join(SRC, "portal/apis.tsx"), "utf8"));
  expect(editor).not.toContain("Nothing has been published to");
  expect(editor).toContain("publishAddress(s.application, d.resource.kind)");
});

test("the proxy list has one creation trigger and always offers topic discovery when empty", () => {
  const screen = withoutComments(readFileSync(join(SRC, "portal/processes.tsx"), "utf8"));
  expect(screen.match(/onClick=\{\(\) => setCreating\(true\)\}/g)).toHaveLength(1);
  expect(screen).toContain("Open Kafka Topics</Link>");
});

test("a gateway links to fleet health once from its page actions", () => {
  const detail = withoutComments(readFileSync(join(SRC, "views/GatewayDetailView.tsx"), "utf8"));
  expect(detail).toContain("<PageActions>");
  expect(detail.match(/\/fleet\?environment=/g)).toHaveLength(1);
  expect(detail).not.toContain("the environment as a whole");
});

test("workspaces host the shell selector instead of adding a second stage picker", () => {
  const editor = withoutComments(readFileSync(join(SRC, "portal/apis.tsx"), "utf8"));
  expect(editor).not.toContain("<VersionEnvPicker");
  expect(editor).toContain("<WorkspaceEnvironmentSlot");
  for (const file of ["portal/apis.tsx", "portal/kafka.tsx", "portal/processes.tsx", "portal/catalog.tsx"]) {
    const screen = withoutComments(readFileSync(join(SRC, file), "utf8"));
    expect(screen, file).not.toMatch(/<EnvironmentPicker\b|<Segmented\s+label="Environment"/);
  }
});

test("workspace addresses belong to the gateway list", () => {
  const editor = withoutComments(readFileSync(join(SRC, "portal/apis.tsx"), "utf8"));
  expect(editor).not.toMatch(/workspace-url|publicUrl|It answers on/);
});

test("plain clipboard and refresh actions use named icons", () => {
  const offenders = files(SRC, ".tsx").filter(file =>
    />\s*(?:Copy|Refresh(?: (?:results|timeline|events|integrations|uptime))?)\s*<\/button>/.test(
      withoutComments(readFileSync(file, "utf8")),
    ),
  );
  expect(offenders.map(file => relative(SRC, file))).toEqual([]);
});
