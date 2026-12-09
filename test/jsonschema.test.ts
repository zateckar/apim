import { describe, expect, test } from "bun:test";
import { SchemaCompiler, SchemaUnsupported } from "../shared/jsonschema.ts";

/**
 * The control plane's half of the JSON Schema subset: what SchemaCompiler accepts, refuses and
 * normalises once at compile time. The runtime moved to the Rust gateway, where it is tested against
 * the same compiled definitions: what a schema asserts about a value, the pointers it reports, its
 * formats, the bounded body scan and parameter coercion are in data-plane-rust/src/json_schema.rs
 * (`subset_tests`), data-plane-rust/src/validation.rs (`reader_and_xsd_tests`) and
 * data-plane-rust/src/parameters.rs (`tests`). The bun gateway's own operation matcher had no Rust
 * unit port: the Rust index is private to config.rs and needs a compiled Operation to build.
 */

/** Compiles one schema against an empty component set and returns what the runtime would walk. */
function compile(
  schema: unknown,
  dialect: "2020-12" | "oas-3.0" | "swagger-2.0" = "2020-12",
  components: Record<string, unknown> = {},
) {
  const compiler = new SchemaCompiler({ dialect, components });
  const ref = compiler.hoist(schema, "test");
  return { node: compiler.defs[ref]!, defs: compiler.defs, ref };
}

describe("the JSON Schema subset — compilation", () => {
  test("a $ref outside the document is refused at compile time (design section 5.3)", () => {
    expect(() => compile({ $ref: "https://elsewhere/schema.json" })).toThrow(SchemaUnsupported);
    expect(() => compile({ $ref: "#/components/schemas/Missing" })).toThrow(/does not resolve/);
  });

  /**
   * One compiler serves every operation of a document, and the caller keeps it alive across the
   * refusal so that one bad operation does not fail the import. The placeholder that makes a
   * self-referencing schema terminate is an accept-anything schema, and registering it before the
   * pointer was known to resolve left it behind after the throw: the *second* operation to use the
   * same broken pointer found the memo, compiled clean, and was reported validated while checking
   * nothing. Refusing every time is the only honest answer.
   */
  test("a broken $ref is refused every time it is used, not just the first", () => {
    const compiler = new SchemaCompiler({ dialect: "oas-3.0", components: { components: { schemas: {} } } });
    expect(() => compiler.hoist({ $ref: "#/components/schemas/Missing" }, "first")).toThrow(
      /does not resolve/,
    );
    expect(() => compiler.hoist({ $ref: "#/components/schemas/Missing" }, "second")).toThrow(
      /does not resolve/,
    );
    // And no accept-anything stub is left in the bundle under the broken pointer's name.
    expect(Object.keys(compiler.defs)).not.toContain("_components_schemas_Missing");
  });

  test("a component whose body is unsupported leaves no stub behind either", () => {
    const components = {
      components: { schemas: { Bad: { type: "object", unevaluatedProperties: false } } },
    };
    const compiler = new SchemaCompiler({ dialect: "oas-3.0", components });
    expect(() => compiler.hoist({ $ref: "#/components/schemas/Bad" }, "first")).toThrow(
      SchemaUnsupported,
    );
    expect(() => compiler.hoist({ $ref: "#/components/schemas/Bad" }, "second")).toThrow(
      SchemaUnsupported,
    );
  });

  test("unsupported keywords are refused, not ignored", () => {
    for (const keyword of ["unevaluatedProperties", "dependentRequired", "$dynamicRef", "contentSchema"]) {
      expect(() => compile({ [keyword]: {} })).toThrow(SchemaUnsupported);
    }
    // Annotations are ignored, because they assert nothing.
    expect(compile({ title: "x", description: "y", example: 1, "x-vendor": true }).node).toEqual({});
  });

  test("patterns are linted at compile time, because JS regexes backtrack (deviation D8)", () => {
    expect(() => compile({ type: "string", pattern: "(a+)+$" })).toThrow(SchemaUnsupported);
    expect(() => compile({ type: "object", patternProperties: { "(a+)+": {} } })).toThrow(SchemaUnsupported);
  });

  test("OAS nullable and boolean exclusive bounds are spelled out once, at compile time", () => {
    expect(String(compile({ type: "string", nullable: true }, "oas-3.0").node.type)).toBe("string,null");
    expect(compile({ nullable: true }, "oas-3.0").node).toMatchObject({ nullableAny: true });
    expect(String(compile({ type: "string", nullable: true }, "2020-12").node.type)).not.toContain("null");
    const exclusive = compile({ type: "integer", minimum: 0, exclusiveMinimum: true }, "oas-3.0").node;
    expect(exclusive).toMatchObject({ exclusiveMinimum: 0 });
    expect(exclusive).not.toHaveProperty("minimum");
  });

  test("a $ref resolves inside the document, and a recursive schema terminates", () => {
    const components = {
      components: {
        schemas: {
          Node: {
            type: "object",
            properties: { value: { type: "integer" }, next: { $ref: "#/components/schemas/Node" } },
          },
        },
      },
    };
    const compiler = new SchemaCompiler({ dialect: "oas-3.0", components });
    const ref = compiler.hoist({ $ref: "#/components/schemas/Node" }, "test");
    expect(compiler.defs[ref]).toBeDefined();
  });

  test("swagger 2.0 definitions resolve the same way", () => {
    const components = { definitions: { Pet: { type: "object", required: ["id"] } } };
    // The root is an alias for the hoisted definition, which is where `required` lives.
    const { defs, node } = compile({ $ref: "#/definitions/Pet" }, "swagger-2.0", components);
    expect(defs[(node as unknown as { $ref: string }).$ref]).toMatchObject({ required: ["id"] });
  });
});
