import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { canonicalJson, sha256Hex } from "../shared/canonical.ts";
import type { ValidationArtifact } from "../shared/artifact.ts";
import { readArtifact, storeArtifact } from "../control-plane/src/artifacts.ts";
import { makeCp, poll, publishApi, startBackend, type TestCp } from "./helpers.ts";
import { FIXTURE_ORIGIN, Normaliser, writeArtifactFixture, writeFixture } from "./fixtures.ts";

/**
 * Design section 8.7: compiled validators are content-addressed, travel on their own channel, are
 * verified on every read, and gate activation.
 *
 * The property these tests exist to protect is the chain: the name of a bundle is the hash of the
 * bytes that are served under it, all the way from the compiler to the instance's disk. Every link
 * that breaks it — a different serialisation on write, a corrupted file on disk, a truncated
 * download — has to be caught, because the failure mode of *not* catching it is a gateway
 * validating against something nobody compiled.
 *
 * The instance's half is in Rust (`data-plane-rust/src/tests/artifacts.rs`, with `control_requires_…` in
 * `tests/mod.rs` for the verification of a download): it fetches the bundles named by
 * `artifacts_v1.json` and `artifacts_v2.json`, which the producer at the end of this file writes, and
 * the bundles themselves (`artifacts_bundle_v*.json`, the bytes the control plane serves).
 */

const SPEC = {
  openapi: "3.0.0",
  info: { title: "pets", version: "1.0.0" },
  paths: {
    "/pets": {
      post: {
        operationId: "addPet",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["name"],
                properties: { name: { type: "string" }, age: { type: "integer" } },
                additionalProperties: false,
              },
            },
          },
        },
        responses: { "200": { description: "ok" } },
      },
    },
  },
};

let cp: TestCp;

beforeEach(() => {
  cp = makeCp();
});
afterEach(() => {
  cp.close();
});

describe("content addressing", () => {
  test("the digest is over the bytes that are served, not over an equal value", () => {
    // The compiler builds objects in whatever order it happens to; the digest must not depend on
    // that, and the stored bytes must be exactly what was hashed. This is the link that, when it
    // broke, made every download fail its integrity check.
    const bundle: ValidationArtifact = {
      kind: "json-schema",
      defs: { b: { type: "string" }, a: { type: "number" } },
      operations: { op: { state: "no-schema", reason: "none" } },
    };
    const ref = storeArtifact(cp.app.db, bundle);
    const stored = readArtifact(cp.app.db, ref.digest)!;

    expect(`sha256:${sha256Hex(stored.bytes)}`).toBe(ref.digest);
    expect(stored.bytes).toBe(canonicalJson(bundle));
    // Key order in the input cannot change the name.
    const reordered: ValidationArtifact = {
      operations: bundle.operations,
      defs: { a: { type: "number" }, b: { type: "string" } },
      kind: "json-schema",
    } as ValidationArtifact;
    expect(storeArtifact(cp.app.db, reordered).digest).toBe(ref.digest);
  });

  test("two revisions with identical schemas share one stored bundle", async () => {
    const backend = startBackend();
    try {
      const one = await publishApi(cp, { backendUrl: backend.url, spec: SPEC, name: "pets-one" });
      const two = await publishApi(cp, { backendUrl: backend.url, spec: SPEC, name: "pets-two" });
      const digests = cp.app.db
        .query<{ artifact_digest: string }, [string, string]>(
          "SELECT artifact_digest FROM revision WHERE resource_id IN (?, ?)",
        )
        .all(one.resourceId, two.resourceId);
      expect(digests).toHaveLength(2);
      expect(digests[0]!.artifact_digest).toBe(digests[1]!.artifact_digest);
      const rows = cp.app.db
        .query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM artifact WHERE digest = ?")
        .all(digests[0]!.artifact_digest);
      expect(rows[0]!.n).toBe(1);
    } finally {
      backend.stop();
    }
  });
});

describe("the artifact channel", () => {
  test("compile, and the document names the bundle that was stored under its digest", async () => {
    const backend = startBackend();
    try {
      await publishApi(cp, { backendUrl: backend.url, spec: SPEC, basePath: "/pets" });
      const { config } = await poll(cp);
      const route = (config as unknown as { routes: Array<{ artifacts: Array<{ kind: string; digest: string }> }> })
        .routes[0]!;
      expect(route.artifacts).toHaveLength(1);
      const ref = route.artifacts[0]!;
      expect(ref.kind).toBe("json-schema");
      // The bytes a gateway fetches are the bytes the name is the hash of: nothing between here and
      // the instance re-encodes them.
      const stored = readArtifact(cp.app.db, ref.digest)!;
      expect(`sha256:${sha256Hex(stored.bytes)}`).toBe(ref.digest);
    } finally {
      backend.stop();
    }
  });

  test("an instance may not fetch a bundle its own environment does not reference", async () => {
    const backend = startBackend();
    try {
      await publishApi(cp, { backendUrl: backend.url, spec: SPEC });
      // Stored, but released nowhere: no environment's config can name it.
      const orphan = storeArtifact(cp.app.db, {
        kind: "json-schema",
        defs: { secret: { type: "string" } },
        operations: {},
      });
      const response = await cp.call(
        "GET",
        `/api/gateway/artifacts/${encodeURIComponent(orphan.digest)}`,
        { headers: { authorization: `Bearer ${cp.token}` } },
      );
      // 404, not 403: whether the digest exists at all is what must not leak.
      expect(response.status).toBe(404);

      const reachable = cp.app.db
        .query<{ artifact_digest: string }, []>(
          "SELECT artifact_digest FROM revision WHERE artifact_digest IS NOT NULL AND artifact_digest != '' LIMIT 1",
        )
        .get()!;
      const ok = await cp.call(
        "GET",
        `/api/gateway/artifacts/${encodeURIComponent(reachable.artifact_digest)}`,
        { headers: { authorization: `Bearer ${cp.token}` } },
      );
      expect(ok.status).toBe(200);
      expect(ok.headers.get("cache-control")).toContain("immutable");
      expect(`sha256:${sha256Hex(await ok.text())}`).toBe(reachable.artifact_digest);
    } finally {
      backend.stop();
    }
  });

  // parity-sweep-4 row 29: the Bun gateway percent-encodes the `:` of `sha256:`, the Rust gateway
  // sends it raw. The router decodes each `:param` with decodeURIComponent, so both must be served.
  test("the digest path is served with its colon raw or percent-encoded", async () => {
    const backend = startBackend();
    try {
      await publishApi(cp, { backendUrl: backend.url, spec: SPEC });
      const digest = cp.app.db
        .query<{ artifact_digest: string }, []>(
          "SELECT artifact_digest FROM revision WHERE artifact_digest != '' LIMIT 1",
        )
        .get()!.artifact_digest;
      const auth = { headers: { authorization: `Bearer ${cp.token}` } };
      const raw = await cp.call("GET", `/api/gateway/artifacts/${digest}`, auth);
      const encoded = await cp.call(
        "GET",
        `/api/gateway/artifacts/${encodeURIComponent(digest)}`,
        auth,
      );
      expect(raw.status).toBe(200);
      expect(encoded.status).toBe(200);
      expect(await raw.text()).toBe(await encoded.text());
    } finally {
      backend.stop();
    }
  });

  test("the channel is closed to a session cookie and to no credential at all", async () => {
    const backend = startBackend();
    try {
      await publishApi(cp, { backendUrl: backend.url, spec: SPEC });
      const digest = cp.app.db
        .query<{ artifact_digest: string }, []>(
          "SELECT artifact_digest FROM revision WHERE artifact_digest != '' LIMIT 1",
        )
        .get()!.artifact_digest;
      const path = `/api/gateway/artifacts/${encodeURIComponent(digest)}`;

      expect((await cp.call("GET", path)).status).toBe(401);
      const alice = await cp.login("alice");
      expect((await cp.call("GET", path, { cookie: alice })).status).toBe(401);
    } finally {
      backend.stop();
    }
  });
});

// The gateway-side behaviour of this channel, which the bun suite no longer runs, is covered by:
//  - a bundle that cannot be fetched does not activate, and the previous config keeps serving while
//    a new one's bundle is missing: `artifacts.rs` (artifacts_v1 / artifacts_v2 with withheld bundles);
//  - a download whose bytes do not hash to its digest is refused: `tests/mod.rs`,
//    control_requires_verified_artifacts_and_reuses_them_after_activation;
//  - a corrupted instance cache is read as an error and invalidated: `snapshot_cache.rs`,
//    cache_requires_the_same_gateway_token_and_rejects_changed_bytes;
//  - a cold instance with a warm cache and a dead control plane still validates: `artifacts.rs`.
// Eviction of a bounded artifact cache is not in the Rust gateway: its configuration cache holds one
// document and the bundles it names, replaced whole (`main.rs`, GATEWAY_ARTIFACT_CACHE).

// --------------------------------------------------------------------------- fixtures

/** The fixture's name for a subscription key: a Rust test presents exactly this string. */
const fixtureKey = (name: string) => `sk_dev_fixture_${name}`;

describe("the fixtures the Rust gateway loads", () => {
  test("artifacts_v1 and artifacts_v2 and their bundles are what this control plane produces", async () => {
    const api = await publishApi(cp, { backendUrl: FIXTURE_ORIGIN, spec: SPEC, basePath: "/pets", name: "pets" });
    const norm = new Normaliser();
    norm.key(api.key!, fixtureKey("pets"));

    // Revision 1 is in force: its document and its bundle.
    const first = await poll(cp);
    const firstDocument = first.config as unknown as { routes: Array<{ artifacts: Array<{ digest: string }> }> };
    await writeFixture("artifacts_v1", norm.document(first.config as unknown as Record<string, unknown>));
    await writeArtifactFixture("artifacts_bundle_v1", bundleOf(firstDocument));

    // Revision 2 is released with a changed operation, so its bundle is a different one.
    const changed = structuredClone(SPEC);
    changed.paths["/pets"].post.operationId = "addPetV2";
    expect(
      (await cp.call("POST", `/api/resources/${api.resourceId}/revisions`, { cookie: api.pavel, body: { spec: changed } }))
        .status,
    ).toBe(201);
    expect(
      (
        await cp.call("POST", `/api/resources/${api.resourceId}/releases`, {
          cookie: api.pavel,
          body: { revision: 2, environment: "dev" },
        })
      ).ok,
    ).toBe(true);
    const second = await poll(cp);
    const secondDocument = second.config as unknown as { routes: Array<{ artifacts: Array<{ digest: string }> }> };
    await writeFixture("artifacts_v2", norm.document(second.config as unknown as Record<string, unknown>));
    await writeArtifactFixture("artifacts_bundle_v2", bundleOf(secondDocument));
    expect(bundleOf(secondDocument)).not.toBe(bundleOf(firstDocument));
  });
});

/** The one bundle a document names, as the control plane stores it: the bytes its digest is over. */
function bundleOf(document: { routes: Array<{ artifacts: Array<{ digest: string }> }> }): string {
  const digests = new Set(document.routes.flatMap((route) => route.artifacts.map((ref) => ref.digest)));
  if (digests.size !== 1) throw new Error(`expected one bundle for SPEC, found ${digests.size}`);
  const [digest] = [...digests];
  const stored = readArtifact(cp.app.db, digest!);
  if (!stored) throw new Error(`the bundle ${digest} is not stored`);
  return stored.bytes;
}
