-- Also installed once on a separate metrics store. Keep the sum exact through retention and retries.
DROP INDEX IF EXISTS telemetry_requests;
CREATE TABLE resource_requests(resource_id TEXT PRIMARY KEY, n INTEGER NOT NULL) WITHOUT ROWID;
INSERT INTO resource_requests SELECT resource_id,sum(count) FROM telemetry_rollup GROUP BY resource_id;
CREATE TRIGGER requests_insert AFTER INSERT ON telemetry_rollup BEGIN
  INSERT INTO resource_requests VALUES(NEW.resource_id,NEW.count)
    ON CONFLICT(resource_id) DO UPDATE SET n=n+NEW.count;
END;
CREATE TRIGGER requests_delete AFTER DELETE ON telemetry_rollup BEGIN
  UPDATE resource_requests SET n=n-OLD.count WHERE resource_id=OLD.resource_id;
  DELETE FROM resource_requests WHERE resource_id=OLD.resource_id AND n=0;
END;
CREATE TRIGGER requests_update AFTER UPDATE OF count,resource_id ON telemetry_rollup BEGIN
  UPDATE resource_requests SET n=n-OLD.count WHERE resource_id=OLD.resource_id;
  INSERT INTO resource_requests VALUES(NEW.resource_id,NEW.count)
    ON CONFLICT(resource_id) DO UPDATE SET n=n+NEW.count;
  DELETE FROM resource_requests WHERE resource_id=OLD.resource_id AND n=0;
END;
