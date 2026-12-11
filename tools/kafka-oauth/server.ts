/**
 * The lab's OAuth authorization server for Kafka's OAUTHBEARER listener (kafka-workspace, "Access is
 * granted to a principal, one operation at a time": an OAuth grant's principal is a client id).
 *
 * Production has a real identity provider; the lab needs something the broker can verify a token
 * against without one, and an unsecured JWT would prove nothing about the ACLs. So this is the small
 * real thing: the client-credentials grant, RS256 tokens whose `sub` is the client id, and a JWKS the
 * broker fetches (`sasl.oauthbearer.jwks.endpoint.url`). The key pair is made at start; the broker
 * refreshes the JWKS when it meets a key id it does not know.
 *
 * Clients come from a JSON file of `{ "<client id>": "<secret>" }`, read on every request so a client
 * added for a test needs no restart. Nothing here is a runtime dependency of the control plane; it
 * runs in its own container (docker-compose.kafka.yml).
 *
 *   POST /oauth2/token   grant_type=client_credentials, client id and secret by Basic or form
 *   GET  /jwks           the public key
 *   GET  /healthz
 */

export {};

const port = Number(process.env.PORT ?? 9810);
const issuer = process.env.OAUTH_ISSUER ?? `http://kafka-oauth:${port}`;
const audience = process.env.OAUTH_AUDIENCE ?? "kafka";
const clientsFile = process.env.OAUTH_CLIENTS_FILE ?? "/lab/oauth-clients.json";
const lifetime = Number(process.env.OAUTH_TOKEN_SECONDS ?? 3600);

const keys = (await crypto.subtle.generateKey(
  { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
  true,
  ["sign", "verify"],
)) as CryptoKeyPair;
const kid = crypto.randomUUID();
const jwk = { ...(await crypto.subtle.exportKey("jwk", keys.publicKey)), kid, use: "sig", alg: "RS256" };

function b64url(data: Uint8Array | string): string {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
  return Buffer.from(bytes).toString("base64url");
}

async function sign(claims: Record<string, unknown>): Promise<string> {
  const head = b64url(JSON.stringify({ alg: "RS256", typ: "JWT", kid }));
  const body = b64url(JSON.stringify(claims));
  const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", keys.privateKey, new TextEncoder().encode(`${head}.${body}`));
  return `${head}.${body}.${b64url(new Uint8Array(signature))}`;
}

async function clients(): Promise<Record<string, string>> {
  try {
    return (await Bun.file(clientsFile).json()) as Record<string, string>;
  } catch {
    return {};
  }
}

/** Constant-time on equal lengths; a length difference is not a secret worth hiding here. */
function same(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function oauthError(status: number, error: string, description: string): Response {
  return Response.json({ error, error_description: description }, { status });
}

Bun.serve({
  port,
  hostname: "0.0.0.0",
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/healthz") return Response.json({ ok: true, issuer, audience });
    if (url.pathname === "/jwks" || url.pathname === "/.well-known/jwks.json") return Response.json({ keys: [jwk] });
    if (url.pathname !== "/oauth2/token") return oauthError(404, "not_found", `${req.method} ${url.pathname}`);
    if (req.method !== "POST") return oauthError(405, "invalid_request", "POST the token request");

    const form = new URLSearchParams(await req.text());
    let id = form.get("client_id") ?? "";
    let secret = form.get("client_secret") ?? "";
    const basic = /^Basic\s+(.+)$/i.exec(req.headers.get("authorization") ?? "");
    if (basic) {
      const [user, ...rest] = Buffer.from(basic[1]!, "base64").toString("utf8").split(":");
      id = decodeURIComponent(user ?? "");
      secret = decodeURIComponent(rest.join(":"));
    }
    if (form.get("grant_type") !== "client_credentials")
      return oauthError(400, "unsupported_grant_type", "only client_credentials");
    const known = (await clients())[id];
    if (!id || known === undefined || !same(known, secret)) return oauthError(401, "invalid_client", "unknown client or wrong secret");

    const now = Math.floor(Date.now() / 1000);
    const scope = form.get("scope") ?? "kafka";
    const token = await sign({ iss: issuer, sub: id, aud: audience, iat: now, nbf: now, exp: now + lifetime, scope, client_id: id });
    return Response.json({ access_token: token, token_type: "Bearer", expires_in: lifetime, scope });
  },
});

console.log(`kafka-oauth on :${port}, issuer ${issuer}, audience ${audience}, clients from ${clientsFile}`);
