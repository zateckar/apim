import { constants, createPublicKey, verify as verifySignature } from "node:crypto";

/**
 * The JWT primitives both planes need, in one place.
 *
 * The data plane verifies caller tokens for the `auth.jwt` policy unit; the control plane verifies
 * the `id_token` an OIDC provider returns from a code exchange (v5 plan §5.4, D34). Those are
 * different questions about different tokens, but the part that must not be got wrong — select the
 * key by `kid`, take the algorithm from the *configuration* rather than from the token, verify the
 * signature — is identical, and a second copy of it is a second place to get it wrong.
 *
 * What each caller keeps for itself is the claim policy: which audience, which issuer, which
 * scopes, whether a `nonce` matters. That is deliberately not here, because those answers differ.
 *
 * Two properties this file is responsible for:
 *
 *  - **`alg` is checked against an allowlist the caller supplies**, so `alg: "none"` and the
 *    HMAC-signed-with-a-public-key confusion both die before a key is looked up.
 *  - **JWKS is cached with rotation, and the cache has an age** (review 2026-12-11 §O14): an unknown
 *    `kid` triggers at most one refetch per cooldown, and a known one answers from a set that is
 *    refetched once it is older than the TTL — so a key the issuer removed stops verifying without
 *    waiting for an unknown `kid` or a restart. The constants match the data plane's
 *    (`data-plane/src/bearer.rs` `JWKS_TTL` / `JWKS_GRACE`).
 */

export interface JwkKey {
  kid?: string;
  kty: string;
  alg?: string;
  use?: string;
  [key: string]: unknown;
}

/**
 * The signature algorithms either plane will accept, and how node's `verify` is told about each.
 * A token whose `alg` is not a key here is refused even if a caller allowlisted it, so an
 * allowlist typo cannot widen the set.
 */
export const ALG_TO_HASH: Record<
  string,
  { hash: string; pss?: true; dsaEncoding?: "ieee-p1363" }
> = {
  RS256: { hash: "sha256" },
  RS384: { hash: "sha384" },
  RS512: { hash: "sha512" },
  PS256: { hash: "sha256", pss: true },
  PS384: { hash: "sha384", pss: true },
  PS512: { hash: "sha512", pss: true },
  ES256: { hash: "sha256", dsaEncoding: "ieee-p1363" },
  ES384: { hash: "sha384", dsaEncoding: "ieee-p1363" },
  ES512: { hash: "sha512", dsaEncoding: "ieee-p1363" },
};

export class JwksCache {
  private readonly keys = new Map<string, Map<string, JwkKey>>();
  /** The last successful fetch. Freshness and the grace period are both measured from here. */
  private readonly loadedAtMs = new Map<string, number>();
  /** The last attempt, successful or not. The refetch cooldown is measured from here. */
  private readonly attemptedAtMs = new Map<string, number>();
  private readonly inFlight = new Map<string, Promise<void>>();

  constructor(
    private readonly options: {
      /** Never refetch more often than this, whatever an unknown `kid` asks for. */
      minRefetchMs?: number;
      /** How long a fetched set answers without a request (`JWKS_TTL`, 300 s, as the gateway). */
      ttlMs?: number;
      /**
       * How long the previous set keeps answering after its TTL while refetches fail (`JWKS_GRACE`,
       * 300 s, as the gateway). Bounded, so a removed key is not trusted indefinitely through an outage.
       */
      graceMs?: number;
      fetchImpl?: typeof fetch;
      log?: (message: string) => void;
    } = {},
  ) {}

  private get minRefetchMs(): number {
    return this.options.minRefetchMs ?? 60_000;
  }

  private get ttlMs(): number {
    return this.options.ttlMs ?? 300_000;
  }

  private get graceMs(): number {
    return this.options.graceMs ?? 300_000;
  }

  /** Forgets every set. For tests, which stand up a new identity provider and must not inherit one. */
  clear(): void {
    this.keys.clear();
    this.loadedAtMs.clear();
    this.attemptedAtMs.clear();
  }

  /**
   * The cooldown is the fleet's decision and changes when a configuration document is activated
   * (`shared/gateway-settings.ts`). The cached key sets and the fetch timestamps survive: they are
   * facts about the identity provider, not about how often we are willing to ask it.
   */
  setMinRefetchMs(minRefetchMs: number): void {
    this.options.minRefetchMs = minRefetchMs;
  }

  /**
   * A fresh set answers a known `kid` with no request. Otherwise the set is refetched, subject to the
   * cooldown, and if that fails the last good set still answers until its grace period ends. The
   * grace is a bound: past it an identity provider that stays down stops vouching for its keys.
   *
   * `fetchImpl` is the transport for this identity provider's JWKS. The control plane passes its
   * trust-anchored fetch here, the same one discovery uses, so an IdP behind a portal-managed CA
   * verifies (review 2026-12-11 §O14); a caller that passes nothing gets the constructor's, then `fetch`.
   */
  async keyFor(jwksUrl: string, kid: string | undefined, fetchImpl?: typeof fetch): Promise<JwkKey | null> {
    const loaded = this.loadedAtMs.get(jwksUrl);
    if (loaded !== undefined && Date.now() - loaded < this.ttlMs) {
      const key = this.pick(jwksUrl, kid);
      if (key) return key;
    }
    const pending = this.inFlight.get(jwksUrl);
    if (pending) {
      // Single-flight: a request that arrives during a refetch waits for it, rather than being told
      // "no such key" by a cooldown that the in-flight attempt is already honouring.
      await pending;
    } else if (Date.now() - (this.attemptedAtMs.get(jwksUrl) ?? 0) >= this.minRefetchMs) {
      await this.refresh(jwksUrl, fetchImpl);
    }
    // Whatever the refetch did, the last good set answers until TTL + grace has passed since it loaded.
    const current = this.loadedAtMs.get(jwksUrl);
    if (current === undefined || Date.now() - current >= this.ttlMs + this.graceMs) return null;
    return this.pick(jwksUrl, kid);
  }

  private pick(jwksUrl: string, kid: string | undefined): JwkKey | null {
    const set = this.keys.get(jwksUrl);
    if (!set) return null;
    return (kid ? set.get(kid) : [...set.values()][0]) ?? null;
  }

  /** Single-flight: N concurrent requests on an unknown `kid` fetch once, not N times. */
  private refresh(jwksUrl: string, fetchImpl?: typeof fetch): Promise<void> {
    const existing = this.inFlight.get(jwksUrl);
    if (existing) return existing;
    const doFetch = fetchImpl ?? this.options.fetchImpl ?? fetch;
    this.attemptedAtMs.set(jwksUrl, Date.now());
    const promise = (async () => {
      // Yield before doing anything, so the in-flight entry is set before the `finally` below can
      // clear it. A transport that throws synchronously would otherwise leave a settled promise in
      // the map, and every later lookup would await it and never refetch.
      await Promise.resolve();
      try {
        const response = await doFetch(jwksUrl, { signal: AbortSignal.timeout(5_000) });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const body = (await response.json()) as { keys?: JwkKey[] };
        const map = new Map<string, JwkKey>();
        for (const key of body.keys ?? []) {
          if (key.use && key.use !== "sig") continue;
          map.set(typeof key.kid === "string" ? key.kid : "", key);
        }
        this.keys.set(jwksUrl, map);
        this.loadedAtMs.set(jwksUrl, Date.now());
      } catch (err) {
        this.options.log?.(`JWKS ${jwksUrl} could not be fetched: ${(err as Error).message}`);
      } finally {
        this.inFlight.delete(jwksUrl);
      }
    })();
    this.inFlight.set(jwksUrl, promise);
    return promise;
  }
}

export function base64UrlDecode(input: string): Buffer {
  return Buffer.from(input.replace(/-/g, "+").replace(/_/g, "/"), "base64");
}

export interface DecodedJwt {
  header: Record<string, unknown>;
  claims: Record<string, unknown>;
  /** `header.payload`, which is what the signature is over. */
  signingInput: string;
  signature: Buffer;
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Structure only — no signature check, no claim check. `null` for anything malformed. */
export function decodeJwt(token: string): DecodedJwt | null {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [headerPart, payloadPart, signaturePart] = parts as [string, string, string];
  try {
    const [header, claims] = [headerPart, payloadPart].map(
      (part) => JSON.parse(base64UrlDecode(part).toString("utf8")) as unknown,
    );
    if (!isPlainObject(header) || !isPlainObject(claims)) return null;
    return {
      header,
      claims,
      signingInput: `${headerPart}.${payloadPart}`,
      signature: base64UrlDecode(signaturePart),
    };
  } catch {
    return null;
  }
}

/**
 * Verifies a decoded token's signature against a JWKS. The algorithm comes from `allowedAlgorithms`
 * — the token's own `alg` is only ever used to *look up* an entry in it, never to choose behaviour.
 *
 * Measured at 0.019 ms per call including the JWK import, of which the import is 0.002 ms (v5
 * review `[P1-02]`), so there is no imported-key cache and no reason for one.
 */
export async function verifyJwtSignature(
  decoded: DecodedJwt,
  // `jwksUrl` is optional because an issuer registered without one is a real configuration state
  // (`ConfigIssuer.jwksUrl` is optional), and the answer to "verify against no key set" is no.
  options: { jwksUrl: string | undefined; allowedAlgorithms: readonly string[]; fetchImpl?: typeof fetch },
  jwks: JwksCache,
): Promise<boolean> {
  const alg = typeof decoded.header.alg === "string" ? decoded.header.alg : "";
  const spec = ALG_TO_HASH[alg];
  if (!spec || !options.allowedAlgorithms.includes(alg)) return false;
  if (!options.jwksUrl) return false;

  const kid = typeof decoded.header.kid === "string" ? decoded.header.kid : undefined;
  const jwk = await jwks.keyFor(options.jwksUrl, kid, options.fetchImpl);
  if (!jwk) return false;

  try {
    const key = createPublicKey({ key: jwk as never, format: "jwk" });
    return verifySignature(
      spec.hash,
      Buffer.from(decoded.signingInput, "utf8"),
      {
        key,
        ...(spec.pss ? { padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: constants.RSA_PSS_SALTLEN_DIGEST } : {}),
        ...(spec.dsaEncoding ? { dsaEncoding: spec.dsaEncoding } : {}),
      } as never,
      decoded.signature,
    );
  } catch {
    return false;
  }
}

/**
 * `exp` and `nbf`, with a bounded skew. Absent is not a failure here: a caller that requires them
 * says so, because "must have an expiry" is a claim policy rather than a signature property.
 */
export function timeWindowOk(
  claims: Record<string, unknown>,
  nowMs: number,
  skewMs: number,
): boolean {
  const exp = typeof claims.exp === "number" ? claims.exp * 1000 : null;
  const nbf = typeof claims.nbf === "number" ? claims.nbf * 1000 : null;
  if (exp !== null && nowMs > exp + skewMs) return false;
  if (nbf !== null && nowMs + skewMs < nbf) return false;
  return true;
}

/** `aud` as a list, whichever of the two shapes the token used. */
export function audiencesOf(claims: Record<string, unknown>): string[] {
  if (Array.isArray(claims.aud)) return claims.aud.filter((a): a is string => typeof a === "string");
  return typeof claims.aud === "string" ? [claims.aud] : [];
}

/**
 * A dotted path into a claim set, because the two claims that matter most are nested: Keycloak's
 * realm roles live at `realm_access.roles`, not at the top level (v5 plan §5.5).
 */
export function claimAt(claims: Record<string, unknown>, path: string): unknown {
  let current: unknown = claims;
  for (const segment of path.split(".")) {
    if (current === null || typeof current !== "object") return undefined;
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

/** A claim that should be a list of strings, tolerating the single-string shape some IdPs use. */
function listOfStrings(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((v): v is string => typeof v === "string");
  if (typeof value === "string") return value.split(/\s+/).filter(Boolean);
  return [];
}

function isMap(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The **scopes of ownership** a role claim carries — what an application's source group is matched against.
 *
 * Three shapes, because directories disagree and all three are in the wild:
 *
 *   ["/apim/orders", "/apim/platform"]        Keycloak's group mapper: paths
 *   "orders platform"                          one space-separated string
 *   { "api.developers": ["ORDERS", "EAI"] }    a role → subjects map
 *
 * The third is the one that needs explaining. A realm that scopes roles per application says "this
 * person holds `api.developers` **for** ORDERS and EAI", and it is ORDERS and EAI — the *values* —
 * that name the thing being owned. So the values are what an application is matched on, and holding any
 * role for an application is membership of the application that application maps to.
 *
 * That last part is a real flattening: this product's applications have members and administrators and
 * nothing in between, so a realm distinguishing `api.readers` from `api.developers` for the same
 * application collapses to one membership here.
 */
export function ownedSubjectsAt(claims: Record<string, unknown>, path: string): string[] {
  const value = claimAt(claims, path);
  if (!isMap(value)) return listOfStrings(value);
  const out = new Set<string>();
  for (const entry of Object.values(value)) for (const name of listOfStrings(entry)) out.add(name);
  return [...out];
}

/**
 * The **role names** a role claim carries. Same three shapes; the map is read the other way round,
 * because there its *keys* are the roles.
 *
 * Each key is offered twice — bare, and qualified by every subject it applies to, so
 * `{ "admin": ["PODP"] }` yields both `admin` and `PODP.admin`. A realm that scopes roles per
 * application may name the portal's administrator role either way and there is no way to tell
 * which from inside the token. Offering both costs one comparison and removes a configuration
 * failure whose only symptom is that nobody is an administrator.
 */
export function roleNamesAt(claims: Record<string, unknown>, path: string): string[] {
  const value = claimAt(claims, path);
  if (!isMap(value)) return listOfStrings(value);
  const out = new Set<string>();
  for (const [role, entry] of Object.entries(value)) {
    out.add(role);
    for (const subject of listOfStrings(entry)) out.add(`${subject}.${role}`);
  }
  return [...out];
}
