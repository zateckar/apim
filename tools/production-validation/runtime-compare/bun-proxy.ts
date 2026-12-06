const upstream = "http://127.0.0.2:19083";

Bun.serve({
  hostname: "127.0.0.1", port: 19085, development: false,
  async fetch(req) {
    const url = new URL(req.url);
    const headers = new Headers(req.headers);
    headers.delete("host");
    headers.delete("connection");
    try {
      return await fetch(upstream + url.pathname + url.search, {
        method: req.method, headers, body: req.body, redirect: "manual", signal: req.signal, decompress: false,
      });
    } catch { return new Response("upstream failure", { status: 502 }); }
  },
});
