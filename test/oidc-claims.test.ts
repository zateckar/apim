import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { sessionIdFor } from "../control-plane/src/auth.ts";
import { resetOidcCaches, verifyIdToken } from "../control-plane/src/auth-oidc.ts";
import { makeCp, ORIGIN, type TestCp } from "./helpers.ts";
import { startStubIdp, type StubIdp } from "./idp-stub.ts";

/**
 * The OIDC claim re-read (review 2026-12-11 §O4, auth-and-access "OIDC claims are re-read on a
 * bounded interval").
 *
 * The property this file is about is the gap between "a refresh happened" and "the claims were
 * confirmed". A refresh may legally omit the id_token (OIDC Core §12.2). When it does and there is no
 * userinfo answer to read the claims from, the portal must not report the old roles as current, and
 * must not keep honouring them forever. Each test below is one way that gap can be closed or left
 * open, and the assertions are on the database and on the screen's freshness flag, not on the
 * refresh's own status code.
 */

const SUBJECT = "keycloak-subject-1";
/** `OIDC_CLAIMS_REFRESH_SEC` in the test configuration: three of these is the expiry bound. */
const REFRESH_MIN = 5;

let idp: StubIdp;
let cp: TestCp;

function adminFlag(): number {
  return cp.app.db
    .query<{ idp_admin: number }, [string]>("SELECT idp_admin FROM principal WHERE subject = ?")
    .get(SUBJECT)!.idp_admin;
}

function sessionIdOf(cookie: string): string {
  return sessionIdFor(cookie.split("=")[1]!)!;
}

function sessionTimes(sessionId: string): { refreshed: number; verified: number; revoked: string | null } {
  const row = cp.app.db
    .query<{ claims_refreshed_at: string; claims_verified_at: string; revoked_at: string | null }, [string]>(
      "SELECT claims_refreshed_at, claims_verified_at, revoked_at FROM session WHERE id = ?",
    )
    .get(sessionId)!;
  return {
    refreshed: Date.parse(row.claims_refreshed_at),
    verified: Date.parse(row.claims_verified_at),
    revoked: row.revoked_at,
  };
}

/** Puts the session's last refresh and last confirmation this many minutes in the past. */
function age(sessionId: string, refreshedMinAgo: number, verifiedMinAgo?: number): void {
  const at = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
  cp.app.db.run(
    `UPDATE session SET claims_refreshed_at = ?,
            claims_verified_at = COALESCE(?, claims_verified_at) WHERE id = ?`,
    [at(refreshedMinAgo), verifiedMinAgo === undefined ? null : at(verifiedMinAgo), sessionId],
  );
}

/** Signs in through the real flow: start, authorize at the stub, callback. */
async function signIn(): Promise<string> {
  const start = await cp.call("GET", "/auth/login");
  expect(start.status).toBe(302);
  const flow = /apim_authflow=([^;]+)/.exec(start.headers.get("set-cookie") ?? "");
  expect(flow).not.toBeNull();
  const { code, state } = idp.authorize(start.headers.get("location")!);
  const back = await cp.call(
    "GET",
    `/auth/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`,
    { cookie: `apim_authflow=${flow![1]}` },
  );
  expect(back.status).toBe(302);
  const session = /apim_session=([^;]+)/.exec(back.headers.get("set-cookie") ?? "");
  expect(session).not.toBeNull();
  return `apim_session=${session![1]}`;
}

/** The administrator role leaves the realm: the change the portal must reflect after a refresh. */
function removeAdminRole(): void {
  idp.claims = { ...idp.claims, realm_access: { roles: ["default-roles"] } };
}

beforeEach(() => {
  resetOidcCaches();
  idp = startStubIdp();
  cp = makeCp({ authProviders: ["oidc"], oidc: idp.oidcConfig(ORIGIN) });
});

afterEach(() => {
  cp.close();
  idp.stop();
});

describe("refresh that returns an id_token", () => {
  test("re-reads the claims, applies the removed role, and confirms them", async () => {
    const cookie = await signIn();
    const id = sessionIdOf(cookie);
    expect(adminFlag()).toBe(1);

    removeAdminRole();
    age(id, REFRESH_MIN * 2, REFRESH_MIN * 2);
    const me = await cp.call("GET", "/api/me", { cookie });

    expect(me.status).toBe(200);
    expect(adminFlag()).toBe(0);
    expect((await me.json()).claimsStale).toBe(false);
    const times = sessionTimes(id);
    expect(times.verified).toBe(times.refreshed);
    expect(Date.now() - times.verified).toBeLessThan(60_000);
  });
});

describe("refresh that omits the id_token", () => {
  test("reads the claims from userinfo, which confirms them", async () => {
    const cookie = await signIn();
    const id = sessionIdOf(cookie);
    idp.omitIdToken = true;
    removeAdminRole();
    age(id, REFRESH_MIN * 2, REFRESH_MIN * 2);

    const me = await cp.call("GET", "/api/me", { cookie });

    expect(me.status).toBe(200);
    expect(adminFlag()).toBe(0);
    expect((await me.json()).claimsStale).toBe(false);
    const times = sessionTimes(id);
    expect(times.verified).toBe(times.refreshed);
  });

  test("userinfo that names another subject is not applied, and the portal says so", async () => {
    const cookie = await signIn();
    const id = sessionIdOf(cookie);
    idp.omitIdToken = true;
    idp.claims = { ...idp.claims, sub: "someone-else", realm_access: { roles: [] } };
    age(id, REFRESH_MIN * 2, REFRESH_MIN * 2);
    const before = sessionTimes(id).verified;

    const me = await cp.call("GET", "/api/me", { cookie });

    expect(me.status).toBe(200);
    expect(adminFlag()).toBe(1);
    expect((await me.json()).claimsStale).toBe(true);
    expect(sessionTimes(id).verified).toBe(before);
  });

  test("with no userinfo endpoint, the attempt is recorded but nothing is confirmed, and the portal reports stale", async () => {
    idp.stop();
    cp.close();
    idp = startStubIdp({ userinfo: false });
    resetOidcCaches();
    cp = makeCp({ authProviders: ["oidc"], oidc: idp.oidcConfig(ORIGIN) });
    const cookie = await signIn();
    const id = sessionIdOf(cookie);
    idp.omitIdToken = true;
    removeAdminRole();
    // Last confirmed two minutes ago, last refreshed ten: the refresh is due, and it confirms nothing.
    age(id, REFRESH_MIN * 2, 2);
    const attemptedBefore = sessionTimes(id).refreshed;
    const verifiedBefore = sessionTimes(id).verified;

    const me = await cp.call("GET", "/api/me", { cookie });

    expect(me.status).toBe(200);
    const times = sessionTimes(id);
    // The attempt moved; the confirmation did not. This is the line §O4 is about.
    expect(times.refreshed).toBeGreaterThan(attemptedBefore);
    expect(times.verified).toBe(verifiedBefore);
    expect(adminFlag()).toBe(1);
    expect((await me.json()).claimsStale).toBe(true);
  });

  test("once the claims are older than three refresh intervals, the session ends with claims_expired", async () => {
    idp.stop();
    cp.close();
    idp = startStubIdp({ userinfo: false });
    resetOidcCaches();
    cp = makeCp({ authProviders: ["oidc"], oidc: idp.oidcConfig(ORIGIN) });
    const cookie = await signIn();
    const id = sessionIdOf(cookie);
    idp.omitIdToken = true;
    // Refresh due, and the last confirmation is older than 3 × 5 minutes.
    age(id, REFRESH_MIN * 2, REFRESH_MIN * 3 + 1);

    const me = await cp.call("GET", "/api/me", { cookie });
    const body = await me.json();

    expect(me.status).toBe(401);
    expect(body.code).toBe("session_expired");
    expect(body.reason).toBe("claims_expired");
    expect(sessionTimes(id).revoked).not.toBeNull();
    // And the cookie no longer opens anything.
    const next = await cp.call("GET", "/api/my/sessions", { cookie });
    expect(next.status).toBe(401);
  });

  test("a session that is not due for a refresh still ends once its confirmation is that old", async () => {
    idp.stop();
    cp.close();
    idp = startStubIdp({ userinfo: false });
    resetOidcCaches();
    cp = makeCp({ authProviders: ["oidc"], oidc: idp.oidcConfig(ORIGIN) });
    const cookie = await signIn();
    const id = sessionIdOf(cookie);
    // Refreshed a moment ago, so no refresh runs, but nothing has confirmed the claims for 16 minutes.
    age(id, 0, REFRESH_MIN * 3 + 1);

    const me = await cp.call("GET", "/api/me", { cookie });

    expect(me.status).toBe(401);
    expect((await me.json()).reason).toBe("claims_expired");
  });
});

describe("the identity provider's JWKS", () => {
  test("the id_token is verified through the transport the caller supplies", async () => {
    const other = startStubIdp();
    try {
      const calls: string[] = [];
      const spy = Object.assign(
        async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
          calls.push(String(input));
          return fetch(input, init);
        },
        { preconnect: fetch.preconnect },
      ) as typeof fetch;
      const oidc = other.oidcConfig(ORIGIN);
      const discovery = {
        issuer: other.issuer,
        authorization_endpoint: `${other.issuer}/authorize`,
        token_endpoint: `${other.issuer}/token`,
        jwks_uri: `${other.issuer}/jwks`,
      };
      const token = other.signIdToken({ nonce: "n-1" });

      const verified = await verifyIdToken(token, oidc, discovery, "n-1", { fetchImpl: spy });

      expect(verified.sub).toBe(SUBJECT);
      expect(calls).toContain(`${other.issuer}/jwks`);
    } finally {
      other.stop();
    }
  });
});
