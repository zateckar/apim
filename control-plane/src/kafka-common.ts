import { notFound, type Ctx } from "./router.ts";
import { type TopicRow } from "./kafka-proxy.ts";

export interface AccessRow {
  id: string;
  topic_id: string;
  application_id: string;
  purpose: string;
  state: string;
  requested_by: string;
  decision_by: string | null;
  created_at: string;
  principal: string | null;
  auth_type: string | null;
  operation: string;
  group_id: string | null;
  request_id: string | null;
  /** 1 when this DESCRIBE or DELETE came with its parent in its request (migration 29). */
  companion: number;
}

export function topic(ctx: Ctx): TopicRow {
  const t = ctx.app.db.query<TopicRow, [string]>("SELECT * FROM kafka_topic WHERE id=?").get(ctx.params.id!);
  if (!t) throw notFound("topic not found");
  return t;
}

export function label(environment: string): string {
  return environment.toUpperCase();
}
