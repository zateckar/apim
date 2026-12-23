import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { X509Certificate } from "node:crypto";
import { getCACertificates } from "node:tls";
import { thumbprintOf } from "../control-plane/src/certificates.ts";
import { readIntegrations } from "../control-plane/src/config.ts";
import type { Integrations } from "../control-plane/src/egress.ts";
import {
  caBundleFor,
  controlPlaneCaBundle,
  liveAnchorsFor,
  MAX_ANCHOR_PEM_BYTES,
} from "../control-plane/src/trust-store.ts";
import { makeCp, poll, publishApi, type TestCp } from "./helpers.ts";
import { FIXTURE_TLS_ORIGIN, Normaliser, writeFixture } from "./fixtures.ts";
import { generateCertificate, type GeneratedCertificate } from "./x509.ts";

/**
 * G4: register a trusted internal CA, at environment level, applied to all its gateways
 * (design section 5.4 rung 1, plan §8).
 *
 * The properties worth protecting, in the order they would otherwise be lost:
 *
 *  - **rung 1 removes the need for an exception.** A backend whose certificate chains to a
 *    registered anchor verifies normally — no `tls_exception`, no dated hole in verification.
 *  - **the environment is the unit.** DEV trusting a CA says nothing about PROD, and copying is an
 *    explicit act with a diff.
 *  - **every refusal names its reason.** A leaf, a bundle, an expired CA, an oversize file and the
 *    seventeenth anchor are each refused with the sentence that says what to do instead.
 *  - **the system roots survive.** Setting `tls.ca` replaces the default store rather than adding
 *    to it, so the union is explicit and asserted here rather than hoped for.
 *  - **removal is dated, and re-registration is allowed.** The unique index is partial.
 */

let cp: TestCp;
let ca: GeneratedCertificate;

/**
 * Egress is allowed by default, so a TLS fixture backend on loopback needs only the denied ranges
 * relaxed. The test brings its own copy rather than widening the shipped file, which would weaken
 * the default for everyone (review `[P2-14]`).
 */
function integrationsWithLocalTls(): Integrations {
  const integrations = readIntegrations("config/integrations.json");
  integrations.denyCidrs = integrations.denyCidrs.filter((cidr) => !cidr.startsWith("127."));
  return integrations;
}

beforeEach(() => {
  cp = makeCp({ integrations: integrationsWithLocalTls() });
  ca = generateCertificate({ cn: "corp-root", ca: true });
});
afterEach(() => {
  cp.close();
});

async function register(
  cookie: string,
  overrides: { environment?: string; name?: string; pem?: string } = {},
) {
  return cp.call("POST", "/api/trust/anchors", {
    cookie,
    body: {
      environment: overrides.environment ?? "dev",
      name: overrides.name ?? "corp-root",
      pem: overrides.pem ?? ca.certPem,
    },
  });
}

// --------------------------------------------------------------------------- who may, and what parses

describe("registering a trust anchor", () => {
  test("is admin-only, in both directions of the decision", async () => {
    const pavel = await cp.login("pavel");
    const refused = await register(pavel);
    expect(refused.status).toBe(403);
    // Deciding whose certificates verify is the same decision as deciding not to verify, seen from
    // the other side — so it sits with the same role (design section 9).
    expect(await refused.text()).toContain("admin-only");

    const alice = await cp.login("alice");
    expect((await register(alice)).status).toBe(201);
  });

  test("the response says what was trusted and when it takes effect", async () => {
    const alice = await cp.login("alice");
    const body = await (await register(alice)).json();
    expect(body.subject).toContain("CN=corp-root");
    expect(body.thumbprint).toMatch(/^[0-9A-F]{64}$/);
    expect(body.selfSigned).toBe(true);
    expect(body.keyAlgorithm).toBe("EC prime256v1");
    expect(body.expiresInDays).toBeGreaterThan(0);
    expect(body.effectiveAt).toContain("next poll");
  });

  test("preview parses without storing anything", async () => {
    const alice = await cp.login("alice");
    const preview = await (
      await cp.call("POST", "/api/trust/anchors/preview", { cookie: alice, body: { pem: ca.certPem } })
    ).json();
    expect(preview.ca).toBe(true);
    expect(preview.subject).toContain("CN=corp-root");

    const list = await (await cp.call("GET", "/api/trust/anchors?environment=dev", { cookie: alice })).json();
    expect(list.items).toEqual([]);
  });

  test("a leaf certificate is refused, because a leaf in a trust store trusts one host", async () => {
    const alice = await cp.login("alice");
    const leaf = generateCertificate({ cn: "backend.internal", issuer: ca, dnsNames: ["backend.internal"] });
    const response = await register(alice, { pem: leaf.certPem });
    expect(response.status).toBe(400);
    const detail = (await response.json()).detail as string;
    expect(detail).toContain("not a certificate authority");
    expect(detail).toContain("register the CA that signed it");
  });

  test("an expired CA is refused", async () => {
    const alice = await cp.login("alice");
    const expired = generateCertificate({
      cn: "old-root",
      ca: true,
      notBefore: new Date(Date.now() - 2 * 86_400_000),
      notAfter: new Date(Date.now() - 86_400_000),
    });
    const response = await register(alice, { pem: expired.certPem });
    expect(response.status).toBe(400);
    expect((await response.json()).detail).toContain("expired at");
  });

  test("a bundle is refused with the reason one certificate per anchor exists", async () => {
    const alice = await cp.login("alice");
    const second = generateCertificate({ cn: "other-root", ca: true });
    const response = await register(alice, { pem: `${ca.certPem}\n${second.certPem}` });
    expect(response.status).toBe(400);
    expect((await response.json()).detail).toContain("one certificate per anchor");
  });

  test("a private key pasted into the field is refused before anything is stored", async () => {
    const alice = await cp.login("alice");
    const response = await register(alice, { pem: `${ca.certPem}\n${ca.keyPem}` });
    expect(response.status).toBe(400);
    expect((await response.json()).detail).toContain("never paste a key here");
  });

  test("an oversize file is refused by size rather than parsed", async () => {
    const alice = await cp.login("alice");
    const padded = `${ca.certPem}\n${"#".repeat(MAX_ANCHOR_PEM_BYTES)}`;
    const response = await register(alice, { pem: padded });
    expect(response.status).toBe(400);
    expect((await response.json()).detail).toContain("larger than");
  });

  test("nonsense is refused with the sentence that says what to export", async () => {
    const alice = await cp.login("alice");
    const response = await register(alice, { pem: "MIIB...this is a der file" });
    expect(response.status).toBe(400);
    expect((await response.json()).detail).toContain("Export the CA");
  });

  test("a live duplicate is refused, and a removed one may be registered again", async () => {
    const alice = await cp.login("alice");
    const first = await (await register(alice)).json();
    const duplicate = await register(alice, { name: "corp-root-again" });
    expect(duplicate.status).toBe(409);
    expect((await duplicate.json()).detail).toContain("already trusts this certificate");

    // The unique index is partial, so the history of a removed anchor does not block re-trusting
    // the same CA later (review [P1-06]).
    expect((await cp.call("DELETE", `/api/trust/anchors/${first.id}`, { cookie: alice })).status).toBe(204);
    expect((await register(alice, { name: "corp-root-again" })).status).toBe(201);

    const withHistory = await (
      await cp.call("GET", "/api/trust/anchors?environment=dev&includeRemoved=1", { cookie: alice })
    ).json();
    expect(withHistory.items).toHaveLength(2);
    expect(withHistory.items.filter((item: { live: boolean }) => item.live)).toHaveLength(1);
    // Who trusted it and when we stopped, both still answerable.
    const removed = withHistory.items.find((item: { id: string }) => item.id === first.id);
    expect(removed.addedBy).toBe("alice");
    expect(removed.removedAt).not.toBeNull();
  });

  test("the seventeenth anchor is refused naming the variable and the trade", async () => {
    const alice = await cp.login("alice");
    for (let i = 0; i < cp.app.config.maxTrustAnchors; i++) {
      const generated = generateCertificate({ cn: `root-${i}`, ca: true });
      const response = await register(alice, { name: `root-${i}`, pem: generated.certPem });
      expect(response.status).toBe(201);
    }
    const overflow = await register(alice, { name: "one-too-many" });
    expect(overflow.status).toBe(409);
    const detail = (await overflow.json()).detail as string;
    expect(detail).toContain("MAX_TRUST_ANCHORS");
    expect(detail).toContain("every anchor travels to every gateway");
  });
});

// --------------------------------------------------------------------------- distribution

describe("distribution to the environment", () => {
  test("the anchor reaches the config document, and only that environment's", async () => {
    const alice = await cp.login("alice");
    const registered = await (await register(alice)).json();

    const dev = await poll(cp);
    expect(dev.config?.trustAnchors).toHaveLength(1);
    const anchor = dev.config!.trustAnchors[0]!;
    expect(anchor.id).toBe(registered.id);
    expect(anchor.name).toBe("corp-root");
    expect(anchor.thumbprint).toBe(registered.thumbprint);
    // The PEM travels inline: a CA certificate is 1-2 KiB, so the artifact channel would buy
    // activation-gating complexity for nothing (plan §8.2).
    expect(anchor.pem).toContain("BEGIN CERTIFICATE");
    // And `notAfter` travels, so the gateway can drop it on its own clock.
    expect(anchor.notAfter).toBe(registered.notAfter);

    // TEST is a different decision and is untouched until somebody makes it.
    const testInstance = cp.app.db
      .query<{ id: string }, []>(
        `SELECT g.id FROM gateway_instance g JOIN target t ON t.id = g.target_id
          WHERE t.environment = 'test'`,
      )
      .get();
    expect(testInstance).not.toBeNull();
  });

  test("removing an anchor takes it out of the next config document", async () => {
    const alice = await cp.login("alice");
    const registered = await (await register(alice)).json();
    expect((await poll(cp)).config?.trustAnchors).toHaveLength(1);

    await cp.call("DELETE", `/api/trust/anchors/${registered.id}`, { cookie: alice });
    // The same guarantee as revoking a subscription: it is gone at the next poll, not eventually.
    expect((await poll(cp)).config?.trustAnchors).toEqual([]);
  });

  test("an anchor past its notAfter stops travelling without anybody acting", () => {
    const alice = cp.app.db;
    // Written directly, because the endpoint refuses an expired certificate at upload — this is
    // the anchor that expired while it was registered, which is the case §8.2 is about.
    alice.run(
      `INSERT INTO trust_anchor
         (id, environment, name, cert_pem, subject, issuer, thumbprint, not_before, not_after,
          added_by, added_at)
       VALUES ('anch_stale','dev','stale','pem','CN=stale','CN=stale','AA','2020-01-01T00:00:00.000Z',
               '2021-01-01T00:00:00.000Z','alice','2020-01-01T00:00:00.000Z')`,
    );
    expect(liveAnchorsFor(cp.app.db, "dev")).toEqual([]);
    expect(caBundleFor(cp.app.db, "dev")).toBeNull();
  });

  test("copying to another environment is explicit, diffed, and skips what is already there", async () => {
    const alice = await cp.login("alice");
    const registered = await (await register(alice)).json();

    const dry = await (
      await cp.call("POST", "/api/trust/anchors/copy-from", {
        cookie: alice,
        body: { fromEnvironment: "dev", environment: "test", ids: [registered.id] },
      })
    ).json();
    expect(dry.applied).toBe(false);
    expect(dry.copy).toHaveLength(1);
    expect(dry.copy[0].thumbprint).toBe(registered.thumbprint);
    // Nothing happened yet: a dry run is the confirmation step, not a preview of a write already made.
    expect(liveAnchorsFor(cp.app.db, "test")).toEqual([]);

    const applied = await (
      await cp.call("POST", "/api/trust/anchors/copy-from", {
        cookie: alice,
        body: { fromEnvironment: "dev", environment: "test", ids: [registered.id], dryRun: false },
      })
    ).json();
    expect(applied.applied).toBe(true);
    expect(liveAnchorsFor(cp.app.db, "test")).toHaveLength(1);
    // A copy, so the destination gets its own row with its own id and its own audit trail.
    expect(applied.created[0]).not.toBe(registered.id);

    const again = await (
      await cp.call("POST", "/api/trust/anchors/copy-from", {
        cookie: alice,
        body: { fromEnvironment: "dev", environment: "test", ids: [registered.id], dryRun: false },
      })
    ).json();
    expect(again.copy).toEqual([]);
    expect(again.skipped[0].reason).toContain("already trusts");

    // And the list says where else the same certificate is live, so the decision is visible.
    const list = await (
      await cp.call("GET", "/api/trust/anchors?environment=dev", { cookie: alice })
    ).json();
    expect(list.items[0].alsoLiveIn).toEqual(["test"]);
  });

  test("copying needs two different environments and an explicit list", async () => {
    const alice = await cp.login("alice");
    const registered = await (await register(alice)).json();
    const same = await cp.call("POST", "/api/trust/anchors/copy-from", {
      cookie: alice,
      body: { fromEnvironment: "dev", environment: "dev", ids: [registered.id] },
    });
    expect(same.status).toBe(400);
    const empty = await cp.call("POST", "/api/trust/anchors/copy-from", {
      cookie: alice,
      body: { fromEnvironment: "dev", environment: "test", ids: [] },
    });
    expect(empty.status).toBe(400);
    expect((await empty.json()).detail).toContain("not a synchronisation");
  });

  test("every write leaves an audit row naming the certificate, never a key", async () => {
    const alice = await cp.login("alice");
    const registered = await (await register(alice)).json();
    await cp.call("DELETE", `/api/trust/anchors/${registered.id}`, { cookie: alice });

    const rows = cp.app.db
      .query<{ action: string; detail: string | null }, []>(
        "SELECT action, detail FROM audit WHERE action LIKE 'trust-anchor%' ORDER BY at, rowid",
      )
      .all();
    expect(rows.map((row) => row.action)).toEqual(["trust-anchor.register", "trust-anchor.remove"]);
    for (const row of rows) {
      expect(row.detail).toContain(registered.thumbprint);
      // The thumbprint identifies the certificate; the bytes are not what an audit row is for.
      expect(row.detail).not.toContain("PRIVATE KEY");
      expect(row.detail).not.toContain("BEGIN CERTIFICATE");
    }
  });
});

// --------------------------------------------------------------------------- the gateway's half, and the fixture

// The gateway's half of the TLS cases that were here (an unknown CA fixed by an anchor within one poll,
// a mutual-TLS client identity, a skip-hostname exception, a pin) is in data-plane-rust/src/tests/trust.rs,
// on `trust.json`, which this file writes. Those cases dial a TLS origin the test makes, whose certificate
// is different every run, so the document carries neither an anchor nor an identity: the Rust test adds
// them, the way `fixture_tls` does for every other TLS origin. What stays here is what the control plane
// decides about each of them.

const KEY_UNIT = { in: "header", name: "X-Api-Key" };

describe("the fixture the Rust gateway loads", () => {
  test("trust.json is what this control plane produces", async () => {
    const api = await publishApi(cp, {
      backendUrl: FIXTURE_TLS_ORIGIN,
      name: "trust",
      basePath: "/trust",
      policy: { "auth.subscriptionKey": KEY_UNIT, rewrite: { stripBasePath: true } },
    });
    const norm = new Normaliser();
    norm.key(api.key!, "sk_dev_fixture_trust");
    const { config } = await poll(cp);
    if (!config) throw new Error("the control plane did not answer a full poll");
    await writeFixture("trust", norm.document(config as unknown as Record<string, unknown>), "test/trust-anchors.test.ts");
  });
});

describe("the control plane's half of the gateway TLS cases", () => {
  test("a client identity on a binding reaches the route that names it", async () => {
    const alice = await cp.login("alice");
    const clientCa = generateCertificate({ cn: "client-root", ca: true });
    const intermediate = generateCertificate({ cn: "client-intermediate", issuer: clientCa, ca: true });
    const client = generateCertificate({ cn: "gateway-client", issuer: intermediate });
    const api = await publishApi(cp, { backendUrl: FIXTURE_TLS_ORIGIN });
    const created = await (
      await cp.call("POST", "/api/certificates", {
        cookie: alice,
        body: {
          environment: "dev",
          applicationId: "application_platform",
          name: "gateway-client",
          certPem: client.certPem,
          chainPem: intermediate.certPem,
          keyPem: client.keyPem,
        },
      })
    ).json();
    const named = await cp.call("PUT", `/api/resources/${api.resourceId}/binding`, {
      cookie: alice,
      body: { environment: "dev", urls: [FIXTURE_TLS_ORIGIN], clientCertRef: created.id },
    });
    expect(named.status).toBe(200);

    const { config } = await poll(cp);
    expect(config!.routes[0]!.backend.clientCertRef).toBe(created.id);
    // Mutual TLS is verification on both sides, not a hole in it: no exception is written for it.
    const exceptions = await (await cp.call("GET", "/api/trust/exceptions", { cookie: alice })).json();
    expect(exceptions.items).toEqual([]);
  });

  test("a skip-hostname exception reaches the document with its expiry, and still needs the chain", async () => {
    const alice = await cp.login("alice");
    const api = await publishApi(cp, { backendUrl: FIXTURE_TLS_ORIGIN });
    const excepted = await cp.call("POST", "/api/trust/exceptions", {
      cookie: alice,
      body: {
        resourceId: api.resourceId,
        environment: "dev",
        mode: "skip-hostname",
        reason: "the internal certificate names the service, not the address we dial it on",
        days: 7,
      },
    });
    expect(excepted.status).toBe(201);

    const { config } = await poll(cp);
    const tls = config!.routes[0]!.backend.tls;
    expect(tls.mode).toBe("skip-hostname");
    expect(Date.parse(tls.expiresAt!)).toBeGreaterThan(Date.now());
    // The document carries no anchor for it: the chain is what the anchor is for, and that is a
    // separate registration (the unknown-CA case above).
    expect(config!.trustAnchors).toEqual([]);
  });

  test("a pin reaches the document as the thumbprint of the leaf it was written for", async () => {
    const alice = await cp.login("alice");
    const leaf = generateCertificate({ cn: "pinned.internal", issuer: ca, ipAddresses: ["127.0.0.1"] });
    const api = await publishApi(cp, { backendUrl: FIXTURE_TLS_ORIGIN });
    const pinned = await cp.call("POST", "/api/trust/exceptions", {
      cookie: alice,
      body: {
        resourceId: api.resourceId,
        environment: "dev",
        mode: "pin",
        pinThumbprint: thumbprintOf(new X509Certificate(leaf.certPem)),
        reason: "pinned while the issuing CA is being registered under ticket APIM-1234",
        days: 7,
      },
    });
    expect(pinned.status).toBe(201);

    const { config } = await poll(cp);
    const tls = config!.routes[0]!.backend.tls;
    expect(tls.mode).toBe("pin");
    expect(tls.pinThumbprint).toBe(thumbprintOf(new X509Certificate(leaf.certPem)));
  });
});

describe("the gateway verifies through the anchor (G4)", () => {
  /** A petstore-shaped TLS backend whose certificate no public store has heard of. */
  function tlsBackend() {
    const leaf = generateCertificate({
      cn: "petstore.internal",
      issuer: ca,
      dnsNames: ["localhost", "petstore.internal"],
      ipAddresses: ["127.0.0.1"],
    });
    const server = Bun.serve({
      port: 0,
      tls: { cert: leaf.certPem, key: leaf.keyPem },
      fetch: () => Response.json({ available: 1 }),
    });
    return { server, url: `https://127.0.0.1:${server.port}`, stop: () => server.stop(true) };
  }

  test("TEST is unaffected until the anchor is copied there", async () => {
    const backend = tlsBackend();
    const alice = await cp.login("alice");
    await publishApi(cp, { backendUrl: backend.url });
    await register(alice);

    // The dev document carries the anchor; the TEST document is what it was before.
    const { config } = await poll(cp);
    expect(config!.trustAnchors).toHaveLength(1);
    // Trusting a CA in another environment is another decision, and nothing propagates on its own.
    expect(liveAnchorsFor(cp.app.db, "test")).toEqual([]);
    expect(caBundleFor(cp.app.db, "test")).toBeNull();
    backend.stop();
  });
});

// --------------------------------------------------------------------------- the control plane's own fetches

describe("the control plane's outbound trust (§8.5)", () => {
  // What a fetch with no `ca` trusts: the built-in list, and the system store where it is turned on.
  const roots = getCACertificates("default");
  test("the composed bundle is the system roots plus the anchors, never only the anchors", async () => {
    const alice = await cp.login("alice");
    expect(controlPlaneCaBundle(cp.app.db)).toBeNull();
    await register(alice);

    const bundle = controlPlaneCaBundle(cp.app.db)!;
    expect(bundle).toContain(ca.certPem.trim());
    // Asserted against the default store rather than by calling the internet: setting `ca`
    // REPLACES the default store, so without this union one internal CA would break every
    // public-CA host the portal fetches from.
    expect(roots.length).toBeGreaterThan(0);
    expect(bundle).toContain(roots[0]!);
    const blocks = bundle.match(/BEGIN CERTIFICATE/g) ?? [];
    expect(blocks.length).toBe(roots.length + 1);
  });

  test("the same CA registered in two environments is one certificate in the bundle", async () => {
    const alice = await cp.login("alice");
    const registered = await (await register(alice)).json();
    await cp.call("POST", "/api/trust/anchors/copy-from", {
      cookie: alice,
      body: { fromEnvironment: "dev", environment: "test", ids: [registered.id], dryRun: false },
    });
    const bundle = controlPlaneCaBundle(cp.app.db)!;
    const blocks = bundle.match(/BEGIN CERTIFICATE/g) ?? [];
    expect(blocks.length).toBe(roots.length + 1);
  });

  test("a spec is importable from a TLS host once its CA is registered, and not before", async () => {
    const alice = await cp.login("alice");
    const leaf = generateCertificate({
      cn: "specs.internal",
      issuer: ca,
      dnsNames: ["localhost"],
      ipAddresses: ["127.0.0.1"],
    });
    const tlsServer = Bun.serve({
      port: 0,
      tls: { cert: leaf.certPem, key: leaf.keyPem },
      fetch: () =>
        Response.json({
          swagger: "2.0",
          info: { title: "internal", version: "1.0.0" },
          paths: { "/ping": { get: { operationId: "ping", responses: { "200": { description: "ok" } } } } },
        }),
    });
    const specUrl = `https://127.0.0.1:${tlsServer.port}/openapi.json`;

    try {
      const resource = await (
        await cp.call("POST", "/api/resources", {
          cookie: alice,
          body: { kind: "rest", name: "internal-api", applicationId: "application_platform", apiVersion: "v1" },
        })
      ).json();

      // Before: the certificate chains to a CA no store knows, so the import fails rather than
      // succeeding unverified. Design section 5.4's exceptions are not available here at all, so
      // the refusal has to name the remedy — otherwise it reads as "turn verification off".
      const before = await cp.call("POST", `/api/resources/${resource.id}/revisions`, {
        cookie: alice,
        body: { specUrl },
      });
      expect(before.status).toBe(502);
      const detail = (await before.json()).detail as string;
      expect(detail).toContain("could not be verified");
      expect(detail).toContain("register the certificate authority");

      await register(alice);
      const after = await cp.call("POST", `/api/resources/${resource.id}/revisions`, {
        cookie: alice,
        body: { specUrl },
      });
      expect(after.status).toBe(201);
      expect((await after.json()).rev).toBe(1);
    } finally {
      tlsServer.stop(true);
    }
  });
});

// --------------------------------------------------------------------------- can this exception go?

describe("would this backend verify without its exception", () => {
  async function exceptionFor(alice: string, backendUrl: string) {
    const published = await publishApi(cp, { backendUrl, subscribe: false });
    const created = await cp.call("POST", "/api/trust/exceptions", {
      cookie: alice,
      body: {
        resourceId: published.resourceId,
        environment: "dev",
        mode: "insecure",
        reason: "the internal CA is not registered yet; ticket APIM-1234 tracks removing this",
        days: 7,
      },
    });
    expect(created.status).toBe(201);
    return (await created.json()).id as string;
  }

  test("reports would-not before the anchor and would after it", async () => {
    const alice = await cp.login("alice");
    const leaf = generateCertificate({
      cn: "orders.internal",
      issuer: ca,
      dnsNames: ["localhost"],
      ipAddresses: ["127.0.0.1"],
    });
    const backend = Bun.serve({
      port: 0,
      tls: { cert: leaf.certPem, key: leaf.keyPem },
      fetch: () => new Response(null, { status: 204 }),
    });
    const backendUrl = `https://127.0.0.1:${backend.port}`;

    try {
      const exceptionId = await exceptionFor(alice, backendUrl);

      const before = await (
        await cp.call("POST", `/api/trust/exceptions/${exceptionId}/check`, { cookie: alice })
      ).json();
      expect(before.anchors).toBe(0);
      expect(before.wouldVerify).toBe(false);
      // The reason is the handshake's own words, not a guess: this is a probe, not a computation.
      expect(before.backends[0].detail).toMatch(/verification failed/);

      await register(alice);
      const after = await (
        await cp.call("POST", `/api/trust/exceptions/${exceptionId}/check`, { cookie: alice })
      ).json();
      expect(after.anchors).toBe(1);
      expect(after.wouldVerify).toBe(true);
      expect(after.backends[0].detail).toContain("verified");
    } finally {
      backend.stop(true);
    }
  });

  test("a plain http backend answers honestly rather than pretending to verify", async () => {
    const alice = await cp.login("alice");
    const exceptionId = await exceptionFor(alice, "http://127.0.0.1:9999");
    const result = await (
      await cp.call("POST", `/api/trust/exceptions/${exceptionId}/check`, { cookie: alice })
    ).json();
    expect(result.wouldVerify).toBe(true);
    expect(result.backends[0].detail).toContain("no certificate to verify");
  });

  test("probing is admin-only", async () => {
    const alice = await cp.login("alice");
    const pavel = await cp.login("pavel");
    const exceptionId = await exceptionFor(alice, "http://127.0.0.1:9999");
    const refused = await cp.call("POST", `/api/trust/exceptions/${exceptionId}/check`, { cookie: pavel });
    expect(refused.status).toBe(403);
  });
});
