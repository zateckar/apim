/**
 * What `fetch` cannot say: requests byte by byte on a connection of their own, client certificates, chosen TLS versions
 * and ciphers (through openssl), and how often a request id reached a backend. The edge cases (edge.ts) are built on it.
 */
import { lookup } from "node:dns/promises";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { connect, type TLSSocket } from "node:tls";
import { ORIGIN_PEERS } from "./profiles.ts";

/** Addresses, kept for five minutes: every probe opens its own connection, and podman's name server drops lookups in a burst. */
const addresses = new Map<string, { address: string; until: number }>();
async function addressOf(host: string): Promise<string> {
  const known = addresses.get(host);
  if (known && known.until > Date.now()) return known.address;
  for (let tries = 1; ; tries++) {
    try {
      const { address } = await lookup(host, { family: 4 });
      addresses.set(host, { address, until: Date.now() + 300_000 });
      return address;
    } catch (error) {
      if (known) return known.address;
      if (tries === 4) throw error;
      await Bun.sleep(500 * tries);
    }
  }
}

export const CA_FILE = process.env.RW_CA_FILE;
export const CA = CA_FILE ? readFileSync(CA_FILE, "utf8") : undefined;
/**
 * Every host's origins, each once: a write went to one of them. RW_ORIGIN_AUDIT_URL names, with commas between, those that
 * are no peers: the driver's own, or that peer's `/a` where its machine is one, as its writes would be counted twice; and
 * a gateway's whose machine is no peer, as some APIs keep their backends beside the gateway.
 */
export const ORIGIN_AUDITS = [...new Set([...(process.env.RW_ORIGIN_AUDIT_URL ?? "http://rw-origin-a:19083").split(","), ...ORIGIN_PEERS.map((peer) => `${peer}/a`)])];

// @ts-ignore Bun's fetch extension
export const tlsFetch = (url: string, init: RequestInit = {}) => fetch(url, { redirect: "manual", signal: AbortSignal.timeout(30_000), ...init, tls: CA ? { ca: CA } : undefined });

/** How often `id` reached a backend, over every host's origins. */
export async function deliveries(id: string): Promise<number> {
  let count = 0;
  for (const origin of ORIGIN_AUDITS) {
    const said = (await (await tlsFetch(`${origin}/__audit?id=${encodeURIComponent(id)}`)).json()) as { count?: unknown };
    // A problem document of the NGINX before a stopped origin has none: added up it was NaN, which read as "it reached the backend" (2026-12-29).
    if (typeof said.count !== "number") throw new Error(`${origin} did not say how often it was reached`);
    count += said.count;
  }
  return count;
}

/** A new client certificate of the estate's CA for `cn`, by openssl, as an owner's authority would issue one: it ends after any before it, as a renewal must. */
export async function mint(pki: string, cn: string, san?: string) {
  const dir = mkdtempSync(`${tmpdir()}/rw-`);
  const serial = [...crypto.getRandomValues(new Uint8Array(8))].map((b) => b.toString(16).padStart(2, "0")).join("").replace(/^./, "5").toUpperCase();
  const run = async (...args: string[]) => {
    const child = Bun.spawn(["openssl", ...args], { stdout: "ignore", stderr: "pipe" });
    if (await child.exited) throw new Error(`openssl ${args[0]}: ${await new Response(child.stderr).text()}`);
  };
  try {
    writeFileSync(`${dir}/ext`, `basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=clientAuth\n${san ? `subjectAltName=${san}\n` : ""}`);
    await run("req", "-new", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-keyout", `${dir}/key`, "-subj", `/CN=${cn}`, "-out", `${dir}/csr`);
    await run("x509", "-req", "-in", `${dir}/csr`, "-CA", `${pki}/ca.pem`, "-CAkey", `${pki}/ca.key`, "-set_serial", `0x${serial}`, "-sha256", "-days", "3700", "-extfile", `${dir}/ext`, "-out", `${dir}/crt`);
    return { certPem: readFileSync(`${dir}/crt`, "utf8"), keyPem: readFileSync(`${dir}/key`, "utf8"), serial };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export interface Answer { status: number; headers: Headers; body: Buffer }

/** The first whole HTTP/1 answer in `bytes` and what is left, or null while it is incomplete. Interim answers are skipped. */
export function takeAnswer(bytes: Buffer, head = false, closed = false): { answer: Answer; rest: Buffer } | null {
  const end = bytes.indexOf("\r\n\r\n");
  if (end < 0) return null;
  const [first = "", ...lines] = bytes.subarray(0, end).toString("latin1").split("\r\n");
  const status = Number(/^HTTP\/1\.[01] (\d{3})/.exec(first)?.[1]);
  if (!status) throw new Error(`not an HTTP answer: ${JSON.stringify(first.slice(0, 80))}`);
  let rest = bytes.subarray(end + 4);
  if (status < 200 && status !== 101) return takeAnswer(rest, head, closed);
  const headers = new Headers();
  for (const line of lines) headers.append(line.slice(0, line.indexOf(":")), line.slice(line.indexOf(":") + 1).trim());
  const whole = (body: Buffer) => ({ answer: { status, headers, body }, rest });
  if (head || status === 204 || status === 304 || status === 101) return whole(Buffer.alloc(0));
  if (/chunked/i.test(headers.get("transfer-encoding") ?? "")) {
    const parts: Buffer[] = [];
    for (;;) {
      const eol = rest.indexOf("\r\n");
      if (eol < 0) return null;
      const size = Number.parseInt(rest.subarray(0, eol).toString("latin1"), 16);
      if (rest.length < eol + 2 + size + 2) return null;
      parts.push(rest.subarray(eol + 2, eol + 2 + size));
      rest = rest.subarray(eol + 2 + size + 2);
      if (size === 0) return whole(Buffer.concat(parts));
    }
  }
  const length = headers.get("content-length");
  if (length === null) {
    if (!closed) return null;
    const body = rest;
    rest = Buffer.alloc(0);
    return whole(body);
  }
  if (rest.length < Number(length)) return null;
  const body = rest.subarray(0, Number(length));
  rest = rest.subarray(Number(length));
  return whole(body);
}

export interface Dial { host: string; port: number; cert?: string; key?: string; timeoutMs?: number }

/** One TLS connection speaking HTTP/1 as told, right or wrong. */
export class Wire {
  private bytes: Buffer = Buffer.alloc(0);
  private wake: () => void = () => {};
  closed = false;
  error: Error | null = null;
  private constructor(readonly socket: TLSSocket) {}

  static async open({ host, port, cert, key, timeoutMs = 10_000 }: Dial): Promise<Wire> {
    const address = await addressOf(host);
    return new Promise((resolve, reject) => {
      const socket = connect({ host: address, port, servername: host, ca: CA, ALPNProtocols: ["http/1.1"], ...(cert ? { cert, key } : {}) });
      const wire = new Wire(socket);
      const timer = setTimeout(() => { socket.destroy(); reject(new Error(`no TLS connection to ${host}:${port} in ${timeoutMs} ms`)); }, timeoutMs);
      const ended = (error: Error | null) => { clearTimeout(timer); wire.closed = true; wire.error ??= error; wire.wake(); };
      socket.on("secureConnect", () => { clearTimeout(timer); resolve(wire); });
      socket.on("data", (chunk: Buffer) => { wire.bytes = wire.bytes.length ? Buffer.concat([wire.bytes, chunk]) : chunk; wire.wake(); });
      socket.on("error", (error: Error) => { ended(error); reject(error); });
      socket.on("end", () => ended(null));
      socket.on("close", () => ended(null));
    });
  }

  send(...parts: Array<string | Buffer>) { for (const part of parts) if (!this.socket.destroyed) this.socket.write(typeof part === "string" ? Buffer.from(part, "latin1") : part); }

  /** The next answer, or null when the connection ended without one. */
  async next({ timeoutMs = 30_000, head = false } = {}): Promise<Answer | null> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const taken = takeAnswer(this.bytes, head, this.closed);
      if (taken) { this.bytes = Buffer.from(taken.rest); return taken.answer; }
      if (this.closed) return null;
      const left = deadline - Date.now();
      if (left <= 0) throw new Error(`no answer in ${timeoutMs} ms (${this.bytes.length} bytes so far)`);
      let timer: Timer | undefined;
      await Promise.race([new Promise<void>((resolve) => (this.wake = resolve)), new Promise((resolve) => (timer = setTimeout(resolve, left)))]);
      clearTimeout(timer);
    }
  }

  /** Whether the other side ended the connection within `timeoutMs`. */
  async ends(timeoutMs: number): Promise<boolean> {
    for (const until = Date.now() + timeoutMs; Date.now() < until && !this.closed;) await Bun.sleep(50);
    return this.closed;
  }

  close() { this.socket.destroy(); }
}

/** A request's bytes. `headers` are written as given, in order, so they may repeat or be wrong. */
export const request = (method: string, target: string, headers: Array<[string, string]>, body = "") =>
  `${method} ${target} HTTP/1.1\r\n${headers.map(([name, value]) => `${name}: ${value}\r\n`).join("")}\r\n${body}`;

/** What openssl s_client says and gets: the only client here whose TLS version, cipher, group and server name can be chosen. */
export async function openssl({ host, port }: Dial, args: string[], text = ""): Promise<{ shaken: boolean; protocol: string; output: string }> {
  const child = Bun.spawn(["openssl", "s_client", "-connect", `${host}:${port}`, ...(args.includes("-servername") ? [] : ["-servername", host]),
    ...(CA_FILE ? ["-CAfile", CA_FILE, "-verify_return_error"] : []), ...(text ? ["-ign_eof"] : []), ...args], { stdin: Buffer.from(text), stdout: "pipe", stderr: "pipe" });
  const timer = setTimeout(() => child.kill(), 15_000);
  const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
  clearTimeout(timer);
  const output = `${out}\n${err}`;
  const protocol = /New, (TLSv[\d.]+), Cipher is (?!\(NONE\))/.exec(output)?.[1] ?? "";
  return { shaken: protocol !== "", protocol, output };
}
