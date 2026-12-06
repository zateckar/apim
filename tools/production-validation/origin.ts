const KiB = 1024;
const medium = new Uint8Array(8 * KiB).fill(17);
const large = new Uint8Array(1024 * KiB).fill(29);
const encoder = new TextEncoder();

Bun.serve({
  hostname: "127.0.0.2",
  port: Number(process.env.PORT ?? 19083),
  idleTimeout: 30,
  async fetch(req, server) {
    const url = new URL(req.url);
    switch (url.pathname) {
      case "/readyz":
      case "/small":
        return new Response("ok");
      case "/medium":
        return new Response(medium);
      case "/large":
        return new Response(large);
      case "/slow":
        await Bun.sleep(200);
        return new Response("ok");
      case "/download": {
        let offset = 0;
        return new Response(new ReadableStream<Uint8Array>({
          async pull(controller) {
            if (offset === large.length) {
              controller.close();
              return;
            }
            await Bun.sleep(10);
            const end = offset + 64 * KiB;
            controller.enqueue(large.subarray(offset, end));
            offset = end;
          },
        }));
      }
      case "/upload": {
        let bytes = 0;
        const reader = req.body!.getReader();
        for (;;) {
          const part = await reader.read();
          if (part.done) break;
          if (part.value.some((byte) => byte !== 73)) return new Response("corrupt upload", { status: 422 });
          bytes += part.value.byteLength;
        }
        return new Response(String(bytes));
      }
      case "/events": {
        let event = 0;
        const delay = url.searchParams.has("hold") ? 230 : 30;
        return new Response(new ReadableStream<Uint8Array>({
          async pull(controller) {
            if (event === 20) {
              controller.close();
              return;
            }
            if (event > 0) await Bun.sleep(delay);
            controller.enqueue(encoder.encode(`data: ${event++}\n\n`));
          },
        }), { headers: { "content-type": "text/event-stream" } });
      }
      case "/socket":
        if (server.upgrade(req)) return;
        return new Response("expected a websocket", { status: 400 });
      default:
        return new Response("unknown path", { status: 404 });
    }
  },
  websocket: {
    message(ws, message) {
      ws.send(message);
    },
  },
});
