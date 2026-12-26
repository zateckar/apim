/**
 * The backends the edge cases need beside realworld/origin.ts, in the same process:
 *
 *   19086  raw TCP: answers that are not HTTP, end early, carry two lengths or more bytes than they announced
 *   19087  a WebSocket echo, an A2A agent, and a stand-in for the Confluent REST Proxy
 *
 * and the behaviours `handle` in origin.ts asks for here: encoded answers, statuses, credentials a backend checks,
 * and what a backend saw of a request.
 */
import { createHmac } from "node:crypto";
import { brotliCompressSync, deflateSync, gzipSync, zstdCompressSync } from "node:zlib";
import { A2aAgent } from "../tools/a2a/agent.ts";

export const RAW_PORT = Number(process.env.RW_RAW_PORT ?? 19086);
export const MORE_PORT = Number(process.env.RW_MORE_PORT ?? 19087);

/** What a raw answer is named for, and what the caller is owed for it. */
export const RAW = {
  garbage: 502, "half-head": 502, truncated: 502, "bad-chunk": 502, "two-lengths": 502,
  hints: 200, extra: 200, "no-length": 200, hang: 504,
} as const;
export type RawKind = keyof typeof RAW;

const document = (title: string) => JSON.stringify({ id: 1, title, rows: [{ id: 0, message: "m".repeat(64) }] });
const head = (extra: string) => `HTTP/1.1 200 OK\r\ncontent-type: application/json\r\n${extra}\r\n`;

/** The bytes of one raw answer, and whether the connection stays open after them. */
export function rawAnswer(kind: string, id: string): { bytes: string; keep: boolean } | null {
  const body = document(id);
  const whole = `${head(`content-length: ${body.length}\r\n`)}${body}`;
  switch (kind) {
    case "garbage": return { bytes: "\x01\x02 this is no protocol at all\r\n\r\n", keep: false };
    case "half-head": return { bytes: "HTTP/1.1 200 OK\r\ncontent-ty", keep: false };
    case "truncated": return { bytes: `${head(`content-length: ${body.length + 4000}\r\n`)}${body}`, keep: false };
    case "bad-chunk": return { bytes: `${head("transfer-encoding: chunked\r\n")}zz\r\n${body}\r\n0\r\n\r\n`, keep: false };
    case "two-lengths": return { bytes: `${head(`content-length: ${body.length}\r\ncontent-length: ${body.length - 7}\r\n`)}${body}`, keep: false };
    case "hints": return { bytes: `HTTP/1.1 103 Early Hints\r\nlink: </a.css>; rel=preload\r\n\r\n${whole}`, keep: true };
    // A second answer nobody asked for. Whoever uses this connection next must not be given it.
    case "extra": return { bytes: `${whole}${head(`content-length: ${document("poisoned").length}\r\n`)}${document("poisoned")}`, keep: true };
    case "no-length": return { bytes: `${head("connection: close\r\n")}${body}`, keep: false };
    case "hang": return null;
    default: return { bytes: "HTTP/1.1 404 Not Found\r\ncontent-length: 0\r\n\r\n", keep: true };
  }
}

function serveRaw() {
  Bun.listen<{ text: string }>({
    hostname: process.env.RW_BIND ?? "0.0.0.0",
    port: RAW_PORT,
    socket: {
      open(socket) { socket.data = { text: "" }; },
      data(socket, chunk) {
        socket.data.text += chunk.toString("latin1");
        const end = socket.data.text.indexOf("\r\n\r\n");
        if (end < 0) return;
        const request = socket.data.text.slice(0, end);
        socket.data.text = "";
        const kind = /^\w+ \/([a-z-]+)/.exec(request)?.[1] ?? "";
        const answer = rawAnswer(kind, /\r\nx-rw-id: ([^\r]*)/i.exec(request)?.[1] ?? "none");
        if (!answer) return;
        socket.write(Buffer.from(answer.bytes, "latin1"));
        if (!answer.keep) socket.end();
      },
      error() {},
    },
  });
}

/** The REST Proxy's produce call, answered as v3 does, with the record it was given beside it. */
async function produce(request: Request, topic: string): Promise<Response> {
  const record = (await request.json().catch(() => null)) as { value?: { type?: string; data?: unknown } } | null;
  if (record?.value?.type !== "JSON") return Response.json({ error_code: 400, message: "not a JSON record" }, { status: 400 });
  return Response.json({ error_code: 200, cluster_id: "rw", topic_name: topic, partition_id: 0, offset: Math.floor(Date.now() / 1000), data: record.value.data });
}

function serveMore() {
  const agent = new A2aAgent({ port: MORE_PORT, name: "Real-world agent", publicUrl: `http://${process.env.RW_ORIGIN_NAME ?? "rw-origin-a"}:${MORE_PORT}/a2a` });
  Bun.serve<{ silent: boolean }>({
    port: MORE_PORT,
    hostname: process.env.RW_BIND ?? "0.0.0.0",
    idleTimeout: 255,
    async fetch(request, server) {
      const url = new URL(request.url);
      const topic = /^\/v3\/clusters\/rw\/topics\/([^/]+)\/records$/.exec(url.pathname)?.[1];
      if (topic) return produce(request, decodeURIComponent(topic));
      if (url.pathname.startsWith("/ws")) {
        if (server.upgrade(request, { data: { silent: url.searchParams.has("silent") } })) return;
        return new Response("a WebSocket was expected", { status: 426 });
      }
      if (url.pathname.startsWith("/a2a")) return agent.fetch(new Request(new URL(url.pathname.slice(4) || "/", url), request));
      return new Response("nothing here", { status: 404 });
    },
    websocket: {
      maxPayloadLength: 16 << 20,
      idleTimeout: 0,
      message(ws, message) {
        if (ws.data.silent) return;
        if (message === "close-me") return void ws.close(4001, "asked to");
        if (typeof message === "string" && message.startsWith("burst:")) {
          for (let i = 0; i < Number(message.slice(6)); i++) ws.send(`burst ${i}`);
          return;
        }
        ws.send(message);
      },
    },
  });
}

export function startMore() {
  serveRaw();
  serveMore();
  console.log(`[origin] raw answers on ${RAW_PORT}, WebSocket, A2A and Kafka REST on ${MORE_PORT}`);
}

// ------------------------------------------------------------------------- behaviours for origin.ts

const encoders = { gzip: gzipSync, deflate: deflateSync, br: brotliCompressSync, zstd: zstdCompressSync } as const;
export type Encoding = keyof typeof encoders;
export const ENCODINGS = Object.keys(encoders) as Encoding[];

let bomb: Buffer | undefined;
/** 64 KB that inflate to 64 MB of a valid document's title. */
const inflating = () => (bomb ??= gzipSync(Buffer.concat([Buffer.from('{"id":1,"title":"'), Buffer.alloc(64 << 20, 0x61), Buffer.from('","rows":[]}')])));

/** The backend's own tokens, good for a minute, so the gateway has to fetch another while traffic runs. */
const TOKEN_SECRET = "rw-token-signing";
const tokenFor = (exp: number) => `rwb.${exp}.${createHmac("sha256", TOKEN_SECRET).update(String(exp)).digest("hex")}`;
export const HMAC_APP = "rwapp";
export const HMAC_KEY = "cmVhbC13b3JsZC1zaWduaW5nLWtleQ==";

export interface Seen { method: string; path: string; headers: Record<string, string | string[] | undefined>; body: Buffer }
export interface Answer { status: number; body: string | Buffer; headers?: Record<string, string | string[]> }

const JSON_TYPE = { "content-type": "application/json" };

/** One of the extra behaviours, or nothing when `behaviour` is not one of them. */
export function moreBehaviour(behaviour: string, rest: string[], q: URLSearchParams, seen: Seen, issue: (rows: number) => unknown): Answer | null {
  const authorization = String(seen.headers.authorization ?? "");
  switch (behaviour) {
    case "coded": {
      const encoding = (q.get("enc") ?? "gzip") as Encoding;
      return { status: 200, body: Buffer.from(encoders[encoding](Buffer.from(JSON.stringify(issue(200))))), headers: { ...JSON_TYPE, "content-encoding": encoding } };
    }
    // The coding ends before its document does.
    case "coded-short": {
      const whole = gzipSync(Buffer.from(JSON.stringify(issue(200))));
      return { status: 200, body: whole.subarray(0, whole.length - 40), headers: { ...JSON_TYPE, "content-encoding": "gzip" } };
    }
    case "bomb": return { status: 200, body: inflating(), headers: { ...JSON_TYPE, "content-encoding": "gzip" } };
    case "status": {
      const status = Number(rest[0]);
      const headers: Record<string, string> = status === 301 || status === 302 || status === 307 ? { location: "https://elsewhere.rw.example/moved?a=1&b=2" }
        : status === 304 ? { etag: '"rw-1"' } : status === 206 ? { ...JSON_TYPE, "content-range": "bytes 0-9/100" } : JSON_TYPE;
      return { status, body: status === 204 || status === 304 ? "" : JSON.stringify({ status }), headers };
    }
    case "bighead": {
      const headers: Record<string, string | string[]> = { ...JSON_TYPE, "set-cookie": Array.from({ length: 6 }, (_, i) => `rw${i}=${"c".repeat(900)}; Path=/; HttpOnly`) };
      for (let i = 0; i < 40; i++) headers[`x-rw-large-${i}`] = "v".repeat(400);
      return { status: 200, body: JSON.stringify(issue(2)), headers };
    }
    case "oauth-token": {
      const ok = authorization === `Basic ${btoa("rw-client:rw-client-secret")}` && new URLSearchParams(seen.body.toString()).get("grant_type") === "client_credentials";
      if (!ok) return { status: 401, body: '{"error":"invalid_client"}', headers: JSON_TYPE };
      return { status: 200, body: JSON.stringify({ access_token: tokenFor(Math.floor(Date.now() / 1000) + 60), token_type: "Bearer", expires_in: 60 }), headers: JSON_TYPE };
    }
    case "protected": {
      const [, exp = "0"] = /^Bearer rwb\.(\d+)\./.exec(authorization) ?? [];
      const good = authorization === `Bearer ${tokenFor(Number(exp))}` && Number(exp) >= Date.now() / 1000;
      return good ? { status: 200, body: JSON.stringify(issue(2)), headers: JSON_TYPE } : { status: 401, body: "no valid backend token" };
    }
    case "signed": {
      const date = String(seen.headers["x-sa-date"] ?? "");
      const canonical = `${seen.method}\n\n\n\nx-sa-date:${date}\n/${HMAC_APP}/rw/signed`;
      const good = authorization === `SaKeyLite ${HMAC_APP}:${createHmac("sha256", Buffer.from(HMAC_KEY, "base64")).update(canonical).digest("base64")}`
        && Math.abs(Date.parse(date) - Date.now()) < 300_000;
      return good ? { status: 200, body: JSON.stringify(issue(2)), headers: JSON_TYPE } : { status: 401, body: "the signature does not match" };
    }
    case "wrapped": return { status: 200, body: JSON.stringify({ data: [{ id: 7, internal: "do not show", old: "renamed", text: "x".repeat(200) }], count: 1 }), headers: JSON_TYPE };
    case "soap12": {
      const operation = /action="?[^";]*:(\w+)"?/.exec(String(seen.headers["content-type"] ?? ""))?.[1] ?? "Read";
      return { status: 200, headers: { "content-type": "application/soap+xml; charset=utf-8" },
        body: `<s:Envelope xmlns:s="http://www.w3.org/2003/05/soap-envelope"><s:Body><m:${operation}Response xmlns:m="urn:rw:enterprise"><m:value>result</m:value></m:${operation}Response></s:Body></s:Envelope>` };
    }
    case "secured": {
      const good = authorization.startsWith("Basic ") && atob(authorization.slice(6)).startsWith("rw-user:rw-pass-");
      return good ? { status: 200, body: JSON.stringify(issue(2)), headers: JSON_TYPE } : { status: 401, body: "no backend password" };
    }
    // What the backend was sent, for a caller to compare: the gateway is judged on both sides of it.
    case "files":
    case "mirror": return { status: 200, body: JSON.stringify({ method: seen.method, path: seen.path, headers: seen.headers, bytes: seen.body.length }), headers: JSON_TYPE };
    case "things": return { status: 200, body: seen.method === "HEAD" ? "" : JSON.stringify({ id: rest[0], method: seen.method, bytes: seen.body.length }), headers: JSON_TYPE };
    default: return null;
  }
}
