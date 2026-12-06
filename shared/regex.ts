/**
 * The one compiled-pattern cache, shared by `requireHeader`/`requireQuery` patterns in the gateway
 * and the `pattern` facets of JSON Schema and XSD validation.
 *
 * There used to be three, each an unbounded module-level `Map`. Every pattern they held came from
 * an owner-supplied policy or schema, so an estate that kept publishing new ones grew every
 * instance's heap for as long as the process lived — against the data plane's "Bound every
 * allocation" requirement. This one holds at most `MAX_COMPILED_PATTERNS` and drops the least
 * recently used; a dropped pattern costs one recompilation, not a failure.
 */
export const MAX_COMPILED_PATTERNS = 1000;

const compiled = new Map<string, RegExp>();

/**
 * `new RegExp(pattern, flags)`, memoised. An invalid pattern throws exactly as `new RegExp` does
 * and is not cached, so each caller keeps the error behaviour it had before this was shared.
 * Callers must not pass the stateful `g` or `y` flags: the instance is shared, and so would its
 * `lastIndex` be.
 */
export function regexFor(pattern: string, flags = ""): RegExp {
  // Flags are letters only, so the first `/` always ends them and no two inputs share a key.
  const key = `${flags}/${pattern}`;
  let regex = compiled.get(key);
  if (regex) {
    // Re-inserting moves the entry to the end of the Map's insertion order, which is what makes
    // "the first key" the least recently used one below.
    compiled.delete(key);
  } else {
    regex = new RegExp(pattern, flags);
    if (compiled.size >= MAX_COMPILED_PATTERNS) {
      compiled.delete(compiled.keys().next().value!);
    }
  }
  compiled.set(key, regex);
  return regex;
}
