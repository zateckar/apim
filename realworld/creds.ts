/**
 * The callers' credentials: HTTP Basic for the `rw-basic` credential, and ES256 tokens from the `rw`
 * issuer whose key set the origin serves (realworld/origin.ts `/jwks`).
 */
import { readFileSync } from "node:fs";
import type { Credentials } from "./profiles.ts";

const b64url = (data: ArrayBuffer | Uint8Array | string) =>
  Buffer.from(typeof data === "string" ? data : data instanceof Uint8Array ? data : new Uint8Array(data)).toString("base64url");

export async function signJwt(pkiDir: string, claims: Record<string, unknown>): Promise<string> {
  const pem = readFileSync(`${pkiDir}/jwt.key`, "utf8");
  const der = Buffer.from(pem.replace(/-----[^-]+-----/g, "").replace(/\s+/g, ""), "base64");
  const key = await crypto.subtle.importKey("pkcs8", der, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const header = b64url(JSON.stringify({ alg: "ES256", typ: "JWT", kid: "rw-1" }));
  const payload = b64url(JSON.stringify(claims));
  // WebCrypto's ECDSA signature is already r‖s, which is what JWS wants.
  const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, new TextEncoder().encode(`${header}.${payload}`));
  return `${header}.${payload}.${b64url(signature)}`;
}

export const ISSUER = "https://rw-issuer.example/";
export const AUDIENCE = "api://rw";

/**
 * `skewMs` is the gateway's clock minus ours. A token is dated by the issuer's clock and judged by
 * the gateway's; a driver on a workstation running minutes fast minted tokens "not yet valid" and
 * counted the gateway's correct refusal as a failure.
 */
export async function credentials(pkiDir: string, basicSecret: string, skewMs = 0): Promise<Credentials> {
  const now = Math.floor((Date.now() + skewMs) / 1000);
  const base = { iss: ISSUER, aud: AUDIENCE, sub: "rw-consumer", scope: "rw.read rw.write" };
  return {
    basic: btoa(`rw-user:${basicSecret}`),
    jwtValid: await signJwt(pkiDir, { ...base, iat: now, nbf: now - 60, exp: now + 6 * 3600 }),
    jwtExpired: await signJwt(pkiDir, { ...base, iat: now - 7200, nbf: now - 7200, exp: now - 3600 }),
    tokens: {
      readOnly: await signJwt(pkiDir, { ...base, scope: "rw.read", iat: now, nbf: now - 60, exp: now + 6 * 3600 }),
      otherAudience: await signJwt(pkiDir, { ...base, aud: "api://rw-other", iat: now, nbf: now - 60, exp: now + 6 * 3600 }),
    },
  };
}
