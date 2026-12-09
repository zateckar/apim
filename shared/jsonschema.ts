/**
 * A JSON Schema compiler and validator, written here rather than depended on.
 *
 * Design section 2 budgets `santhosh-tekuri/jsonschema` for the Go data plane; there is no such
 * thing for this one that does not also bring a large transitive tree onto the request path. What
 * design section 5.1 actually needs is narrower than a conformance-complete implementation: the
 * keywords that appear in OpenAPI documents, evaluated against a request body, with a bound on
 * how much work one hostile payload can cause.
 *
 * The subset is enumerated (`ASSERTIONS`) and so is what is refused (`REFUSED`). A schema using a
 * keyword from the second list is **rejected at compile time**, and the operation it belongs to is
 * reported as `unsupported-schema` and left unvalidated rather than quietly half-validated — an
 * unvalidated operation is an unvalidated operation however it got there, and it is listed beside
 * real downgrades in `GET /api/validation/downgrades` (plan `[R1-15]`).
 *
 * Two rules make this safe to run on the request path:
 *
 *  - **Every `pattern` is linted at compile time** with the same linter policy uses (deviation D8),
 *    because JavaScript's regular expressions backtrack where design section 5.6 assumed RE2 and
 *    the value being matched is caller-controlled.
 *  - **Errors are bounded.** A 10,000-element array failing per element would otherwise produce a
 *    10,000-entry response body; collection stops at `maxErrors` (plan `[R3-07]`).
 *
 * Compilation produces plain JSON — the compiled artifact of design section 8.7 — so the data
 * plane never parses OpenAPI or WSDL, only walks a normalized tree.
 */
import { canonicalJson } from "./canonical.ts";
import { lintPattern } from "./policy.ts";
import { regexFor } from "./regex.ts";

export type JsonSchemaNode = Record<string, unknown>;

/** Keywords this validator implements. Anything here is enforced, not annotated. */
export const ASSERTIONS = [
  "type",
  "enum",
  "const",
  "properties",
  "patternProperties",
  "additionalProperties",
  "propertyNames",
  "required",
  "minProperties",
  "maxProperties",
  "items",
  "prefixItems",
  "minItems",
  "maxItems",
  "uniqueItems",
  "contains",
  "minContains",
  "maxContains",
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "multipleOf",
  "minLength",
  "maxLength",
  "pattern",
  "allOf",
  "anyOf",
  "oneOf",
  "not",
  "if",
  "then",
  "else",
  "format",
  "$ref",
] as const;

/**
 * Keywords that are refused rather than ignored, because ignoring them would silently drop a
 * constraint the author wrote. `contentEncoding` and `contentMediaType` are *not* here: in
 * 2020-12 they are annotations unless `contentSchema` is present, and we do not decode.
 */
export const REFUSED: Record<string, string> = {
  $dynamicRef: "dynamic references need a runtime scope this validator does not model",
  $dynamicAnchor: "dynamic anchors need a runtime scope this validator does not model",
  unevaluatedProperties: "unevaluated* needs annotation collection across applicators",
  unevaluatedItems: "unevaluated* needs annotation collection across applicators",
  $vocabulary: "custom vocabularies are not supported",
  dependentSchemas: "dependent schemas are not implemented",
  dependentRequired: "dependent required is not implemented",
  contentSchema: "content schemas would require decoding the encoded payload",
};

/** Annotations: carried by real documents, never asserted, safely ignored. */
const ANNOTATIONS = new Set([
  "title",
  "description",
  "default",
  "example",
  "examples",
  "deprecated",
  "readOnly",
  "writeOnly",
  "xml",
  "externalDocs",
  "discriminator",
  "$comment",
  "$id",
  "$schema",
  "$anchor",
  "$defs",
  "definitions",
  "components",
  "contentEncoding",
  "contentMediaType",
  "nullable",
  "collectionFormat",
]);

const SIMPLE_TYPES = new Set(["null", "boolean", "object", "array", "number", "string", "integer"]);

export class SchemaUnsupported extends Error {
  constructor(
    readonly keyword: string,
    readonly where: string,
    reason: string,
  ) {
    super(`${where}: "${keyword}" is not supported — ${reason}`);
    this.name = "SchemaUnsupported";
  }
}

// --------------------------------------------------------------------------- compilation

export interface CompileOptions {
  /** `oas-3.0` turns `nullable` and boolean `exclusiveMinimum` into their 2020-12 equivalents. */
  dialect: "2020-12" | "oas-3.0" | "swagger-2.0";
  /** Where `#/components/schemas/X`, `#/definitions/X` and `#/$defs/X` are looked up. */
  components: Record<string, unknown>;
  maxDepth?: number;
}

/**
 * Compiles one document's schemas into a flat, `$ref`-resolved bundle. Every inline schema is
 * hoisted into `defs` under a synthetic name, so the runtime walks a flat map and a cycle is a
 * name lookup rather than an infinite structure.
 */
export class SchemaCompiler {
  readonly defs: Record<string, JsonSchemaNode> = {};
  private counter = 0;
  private readonly byComponent = new Map<string, string>();
  private readonly maxDepth: number;

  constructor(private readonly options: CompileOptions) {
    this.maxDepth = options.maxDepth ?? 64;
  }

  /** Hoists `schema` into `defs` and returns the def name to reference it by. */
  hoist(schema: unknown, where: string): string {
    const node = this.compile(schema, where, 0);
    const name = `s${++this.counter}`;
    this.defs[name] = node;
    return name;
  }

  private componentDef(pointer: string, where: string): string {
    const existing = this.byComponent.get(pointer);
    if (existing) return existing;

    const name = pointer.replace(/[^A-Za-z0-9]+/g, "_");

    // Resolved before anything is registered. The placeholder below makes a self-referencing
    // schema terminate, but it is also an *accept-anything* schema, and registering it for a
    // pointer that turns out to resolve to nothing left it behind after the throw: one compiler
    // serves every operation of a document, so the second operation to use the same broken pointer
    // found the memo, compiled clean, and was reported `ok` while validating nothing at all. That
    // is worse than the honest `unsupported-schema` the first operation got.
    const target = resolvePointer(this.options.components, pointer);
    if (target === undefined) {
      throw new SchemaUnsupported("$ref", where, `"${pointer}" does not resolve inside the document`);
    }

    // Registered before compiling, so a schema that references itself terminates.
    this.byComponent.set(pointer, name);
    this.defs[name] = {};
    try {
      this.defs[name] = this.compile(target, pointer, 0);
    } catch (err) {
      // Same reasoning one level down: a component whose *body* is unsupported must not leave an
      // accept-anything stub for the next operation that references it.
      this.byComponent.delete(pointer);
      delete this.defs[name];
      throw err;
    }
    return name;
  }

  private compile(raw: unknown, where: string, depth: number): JsonSchemaNode {
    if (depth > this.maxDepth) {
      throw new SchemaUnsupported("$ref", where, `nested deeper than ${this.maxDepth} schemas`);
    }
    // A boolean schema is legal 2020-12: `true` accepts anything, `false` accepts nothing.
    if (raw === true) return {};
    if (raw === false) return { not: {} };
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new SchemaUnsupported("schema", where, "expected an object or a boolean");
    }
    const input = raw as Record<string, unknown>;
    const out: JsonSchemaNode = {};

    if (typeof input.$ref === "string") {
      const ref = input.$ref;
      if (!ref.startsWith("#/")) {
        throw new SchemaUnsupported("$ref", where, `"${ref}" points outside the document`);
      }
      out.$ref = this.componentDef(ref, where);
      // 2020-12 allows keywords beside $ref; OAS 3.0 ignores them. Keep them: an allOf of the two
      // is what both dialects mean when they are used together in practice.
      const siblings = Object.keys(input).filter((k) => k !== "$ref" && !ANNOTATIONS.has(k));
      if (siblings.length === 0) return out;
    }

    for (const [keyword, value] of Object.entries(input)) {
      if (keyword === "$ref") continue;
      if (ANNOTATIONS.has(keyword)) continue;
      if (keyword.startsWith("x-")) continue;
      const reason = REFUSED[keyword];
      if (reason) throw new SchemaUnsupported(keyword, where, reason);
      if (!(ASSERTIONS as readonly string[]).includes(keyword)) continue; // unknown → ignored

      switch (keyword) {
        case "type": {
          const types = Array.isArray(value) ? value : [value];
          for (const t of types) {
            if (typeof t !== "string" || !SIMPLE_TYPES.has(t)) {
              // Swagger 2.0's "file" is not a JSON type and asserts nothing about a JSON body.
              if (t === "file") continue;
              throw new SchemaUnsupported("type", where, `"${String(t)}" is not a JSON type`);
            }
          }
          const kept = types.filter((t) => typeof t === "string" && SIMPLE_TYPES.has(t as string));
          if (kept.length > 0) out.type = kept;
          break;
        }
        case "properties":
        case "patternProperties": {
          if (!isObject(value)) throw new SchemaUnsupported(keyword, where, "expected an object");
          const map: Record<string, JsonSchemaNode> = Object.create(null);
          for (const [key, sub] of Object.entries(value)) {
            if (keyword === "patternProperties") {
              const errors = lintPattern(key, `${where}.patternProperties`);
              if (errors.length > 0) throw new SchemaUnsupported(keyword, where, errors.join("; "));
            }
            map[key] = this.compile(sub, `${where}.${keyword}.${key}`, depth + 1);
          }
          out[keyword] = map;
          break;
        }
        case "additionalProperties":
        case "propertyNames":
        case "not":
        case "if":
        case "then":
        case "else":
        case "contains":
          out[keyword] = this.compile(value, `${where}.${keyword}`, depth + 1);
          break;
        case "items":
          // Swagger 2.0 and OAS 3.x always use the single-schema form; 2020-12's tuple form is
          // `prefixItems`, and an array here is read as that.
          if (Array.isArray(value)) {
            out.prefixItems = value.map((sub, index) =>
              this.compile(sub, `${where}.items[${index}]`, depth + 1),
            );
          } else {
            out.items = this.compile(value, `${where}.items`, depth + 1);
          }
          break;
        case "prefixItems":
          if (!Array.isArray(value)) throw new SchemaUnsupported(keyword, where, "expected an array");
          out.prefixItems = value.map((sub, index) =>
            this.compile(sub, `${where}.prefixItems[${index}]`, depth + 1),
          );
          break;
        case "allOf":
        case "anyOf":
        case "oneOf":
          if (!Array.isArray(value)) throw new SchemaUnsupported(keyword, where, "expected an array");
          out[keyword] = value.map((sub, index) =>
            this.compile(sub, `${where}.${keyword}[${index}]`, depth + 1),
          );
          break;
        case "pattern": {
          if (typeof value !== "string") throw new SchemaUnsupported(keyword, where, "expected a string");
          const errors = lintPattern(value, `${where}.pattern`);
          if (errors.length > 0) throw new SchemaUnsupported(keyword, where, errors.join("; "));
          out.pattern = value;
          break;
        }
        case "required":
          if (!Array.isArray(value)) throw new SchemaUnsupported(keyword, where, "expected an array");
          out.required = value.filter((v) => typeof v === "string");
          break;
        case "enum":
          if (!Array.isArray(value)) throw new SchemaUnsupported(keyword, where, "expected an array");
          out.enum = value;
          break;
        default:
          out[keyword] = value;
      }
    }

    // --- dialect fixes, applied once, here, so the runtime knows one dialect (design section 4.1)
    if (this.options.dialect !== "2020-12") {
      if (input.nullable === true) {
        const types = (out.type as string[] | undefined) ?? null;
        if (types && !types.includes("null")) out.type = [...types, "null"];
        else if (!types) out.nullableAny = true;
      }
      if (out.exclusiveMinimum === true) {
        out.exclusiveMinimum = out.minimum;
        delete out.minimum;
      } else if (out.exclusiveMinimum === false) {
        delete out.exclusiveMinimum;
      }
      if (out.exclusiveMaximum === true) {
        out.exclusiveMaximum = out.maximum;
        delete out.maximum;
      } else if (out.exclusiveMaximum === false) {
        delete out.exclusiveMaximum;
      }
    }
    return out;
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** RFC 6901, restricted to the `#/a/b` form the document's own refs use. */
export function resolvePointer(root: unknown, pointer: string): unknown {
  const parts = pointer.slice(2).split("/");
  let current: unknown = root;
  for (const rawPart of parts) {
    const part = rawPart.replace(/~1/g, "/").replace(/~0/g, "~");
    if (!isObject(current)) return undefined;
    current = current[part];
  }
  return current;
}

// --------------------------------------------------------------------------- validation
