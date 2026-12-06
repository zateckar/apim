/**
 * The bounded JSON reader enforces the JSON half of design section 5.1's `always` block in all
 * three validation states.
 *
 * The structural scan runs before materialization. It bounds nesting, arrays and objects, and
 * sees duplicate names before the runtime could collapse them. Two parsers reading
 * `{"a":1,"a":2}` differently is the whole class of smuggling bug the `duplicateKeys` rule exists
 * to close: this gateway must see what the backend will see, or its validation verdict is about a
 * different document.
 *
 * The same call as `shared/xml.ts` makes for XML: refuse what we do not understand rather than
 * repair it.
 */

export class JsonError extends Error {
  constructor(
    message: string,
    readonly offset: number,
    /** JSON pointer to the offending value, where one is known. */
    readonly path = "",
  ) {
    super(message);
    this.name = "JsonError";
  }
}

export interface JsonLimits {
  /** Nesting depth, counting the root as depth 1. */
  maxDepth: number;
  /** Elements in any one array. */
  maxArrayLength: number;
  /** Keys in any one object — the object-shaped counterpart of `maxArrayLength`. */
  maxObjectKeys: number;
  duplicateKeys: "reject" | "last-wins";
}

export const JSON_DEFAULT_LIMITS: JsonLimits = {
  maxDepth: 32,
  maxArrayLength: 10_000,
  maxObjectKeys: 5_000,
  duplicateKeys: "reject",
};

const enum C {
  Tab = 9,
  LF = 10,
  CR = 13,
  Space = 32,
  Quote = 34,
  Plus = 43,
  Comma = 44,
  Minus = 45,
  Dot = 46,
  Zero = 48,
  Nine = 57,
  Colon = 58,
  LBracket = 91,
  Backslash = 92,
  RBracket = 93,
  LBrace = 123,
  RBrace = 125,
}

/**
 * Parses `text` under `limits`. Throws `JsonError` on anything malformed or over a bound.
 *
 * Only build a value after checking syntax, decoded key uniqueness and bounds on the original
 * text. The runtime can materialize validated strings and objects more efficiently.
 */
export function readJsonBounded(text: string, limits: Partial<JsonLimits> = {}): unknown {
  checkJsonBounded(text, limits);
  return JSON.parse(text);
}

/** Enforces the same syntax and limits when the caller only needs a structural verdict. */
export function checkJsonBounded(text: string, limits: Partial<JsonLimits> = {}): void {
  const l: JsonLimits = { ...JSON_DEFAULT_LIMITS, ...limits };
  let i = 0;
  const n = text.length;
  let stringEnd: RegExp | undefined;
  // Build JSON pointers only on failure. The hot path needs just one segment per depth.
  const segments: (string | number)[] = [];

  const fail = (message: string, depth = 1): never => {
    let path = "";
    for (let level = 1; level < depth; level++) {
      const segment = segments[level]!;
      path += "/" + (typeof segment === "number" ? segment : segment.replace(/[~/]/g, c => c === "~" ? "~0" : "~1"));
    }
    throw new JsonError(message, i, path);
  };

  const ws = (): void => {
    while (i < n) {
      const c = text.charCodeAt(i);
      if (c === C.Space || c === C.Tab || c === C.LF || c === C.CR) i++;
      else break;
    }
  };

  const literal = (word: string): void => {
    if (text.startsWith(word, i)) {
      i += word.length;
      return;
    }
    return fail(`unexpected character "${text[i]}"`);
  };

  const readString = (keep: boolean): string => {
    // The opening quote is the caller's problem; this consumes it.
    i++;
    let out = "";
    let chunkStart = i;
    let bulkAt = i + 12;
    for (;;) {
      // Short runs stay in the loop. For a longer run, find the next character the parser
      // must handle: a closing quote, the start of an escape, or a forbidden control character.
      if (i === bulkAt) {
        stringEnd ??= /["\\\u0000-\u001f]/g;
        stringEnd.lastIndex = i;
        i = stringEnd.test(text) ? stringEnd.lastIndex - 1 : n;
      }
      if (i >= n) fail("unterminated string");
      const c = text.charCodeAt(i);
      if (c === C.Quote) {
        if (keep) out += text.slice(chunkStart, i);
        i++;
        return out;
      }
      if (c === C.Backslash) {
        if (keep) out += text.slice(chunkStart, i);
        i++;
        if (i >= n) fail("unterminated escape sequence");
        const esc = text[i]!;
        switch (esc) {
          case '"':
            if (keep) out += '"';
            break;
          case "\\":
            if (keep) out += "\\";
            break;
          case "/":
            if (keep) out += "/";
            break;
          case "b":
            if (keep) out += "\b";
            break;
          case "f":
            if (keep) out += "\f";
            break;
          case "n":
            if (keep) out += "\n";
            break;
          case "r":
            if (keep) out += "\r";
            break;
          case "t":
            if (keep) out += "\t";
            break;
          case "u": {
            const hex = text.slice(i + 1, i + 5);
            if (hex.length < 4 || !/^[0-9a-fA-F]{4}$/.test(hex)) fail("invalid \\u escape");
            if (keep) out += String.fromCharCode(parseInt(hex, 16));
            i += 4;
            break;
          }
          default:
            fail(`invalid escape "\\${esc}"`);
        }
        i++;
        chunkStart = i;
        bulkAt = i + 12;
        continue;
      }
      // Unescaped control characters are not legal JSON, and accepting them is how a header or a
      // log line ends up with a newline somebody else chose.
      if (c < 0x20) fail(`unescaped control character U+${c.toString(16).padStart(4, "0")} in a string`);
      i++;
    }
  };

  const skipString = (): void => {
    // The structural pass only needs the end of a plain value string.
    let end = i + 1;
    const scalarEnd = Math.min(end + 8, n);
    for (; end < scalarEnd; end++) {
      const code = text.charCodeAt(end);
      if (code === C.Quote) {
        i = end + 1;
        return;
      }
      if (code === C.Backslash || code < 0x20) return void readString(false);
    }
    stringEnd ??= /["\\\u0000-\u001f]/g;
    stringEnd.lastIndex = end;
    if (stringEnd.test(text) && text.charCodeAt(stringEnd.lastIndex - 1) === C.Quote) {
      i = stringEnd.lastIndex;
      return;
    }
    // The general reader handles escapes and reports malformed strings from the original offset.
    readString(false);
  };

  const readNumber = (): void => {
    if (text.charCodeAt(i) === C.Minus) i++;
    if (i >= n) fail("truncated number");
    const first = text.charCodeAt(i);
    if (first === C.Zero) {
      i++;
    } else {
      if (first < C.Zero || first > C.Nine) fail("expected a digit");
      i++;
      while (i < n) {
        const d = text.charCodeAt(i);
        if (d < C.Zero || d > C.Nine) break;
        i++;
      }
    }
    if (i < n && text.charCodeAt(i) === C.Dot) {
      i++;
      const fracStart = i;
      while (i < n) {
        const d = text.charCodeAt(i);
        if (d < C.Zero || d > C.Nine) break;
        i++;
      }
      if (i === fracStart) fail("expected a digit after the decimal point");
    }
    if (i < n && (text[i] === "e" || text[i] === "E")) {
      i++;
      if (i < n && (text.charCodeAt(i) === C.Plus || text.charCodeAt(i) === C.Minus)) i++;
      const expStart = i;
      while (i < n) {
        const d = text.charCodeAt(i);
        if (d < C.Zero || d > C.Nine) break;
        i++;
      }
      if (i === expStart) fail("expected a digit in the exponent");
    }
  };

  const readValue = (depth: number): void => {
    if (depth > l.maxDepth) fail(`nested deeper than ${l.maxDepth} levels`, depth);
    ws();
    if (i >= n) fail("unexpected end of input", depth);
    const c = text.charCodeAt(i);

    if (c === C.Quote) return skipString();
    if (c === C.Minus || (c >= C.Zero && c <= C.Nine)) return readNumber();
    if (c === 116) return literal("true");
    if (c === 102) return literal("false");
    if (c === 110) return literal("null");

    if (c === C.LBracket) {
      i++;
      let length = 0;
      ws();
      if (i < n && text.charCodeAt(i) === C.RBracket) {
        i++;
        return;
      }
      for (;;) {
        if (length >= l.maxArrayLength) {
          fail(`array longer than ${l.maxArrayLength} elements`, depth);
        }
        segments[depth] = length++;
        readValue(depth + 1);
        ws();
        if (i >= n) fail("unterminated array", depth);
        const next = text.charCodeAt(i);
        if (next === C.Comma) {
          i++;
          continue;
        }
        if (next === C.RBracket) {
          i++;
          return;
        }
        fail(`expected "," or "]" in an array`, depth);
      }
    }

    if (c === C.LBrace) {
      i++;
      let keys = 0;
      ws();
      if (i < n && text.charCodeAt(i) === C.RBrace) {
        i++;
        return;
      }
      const rejectDuplicates = l.duplicateKeys === "reject";
      let firstKey: string | undefined;
      let secondKey: string | undefined;
      let seen: Set<string> | undefined;
      for (;;) {
        ws();
        if (i >= n || text.charCodeAt(i) !== C.Quote) fail("expected a quoted object key", depth);
        const keyAt = i;
        const key = readString(true);
        if (++keys > l.maxObjectKeys) fail(`object with more than ${l.maxObjectKeys} keys`, depth);
        if (rejectDuplicates) {
          // Small records can compare their decoded names directly. Build a set only when
          // the record grows beyond two keys.
          const duplicate = keys === 1 ? false : keys === 2 ? key === firstKey
            : (seen ??= new Set([firstKey!, secondKey!])).has(key);
          if (duplicate) {
            i = keyAt;
            fail(
              `duplicate object key "${key}": two parsers can disagree about which value wins, ` +
                "so the document is refused rather than interpreted",
              depth,
            );
          }
          if (keys === 1) firstKey = key;
          else if (keys === 2) secondKey = key;
          else seen?.add(key);
        }
        ws();
        if (i >= n || text.charCodeAt(i) !== C.Colon) fail(`expected ":" after key "${key}"`, depth);
        i++;
        segments[depth] = key;
        readValue(depth + 1);
        ws();
        if (i >= n) fail("unterminated object", depth);
        const next = text.charCodeAt(i);
        if (next === C.Comma) {
          i++;
          continue;
        }
        if (next === C.RBrace) {
          i++;
          return;
        }
        fail(`expected "," or "}" in an object`, depth);
      }
    }

    return fail(`unexpected character "${text[i]}"`);
  };

  readValue(1);
  ws();
  if (i < n) fail("trailing content after the JSON value");
}
