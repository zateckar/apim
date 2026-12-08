/**
 * An MCP server generated from a REST API (mcp-from-rest).
 *
 * Every operation of the REST API becomes one tool, unless the publisher chose a subset. A tool's
 * arguments are one JSON object shaped by its operation: path and query parameters by name at the top
 * level, header parameters under `headers`, the request body under `body`. The shape is derived here,
 * once, from the REST revision, and written into the MCP server's revision; the gateway reads the
 * result and never interprets an OpenAPI document while it serves a call.
 *
 * A refusal is deliberate and named. An operation this cannot send faithfully (a cookie parameter, a
 * form body, a schema outside the document) is left out with a reason in the revision report. It is
 * never published as a tool that would call the API wrongly.
 */
import { operationsFromManifest, MCP_PROTOCOL_VERSION } from "./mcp.ts";
import type { ApiModel, ApiOperation, ApiParameter, McpBinding, McpTool, RestArgument, RestCall } from "./types.ts";

/** An MCP tool name as clients accept it: the operation id, sanitized, at most 64 characters. */
export const TOOL_NAME_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;

/** A tool description is shown to a model, so it is short and bounded. */
export const TOOL_DESCRIPTION_MAX = 1000;

/**
 * Argument names the derived schema reserves for its own structure. A path or query parameter with one
 * of these names would collide with the `body` or `headers` argument, so the operation is refused.
 */
export const RESERVED_ARGUMENTS = ["body", "headers"];

/**
 * Headers a tool call may not set. They are the caller's credentials, the framing of the hop, or the
 * gateway's own request identity: a tool that could set them would be choosing what the backend
 * trusts. The list is mirrored in `data-plane-rust/src/mcp_rest.rs`; keep the two in step.
 */
export const RESERVED_HEADERS = [
  "authorization",
  "proxy-authorization",
  "cookie",
  "host",
  "content-length",
  "content-type",
  "transfer-encoding",
  "connection",
  "keep-alive",
  "te",
  "trailer",
  "upgrade",
  "expect",
  "proxy-connection",
  "forwarded",
  "x-request-id",
  "traceparent",
  "tracestate",
];

/** Whether a header name is one a tool call may not set (case-insensitive, `x-forwarded-*` included). */
export function reservedHeader(name: string): boolean {
  const lower = name.toLowerCase();
  return RESERVED_HEADERS.includes(lower) || lower.startsWith("x-forwarded-");
}

/** Why one operation of the REST API did or did not become a tool. Shown on the revision. */
export interface ToolReport {
  operationId: string;
  /** The tool it became, or `null`. */
  tool: string | null;
  /** Why it did not become a tool, or `null` when it did. */
  reason: string | null;
  /** The schema state of the REST operation, as the revision index records it. */
  schemaState: string;
}

export interface Derivation {
  tools: McpTool[];
  reports: ToolReport[];
}

export interface DeriveOptions {
  /** The operation ids to expose, or `null` for every operation the REST API declares. */
  selection: string[] | null;
  /** The REST revision's schema state per operation id (`ok`, `no-schema`, `unsupported-schema`). */
  schemaStates?: Record<string, string>;
}

/**
 * The tools a REST revision yields, and what happened to each operation. Pure: the same model and
 * selection always give the same tools in the same order, because the names are assigned in the
 * model's own operation order and a collision takes the next free suffix.
 */
export function deriveTools(model: ApiModel, options: DeriveOptions): Derivation {
  const tools: McpTool[] = [];
  const reports: ToolReport[] = [];
  const taken = new Set<string>();
  for (const op of model.operations) {
    const schemaState = options.schemaStates?.[op.operationId] ?? "no-schema";
    if (options.selection && !options.selection.includes(op.operationId)) {
      reports.push({ operationId: op.operationId, tool: null, reason: "not selected", schemaState });
      continue;
    }
    const built = toolFor(model, op, schemaState === "unsupported-schema");
    if ("reason" in built) {
      reports.push({ operationId: op.operationId, tool: null, reason: built.reason, schemaState });
      continue;
    }
    const name = uniqueName(op.operationId, taken);
    taken.add(name);
    tools.push({ name, ...built.tool });
    reports.push({ operationId: op.operationId, tool: name, reason: null, schemaState });
  }
  return { tools, reports };
}

/**
 * The MCP model a generated server is written as: the same `ApiModel` shape every variant uses, with
 * one tool operation per derived tool. The protocol operations come from `operationsFromManifest`, so
 * a generated server's `initialize` and `tools/list` are validated exactly like a passthrough server's.
 */
export function generatedBinding(name: string, version: string, tools: McpTool[]): McpBinding {
  return {
    protocolVersion: MCP_PROTOCOL_VERSION,
    serverInfo: { name, version },
    capabilities: { tools: { listChanged: false } },
    tools,
    resources: [],
    prompts: [],
  };
}

export function generatedModel(binding: McpBinding, description: string, servers: string[]): ApiModel {
  return {
    title: binding.serverInfo.name,
    version: binding.serverInfo.version ?? binding.protocolVersion,
    description,
    servers,
    operations: operationsFromManifest(binding),
    mcp: binding,
    // The tool schemas are written in the same JSON Schema dialect the envelope is (2020-12); the
    // REST schemas they were copied from are not re-dialected, which is stated in the spec.
    schemaDialect: "2020-12",
  };
}

// ------------------------------------------------------------------------------- one operation

type Built = { tool: Omit<McpTool, "name"> } | { reason: string };

/** Thrown inside the schema walk; caught once, in `toolFor`, and reported as the reason. */
class Refused extends Error {}

function toolFor(model: ApiModel, op: ApiOperation, unsupported: boolean): Built {
  try {
    return { tool: buildTool(model, op, unsupported) };
  } catch (err) {
    if (err instanceof Refused) return { reason: err.message };
    throw err;
  }
}

function buildTool(model: ApiModel, op: ApiOperation, unsupported: boolean): Omit<McpTool, "name"> {
  const method = op.method.toUpperCase();
  const scope: SchemaScope = { components: model.components, defs: new Map(), unsupported };

  const templated = [...op.path.matchAll(/\{([^}]+)\}/g)].map((match) => match[1]!);
  for (const name of templated) {
    const parameter = op.parameters.find((p) => p.in === "path" && p.name === name);
    if (!parameter) throw new Refused(`its path uses {${name}}, which no path parameter declares`);
  }

  const properties: Record<string, unknown> = {};
  const required: string[] = [];
  const headers: Record<string, unknown> = {};
  const headerRequired: string[] = [];
  const wire: RestArgument[] = [];
  let bodyParameter: ApiParameter | null = null;

  for (const parameter of op.parameters) {
    switch (parameter.in) {
      case "cookie":
        throw new Refused(`it reads the cookie ${parameter.name}, which a tool cannot send`);
      case "formData":
        throw new Refused(`it takes form data (${parameter.name}), which is not JSON`);
      case "body":
        bodyParameter = parameter;
        break;
      // Path and query parameters share the top level of the arguments, so they share its namespace.
      case "path":
      case "query": {
        if (parameter.in === "path" && !templated.includes(parameter.name)) {
          throw new Refused(`path parameter ${parameter.name} is not in its path`);
        }
        if (RESERVED_ARGUMENTS.includes(parameter.name)) {
          throw new Refused(`parameter ${parameter.name} is named like a reserved argument`);
        }
        if (properties[parameter.name] !== undefined) {
          throw new Refused(`two parameters are named ${parameter.name}`);
        }
        const mandatory = parameter.in === "path" || parameter.required;
        properties[parameter.name] = schemaOf(parameter.schema, scope);
        if (mandatory) required.push(parameter.name);
        wire.push({ argument: parameter.name, in: parameter.in, name: parameter.name, required: mandatory });
        break;
      }
      case "header": {
        if (reservedHeader(parameter.name)) {
          throw new Refused(`header ${parameter.name} is one a tool call may not set`);
        }
        if (headers[parameter.name] !== undefined) {
          throw new Refused(`two headers are named ${parameter.name}`);
        }
        headers[parameter.name] = schemaOf(parameter.schema, scope);
        if (parameter.required) headerRequired.push(parameter.name);
        wire.push({ argument: parameter.name, in: "header", name: parameter.name, required: parameter.required });
        break;
      }
      default:
        throw new Refused(`parameter ${parameter.name} is in ${parameter.in}, which a tool cannot send`);
    }
  }
  let body: { required: boolean; schema: unknown } | null = null;
  if (op.requestBody && Object.keys(op.requestBody.content).length > 0) {
    const json = jsonMedia(Object.keys(op.requestBody.content));
    if (!json) {
      throw new Refused(
        `its request body is ${Object.keys(op.requestBody.content).join(", ")}, which is not JSON`,
      );
    }
    body = { required: op.requestBody.required, schema: op.requestBody.content[json] };
  } else if (bodyParameter) {
    body = { required: bodyParameter.required, schema: bodyParameter.schema };
  }

  if (Object.keys(headers).length > 0) {
    properties.headers = {
      type: "object",
      properties: headers,
      additionalProperties: false,
      ...(headerRequired.length > 0 ? { required: [...headerRequired].sort() } : {}),
    };
    if (headerRequired.length > 0) required.push("headers");
  }
  if (body) {
    properties.body = body.schema === undefined ? {} : schemaOf(body.schema, scope);
    if (body.required) required.push("body");
  }

  const inputSchema: Record<string, unknown> = {
    type: "object",
    properties,
    additionalProperties: false,
    ...(required.length > 0 ? { required: [...required] } : {}),
    ...(scope.defs.size > 0 ? { $defs: sortedDefs(scope.defs) } : {}),
  };
  const call: RestCall = { method, path: op.path, arguments: wire, body: body !== null };
  const summary = op.summary?.trim();
  const description = `${summary ? `${summary} ` : ""}(${method} ${op.path})`;
  return {
    description: description.slice(0, TOOL_DESCRIPTION_MAX),
    inputSchema,
    rest: call,
  };
}

/** The JSON media type to send a tool's `body` as, or `null` when the operation has none. */
function jsonMedia(types: string[]): string | null {
  return types.find((type) => type === "application/json") ?? types.find((type) => /\+json$/i.test(type)) ?? null;
}

// ------------------------------------------------------------------------------- schemas

interface SchemaScope {
  components: Record<string, unknown> | undefined;
  /** Referenced component schemas, rewritten to `#/$defs/…`, keyed by their component name. */
  defs: Map<string, unknown>;
  /** A schema the gateway cannot validate: its arguments are accepted as any value. */
  unsupported: boolean;
}

/**
 * A parameter's or body's schema, self-contained: every `$ref` into the document is copied under
 * `$defs` and rewritten to point there, transitively, so the tool's schema stands alone. An
 * unsupported operation keeps its argument names and requiredness but accepts any value.
 */
function schemaOf(schema: unknown, scope: SchemaScope): unknown {
  if (scope.unsupported) return {};
  if (schema === undefined) return {};
  return rewrite(schema, scope);
}

function rewrite(node: unknown, scope: SchemaScope): unknown {
  if (Array.isArray(node)) return node.map((item) => rewrite(item, scope));
  if (!node || typeof node !== "object") return node;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
    if (key === "$ref" && typeof value === "string") {
      const name = componentName(value);
      define(name, value, scope);
      out.$ref = `#/$defs/${encodePointer(name)}`;
    } else {
      out[key] = rewrite(value, scope);
    }
  }
  return out;
}

/** Copies one component into `$defs`, once. The placeholder stops a cycle from recursing forever. */
function define(name: string, ref: string, scope: SchemaScope): void {
  if (scope.defs.has(name)) return;
  scope.defs.set(name, null);
  const source = componentSource(ref, scope.components);
  if (source === undefined || source === null || typeof source !== "object") {
    throw new Refused(`it refers to the schema ${name}, which the document does not declare`);
  }
  scope.defs.set(name, rewrite(source, scope));
}

/**
 * The component a local reference names. Only the two places a document keeps shared schemas are
 * followed: `#/components/schemas/…` (OpenAPI 3) and `#/definitions/…` (Swagger 2.0). Anything else
 * points outside what the model carries, and is refused rather than guessed.
 */
function componentName(ref: string): string {
  for (const prefix of ["#/components/schemas/", "#/definitions/"]) {
    if (ref.startsWith(prefix)) return decodePointer(ref.slice(prefix.length));
  }
  throw new Refused(`it refers to ${ref}, which is outside the document's schemas`);
}

function componentSource(ref: string, components: Record<string, unknown> | undefined): unknown {
  if (!components) return undefined;
  const name = componentName(ref);
  if (ref.startsWith("#/definitions/")) {
    return (components.definitions as Record<string, unknown> | undefined)?.[name];
  }
  const schemas = (components.components as { schemas?: Record<string, unknown> } | undefined)?.schemas;
  return schemas?.[name];
}

function decodePointer(segment: string): string {
  return segment.replace(/~1/g, "/").replace(/~0/g, "~");
}

function encodePointer(name: string): string {
  return name.replace(/~/g, "~0").replace(/\//g, "~1");
}

function sortedDefs(defs: Map<string, unknown>): Record<string, unknown> {
  return Object.fromEntries([...defs.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

// ------------------------------------------------------------------------------- names

/**
 * The operation id, sanitized to a tool name. A character outside the pattern becomes `_`, the name
 * is cut to 64 characters, and a collision takes the next free `_2`, `_3`… so the same model always
 * names its tools the same way.
 */
function uniqueName(operationId: string, taken: Set<string>): string {
  const base = operationId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64) || "operation";
  if (!taken.has(base)) return base;
  for (let n = 2; ; n++) {
    const suffix = `_${n}`;
    const candidate = `${base.slice(0, 64 - suffix.length)}${suffix}`;
    if (!taken.has(candidate)) return candidate;
  }
}
