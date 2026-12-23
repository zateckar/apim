// Run against the disposable soak backup on a second machine. Never start the restored plane.
import assert from "node:assert/strict";
import { inspectRecovery } from "../control-plane/src/recovery.ts";

const [, , snapshot, key, families] = Bun.argv;
assert(snapshot && key && families && Number(families) > 0);
const inspected = inspectRecovery(snapshot, key);
assert.equal(inspected.admission, false);
assert.equal(inspected.revisions, Number(families) * 9);
assert.equal(inspected.verified, Number(families) * 54);
console.log(JSON.stringify(inspected));
