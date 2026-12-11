-- ---------------------------------------------------------------------------------------------
-- v25 — the shared Kafka proxy's route is rendered again when a topic's grants change.
--
-- The shared proxy admits a record only from one of the topic's writers (kafka-rest-proxy, "The
-- shared proxy produces only for a topic's writers"), and the configuration build writes those
-- writers into its route from `kafka_access` (config-build.ts, `kafkaWriters`). A cached document
-- is kept until the epoch moves (schema-020) and a cached route until a mark names its resource
-- (schema-022), and neither moved for a grant, so a grant activated or revoked would have reached
-- the gateways only with the next unrelated change. These triggers move the epoch and mark the
-- shared proxy — every resource whose `platform_role` is `kafka-proxy`, of which there is one — on
-- every write to a grant.
--
-- Triggers only; no table is rebuilt, so the runner does not need to toggle foreign keys.
-- ---------------------------------------------------------------------------------------------

CREATE TRIGGER mark_kafka_access_insert AFTER INSERT ON kafka_access BEGIN
  UPDATE gateway_config_epoch SET epoch = epoch + 1 WHERE singleton = 1;
  -- An upsert after a SELECT needs that SELECT to have a WHERE, or SQLite reads the ON as a join's.
  INSERT INTO gateway_config_mark (scope, seq)
    SELECT 'resource:' || id, (SELECT COALESCE(MAX(seq), 0) + 1 FROM gateway_config_mark)
      FROM resource WHERE platform_role = 'kafka-proxy' AND true
    ON CONFLICT (scope) DO UPDATE SET seq = excluded.seq;
END;

CREATE TRIGGER mark_kafka_access_update AFTER UPDATE ON kafka_access BEGIN
  UPDATE gateway_config_epoch SET epoch = epoch + 1 WHERE singleton = 1;
  INSERT INTO gateway_config_mark (scope, seq)
    SELECT 'resource:' || id, (SELECT COALESCE(MAX(seq), 0) + 1 FROM gateway_config_mark)
      FROM resource WHERE platform_role = 'kafka-proxy' AND true
    ON CONFLICT (scope) DO UPDATE SET seq = excluded.seq;
END;

CREATE TRIGGER mark_kafka_access_delete AFTER DELETE ON kafka_access BEGIN
  UPDATE gateway_config_epoch SET epoch = epoch + 1 WHERE singleton = 1;
  INSERT INTO gateway_config_mark (scope, seq)
    SELECT 'resource:' || id, (SELECT COALESCE(MAX(seq), 0) + 1 FROM gateway_config_mark)
      FROM resource WHERE platform_role = 'kafka-proxy' AND true
    ON CONFLICT (scope) DO UPDATE SET seq = excluded.seq;
END;
