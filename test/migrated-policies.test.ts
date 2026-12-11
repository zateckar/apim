import { describe, expect, test } from "bun:test";
import { lintDocument, validateDocument, validateUnit } from "../shared/policy.ts";
import { referencedHeadersDeep, templateErrorsDeep } from "../shared/template.ts";

/**
 * The vocabulary the predecessor estate's policy expressions became (api-policy-controls, "Carry a
 * migrated policy without code"). Each case is one shape that estate wrote in C#, stated as units;
 * the gateway's half is `data-plane-rust/src/tests/migrated.rs`.
 */

describe("${header.<name>}", () => {
  test("is a closed prefix whose tail must be a header name", () => {
    expect(templateErrorsDeep({ q: "${header.grant_type}" }, "rewrite.query.set")).toEqual([]);
    expect(templateErrorsDeep({ q: "${header.}" }, "x").join()).toContain("unknown template variable");
    expect(templateErrorsDeep({ q: "${header.a b}" }, "x").join()).toContain("unknown template variable");
  });

  test("the headers a value reads are found, lowercased, wherever they sit", () => {
    expect(referencedHeadersDeep({ set: { a: "${header.Grant_Type}-${ header.x }" }, list: ["${query.y}"] })).toEqual([
      "grant_type",
      "x",
    ]);
  });

  test("builds a token endpoint's backend query out of the caller's headers", () => {
    const rewrite = {
      path: "/token",
      copyUnmatchedParams: false,
      query: { set: { grant_type: "${header.grant_type}", client_id: "${header.client_id}" } },
    };
    expect(validateUnit("rewrite", rewrite)).toEqual([]);
    expect(validateDocument({ rewrite }, { kind: "rest" })).toEqual([]);
  });

  test("may not read a credential an authentication unit strips, or a framing header", () => {
    const copy = { set: { "X-Copy": "${header.authorization}" } };
    expect(
      validateDocument({ "auth.basic": { credentialRef: "app:a1:backend" }, "headers.request": copy }).join(),
    ).toContain("reads the credential auth.basic consumes");
    expect(
      validateDocument({
        "auth.subscriptionKey": { in: "header", name: "X-Api-Key" },
        "headers.request": { set: { "X-Copy": "${header.x-api-key}" } },
      }).join(),
    ).toContain("auth.subscriptionKey consumes");
    // A unit that forwards its credential has already let the backend see it.
    expect(
      validateDocument({
        "auth.subscriptionKey": { in: "header", name: "X-Api-Key", forwardCredentials: true },
        "headers.request": { set: { "X-Copy": "${header.x-api-key}" } },
      }),
    ).toEqual([]);
    expect(validateDocument({ "headers.request": { set: { "X-Len": "${header.content-length}" } } }).join()).toContain(
      "framing or encoding header",
    );
  });
});

describe("auth.subscriptionKey.scheme", () => {
  const bearer = { in: "header", name: "Authorization", scheme: "Bearer" };

  test("reads a key sent as Authorization: Bearer <key>", () => {
    expect(validateUnit("auth.subscriptionKey", bearer)).toEqual([]);
  });

  test("only Bearer, and only in a header", () => {
    expect(validateUnit("auth.subscriptionKey", { ...bearer, scheme: "Basic" }).join()).toContain('only "Bearer"');
    expect(validateUnit("auth.subscriptionKey", { in: "query", name: "k", scheme: "Bearer" }).join()).toContain(
      "only applies to a key sent in a header",
    );
  });

  test("cannot share Authorization with another credential unit", () => {
    const errors = validateDocument({
      "auth.subscriptionKey": bearer,
      "auth.jwt": { issuerRef: "corp" },
    }).join();
    expect(errors).toContain("auth.subscriptionKey and auth.jwt both read the Authorization header");
  });

  test("a cache beside it is said never to answer", () => {
    const warnings = lintDocument({ "auth.subscriptionKey": bearer, cache: { ttlSec: 60, varyBySubscription: true } });
    expect(warnings.join()).toContain("reads the key from Authorization");
  });
});

describe('operations["<id>"].rewrite', () => {
  test("each operation of a token service calls its own backend path", () => {
    const doc = {
      'operations["refresh"].rewrite': { path: "/token", query: { set: { grant_type: "refresh_token" } } },
      'operations["keys"].rewrite': { path: "/keys", copyUnmatchedParams: false },
    };
    expect(validateDocument(doc, { kind: "rest" })).toEqual([]);
  });

  test("is refused beside kafkaProduce, which owns the upstream path", () => {
    const errors = validateDocument(
      { kafkaProduce: { clusterId: "c1" }, 'operations["produce"].rewrite': { path: "/x" } },
      { kind: "rest" },
    ).join();
    expect(errors).toContain('kafkaProduce and operations["produce"].rewrite cannot both be attached');
  });
});

describe("transform.reshape", () => {
  const vehicle = {
    select: "/data/0",
    set: { "/brandId": "C", "/brandName": "SKODA" },
    truncate: { "/country": 2 },
    rename: { "/motorNumber": "motorNr" },
  };

  test("the vehicle lookup's set-body, as data, on a REST API", () => {
    expect(validateUnit("transform", { reshape: vehicle })).toEqual([]);
    expect(validateDocument({ transform: { reshape: vehicle } }, { kind: "rest" })).toEqual([]);
  });

  test("after soap-to-json on a SOAP API", () => {
    expect(
      validateDocument({ transform: { response: "soap-to-json", reshape: { select: "/Envelope" } } }, { kind: "soap" }),
    ).toEqual([]);
  });

  test("refuses what it could not do", () => {
    const errors = (reshape: unknown) => validateUnit("transform", { reshape }).join();
    expect(errors({})).toContain("expected select or at least one edit");
    expect(errors({ select: "data/0" })).toContain('starting with "/"');
    expect(errors({ set: { "": 1 } })).toContain("names the whole body");
    expect(errors({ remove: ["/a~2b"] })).toContain('"~0"');
    expect(errors({ rename: { "/a": "" } })).toContain("new name");
    expect(errors({ truncate: { "/a": -1 } })).toContain("most characters to keep");
    expect(errors({ select: "", onStatus: [700] })).toContain("between 100 and 599");
    expect(errors({ select: "", script: "x" })).toContain('unknown field "script"');
    expect(errors({ remove: Array.from({ length: 65 }, (_, i) => `/f${i}`) })).toContain("at most 64 edits");
  });

  test("not on a stream, and not on an RPC answer", () => {
    expect(
      validateDocument({ transform: { reshape: vehicle }, passthrough: { sse: true } }, { kind: "rest" }).join(),
    ).toContain("cannot be reshaped");
    expect(validateDocument({ transform: { reshape: vehicle } }, { kind: "mcp" }).join()).toContain(
      "only a rest or soap API's answer can be reshaped",
    );
  });
});
