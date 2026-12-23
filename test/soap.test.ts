import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { normalizeWsdl } from "../control-plane/src/normalize-wsdl.ts";
import { parseDocument, XmlError } from "../shared/xml.ts";
import { makeCp, poll, publishApi, serveCp, type TestCp } from "./helpers.ts";
import { FIXTURE_ORIGIN, Normaliser, writeArtifactFixture, writeFixture } from "./fixtures.ts";
import { readArtifact } from "../control-plane/src/artifacts.ts";

/**
 * SOAP as the control plane sees it: the XML reader, the WSDL import that compiles a contract into
 * the model the gateway runs, and the SOAP API's own policy and errors. The gateway's half (the
 * envelope scan, SOAPAction agreement, faults on the wire, and the rejections a SOAP route answers) is
 * in `data-plane-rust/src/tests/soap.rs`, against `testdata/soap.json` and `soap_bundle.json`, which
 * the producer at the end of this file writes from this control plane.
 */

const WSDL = readFileSync("tools/backend/petstore.wsdl", "utf8");
const PETSTORE_NS = "urn:apim:petstore";

/** The soap API the Rust tests call. Its path is `/petstore-soap`; its origin is `${FIXTURE_ORIGIN}/soap/petstore`. */
const SOAP_APIS = [
  {
    name: "petstore-soap",
    policy: {
      "auth.subscriptionKey": { in: "header", name: "X-Api-Key" },
      rewrite: { stripBasePath: true },
      rateLimit: { calls: 2, periodSec: 60, per: "instance", by: "subscription", scope: "route", emitHeaders: true },
    },
  },
  {
    // Turning validation off needs a stated reason (design section 5.1): it is audited and listed.
    name: "soap-stream",
    policy: {
      "auth.subscriptionKey": { in: "header", name: "X-Api-Key" },
      rewrite: { stripBasePath: true },
      validate: {
        request: "disabled",
        response: "disabled",
        downgradeReason: "this test asserts the streaming path, which is what runs when nothing buffers",
      },
    },
  },
];

describe("the XML reader refuses what it does not understand", () => {
  test("DTDs and entity declarations are refused outright, not expanded safely", () => {
    expect(() => parseDocument(`<!DOCTYPE foo><foo/>`)).toThrow(XmlError);
    expect(() =>
      parseDocument(`<!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><foo>&xxe;</foo>`),
    ).toThrow(/DTDs, entity declarations and external entities/);
  });

  test("a billion-laughs payload never gets as far as expansion", () => {
    const bomb =
      `<!DOCTYPE lolz [<!ENTITY lol "lol">` +
      `<!ENTITY lol2 "&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;">]>` +
      `<lolz>&lol2;</lolz>`;
    expect(() => parseDocument(bomb)).toThrow(XmlError);
  });

  test("an undeclared entity reference is refused even without a DTD", () => {
    expect(() => parseDocument(`<a>&secret;</a>`)).toThrow(/entity reference/);
    // The five predefined ones and bounded numeric references are fine.
    expect(parseDocument(`<a>&amp;&lt;&#65;</a>`).text).toBe("&<A");
  });

  test("processing instructions other than the XML declaration are refused", () => {
    expect(parseDocument(`<?xml version="1.0"?><a/>`).local).toBe("a");
    expect(() => parseDocument(`<?php evil(); ?><a/>`)).toThrow(/processing instructions/);
  });

  test("depth and element caps are enforced before anything else happens", () => {
    const deep = "<a>".repeat(40) + "</a>".repeat(40);
    expect(() => parseDocument(deep, { maxDepth: 8 })).toThrow(/nested deeper than 8/);
    const wide = `<root>${"<x/>".repeat(50)}</root>`;
    expect(() => parseDocument(wide, { maxElements: 10 })).toThrow(/more than 10 elements/);
  });

  test("namespaces resolve, and an undeclared prefix is an error", () => {
    const node = parseDocument(`<a xmlns:p="urn:x"><p:b p:k="v"/></a>`);
    expect(node.children[0]!.qname).toBe("{urn:x}b");
    expect(node.children[0]!.nsAttributes["{urn:x}k"]).toBe("v");
    expect(() => parseDocument(`<p:a/>`)).toThrow(/prefix "p" is not declared/);
  });
});

describe("WSDL import", () => {
  test("a WSDL becomes the same model shape the REST path produces", () => {
    const { model } = normalizeWsdl(WSDL);
    expect(model.title).toBe("PetstoreService");
    expect(model.soap).toMatchObject({
      version: "1.1",
      service: "PetstoreService",
      port: "PetstorePort",
      endpoint: "http://127.0.0.1:9080/soap/petstore",
      targetNamespace: PETSTORE_NS,
    });
    // v3: the inline schema set is compiled into the model, so `version_digest` moves when the
    // schema does and the data plane never parses a WSDL (deviation D12′, design section 8.7).
    expect(Object.keys(model.soap!.schema!.elements).sort()).toEqual([
      `{${PETSTORE_NS}}AddPetRequest`,
      `{${PETSTORE_NS}}AddPetResponse`,
      `{${PETSTORE_NS}}GetPetRequest`,
      `{${PETSTORE_NS}}GetPetResponse`,
    ]);
    expect(model.servers).toEqual(["http://127.0.0.1:9080/soap/petstore"]);
    expect(model.operations.map((o) => o.operationId)).toEqual(["AddPet", "GetPet"]);
    const getPet = model.operations.find((o) => o.operationId === "GetPet")!;
    expect(getPet.soapAction).toBe("urn:apim:petstore:GetPet");
    expect(getPet.inputElement).toBe(`{${PETSTORE_NS}}GetPetRequest`);
    expect(getPet.outputElement).toBe(`{${PETSTORE_NS}}GetPetResponse`);
  });

  test("an imported document is refused: an uploaded contract must be self-contained", () => {
    const withImport = WSDL.replace(
      "<types>",
      `<import namespace="urn:other" location="http://evil.test/other.wsdl"/><types>`,
    );
    expect(() => normalizeWsdl(withImport)).toThrow(/self-contained/);

    const withXsdImport = WSDL.replace(
      '<xsd:element name="GetPetRequest">',
      `<xsd:import namespace="urn:other" schemaLocation="http://evil.test/x.xsd"/><xsd:element name="GetPetRequest">`,
    );
    expect(() => normalizeWsdl(withXsdImport)).toThrow(/self-contained/);
  });

  /**
   * A WSDL's references have to resolve for the same reason an OpenAPI `$ref` does: a contract
   * that names a message or a body element it does not declare compiles into no validator, so the
   * operation used to publish reading `blocking` on the policy screen and check nothing at all.
   * Each of these three was silence before — the first read as "no element part", the second was
   * dropped, and the third became `no-schema` two layers down in the artifact compiler.
   */
  test("a message the WSDL does not declare is refused, naming it", () => {
    const dangling = WSDL.replace('message="tns:GetPetIn"', 'message="tns:NotDeclared"');
    expect(() => normalizeWsdl(dangling)).toThrow(/NotDeclared.*does not declare/s);
  });

  test("an output message with no element part is refused rather than dropped", () => {
    const noPart = WSDL.replace(
      '<message name="GetPetOut"><part name="parameters" element="tns:GetPetResponse"/></message>',
      '<message name="GetPetOut"><part name="parameters" type="xsd:string"/></message>',
    );
    expect(() => normalizeWsdl(noPart)).toThrow(/output message with no element part/);
  });

  test("a body element the inline schema does not declare is refused, not silently unvalidated", () => {
    const undeclared = WSDL.replace('element="tns:GetPetRequest"', 'element="tns:GetPetRequestV2"');
    expect(() => normalizeWsdl(undeclared)).toThrow(/GetPetRequestV2 is not declared by the WSDL's inline schema/);

    const undeclaredOutput = WSDL.replace('element="tns:GetPetResponse"', 'element="tns:GetPetResponseV2"');
    expect(() => normalizeWsdl(undeclaredOutput)).toThrow(/output body element/);
  });

  test("rpc style is refused with a message that says why", () => {
    const rpc = WSDL.replace('<soap:binding style="document"', '<soap:binding style="rpc"');
    expect(() => normalizeWsdl(rpc)).toThrow(/only document\/literal is/);
  });

  test("reformatting the WSDL does not churn the model", () => {
    const reformatted = WSDL.replace(/>\s+</g, "><");
    expect(JSON.stringify(normalizeWsdl(reformatted).model)).toBe(JSON.stringify(normalizeWsdl(WSDL).model));
  });
});

describe("a soap API in the control plane", () => {
  let cp: TestCp;

  beforeEach(() => {
    cp = makeCp();
  });
  afterEach(() => {
    cp.close();
  });

  test("errorFormat is resolved into the config, so the data plane computes no defaults", async () => {
    const cpServer = serveCp(cp);
    try {
      const api = await publishApi(cp, {
        name: "petstore-errors",
        kind: "soap",
        backendUrl: FIXTURE_ORIGIN,
        basePath: "/petstore-errors",
        spec: WSDL,
        policy: { "auth.subscriptionKey": { in: "header", name: "X-Api-Key" }, rewrite: { stripBasePath: true } },
      });
      expect(api.resourceId).toBeTruthy();
      const { config } = await poll(cp);
      const route = (config as unknown as {
        routes: Array<{ kind: string; policy: Record<string, unknown>; soap: { operations: Array<{ operationId: string }> } }>;
      }).routes.find((r) => r.kind === "soap")!;
      expect(route.policy.errorFormat).toEqual({ shape: "soap-fault", soapVersion: "1.1" });
      expect(route.soap.operations.map((o) => o.operationId).sort()).toEqual(["AddPet", "GetPet"]);
    } finally {
      await cpServer.stop();
    }
  });

  test("soap-fault cannot be attached to a rest API", async () => {
    const api = await publishApi(cp, { name: "resty", backendUrl: "http://127.0.0.1:9999" });
    const response = await cp.call(`PUT`, `/api/resources/${api.resourceId}/policy/units/errorFormat`, {
      cookie: api.pavel,
      body: { value: { shape: "soap-fault", soapVersion: "1.1" } },
    });
    expect(response.status).toBe(400);
    expect((await response.json()).detail).toContain("only valid on a soap API");
  });

  test("a WSDL cannot be uploaded to a rest API, and JSON cannot be uploaded to a soap one", async () => {
    const rest = await publishApi(cp, { name: "restonly", backendUrl: "http://127.0.0.1:9999" });
    const wrongWsdl = await cp.call("POST", `/api/resources/${rest.resourceId}/revisions`, {
      cookie: rest.pavel,
      body: { spec: WSDL },
    });
    expect(wrongWsdl.status).toBe(400);
    expect((await wrongWsdl.json()).detail).toContain("create a soap API");

    const soapResource = await (
      await cp.call("POST", "/api/resources", {
        cookie: rest.pavel,
        body: { kind: "soap", name: "soaponly", applicationId: "application_platform" },
      })
    ).json();
    const wrongJson = await cp.call("POST", `/api/resources/${soapResource.id}/revisions`, {
      cookie: rest.pavel,
      body: { spec: { swagger: "2.0", info: { title: "x", version: "1" }, paths: {} } },
    });
    expect(wrongJson.status).toBe(400);
    expect((await wrongJson.json()).detail).toContain("must be a WSDL");
  });

  test("a soap revision exports the original WSDL and a generated summary", async () => {
    const api = await publishApi(cp, {
      name: "petstore-export",
      kind: "soap",
      backendUrl: FIXTURE_ORIGIN,
      basePath: "/petstore-export",
      spec: WSDL,
    });
    const detail = await (await cp.call("GET", `/api/resources/${api.resourceId}`, { cookie: api.pavel })).json();
    const revisionId = detail.revisions[0].id;

    const original = await cp.call("GET", `/api/revisions/${revisionId}/spec?format=original`, {
      cookie: api.pavel,
    });
    expect(original.headers.get("content-type")).toContain("text/xml");
    expect(await original.text()).toBe(WSDL);

    const summary = await (
      await cp.call("GET", `/api/revisions/${revisionId}/spec?format=model`, { cookie: api.pavel })
    ).json();
    expect(summary.kind).toBe("soap");
    expect(summary.operations).toHaveLength(2);
  });
});

// --------------------------------------------------------------------------- fixtures

/** The fixture's name for a subscription key: a Rust test presents exactly this string. */
const fixtureKey = (name: string) => `sk_dev_fixture_${name}`;

describe("the fixtures the Rust gateway loads", () => {
  test("soap.json and soap_bundle.json are what this control plane produces", async () => {
    const cp = makeCp();
    try {
      const apis: Record<string, Awaited<ReturnType<typeof publishApi>>> = {};
      for (const api of SOAP_APIS) {
        apis[api.name] = await publishApi(cp, {
          kind: "soap",
          backendUrl: `${FIXTURE_ORIGIN}/soap/petstore`,
          name: api.name,
          basePath: `/${api.name}`,
          spec: WSDL,
          policy: api.policy,
        });
      }
      const norm = new Normaliser();
      for (const api of SOAP_APIS) norm.key(apis[api.name]!.key!, fixtureKey(api.name));
      const { config } = await poll(cp);
      const document = config as unknown as Record<string, unknown> & { routes: Array<{ artifacts: Array<{ digest: string }> }> };
      await writeFixture("soap", norm.document(document));

      const digests = new Set(document.routes.flatMap((route) => route.artifacts.map((ref) => ref.digest)));
      if (digests.size !== 1) throw new Error(`expected one bundle for the WSDL, found ${digests.size}`);
      const stored = readArtifact(cp.app.db, [...digests][0]!);
      if (!stored) throw new Error("the WSDL's bundle is not stored");
      await writeArtifactFixture("soap_bundle", stored.bytes);
    } finally {
      cp.close();
    }
  });
});
