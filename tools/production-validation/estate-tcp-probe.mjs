import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { createConnection, createServer, isIPv4 } from "node:net";
import { fileURLToPath } from "node:url";

const block = Buffer.alloc(508_875, 0x5a);
const [mode, host = "127.0.0.1", port = "0", duration = "6", flows = "8"] = process.argv.slice(2);
assert(isIPv4(host) && Number.isInteger(+duration) && +duration >= 1 && +duration <= 120);
assert(Number.isInteger(+port) && +port >= 0 && +port <= 65535);
assert(Number.isInteger(+flows) && +flows >= 1 && +flows <= 32);

async function echo() {
  const server = createServer({ noDelay: true }, socket => {
    socket.setTimeout(8000, () => socket.destroy());
    socket.on("error", () => socket.destroy());
    socket.pipe(socket);
  });
  server.listen(+port, host);
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address !== "string");
  if (process.send) process.send(address.port);
  else {
    console.log(JSON.stringify({ server: host, port: address.port }));
    setTimeout(() => server.close(), +duration * 1000).unref();
  }
}

async function measure(targetPort) {
  const sockets = Array.from({ length: +flows }, () => createConnection({ port: targetPort, host, noDelay: true }));
  try {
    await Promise.all(sockets.map(socket => once(socket, "connect")));
    const start = performance.now();
    const end = start + +duration * 1000;
    const cpu = process.cpuUsage();
    const totals = await Promise.all(sockets.map(socket => new Promise((resolve, reject) => {
      let received = 0;
      let sent = start;
      let bytes = 0;
      const rtt = [];
      socket.setTimeout(8000, () => socket.destroy(new Error("TCP probe stalled")));
      socket.once("error", reject);
      socket.once("end", () => reject(new Error("TCP echo ended before completing the probe")));
      socket.on("data", chunk => {
        assert(chunk[0] === 0x5a && chunk[chunk.length - 1] === 0x5a);
        received += chunk.length;
        if (received < block.length) return;
        assert.equal(received, block.length);
        const now = performance.now();
        if (now >= end) { socket.end(); resolve({ bytes, rtt }); return; }
        bytes += received;
        rtt.push(now - sent);
        received = 0;
        sent = now;
        socket.write(block);
      });
      socket.write(block);
    })));
    const seconds = +duration;
    const bytesEachWay = totals.reduce((sum, item) => sum + item.bytes, 0);
    const samples = totals.flatMap(item => item.rtt).sort((a, b) => a - b);
    console.log(JSON.stringify({ platform: process.platform, node: process.version, host, port: targetPort,
      flows: +flows, seconds, bytesEachWay, aggregateGbps: 16 * bytesEachWay / seconds / 1e9,
      echoP99Ms: samples[Math.ceil(samples.length * 0.99) - 1] ?? null, cpu: process.cpuUsage(cpu) }));
  } finally {
    for (const socket of sockets) socket.destroy();
  }
}

if (mode === "server") await echo();
else if (mode === "client" && +port > 0) await measure(+port);
else if (mode === "local") {
  const server = fork(fileURLToPath(import.meta.url), ["server", host, "0"]);
  try { await measure((await once(server, "message"))[0]); }
  finally { server.kill(); }
} else throw new Error("usage: estate-tcp-probe.mjs server|client|local IPv4 PORT SECONDS FLOWS");
