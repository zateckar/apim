import { afterEach, expect, test } from "bun:test";
import { command } from "../src/portal/client.ts";

/** What a write is sent with again (control-plane-surface, "The portal sends a failed command again"). */
const real = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = real;
});

test("a write whose answer was lost keeps its key; an edited draft has its own and lets the earlier one go", async () => {
  const keys: string[] = [];
  let answer: () => Response = () => {
    throw new TypeError("connection lost");
  };
  globalThis.fetch = (async (_url: unknown, init: RequestInit) => {
    keys.push(new Headers(init.headers).get("idempotency-key")!);
    return answer();
  }) as unknown as typeof fetch;
  const send = (name: string, path = "/api/publish") => command(path, { name }).then(() => "ok", () => "failed");

  expect(await send("orders")).toBe("failed");
  expect(await send("orders")).toBe("failed");
  expect(keys[1]).toBe(keys[0]!);
  // Another address does not take its place.
  await send("orders", "/api/resources/a/configure");

  answer = () => Response.json({ id: "operation" }, { status: 202 });
  expect(await send("orders")).toBe("ok");
  expect(keys[3]).toBe(keys[0]!);
  // It succeeded, so the same thing asked for again is a new wish.
  answer = () => Response.json({ detail: "no" }, { status: 400 });
  await send("orders");
  expect(keys[4]).not.toBe(keys[0]!);

  for (const name of ["orders-2", "orders-3", "orders-3", "orders"]) expect(await send(name)).toBe("failed");
  const [second, third, again, back] = keys.slice(5);
  expect(again).toBe(third!);
  expect(new Set([keys[4], second, third, back]).size).toBe(4);
});
