// A slow management read must not stall the test upstream.
declare const self: Worker;
let counts: Int32Array;
let clients: string[];
let seconds: number;
self.onmessage = ({ data }) => {
  ({ counts, clients, seconds } = data);
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 120, fetch: soakOrigin });
  self.postMessage(server.port);
};
export {};

async function soakOrigin(req: Request) {
  const requestId = req.headers.get("x-lab-id");
  if (requestId === "stream") {
    const ticks = seconds < 180 ? 6 : 120;
    const body = new ReadableStream({
      async start(controller) {
        for (let i = 0; i <= ticks; i++) {
          if (i) await Bun.sleep(1000);
          controller.enqueue(new TextEncoder().encode("data: " + i + "\n\n"));
        }
        controller.close();
      },
    });
    return new Response(body, {
      headers: { "content-type": "text/event-stream", "x-accel-buffering": "no" },
    });
  }
  if (!requestId) return new Response("unknown request", { status: 400 });
  const id = requestId.split("-")[0]!;
  const slot = clients.indexOf(id);
  if (slot < 0) throw Error("Unexpected origin call");
  Atomics.add(counts, slot, 1);
  const json = req.method === "POST";
  const body = json ? await req.text() : "scale-ok";
  return new Response(req.url.includes("result=invalid") ? '{"id":"bad"}' : body, {
    headers: { "x-lab-id": requestId, "content-type": json ? "application/json" : "text/plain" },
  });
}
