// A DNS service that says nothing for a few seconds, as on the soak on 2026-12-29: 42 calls to a backend that was
// well waited for it until their own deadline. The gateway is the real one; the name server is this file's.
import { afterAll, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { op, publish, SAMPLE_OPENAPI, startWorld, subscribe } from "./api.ts";
import { waitFor } from "./harness.ts";

const RESOLV = "/etc/resolv.conf";
const HOST = "backend.dns.test";
type Mode = "answers" | "silent" | "gone";
let mode: Mode = "answers";
let asked = 0;

/** One answer: 127.0.0.1 for an A question, none for any other type, or NXDOMAIN. */
function reply(question: Buffer): Buffer {
  let end = 12;
  while (question[end]) end += question[end]! + 1;
  const wantsAddress = question.readUInt16BE(end + 1) === 1 && mode === "answers";
  const head = Buffer.from(question.subarray(0, 12));
  head.writeUInt16BE(mode === "gone" ? 0x8583 : 0x8580, 2);
  head.writeUInt16BE(1, 4);
  head.writeUInt16BE(wantsAddress ? 1 : 0, 6);
  head.writeUInt32BE(0, 8);
  const address = [0xc0, 12, 0, 1, 0, 1, 0, 0, 0, 0, 0, 4, 127, 0, 0, 1];
  return Buffer.concat([head, question.subarray(12, end + 5), Buffer.from(wantsAddress ? address : [])]);
}

// The runner's own container: this file is not for a machine whose DNS somebody else uses.
const before = readFileSync(RESOLV, "utf8");
afterAll(() => writeFileSync(RESOLV, before));

test("a backend is reached at its last known address while DNS is silent, and not once DNS says it is gone", async () => {
  const dns = await Bun.udpSocket({
    hostname: "127.0.0.1", port: 53,
    socket: {
      data(socket, question, port, address) {
        asked++;
        if (mode !== "silent") socket.send(reply(question), port, address);
      },
    },
  });
  writeFileSync(RESOLV, "nameserver 127.0.0.1\n");
  // Every answer ends its connection, so every call needs an address, known or asked for.
  const origin = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response('{"ok":true}', { headers: { "content-type": "application/json", connection: "close" } }) });
  const world = await startWorld();
  try {
    const api = await publish(world, {
      name: "dns", spec: SAMPLE_OPENAPI("dns", { "/ping": { get: op("ping") } }),
      binding: { urls: [`http://${HOST}:${origin.port}`] },
      policy: { "auth.subscriptionKey": { in: "header", name: "X-Api-Key" }, timeoutMs: 2000 },
    });
    const key = await subscribe(world, api.productId);
    const call = async () => {
      const at = performance.now();
      const response = await fetch(`${world.entry("dev")}${api.basePath}/ping`, { headers: { "x-api-key": key.primaryKey } });
      return { status: response.status, text: await response.text(), ms: performance.now() - at };
    };
    await waitFor("the first answer", async () => (await call()).status === 200);

    mode = "silent";
    asked = 0;
    // An answer is used for five seconds, so the silence is not even noticed at first.
    expect((await call()).status).toBe(200);
    expect(asked).toBe(0);
    await Bun.sleep(5000);
    for (let i = 0; i < 3; i++) {
      const calls = await Promise.all(Array.from({ length: 10 }, call));
      expect(calls.map((one) => one.status)).toEqual(Array(10).fill(200));
      expect(Math.max(...calls.map((one) => one.ms))).toBeLessThan(1500);
      await Bun.sleep(1000);
    }
    expect(asked).toBeGreaterThan(0);

    mode = "gone";
    // A lookup from the silence may still be waited for; the gateway asks again two seconds after it began.
    await waitFor("the name to be gone", async () => (await call()).status === 502);

    mode = "answers";
    await waitFor("DNS to be believed again", async () => (await call()).status === 200);
  } finally {
    await world.stop();
    origin.stop(true);
    dns.close();
  }
}, 60_000);
