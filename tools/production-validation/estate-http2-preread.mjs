import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { connect } from "node:http2";

const [origin, caFile, expected] = process.argv.slice(2);
assert(origin && caFile && /^\d+$/.test(expected));
const session = connect(origin, { ca: readFileSync(caFile), rejectUnauthorized: true });
const signal = AbortSignal.timeout(5000);
try {
  const settings = once(session, "remoteSettings", { signal });
  await once(session, "connect", { signal });
  const [remote] = await settings;
  assert.equal(session.alpnProtocol, "h2");
  assert.equal(remote.initialWindowSize, Number(expected));
  console.log(`Verified NGINX HTTP/2 stream window: ${expected} bytes.`);
} finally {
  session.destroy();
}
