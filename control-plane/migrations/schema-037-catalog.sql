-- Environment scans use usage_by_update. The window end is a function of
-- both start and period, so the former start index did not serve expiry.
DROP INDEX usage_by_window;

-- A compiled revision with no schema carries the empty sentinel. It can
-- never match an actual content digest. Use the same predicate on every probe.
DROP INDEX revision_by_artifact_resource;
CREATE INDEX revision_by_artifact_resource ON revision(artifact_digest,resource_id)
  WHERE artifact_digest <> '';
DROP TRIGGER mark_artifact_insert;
DROP TRIGGER mark_artifact_update;
DROP TRIGGER mark_artifact_delete;
CREATE TRIGGER mark_artifact_insert AFTER INSERT ON artifact BEGIN
  INSERT INTO gateway_config_mark (scope, seq)
    SELECT 'resource:' || resource_id, (SELECT COALESCE(MAX(seq), 0) + 1 FROM gateway_config_mark)
      FROM revision WHERE artifact_digest = NEW.digest AND artifact_digest <> ''
    ON CONFLICT (scope) DO UPDATE SET seq = excluded.seq;
END;
CREATE TRIGGER mark_artifact_update AFTER UPDATE ON artifact BEGIN
  INSERT INTO gateway_config_mark (scope, seq)
    SELECT 'resource:' || resource_id, (SELECT COALESCE(MAX(seq), 0) + 1 FROM gateway_config_mark)
      FROM revision WHERE artifact_digest = OLD.digest AND artifact_digest <> ''
    ON CONFLICT (scope) DO UPDATE SET seq = excluded.seq;
  INSERT INTO gateway_config_mark (scope, seq)
    SELECT 'resource:' || resource_id, (SELECT COALESCE(MAX(seq), 0) + 1 FROM gateway_config_mark)
      FROM revision WHERE artifact_digest = NEW.digest AND artifact_digest <> ''
    ON CONFLICT (scope) DO UPDATE SET seq = excluded.seq;
END;
CREATE TRIGGER mark_artifact_delete AFTER DELETE ON artifact BEGIN
  INSERT INTO gateway_config_mark (scope, seq)
    SELECT 'resource:' || resource_id, (SELECT COALESCE(MAX(seq), 0) + 1 FROM gateway_config_mark)
      FROM revision WHERE artifact_digest = OLD.digest AND artifact_digest <> ''
    ON CONFLICT (scope) DO UPDATE SET seq = excluded.seq;
END;

-- FTS5 cannot seek by an UNINDEXED resource_id. Give each projection a
-- durable integer key independent of the resource table's implicit rowid.
CREATE TABLE resource_search_key (
  docid INTEGER PRIMARY KEY,
  resource_id TEXT NOT NULL UNIQUE REFERENCES resource(id) ON DELETE CASCADE
);
INSERT INTO resource_search_key(docid,resource_id)
  SELECT MAX(f.rowid), f.resource_id FROM resource_fts f JOIN resource r ON r.id=f.resource_id
  GROUP BY f.resource_id;
DELETE FROM resource_fts WHERE rowid NOT IN (SELECT docid FROM resource_search_key);
CREATE TRIGGER remove_search_projection AFTER DELETE ON resource_search_key BEGIN
  DELETE FROM resource_fts WHERE rowid=OLD.docid;
END;

-- Both serving states project the same document. Confirming activation or
-- finishing withdrawal must not decrypt the environment's keys a second time.
-- Kafka picks the oldest platform credential, so its order also matters.
DROP TRIGGER config_subscription_update;
CREATE TRIGGER config_subscription_update AFTER UPDATE ON subscription
WHEN OLD.environment IS NOT NEW.environment
  OR (OLD.state IN ('activating','active')) <> (NEW.state IN ('activating','active'))
  OR (NEW.state IN ('activating','active') AND (
    OLD.id IS NOT NEW.id OR OLD.application_id IS NOT NEW.application_id
    OR OLD.product_id IS NOT NEW.product_id
    OR OLD.primary_key_enc IS NOT NEW.primary_key_enc
    OR OLD.secondary_key_enc IS NOT NEW.secondary_key_enc
    OR OLD.primary_key_expired_at IS NOT NEW.primary_key_expired_at
    OR OLD.secondary_key_expired_at IS NOT NEW.secondary_key_expired_at
    OR (NEW.application_id='platform' AND OLD.created_at IS NOT NEW.created_at)))
BEGIN
  INSERT INTO gateway_local_epoch SELECT OLD.environment,1,1 WHERE OLD.environment IS NOT NEW.environment
    ON CONFLICT(environment) DO UPDATE SET epoch=epoch+1,subscriptions=subscriptions+1;
  INSERT INTO gateway_local_epoch VALUES(NEW.environment,1,1)
    ON CONFLICT(environment) DO UPDATE SET epoch=epoch+1,subscriptions=subscriptions+1;
END;
