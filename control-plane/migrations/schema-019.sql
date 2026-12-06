-- ---------------------------------------------------------------------------------------------
-- v19 — what nothing reads is not kept, and what the runner filters on is indexed.
--
-- `applied` was the design's "what the target actually has" (schema.sql). The reconcile job and the
-- operation spine wrote a row per gateway on every publish, and nothing ever read one: what a
-- gateway has is the digest its replicas report (`gateway_instance.config_digest`), compared with
-- the document the control plane builds, and what is live is `release`. A second answer to a
-- question already answered is a second thing to keep in step, so the table goes, and with it the
-- `applied_digest` / `compiler_version` pair that existed only to fill it.
--
-- The columns below were each written and never read:
--
--   kafka_topic.proxy_enabled        replaced by the existence of the topic's API (schema-016)
--   resource.derived_from            never written at all since v1
--   gateway_instance.last_ip         `X-Forwarded-For` as the proxy happened to send it; shown nowhere
--   policy_entry.seeded_at           always equal to `updated_at` on the row that carried it
--   subscription.decision_reason     the reason is in the SkoNET event's result, where it is shown
--   target.config_json               a boot-time copy of TARGETS_FILE's `config`, which is read from the file
--   session.roles_json               a login-time snapshot, kept as "audit"; but a session row is
--   session.applications_json        pruned as not evidence, and the audit log is the record
--
-- Plain DROP COLUMN, as schema-012: none of them is in a key, an index, a trigger or a view.
--
-- `resource_family` indexed exactly the columns of the table's UNIQUE constraint, in the same
-- order, so SQLite kept two identical b-trees and consulted one.
-- ---------------------------------------------------------------------------------------------

DROP TABLE applied;

ALTER TABLE kafka_topic      DROP COLUMN proxy_enabled;
ALTER TABLE resource         DROP COLUMN derived_from;
ALTER TABLE gateway_instance DROP COLUMN last_ip;
ALTER TABLE policy_entry     DROP COLUMN seeded_at;
ALTER TABLE subscription     DROP COLUMN decision_reason;
ALTER TABLE target           DROP COLUMN config_json;
ALTER TABLE session          DROP COLUMN roles_json;
ALTER TABLE session          DROP COLUMN applications_json;

DROP INDEX resource_family;

-- The spine's `earlier` guard runs once per pending operation, per tick, keyed on the API and stage.
CREATE INDEX operation_by_key ON operation(resource_id, environment);
-- The outbox's due scan, the same shape as `operation_pending`.
CREATE INDEX integration_event_pending ON integration_event(state, next_attempt_at);
-- A topic's playground records, read per partition.
CREATE INDEX kafka_message_by_partition ON kafka_message(topic_id, partition_no);
