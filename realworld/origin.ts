/**
 * The real-world estate's backends: one process, many behaviours, chosen by the first path segment.
 *
 *   bun realworld/origin.ts            # HTTP on RW_HTTP_PORT (19083)
 *   RW_TLS_PORT=8443 RW_TLS_DIR=pki    # also HTTPS, asking for (not requiring) a client certificate
 *
 * Every fault is decided from the request's `x-rw-id`, not drawn at random: the load driver computes
 * the same function, so it knows which exchange should have failed and can tell a gateway that
 * turned a 503 into a 200 (or the reverse) from a backend that misbehaved as told. `faultFor` is
 * exported for that reason.
 *
 * Every response carries what the origin saw — the id, the transport (http, tls, mtls), the client
 * certificate's subject, a digest of the request body, the headers a policy was supposed to set —
 * so the driver verifies the gateway end to end rather than trusting a status code.
 *
 * `/switch/<behaviour>` is that behaviour until `/__outage?sec=20` is asked for: it then answers 503
 * for that long, which is a backend that goes down and comes back, for breakers and pools to meet.
 *
 * `/__audit?id=…` answers how many times an id reached this origin: the exactly-once check for
 * writes, and the at-most-twice check for retried idempotent reads.
 */
import { createHash, createPrivateKey, createPublicKey } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer as createHttp, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as createHttps } from "node:https";
import type { TLSSocket } from "node:tls";

/** The edge cases' backends, where they are asked for: deploy-origin.sh copies this file alone. */
const more = process.env.RW_MORE ? await import("./origin-more.ts") : null;

/** Deterministic per-id fraction in [0, 1). */
export function fraction(id: string, salt = ""): number {
  const digest = createHash("sha256").update(`${salt}:${id}`).digest();
  return digest.readUInt32BE(0) / 0x1_0000_0000;
}

/** Whether `id` is one of the `rate` fraction of exchanges a flaky behaviour fails. */
export function faultFor(id: string, rate: number, salt = "fault"): boolean {
  return fraction(id, salt) < rate;
}

/** A latency in ms for `id`: fixed, uniform, or log-normal with a given median and p99. */
export function latencyFor(id: string, q: URLSearchParams): number {
  const ms = Number(q.get("ms") ?? 0);
  const dist = q.get("dist") ?? "fixed";
  const u = Math.min(Math.max(fraction(id, "latency"), 1e-9), 1 - 1e-9);
  let value = ms;
  if (dist === "uniform") value = ms * 2 * u;
  if (dist === "lognormal") {
    // median ms, p99 given: sigma from ln(p99/median) / z(0.99).
    const p99 = Number(q.get("p99") ?? ms * 10);
    const sigma = Math.log(Math.max(p99, ms + 1) / Math.max(ms, 1)) / 2.326;
    const z = inverseNormal(u);
    value = Math.max(ms, 1) * Math.exp(sigma * z);
  }
  return Math.min(Math.max(0, Math.round(value)), 60_000);
}

/** Acklam's approximation; plenty for shaping a latency distribution. */
function inverseNormal(p: number): number {
  const a = [-39.69683028665376, 220.9460984245205, -275.9285104469687, 138.357751867269, -30.66479806614716, 2.506628277459239];
  const b = [-54.47609879822406, 161.5858368580409, -155.6989798598866, 66.80131188771972, -13.28068155288572];
  const c = [-0.007784894002430293, -0.3223964580411365, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
  const d = [0.007784695709041462, 0.3224671290700398, 2.445134137142996, 3.754408661907416];
  const lo = 0.02425;
  if (p < lo) {
    const q = Math.sqrt(-2 * Math.log(p));
    return (((((c[0]! * q + c[1]!) * q + c[2]!) * q + c[3]!) * q + c[4]!) * q + c[5]!) / ((((d[0]! * q + d[1]!) * q + d[2]!) * q + d[3]!) * q + 1);
  }
  if (p > 1 - lo) return -inverseNormal(1 - p);
  const q = p - 0.5;
  const r = q * q;
  return ((((((a[0]! * r + a[1]!) * r + a[2]!) * r + a[3]!) * r + a[4]!) * r + a[5]!) * q) /
    (((((b[0]! * r + b[1]!) * r + b[2]!) * r + b[3]!) * r + b[4]!) * r + 1);
}

export const SOAP_NS = "urn:rw:enterprise";
export const soapEnvelope = (operation: string, value: string) =>
  `<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body><m:${operation}Response xmlns:m="${SOAP_NS}"><m:value>${value}</m:value></m:${operation}Response></s:Body></s:Envelope>`;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

interface Seen { count: number; transport: string; cert: string; digests: string[] }
/** Two generations: a full one replaces the older. One map of two million took 1.3 GB and slowed the origin until
 *  the gateway in front of it looked saturated (reports/gateway-capacity.md, 2026-12-23). */
const GENERATION = Number(process.env.RW_SEEN ?? 250_000);
let seen = new Map<string, Seen>();
let older = new Map<string, Seen>();
const recall = (id: string) => seen.get(id) ?? older.get(id);
const stats = { requests: 0, byBehaviour: {} as Record<string, number>, started: new Date().toISOString() };

function remember(id: string, transport: string, cert: string, digest: string): number {
  let entry = recall(id);
  if (!entry) {
    if (seen.size >= GENERATION) [older, seen] = [seen, new Map()];
    entry = { count: 0, transport, cert, digests: [] };
    seen.set(id, entry);
  }
  entry.count++;
  if (entry.digests.length < 4) entry.digests.push(digest);
  return entry.count;
}

async function readBody(req: IncomingMessage, limit = 64 * 1024 * 1024): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > limit) throw new Error("body over the origin's limit");
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

function peerOf(req: IncomingMessage, fromFront: boolean): { transport: string; cert: string } {
  // Behind realworld/origin-nginx.conf, NGINX terminates TLS and says what it verified. Bun's
  // node:https neither asks for nor reports a client certificate, so this is how the TLS and mTLS
  // profiles are told apart. Trusted only on the front listener (RW_FRONT_PORT, loopback), which
  // nothing but NGINX is pointed at — never on the plain port a gateway calls, where a forwarded
  // header could otherwise claim a transport that never happened.
  const front = req.headers["x-rw-front-transport"];
  if (fromFront && front) {
    const dn = String(req.headers["x-rw-front-cert"] ?? "");
    return { transport: String(front), cert: /CN=([^,/]+)/.exec(dn)?.[1] ?? "" };
  }
  const socket = req.socket as TLSSocket;
  if (!socket.encrypted) return { transport: "http", cert: "" };
  const peer = socket.getPeerCertificate?.();
  const cn = peer && typeof peer === "object" && peer.subject ? String(peer.subject.CN ?? "") : "";
  return { transport: cn && socket.authorized ? "mtls" : "tls", cert: cn };
}

/** The deterministic JSON document the REST behaviours answer with, `rows` long. */
export function issue(rows: number) {
  return { id: 1, title: "issue", rows: Array.from({ length: rows }, (_, id) => ({ id, message: "m".repeat(64) })) };
}

let outageUntil = 0;
let jwksCache: unknown;
function jwks() {
  if (jwksCache) return jwksCache;
  const dir = process.env.RW_TLS_DIR ?? "/rw/pki";
  const jwk = createPublicKey(createPrivateKey(readFileSync(`${dir}/jwt.key`))).export({ format: "jwk" });
  jwksCache = { keys: [{ ...jwk, kid: "rw-1", alg: "ES256", use: "sig" }] };
  return jwksCache;
}

const MCP_TOOLS = [
  { name: "echo", description: "Echo the message back", inputSchema: { type: "object", required: ["message"], properties: { message: { type: "string", maxLength: 1000 } }, additionalProperties: false } },
  { name: "sum", description: "Add two numbers", inputSchema: { type: "object", required: ["a", "b"], properties: { a: { type: "number" }, b: { type: "number" } }, additionalProperties: false } },
];

async function handle(req: IncomingMessage, res: ServerResponse, fromFront = false) {
  const url = new URL(req.url ?? "/", "http://origin");
  let [, behaviour = "", ...rest] = url.pathname.split("/");
  const q = url.searchParams;
  const id = String(req.headers["x-rw-id"] ?? req.headers["idempotency-key"] ?? "");
  const { transport, cert } = peerOf(req, fromFront);
  stats.requests++;
  stats.byBehaviour[behaviour] = (stats.byBehaviour[behaviour] ?? 0) + 1;

  const evidence: Record<string, string> = {
    "x-rw-origin": process.env.RW_ORIGIN_NAME ?? "origin",
    "x-rw-transport": transport,
    "x-rw-client-cert": cert || "none",
    "x-rw-echo-id": id,
    "x-rw-path": url.pathname,
    ...(fromFront ? { "x-rw-tls": String(req.headers["x-rw-front-protocol"] ?? ""), "x-rw-client-serial": String(req.headers["x-rw-front-serial"] ?? "") } : {}),
  };
  // Headers a policy was supposed to add on the way in come back out, so the driver sees them.
  for (const [name, value] of Object.entries(req.headers)) {
    if (name.startsWith("x-rw-set-") || name === "x-rw-backend-key" || name === "authorization") {
      evidence[`x-rw-saw-${name}`] = Array.isArray(value) ? value.join(",") : String(value);
    }
  }
  const send = (status: number, body: string | Buffer, headers: Record<string, string | string[]> = {}) => {
    res.writeHead(status, { ...evidence, ...headers });
    res.end(body);
  };

  if (behaviour === "__audit") {
    const entry = recall(q.get("id") ?? "");
    return send(200, JSON.stringify(entry ?? { count: 0 }), { "content-type": "application/json" });
  }
  if (behaviour === "__outage") {
    outageUntil = Date.now() + Math.min(Number(q.get("sec") ?? 20), 600) * 1000;
    return send(200, "down");
  }
  if (behaviour === "switch") {
    if (Date.now() < outageUntil) return send(503, "origin outage");
    [behaviour = "", ...rest] = rest;
  }
  if (behaviour === "__stats") return send(200, JSON.stringify({ ...stats, seen: seen.size + older.size }), { "content-type": "application/json" });
  if (behaviour === "healthz") return send(200, "ok");
  // The token issuer the integrations file vets as `rw`: its key set, and an introspection endpoint
  // that calls a token active when the driver minted it as one.
  if (behaviour === "jwks") return send(200, JSON.stringify(jwks()), { "content-type": "application/json" });
  if (behaviour === "introspect") {
    const form = new URLSearchParams((await readBody(req).catch(() => Buffer.alloc(0))).toString());
    const token = form.get("token") ?? "";
    const active = token.startsWith("rw-active-");
    return send(200, JSON.stringify(active ? { active, scope: "rw.read rw.write", sub: token, exp: Math.floor(Date.now() / 1000) + 3600 } : { active }), { "content-type": "application/json" });
  }

  const body = await readBody(req).catch(() => Buffer.alloc(0));
  const digest = createHash("sha256").update(body).digest("hex");
  evidence["x-rw-request-sha256"] = digest;
  const attempts = id ? remember(id, transport, cert, `${req.method} ${url.pathname} ${digest}`) : 1;
  evidence["x-rw-attempt"] = String(attempts);

  // Latency applies before anything else, so every behaviour can also be slow.
  const delay = latencyFor(id || url.pathname, q);
  if (delay > 0) await sleep(delay);

  switch (behaviour) {
    case "fast":
    case "latency":
    case "tls":
    case "mtls-only": {
      if (behaviour === "mtls-only" && transport !== "mtls") return send(401, "client certificate required");
      const rows = Math.min(Number(q.get("rows") ?? 4), 4096);
      return send(200, JSON.stringify(issue(rows)), { "content-type": "application/json" });
    }
    case "flaky": {
      // ?fail=0.2 fails that fraction with 503 — the same ids every time. With ?transient=1 only an
      // id's first attempt fails, which is the fault a retry exists to clear.
      const transient = q.get("transient") === "1";
      if (faultFor(id, Number(q.get("fail") ?? 0.2)) && (!transient || attempts === 1)) {
        return send(503, "flaky origin refused", { "retry-after": "1" });
      }
      return send(200, JSON.stringify(issue(4)), { "content-type": "application/json" });
    }
    case "reset": {
      if (faultFor(id, Number(q.get("fail") ?? 0.2), "reset")) { req.socket.destroy(); return; }
      return send(200, JSON.stringify(issue(4)), { "content-type": "application/json" });
    }
    case "bulk": return send(200, body, { "content-type": "application/json" });
    case "slowhead": return send(200, JSON.stringify(issue(1)), { "content-type": "application/json" });
    case "denied": return send(403, "origin forbidden");
    case "bad": return send(503, "origin error");
    case "credential": {
      // Or that key with a suffix: the churn rotates it while calls run.
      if (!String(req.headers["x-rw-backend-key"] ?? "").startsWith(process.env.RW_BACKEND_KEY ?? "rw-backend-secret")) return send(401, "missing backend credential");
      return send(200, JSON.stringify(issue(2)), { "content-type": "application/json" });
    }
    case "ndjson": {
      // An LLM-style token stream: `tokens` lines, one every `gap` ms, then a done marker. The total
      // is deliberately longer than a typical timeoutMs so an idle bound, not a total, is tested.
      const tokens = Math.min(Number(q.get("tokens") ?? 20), 2000);
      const gap = Math.min(Number(q.get("gap") ?? 50), 5000);
      res.writeHead(200, { ...evidence, "content-type": "application/x-ndjson" });
      for (let i = 0; i < tokens; i++) {
        if (res.destroyed) return;
        res.write(`${JSON.stringify({ index: i, token: `tok${i}` })}\n`);
        await sleep(gap);
      }
      res.end(`${JSON.stringify({ done: true, tokens })}\n`);
      return;
    }
    case "sse":
    case "sse-llm": {
      const events = Math.min(Number(q.get("events") ?? 5), 2000);
      const gap = Math.min(Number(q.get("gap") ?? 100), 10_000);
      res.writeHead(200, { ...evidence, "content-type": "text/event-stream", "cache-control": "no-cache" });
      for (let i = 0; i < events; i++) {
        if (res.destroyed) return;
        res.write(behaviour === "sse" ? `id: ${i}\ndata: event ${i}\n\n` : `data: ${JSON.stringify({ choices: [{ delta: { content: `tok${i}` } }] })}\n\n`);
        await sleep(gap);
      }
      res.end(behaviour === "sse-llm" ? "data: [DONE]\n\n" : "event: end\ndata: end\n\n");
      return;
    }
    case "soap": {
      const action = String(req.headers.soapaction ?? "").replace(/"/g, "");
      const operation = action.split(":").pop() || "Read";
      if (q.has("invalid")) return send(200, soapEnvelope("Unexpected", "x"), { "content-type": "text/xml; charset=utf-8" });
      return send(200, soapEnvelope(operation, "result"), { "content-type": "text/xml; charset=utf-8" });
    }
    case "mcp": return mcp(req, res, body, evidence);
    case "items": {
      // A small REST resource for MCP-from-REST: GET /items/{id}, POST /items, a 404 for id 404.
      if (req.method === "GET" && rest[0]) {
        if (rest[0] === "404") return send(404, JSON.stringify({ error: "no such item" }), { "content-type": "application/json" });
        return send(200, JSON.stringify({ id: rest[0], name: `item ${rest[0]}`, verbose: q.get("verbose") === "true" }), { "content-type": "application/json" });
      }
      if (req.method === "POST") {
        const item = JSON.parse(body.toString() || "{}");
        return send(201, JSON.stringify({ id: "new", ...item }), { "content-type": "application/json" });
      }
      return send(405, "method not allowed");
    }
    default: {
      const answer = more?.moreBehaviour(behaviour, rest, q, { method: req.method ?? "", path: req.url ?? "", headers: req.headers, body }, issue);
      return answer ? send(answer.status, answer.body, answer.headers) : send(404, `no behaviour "${behaviour}"`);
    }
  }
}

/** A small MCP server for passthrough: sessions, initialize, tools/list, tools/call, the GET stream. */
function mcp(req: IncomingMessage, res: ServerResponse, body: Buffer, evidence: Record<string, string>) {
  if (req.method === "GET") {
    res.writeHead(200, { ...evidence, "content-type": "text/event-stream" });
    res.write(": open\n\n");
    const timer = setInterval(() => res.write(": ping\n\n"), 1000);
    res.on("close", () => clearInterval(timer));
    setTimeout(() => { clearInterval(timer); res.end(); }, 3000);
    return;
  }
  if (req.method === "DELETE") { res.writeHead(200, evidence); res.end(); return; }
  let message: { jsonrpc?: string; id?: unknown; method?: string; params?: { name?: string; arguments?: Record<string, unknown> } };
  try { message = JSON.parse(body.toString()); } catch {
    res.writeHead(400, evidence); res.end(); return;
  }
  const reply = (result: unknown) => {
    res.writeHead(200, { ...evidence, "content-type": "application/json", "mcp-session-id": "rw-session-1" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
  };
  if (message.id === undefined) { res.writeHead(202, evidence); res.end(); return; }
  switch (message.method) {
    case "initialize": return reply({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "rw-mcp", version: "1.0.0" } });
    case "tools/list": return reply({ tools: MCP_TOOLS });
    case "ping": return reply({});
    case "tools/call": {
      const args = message.params?.arguments ?? {};
      const text = message.params?.name === "sum" ? String(Number(args.a) + Number(args.b)) : String(args.message ?? "");
      return reply({ content: [{ type: "text", text }] });
    }
    default:
      res.writeHead(200, { ...evidence, "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "method not found" } }));
  }
}

function serve() {
  const listener = (fromFront: boolean) => (req: IncomingMessage, res: ServerResponse) => {
    handle(req, res, fromFront).catch((error) => {
      if (!res.headersSent) { res.writeHead(500); res.end(String(error)); } else res.destroy();
    });
  };
  const onRequest = listener(false);
  const httpPort = Number(process.env.RW_HTTP_PORT ?? 19083);
  const http = createHttp(onRequest);
  http.keepAliveTimeout = 75_000;
  http.listen(httpPort, process.env.RW_BIND ?? "0.0.0.0");
  console.log(`[origin] http on ${httpPort}`);
  more?.startMore();
  const frontPort = Number(process.env.RW_FRONT_PORT ?? 0);
  if (frontPort) {
    const front = createHttp(listener(true));
    front.keepAliveTimeout = 75_000;
    front.listen(frontPort, "127.0.0.1");
    console.log(`[origin] TLS front's listener on 127.0.0.1:${frontPort}`);
  }
  const tlsPort = Number(process.env.RW_TLS_PORT ?? 0);
  const dir = process.env.RW_TLS_DIR;
  if (tlsPort && dir) {
    const https = createHttps({
      key: readFileSync(`${dir}/origin.key`),
      cert: readFileSync(`${dir}/origin.pem`),
      ca: readFileSync(`${dir}/ca.pem`),
      // Asked for, not required: one listener serves the TLS and the mTLS profiles, and each
      // response says which one the gateway actually used.
      requestCert: true,
      rejectUnauthorized: false,
    }, onRequest);
    https.keepAliveTimeout = 75_000;
    https.listen(tlsPort, process.env.RW_BIND ?? "0.0.0.0");
    console.log(`[origin] https on ${tlsPort}`);
  }
  // PID 1 in its container: without a handler SIGTERM is ignored, and every redeploy waited out
  // podman's ten seconds before the kill. The origin holds no state worth draining.
  for (const signal of ["SIGTERM", "SIGINT"] as const) process.on(signal, () => process.exit(0));
}

if (import.meta.main) serve();
