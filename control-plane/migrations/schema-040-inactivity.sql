-- The observation clock starts here, even on an upgrade with years of existing grants.
-- Keep it independent of short-lived telemetry and the gateway configuration epochs.
ALTER TABLE gateway_instance ADD COLUMN observed_since INTEGER;

CREATE TABLE usage_activity (
  kind TEXT NOT NULL CHECK(kind IN ('api','subscription')),
  id TEXT NOT NULL,
  since_ms INTEGER NOT NULL DEFAULT (CAST(unixepoch('subsec')*1000 AS INTEGER)),
  last_used INTEGER,
  warned INTEGER,
  suspended INTEGER,
  final_notice INTEGER,
  deadline INTEGER,
  notice_id TEXT,
  PRIMARY KEY(kind,id),
  CHECK(final_notice IS NULL OR (kind='api' AND suspended IS NOT NULL)),
  CHECK(suspended IS NULL OR warned IS NOT NULL)
) WITHOUT ROWID;
CREATE INDEX usage_by_notice ON usage_activity(notice_id) WHERE notice_id IS NOT NULL;

INSERT INTO usage_activity(kind,id) SELECT 'api',id FROM resource WHERE kind IN ('rest','soap');
INSERT INTO usage_activity(kind,id) SELECT 'subscription',id FROM subscription WHERE state='active';

CREATE TRIGGER usage_api_new AFTER INSERT ON resource WHEN NEW.kind IN ('rest','soap') BEGIN
  INSERT INTO usage_activity(kind,id) VALUES('api',NEW.id);
END;
CREATE TRIGGER usage_api_delete AFTER DELETE ON resource BEGIN
  DELETE FROM usage_activity WHERE kind='api' AND id=OLD.id;
END;
CREATE TRIGGER usage_api_transfer AFTER UPDATE OF application_id ON resource WHEN NEW.application_id<>OLD.application_id BEGIN
  -- Transfer never enables a disabled route. Give its new owner a fresh retention period.
  UPDATE usage_activity SET since_ms=CAST(unixepoch('subsec')*1000 AS INTEGER), deadline=NULL,
    final_notice=NULL, notice_id=NULL, warned=CASE WHEN suspended IS NOT NULL THEN warned END,
    suspended=CASE WHEN suspended IS NOT NULL THEN CAST(unixepoch('subsec')*1000 AS INTEGER) END
    WHERE kind='api' AND id=NEW.id;
END;

CREATE TRIGGER usage_grant_new AFTER INSERT ON subscription WHEN NEW.state='active' BEGIN
  INSERT INTO usage_activity(kind,id) VALUES('subscription',NEW.id);
END;
CREATE TRIGGER usage_grant_start AFTER UPDATE OF state ON subscription WHEN NEW.state='active' AND OLD.state<>'active' BEGIN
  INSERT INTO usage_activity(kind,id) VALUES('subscription',NEW.id);
END;
CREATE TRIGGER usage_grant_end AFTER UPDATE OF state ON subscription WHEN NEW.state<>'active' AND OLD.state='active' BEGIN
  DELETE FROM usage_activity WHERE kind='subscription' AND id=OLD.id;
END;
CREATE TRIGGER usage_grant_delete AFTER DELETE ON subscription BEGIN
  DELETE FROM usage_activity WHERE kind='subscription' AND id=OLD.id;
END;

-- Only an actual change to serving changes a projection. An observation or notice never does.
CREATE TRIGGER usage_route_changed AFTER UPDATE OF suspended ON usage_activity
WHEN NEW.kind='api' AND (OLD.suspended IS NULL)<>(NEW.suspended IS NULL) BEGIN
  UPDATE gateway_config_epoch SET epoch=epoch+1 WHERE singleton=1;
  INSERT INTO gateway_config_mark(scope,seq) VALUES('resource:'||NEW.id,(SELECT coalesce(max(seq),0)+1 FROM gateway_config_mark))
    ON CONFLICT(scope) DO UPDATE SET seq=excluded.seq;
END;
CREATE TRIGGER usage_grant_changed AFTER UPDATE OF suspended ON usage_activity
WHEN NEW.kind='subscription' AND (OLD.suspended IS NULL)<>(NEW.suspended IS NULL) BEGIN
  INSERT INTO gateway_local_epoch SELECT environment,1,1 FROM subscription WHERE id=NEW.id
    ON CONFLICT(environment) DO UPDATE SET epoch=epoch+1,subscriptions=subscriptions+1;
END;
