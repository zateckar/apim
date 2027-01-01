/**
 * What the steady load cannot be: requests that are wrong, hostile, enormous, abandoned or unusual, protocols other than
 * HTTP/1.1, TLS that must be refused, and bursts that meet every limit and see it let go again.
 *
 * Runs beside realworld/load.ts when RW_EDGE_RPS is above 0, the case that waited longest first, at each dev gateway in
 * turn; or by itself, once over, at every gateway:
 *
 *   bun realworld/edge.ts [case …]     # exit code 1 when one failed
 *
 * Each case knows the one right answer, from openspec/specs, and throws when it gets another. Three ways in are told
 * apart, because they answer differently and rightly so: the production `ingress`, an `edge` NGINX that asks for client
 * certificates, and `direct`, the gateway's own TLS 1.3 listener.
 */
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { connect as connectHttp2, constants as h2, type ClientHttp2Session } from "node:http2";
import { connect as connectTcp } from "node:net";
import { document, hashOf } from "./bulk.ts";
import { AUDIENCE, credentials, ISSUER, signJwt } from "./creds.ts";
import { loadState, PKI, type EstateApi, type State } from "./estate.ts";
import { live } from "./live.ts";
import { planned } from "./planned.ts";
import { KEY_HEADER, ORIGIN_HEADER, type Credentials } from "./profiles.ts";
import { CA, deliveries, mint, openssl, request, tlsFetch, Wire, type Answer } from "./wire.ts";

type Way = "ingress" | "edge" | "direct";
export interface Target { way: Way; base: string; host: string; port: number; prefix: string }
const target = (way: Way, base: string): Target => {
  const url = new URL(base);
  return { way, base, host: url.hostname, port: Number(url.port || 443), prefix: url.pathname.replace(/\/$/, "") };
};
export const TARGETS: Target[] = [
  ...(process.env.RW_GATEWAY_URL ?? "https://localhost/dev").split(",").map((base, i) => target(i === 0 ? "ingress" : "edge", base)),
  ...(process.env.RW_TLS_URL ? [target("direct", process.env.RW_TLS_URL)] : []),
];

function expect(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}
const short = (text: string | Buffer) => text.toString().slice(0, 160).replace(/\s+/g, " ");

/** What a case is given: the gateway it is run at, and the estate through it. */
class Context {
  readonly id = `edge-${Date.now().toString(36)}-${randomBytes(4).toString("hex")}`;
  constructor(readonly t: Target, readonly state: State, readonly creds: Credentials) {}

  api(profile: string, nth = 0): EstateApi {
    const api = this.state.apis.filter((a) => a.profile === profile && !a.gone && a.productId)[nth];
    expect(api, `the estate has no ${profile} API; run estate.ts edge`);
    return api;
  }
  /** The API that has one policy option and nothing else (options.ts). */
  option(id: string): EstateApi {
    const api = this.state.apis.find((a) => a.profile === "policy" && a.units?.[0] === id && !a.gone && a.productId);
    expect(api, `the estate has no API with ${id}; run estate.ts edge`);
    return api;
  }
  /** The API in front of one of servers.ts. */
  server(id: string): EstateApi {
    const api = this.state.apis.find((a) => a.profile === "server" && a.units?.[0] === id && !a.gone && a.productId);
    expect(api, `the estate has no API with the server ${id}; run estate.ts edge`);
    return api;
  }
  key(api: EstateApi) { return this.state.keys[api.productId!]!.dev!.primaryKey; }
  partnerKey(api: EstateApi) { return this.state.partner![api.productId!]!.primaryKey; }
  path(api: EstateApi, path: string) { return `${this.t.prefix}${api.basePath}${path}`; }

  /** An answer whose head has come, and whose body is the caller's to read. */
  async begin(api: EstateApi, path: string, init: RequestInit & { headers?: Record<string, string> } = {}) {
    // The gateway's own listener ends a connection that idled for ten seconds, and a call that meets that end is lost with
    // it: any HTTP/1.1 client has to live with it, and http/reused-and-idle looks at it alone.
    return tlsFetch(`${this.t.base}${api.basePath}${path}`, { ...(this.t.way === "direct" ? { keepalive: false } : {}), ...init, headers: { [KEY_HEADER]: this.key(api), "x-rw-id": this.id, ...init.headers } });
  }
  async ask(api: EstateApi, path: string, init: RequestInit & { headers?: Record<string, string> } = {}) {
    const started = Date.now(), response = await this.begin(api, path, init);
    return { status: response.status, headers: response.headers, text: await response.text(), ms: Date.now() - started };
  }
  wire(more: { cert?: string; key?: string } = {}) { return Wire.open({ host: this.t.host, port: this.t.port, ...more }); }
  /** The headers of a sound request, for a case to spoil. */
  headers(api: EstateApi, ...more: Array<[string, string]>): Array<[string, string]> {
    return [["Host", new URL(this.t.base).host], [KEY_HEADER, this.key(api)], ["x-rw-id", this.id], ...more];
  }
  /** A request on a connection of its own, which is closed after its answer. */
  async once(bytes: string | Buffer, options: { cert?: string; key?: string; head?: boolean } = {}): Promise<Answer | null> {
    const wire = await this.wire(options);
    try {
      wire.send(bytes);
      return await wire.next({ head: options.head });
    } finally { wire.close(); }
  }
}

interface Case {
  name: string;
  /** Which ways in it applies to; all unless said. */
  at?: Way[];
  /** How long after its last run at one gateway it is due again. */
  everySec?: number;
  /** Alone among the bursts, because they would spend each other's limits. */
  burst?: boolean;
  /** Runs for minutes, beside the others. */
  long?: boolean;
  run: (c: Context) => Promise<void>;
}

const jsonBody = { "content-type": "application/json" };
const ITEM = JSON.stringify({ name: "edge", quantity: 3 });
const refusedAs = (answer: { status: number; text: string }, status: number, words?: RegExp) => {
  expect(answer.status === status, `status ${answer.status}, expected ${status}: ${short(answer.text)}`);
  if (words) expect(words.test(answer.text), `the refusal does not say why: ${short(answer.text)}`);
};
/** Turned away as a client can act on: when to come back, and in JSON. */
const turnedAway = (answer: { status: number; headers: Headers }) =>
  (answer.status === 503 || answer.status === 429) && /^[1-9]\d*$/.test(answer.headers.get("retry-after") ?? "") && /json/.test(answer.headers.get("content-type") ?? "");

// ------------------------------------------------------------------------- requests that are not HTTP, or hide another

/** Each hides or garbles something. `inner` is a whole request that must never be answered or reach a backend. */
type Spoil = (c: Context, api: EstateApi, inner: string) => string | Buffer;
const host = (c: Context) => new URL(c.t.base).host;
const post = (c: Context, api: EstateApi, more: Array<[string, string]>, body: string) => request("POST", c.path(api, "/items"), c.headers(api, ["Content-Type", "application/json"], ...more), body);
const GARBLED: Record<string, Spoil> = {
  "two-lengths": (c, api, inner) => post(c, api, [["Content-Length", String(ITEM.length)], ["Content-Length", String(ITEM.length + inner.length)]], ITEM + inner),
  "length-list": (c, api, inner) => post(c, api, [["Content-Length", `${ITEM.length}, ${ITEM.length + inner.length}`]], ITEM + inner),
  "length-sign": (c, api) => post(c, api, [["Content-Length", `+${ITEM.length}`]], ITEM),
  "te-unknown": (c, api, inner) => post(c, api, [["Transfer-Encoding", "xchunked"]], `${ITEM.length.toString(16)}\r\n${ITEM}\r\n0\r\n\r\n${inner}`),
  "te-twice": (c, api, inner) => post(c, api, [["Transfer-Encoding", "chunked"], ["Transfer-Encoding", "identity"]], `${ITEM.length.toString(16)}\r\n${ITEM}\r\n0\r\n\r\n${inner}`),
  "space-before-colon": (c, api, inner) => post(c, api, [["Transfer-Encoding ", "chunked"], ["Content-Length", "4"]], `0\r\n\r\n${inner}`),
  "folded-header": (c, api, inner) => post(c, api, [["X-Folded", "a\r\n Transfer-Encoding: chunked"], ["Transfer-Encoding", "\r\n chunked"]], `0\r\n\r\n${inner}`),
  "nul-in-header": (c, api) => request("GET", c.path(api, "/fast"), c.headers(api, ["X-Nul", "a\0b"])),
  "bad-chunk-size": (c, api, inner) => post(c, api, [["Transfer-Encoding", "chunked"]], `zz\r\n${ITEM}\r\n0\r\n\r\n${inner}`),
  "huge-chunk-size": (c, api) => post(c, api, [["Transfer-Encoding", "chunked"]], `fffffffffffffffff\r\n${ITEM}\r\n`),
  "no-host": (c, api) => request("GET", c.path(api, "/fast"), c.headers(api).slice(1)),
  "two-hosts": (c, api) => request("GET", c.path(api, "/fast"), [["Host", "elsewhere.rw.example"], ...c.headers(api)]),
  "space-in-target": (c, api) => request("GET", `${c.path(api, "/fast")} HTTP/1.1 x`, c.headers(api)),
  "no-version": (c, api) => `GET ${c.path(api, "/fast")}\r\n${KEY_HEADER}: ${c.key(api)}\r\n\r\n`,
  "bad-method": (c, api) => request("G<T", c.path(api, "/fast"), c.headers(api)),
  "random-bytes": () => Buffer.concat([randomBytes(400), Buffer.from("\r\n\r\n")]),
};

const wrongPaths = (base: string) => [
  "/.env", "/wp-login.php", "/admin", "/actuator/env", "/.git/config", "/cgi-bin/../../../bin/sh", `${base}/../../../etc/passwd`, `${base}/%2e%2e/%2e%2e/etc/passwd`,
  `${base}/..;/fast`, `${base}/..%2ffast`, `${base}//fast`, `${base}/fast%00`, `${base}/fast\\..\\x`, `${base}/nothing-here`, `${base}x/fast`, `${base}/FAST`,
];

// --------------------------------------------------------------------------------------------------------- HTTP/2

function session(t: Target): Promise<ClientHttp2Session> {
  return new Promise((resolve, reject) => {
    const s = connectHttp2(`https://${t.host}:${t.port}`, { ca: CA });
    s.once("connect", () => resolve(s));
    s.on("error", reject);
    setTimeout(() => reject(new Error("no HTTP/2 connection in 10 s")), 10_000).unref();
  });
}
function overHttp2(s: ClientHttp2Session, c: Context, api: EstateApi, method: string, path: string, more: Record<string, string> = {}, body?: Buffer) {
  return new Promise<{ status: number; text: string }>((resolve, reject) => {
    const stream = s.request({ ":method": method, ":path": c.path(api, path), ":authority": host(c), [KEY_HEADER]: c.key(api), "x-rw-id": c.id, ...more });
    const timer = setTimeout(() => { stream.close(h2.NGHTTP2_CANCEL); reject(new Error(`${method} ${path} over HTTP/2: no answer in 30 s`)); }, 30_000);
    let status = 0;
    const parts: Buffer[] = [];
    stream.on("response", (headers) => (status = Number(headers[":status"])));
    stream.on("data", (part: Buffer) => parts.push(part));
    stream.on("end", () => { clearTimeout(timer); resolve({ status, text: Buffer.concat(parts).toString() }); });
    stream.on("error", (error) => { clearTimeout(timer); reject(error); });
    stream.end(body);
  });
}

// ------------------------------------------------------------------------------------------------------ WebSocket

class Socket {
  readonly got: Array<string | Buffer> = [];
  closed: { code: number; reason: string } | null = null;
  private constructor(readonly ws: WebSocket) {}
  static open(url: string, key: string): Promise<Socket> {
    return new Promise((resolve, reject) => {
      // @ts-ignore Bun's WebSocket takes headers and a CA
      const ws = new WebSocket(url.replace(/^http/, "ws"), { headers: { [KEY_HEADER]: key }, tls: CA ? { ca: CA } : undefined });
      ws.binaryType = "nodebuffer" as BinaryType;
      const socket = new Socket(ws);
      ws.onopen = () => resolve(socket);
      ws.onmessage = ({ data }) => socket.got.push(data as string | Buffer);
      ws.onclose = ({ code, reason }) => { socket.closed = { code, reason }; reject(new Error(`the WebSocket closed with ${code} ${reason}`)); };
      ws.onerror = () => {};
    });
  }
  async take(count: number, timeoutMs = 15_000) {
    for (const until = Date.now() + timeoutMs; this.got.length < count; await Bun.sleep(20)) {
      expect(!this.closed, `the WebSocket closed with ${this.closed?.code} after ${this.got.length} of ${count} messages`);
      expect(Date.now() < until, `${this.got.length} of ${count} messages in ${timeoutMs} ms`);
    }
    return this.got.splice(0, count);
  }
  async ended(timeoutMs = 15_000) {
    for (const until = Date.now() + timeoutMs; !this.closed && Date.now() < until;) await Bun.sleep(20);
    return this.closed;
  }
}
export const openSocket = Socket.open;

// ------------------------------------------------------------------------------------------------------------ TLS

const pem = (name: string) => ({ cert: readFileSync(`${PKI}/${name}.pem`, "utf8"), key: readFileSync(`${PKI}/${name}.key`, "utf8") });
/** What each way in answers a client certificate: 0 is a handshake that fails. The gateway's own listener reads no CRL. */
const CERTIFICATES: Record<string, Record<Way, number>> = {
  "consumer-client": { ingress: 401, edge: 200, direct: 200 },
  "stranger-client": { ingress: 401, edge: 403, direct: 403 },
  "consumer-expired": { ingress: 401, edge: 400, direct: 0 },
  "consumer-revoked": { ingress: 401, edge: 403, direct: 200 },
  "foreign-client": { ingress: 401, edge: 400, direct: 0 },
  none: { ingress: 401, edge: 401, direct: 401 },
};
/** What openssl is told to offer, and whether each way in may take it. */
const OFFERS: Array<{ name: string; args: string[]; taken: Way[] }> = [
  { name: "1.3", args: ["-tls1_3"], taken: ["ingress", "edge", "direct"] },
  { name: "1.2", args: ["-tls1_2"], taken: ["ingress", "edge"] },
  { name: "1.1", args: ["-tls1_1", "-cipher", "ALL:@SECLEVEL=0"], taken: [] },
  { name: "1.0", args: ["-tls1", "-cipher", "ALL:@SECLEVEL=0"], taken: [] },
  { name: "cbc", args: ["-tls1_2", "-cipher", "ECDHE-ECDSA-AES128-SHA256:ECDHE-RSA-AES128-SHA256:ECDHE-ECDSA-AES256-SHA:@SECLEVEL=0"], taken: [] },
  { name: "static-rsa", args: ["-tls1_2", "-cipher", "AES128-GCM-SHA256:AES128-SHA:@SECLEVEL=0"], taken: [] },
  { name: "chacha", args: ["-tls1_3", "-ciphersuites", "TLS_CHACHA20_POLY1305_SHA256"], taken: [] },
  { name: "post-quantum", args: ["-tls1_3", "-groups", "X25519MLKEM768"], taken: ["ingress", "edge", "direct"] },
  { name: "p384", args: ["-tls1_3", "-groups", "P-384"], taken: ["ingress", "edge", "direct"] },
  { name: "x25519", args: ["-tls1_3", "-groups", "X25519"], taken: [] },
  { name: "p256", args: ["-tls1_3", "-groups", "P-256"], taken: [] },
];

// ---------------------------------------------------------------------------------------------------------- cases

/** One body or token and what it must be answered. */
const BODIES: Array<[string, string | Buffer, Record<string, string>, number, RegExp?]> = [
  ["malformed", '{"name":"x",,}', jsonBody, 400],
  ["cut-short", ITEM.slice(0, -4), jsonBody, 400],
  ["empty", "", jsonBody, 400],
  ["wrong-type", ITEM, { "content-type": "text/plain" }, 415],
  ["deep", `{"name":"x","quantity":1,"a":${"[".repeat(5000)}${"]".repeat(5000)}}`, jsonBody, 400],
  ["duplicate-keys", '{"name":"x","name":"y","quantity":1}', jsonBody, 400],
  ["not-utf8", Buffer.from([0x7b, 0x22, 0x6e, 0x61, 0x6d, 0x65, 0x22, 0x3a, 0x22, 0xff, 0xfe, 0x22, 0x7d]), jsonBody, 400],
  ["huge-number", '{"name":"x","quantity":1e999999}', jsonBody, 400],
  ["too-large", JSON.stringify({ name: "x".repeat(2 << 20), quantity: 1 }), jsonBody, 413],
];
const XML = (body: string, doctype = "") => `<?xml version="1.0"?>${doctype}<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" xmlns:m="urn:rw:enterprise"><s:Body>${body}</s:Body></s:Envelope>`;
const LOL = Array.from({ length: 9 }, (_, i) => `<!ENTITY l${i + 1} "${`&l${i};`.repeat(10)}">`).join("");
const XMLS: Record<string, string> = {
  "entity-bomb": XML("<m:ReadRequest><m:value>&l9;</m:value></m:ReadRequest>", `<!DOCTYPE x [<!ENTITY l0 "lol">${LOL}]>`),
  "external-entity": XML("<m:ReadRequest><m:value>&e;</m:value></m:ReadRequest>", '<!DOCTYPE x [<!ENTITY e SYSTEM "file:///etc/passwd">]>'),
  unclosed: XML("<m:ReadRequest><m:value>x</m:ReadRequest>"),
  deep: XML(`${"<m:a>".repeat(3000)}${"</m:a>".repeat(3000)}`),
  "not-xml": '{"json":true}',
};

const token = (header: Record<string, unknown>, claims: Record<string, unknown>, signature = "") =>
  `${[header, claims].map((part) => Buffer.from(JSON.stringify(part)).toString("base64url")).join(".")}.${signature}`;
const claims = (more: Record<string, unknown> = {}) => {
  const now = Math.floor(Date.now() / 1000);
  return { iss: ISSUER, aud: AUDIENCE, sub: "rw-consumer", scope: "rw.read", iat: now, nbf: now - 60, exp: now + 600, ...more };
};
const TOKENS: Record<string, { make: () => Promise<string> | string; status: number }> = {
  valid: { make: () => signJwt(PKI, claims()), status: 200 },
  unsigned: { make: () => token({ alg: "none", typ: "JWT" }, claims()), status: 401 },
  "public-key-as-secret": { make: () => token({ alg: "HS256", typ: "JWT", kid: "rw-1" }, claims(), "c2lnbmF0dXJl"), status: 401 },
  altered: { make: async () => { const [head, , signature] = (await signJwt(PKI, claims())).split("."); return `${head}.${Buffer.from(JSON.stringify(claims({ sub: "admin" }))).toString("base64url")}.${signature}`; }, status: 401 },
  "other-audience": { make: () => signJwt(PKI, claims({ aud: "api://other" })), status: 401 },
  "other-issuer": { make: () => signJwt(PKI, claims({ iss: "https://evil.example/" })), status: 401 },
  "not-yet": { make: () => signJwt(PKI, claims({ nbf: Math.floor(Date.now() / 1000) + 3600 })), status: 401 },
  "no-scope": { make: () => signJwt(PKI, claims({ scope: "rw.other" })), status: 403 },
  garbage: { make: () => "not.a.token", status: 401 },
};

/** `n` calls at once, as the statuses they got, properly turned away or not. */
const together = async (c: Context, api: EstateApi, n: number, path: string) =>
  Promise.all(Array.from({ length: n }, (_, i) => c.ask(api, path, { headers: { "x-rw-id": `${c.id}-${i}` } })));

export const CASES: Case[] = [
  ...Object.entries(GARBLED).map(([name, spoil]): Case => ({
    name: `http/${name}`,
    run: async (c) => {
      const api = c.api("core");
      const hidden = `${c.id}-hidden`;
      const inner = request("GET", c.path(api, "/fast"), [["Host", host(c)], [KEY_HEADER, c.key(api)], ["x-rw-id", hidden]]);
      const wire = await c.wire();
      try {
        wire.send(spoil(c, api, inner));
        const answer = await wire.next();
        expect(!answer || (answer.status >= 400 && answer.status < 502), `answered ${answer?.status}: ${short(answer?.body ?? "")}`);
        const second = await wire.next({ timeoutMs: 3000 }).catch(() => null);
        expect(!second || second.status >= 400, `the hidden request was answered ${second?.status}`);
      } finally { wire.close(); }
      expect(await deliveries(hidden) === 0, "the hidden request reached a backend");
    },
  })),
  {
    // A length beside chunks: the chunks decide, and what follows them must not be read as part of the body.
    name: "http/length-and-chunks",
    run: async (c) => {
      const api = c.api("core");
      const hidden = `${c.id}-hidden`;
      const inner = request("GET", c.path(api, "/fast"), [["Host", host(c)], [KEY_HEADER, c.key(api)], ["x-rw-id", hidden]]);
      const wire = await c.wire();
      try {
        wire.send(post(c, api, [["Content-Length", "6"], ["Transfer-Encoding", "chunked"]], `${ITEM.length.toString(16)}\r\n${ITEM}\r\n0\r\n\r\n${inner}`));
        const answer = await wire.next();
        expect(!answer || answer.status === 201 || (answer.status >= 400 && answer.status < 500), `answered ${answer?.status}`);
        // RFC 9112, 6.1: whoever takes such a request ends the connection after it.
        expect(await wire.next({ timeoutMs: 3000 }).catch(() => null) === null, "the request behind it was answered on the same connection");
      } finally { wire.close(); }
      expect(await deliveries(hidden) === 0, "the request behind it reached a backend");
    },
  },
  {
    name: "http/plain-text-to-tls",
    run: (c) => new Promise<void>((resolve, reject) => {
      const socket = connectTcp(c.t.port, c.t.host, () => socket.write(`GET / HTTP/1.1\r\nHost: ${host(c)}\r\n\r\n`));
      let got = "";
      const timer = setTimeout(() => { socket.destroy(); reject(new Error("plain HTTP on the TLS port was neither answered nor closed in 15 s")); }, 15_000);
      const done = () => { clearTimeout(timer); socket.destroy(); /^HTTP\/1\.1 (2|5)/.test(got) ? reject(new Error(short(got))) : resolve(); };
      socket.on("data", (chunk) => { got += chunk.toString("latin1"); done(); });
      socket.on("error", done);
      socket.on("close", done);
    }),
  },
  {
    name: "http/unknown-paths",
    run: async (c) => {
      const api = c.api("core");
      for (const path of wrongPaths(api.basePath)) {
        const answer = await c.once(request("GET", `${c.t.prefix}${path}`, c.headers(api)));
        expect(answer && [400, 403, 404].includes(answer.status), `${path} → ${answer?.status}`);
        expect(/json/.test(answer.headers.get("content-type") ?? ""), `${path} → ${answer.status} in ${answer.headers.get("content-type")}`);
      }
      expect(await deliveries(c.id) === 0, "one of them reached a backend");
    },
  },
  {
    // NGINX says it before the gateway: its request id is 32 hexadecimal digits, a gateway's is its instance and a number.
    name: "http/outside-the-domains", at: ["ingress", "edge"],
    run: async (c) => {
      const by = async (path: string) => {
        const answer = await c.once(request("GET", `${c.t.prefix}${path}`, c.headers(c.api("core"))));
        expect(answer?.status === 404, `${path} → ${answer?.status}`);
        const { requestId } = JSON.parse(answer.body.toString()) as { requestId?: string };
        expect(requestId, `${path} → a 404 without a requestId`);
        return /^[0-9a-f]{32}$/.test(requestId) ? "NGINX" : "the gateway";
      };
      const domain = `/${c.api("core").basePath.split("/")[1]}`;
      for (const path of ["/.env", "/wp-login.php", "/admin", "/.git/config", "/", `${domain}x/fast`, `${domain.toUpperCase()}/fast`, "/kafka-proxies/x"])
        expect(await by(path) === "NGINX", `${path} got as far as the gateway`);
      for (const path of [`${domain}/nothing-here`, "/kafka-proxy/nothing-here"]) expect(await by(path) === "the gateway", `${path} was turned away by NGINX`);
    },
  },
  {
    name: "http/private-endpoints", at: ["ingress"],
    run: async (c) => {
      for (const path of ["/healthz", "/readyz", "/metrics", "/api/session"]) {
        const status = (await tlsFetch(`${c.t.base}${path}`)).status;
        expect(status === 404, `${path} is answered ${status} to the world`);
      }
    },
  },
  {
    name: "http/methods",
    run: async (c) => {
      const api = c.api("core");
      for (const method of ["GET", "PUT", "PATCH", "DELETE"]) {
        const body = method === "PUT" || method === "PATCH";
        const answer = await c.ask(api, "/things/5?n=1", { method, ...(body ? { body: ITEM, headers: jsonBody } : {}) });
        expect(answer.status === 200 && answer.text.includes(`"method":"${method}"`), `${method} → ${answer.status} ${short(answer.text)}`);
      }
      refusedAs(await c.ask(api, "/things/5", { method: "POST", body: ITEM, headers: jsonBody }), 404, /not an operation/);
      const wire = await c.wire();
      try {
        wire.send(request("HEAD", c.path(api, "/things/5"), c.headers(api)));
        const head = await wire.next({ head: true });
        expect(head?.status === 200, `HEAD → ${head?.status}`);
        // Read as an answer of its own: a body after HEAD would be taken for it.
        wire.send(request("GET", c.path(api, "/fast"), c.headers(api)));
        expect((await wire.next())?.status === 200, "the request after HEAD was not answered");
      } finally { wire.close(); }
      for (const method of ["TRACE", "CONNECT", "PROPFIND"]) {
        const answer = await c.once(request(method, c.path(api, "/fast"), c.headers(api)));
        expect(!answer || (answer.status >= 400 && answer.status < 500) || answer.status === 501, `${method} → ${answer?.status}`);
      }
    },
  },
  {
    name: "http/pipeline",
    run: async (c) => {
      const api = c.api("core");
      const wire = await c.wire();
      try {
        const ids = [0, 1, 2, 3].map((i) => `${c.id}-${i}`);
        wire.send(ids.map((id, i) => request("GET", c.path(api, `/latency?ms=${(3 - i) * 80}`), [["Host", host(c)], [KEY_HEADER, c.key(api)], ["x-rw-id", id]])).join(""));
        for (const id of ids) {
          const answer = await wire.next();
          expect(answer?.status === 200 && answer.headers.get("x-rw-echo-id") === id, `expected the answer of ${id}, got ${answer?.status} of ${answer?.headers.get("x-rw-echo-id")}`);
        }
      } finally { wire.close(); }
    },
  },
  {
    // One connection used thirty times, left alone for longer than most idle limits, then used again.
    name: "http/reused-and-idle", everySec: 300,
    run: async (c) => {
      const api = c.api("core");
      const wire = await c.wire();
      try {
        for (let i = 0; i < 30; i++) {
          wire.send(request("GET", c.path(api, "/fast"), c.headers(api)));
          expect((await wire.next())?.status === 200, `request ${i} on one connection was not answered`);
        }
        // The gateway's own listener gives an idle connection ten seconds, the time it gives a request's headers.
        await Bun.sleep(c.t.way === "direct" ? 7_000 : 20_000);
        expect(!wire.closed, "the connection was closed while it was idle");
        wire.send(request("GET", c.path(api, "/fast"), c.headers(api)));
        expect((await wire.next())?.status === 200, "no answer after idle seconds");
      } finally { wire.close(); }
    },
  },
  {
    name: "http/expect-continue",
    run: async (c) => {
      const api = c.api("core");
      const wire = await c.wire();
      try {
        wire.send(post(c, api, [["Content-Length", String(ITEM.length)], ["Expect", "100-continue"]], ""));
        await Bun.sleep(400);
        wire.send(ITEM);
        expect((await wire.next())?.status === 201, "an upload that asked first was not accepted");
      } finally { wire.close(); }
    },
  },
  {
    name: "http/chunks-and-trailers",
    run: async (c) => {
      const chunks = [...ITEM].map((char) => `1;note=x\r\n${char}\r\n`).join("");
      const api = c.api("core");
      const answer = await c.once(post(c, api, [["Transfer-Encoding", "chunked"], ["Trailer", "X-Sum"]], `${chunks}0\r\nX-Sum: 1\r\n\r\n`));
      expect(answer?.status === 201 && answer.body.includes('"name":"edge"'), `→ ${answer?.status} ${short(answer?.body ?? "")}`);
    },
  },
  {
    name: "http/version-1.0",
    run: async (c) => {
      const api = c.api("core");
      const answer = await c.once(request("GET", c.path(api, "/fast"), c.headers(api)).replace("HTTP/1.1", "HTTP/1.0"));
      expect(answer?.status === 200 && !answer.headers.has("transfer-encoding"), `→ ${answer?.status}, ${answer?.headers.get("transfer-encoding")}`);
    },
  },
  {
    name: "http/large-headers",
    run: async (c) => {
      const api = c.api("core");
      const ask = (headers: Record<string, string>, path = "/mirror") => c.ask(api, path, { headers });
      for (const [what, headers] of [["7 KB in one", { "x-rw-large": "v".repeat(7000) }], ["cookies of 6 KB", { cookie: `a=${"c".repeat(6000)}` }],
        ["40 of 200 bytes", Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`x-rw-h${i}`, "v".repeat(200)]))]] as const) {
        const answer = await ask(headers);
        const seen = (JSON.parse(answer.text) as { headers?: Record<string, string> }).headers ?? {};
        expect(answer.status === 200 && Object.entries(headers).every(([name, value]) => seen[name] === value), `${what} → ${answer.status}, and the backend did not get them all`);
      }
      const query = `/mirror?q=${"q".repeat(6000)}`;
      expect((await ask({}, query)).text.includes("q".repeat(6000)), "a query of 6 KB did not arrive");
      for (const [what, bytes] of [["64 KB of headers", request("GET", c.path(api, "/fast"), c.headers(api, ...Array.from({ length: 16 }, (_, i): [string, string] => [`x-h${i}`, "v".repeat(4000)])))],
        ["one header of 100 KB", request("GET", c.path(api, "/fast"), c.headers(api, ["x-h", "v".repeat(100_000)]))],
        ["a path of 64 KB", request("GET", c.path(api, `/fast?q=${"q".repeat(65_000)}`), c.headers(api))],
        ["500 headers", request("GET", c.path(api, "/fast"), c.headers(api, ...Array.from({ length: 500 }, (_, i): [string, string] => [`x-h${i}`, "v"])))]] as const) {
        const answer = await c.once(bytes).catch((error: Error) => { if (/ECONNRESET|EPIPE/.test(String(error))) return null; throw error; });
        expect(!answer || answer.status === 200 || (answer.status >= 400 && answer.status < 500), `${what} → ${answer?.status}`);
      }
    },
  },
  {
    name: "http/query-untouched",
    run: async (c) => {
      const query = "/mirror?q=%F0%9F%98%80%2B+%26%3D%2F%25&rid=a%20b&q=second";
      const { path } = JSON.parse((await c.ask(c.api("core"), query)).text) as { path: string };
      expect(path === query, `the backend was asked for ${path}`);
    },
  },

  // -------------------------------------------------------------------------------------------------- bodies
  ...BODIES.map(([name, body, headers, status, words]): Case => ({
    name: `body/${name}`,
    run: async (c) => {
      refusedAs(await c.ask(c.api("core"), "/items", { method: "POST", body: body as BodyInit, headers }), status, words);
      expect(await deliveries(c.id) === 0, "it reached the backend");
    },
  })),
  ...Object.entries(XMLS).map(([name, body]): Case => ({
    name: `xml/${name}`,
    run: async (c) => {
      const answer = await c.ask(c.api("xml"), "", { method: "POST", body, headers: { "content-type": "text/xml; charset=utf-8", soapaction: '"urn:rw:enterprise:Read"' } });
      refusedAs(answer, 400);
      expect(/Fault>/.test(answer.text), `refused, but not with a SOAP fault: ${short(answer.text)}`);
      expect(!/root:|lollol/.test(answer.text), "an entity was expanded");
      expect(await deliveries(c.id) === 0, "it reached the backend");
    },
  })),
  {
    name: "body/other-types",
    run: async (c) => {
      const bytes = randomBytes(300_000);
      const form = new FormData();
      form.append("file", new Blob([bytes as BlobPart]), "a.bin");
      for (const [what, body, headers] of [["bytes", bytes, { "content-type": "application/octet-stream" }], ["a form", "a=1&b=%20", { "content-type": "application/x-www-form-urlencoded" }], ["text", "žluťoučký", { "content-type": "text/plain" }], ["a file", form, {}]] as const) {
        const answer = await c.ask(c.api("files"), "/files", { method: "POST", body: body as BodyInit, headers });
        expect(answer.status === 200, `${what} → ${answer.status} ${short(answer.text)}`);
        if (what === "bytes") expect(answer.headers.get("x-rw-request-sha256") === createHash("sha256").update(bytes).digest("hex"), "the bytes changed on the way");
      }
    },
  },
  {
    name: "body/chunked-too-large",
    run: async (c) => {
      const api = c.api("core");
      const chunk = `10000\r\n${"x".repeat(65_536)}\r\n`;
      const wire = await c.wire();
      try {
        wire.send(post(c, api, [["Transfer-Encoding", "chunked"]], ""), ...Array.from({ length: 40 }, () => chunk), "0\r\n\r\n");
        expect((await wire.next())?.status === 413, "2.5 MB without a length was not refused with 413");
      } finally { wire.close(); }
    },
  },
  {
    // Compressed bodies are not taken where the body is the protocol.
    name: "body/compressed-soap",
    run: async (c) => {
      const body = Bun.gzipSync(Buffer.from(XML("<m:ReadRequest><m:value>x</m:value></m:ReadRequest>")));
      const answer = await c.ask(c.api("xml"), "", { method: "POST", body, headers: { "content-type": "text/xml", "content-encoding": "gzip", soapaction: '"urn:rw:enterprise:Read"' } });
      expect(answer.status === 400 || answer.status === 415, `→ ${answer.status} ${short(answer.text)}`);
    },
  },
  {
    name: "slow/upload", everySec: 180,
    run: async (c) => {
      const api = c.api("core");
      const wire = await c.wire();
      try {
        wire.send(post(c, api, [["Content-Length", String(ITEM.length)]], ""));
        for (const char of ITEM) { wire.send(char); await Bun.sleep(250); }
        expect((await wire.next())?.status === 201, "an upload of eight seconds was not accepted");
      } finally { wire.close(); }
      const times = await deliveries(c.id);
      expect(times === 1, `it was delivered ${times} times`);
    },
  },
  {
    name: "slow/headers", everySec: 300,
    run: async (c) => {
      const wire = await c.wire();
      try {
        wire.send(`GET ${c.path(c.api("core"), "/fast")} HTTP/1.1\r\nHost: ${host(c)}\r\n`);
        for (let i = 0; i < 90 && !wire.closed; i++) { wire.send(`X-Slow-${i}: 1\r\n`); await Bun.sleep(1000); }
        expect(wire.closed, "a request whose headers never end held its connection for 90 s");
      } finally { wire.close(); }
    },
  },
  {
    name: "slow/reader", everySec: 180,
    run: async (c) => {
      const api = c.api("json-2k");
      const wanted = document("json", "5m", "Response").hash;
      const { body } = document("json", "2k", "Request");
      const wire = await c.wire();
      try {
        wire.send(request("POST", c.path(api, "/orders?size=5m"), c.headers(api, ["Content-Type", "application/json"], ["Content-Length", String(body.length)])), body);
        for (let i = 0; i < 16; i++) { wire.socket.pause(); await Bun.sleep(400); wire.socket.resume(); await Bun.sleep(50); }
        const answer = await wire.next({ timeoutMs: 60_000 });
        expect(answer?.status === 200 && hashOf(answer.body) === wanted, `a slow reader got ${answer?.status} and ${answer?.body.length} bytes`);
      } finally { wire.close(); }
    },
  },
  {
    name: "slow/never-reads", everySec: 600, long: true,
    run: async (c) => {
      const api = c.api("json-2k");
      const { body } = document("json", "2k", "Request");
      const wire = await c.wire();
      wire.socket.pause();
      wire.send(request("POST", c.path(api, "/orders?size=5m"), c.headers(api, ["Content-Type", "application/json"], ["Content-Length", String(body.length)])), body);
      await Bun.sleep(45_000);
      wire.close();
      expect((await c.ask(c.api("core"), "/fast")).status === 200, "the gateway does not answer after a client that never read");
    },
  },
  {
    name: "leave/mid-upload",
    run: async (c) => {
      const api = c.api("core");
      const wire = await c.wire();
      wire.send(post(c, api, [["Content-Length", String(ITEM.length)]], ITEM.slice(0, 9)));
      await Bun.sleep(300);
      wire.close();
      await Bun.sleep(1000);
      expect(await deliveries(c.id) === 0, "half a request reached the backend");
    },
  },
  {
    name: "leave/mid-answer",
    run: async (c) => {
      const api = c.api("core");
      await Promise.all(Array.from({ length: 5 }, async (_, i) => {
        const wire = await c.wire();
        wire.send(request("GET", c.path(api, i % 2 ? "/latency?ms=1500" : "/fast?rows=4096"), c.headers(api)));
        await Bun.sleep(30 + i * 60);
        wire.close();
      }));
      expect((await c.ask(api, "/fast")).status === 200, "the gateway does not answer after clients that left");
    },
  },
  {
    name: "leave/mid-stream",
    run: async (c) => {
      const api = c.api("stream");
      const wire = await c.wire();
      wire.send(request("GET", c.path(api, "/sse?events=100&gap=100"), c.headers(api, ["Accept", "text/event-stream"])));
      await Bun.sleep(1500);
      wire.close();
      expect((await c.ask(api, "/sse?events=2&gap=50", { headers: { accept: "text/event-stream" } })).text.includes("event: end"), "the next stream did not arrive whole");
    },
  },
  { name: "leave/half-a-handshake", run: async (c) => { const socket = connectTcp(c.t.port, c.t.host); socket.on("error", () => {}); socket.write(Buffer.from([0x16, 0x03, 0x01, 0x02, 0x00, 0x01])); await Bun.sleep(5000); socket.destroy(); } },

  // ------------------------------------------------------------------------------------------ who is asking
  {
    name: "key/none-wrong-other",
    run: async (c) => {
      const api = c.api("core");
      const key = (value: string) => c.ask(api, "/fast", { headers: { [KEY_HEADER]: value } });
      refusedAs(await key(""), 401, /subscription key/i);
      refusedAs(await key("0".repeat(32)), 401, /subscription key/i);
      refusedAs(await key(c.key(c.api("rate"))), 403);
      const query = await c.once(request("GET", c.path(api, `/fast?${KEY_HEADER}=${c.key(api)}`), [["Host", host(c)]]));
      expect(query?.status === 401 || query?.status === 400, `a key in the query was answered ${query?.status}`);
    },
  },
  ...Object.entries(TOKENS).map(([name, { make, status }]): Case => ({
    name: `token/${name}`,
    run: async (c) => {
      const answer = await c.ask(c.api("jwt"), "/fast", { headers: { authorization: `Bearer ${await make()}` } });
      expect(answer.status === status, `→ ${answer.status}, expected ${status}: ${short(answer.text)}`);
    },
  })),
  {
    name: "forged/address",
    run: async (c) => {
      const lies: Array<Record<string, string>> = [{ "x-forwarded-for": "192.0.2.7" }, { forwarded: "for=192.0.2.7" }, { "x-real-ip": "192.0.2.7" }, { "true-client-ip": "192.0.2.7" }];
      for (const headers of lies) {
        refusedAs(await c.ask(c.api("ipallow"), "/fast", { headers }), 403, /not allowed/);
      }
    },
  },
  {
    name: "forged/certificate",
    run: async (c) => {
      refusedAs(await c.ask(c.api("mtls"), "/fast", { headers: { "x-client-cert-subject-dn": "CN=rw-consumer", "x-client-cert-issuer-dn": "CN=apim realworld CA", "x-client-cert-verify": "SUCCESS" } }), 401);
    },
  },
  {
    name: "forged/seen-by-backend",
    run: async (c) => {
      const trace = randomBytes(16).toString("hex");
      const answer = await c.ask(c.api("core"), "/mirror", { headers: { "x-forwarded-for": "6.6.6.6", forwarded: "for=6.6.6.6", "x-forwarded-host": "evil.example", "x-client-cert-subject-dn": "CN=evil", traceparent: `00-${trace}-00f067aa0ba902b7-01`, "x-request-id": c.id } });
      const { headers } = JSON.parse(answer.text) as { headers: Record<string, string> };
      expect(!JSON.stringify(headers).includes("6.6.6.6") && !JSON.stringify(headers).includes("evil"), `the backend was told ${short(JSON.stringify(headers))}`);
      expect(!(KEY_HEADER in headers), "the backend was given the subscription key");
      expect(headers.traceparent?.includes(trace) && !headers.traceparent.includes("00f067aa0ba902b7"), `traceparent ${headers.traceparent}`);
      expect(headers["x-request-id"] === c.id && answer.headers.get("x-request-id") === c.id, `x-request-id ${headers["x-request-id"]}, ${answer.headers.get("x-request-id")}`);
      expect(!/nginx|bun|hyper/i.test(`${answer.headers.get("server")} ${answer.headers.get("x-powered-by")}`), `Server: ${answer.headers.get("server")}`);
    },
  },
  {
    // One subscriber's stored answer must never be another's.
    name: "cache/apart",
    run: async (c) => {
      const api = c.api("cache");
      const path = `/mirror?rid=${c.id}`;
      const ask = async (key: string, who: string) => { const r = await c.ask(api, path, { headers: { [KEY_HEADER]: key, "x-rw-id": `${c.id}-${who}` } }); return { hit: r.headers.get("x-cache"), of: (JSON.parse(r.text) as { headers: Record<string, string> }).headers["x-rw-id"] }; };
      const [first, second, other] = [await ask(c.key(api), "a1"), await ask(c.key(api), "a2"), await ask(c.partnerKey(api), "b1")];
      expect(first.hit === "miss" && second.hit === "hit" && second.of === `${c.id}-a1`, `the second call was a ${second.hit} of ${second.of}`);
      expect(other.hit === "miss" && other.of === `${c.id}-b1`, `another subscriber got a ${other.hit} of ${other.of}`);
      refusedAs(await c.ask(api, path, { headers: { [KEY_HEADER]: "0".repeat(32) } }), 401);
    },
  },
  {
    name: "cors/preflight",
    run: async (c) => {
      const api = c.api("cors");
      const ask = (origin: string, method: string) => tlsFetch(`${c.t.base}${api.basePath}/fast`, { method, headers: { origin, "access-control-request-method": "GET", "x-rw-id": c.id } });
      const allowed = await ask(ORIGIN_HEADER, "OPTIONS");
      expect(allowed.status === 204 && allowed.headers.get("access-control-allow-origin") === ORIGIN_HEADER, `preflight → ${allowed.status}`);
      const other = await ask("https://evil.example", "OPTIONS");
      expect(!other.headers.has("access-control-allow-origin"), `an unknown origin was allowed: ${other.headers.get("access-control-allow-origin")}`);
      expect(await deliveries(c.id) === 0, "a preflight reached the backend");
    },
  },

  // ----------------------------------------------------------------------------------------------------- TLS
  ...OFFERS.map(({ name, args, taken }): Case => ({
    name: `tls/${name}`,
    run: async (c) => {
      const { shaken, output } = await openssl(c.t, args);
      const wanted = taken.includes(c.t.way);
      expect(shaken === wanted, `${wanted ? "refused" : "accepted"}: ${short(output.slice(-400))}`);
      // Refused by the other side, not by the openssl that asked.
      if (!wanted) expect(/alert|unexpected eof|reset/i.test(output), `openssl never asked: ${short(output)}`);
    },
  })),
  { name: "tls/unknown-name", at: ["ingress"], run: async (c) => expect(!(await openssl(c.t, ["-servername", "elsewhere.rw.example"])).shaken, "a name nobody configured was served") },
  {
    name: "tls/certificates",
    run: async (c) => {
      const api = c.api("mtls");
      for (const [name, wanted] of Object.entries(CERTIFICATES)) {
        const status = await c.once(request("GET", c.path(api, "/fast"), c.headers(api)), name === "none" ? {} : pem(name)).then((answer) => answer?.status ?? 0, (error: Error) => {
          if (/no answer|no TLS/.test(error.message)) throw error;
          return 0;
        });
        expect(status === wanted[c.t.way], `${name} → ${status || "a failed handshake"}, expected ${wanted[c.t.way] || "a failed handshake"}`);
      }
    },
  },

  // -------------------------------------------------------------------------------------------------- HTTP/2
  {
    name: "h2/parallel",
    run: async (c) => {
      const api = c.api("core");
      const s = await session(c.t);
      try {
        const answers = await Promise.all(Array.from({ length: 60 }, (_, i) => overHttp2(s, c, api, "GET", `/latency?ms=${50 + (i % 7) * 40}`)));
        expect(answers.every((a) => a.status === 200 && a.text.startsWith('{"id":1')), `statuses ${[...new Set(answers.map((a) => a.status))]}`);
      } finally { s.destroy(); }
    },
  },
  {
    name: "h2/upload-and-headers",
    run: async (c) => {
      const s = await session(c.t);
      try {
        const bytes = randomBytes(600_000);
        const answer = await overHttp2(s, c, c.api("files"), "POST", "/files", { "content-type": "application/octet-stream", "x-rw-large": "v".repeat(6000) }, bytes);
        expect(answer.status === 200 && answer.text.includes(`"bytes":${bytes.length}`), `→ ${answer.status} ${short(answer.text.slice(-200))}`);
        const refused = await overHttp2(s, c, c.api("core"), "POST", "/items", jsonBody, Buffer.alloc(2 << 20, 0x20));
        expect(refused.status === 413, `2 MB over HTTP/2 → ${refused.status}`);
        expect((await overHttp2(s, c, c.api("core"), "GET", "/fast")).status === 200, "the connection is of no use after a refusal");
      } finally { s.destroy(); }
    },
  },
  {
    // Streams opened and taken back at once: the connection and the gateway go on.
    name: "h2/cancelled",
    run: async (c) => {
      const api = c.api("core");
      const s = await session(c.t);
      try {
        for (let i = 0; i < 40; i++) {
          const stream = s.request({ ":method": "GET", ":path": c.path(api, "/latency?ms=2000"), ":authority": host(c), [KEY_HEADER]: c.key(api) });
          stream.on("error", () => {});
          if (i % 2) await Bun.sleep(5);
          stream.close(h2.NGHTTP2_CANCEL);
        }
        expect((await overHttp2(s, c, api, "GET", "/fast")).status === 200, "no answer after forty cancelled streams");
      } finally { s.destroy(); }
    },
  },

  // ----------------------------------------------------------------------------------------------- WebSocket, streams, A2A
  {
    name: "ws/echo",
    run: async (c) => {
      const api = c.api("ws");
      const socket = await Socket.open(`${c.t.base}${api.basePath}/ws`, c.key(api));
      // The backend is open once it answered; before that the gateway holds 1 MiB at most.
      socket.ws.send("open");
      expect((await socket.take(1))[0] === "open", "the first message did not come back");
      const big = "é".repeat(500_000);
      const bytes = randomBytes(100_000);
      for (const message of ["hello", big, bytes, ""]) socket.ws.send(message as string);
      const got = await socket.take(4);
      expect(got[0] === "hello" && got[1] === big && bytes.equals(got[2] as Buffer) && got[3] === "", "the messages came back changed or out of order");
      socket.ws.send("burst:500");
      expect((await socket.take(500)).every((message, i) => message === `burst ${i}`), "a burst of 500 messages came out of order");
      socket.ws.send("close-me");
      const closed = await socket.ended();
      // Never the backend's own code: the gateway says which side went.
      expect(closed?.code === 1000 && closed.reason === "backend", `the backend's close arrived as ${closed?.code} ${closed?.reason}`);
    },
  },
  {
    name: "ws/refused",
    run: async (c) => {
      const api = c.api("ws");
      const upgrade = (key: string, path = "/ws") => c.once(request("GET", c.path(api, path), [["Host", host(c)], [KEY_HEADER, key], ["Connection", "Upgrade"], ["Upgrade", "websocket"], ["Sec-WebSocket-Version", "13"], ["Sec-WebSocket-Key", randomBytes(16).toString("base64")]]));
      expect((await upgrade("wrong"))?.status === 401, "a WebSocket without a key was not refused with 401");
      expect((await upgrade(c.key(api), "/nothing"))?.status === 404, "a WebSocket to an undeclared path was not refused with 404");
    },
  },
  {
    name: "ws/long", everySec: 700, long: true,
    run: async (c) => {
      const api = c.api("ws");
      const socket = await Socket.open(`${c.t.base}${api.basePath}/ws`, c.key(api));
      for (let i = 0; i < 60; i++) {
        socket.ws.send(`tick ${i}`);
        expect((await socket.take(1))[0] === `tick ${i}`, `message ${i} came back as another`);
        await Bun.sleep(5000);
      }
      socket.ws.close(1000);
    },
  },
  {
    name: "sse/long", everySec: 700, long: true,
    run: async (c) => {
      const api = c.api("stream");
      const response = await tlsFetch(`${c.t.base}${api.basePath}/sse?events=60&gap=5000`, { headers: { [KEY_HEADER]: c.key(api), "x-rw-id": c.id, accept: "text/event-stream" }, signal: AbortSignal.timeout(400_000) });
      const text = await response.text();
      const events = text.split("\n\n").filter((block) => block.startsWith("id:")).length;
      expect(response.status === 200 && events === 60 && text.includes("event: end"), `five minutes of events ended after ${events} of 60`);
    },
  },
  {
    name: "a2a/card",
    run: async (c) => {
      const answer = await c.ask(c.api("a2a"), "/.well-known/agent-card.json");
      expect(answer.status === 200 && /"skills"/.test(answer.text), `→ ${answer.status} ${short(answer.text)}`);
      expect(!answer.text.includes("rw-origin"), "the card sends consumers past the gateway");
    },
  },

  // ----------------------------------------------------------------------- policy options a steady load cannot hold
  {
    // NGINX has no variable for the other names of a certificate, so behind it nobody can be let in by one.
    name: "policy/alternative-name", at: ["edge", "direct"], everySec: 300,
    run: async (c) => {
      const named = await mint(PKI, "rw-consumer", "DNS:consumer.rw.example"), other = await mint(PKI, "rw-consumer", "DNS:other.rw.example");
      for (const profile of ["mtls-san", "cert-san"]) {
        const api = c.api(profile);
        for (const [what, { certPem, keyPem }, wanted] of [["the right name", named, c.t.way === "direct" ? 200 : 403], ["another name", other, 403]] as const) {
          const answer = await c.once(request("GET", c.path(api, "/fast"), c.headers(api)), { cert: certPem, key: keyPem });
          expect(answer?.status === wanted, `${what} at ${profile} → ${answer?.status}, expected ${wanted}: ${short(answer?.body ?? "")}`);
        }
      }
    },
  },
  {
    name: "policy/clock-skew",
    run: async (c) => {
      const ended = (sec: number) => signJwt(PKI, claims({ exp: Math.floor(Date.now() / 1000) - sec }));
      const wide = c.option("auth.jwt:skew"), usual = c.api("jwt");
      const recent = await c.ask(wide, "/fast", { headers: { "x-rw-set-jwt": `Bearer ${await ended(200)}` } });
      expect(recent.status === 200, `a token that ended 200 s ago, with 300 s allowed → ${recent.status} ${short(recent.text)}`);
      refusedAs(await c.ask(wide, "/fast", { headers: { "x-rw-set-jwt": `Bearer ${await ended(400)}` } }), 401);
      refusedAs(await c.ask(usual, "/fast", { headers: { authorization: `Bearer ${await ended(200)}` } }), 401);
    },
  },
  {
    name: "policy/stream-count", everySec: 180,
    run: async (c) => {
      const api = c.api("stream-count"), accept = { accept: "text/event-stream" };
      // A place is taken when the backend begins to answer, and one with little CPU may need seconds for that: after a fixed
      // wait the third was now and then before the second (2026-12-31).
      const open = await Promise.all([0, 1].map((i) => c.begin(api, "/sse?events=40&gap=150", { headers: { ...accept, "x-rw-id": `${c.id}-${i}` } })));
      const third = await c.ask(api, "/sse?events=1&gap=1", { headers: accept });
      expect(turnedAway(third) && /concurrent-connection ceiling/.test(third.text), `a third stream of two → ${third.status} ${short(third.text)}`);
      const whole = await Promise.all(open.map((a) => a.text()));
      expect(open.every((a) => a.status === 200) && whole.every((text) => text.includes("event: end")), "a stream did not arrive whole beside the one that was refused");
      expect((await c.ask(api, "/sse?events=1&gap=1", { headers: accept })).status === 200, "a freed place was not given to the next stream");
    },
  },
  ...([
    ["policy/stream-lifetime", "/sse?events=40&gap=500", 5000, 9000, (text) => text.includes("event 7")],
    ["policy/stream-idle", "/sse?events=3&gap=8000", 2500, 6500, (text) => text.includes("event 0") && !text.includes("event 1")],
    ["policy/stream-bytes", "/sse?events=2000&gap=2", 0, 5000, (text) => text.length > 1500 && text.length <= 3100],
  ] as Array<[string, string, number, number, (text: string) => boolean]>).map(([name, path, least, most, right]): Case => ({
    name, everySec: 180,
    run: async (c) => {
      const answer = await c.ask(c.api("stream-short"), path, { headers: { accept: "text/event-stream" } });
      expect(answer.status === 200 && !answer.text.includes("event: end"), `the stream was not ended: ${answer.status}`);
      expect(right(answer.text) && answer.ms >= least && answer.ms <= most, `ended after ${answer.ms} ms and ${answer.text.length} bytes: ${short(answer.text.slice(-80))}`);
    },
  })),
  {
    name: "policy/websocket-limits", everySec: 180,
    run: async (c) => {
      const api = c.api("ws-short"), open = () => Socket.open(`${c.t.base}${api.basePath}/ws`, c.key(api));
      const [quiet, busy] = await Promise.all([open(), open()]);
      for (const socket of [quiet, busy]) { socket.ws.send("open"); await socket.take(1); }
      const third = await c.once(request("GET", c.path(api, "/ws"), [["Host", host(c)], [KEY_HEADER, c.key(api)], ["Connection", "Upgrade"], ["Upgrade", "websocket"], ["Sec-WebSocket-Version", "13"], ["Sec-WebSocket-Key", randomBytes(16).toString("base64")]]));
      expect(third?.status === 503, `a third WebSocket of two → ${third?.status}`);
      const chatter = setInterval(() => { if (!busy.closed) busy.ws.send("tick"); }, 1000);
      const ends = await Promise.all([quiet.ended(), busy.ended()]).finally(() => clearInterval(chatter));
      expect(ends[0]?.code === 1000 && ends[0].reason === "idle", `a silent WebSocket was closed with ${ends[0]?.code} ${ends[0]?.reason}`);
      expect(ends[1]?.code === 1000 && ends[1].reason === "max-connection", `a busy WebSocket was closed with ${ends[1]?.code} ${ends[1]?.reason}`);
      const large = await open();
      large.ws.send("x".repeat(6000));
      const end = await large.ended();
      expect(end?.code === 1000 && end.reason === "byte-budget", `6,000 bytes of 5,000 were closed with ${end?.code} ${end?.reason}`);
    },
  },
  {
    // One count over both APIs of the product.
    name: "burst/product-rate-limit", burst: true, everySec: 600,
    run: async (c) => {
      await Bun.sleep(10_000 - (Date.now() % 10_000) + 700);
      const answers = (await Promise.all([0, 1].map((nth) => together(c, c.api("rate-product", nth), 15, "/fast")))).flat();
      const passed = answers.filter((a) => a.status === 200).length;
      expect(passed === 20 && answers.filter(turnedAway).length === 10, `20 of 30 over two APIs owed, ${passed} passed: ${answers.map((a) => a.status)}`);
    },
  },
  {
    name: "burst/operation-rate-limit", burst: true, everySec: 600,
    run: async (c) => {
      const api = c.api("rate-operation");
      await Bun.sleep(10_000 - (Date.now() % 10_000) + 700);
      const answers = await together(c, api, 9, "/fast");
      const turned = answers.filter((a) => turnedAway(a) && /for this operation/.test(a.text)).length;
      expect(turned === 3, `6 of 9 owed to one operation: ${answers.map((a) => a.status)} ${short(answers.at(-1)!.text)}`);
      expect((await together(c, api, 9, "/mirror")).every((a) => a.status === 200), "another operation was held to that limit");
    },
  },

  {
    // Connections the backend has closed, or is about to: none may cost a call.
    name: "backend/kept-connections", everySec: 300,
    run: async (c) => {
      const calls: number[] = [];
      for (let i = 0; i < 10; i++) {
        const answer = await c.ask(c.server("three-calls"), "/tls");
        expect(answer.status === 200, `call ${i + 1} of ten, three to a connection → ${answer.status}: ${short(answer.text)}`);
        calls.push(Number(answer.headers.get("x-rw-calls")));
      }
      expect(Math.max(...calls) <= 3 && Math.max(...calls) > 1, `the calls had places ${calls} on their connections, of three`);
      for (const rest of [0, 940, 980, 995, 1000, 1005, 1020, 1060, 1500]) {
        await Bun.sleep(rest);
        const answer = await c.ask(c.server("one-second"), "/tls");
        expect(answer.status === 200, `after ${rest} ms on a connection that closes after a second → ${answer.status}: ${short(answer.text)}`);
      }
    },
  },

  // -------------------------------------------------------------------------------------------------- bursts
  {
    name: "burst/rate-limit", burst: true, everySec: 600,
    run: async (c) => {
      const api = c.api("rate");
      // Windows are fixed and start with the clock's own ten seconds.
      const edge = async () => Bun.sleep(10_000 - (Date.now() % 10_000) + 700);
      await edge();
      const answers = await together(c, api, 30, "/fast");
      const passed = answers.filter((a) => a.status === 200).length;
      const turned = answers.filter((a) => a.status === 429 && turnedAway(a)).length;
      expect(passed === 20 && turned === 10, `20 of 30 owed, ${passed} passed and ${turned} were turned away: ${answers.map((a) => a.status)}`);
      await edge();
      expect((await c.ask(api, "/fast")).status === 200, "the next window did not let a call through");
    },
  },
  {
    name: "burst/quota", burst: true, everySec: 900,
    run: async (c) => {
      const api = c.api("quota");
      await Bun.sleep(60_000 - (Date.now() % 60_000) + 1000);
      let spent: { status: number; text: string } | undefined;
      let served = 0;
      for (const until = Date.now() + 45_000; !spent && Date.now() < until;) {
        const answers = await together(c, api, 5, "/fast");
        served += answers.filter((a) => a.status === 200).length;
        spent = answers.find((a) => a.status !== 200);
        await Bun.sleep(700);
      }
      expect(spent?.status === 403, `40 a minute: ${served} served, then ${spent?.status} ${short(spent?.text ?? "")}`);
      expect(served >= 40, `refused after ${served} of 40`);
      await Bun.sleep(60_000 - (Date.now() % 60_000) + 5000);
      expect((await c.ask(api, "/fast")).status === 200, "the next minute did not let a call through");
    },
  },
  {
    name: "burst/bulkhead", burst: true, everySec: 600,
    run: async (c) => {
      const api = c.api("bulkhead");
      const answers = await together(c, api, 12, "/latency?ms=2500");
      const passed = answers.filter((a) => a.status === 200).length;
      expect(passed === 3 && answers.filter(turnedAway).length === 9, `3 of 12 owed: ${answers.map((a) => a.status)}`);
      expect((await c.ask(api, "/fast")).status === 200, "a freed place was not given to the next call");
    },
  },
  {
    name: "burst/breaker", burst: true, everySec: 600,
    run: async (c) => {
      const api = c.api("breaker");
      const open = /circuit breaker is open/;
      for (let i = 0; i < 3; i++) {
        const answer = await c.ask(api, `/flaky?fail=1&rid=${i}`, { headers: { "x-rw-id": `${c.id}-${i}` } });
        expect(answer.status === 503 && !open.test(answer.text), `failure ${i} → ${answer.status} ${short(answer.text)}`);
      }
      const shut = await c.ask(api, "/fast");
      expect(open.test(shut.text) && turnedAway(shut), `after six failures → ${shut.status} ${short(shut.text)}`);
      await Bun.sleep(5600);
      for (let i = 0; i < 3; i++) expect((await c.ask(api, "/fast")).status === 200, "the breaker did not close after a good probe");
    },
  },
  {
    name: "burst/spike", burst: true, everySec: 600,
    run: async (c) => {
      const answers = await together(c, c.api("core", 1), 200, "/fast?rows=150");
      const lost = answers.filter((a) => a.status !== 200 && !turnedAway(a));
      expect(lost.length === 0, `${lost.length} of 200 at once were answered ${[...new Set(lost.map((a) => a.status))]}`);
    },
  },
  {
    name: "burst/large-bodies", burst: true, everySec: 900,
    run: async (c) => {
      const api = c.api("json-5m");
      const { body } = document("json", "5m", "Request");
      const answers = await Promise.all(Array.from({ length: 6 }, (_, i) => c.ask(api, "/orders?size=500k", { method: "POST", body: body as unknown as BodyInit, headers: { ...jsonBody, "x-rw-id": `${c.id}-${i}` } })));
      const lost = answers.filter((a) => a.status !== 200 && !turnedAway(a));
      expect(lost.length === 0, `${lost.length} of 6 uploads of 5 MB at once were answered ${lost.map((a) => a.status)} ${short(lost[0]?.text ?? "")}`);
    },
  },
  {
    // One gateway deals in order, so the shares are close to the weights.
    name: "burst/split", burst: true, everySec: 900,
    run: async (c) => {
      const api = c.api("split");
      const names: Array<string | null> = [];
      for (let i = 0; i < 12; i++) names.push(...(await together(c, api, 10, "/fast")).map((a) => a.headers.get("x-rw-origin")));
      const b = names.filter((name) => name === "rw-origin-b").length;
      expect(names.filter((name) => name === "rw-origin-a").length + b === 120 && b >= 84 && b <= 96, `weights 1 to 3: ${b} of 120 went to the second backend`);
    },
  },
];

// ------------------------------------------------------------------------------------------------- the portal, beside

const PORTAL = process.env.RW_CP_URL;
const portalCase: Case = {
  name: "portal/from-outside", at: ["ingress"],
  run: async () => {
    if (!PORTAL) return;
    const page = await tlsFetch(PORTAL);
    expect(page.status === 200 && /<div id="root"/.test(await page.text()), `the portal's page → ${page.status}`);
    for (const path of ["/api/resources", "/api/subscriptions", "/api/users"]) expect((await tlsFetch(`${PORTAL}${path}`)).status === 401, `${path} was answered without a session`);
    const foreign = await tlsFetch(`${PORTAL}/api/auth/login`, { method: "POST", headers: { ...jsonBody, origin: "https://evil.example" }, body: '{"username":"x","password":"y"}' });
    expect(foreign.status === 403 || foreign.status === 401, `a login from another site → ${foreign.status}`);
    expect((await tlsFetch(`${PORTAL}/api/gateway/poll`, { method: "POST", headers: { ...jsonBody, authorization: "Bearer nobody" }, body: "{}" })).status === 401, "a gateway nobody enrolled was answered");
  },
};
CASES.push(portalCase);

// ------------------------------------------------------------------------------------------------------------ runner

export interface Tally { n: number; failed: number; planned: number }

/** Run one case at one gateway; returns what went wrong, if anything. */
export async function runCase(item: Case, t: Target, state: State, creds: Credentials): Promise<{ problem?: string; planned?: string }> {
  const started = Date.now();
  try {
    await item.run(new Context(t, state, creds));
    return {};
  } catch (error) {
    const problem = `edge/${item.name} via ${t.base}: ${(error as Error).message}`;
    const was = planned(t.base, started) ?? (item === portalCase ? planned("portal", started) : undefined);
    return was ? { planned: was, problem } : { problem };
  }
}

/** Beside the load: about `rps` cases a second until `stop`, each at the gateway where it is most overdue. */
export function startEdge(state: State, rps: number, creds: () => Credentials, stop: { stopped: boolean }, failed: (what: string) => void) {
  const jobs = CASES.flatMap((item) => TARGETS.filter((t) => !item.at || item.at.includes(t.way)).map((t) => ({ item, t, due: Date.now() + Math.random() * (item.everySec ?? 90) * 1000, busy: false })));
  const tally: Record<string, Tally> = {};
  let bursting = false;
  let running = 0;
  const loop = async () => {
    while (!stop.stopped) {
      await Bun.sleep(1000 / rps);
      const now = Date.now();
      const job = jobs.filter((j) => !j.busy && j.due <= now && !(j.item.burst && bursting) && (j.item.long || running < 6)).sort((a, b) => a.due - b.due)[0];
      if (!job) continue;
      job.busy = true;
      if (job.item.burst) bursting = true;
      if (!job.item.long) running++;
      void runCase(job.item, job.t, state, creds()).then((outcome) => {
        live.called(job.t.base, now, outcome.planned ? "planned" : outcome.problem ? "failed" : "ok", job.item.name);
        const entry = (tally[job.item.name] ??= { n: 0, failed: 0, planned: 0 });
        entry.n++;
        if (outcome.planned) entry.planned++;
        else if (outcome.problem) { entry.failed++; failed(outcome.problem); }
      }).finally(() => {
        if (job.item.burst) bursting = false;
        if (!job.item.long) running--;
        job.busy = false;
        job.due = Date.now() + (job.item.everySec ?? 90) * 1000 * (0.8 + Math.random() * 0.4);
      });
    }
  };
  void loop();
  /** This window's: how many ran, and which cases have ever failed. */
  let last = { n: 0, failed: 0 };
  return () => {
    const sum = Object.values(tally).reduce((a, e) => ({ n: a.n + e.n, failed: a.failed + e.failed, planned: a.planned + e.planned }), { n: 0, failed: 0, planned: 0 });
    const window = { window: sum.n - last.n, windowFailed: sum.failed - last.failed };
    last = sum;
    return { ...window, ...sum, cases: Object.keys(tally).length, of: new Set(jobs.map((j) => j.item.name)).size, failing: Object.fromEntries(Object.entries(tally).filter(([, e]) => e.failed)) };
  };
}

if (import.meta.main) {
  const names = process.argv.slice(2);
  const state = loadState();
  const creds = await credentials(PKI, state.basicSecret ?? "");
  const chosen = CASES.filter((item) => (names.length ? names.some((name) => item.name.startsWith(name)) : !item.long));
  let failures = 0;
  // Each gateway in its own lane, and a few cases at once in each; the bursts of one lane after another.
  let turn: Promise<unknown> = Promise.resolve();
  await Promise.all(TARGETS.map(async (t) => {
    const mine = chosen.filter((item) => !item.at || item.at.includes(t.way));
    const report = async (item: Case) => {
      const started = Date.now();
      const { problem } = await runCase(item, t, state, creds);
      if (problem) failures++;
      console.log(`${problem ? "FAIL" : "ok  "} ${t.way.padEnd(7)} ${item.name.padEnd(28)} ${String(Date.now() - started).padStart(6)} ms${problem ? `  ${problem.slice(problem.indexOf(": ") + 2)}` : ""}`);
    };
    const queue = mine.filter((item) => !item.burst);
    await Promise.all(Array.from({ length: 6 }, async () => { for (let item = queue.shift(); item; item = queue.shift()) await report(item); }));
    for (const item of mine.filter((i) => i.burst)) await (turn = turn.then(() => report(item)));
  }));
  console.log(`[edge] ${failures} failed; ${chosen.length} cases at ${TARGETS.map((t) => t.way).join(", ")}`);
  process.exit(failures ? 1 : 0);
}
