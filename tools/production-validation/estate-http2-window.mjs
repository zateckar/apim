import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { connect } from "node:http2";

// Usage: estate-http2-window.mjs <origin> <ca> <connection MiB> [stream KiB, default 512]
const [origin, caFile, windowMiB, streamKiB = "512"] = process.argv.slice(2);
assert(origin && caFile && /^[1-9][0-9]?$/.test(windowMiB) && /^[1-9][0-9]*$/.test(streamKiB));
const session = connect(origin, { ca: readFileSync(caFile), rejectUnauthorized: true });
const signal = AbortSignal.timeout(5000);
try {
  await once(session, "connect", { signal });
  assert.equal(session.alpnProtocol, "h2");
  const stream = session.request({ ":path": "/readyz" });
  const response = once(stream, "response", { signal });
  const received = once(stream, "end", { signal });
  stream.resume();
  const [[headers]] = await Promise.all([response, received]);
  assert.equal(headers[":status"], 200);
  assert.equal(session.state.remoteWindowSize, Number(windowMiB) * 1024 * 1024);
  assert.equal(session.remoteSettings.initialWindowSize, Number(streamKiB) * 1024);
  console.log(`Verified ${windowMiB} MiB HTTP/2 connection window and ${streamKiB} KiB stream window.`);
} finally {
  session.destroy();
}
