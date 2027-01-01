/**
 * Reads an APIM policy document. Not an XML parser, because `rawxml` is not XML: a C# expression sits
 * inside an attribute with its own quotes (`condition="@(x.Get("a") == "b")"`) and inside an element
 * with its own `<` (`Body.As<JObject>()`). The escaped form APIM also returns reads the same way.
 *
 * Anything it cannot read is an error. A policy skipped quietly could be the one that checked who
 * was calling.
 */
export interface Element {
  name: string;
  attrs: Record<string, string>;
  children: Element[];
  /** The element's own text, trimmed, entities decoded. */
  text: string;
}

const ENTITIES: Record<string, string> = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" };

/** Only entities that exist: the `&&` of an unescaped expression stays as it is. */
function decode(value: string): string {
  return value.replace(/&(?:(lt|gt|amp|quot|apos)|#(\d+)|#x([0-9a-fA-F]+));/g, (_, name, decimal, hex) =>
    name ? ENTITIES[name]! : String.fromCodePoint(decimal ? Number(decimal) : parseInt(hex, 16)),
  );
}

/**
 * Where the `@(…)` or `@{…}` starting at `from` ends (the index after its closing bracket), or -1.
 * Brackets inside C# strings, characters and comments do not count.
 */
function expressionEnd(source: string, from: number): number {
  let depth = 0;
  for (let i = from + 1; i < source.length; i++) {
    const ch = source[i]!;
    if (ch === '"') {
      const verbatim = source[i - 1] === "@" || (source[i - 1] === "$" && source[i - 2] === "@");
      for (i++; i < source.length; i++) {
        if (source[i] === '"') {
          if (verbatim && source[i + 1] === '"') i++;
          else break;
        } else if (source[i] === "\\" && !verbatim) i++;
      }
    } else if (ch === "'") {
      // A character literal: 'x' or '\x'. Anything else is an apostrophe in a comment.
      if (source[i + 1] === "\\") i = source.indexOf("'", i + 3);
      else if (source[i + 2] === "'") i += 2;
      if (i < 0) return -1;
    } else if (ch === "/" && source[i + 1] === "/") {
      const end = source.indexOf("\n", i);
      if (end < 0) return -1;
      i = end;
    } else if (ch === "/" && source[i + 1] === "*") {
      const end = source.indexOf("*/", i + 2);
      if (end < 0) return -1;
      i = end + 1;
    } else if (ch === "(" || ch === "{" || ch === "[") depth++;
    else if (ch === ")" || ch === "}" || ch === "]") {
      if (--depth === 0) return i + 1;
    }
  }
  return -1;
}

const isExpression = (source: string, at: number) =>
  source[at] === "@" && (source[at + 1] === "(" || source[at + 1] === "{");

export function parsePolicy(source: string): Element {
  let i = 0;
  const fail = (what: string): never => {
    const line = source.slice(0, i).split("\n").length;
    throw new Error(`policy line ${line}: ${what}`);
  };
  const space = () => {
    while (/\s/.test(source[i] ?? "")) i++;
  };
  /** Whitespace, comments, declarations. */
  const misc = () => {
    for (;;) {
      space();
      const close = source.startsWith("<!--", i) ? "-->" : source.startsWith("<?", i) ? "?>" : null;
      if (!close) return;
      const end = source.indexOf(close, i);
      if (end < 0) fail(`no closing ${close}`);
      i = end + close.length;
    }
  };

  function attribute(): [string, string] {
    const match = /^([A-Za-z_][\w:.-]*)\s*=\s*(["'])/.exec(source.slice(i, i + 300));
    if (!match) return fail("expected an attribute");
    i += match[0].length;
    const quote = match[2]!;
    const start = i;
    let end = source.indexOf(quote, start);
    if (isExpression(source, start)) {
      // Escaped: the expression ends exactly where the attribute does. Unescaped: read it as C#.
      const whole = end >= 0 && expressionEnd(source.slice(start, end), 0) === end - start;
      if (!whole) {
        end = expressionEnd(source, start);
        if (end < 0 || source[end] !== quote) fail(`the expression in "${match[1]}" does not close`);
      }
    }
    if (end < 0) fail(`the attribute "${match[1]}" does not close`);
    i = end + 1;
    return [match[1]!, decode(source.slice(start, end))];
  }

  function element(): Element {
    const open = /^<([A-Za-z_][\w:.-]*)/.exec(source.slice(i, i + 200));
    if (!open) return fail("expected an element");
    const node: Element = { name: open[1]!, attrs: {}, children: [], text: "" };
    i += open[0].length;
    for (;;) {
      space();
      if (source.startsWith("/>", i)) {
        i += 2;
        return node;
      }
      if (source[i] === ">") {
        i++;
        break;
      }
      const [name, value] = attribute();
      node.attrs[name] = value;
    }
    let text = "";
    for (;;) {
      const at = i;
      space();
      if (isExpression(source, i)) {
        const end = expressionEnd(source, i);
        if (end < 0) fail(`the expression in <${node.name}> does not close`);
        text += source.slice(at, end);
        i = end;
      } else i = at;
      if (i >= source.length) fail(`<${node.name}> does not close`);
      if (source.startsWith("<!--", i)) misc();
      else if (source.startsWith("<![CDATA[", i)) {
        const end = source.indexOf("]]>", i);
        if (end < 0) fail("CDATA does not close");
        // Escaped here so that the one decode below leaves its content as written.
        text += source.slice(i + 9, end).replace(/&/g, "&amp;");
        i = end + 3;
      } else if (source.startsWith("</", i)) {
        const close = /^<\/([\w:.-]+)\s*>/.exec(source.slice(i, i + 200));
        if (!close || close[1] !== node.name) fail(`expected </${node.name}>`);
        i += close![0].length;
        node.text = decode(text).trim();
        return node;
      } else if (source[i] === "<") node.children.push(element());
      else text += source[i++];
    }
  }

  misc();
  const root = element();
  misc();
  if (i < source.length) fail("content after the document");
  return root;
}

export const SECTIONS = ["inbound", "backend", "outbound", "on-error"] as const;
export type Section = (typeof SECTIONS)[number];

/** A document's four sections. An absent one is empty, which in APIM means nothing is inherited there. */
export function sectionsOf(root: Element): Record<Section, Element[]> {
  if (root.name !== "policies") throw new Error(`expected <policies>, found <${root.name}>`);
  const out: Record<Section, Element[]> = { inbound: [], backend: [], outbound: [], "on-error": [] };
  for (const child of root.children) {
    if (!(SECTIONS as readonly string[]).includes(child.name)) throw new Error(`unknown section <${child.name}>`);
    out[child.name as Section].push(...child.children);
  }
  return out;
}
