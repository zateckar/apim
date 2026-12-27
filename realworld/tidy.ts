/**
 * Delete what a failed publish left behind: an estate resource with no revision. A rerun of the
 * publish phase reuses the plan's names, and the leftover would refuse the new one with a conflict.
 * Through the management API as the publisher, like everything else here.
 */
import { loadState, person } from "./estate.ts";

const state = loadState();
const publisher = await person(state, "rw-publisher");
const published = new Set(state.apis.map((a) => a.id));
const publishedNames = new Set(state.apis.map((a) => a.name));
// The whole list first: deleting while paging moves the cursor past rows that slid back a page.
const all: Array<{ id: string; name: string }> = [];
let cursor: string | undefined;
do {
  const page = await publisher.get<{ items: Array<{ id: string; name: string }>; nextCursor?: string }>(
    `/api/resources?limit=200${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`,
  );
  all.push(...page.items);
  cursor = page.nextCursor;
} while (cursor);
let deleted = 0;
for (const item of all) {
  if (!/^rw-(\d{4}|x)-/.test(item.name) || published.has(item.id)) continue;
  // The REST source of a generated MCP server whose generation never finished.
  const orphanSource = item.name.endsWith("-src") && !publishedNames.has(item.name.slice(0, -4));
  if (!orphanSource) {
    const revisions = await publisher.get<{ items: unknown[] }>(`/api/resources/${item.id}/revisions`);
    if (revisions.items.length > 0) continue;
  }
  await publisher.ok("DELETE", `/api/resources/${item.id}`);
  deleted++;
}
console.log(`[tidy] deleted ${deleted} unpublished estate resources`);
