-- observed_since bounds only the current uninterrupted segment. Credit survives a new segment.
ALTER TABLE gateway_instance ADD COLUMN complete_before INTEGER;
ALTER TABLE gateway_instance ADD COLUMN verified_epoch INTEGER;
ALTER TABLE gateway_instance ADD COLUMN verified_local INTEGER;
ALTER TABLE gateway_instance ADD COLUMN poll_seq INTEGER NOT NULL DEFAULT 0;
UPDATE gateway_instance SET observed_since=NULL;

ALTER TABLE usage_activity ADD COLUMN quiet_ms INTEGER NOT NULL DEFAULT 0;
ALTER TABLE usage_activity ADD COLUMN through_ms INTEGER NOT NULL DEFAULT 0;
ALTER TABLE usage_activity ADD COLUMN grace_ms INTEGER NOT NULL DEFAULT 0;
ALTER TABLE usage_activity ADD COLUMN warned_last_used INTEGER;
ALTER TABLE usage_activity ADD COLUMN delivered_ms INTEGER;
ALTER TABLE usage_activity ADD COLUMN confirmed_ms INTEGER;
ALTER TABLE usage_activity ADD COLUMN revision_epoch INTEGER NOT NULL DEFAULT 0;
ALTER TABLE usage_activity ADD COLUMN published_ms INTEGER;
UPDATE usage_activity SET published_ms=(SELECT CAST(unixepoch(min(released_at),'subsec')*1000 AS INTEGER)
  FROM release WHERE resource_id=usage_activity.id) WHERE kind='api';

-- Schema 40's simulated deliveries do not authorize any future enforcement.
UPDATE usage_activity SET warned=CASE WHEN suspended IS NOT NULL THEN warned END,
  warned_last_used=CASE WHEN last_used+60000<=warned THEN last_used END,
  deadline=NULL,final_notice=NULL,notice_id=NULL WHERE warned IS NOT NULL;

CREATE TRIGGER usage_first_release AFTER INSERT ON release WHEN NEW.state='converged' BEGIN
  UPDATE usage_activity SET published_ms=CAST(unixepoch(NEW.released_at,'subsec')*1000 AS INTEGER)
    WHERE id=NEW.resource_id AND kind='api' AND published_ms IS NULL;
END;
CREATE TRIGGER usage_credit_reset AFTER UPDATE OF since_ms,last_used ON usage_activity
WHEN NEW.since_ms<>OLD.since_ms OR NEW.last_used IS NOT OLD.last_used BEGIN
  UPDATE usage_activity SET quiet_ms=0,grace_ms=0,
    through_ms=CASE WHEN NEW.since_ms<>OLD.since_ms THEN NEW.since_ms ELSE through_ms END,
    confirmed_ms=CASE WHEN NEW.since_ms=OLD.since_ms THEN confirmed_ms END,
    delivered_ms=CASE WHEN NEW.since_ms=OLD.since_ms THEN delivered_ms END
    WHERE kind=NEW.kind AND id=NEW.id;
END;

-- No surviving peer may fill in the retired instance's blind interval.
CREATE TRIGGER usage_retired AFTER UPDATE OF revoked_at ON gateway_instance
WHEN NEW.revoked_at IS NOT OLD.revoked_at BEGIN
  UPDATE gateway_instance SET observed_since=NULL WHERE target_id=OLD.target_id;
END;
CREATE TRIGGER usage_removed AFTER DELETE ON gateway_instance WHEN OLD.revoked_at IS NULL BEGIN
  UPDATE gateway_instance SET observed_since=NULL WHERE target_id=OLD.target_id;
END;
CREATE TRIGGER usage_pause AFTER UPDATE OF paused ON target WHEN NEW.paused<>OLD.paused BEGIN
  UPDATE gateway_instance SET observed_since=NULL WHERE target_id=NEW.id;
END;

-- Bind review to all revision writes, including draft edits and pruning, without hashing uploads on read.
CREATE TRIGGER usage_revision_insert AFTER INSERT ON revision BEGIN
  UPDATE usage_activity SET revision_epoch=revision_epoch+1 WHERE kind='api' AND id=NEW.resource_id;
END;
CREATE TRIGGER usage_revision_update AFTER UPDATE ON revision BEGIN
  UPDATE usage_activity SET revision_epoch=revision_epoch+1 WHERE kind='api' AND id=NEW.resource_id;
END;
CREATE TRIGGER usage_revision_delete AFTER DELETE ON revision BEGIN
  UPDATE usage_activity SET revision_epoch=revision_epoch+1 WHERE kind='api' AND id=OLD.resource_id;
END;
