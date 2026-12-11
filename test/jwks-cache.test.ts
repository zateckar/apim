import { describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { JwksCache, type JwkKey } from "../shared/jwt.ts";

/**
 * The control plane's JWKS cache (review 2026-12-11 §O14). The clocks it keeps match the data
 * plane's (`data-plane-rust/src/bearer.rs`, JWKS_TTL and JWKS_GRACE), so the two planes agree on
 * how long a removed signing key is still trusted.
 *
 * The timing tests use real milliseconds with wide margins: the TTL and grace are a hundred and a
 * few hundred milliseconds, and each assertion sits well clear of the boundary it is about.
 */

const { publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });

function key(kid: string): JwkKey {
  return { ...(publicKey.export({ format: "jwk" }) as JwkKey), kid, use: "sig" };
}

/** A transport whose answer the test changes between calls. `down` makes every call fail. */
function transport(state: { keys: JwkKey[] | "down"; calls: number }): typeof fetch {
  return Object.assign(
    async () => {
      state.calls++;
      if (state.keys === "down") throw new Error("the identity provider is down");
      return Response.json({ keys: state.keys });
    },
    { preconnect: fetch.preconnect },
  ) as typeof fetch;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const URL_A = "https://idp.invalid/a/jwks";

describe("JwksCache freshness", () => {
  test("a fresh set answers a known kid without asking the identity provider again", async () => {
    const state = { keys: [key("k1")], calls: 0 };
    const cache = new JwksCache({ fetchImpl: transport(state), minRefetchMs: 0, ttlMs: 60_000 });

    expect(await cache.keyFor(URL_A, "k1")).not.toBeNull();
    expect(await cache.keyFor(URL_A, "k1")).not.toBeNull();
    expect(state.calls).toBe(1);
  });

  test("a key the issuer removed stops verifying once the set is past its TTL", async () => {
    const state = { keys: [key("k1"), key("k2")], calls: 0 };
    const cache = new JwksCache({ fetchImpl: transport(state), minRefetchMs: 0, ttlMs: 100, graceMs: 400 });
    expect(await cache.keyFor(URL_A, "k1")).not.toBeNull();

    state.keys = [key("k2")];
    await sleep(150);

    // No unknown kid was presented and no restart happened: the age alone sends the lookup back out.
    expect(await cache.keyFor(URL_A, "k1")).toBeNull();
    expect(await cache.keyFor(URL_A, "k2")).not.toBeNull();
    expect(state.calls).toBe(2);
  });

  test("a failing refetch keeps the last set only until TTL plus grace has passed", async () => {
    const state = { keys: [key("k1")] as JwkKey[] | "down", calls: 0 };
    const cache = new JwksCache({ fetchImpl: transport(state), minRefetchMs: 0, ttlMs: 100, graceMs: 200 });
    expect(await cache.keyFor("https://idp.invalid/b/jwks", "k1")).not.toBeNull();

    state.keys = "down";
    await sleep(150);
    // Past the TTL, the refetch fails, and the grace is still running: the last good set answers.
    expect(await cache.keyFor("https://idp.invalid/b/jwks", "k1")).not.toBeNull();

    await sleep(250);
    // Now past TTL plus grace, measured from the last successful load: a provider that stays down
    // does not vouch for its keys indefinitely.
    expect(await cache.keyFor("https://idp.invalid/b/jwks", "k1")).toBeNull();
  });

  test("a refetch goes through the transport the caller passes, ahead of the constructor's", async () => {
    const unused = { keys: [key("k1")], calls: 0 };
    const trusted = { keys: [key("k1")], calls: 0 };
    const cache = new JwksCache({ fetchImpl: transport(unused), minRefetchMs: 0 });

    expect(await cache.keyFor(URL_A, "k1", transport(trusted))).not.toBeNull();
    expect(trusted.calls).toBe(1);
    expect(unused.calls).toBe(0);
  });

  test("a transport that throws synchronously does not wedge the cache", async () => {
    let attempts = 0;
    const flaky = Object.assign(
      () => {
        attempts++;
        if (attempts === 1) throw new Error("synchronous failure");
        return Promise.resolve(Response.json({ keys: [key("k1")] }));
      },
      { preconnect: fetch.preconnect },
    ) as unknown as typeof fetch;
    const cache = new JwksCache({ fetchImpl: flaky, minRefetchMs: 0 });

    expect(await cache.keyFor(URL_A, "k1")).toBeNull();
    // A stuck in-flight entry would make this lookup await a settled promise and never refetch.
    expect(await cache.keyFor(URL_A, "k1")).not.toBeNull();
    expect(attempts).toBe(2);
  });
});
