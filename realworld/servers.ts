/**
 * Backends that differ in how they speak, each on a port of its own: one cipher or key exchange and no other, a certificate
 * that is sound or wrong in one way, and servers that hang, drip, hang up, restart or are not there. A gateway calls them
 * straight at that port on another machine, with no proxy of ours in between that would put them right.
 *
 *   SPEAKERS   NGINX, one server for each (compose-estate.sh, `rw-servers`): on every host of RW_SERVER_HOSTS
 *   MISFITS    what NGINX would never do, by hand on a socket (`rw-misfits`): on the first of those hosts
 *   SERVERS    an API for each thing worth knowing about them, and the one answer its caller is owed
 *
 *   bun realworld/servers.ts nginx     # the configuration of the first kind
 *   bun realworld/servers.ts misfits   # the second kind, listening
 *
 * How many calls each kind has taken is at STATS_PORTS, inside the network only, for the console.
 *
 * The certificates are realworld/pki-servers.sh's. What the gateway owes is in openspec/specs/data-plane-gateway ("Verify
 * backend TLS by default") and gateway-qualification.
 */
import { createServer, type Server, type Socket } from "node:net";
import type { Expect } from "./profiles.ts";

/** Where they run; the machines the other backends are on, unless said. The first has the misfits too. */
export const HOSTS = [...new Set((process.env.RW_SERVER_HOSTS ?? (process.env.RW_ORIGIN_PEERS ?? "").split(",").filter(Boolean).map((peer) => new URL(peer).hostname).join(",")).split(",").filter(Boolean))];
if (!HOSTS.length) HOSTS.push("rw-servers");

// ------------------------------------------------------------------------------------------- those that speak properly

interface Speaker { port: number; cert?: string | null; nginx?: string }
const tls12 = (ciphers: string) => `ssl_protocols TLSv1.2; ssl_ciphers ${ciphers};`;
const tls13 = (suite: string) => `ssl_protocols TLSv1.3; ssl_conf_command Ciphersuites ${suite};`;
/** By name; a `cert` is pki/servers/<cert>.pem, `ec` unless said, and null is no TLS at all. */
export const SPEAKERS: Record<string, Speaker> = {
  "tls13-aes128": { port: 20001, nginx: tls13("TLS_AES_128_GCM_SHA256") },
  "tls13-aes256": { port: 20002, nginx: tls13("TLS_AES_256_GCM_SHA384") },
  "tls13-chacha": { port: 20003, nginx: tls13("TLS_CHACHA20_POLY1305_SHA256") },
  "tls12-ec-aes128": { port: 20004, cert: "ec384", nginx: tls12("ECDHE-ECDSA-AES128-GCM-SHA256") },
  "tls12-ec-aes256": { port: 20005, cert: "ec384", nginx: tls12("ECDHE-ECDSA-AES256-GCM-SHA384") },
  "tls12-ec-chacha": { port: 20006, cert: "ec384", nginx: tls12("ECDHE-ECDSA-CHACHA20-POLY1305") },
  "tls12-rsa-aes128": { port: 20007, cert: "rsa", nginx: tls12("ECDHE-RSA-AES128-GCM-SHA256") },
  "tls12-rsa-aes256": { port: 20008, cert: "rsa", nginx: tls12("ECDHE-RSA-AES256-GCM-SHA384") },
  "tls12-rsa-chacha": { port: 20009, cert: "rsa", nginx: tls12("ECDHE-RSA-CHACHA20-POLY1305") },
  "tls12-cbc": { port: 20010, cert: "rsa", nginx: tls12("ECDHE-RSA-AES128-SHA256") },
  "tls12-static-rsa": { port: 20011, cert: "rsa", nginx: tls12("AES128-GCM-SHA256") },
  "tls10": { port: 20012, cert: "rsa", nginx: "ssl_protocols TLSv1; ssl_ciphers ALL:@SECLEVEL=0;" },
  "kx-mlkem": { port: 20013, nginx: "ssl_ecdh_curve X25519MLKEM768;" },
  "kx-x25519": { port: 20014, nginx: "ssl_ecdh_curve X25519;" },
  "kx-p256": { port: 20015, nginx: "ssl_ecdh_curve prime256v1;" },
  "kx-p384": { port: 20016, nginx: "ssl_ecdh_curve secp384r1;" },
  "kx-p521": { port: 20017, nginx: "ssl_ecdh_curve secp521r1;" },
  "cert-p384": { port: 20018, cert: "ec384" },
  "cert-rsa4096": { port: 20019, cert: "rsa4096" },
  "cert-ed25519": { port: 20020, cert: "ed25519" },
  "cert-wildcard": { port: 20021, cert: "wildcard" },
  "cert-chain": { port: 20022, cert: "chain" },
  "cert-chain-broken": { port: 20023, cert: "chain-broken" },
  "cert-expired": { port: 20024, cert: "expired" },
  "cert-future": { port: 20025, cert: "future" },
  "cert-other-name": { port: 20026, cert: "other-name" },
  "cert-cn-only": { port: 20027, cert: "cn-only" },
  "cert-self-signed": { port: 20028, cert: "self-signed" },
  "cert-unknown-ca": { port: 20029, cert: "unknown-ca" },
  "cert-wrong-purpose": { port: 20030, cert: "wrong-purpose" },
  "cert-weak-key": { port: 20031, cert: "weak-key", nginx: "ssl_ciphers ALL:@SECLEVEL=0;" },
  "mtls": { port: 20032, nginx: "ssl_client_certificate /pki/ca.pem; ssl_verify_client on;" },
  "mtls-hangs-up": { port: 20033, nginx: "ssl_client_certificate /pki/ca.pem; ssl_verify_client optional; if ($ssl_client_verify != SUCCESS) { return 444; }" },
  "mtls-other-ca": { port: 20034, nginx: "ssl_client_certificate /pki/servers/foreign-ca.pem; ssl_verify_client on;" },
  "http2": { port: 20035, nginx: "http2 on;" },
  "closes": { port: 20036, nginx: "keepalive_timeout 0;" },
  "three-calls": { port: 20037, nginx: "keepalive_requests 3;" },
  "one-second": { port: 20038, nginx: "keepalive_timeout 1s;" },
  "plain": { port: 20039, cert: null },
};

/** Beside the ports that compose-estate.sh publishes, so nobody outside the host can ask. */
export const STATS_PORTS = { nginx: 20040, misfits: 20140 };

/** What each says of the connection it was called on; the title is the caller's own id, so no answer can be another's. */
const EVIDENCE = { "x-rw-server": "", "x-rw-tls": "$ssl_protocol", "x-rw-cipher": "$ssl_cipher", "x-rw-group": "$ssl_curve", "x-rw-protocol": "$server_protocol", "x-rw-calls": "$connection_requests", "x-rw-client": "$ssl_client_s_dn" };
export function nginxConfig(): string {
  const servers = Object.entries(SPEAKERS).map(([name, { port, cert = "ec", nginx = "" }]) => {
    const headers = Object.entries(EVIDENCE).map(([header, value]) => `add_header ${header} "${value || name}" always;`).join(" ");
    const secure = cert === null ? `listen ${port};` : `listen ${port} ssl; ssl_certificate /pki/servers/${cert}.pem; ssl_certificate_key /pki/servers/${cert}.key;`;
    return `  server { ${secure} ${nginx} ${headers} location / { return 200 '{"id":1,"title":"$http_x_rw_id","rows":[]}'; } }`;
  });
  return `# Made by realworld/servers.ts.
worker_processes 1;
events { worker_connections 1024; }
http {
  access_log off;
  server_tokens off;
  default_type application/json;
${servers.join("\n")}
  server { listen ${STATS_PORTS.nginx}; location = /__stats { stub_status; } location / { return 404; } }
}
`;
}

// ------------------------------------------------------------------------------------------------ those that do not

const okBody = (id: string) => JSON.stringify({ id: 1, title: id, rows: [] });
const okHead = (length: number, more = "") => `HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: ${length}\r\n${more}\r\n`;
/** Writes `parts` one after another, as long as somebody listens. */
function drip(socket: Socket, parts: Iterable<string>, everyMs: number, then: () => void = () => {}) {
  const next = parts[Symbol.iterator]();
  const timer = setInterval(() => {
    const { value, done } = next.next();
    if (done || socket.destroyed) { clearInterval(timer); if (done) then(); } else socket.write(value);
  }, everyMs);
}
function* forever(part: string) { for (;;) yield part; }

interface Misfit { port: number; /** As soon as somebody connects. */ greets?: string; /** Called with each whole request, or with whatever came first where that is no request (`raw`). */ answers?: (socket: Socket, id: string) => void; raw?: boolean; /** Not listening for the first ten of every thirty seconds. */ restarts?: boolean }
export const MISFITS: Record<string, Misfit> = {
  "silent": { port: 20101 },
  "slow-start": { port: 20102, answers: (s, id) => setTimeout(() => s.write(okHead(okBody(id).length) + okBody(id)), 700) },
  "endless-headers": { port: 20103, answers: (s) => { s.write("HTTP/1.1 200 OK\r\n"); drip(s, forever("x-a: b\r\n"), 200); } },
  "slow-body": { port: 20104, answers: (s, id) => { s.write(okHead(okBody(id).length)); drip(s, okBody(id).match(/.{1,6}/gs)!, 80); } },
  "endless-body": { port: 20105, answers: (s) => { s.write("HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ntransfer-encoding: chunked\r\n\r\n1\r\n{\r\n"); drip(s, forever("1\r\n \r\n"), 200); } },
  "stalls": { port: 20106, answers: (s, id) => s.write(okHead(okBody(id).length) + okBody(id).slice(0, 12)) },
  "hangs-up": { port: 20107, raw: true, answers: (s) => s.end() },
  "resets": { port: 20108, raw: true, answers: (s) => s.resetAndDestroy() },
  "resets-midway": { port: 20109, answers: (s, id) => { s.write(okHead(okBody(id).length) + okBody(id).slice(0, 12)); setTimeout(() => s.resetAndDestroy(), 50); } },
  "http10": { port: 20110, answers: (s, id) => s.end(`HTTP/1.0 200 OK\r\ncontent-type: application/json\r\n\r\n${okBody(id)}`) },
  // An HTTP/2 server's first frame, SETTINGS with nothing in it, and a GOAWAY for the rest.
  "http2-only": { port: 20111, greets: "\0\0\0\x04\0\0\0\0\0", raw: true, answers: (s) => s.end("\0\0\x08\x07\0\0\0\0\0\0\0\0\0\0\0\0\x01") },
  "another-protocol": { port: 20112, greets: "SSH-2.0-OpenSSH_9.6\r\n" },
  "busy": { port: 20113, answers: (s) => s.write('HTTP/1.1 503 Service Unavailable\r\nretry-after: 7\r\ncontent-type: application/json\r\ncontent-length: 16\r\n\r\n{"error":"busy"}') },
  "throttles": { port: 20114, answers: (s) => s.write('HTTP/1.1 429 Too Many Requests\r\nretry-after: 9\r\ncontent-type: application/json\r\ncontent-length: 20\r\n\r\n{"error":"too many"}') },
  "restarts": { port: 20115, restarts: true, answers: (s, id) => s.write(okHead(okBody(id).length) + okBody(id)) },
};
/** On the first host, and nobody listens there. */
const REFUSED = 20199;
/** RFC 5737's: no machine has it, and nothing says so. */
const NOWHERE = "192.0.2.1";

/** Connections, as some of them never get as far as a request. */
let taken = 0;
function misfit({ greets, answers, raw }: Misfit): Server {
  return createServer((socket) => {
    taken++;
    let got = "";
    socket.on("error", () => {});
    // Nobody waits longer than the gateway's longest timeout here.
    socket.setTimeout(90_000, () => socket.destroy());
    if (greets) socket.write(greets, "latin1");
    socket.on("data", (chunk) => {
      got += chunk.toString("latin1");
      const end = raw ? 0 : got.indexOf("\r\n\r\n");
      if (end < 0) return;
      const id = /\r\nx-rw-id: ([^\r]*)/i.exec(got)?.[1] ?? "none";
      got = "";
      answers?.(socket, id);
    });
  });
}
export function serveMisfits() {
  for (const [name, one] of Object.entries(MISFITS)) {
    let server: Server | undefined;
    const open = new Set<Socket>();
    const start = () => {
      server = misfit(one).listen(one.port, "0.0.0.0");
      server.on("connection", (socket) => { open.add(socket); socket.on("close", () => open.delete(socket)); });
      server.on("error", (error) => { server = undefined; console.log(`[servers] ${name}: ${error.message}`); });
    };
    start();
    if (one.restarts) setInterval(() => {
      const up = Date.now() % 30_000 >= 10_000;
      if (up && !server) start();
      if (!up && server) { server.close(); server = undefined; for (const socket of open) socket.destroy(); }
    }, 250);
  }
  Bun.serve({ port: STATS_PORTS.misfits, hostname: "0.0.0.0", fetch: () => Response.json({ requests: taken }) });
  console.log(`[servers] ${Object.keys(MISFITS).length} misfits`);
}

// ------------------------------------------------------------------------------------------- the APIs in front of them

export interface ServerApi {
  id: string;
  group: string;
  title: string;
  how: string;
  /** What is called: a server by its name, with the other scheme where `scheme` says so, or an address. */
  to: string[];
  scheme?: "http" | "https";
  units?: Record<string, unknown>;
  rule?: "failover" | "round-robin";
  /** The gateway's own certificate is shown. */
  shows?: boolean;
  /** An administrator's dated exception from verifying the backend: by which certificate, where one is pinned. */
  except?: { mode: "pin" | "skip-hostname" | "insecure"; cert?: string };
  owed: Expect;
  /** Called twice in a row, so that the second meets the connection the first left behind. */
  twice?: boolean;
}

const good = (headers: Record<string, string | RegExp> = {}, why?: string): Expect => ({ status: [200], headers, ...(why ? { why } : {}) });
const not = (status: number, why: string, headers?: Record<string, string | RegExp>): Expect => ({ status: [status], why, ...(headers ? { headers } : {}) });
const spoken = (tls: string, cipher: string) => good({ "x-rw-tls": tls, "x-rw-cipher": cipher });
const short = { timeoutMs: 2000 };

const ENCRYPTION = "Encryption towards backends", CERTIFICATE = "Certificates of backends", CONNECTION = "How backends speak HTTP", ABSENT = "Backends that hang, break or are gone";
const at = (group: string) => (id: string, title: string, how: string, owed: Expect, more: Partial<ServerApi> = {}): ServerApi => ({ id, group, title, how, to: [id], owed, ...more });
const encryption = at(ENCRYPTION), certificate = at(CERTIFICATE), connection = at(CONNECTION), absent = at(ABSENT);

export const SERVERS: ServerApi[] = [
  encryption("tls13-aes128", "TLS 1.3, AES-128", "The backend takes this and nothing else, as in every line here", spoken("TLSv1.3", "TLS_AES_128_GCM_SHA256")),
  encryption("tls13-aes256", "TLS 1.3, AES-256", "", spoken("TLSv1.3", "TLS_AES_256_GCM_SHA384")),
  encryption("tls13-chacha", "TLS 1.3 with ChaCha20 only", "Not on NIST's list: not called", not(502, "the backend offers ChaCha20 only")),
  encryption("tls12-ec-aes128", "TLS 1.2, ECDSA, AES-128", "", spoken("TLSv1.2", "ECDHE-ECDSA-AES128-GCM-SHA256")),
  encryption("tls12-ec-aes256", "TLS 1.2, ECDSA, AES-256", "", spoken("TLSv1.2", "ECDHE-ECDSA-AES256-GCM-SHA384")),
  encryption("tls12-ec-chacha", "TLS 1.2, ECDSA, ChaCha20 only", "Not called", not(502, "the backend offers ChaCha20 only")),
  encryption("tls12-rsa-aes128", "TLS 1.2, RSA, AES-128", "", spoken("TLSv1.2", "ECDHE-RSA-AES128-GCM-SHA256")),
  encryption("tls12-rsa-aes256", "TLS 1.2, RSA, AES-256", "", spoken("TLSv1.2", "ECDHE-RSA-AES256-GCM-SHA384")),
  encryption("tls12-rsa-chacha", "TLS 1.2, RSA, ChaCha20 only", "Not called", not(502, "the backend offers ChaCha20 only")),
  encryption("tls12-cbc", "TLS 1.2 with CBC only", "Too weak: not called, answered with 502", not(502, "the backend offers CBC only")),
  encryption("tls12-static-rsa", "TLS 1.2 without forward secrecy", "Static RSA: not called", not(502, "the backend offers static RSA only")),
  encryption("tls10", "TLS 1.0 only", "Not called", not(502, "the backend offers TLS 1.0 only")),
  encryption("kx-mlkem", "Post-quantum key exchange with a backend", "X25519MLKEM768", good({ "x-rw-tls": "TLSv1.3", "x-rw-group": /MLKEM|0x11ec/i })),
  encryption("kx-x25519", "Key exchange X25519 only", "Not accepted by NIST: not called", not(502, "the backend offers X25519 only")),
  encryption("kx-p256", "Key exchange P-256 only", "Not accepted by NIST from 2028: not called", not(502, "the backend offers P-256 only")),
  encryption("kx-p384", "Key exchange P-384", "", good({ "x-rw-group": /secp384r1|P-384/ })),
  encryption("kx-p521", "Key exchange P-521 only", "Not offered by the gateway: 502", not(502, "the backend offers P-521 only")),
  encryption("plain", "No encryption", "Plain HTTP to another machine", { status: [200], headers: { "x-rw-tls": null } }),
  encryption("https-to-plain", "HTTPS asked of a plain server", "502", not(502, "the backend speaks no TLS"), { to: ["plain"], scheme: "https" }),
  encryption("http-to-tls", "HTTP asked of a TLS server", "The server's own 400 is passed on", not(400, "the backend wants TLS"), { to: ["tls13-aes128"], scheme: "http" }),
  encryption("mtls", "Backend that demands a certificate", "The gateway shows its own", good({ "x-rw-client": /CN=apim-gateway-client/ }), { shows: true }),
  encryption("mtls-none", "Demanded, and none configured", "The server's own 400 is passed on", not(400, "the gateway has no certificate for this backend"), { to: ["mtls"] }),
  encryption("mtls-hangs-up", "Demanded, none configured, and the backend hangs up", "502", not(502, "the backend hangs up without a certificate")),
  encryption("mtls-other-ca", "Backend that trusts another authority", "The gateway's certificate is not good enough for it: its 400", not(400, "the backend trusts another authority"), { shows: true }),

  certificate("cert-p384", "ECDSA P-384", "", good()),
  certificate("cert-rsa4096", "RSA 4096", "", good()),
  certificate("cert-ed25519", "Ed25519", "", good()),
  certificate("cert-wildcard", "For *.its-domain", "", good()),
  certificate("cert-chain", "Signed by an intermediate authority", "Sent along with it", good()),
  certificate("cert-chain-broken", "Intermediate authority not sent", "Nobody can tell who signed it: 502", not(502, "an intermediate certificate is missing")),
  certificate("cert-expired", "Expired", "502, as for every wrong one below", not(502, "the certificate has expired")),
  certificate("cert-future", "Not valid yet", "", not(502, "the certificate is not valid yet")),
  certificate("cert-other-name", "For another name", "", not(502, "the certificate is for another name")),
  certificate("cert-cn-only", "Name only in the old place", "In the subject, with no alternative name", not(502, "the certificate has no alternative name")),
  certificate("cert-self-signed", "Signed by itself", "", not(502, "the certificate is self-signed")),
  certificate("cert-unknown-ca", "Signed by an authority nobody trusts", "", not(502, "the authority is unknown")),
  certificate("cert-wrong-purpose", "Meant for a client, not a server", "", not(502, "the certificate is for clients")),
  certificate("cert-weak-key", "RSA 1024", "Too short a key", not(502, "the key is too short")),
  certificate("except-insecure", "Self-signed, and let through by an exception", "An administrator's, with an end date", good(), { to: ["cert-self-signed"], except: { mode: "insecure" } }),
  certificate("except-name", "Another name, and let through by an exception", "", good(), { to: ["cert-other-name"], except: { mode: "skip-hostname" } }),
  certificate("except-name-expired", "An exception for the name does not excuse an expired one", "", not(502, "only the name is excepted"), { to: ["cert-expired"], except: { mode: "skip-hostname" } }),
  certificate("except-pin", "Exactly this certificate", "Pinned by its fingerprint", good(), { to: ["cert-other-name"], except: { mode: "pin", cert: "other-name" } }),
  certificate("except-pin-other", "Another certificate than the pinned one", "Sound otherwise, and still 502", not(502, "another certificate is pinned"), { to: ["cert-p384"], except: { mode: "pin", cert: "ec" } }),

  connection("http2", "Backend that also speaks HTTP/2", "The gateway stays with HTTP/1.1", good({ "x-rw-protocol": "HTTP/1.1" })),
  connection("http2-only", "Backend that speaks HTTP/2 only", "502", not(502, "the backend speaks HTTP/2 only")),
  connection("http10", "Backend that answers with HTTP/1.0", "No length: the answer ends when the connection does", good()),
  connection("closes", "New connection for every call", "The backend closes each after one answer", good({ "x-rw-calls": "1" }), { twice: true }),
  connection("three-calls", "Three calls for each connection", "", good({ "x-rw-calls": /^[123]$/ }), { twice: true }),
  connection("one-second", "Connections closed after a second's rest", "", good(), { twice: true }),
  connection("slow-start", "Answer that starts late", "After 0.7 seconds", good()),
  connection("slow-body", "Answer in small pieces", "Six letters at a time", good()),
  connection("busy", "Backend says it is busy", "Its 503 and when to come back are passed on", not(503, "the backend is busy", { "retry-after": "7" })),
  connection("throttles", "Backend limits the gateway", "Its 429 and when to come back are passed on", not(429, "the backend limits the gateway", { "retry-after": "9" })),
  connection("another-protocol", "Another kind of server at the port", "SSH: 502", not(502, "the backend is an SSH server")),

  absent("silent", "Takes the call and never answers", "504 at the timeout of two seconds", not(504, "the backend never answers"), { units: short }),
  absent("silent-tls", "Never finishes the TLS handshake", "504", not(504, "the backend never shakes hands"), { to: ["silent"], scheme: "https", units: short }),
  absent("endless-headers", "Answer whose headers never end", "504", not(504, "the headers never end"), { units: short }),
  absent("endless-body", "Answer that never ends", "504", not(504, "the answer never ends"), { units: short }),
  absent("stalls", "Stops in the middle of its answer", "504", not(504, "the answer stops half-way"), { units: short }),
  absent("hangs-up", "Hangs up without a word", "502", not(502, "the backend hangs up")),
  absent("resets", "Breaks the connection", "502", not(502, "the backend resets the connection")),
  absent("resets-tls", "Breaks the TLS handshake", "502", not(502, "the backend resets the handshake"), { to: ["resets"], scheme: "https" }),
  absent("resets-midway", "Breaks off in the middle of its answer", "502", not(502, "the backend resets half-way")),
  absent("refused", "Nothing listens at the port", "On another machine: 502", not(502, "nothing listens there"), { to: [`:${REFUSED}`] }),
  absent("nowhere", "Machine that does not exist", "Nobody says so: 504 at the timeout", not(504, "no machine has this address"), { to: [`http://${NOWHERE}:20000`], units: short }),
  absent("nowhere-patient", "Machine that does not exist, and time to wait", "Given up after ten seconds: 502", not(502, "no machine has this address"), { to: [`http://${NOWHERE}:20000`], units: { timeoutMs: 20_000 } }),
  absent("refused-tls", "Nothing listens at the port, and HTTPS is asked for", "502", not(502, "nothing listens there"), { to: [`:${REFUSED}`], scheme: "https" }),
  absent("restarting", "Backend that keeps restarting", "Ten of every thirty seconds; the second one takes its calls", good({}, "the second backend is up"),
    { to: ["restarts", "tls13-aes128"], rule: "failover", units: { retries: { attempts: 1, on: ["connect"], idempotentOnly: true } } }),
  absent("next-after-bad-certificate", "Second backend when the first one's certificate is wrong", "", good({ "x-rw-server": "tls13-aes256" }),
    { to: ["cert-expired", "tls13-aes256"], rule: "failover", units: { retries: { attempts: 1, on: ["connect"], idempotentOnly: true } } }),
  absent("next-after-reset", "Second backend when the first one breaks off", "", good({ "x-rw-server": "tls13-chacha" }),
    { to: ["resets", "tls13-chacha"], rule: "failover", units: { retries: { attempts: 1, on: ["connect"], idempotentOnly: true } } }),
  absent("third-of-three", "Third backend when two are gone", "One refuses, the other one's certificate has expired", good({ "x-rw-server": "cert-p384" }),
    { to: [`:${REFUSED}`, "cert-expired", "cert-p384"], rule: "failover", units: { retries: { attempts: 2, on: ["connect"], idempotentOnly: true } } }),
  // The attempt that finds a server silent has used up the call's time; after three the breaker keeps it out.
  absent("silent-and-breaker", "Silent backend kept out by the breaker", "The first callers wait in vain; the others go to the second", { status: [200, 504], why: "silent until the breaker opens" },
    { to: ["silent", "tls13-aes128"], rule: "failover", units: { ...short, retries: { attempts: 1, on: ["connect", "timeout"], idempotentOnly: true }, circuitBreaker: { failures: 3, windowSec: 120, openSec: 60, halfOpenProbes: 1 } } }),
];

const speaks = (name: string) => SPEAKERS[name]?.cert !== null && name in SPEAKERS;
/** Where one is called. The speakers take turns on the hosts; what is by hand is on the first. */
export function urlOf(name: string, nth: number, scheme?: "http" | "https"): string {
  if (/^https?:/.test(name)) return name;
  if (name.startsWith(":")) return `${scheme ?? "http"}://${HOSTS[0]}${name}`;
  const port = SPEAKERS[name]?.port ?? MISFITS[name]?.port;
  // No certificate says *.its-domain of a host that is called by its address.
  const hosts = name === "cert-wildcard" ? HOSTS.filter((host) => !/^[\d.]+$/.test(host)) : HOSTS;
  if (!port) throw new Error(`no server is called ${name}`);
  return `${scheme ?? (speaks(name) ? "https" : "http")}://${name in SPEAKERS ? hosts[nth % hosts.length] : HOSTS[0]}:${port}`;
}
export const serverOf = (id: string | undefined): ServerApi | undefined => SERVERS.find((s) => s.id === id);
export const urlsOf = (server: ServerApi): string[] => server.to.map((name, i) => urlOf(name, SERVERS.indexOf(server) + i, server.scheme));

if (import.meta.main) {
  if (process.argv[2] === "nginx") console.log(nginxConfig());
  else if (process.argv[2] === "misfits") serveMisfits();
  else process.exit(2);
}
