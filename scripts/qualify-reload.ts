// Disposable WSL lab. Run with Linux Bun and Docker, no production listeners or data.
// bun scripts/qualify-reload.ts IMAGE [baseline|reload|grace|fresh] [rounds]
import { createServer, connect } from "node:net";
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";

const [, , image, mode = "reload", arg = "50"] = Bun.argv;
assert(image && ["baseline", "reload", "grace", "fresh"].includes(mode));
const rounds = Number(arg);
assert(Number.isInteger(rounds) && rounds > 0 && rounds <= 500);
const dir = mkdtempSync(join(tmpdir(), "apim-reload-"));
const name = "apim-reload-" + process.pid;
function run(...cmd: string[]) {
  const result = Bun.spawnSync(cmd);
  assert.equal(result.exitCode, 0, result.stderr.toString());
  return (result.stdout.toString() + result.stderr.toString()).trim();
}
const seen = new Map<string, number>();
const host = "127.0.0.1";
const origin = Bun.serve({
  hostname: host,
  port: 0,
  async fetch(req) {
    const key = await req.text();
    seen.set(key, (seen.get(key) ?? 0) + 1);
    return new Response(key);
  },
});
const port = 28751;
// Approximate the observed round trip with FIFO-delayed TCP bytes and FINs.
// TLS terminates at the edge. The forwarder never decodes or retries a POST.
const relay = createServer({ allowHalfOpen: true }, (client) => {
  const edge = connect({ host, port, allowHalfOpen: true });
  for (const [a, b] of [
    [client, edge],
    [edge, client],
  ] as const) {
    a.setNoDelay();
    a.on("data", (chunk) =>
      setTimeout(() => {
        if (!b.destroyed && !b.writableEnded) b.write(chunk);
      }, 16),
    );
    a.on("end", () => setTimeout(() => b.end(), 16));
    a.on("error", () => b.destroy());
    a.setTimeout(5000, () => a.destroy());
  }
});
let launched = false;
try {
  run(
    "openssl",
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-days",
    "1",
    "-subj",
    "/CN=localhost",
    "-addext",
    "subjectAltName=IP:127.0.0.1",
    "-keyout",
    join(dir, "lab.key"),
    "-out",
    join(dir, "lab.pem"),
  );
  const version = run("docker", "run", "--rm", "--network", "none", "--entrypoint", "nginx", image, "-v");
  const template = readFileSync(new URL("../realworld/edge-nginx.conf", import.meta.url), "utf8");
  const grace = template.match(/^\s*(keepalive_min_timeout\s+\S+;)/m)?.[1];
  if (mode === "grace") assert(grace, "estate keepalive grace missing");
  const config = (generation: number) =>
    writeFileSync(
      join(dir, "nginx.conf"),
      `
worker_processes 2;
pid /tmp/reload.pid;
events { worker_connections 4096; }
http {
  log_format probe '$request_uri $status $pid $connection $connection_requests $server_protocol';
  access_log /lab/access.log probe;
  keepalive_requests 10000;
  server {
    ${mode === "grace" ? grace : ""}
    listen 127.0.0.1:${port} ssl;
    http2 on;
    ssl_certificate /lab/lab.pem;
    ssl_certificate_key /lab/lab.key;
    location = /generation { return 200 "${generation}"; }
    location / { proxy_http_version 1.1; proxy_request_buffering off; proxy_next_upstream off;
      proxy_pass http://127.0.0.1:${origin.port}; }
  }
}`,
    );
  config(0);
  run(
    "docker",
    "run",
    "--rm",
    "-d",
    "--name",
    name,
    "--network",
    "host",
    "-v",
    dir + ":/lab",
    "--entrypoint",
    "nginx",
    image,
    "-c",
    "/lab/nginx.conf",
    "-g",
    "daemon off;",
  );
  launched = true;
  const tls = { ca: readFileSync(join(dir, "lab.pem"), "utf8") };
  const confirm = async (i: number) => {
    let last = "";
    for (let n = 0; n < 100; n++) {
      try {
        const r = await fetch("https://127.0.0.1:" + port + "/generation", {
          tls,
          keepalive: false,
          signal: AbortSignal.timeout(1000),
        });
        last = await r.text();
        if (last === String(i)) return;
      } catch (e) {
        last = String(e);
      }
      await Bun.sleep(20);
    }
    console.error(Bun.spawnSync(["docker", "logs", "--tail", "10", name]).stderr.toString());
    throw Error("generation " + i + " not confirmed " + last);
  };
  await confirm(0);
  await new Promise<void>((resolve) => relay.listen(0, host, resolve));
  const address = relay.address();
  assert(address && typeof address === "object");
  const relayPort = address.port;
  const failures: { id: string; error: string }[] = [];
  let running = true,
    attempts = 0;
  async function lane(lane: number) {
    while (running) {
      const id = String(++attempts);
      try {
        const r = await fetch("https://127.0.0.1:" + relayPort + "/" + id, {
          tls,
          method: "POST",
          body: id,
          keepalive: mode !== "fresh",
          signal: AbortSignal.timeout(3000),
        });
        if (r.status !== 200 || (await r.text()) !== id) throw Error("incorrect response");
      } catch (e) {
        failures.push({ id, error: String(e).slice(0, 75) });
      }
      await Bun.sleep(8 + lane * 3);
    }
  }
  const traffic = Promise.all([0, 1, 2, 3].map(lane));
  try {
    await Bun.sleep(400);
    for (let i = 1; i <= rounds; i++) {
      await Bun.sleep(260 + (i % 11));
      if (mode === "baseline") {
        await Bun.sleep(90);
        continue;
      }
      config(i);
      // Avoid blocking the relay while the master reloads.
      const signal = Bun.spawn(["docker", "kill", "--signal=HUP", name]);
      assert.equal(await signal.exited, 0);
      await confirm(i);
    }
    await Bun.sleep(300);
  } finally {
    running = false;
    await traffic;
  }
  await Bun.sleep(150);
  const logs = readFileSync(join(dir, "access.log"), "utf8")
    .trim()
    .split("\n")
    .filter((l) => /^\/\d+ /.test(l));
  const ids = new Set(logs.map((line) => line.split(" ")[0]!.slice(1)));
  const result = {
    version,
    mode,
    rounds,
    attempts,
    failed: failures.length,
    logged: logs.length,
    origin: seen.size,
    reused: logs.filter((l) => Number(l.split(" ")[4]) > 1).length,
    http11: logs.filter((l) => l.endsWith("HTTP/1.1")).length,
    duplicates: [...seen.values()].filter((n) => n > 1).length,
    failedAtOrigin: failures.filter((r) => seen.has(r.id)).length,
    failedAtEdge: failures.filter((r) => ids.has(r.id)).length,
    first: failures[0],
  };
  console.log(JSON.stringify(result));
  assert.equal(result.duplicates, 0);
  assert.equal(result.origin, attempts - result.failed + result.failedAtOrigin);
  if (mode !== "reload") {
    assert.equal(result.failed, 0);
    assert.equal(result.logged, attempts);
    assert.equal(result.http11, attempts);
    assert.equal(result.reused > 0, mode !== "fresh");
  }
} finally {
  if (launched) Bun.spawnSync(["docker", "stop", "-t", "2", name]);
  relay.close();
  await origin.stop(true);
  rmSync(dir, { recursive: true, force: true });
}
