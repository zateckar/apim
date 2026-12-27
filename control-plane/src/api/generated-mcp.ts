import { textField } from "../errors.ts";
import { readSource, type StoredText } from "../revision-source.ts";
/**
 * An MCP server generated from a REST API (mcp-from-rest).
 *
 * The publisher names a REST API they own and gets an MCP server whose tools are that API's operations
 * (`shared/mcp-rest.ts` says how). The server is an ordinary `mcp` resource with its own revision,
 * routes, policy, releases and product, so everything downstream works unchanged. What differs is its
 * definition: it is derived, so it is written here and never uploaded, and it follows its source only
 * when someone asks — `regenerate` — which is the same decision a publisher makes for a new upload.
 */
import { API_VERSION_PATTERN } from "../../../shared/types.ts";
import type { ApiModel, McpTool } from "../../../shared/types.ts";
import type { ConfigOperation } from "../../../shared/config-doc.ts";
import { deriveTools, generatedBinding, generatedModel, type ToolReport } from "../../../shared/mcp-rest.ts";
import { domainError } from "../../../shared/domains.ts";
import { writeAudit } from "../audit.ts";
import { newId, nowIso } from "../db.ts";
import { reindexResource } from "../search.ts";
import { badRequest, conflict, json, owner, readJson, requireUser, Router, type Ctx } from "../router.ts";
import { assertName, generatedFromOf, getResource, type GeneratedFrom, type ResourceRow } from "./common.ts";
import { resourceView, storeRevision, type RevisionSource } from "./resources.ts";

/** The REST revision a server is derived from: its number, its id, and what its operations are. */
interface RestSource {
  id: string;
  rev: number;
  model: ApiModel;
  /** The schema state per operation id, from the revision's index (`ok`, `no-schema`, …). */
  schemaStates: Record<string, string>;
}

/**
 * The REST API's latest revision, read as the source of a derivation. Refused rather than guessed
 * when there is none to read: a server cannot be generated from an API nobody has defined yet, and a
 * pruned revision has had its definition removed on purpose.
 */
function restSource(ctx: Ctx, rest: ResourceRow): RestSource {
  if (rest.kind !== "rest") {
    throw badRequest(
      `${rest.name} is a ${rest.kind} API. An MCP server can only be generated from a REST API; ` +
        "a SOAP, MCP or A2A API already has its own contract.",
    );
  }
  const row = ctx.app.db
    .query<{ id: string; rev: number; model: StoredText; index_json: StoredText | null; pruned_at: string | null }, [string]>(
      "SELECT id, rev, model, index_json, pruned_at FROM revision WHERE resource_id = ? ORDER BY rev DESC LIMIT 1",
    )
    .get(rest.id);
  if (!row) {
    throw conflict(`${rest.name} has no revision yet. Publish its definition before generating an MCP server from it`);
  }
  if (row.pruned_at) {
    throw conflict(
      `${rest.name} revision ${row.rev} was pruned on ${row.pruned_at}, so its operations are no longer ` +
        "stored. Upload a new revision of the REST API first",
    );
  }
  const schemaStates: Record<string, string> = {};
  for (const operation of (row.index_json ? JSON.parse(readSource(row.index_json)) : []) as ConfigOperation[]) {
    schemaStates[operation.id] = operation.schemaState;
  }
  return { id: row.id, rev: row.rev, model: JSON.parse(readSource(row.model)) as ApiModel, schemaStates };
}

/**
 * The operations a publisher chose, validated against the REST revision. Absent or `null` is every
 * operation, which is the default and the one that follows the REST API as it grows.
 */
function readSelection(raw: unknown, rest: RestSource, restName: string): string[] | null {
  if (raw === undefined || raw === null) return null;
  if (!Array.isArray(raw) || !raw.every((entry): entry is string => typeof entry === "string")) {
    throw badRequest("operationIds: expected an array of operation ids");
  }
  const ids = [...new Set(raw.map((entry) => entry.trim()).filter(Boolean))].sort();
  if (ids.length === 0) {
    throw badRequest("operationIds: choose at least one operation, or leave it out for all of them");
  }
  const known = new Set(rest.model.operations.map((operation) => operation.operationId));
  const unknown = ids.filter((id) => !known.has(id));
  if (unknown.length > 0) {
    throw badRequest(
      `operationIds: ${unknown.join(", ")} ${unknown.length === 1 ? "is not an operation" : "are not operations"} ` +
        `of ${restName}`,
    );
  }
  return ids;
}

/** Why a selection that derived no tools derived none, named per operation for the publisher. */
function refusalsOf(reports: ToolReport[]): string {
  return reports
    .filter((report) => report.reason)
    .map((report) => `${report.operationId}: ${report.reason}`)
    .join("; ");
}

/** The revision's provenance: copied from the REST revision it was derived from, by id. */
function provenanceOf(source: RestSource): Pick<RevisionSource, "provenance" | "provenanceDetail"> {
  return { provenance: "copied", provenanceDetail: `revision:${source.id}` };
}

export function registerGeneratedMcpRoutes(router: Router): void {
  /**
   * Creates an MCP server from a REST API the caller can change, with revision 1 already written.
   *
   * The server belongs to the REST API's application, so the owner rule is the REST API's. Its address
   * defaults to the REST API's domain and version; a publisher who wants it elsewhere says so. Routes,
   * policy and release are the ordinary commands, so nothing here makes a consumer able to call it.
   */
  router.add(
    "POST",
    "/api/resources/:restId/mcp-servers",
    owner("create an MCP server from this API", (ctx) => getResource(ctx, ctx.params.restId!).application_id),
    async (ctx) => {
      const user = requireUser(ctx);
      const rest = getResource(ctx, ctx.params.restId!);
      const body = await readJson<{
        name?: string;
        apiVersion?: string;
        operationIds?: unknown;
        domain?: string | null;
        subdomain?: string | null;
      }>(ctx);
      const source = restSource(ctx, rest);
      const name = assertName(body.name);
      const apiVersion = (body.apiVersion ?? rest.api_version).trim();
      if (!API_VERSION_PATTERN.test(apiVersion)) {
        throw badRequest("apiVersion: use v followed by a positive integer, for example v1 or v2");
      }
      const domain = body.domain === undefined ? rest.domain : textField(body.domain, "domain") || null;
      const subdomain = body.subdomain === undefined ? rest.subdomain : textField(body.subdomain, "subdomain") || null;
      if (!domain) {
        throw badRequest("domain: required, because a published API's address starts with its domain");
      }
      const problem = domainError(domain, subdomain);
      if (problem) throw badRequest(problem);

      const selection = readSelection(body.operationIds, source, rest.name);
      const derived = deriveTools(source.model, { selection, schemaStates: source.schemaStates });
      if (derived.tools.length === 0) {
        throw badRequest(`no operation of ${rest.name} can become a tool: ${refusalsOf(derived.reports) || "none declared"}`);
      }
      const marker: GeneratedFrom = { from: "rest", resourceId: rest.id, revision: source.rev, operationIds: selection };
      const id = newId("res");
      const at = nowIso();

      const created = ctx.app.db.transaction(() => {
        try {
          ctx.app.db.run(
            `INSERT INTO resource (id, kind, name, application_id, api_version, lifecycle, domain, subdomain,
                                   created_at, updated_at, generated_from)
             VALUES (?, 'mcp', ?, ?, ?, 'active', ?, ?, ?, ?, ?)`,
            [id, name, rest.application_id, apiVersion, domain, subdomain, at, at, JSON.stringify(marker)],
          );
        } catch (err) {
          if (String(err).includes("UNIQUE")) {
            throw conflict(`this application already has an API named ${name} at version ${apiVersion}`);
          }
          throw err;
        }
        const row = getResource(ctx, id);
        const written = storeRevision(
          ctx,
          row,
          revisionOf(source, name, apiVersion, derived.tools, rest),
          "revision.create",
        );
        return written;
      })();

      writeAudit(ctx.app.db, {
        actor: user.id,
        action: "resource.generate",
        subject: `resource:${id}`,
        outcome: "ok",
        detail: {
          from: rest.id,
          restRevision: source.rev,
          tools: derived.tools.map((tool) => tool.name),
          refused: derived.reports.filter((report) => report.reason).map((report) => report.operationId),
        },
      });
      reindexResource(ctx.app.db, id);
      return json(
        {
          ...resourceView(ctx, getResource(ctx, id)),
          revision: created.body,
          reports: derived.reports,
        },
        { status: 201 },
      );
    },
  );
}

/**
 * Regenerates a generated server from its REST API's latest revision: a new **unreleased** revision of
 * the server when the derived tools changed, the same revision back when they did not. The server's
 * operation selection is kept, so a server that follows the API ("all of them") gains the new operation
 * and one that names its operations does not. A dropped operation is reported, not silently kept.
 */
export function regenerateGenerated(ctx: Ctx, row: ResourceRow): Response {
  const marker = generatedFromOf(row)!;
  const rest = ctx.app.db
    .query<ResourceRow, [string]>("SELECT * FROM resource WHERE id = ?")
    .get(marker.resourceId);
  if (!rest) {
    throw conflict(
      `the REST API ${marker.resourceId} this server was generated from no longer exists, so there is ` +
        "nothing to derive it from. Delete this server, or generate a new one from another REST API",
    );
  }
  const source = restSource(ctx, rest);
  const known = new Set(source.model.operations.map((operation) => operation.operationId));
  const removed = (marker.operationIds ?? []).filter((id) => !known.has(id));
  const derived = deriveTools(source.model, {
    selection: marker.operationIds,
    schemaStates: source.schemaStates,
  });
  if (derived.tools.length === 0) {
    throw conflict(
      `none of the operations this server exposes remains in ${rest.name}` +
        (removed.length > 0 ? ` (removed: ${removed.join(", ")})` : ""),
    );
  }
  const written = ctx.app.db.transaction(() => {
    const result = storeRevision(
      ctx,
      row,
      revisionOf(source, row.name, row.api_version, derived.tools, rest),
      "revision.regenerate",
    );
    // Recorded whether or not the tools changed: the question "which REST revision is this derived
    // from" is answered by the marker, and a regeneration that found nothing new still answers it.
    const next: GeneratedFrom = { ...marker, revision: source.rev };
    ctx.app.db.run("UPDATE resource SET generated_from = ? WHERE id = ?", [JSON.stringify(next), row.id]);
    return result;
  })();
  return json(
    { ...written.body, reports: derived.reports, removed },
    { status: written.status },
  );
}

/**
 * The revision a derivation writes: the MCP manifest it is, the model the rest of the spine reads, and
 * the provenance that says where it came from. `original` is the manifest itself, so an export shows
 * what the gateway will answer, rather than a document nobody wrote.
 */
function revisionOf(
  source: RestSource,
  name: string,
  apiVersion: string,
  tools: McpTool[],
  rest: ResourceRow,
): RevisionSource {
  const binding = generatedBinding(name, apiVersion, tools);
  // Without the REST revision's number, which the provenance and the server's own record carry: it is part
  // of what is digested, so a regeneration that derived the same tools wrote a new revision every time.
  const description =
    `Generated from ${rest.name} ${rest.api_version}: ${tools.length} ` +
    `${tools.length === 1 ? "tool" : "tools"}.`;
  const model = generatedModel(binding, description, source.model.servers);
  return {
    raw: JSON.stringify(binding, null, 2),
    model,
    format: "mcp-manifest",
    discoveredFrom: null,
    ...provenanceOf(source),
  };
}
