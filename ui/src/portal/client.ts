import { answer, refusal } from "../api";

async function bodyOf(response: Response): Promise<unknown> {
  const text = await response.text();
  if (!response.ok) throw refusal(response, text);
  return answer(response, text) ?? undefined;
}

const pendingKeys = new Map<string, string>();
/** A write's answer. The caller names the shape it reads; the control plane answers every write with one. */
export async function command<T = void>(
  path: string,
  body: unknown,
  etag?: string,
): Promise<T> {
  const fingerprint = JSON.stringify([path, body, etag]);
  const id = pendingKeys.get(fingerprint) ?? crypto.randomUUID();
  pendingKeys.set(fingerprint, id);
  const response = await fetch(path, {
    method: "POST",
    credentials: "same-origin",
    headers: {
      "content-type": "application/json",
      "idempotency-key": id,
      ...(etag ? { "if-match": etag } : {}),
    },
    body: JSON.stringify(body),
  });
  // The key is kept on every failure, so a retry of a write that did land is recognised as one.
  const value = await bodyOf(response);
  pendingKeys.delete(fingerprint);
  return value as T;
}
export async function listAll<T>(path: string): Promise<{ items: T[] }> {
  const items: T[] = [];
  let cursor: string | null = null;
  do {
    const url = new URL(path, window.location.origin);
    url.searchParams.set("limit", "100");
    if (cursor) url.searchParams.set("cursor", cursor);
    const response = await fetch(url, { credentials: "same-origin" });
    // Every paged list answers with its page and the cursor to the next one.
    const data = (await bodyOf(response)) as { items: T[]; nextCursor?: string | null };
    items.push(...data.items);
    cursor = data.nextCursor ?? null;
  } while (cursor);
  return { items };
}
