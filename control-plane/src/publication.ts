import type { App } from "./router.ts";
import { effectiveDocument } from "./globals.ts";
import { nginxErrors } from "./nginx.ts";
import { GatewayConfigCache } from "./gateway-config-cache.ts";
import { documentBytes, MAX_DOCUMENT_BYTES } from "./config-chunks.ts";
import type { GatewayConfig } from "../../shared/config-doc.ts";

type Reader = ReturnType<typeof GatewayConfigCache.publication>;
const writers = new WeakMap<App, { environment: string; read: Reader }>();

// A read worker cannot observe uncommitted placements. Keep one private incremental
// renderer for the writer's most recent environment. Reuse it only after successful
// outer commits. A rollback could otherwise reuse a sequence number for another edit.
export function publication<T>(
  app: App,
  environment: string,
  apply: (checks: { validate: (resourceId: string) => void; environmentConfig: () => GatewayConfig }) => T,
  limit = MAX_DOCUMENT_BYTES,
): T {
  const { db } = app;
  const previous = writers.get(app);
  writers.delete(app);
  const nested = db.inTransaction;
  const read =
    !nested && previous?.environment === environment
      ? previous.read
      : GatewayConfigCache.publication(db, app.kek, app.config, app.config.configVerify);
  const result = db.transaction(() =>
    apply({
      environmentConfig: () => read(environment),
      validate(resourceId) {
        const placements = db
          .query<{ id: string; name: string }, [string, string]>(
            "SELECT t.id,t.name FROM route_gateway g JOIN target t ON t.id=g.target_id WHERE g.environment=? AND g.resource_id=?",
          )
          .all(environment, resourceId);
        if (!placements.length) return;
        const resource = db.query<{ kind: string }, [string]>("SELECT kind FROM resource WHERE id=?").get(resourceId)!;
        const errors = nginxErrors(app.config, environment, placements.map(t => t.name), resource.kind,
          effectiveDocument(db, resourceId, environment));
        if (errors.length) throw new Error(errors.join("; "));
        for (const target of placements) {
          const size = documentBytes(read(environment, target.id));
          const max = Math.min(limit, MAX_DOCUMENT_BYTES);
          if (size > max)
            throw Error(
              "Gateway " +
                target.name +
                " requires " +
                size +
                " bytes, above " +
                max +
                ". Partition routes before publication.",
            );
        }
      },
    }),
  )();
  if (!nested) writers.set(app, { environment, read });
  return result;
}
