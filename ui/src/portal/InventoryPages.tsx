import { useState } from "react";

const size = 50;

/** A page remembers the opaque continuation it used, so Previous does not guess a key. */
export function useInventoryPage(scope: string) {
  const [position, setPosition] = useState({ scope, history: [""] });
  const history = position.scope === scope ? position.history : [""];
  if (position.scope !== scope) setPosition({ scope, history });
  const offset = (history.length - 1) * size;
  return {
    query: { limit: String(size), cursor: history.at(-1)! },
    controls: (total: number, next?: string | null) =>
      total > size || offset > 0 ? (
        <nav className="page-toolbar" aria-label="List pages">
          <button
            type="button"
            className="btn sm"
            disabled={!offset}
            onClick={() => setPosition({ scope, history: history.slice(0, -1) })}
          >
            Previous
          </button>
          <span className="muted">
            {offset >= total
              ? "No more results"
              : offset + 1 + "–" + Math.min(offset + size, total) + " of " + total}
          </span>
          <button
            type="button"
            className="btn sm"
            disabled={next === null || offset + size >= total}
            onClick={() =>
              setPosition({
                scope,
                history: [...history, next ?? btoa(String(offset + size)).replace(/=+$/, "")],
              })
            }
          >
            Next
          </button>
        </nav>
      ) : null,
  };
}
