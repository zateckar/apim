import { describe, expect, test } from "bun:test";
import { canonicalJson, digestOf } from "../shared/canonical.ts";
import { hashSubscriptionKey } from "../shared/keys.ts";
import { canonicalIp, effectiveClientIp, ipInCidr } from "../shared/net.ts";
import {
  DEFAULT_TIMEOUT_MS,
  FRAMING_HEADERS,
  isGloballyAttachable,
  lintDocument,
  lintPattern,
  MAX_TIMEOUT_MS,
  operationUnitKey,
  UNIT_CATALOGUE,
  validateDocument,
  validateUnit,
} from "../shared/policy.ts";
import {
  joinBackend,
  hostKey,
  normalizeBasePath,
  normalizeHost,
  pathMatchesBase,
  stripBasePath,
} from "../shared/routing.ts";
import { render, templateErrorsDeep } from "../shared/template.ts";
import { RateLimiter } from "../data-plane/src/ratelimit.ts";
import { normalizeSpec, toOpenApi31, assertSelfContained } from "../control-plane/src/normalize.ts";
import { MINI_SPEC } from "./helpers.ts";
import { pollBody } from "../control-plane/src/api/gateway.ts";
import type { PollResponse } from "../shared/telemetry.ts";

describe("canonical JSON and digests", () => {
  test("key order does not change the digest", () => {
    expect(digestOf({ a: 1, b: { c: 2, d: 3 } })).toBe(digestOf({ b: { d: 3, c: 2 }, a: 1 }));
  });

  test("undefined is dropped, arrays keep their order", () => {
    expect(canonicalJson({ b: undefined, a: [3, 1, 2] })).toBe('{"a":[3,1,2]}');
  });

  test("a different value is a different digest", () => {
    expect(digestOf({ a: 1 })).not.toBe(digestOf({ a: 2 }));
  });

  test("the poll answer reuses the document's text and is still canonical, byte for byte", () => {
    const config = { routes: [{ b: 1, a: [2, { z: 1, y: undefined }] }], digest: "sha256:x" };
    const full = {
      wireVersion: 7,
      unchanged: false,
      digest: "sha256:x",
      acceptedWindows: [{ start: 1, id: "w" }],
      config,
      quotaAggregates: undefined,
    } as unknown as PollResponse;
    expect(pollBody(full)).toBe(canonicalJson(full));
    // The second answer for the same document comes from the cache and must not differ.
    expect(pollBody(full)).toBe(canonicalJson(full));
    const idle = { wireVersion: 7, unchanged: true, digest: "sha256:x", acceptedWindows: [] } as unknown as PollResponse;
    expect(pollBody(idle)).toBe(canonicalJson(idle));
  });
});

describe("policy validator", () => {
  test("each unit's default value validates", () => {
    expect(validateUnit("auth.subscriptionKey", { in: "header", name: "X-Api-Key" })).toEqual([]);
    expect(validateUnit("rewrite", { stripBasePath: true })).toEqual([]);
    expect(validateUnit("timeoutMs", 5000)).toEqual([]);
    expect(
      validateUnit("rateLimit", {
        calls: 5,
        periodSec: 60,
        per: "instance",
        by: "subscription",
        scope: "route",
      }),
    ).toEqual([]);
  });

  /*
   * Both numbers are contractual rather than incidental. The default is the timeout the APIM this
   * platform replaces enforced, so a migrated API that does not restate it keeps behaving as it
   * did; the ceiling is the room legacy backends were given above it.
   */
  test("the timeout bounds are the migrated ones: 120s by default, 240s at most", () => {
    expect(DEFAULT_TIMEOUT_MS).toBe(120_000);
    expect(MAX_TIMEOUT_MS).toBe(240_000);
    expect(validateUnit("timeoutMs", MAX_TIMEOUT_MS)).toEqual([]);
    expect(validateUnit("timeoutMs", MAX_TIMEOUT_MS + 1)).toEqual([
      "timeoutMs: expected an integer between 1 and 240000",
    ]);
    expect(validateUnit("timeoutMs", 0)).toHaveLength(1);
  });

  test("the lint states the default's own arithmetic, which is what most routes run on", () => {
    // 200 calls a second × 120 s. Four times what the old 30 s default parked, which is the reason
    // the comment on the constant tells anyone raising a timeout to attach a concurrency ceiling.
    expect(lintDocument({})[0]).toContain("24000 requests held at once");
  });

  test("an unknown unit key is rejected: the vocabulary is closed", () => {
    expect(validateUnit("sendRequest", {})[0]).toContain("unknown policy unit");
  });

  test("an unknown field inside a unit is rejected", () => {
    const errors = validateUnit("rateLimit", {
      calls: 5,
      periodSec: 60,
      per: "instance",
      by: "subscription",
      scope: "route",
      burst: 10,
    });
    expect(errors.join()).toContain('unknown field "burst"');
  });

  test("calls must be at least 1", () => {
    expect(
      validateUnit("rateLimit", {
        calls: 0,
        periodSec: 60,
        per: "instance",
        by: "subscription",
        scope: "route",
      }).join(),
    ).toContain("rateLimit.calls");
  });

  test("requireHeader takes exactly one of present, equals, pattern or credentialRef", () => {
    const two = validateUnit("preconditions", [
      { requireHeader: { name: "X-A", present: true, equals: "b" }, deny: { status: 403, reason: "no" } },
    ]);
    expect(two.join()).toContain("expected exactly one of present, equals, pattern, credentialRef");

    const none = validateUnit("preconditions", [
      { requireHeader: { name: "X-A" }, deny: { status: 403, reason: "no" } },
    ]);
    expect(none.join()).toContain("expected exactly one of present, equals, pattern, credentialRef");
  });

  test("deny.status must be a 4xx or 5xx", () => {
    expect(
      validateUnit("preconditions", [
        { requireHeader: { name: "X-A", present: true }, deny: { status: 200, reason: "no" } },
      ]).join(),
    ).toContain("between 400 and 599");
  });

  test("an unknown template variable fails at write time, it does not render empty", () => {
    const errors = validateUnit("headers.request", { set: { "X-Who": "${caller.department}" } });
    expect(errors.join()).toContain("unknown template variable");
    expect(validateUnit("headers.request", { set: { "X-Who": "${subscription.name}" } })).toEqual([]);
    // v3 opened the `jwt.claim.` family (design section 5.6): the prefix is known, its tail is data.
    expect(validateUnit("headers.request", { set: { "X-Who": "${jwt.claim.sub}" } })).toEqual([]);
    // Still closed, though — a prefix with nothing after it names no claim.
    expect(validateUnit("headers.request", { set: { "X-Who": "${jwt.claim.}" } }).join()).toContain(
      "unknown template variable",
    );
  });

  test("rateLimit without auth.subscriptionKey is a cross-unit failure", () => {
    const rateLimit = {
      calls: 5,
      periodSec: 60,
      per: "instance",
      by: "subscription",
      scope: "route",
    };
    expect(validateDocument({ rateLimit }).join()).toContain(
      "only auth.subscriptionKey resolves to one",
    );
    expect(
      validateDocument({ rateLimit, "auth.subscriptionKey": { in: "header", name: "X-Api-Key" } }),
    ).toEqual([]);
  });
});

/*
 * api-policy-controls, "Produce to Kafka through the Confluent REST Proxy". The unit's whole value
 * is a cluster id, so the tests are about what may sit beside it and where it may be attached.
 */
describe("kafkaProduce", () => {
  test("a cluster id is the whole value", () => {
    expect(validateUnit("kafkaProduce", { clusterId: "lkc-abc_1.2" })).toEqual([]);
    expect(validateUnit("kafkaProduce", { clusterId: "x".repeat(255) })).toEqual([]);
    expect(validateDocument({ kafkaProduce: { clusterId: "c1" } }, { kind: "rest" })).toEqual([]);
  });

  test("a missing, empty, over-long or oddly spelled cluster id is refused", () => {
    for (const value of [{}, { clusterId: "" }, { clusterId: "x".repeat(256) }, { clusterId: "a/b" }, { clusterId: 7 }]) {
      expect(validateUnit("kafkaProduce", value).join()).toContain("kafkaProduce.clusterId");
    }
    expect(validateUnit("kafkaProduce", "c1")).toEqual(["kafkaProduce: expected an object"]);
  });

  test("an unknown field is refused, like in every unit", () => {
    expect(validateUnit("kafkaProduce", { clusterId: "c1", topic: "orders" }).join()).toContain(
      'unknown field "topic"',
    );
  });

  test("rewrite or transform beside it is refused, saying it owns the path and body", () => {
    const withRewrite = validateDocument(
      { kafkaProduce: { clusterId: "c1" }, rewrite: { stripBasePath: true } },
      { kind: "rest" },
    );
    expect(withRewrite).toHaveLength(1);
    expect(withRewrite[0]).toContain("kafkaProduce and rewrite cannot both be attached");
    expect(withRewrite[0]).toContain("owns the upstream path and body");

    const withTransform = validateDocument({
      kafkaProduce: { clusterId: "c1" },
      transform: { request: "none", response: "none" },
    });
    expect(withTransform.join()).toContain("kafkaProduce and transform cannot both be attached");

    // Switched off is not attached: the cross-unit rules read what the gateway will be given.
    expect(
      validateDocument(
        { kafkaProduce: { clusterId: "c1" }, rewrite: { stripBasePath: true }, disabled: ["rewrite"] },
        { kind: "rest" },
      ),
    ).toEqual([]);
  });

  test("rest only, per-API only, and never per operation", () => {
    expect(validateDocument({ kafkaProduce: { clusterId: "c1" } }, { kind: "soap" }).join()).toContain(
      'kafkaProduce: only valid on a rest API (this one is "soap")',
    );
    expect(isGloballyAttachable("kafkaProduce")).toBe(false);
    const entry = UNIT_CATALOGUE.find((unit) => unit.key === "kafkaProduce")!;
    expect(entry).toMatchObject({ group: "backend", appliesToKinds: ["rest"], global: false });
    expect(validateUnit(operationUnitKey("produce", "kafkaProduce"), { clusterId: "c1" })[0]).toContain(
      "may be overridden per operation",
    );
  });
});

describe("pattern linter (deviation D8: no RE2 in Bun)", () => {
  test("a plain pattern is accepted", () => {
    expect(lintPattern("^[0-9a-f]{2}-[0-9a-f]{32}$")).toEqual([]);
  });

  test("nested quantifiers are rejected", () => {
    expect(lintPattern("(a+)+$").join()).toContain("catastrophic backtracking");
    expect(lintPattern("(a|aa)*b").join()).toContain("catastrophic backtracking");
  });

  test("backreferences and lookaround are rejected", () => {
    expect(lintPattern("(a)\\1").join()).toContain("backreferences");
    expect(lintPattern("(?=abc)x").join()).toContain("lookahead");
  });

  test("huge repetition bounds and invalid regexes are rejected", () => {
    expect(lintPattern("a{5000}").join()).toContain("above 1000");
    // `a{2,` is a *valid* JS regex (Annex B treats the brace as a literal), so the fixture for
    // "does not compile" has to be an unterminated group.
    expect(lintPattern("(unclosed").join()).toContain("not a valid regular expression");
  });

  test("over-long patterns are rejected", () => {
    expect(lintPattern("a".repeat(201)).join()).toContain("longer than 200");
  });
});

describe("templates", () => {
  test("render substitutes from the closed set", () => {
    expect(render("hi ${subscription.name} at ${environment}", {
      "subscription.name": "orders-app -> petstore",
      environment: "dev",
    })).toBe("hi orders-app -> petstore at dev");
  });

  test("deep validation reports the path of the offending string", () => {
    expect(templateErrorsDeep({ a: { b: ["${nope}"] } }, "body").join()).toContain("body.a.b[0]");
  });
});

describe("routing rules", () => {
  test("base paths are normalized", () => {
    expect(normalizeBasePath("/petstore/").basePath).toBe("/petstore");
    expect(normalizeBasePath("petstore").errors.join()).toContain('must start with "/"');
    expect(normalizeBasePath("/a b").errors.join()).toContain("whitespace");
    expect(normalizeBasePath("/healthz").errors.join()).toContain("reserved");
    expect(normalizeBasePath("/").basePath).toBe("/");
  });

  test("hosts are normalized and default to the wildcard", () => {
    expect(normalizeHost(undefined).host).toBe("*");
    expect(normalizeHost("API.Example.COM").host).toBe("api.example.com");
    expect(hostKey("api.example.com:8081")).toBe("api.example.com");
    expect(hostKey("[::1]:8081")).toBe("[::1]");
  });

  test("a base path matches only at a segment boundary", () => {
    expect(pathMatchesBase("/petstore", "/petstore")).toBe(true);
    expect(pathMatchesBase("/petstore/pet/1", "/petstore")).toBe(true);
    expect(pathMatchesBase("/petstoreXYZ", "/petstore")).toBe(false);
    expect(pathMatchesBase("/anything", "/")).toBe(true);
  });

  test("stripping the base path always leaves an absolute path", () => {
    expect(stripBasePath("/petstore/pet/1", "/petstore")).toBe("/pet/1");
    expect(stripBasePath("/petstore", "/petstore")).toBe("/");
    expect(stripBasePath("/pet/1", "/")).toBe("/pet/1");
  });

  test("the backend's own path segment survives the join", () => {
    expect(joinBackend("https://petstore.swagger.io/v2", "/pet/1", "?x=1")).toBe(
      "https://petstore.swagger.io/v2/pet/1?x=1",
    );
    expect(joinBackend("https://host/v2/", "/pet", "")).toBe("https://host/v2/pet");
    expect(joinBackend("http://host:8080", "/", "")).toBe("http://host:8080/");
  });
});

describe("rate limiter", () => {
  test("the calls+1-th request in a window is rejected", () => {
    const limiter = new RateLimiter();
    const now = 1_000_000_000_000;
    expect(limiter.check("k", 3, 60, now).allowed).toBe(true);
    expect(limiter.check("k", 3, 60, now).allowed).toBe(true);
    const third = limiter.check("k", 3, 60, now);
    expect(third.allowed).toBe(true);
    expect(third.remaining).toBe(0);
    const fourth = limiter.check("k", 3, 60, now);
    expect(fourth.allowed).toBe(false);
    expect(fourth.remaining).toBe(0);
    expect(fourth.retryAfter).toBeGreaterThan(0);
  });

  test("windows are fixed and aligned to the UTC epoch", () => {
    const limiter = new RateLimiter();
    const period = 60;
    const inWindow = 1_000_000_020_000;
    const verdict = limiter.check("k", 1, period, inWindow);
    expect(verdict.reset * 1000).toBe(Math.floor(inWindow / 60_000) * 60_000 + 60_000);
    expect(limiter.check("k", 1, period, inWindow).allowed).toBe(false);
    // next window: allowed again
    expect(limiter.check("k", 1, period, inWindow + 60_000).allowed).toBe(true);
  });

  test("keys are independent", () => {
    const limiter = new RateLimiter();
    const now = 1_000_000_000_000;
    limiter.check("a", 1, 60, now);
    expect(limiter.check("b", 1, 60, now).allowed).toBe(true);
  });
});

describe("spec normalization", () => {
  test("Swagger 2.0 yields operations and a server URL", () => {
    const { model, format } = normalizeSpec(JSON.stringify(MINI_SPEC));
    expect(format).toBe("swagger-2.0");
    expect(model.servers).toContain("https://example.test/v2");
    expect(model.operations.map((o) => `${o.method} ${o.path}`).sort()).toEqual([
      "GET /a",
      "GET /b",
      "GET /c",
      "GET /pet",
      "GET /pet/{petId}",
      "GET /store/inventory",
      "GET /x",
      "POST /pet",
    ]);
  });

  test("OpenAPI 3.1 normalizes into the same shape", () => {
    const { model, format } = normalizeSpec(
      JSON.stringify({
        openapi: "3.1.0",
        info: { title: "mini", version: "1.0.0" },
        servers: [{ url: "https://example.test/v2" }],
        paths: { "/store/inventory": { get: { operationId: "getInventory", responses: {} } } },
      }),
    );
    expect(format).toBe("openapi-3.1");
    expect(model.servers).toEqual(["https://example.test/v2"]);
    expect(model.operations[0]!.operationId).toBe("getInventory");
  });

  test("a reformatted document has the same version digest", () => {
    const a = normalizeSpec(JSON.stringify(MINI_SPEC));
    // Key order differs and the indentation differs; the normalized model must not notice.
    const { paths, info, ...rest } = MINI_SPEC;
    const reordered = { paths, info, ...rest };
    const b = normalizeSpec(JSON.stringify(reordered, null, 4));
    expect(digestOf(a.model)).toBe(digestOf(b.model));
  });

  test("export regenerates a document that normalizes to the same model", () => {
    const first = normalizeSpec(JSON.stringify(MINI_SPEC));
    const exported = toOpenApi31(first.model);
    const second = normalizeSpec(JSON.stringify(exported));
    expect(second.model.operations).toEqual(first.model.operations);
    expect(second.format).toBe("openapi-3.1");
  });

  test("a remote $ref is rejected: uploaded specs must be self-contained", () => {
    expect(() =>
      assertSelfContained({ paths: { "/a": { $ref: "https://evil.example/schema.json" } } }),
    ).toThrow(/self-contained/);
    expect(() =>
      assertSelfContained({
        definitions: { A: { type: "string" } },
        paths: { "/a": { $ref: "#/definitions/A" } },
      }),
    ).not.toThrow();
  });

  test("a $ref that resolves to nothing is rejected too, naming the pointer", () => {
    // Self-contained means resolved, not merely local. A pointer at nothing compiles into no
    // validator, so the operations that use it would publish reading `blocking` and checking
    // nothing — the failure this refusal exists to make loud.
    expect(() =>
      assertSelfContained({
        definitions: { A: { type: "string" } },
        paths: { "/a": { $ref: "#/definitions/Missing" } },
      }),
    ).toThrow(/#\/definitions\/Missing.*does not resolve/s);

    // The whole document is the resolution root, not just `components` — a `$ref` into `paths`,
    // or into an array member, is legal OpenAPI.
    expect(() =>
      assertSelfContained({
        components: { schemas: { Pet: { allOf: [{ type: "object" }] } } },
        paths: { "/a": { $ref: "#/components/schemas/Pet/allOf/0" } },
      }),
    ).not.toThrow();
    expect(() =>
      assertSelfContained({
        components: { schemas: { Pet: { allOf: [{ type: "object" }] } } },
        paths: { "/a": { $ref: "#/components/schemas/Pet/allOf/7" } },
      }),
    ).toThrow(/does not resolve/);
  });

  test("a spec whose $ref points at nothing is refused at import, not published unvalidated", () => {
    const broken = {
      openapi: "3.0.0",
      info: { title: "Broken", version: "1.0.0" },
      paths: {
        "/pets": {
          post: {
            operationId: "addPet",
            requestBody: {
              content: { "application/json": { schema: { $ref: "#/components/schemas/Pet" } } },
            },
            responses: { "200": { description: "ok" } },
          },
        },
      },
      components: { schemas: {} },
    };
    expect(() => normalizeSpec(JSON.stringify(broken))).toThrow(/does not resolve/);
  });

  test("a document with no operations is rejected", () => {
    expect(() => normalizeSpec(JSON.stringify({ swagger: "2.0", info: {}, paths: {} }))).toThrow(
      /no operations/,
    );
  });

  test("YAML is refused with an explanation rather than mis-parsed", () => {
    expect(() => normalizeSpec("swagger: '2.0'\ninfo:\n  title: x")).toThrow(/YAML/);
  });
});

// The write-time half of the gateway-parity rules (openspec api-policy-controls, "Only end-to-end headers
// are named by a policy", "A passthrough combination the gateway cannot serve is refused"). Each refusal
// here has a twin in data-plane-rust, so a publish that passes this check is one the Rust gateway serves.
describe("write-time refusals shared with the Rust gateway", () => {
  test("a header rule may not name the hop's own framing or encoding, in any unit that names one", () => {
    for (const name of FRAMING_HEADERS) {
      const rule = validateDocument({ "headers.request": { set: { [name]: "x" } } }, { kind: "rest" });
      expect(rule.join()).toContain(`"${name}" is a framing or encoding header`);
    }
    expect(validateDocument({ "headers.request": { remove: ["Connection"] } }, { kind: "rest" }).join()).toContain(
      "headers.request.remove[0]: is a framing or encoding header",
    );
    expect(validateDocument({ "headers.response": { append: { "Content-Length": "1" } } }).join()).toContain(
      '"Content-Length" is a framing or encoding header',
    );
    expect(
      validateDocument({
        "headers.request": { skip: { "Transfer-Encoding": "chunked" } },
        "headers.response": { remove: ["Upgrade"] },
      }).length,
    ).toBe(2);
  });

  test("the other units that name a header refuse the same names", () => {
    expect(
      validateUnit("preconditions", [
        { requireQuery: "k", deny: { status: 403, reason: "no", headers: { Host: "x" } } },
      ]).join(),
    ).toContain('"Host" is a framing or encoding header');
    expect(validateUnit("auth.jwt", { issuerRef: "i", audience: ["a"], headerName: "Connection" }).join()).toContain(
      "auth.jwt.headerName: is a framing or encoding header",
    );
    expect(
      validateUnit("backendAuth", { type: "api-key", credentialRef: "k", in: "header", name: "Host" }).join(),
    ).toContain('backendAuth.name: "Host" is a framing or encoding header');
    expect(
      validateUnit("backendAuth", {
        type: "hmac-sa-key-lite",
        schemeRef: "s",
        dateHeader: "Upgrade",
        serviceShortcut: "x",
      }).join(),
    ).toContain("backendAuth.dateHeader: is a framing or encoding header");
    expect(validateUnit("auth.subscriptionKey", { in: "header", name: "Upgrade" }).join()).toContain(
      '"Upgrade" is a framing or encoding header',
    );
  });

  test("content-type and x-request-id stay writable, because Bun forwards and reads both", () => {
    expect(
      validateDocument(
        { "headers.request": { set: { "Content-Type": "text/xml", "X-Request-Id": "fixed" } } },
        { kind: "soap" },
      ),
    ).toEqual([]);
    expect(validateUnit("auth.jwt", { issuerRef: "i", audience: ["a"], headerName: "X-Token" })).toEqual([]);
  });

  test("a no-op transform is accepted on every kind, and soap-to-json only on a SOAP route", () => {
    for (const kind of ["rest", "soap", "mcp", "a2a"]) {
      for (const value of [{}, { response: "none" }, { request: "none", response: "none" }]) {
        expect(validateDocument({ transform: value }, { kind })).toEqual([]);
      }
    }
    expect(validateDocument({ transform: { response: "soap-to-json" } }, { kind: "rest" }).join()).toContain(
      "soap-to-json is only valid on a soap API",
    );
  });

  test("a websocket upgrade is refused on every kind but REST", () => {
    for (const kind of ["soap", "mcp", "a2a"]) {
      expect(validateDocument({ passthrough: { websocket: true } }, { kind }).join()).toContain(
        "passthrough.websocket: only a rest API can be upgraded",
      );
    }
    expect(validateDocument({ passthrough: { websocket: true } }, { kind: "rest" })).toEqual([]);
  });

  test("sse streams a SOAP answer, and nothing streams with a cache, route-level or per operation", () => {
    expect(validateDocument({ passthrough: { sse: true }, validate: { response: "disabled" } }, { kind: "soap" })).toEqual(
      [],
    );
    expect(
      validateDocument(
        { passthrough: { sse: true }, [operationUnitKey("read", "cache")]: { ttlSec: 30 } },
        { kind: "rest" },
      ).join(),
    ).toContain("passthrough.sse: cache cannot be attached");
    expect(
      validateDocument(
        { passthrough: { websocket: true }, [operationUnitKey("read", "cache")]: { ttlSec: 30 } },
        { kind: "rest" },
      ).join(),
    ).toContain("passthrough.websocket: cache cannot be attached");
  });

  test("operation validate keeps the keys the gateways read nowhere, and refuses nothing for them", () => {
    expect(
      validateUnit(operationUnitKey("read", "validate"), {
        maxConcurrent: 4,
        onSaturated: "skip",
        logEvents: { includeBodyExcerptBytes: 0 },
      }),
    ).toEqual([]);
  });
});

describe("key hashing and CIDRs", () => {
  test("the key hash is stable and prefixed", () => {
    expect(hashSubscriptionKey("sk_dev_abc")).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(hashSubscriptionKey("sk_dev_abc")).toBe(hashSubscriptionKey("sk_dev_abc"));
    expect(hashSubscriptionKey("sk_dev_abd")).not.toBe(hashSubscriptionKey("sk_dev_abc"));
  });

  test("CIDR matching covers the ranges the egress deny list uses", () => {
    expect(ipInCidr("169.254.169.254", "169.254.0.0/16")).toBe(true);
    expect(ipInCidr("10.1.2.3", "10.0.0.0/8")).toBe(true);
    expect(ipInCidr("172.32.0.1", "172.16.0.0/12")).toBe(false);
    expect(ipInCidr("8.8.8.8", "10.0.0.0/8")).toBe(false);
    expect(ipInCidr("::1", "10.0.0.0/8")).toBe(false);
  });

  /**
   * A dual-stack listener reports every IPv4 peer as `::ffff:a.b.c.d`. Before this, that form
   * matched no CIDR at all, so `TRUSTED_PROXY_CIDRS` silently did nothing behind a proxy and the
   * deny list silently missed a resolved RFC1918 address spelled that way.
   */
  test("an IPv4-mapped IPv6 address is the IPv4 address it maps", () => {
    expect(canonicalIp("::ffff:10.89.1.1")).toBe("10.89.1.1");
    expect(canonicalIp("::FFFF:10.89.1.1")).toBe("10.89.1.1");
    // Left alone: a real IPv6 client, and a mapped form whose octets are not an address.
    expect(canonicalIp("2001:db8::1")).toBe("2001:db8::1");
    expect(canonicalIp("::ffff:999.1.1.1")).toBe("::ffff:999.1.1.1");
    expect(canonicalIp("203.0.113.9")).toBe("203.0.113.9");

    expect(ipInCidr("::ffff:10.89.1.1", "10.89.1.0/24")).toBe(true);
    expect(ipInCidr("::ffff:10.1.2.3", "10.0.0.0/8")).toBe(true);
    expect(ipInCidr("::ffff:8.8.8.8", "10.0.0.0/8")).toBe(false);
    // Still not a match, because it is not an IPv4 address wearing a prefix.
    expect(ipInCidr("2001:db8::1", "10.0.0.0/8")).toBe(false);
  });

  describe("the effective client IP behind a proxy", () => {
    const cidrs = ["10.89.1.0/24", "127.0.0.1/32"];

    test("a mapped peer is still a trusted proxy, so the forwarded chain is read", () => {
      expect(effectiveClientIp("203.0.113.9", "::ffff:10.89.1.1", cidrs)).toBe("203.0.113.9");
      expect(effectiveClientIp("203.0.113.9", "10.89.1.1", cidrs)).toBe("203.0.113.9");
    });

    test("an untrusted peer is returned canonicalised, header or no header", () => {
      expect(effectiveClientIp("203.0.113.9", "::ffff:8.8.8.8", cidrs)).toBe("8.8.8.8");
      expect(effectiveClientIp(null, "::ffff:8.8.8.8", cidrs)).toBe("8.8.8.8");
      // No boundary configured: the header is never evidence, and the peer is still canonical.
      expect(effectiveClientIp("203.0.113.9", "::ffff:8.8.8.8", [])).toBe("8.8.8.8");
    });

    test("the chain is read from the right, skipping trusted hops in either spelling", () => {
      expect(effectiveClientIp("203.0.113.9, ::ffff:10.89.1.7", "::ffff:10.89.1.1", cidrs)).toBe(
        "203.0.113.9",
      );
      // A spoofed leftmost entry does not win.
      expect(effectiveClientIp("10.0.0.1, 203.0.113.9", "::ffff:10.89.1.1", cidrs)).toBe(
        "203.0.113.9",
      );
    });

    test("every hop trusted, or an unusable header, falls back to the canonical peer", () => {
      expect(effectiveClientIp("::ffff:10.89.1.7", "::ffff:10.89.1.1", cidrs)).toBe("10.89.1.1");
      expect(effectiveClientIp("not-an-address", "::ffff:10.89.1.1", cidrs)).toBe("10.89.1.1");
    });
  });
});
