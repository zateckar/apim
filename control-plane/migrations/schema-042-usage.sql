-- Chart silence was never authoritative. Keep positives and actual overlays,
-- retire pre-upgrade warnings and start fresh dedicated observation.
ALTER TABLE gateway_instance ADD COLUMN usage_ready INTEGER NOT NULL DEFAULT 0;
ALTER TABLE gateway_instance ADD COLUMN usage_checked INTEGER NOT NULL DEFAULT 0;
ALTER TABLE gateway_instance ADD COLUMN usage_offered INTEGER NOT NULL DEFAULT 0;
UPDATE gateway_instance SET observed_since=NULL,complete_before=NULL;
ALTER TABLE usage_activity ADD COLUMN check_id INTEGER;
UPDATE usage_activity SET quiet_ms=0,through_ms=0,grace_ms=0,
  warned=CASE WHEN suspended IS NOT NULL THEN warned END,
  deadline=NULL,final_notice=NULL,confirmed_ms=NULL,delivered_ms=NULL,notice_id=NULL;
CREATE TABLE usage_generation (id INTEGER PRIMARY KEY CHECK(id=1),generation INTEGER NOT NULL);
INSERT INTO usage_generation VALUES(1,0);
CREATE TABLE usage_receipt (
  instance_id TEXT NOT NULL REFERENCES gateway_instance(id) ON DELETE CASCADE,
  run TEXT NOT NULL, seq INTEGER NOT NULL, PRIMARY KEY(instance_id,run)
) WITHOUT ROWID;
CREATE TABLE usage_hold (
  target_id TEXT PRIMARY KEY REFERENCES target(id) ON DELETE CASCADE,
  incident TEXT NOT NULL, at_ms INTEGER NOT NULL
);
CREATE TRIGGER usage_check_reset AFTER UPDATE OF notice_id,last_used,since_ms ON usage_activity
WHEN NEW.check_id IS NOT NULL AND (NEW.notice_id IS NOT OLD.notice_id OR
  NEW.last_used IS NOT OLD.last_used OR NEW.since_ms<>OLD.since_ms) BEGIN
  UPDATE usage_activity SET check_id=NULL WHERE kind=NEW.kind AND id=NEW.id;
END;

-- Remember associations at removal, without copying the entire configuration on every poll.
-- Both deletion orders retain the intersection that existed while serving the old document.
CREATE TABLE usage_history (
  target_id TEXT NOT NULL REFERENCES target(id) ON DELETE CASCADE,
  environment TEXT NOT NULL, api TEXT NOT NULL, product TEXT NOT NULL,
  PRIMARY KEY(target_id,environment,api,product)
) WITHOUT ROWID;
CREATE TRIGGER usage_old_route BEFORE DELETE ON route_gateway BEGIN
  INSERT OR IGNORE INTO usage_history VALUES(OLD.target_id,OLD.environment,OLD.resource_id,'');
  INSERT OR IGNORE INTO usage_history SELECT OLD.target_id,OLD.environment,OLD.resource_id,product_id
    FROM product_member WHERE resource_id=OLD.resource_id;
END;
CREATE TRIGGER usage_old_membership BEFORE DELETE ON product_member BEGIN
  INSERT OR IGNORE INTO usage_history SELECT target_id,environment,OLD.resource_id,OLD.product_id
    FROM route_gateway WHERE resource_id=OLD.resource_id;
END;

-- A placement or membership edit cannot bypass an outstanding review.
CREATE TABLE usage_affected (
  kind TEXT NOT NULL, id TEXT NOT NULL, target_id TEXT NOT NULL REFERENCES usage_hold(target_id) ON DELETE CASCADE,
  PRIMARY KEY(kind,id,target_id), FOREIGN KEY(kind,id) REFERENCES usage_activity(kind,id) ON DELETE CASCADE
) WITHOUT ROWID;
CREATE TRIGGER usage_loss AFTER INSERT ON usage_hold BEGIN
  INSERT OR IGNORE INTO usage_affected
    SELECT DISTINCT u.kind,u.id,NEW.target_id FROM usage_activity u JOIN (
      SELECT resource_id AS api,environment FROM route_gateway WHERE target_id=NEW.target_id
      UNION SELECT api,environment FROM usage_history WHERE target_id=NEW.target_id
    ) g ON g.api=u.id WHERE u.kind='api';
  INSERT OR IGNORE INTO usage_affected
    SELECT DISTINCT u.kind,u.id,NEW.target_id FROM usage_activity u JOIN subscription s ON s.id=u.id JOIN (
      SELECT m.product_id AS product,g.environment FROM route_gateway g JOIN product_member m ON m.resource_id=g.resource_id
        WHERE g.target_id=NEW.target_id
      UNION SELECT product,environment FROM usage_history WHERE target_id=NEW.target_id
    ) p ON p.product=s.product_id AND p.environment=s.environment WHERE u.kind='subscription';
END;
