import { Database } from "bun:sqlite";
import { GatewayConfigCache } from "./gateway-config-cache.ts";
import { readProjection, type Query } from "./projection-read.ts";
import type { BuildInput } from "./config-build.ts";

declare const self: Worker;
let cache: GatewayConfigCache;
let db: Database;
type Init = {
  path: string;
  kek: Uint8Array;
  input: BuildInput;
  options: ConstructorParameters<typeof GatewayConfigCache>[3];
};
self.onmessage = ({ data }: { data: { init?: Init; id: number; query: Query } }) => {
  const { init, id, query } = data;
  try {
    if (id === 0) {
      db.close();
      self.postMessage({ id: 0 });
      return;
    }
    if (init) {
      db = new Database(init.path, { readonly: true });
      db.exec("PRAGMA busy_timeout=5000");
      cache = new GatewayConfigCache(db, Buffer.from(init.kek), init.input, init.options);
      return;
    }
    const result = readProjection(cache, query);
    result.stamp = cache.stamp(query.environment, query.targetId);
    result.verification = cache.verification;
    self.postMessage({ id, result });
  } catch (error) {
    if (init) throw error;
    self.postMessage({ id, error: String(error) });
  }
};
