import { describe, expect, test } from "bun:test";
import { generateCertificate } from "./x509.ts";
import {
  boundedFetch,
  checkEgressAt,
  pinnedRequest,
} from "../control-plane/src/egress.ts";
import type { Integrations } from "../control-plane/src/egress.ts";

/**
 * Connection-time egress (`openspec/specs/egress-governance`, review 2026-12-11 §R5).
 *
 * Before this, the check resolved the name, looked at every answer, and then the transport resolved
 * it again and connected to whatever came back second. These tests pin the three things that close
 * that: the address judged is the address dialled, the name survives as Host and as the certificate
 * name, and a name that does not resolve is refused rather than admitted.
 */

const integrations = (denyCidrs: string[]) => ({ denyCidrs }) as Integrations;

describe("pinnedRequest", () => {
  test("an https name is dialled by its checked address, with the name kept for Host and SNI", () => {
    const pin = pinnedRequest("https://backend.example.test:8443/v1/pets?x=1", "203.0.113.7");
    expect(pin.url).toBe("https://203.0.113.7:8443/v1/pets?x=1");
    expect(pin.host).toBe("backend.example.test:8443");
    expect(pin.serverName).toBe("backend.example.test");
  });

  test("an http name has no server name, because there is no certificate to verify", () => {
    const pin = pinnedRequest("http://backend.example.test/", "203.0.113.7");
    expect(pin.url).toBe("http://203.0.113.7/");
    expect(pin.host).toBe("backend.example.test");
    expect(pin.serverName).toBeNull();
  });

  test("an IPv6 address is bracketed, because URL silently keeps the old host without brackets", () => {
    const pin = pinnedRequest("http://backend.example.test:9000/", "2606:4700::1111");
    expect(pin.url).toBe("http://[2606:4700::1111]:9000/");
    expect(new URL(pin.url).hostname).toBe("[2606:4700::1111]");
  });

  test("an IPv4 literal is its own address and is not rewritten", () => {
    const pin = pinnedRequest("http://127.0.0.1:9000/x", "127.0.0.1");
    expect(pin.url).toBe("http://127.0.0.1:9000/x");
    expect(pin.host).toBe("127.0.0.1:9000");
  });
});

describe("checkEgressAt", () => {
  test("a name that resolves into a denied range is refused, and no address is handed out", async () => {
    const check = await checkEgressAt("http://localhost:9000/", "backend", {
      integrations: integrations(["127.0.0.0/8"]),
    });
    expect(check.errors.join(" ")).toContain("denied range");
    expect(check.address).toBeNull();
  });

  test("a name that does not resolve is refused, not admitted for a later lookup to decide", async () => {
    const check = await checkEgressAt("https://no-such-host.invalid/", "backend", {
      integrations: integrations([]),
    });
    expect(check.errors.join(" ")).toContain("does not resolve");
    expect(check.address).toBeNull();
  });

  test("an IPv4 literal is checked and returned as its own address", async () => {
    const check = await checkEgressAt("http://10.1.2.3/", "backend", {
      integrations: integrations(["169.254.0.0/16"]),
    });
    expect(check.errors).toEqual([]);
    expect(check.address).toBe("10.1.2.3");
  });
});

describe("boundedFetch connects to the checked address", () => {
  test("the request goes to the pinned address, with the name in Host, and nothing else is sent", async () => {
    const seen: Array<{ url: string; headers: Headers; tls: unknown }> = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      seen.push({
        url: String(input),
        headers: new Headers(init?.headers),
        tls: (init as { tls?: unknown } | undefined)?.tls,
      });
      return new Response("ok", { status: 200 });
    }) as typeof fetch;

    // The IPv4 literal stands in for a name: it is judged and pinned to itself, so the rewrite path
    // is exercised with a host that needs no DNS in the sandbox.
    const response = await boundedFetch("https://10.1.2.3:8443/spec.json", {
      egress: { where: "spec", scope: { integrations: integrations([]) } },
      fetchImpl,
      timeoutMs: 5000,
      subject: "the spec URL",
      unreachable: (err) => err,
    });
    expect(response.status).toBe(200);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe("https://10.1.2.3:8443/spec.json");
    expect(seen[0]!.headers.get("host")).toBe("10.1.2.3:8443");
  });

  test("a denied name is refused before the fetch is called", async () => {
    let called = false;
    const fetchImpl = (async () => {
      called = true;
      return new Response("unreachable");
    }) as unknown as typeof fetch;
    await expect(
      boundedFetch("http://localhost:9000/", {
        egress: { where: "spec", scope: { integrations: integrations(["127.0.0.0/8"]) } },
        fetchImpl,
        timeoutMs: 5000,
        subject: "the spec URL",
        unreachable: (err) => err,
      }),
    ).rejects.toThrow("denied range");
    expect(called).toBe(false);
  });
});

describe("the pinned request is what Bun verifies and serves", () => {
  test("an https connection to an address, verified against the name, reaches the named virtual host", async () => {
    // A certificate for a name no resolver knows, served on loopback. The connection is made to the
    // address (what the check judged); the certificate is verified against the name, and the Host
    // header says which backend answered. This is the mechanism boundedFetch relies on.
    const ca = generateCertificate({ cn: "egress-pin-test-ca", ca: true });
    const leaf = generateCertificate({
      cn: "pinned.internal",
      issuer: ca,
      dnsNames: ["pinned.internal"],
    });
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      tls: { cert: leaf.certPem, key: leaf.keyPem },
      fetch: (req) => new Response(`host=${req.headers.get("host")}`),
    });
    try {
      const pin = pinnedRequest(`https://pinned.internal:${server.port}/`, "127.0.0.1");
      const res = await fetch(pin.url, {
        headers: { host: pin.host },
        tls: { ca: ca.certPem, serverName: pin.serverName! },
      } as RequestInit);
      expect(await res.text()).toBe(`host=pinned.internal:${server.port}`);
    } finally {
      server.stop(true);
    }
  });
});
