import { createHash, createPrivateKey, createPublicKey, createSign, generateKeyPairSync } from "node:crypto";
import { Database } from "bun:sqlite";
import type { SoapFixture } from "./estate-soap-fixtures.ts";

const originWorker = process.argv[2] === "--origin-worker";
const workerCount = Number(process.env.APIM_ESTATE_ORIGIN_WORKERS ?? 1);
if (!Number.isSafeInteger(workerCount) || workerCount < 1) {
  throw new Error("APIM_ESTATE_ORIGIN_WORKERS must be a positive integer");
}

if (workerCount > 1 && !originWorker) {
  if (process.platform !== "linux") throw new Error("Multiple fixture-origin workers require Linux");
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const key = new Blob([privateKey.export({ format: "pem", type: "pkcs8" })]);
  // All fixture workers must present the same JWKS, even when the kernel selects a different socket.
  const workers = Array.from({ length: workerCount }, () => Bun.spawn(
    [process.execPath, import.meta.path, "--origin-worker"],
    { stdin: key, stdout: "inherit", stderr: "inherit" },
  ));
  const stop = () => {
    for (const worker of workers) worker.kill();
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  const status = await Promise.race(workers.map(worker => worker.exited));
  stop();
  await Promise.all(workers.map(worker => worker.exited));
  process.exit(status);
}

const address = "http://127.0.0.2:19083";
const privateKey = originWorker
  ? createPrivateKey(await Bun.stdin.text())
  : generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
const publicKey = createPublicKey(privateKey);
const fingerprint = createHash("sha256").update(publicKey.export({ format: "der", type: "spki" })).digest("base64url");
const jwk = { ...publicKey.export({ format: "jwk" }), alg: "RS256", use: "sig", kid: `synthetic-${fingerprint}` };
const enc = (obj: unknown) => Buffer.from(JSON.stringify(obj)).toString("base64url");
let jwt = "";
let jwtExpiresAt = 0;
const labJwt = (): string => {
  const now = Math.floor(Date.now() / 1000);
  // Follow-up sweeps may reuse this origin hours after it was started.
  if (now >= jwtExpiresAt - 60) {
    jwtExpiresAt = now + 10_800;
    const data = enc({ alg: "RS256", kid: jwk.kid }) + "." + enc({
      iss: address, aud: "gateway-lab", sub: "soak-client", exp: jwtExpiresAt,
    });
    jwt = data + "." + createSign("RSA-SHA256").update(data).sign(privateKey).toString("base64url");
  }
  return jwt;
};
const issue = { id: 1, title: "issue", rows: [] };
const json = JSON.stringify(issue);
const jsonWithRows = (length: number) => JSON.stringify({
  ...issue, rows: Array.from({ length }, (_, id) => ({ id, message: "x".repeat(224) })),
});
const bigJson = jsonWithRows(2048);
const smallProofJson = jsonWithRows(4);
const namespace = "urn:lab:enterprise";
const makeSoap = (value: string, operation = "Read") => `<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body><m:${operation}Response xmlns:m="${namespace}"><m:value>${value}</m:value></m:${operation}Response></s:Body></s:Envelope>`;
const soap = makeSoap("result");
const bigSoap = makeSoap("x".repeat(256 * 1024));
const tricklePart = new Uint8Array(32 * 1024).fill(73);
const soapCorpus = process.env.APIM_ESTATE_SOAP_DIR;
const soapFixtures = soapCorpus ? (await import("./estate-soap-fixtures.ts")).soapFixtures : undefined;
const auditPath = process.env.APIM_ESTATE_AUDIT_DB;
const audit = auditPath ? new Database(auditPath) : undefined;
audit?.exec("PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL");
audit?.exec(`CREATE TABLE IF NOT EXISTS exchanges (
  cohort TEXT NOT NULL, id TEXT NOT NULL, digest TEXT NOT NULL, transport TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 1, PRIMARY KEY (cohort, id)
) WITHOUT ROWID`);
const commit = audit?.query<{ attempts: number }, [string, string, string, string]>(`
  INSERT INTO exchanges (cohort,id,digest,transport) VALUES (?,?,?,?)
  ON CONFLICT(cohort,id) DO UPDATE SET attempts=attempts+1
  WHERE digest=excluded.digest RETURNING attempts
`);

const originOptions = {
  hostname: "127.0.0.2", idleTimeout: 170, development: false,
  reusePort: originWorker,
  async fetch(req: Request, server: Bun.Server<undefined>) {
    const url = new URL(req.url);
    const [, profile, operation] = url.pathname.split("/");
    const transport = server.port === 19083 ? "http" : server.port === 19086 ? "mtls" : "tls";
    const cohort = req.headers.get("x-lab-audit");
    const id = req.headers.get("idempotency-key") ?? req.headers.get("x-request-id");
    const evidence = { "x-lab-origin": "estate", "x-lab-backend-transport": transport };
    const record = (requestHash = "") => {
      if (!commit || !cohort || !id) return 1;
      const digest = `${req.method} ${url.pathname}${url.search} ${requestHash}`;
      return commit.get(cohort, id, digest, transport)?.attempts ?? 0;
    };
    if (profile === "small") return new Response("ok");
    // A slow backend: wait before reading the request body, so the gateway's forwarded request
    // stays buffered and the response starts late. Bounded so a typo cannot hang a run.
    const delay = Math.min(Number(url.searchParams.get("lab-delay-ms") ?? 0) || 0, 30_000);
    if (delay > 0) await Bun.sleep(delay);
    const fixture = url.searchParams.get("result");
    if (profile === "soap" && soapFixtures && fixture && Object.hasOwn(soapFixtures, fixture)) {
      const { gzip } = soapFixtures[fixture as SoapFixture];
      const hash = createHash("sha256");
      if (req.body) for await (const chunk of req.body) hash.update(chunk);
      const requestHash = hash.digest("hex");
      if (!record(requestHash)) return new Response("idempotency key collision", { status: 409 });
      const headers = { ...evidence, "content-type": "text/xml; charset=utf-8", "x-lab-request-sha256": requestHash };
      if (url.searchParams.has("invalid-response")) return new Response(makeSoap("invalid", "Unexpected"), { headers });
      return new Response(Bun.file(`${soapCorpus}/${fixture}.response${gzip ? ".gz" : ".xml"}`), {
        headers: gzip ? { ...headers, "content-encoding": "gzip" } : headers,
      });
    }
    if (profile === "lab-jwt") return new Response(labJwt());
    if (profile === "jwks") return Response.json({ keys: [jwk] });
    if (profile === "introspect") {
      const form = await req.formData();
      return Response.json({ active: form.get("token") === "synthetic-introspection-token", sub: "soak-client", aud: ["gateway-lab"], exp: Math.floor(Date.now()/1000) + 300 });
    }
    if (profile === "denied") return new Response("origin forbidden", { status: 403 });
    if (profile === "bad") return new Response("origin error", { status: 503 });
    if (profile === "slow") await Bun.sleep(url.searchParams.has("rehearsal") ? 50 : 120_000);
    if (profile === "credentials" && req.headers.get("x-lab-backend") !== "synthetic-backend-key") {
      return new Response("missing backend credential", { status: 401 });
    }
    if (profile === "kafka") {
      const target = /^\/kafka\/v3\/clusters\/synthetic\/topics\/([^/]+)\/records$/.exec(url.pathname);
      const record = await req.json().catch(() => null) as { value?: { type?: string; data?: unknown } } | null;
      if (req.method !== "POST" || !target || record?.value?.type !== "JSON" || record.value.data === undefined) {
        return new Response("invalid fixture Kafka produce request", { status: 422 });
      }
      return Response.json(issue, { headers: { ...evidence, "x-lab-kafka-topic": target[1]! } });
    }
    if (operation === "socket" && server.upgrade(req)) return;
    if (operation === "events") {
      if (!record()) return new Response("idempotency key collision", { status: 409 });
      let cancelled = false;
      return new Response(new ReadableStream({
        async start(controller) {
          controller.enqueue(new TextEncoder().encode("data: first\n\n"));
          await Bun.sleep(url.searchParams.has("lab-paused-sse") ? 15_000 : cohort && url.searchParams.has("lab-hold") ? 2000 : 100);
          if (cancelled) return;
          controller.enqueue(new TextEncoder().encode("data: last\n\n"));
          controller.close();
        },
        cancel() { cancelled = true; },
      }), { headers: { ...evidence, "content-type": "text/event-stream" } });
    }
    if (profile === "fast" && url.searchParams.has("lab-trickle")) {
      if (operation === "write" && req.body) {
        let bytes = 0;
        let began = 0;
        let finished = 0;
        for await (const chunk of req.body) {
          if (bytes === 0) began = performance.now();
          if (chunk.some(byte => byte !== 73)) return new Response("wrong upload bytes", { status: 422 });
          bytes += chunk.byteLength;
          finished = performance.now();
        }
        if (!record(String(bytes))) return new Response("idempotency key collision", { status: 409 });
        return Response.json({ bytes, arrivalSpanMs: finished - began }, { headers: evidence });
      }
      if (operation === "read") {
        if (!record()) return new Response("idempotency key collision", { status: 409 });
        let remaining = 8;
        return new Response(new ReadableStream<Uint8Array>({
          async pull(controller) {
            if (remaining === 0) return controller.close();
            if (remaining < 8) await Bun.sleep(100);
            controller.enqueue(tricklePart);
            remaining--;
          },
        }), { headers: { ...evidence, "content-type": "application/octet-stream" } });
      }
    }
    let requestHash = "";
    if (req.body) {
      if (cohort && commit) {
        const hash = createHash("sha256");
        for await (const chunk of req.body) hash.update(chunk);
        requestHash = hash.digest("hex");
      } else {
        // Drain without parsing so the benchmark can attribute schema work to the gateway.
        for await (const _chunk of req.body) { /* discard */ }
      }
    }
    const attempts = record(requestHash);
    if (!attempts) return new Response("idempotency key collision", { status: 409 });
    if (commit && cohort && url.searchParams.has("lab-hold") && attempts === 1) await Bun.sleep(2000);
    const isSoap = profile === "soap";
    const soapAction = isSoap && /^"?urn:lab:enterprise:(Action[1-9]\d*)"?$/.exec(req.headers.get("soapaction") ?? "");
    const large = fixture === "bulk";
    const invalid = fixture === "invalid";
    const soapReply = invalid ? makeSoap("wrong response", "Unexpected")
      : large ? bigSoap : soapAction ? makeSoap("result", soapAction[1]) : soap;
    const headers: Record<string, string> = { "content-type": isSoap ? "text/xml; charset=utf-8" : "application/json",
      ...evidence };
    if (requestHash) headers["x-lab-request-sha256"] = requestHash;
    if (url.searchParams.has("lab-tls-socket")) {
      headers["x-lab-backend-peer-port"] = String(server.requestIP(req)?.port ?? 0);
    }
    const jsonReply = invalid ? '{"unexpected":true}' : large ? bigJson : fixture === "small-proof" ? smallProofJson : json;
    return new Response(isSoap ? soapReply : jsonReply, {
      headers,
    });
  },
  websocket: { message(socket: Bun.ServerWebSocket<undefined>, message: string | Buffer) { socket.send(message); } },
};

if (process.env.APIM_ESTATE_ORIGIN_SECURE_ONLY !== "1") {
  Bun.serve({ ...originOptions, port: 19083 });
}
const tlsDirectory = process.env.APIM_ESTATE_TLS_DIR;
if (tlsDirectory) {
  const identity = (name: string) => ({
    cert: Bun.file(`${tlsDirectory}/${name}.pem`),
    key: Bun.file(`${tlsDirectory}/${name}.key`),
  });
  Bun.serve({ ...originOptions, port: 19085, tls: identity("server") });
  Bun.serve({ ...originOptions, port: 19086, tls: {
    ...identity("server"), ca: Bun.file(`${tlsDirectory}/client-ca.pem`), requestCert: true, rejectUnauthorized: true,
  } });
  Bun.serve({ ...originOptions, port: 19087, tls: identity("wrong-name") });
  Bun.serve({ ...originOptions, port: 19088, tls: identity("untrusted-server") });
}
