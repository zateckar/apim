-- scale-gateway-and-control-storage. Remember a removal until its old target confirms.
CREATE TABLE gateway_retirement (
 target_id TEXT PRIMARY KEY REFERENCES target(id) ON DELETE CASCADE,
 environment TEXT NOT NULL
);
CREATE TRIGGER remember_removed_gateway AFTER DELETE ON route_gateway
WHEN EXISTS(SELECT 1 FROM target WHERE id=OLD.target_id)
BEGIN
 INSERT INTO gateway_retirement VALUES(OLD.target_id,OLD.environment) ON CONFLICT DO NOTHING;
END;

CREATE TABLE quota_report (
 instance_id TEXT NOT NULL, run_id TEXT NOT NULL, seq INTEGER NOT NULL,
 updated_at TEXT NOT NULL, PRIMARY KEY(instance_id,run_id)
) WITHOUT ROWID;
CREATE TABLE quota_inbox (
 id INTEGER PRIMARY KEY, environment TEXT NOT NULL, deltas TEXT NOT NULL
);
CREATE INDEX quota_report_age ON quota_report(updated_at);
CREATE INDEX pending_artifacts ON revision(created_at) WHERE artifact_digest IS NULL AND pruned_at IS NULL;
CREATE INDEX subscription_waiting ON subscription(state,environment) WHERE state IN ('activating','revoking');
CREATE INDEX pending_decisions ON subscription(product_id) WHERE state='pending' AND decision_by IS NULL;
CREATE INDEX event_subject ON integration_event(subject,kind,integration);
CREATE INDEX subscription_platform ON subscription(application_id,state) WHERE application_id='platform';
CREATE INDEX subscription_primary_age ON subscription(coalesce(primary_key_at,created_at))
 WHERE state='active' AND primary_key_expired_at IS NULL AND application_id<>'platform';
CREATE INDEX subscription_secondary_age ON subscription(coalesce(secondary_key_at,created_at))
 WHERE state='active' AND secondary_key_expired_at IS NULL AND secondary_key_enc IS NOT NULL AND application_id<>'platform';
CREATE INDEX subscription_by_environment ON subscription(environment,id) WHERE state IN ('active','activating');
CREATE INDEX audit_subject_time ON audit(subject,at DESC);
CREATE INDEX usage_by_update ON usage_counter(environment,updated_at DESC);

-- Unclassified dependencies retain the original global epoch. Local changes also
-- increment a separate counter for the independently reusable subscription list.
CREATE TABLE gateway_local_epoch (environment TEXT PRIMARY KEY, epoch INTEGER NOT NULL, subscriptions INTEGER NOT NULL);
DROP TRIGGER config_policy_entry_insert;
CREATE TRIGGER config_policy_entry_insert AFTER INSERT ON policy_entry BEGIN
  INSERT INTO gateway_local_epoch VALUES(NEW.environment,1,0) ON CONFLICT(environment) DO UPDATE SET epoch=epoch+1,subscriptions=subscriptions+0;
END;
DROP TRIGGER config_policy_entry_delete;
CREATE TRIGGER config_policy_entry_delete AFTER DELETE ON policy_entry BEGIN
  INSERT INTO gateway_local_epoch VALUES(OLD.environment,1,0) ON CONFLICT(environment) DO UPDATE SET epoch=epoch+1,subscriptions=subscriptions+0;
END;
DROP TRIGGER config_policy_entry_update;
CREATE TRIGGER config_policy_entry_update AFTER UPDATE ON policy_entry BEGIN
  INSERT INTO gateway_local_epoch VALUES(OLD.environment,1,0) ON CONFLICT(environment) DO UPDATE SET epoch=epoch+1,subscriptions=subscriptions+0;
  INSERT INTO gateway_local_epoch VALUES(NEW.environment,1,0) ON CONFLICT(environment) DO UPDATE SET epoch=epoch+1,subscriptions=subscriptions+0;
END;
DROP TRIGGER config_subscription_insert;
CREATE TRIGGER config_subscription_insert AFTER INSERT ON subscription BEGIN
  INSERT INTO gateway_local_epoch VALUES(NEW.environment,1,1) ON CONFLICT(environment) DO UPDATE SET epoch=epoch+1,subscriptions=subscriptions+1;
END;
DROP TRIGGER config_subscription_delete;
CREATE TRIGGER config_subscription_delete AFTER DELETE ON subscription BEGIN
  INSERT INTO gateway_local_epoch VALUES(OLD.environment,1,1) ON CONFLICT(environment) DO UPDATE SET epoch=epoch+1,subscriptions=subscriptions+1;
END;
DROP TRIGGER config_subscription_update;
CREATE TRIGGER config_subscription_update AFTER UPDATE ON subscription BEGIN
  INSERT INTO gateway_local_epoch VALUES(OLD.environment,1,1) ON CONFLICT(environment) DO UPDATE SET epoch=epoch+1,subscriptions=subscriptions+1;
  INSERT INTO gateway_local_epoch VALUES(NEW.environment,1,1) ON CONFLICT(environment) DO UPDATE SET epoch=epoch+1,subscriptions=subscriptions+1;
END;
DROP TRIGGER config_binding_insert;
CREATE TRIGGER config_binding_insert AFTER INSERT ON binding BEGIN
  INSERT INTO gateway_local_epoch VALUES(NEW.environment,1,0) ON CONFLICT(environment) DO UPDATE SET epoch=epoch+1,subscriptions=subscriptions+0;
END;
DROP TRIGGER config_binding_delete;
CREATE TRIGGER config_binding_delete AFTER DELETE ON binding BEGIN
  INSERT INTO gateway_local_epoch VALUES(OLD.environment,1,0) ON CONFLICT(environment) DO UPDATE SET epoch=epoch+1,subscriptions=subscriptions+0;
END;
DROP TRIGGER config_binding_update;
CREATE TRIGGER config_binding_update AFTER UPDATE ON binding BEGIN
  INSERT INTO gateway_local_epoch VALUES(OLD.environment,1,0) ON CONFLICT(environment) DO UPDATE SET epoch=epoch+1,subscriptions=subscriptions+0;
  INSERT INTO gateway_local_epoch VALUES(NEW.environment,1,0) ON CONFLICT(environment) DO UPDATE SET epoch=epoch+1,subscriptions=subscriptions+0;
END;
DROP TRIGGER config_release_insert;
CREATE TRIGGER config_release_insert AFTER INSERT ON release BEGIN
  INSERT INTO gateway_local_epoch VALUES(NEW.environment,1,0) ON CONFLICT(environment) DO UPDATE SET epoch=epoch+1,subscriptions=subscriptions+0;
END;
DROP TRIGGER config_release_delete;
CREATE TRIGGER config_release_delete AFTER DELETE ON release BEGIN
  INSERT INTO gateway_local_epoch VALUES(OLD.environment,1,0) ON CONFLICT(environment) DO UPDATE SET epoch=epoch+1,subscriptions=subscriptions+0;
END;
DROP TRIGGER config_release_update;
CREATE TRIGGER config_release_update AFTER UPDATE ON release BEGIN
  INSERT INTO gateway_local_epoch VALUES(OLD.environment,1,0) ON CONFLICT(environment) DO UPDATE SET epoch=epoch+1,subscriptions=subscriptions+0;
  INSERT INTO gateway_local_epoch VALUES(NEW.environment,1,0) ON CONFLICT(environment) DO UPDATE SET epoch=epoch+1,subscriptions=subscriptions+0;
END;
DROP TRIGGER config_route_insert;
CREATE TRIGGER config_route_insert AFTER INSERT ON route BEGIN
  INSERT INTO gateway_local_epoch VALUES(NEW.environment,1,0) ON CONFLICT(environment) DO UPDATE SET epoch=epoch+1,subscriptions=subscriptions+0;
END;
DROP TRIGGER config_route_delete;
CREATE TRIGGER config_route_delete AFTER DELETE ON route BEGIN
  INSERT INTO gateway_local_epoch VALUES(OLD.environment,1,0) ON CONFLICT(environment) DO UPDATE SET epoch=epoch+1,subscriptions=subscriptions+0;
END;
DROP TRIGGER config_route_update;
CREATE TRIGGER config_route_update AFTER UPDATE ON route BEGIN
  INSERT INTO gateway_local_epoch VALUES(OLD.environment,1,0) ON CONFLICT(environment) DO UPDATE SET epoch=epoch+1,subscriptions=subscriptions+0;
  INSERT INTO gateway_local_epoch VALUES(NEW.environment,1,0) ON CONFLICT(environment) DO UPDATE SET epoch=epoch+1,subscriptions=subscriptions+0;
END;
DROP TRIGGER config_route_gateway_insert;
CREATE TRIGGER config_route_gateway_insert AFTER INSERT ON route_gateway BEGIN
  INSERT INTO gateway_local_epoch VALUES(NEW.environment,1,0) ON CONFLICT(environment) DO UPDATE SET epoch=epoch+1,subscriptions=subscriptions+0;
END;
DROP TRIGGER config_route_gateway_delete;
CREATE TRIGGER config_route_gateway_delete AFTER DELETE ON route_gateway BEGIN
  INSERT INTO gateway_local_epoch VALUES(OLD.environment,1,0) ON CONFLICT(environment) DO UPDATE SET epoch=epoch+1,subscriptions=subscriptions+0;
END;
DROP TRIGGER config_route_gateway_update;
CREATE TRIGGER config_route_gateway_update AFTER UPDATE ON route_gateway BEGIN
  INSERT INTO gateway_local_epoch VALUES(OLD.environment,1,0) ON CONFLICT(environment) DO UPDATE SET epoch=epoch+1,subscriptions=subscriptions+0;
  INSERT INTO gateway_local_epoch VALUES(NEW.environment,1,0) ON CONFLICT(environment) DO UPDATE SET epoch=epoch+1,subscriptions=subscriptions+0;
END;
DROP TRIGGER config_tls_exception_insert;
CREATE TRIGGER config_tls_exception_insert AFTER INSERT ON tls_exception BEGIN
  INSERT INTO gateway_local_epoch VALUES(NEW.environment,1,0) ON CONFLICT(environment) DO UPDATE SET epoch=epoch+1,subscriptions=subscriptions+0;
END;
DROP TRIGGER config_tls_exception_delete;
CREATE TRIGGER config_tls_exception_delete AFTER DELETE ON tls_exception BEGIN
  INSERT INTO gateway_local_epoch VALUES(OLD.environment,1,0) ON CONFLICT(environment) DO UPDATE SET epoch=epoch+1,subscriptions=subscriptions+0;
END;
DROP TRIGGER config_tls_exception_update;
CREATE TRIGGER config_tls_exception_update AFTER UPDATE ON tls_exception BEGIN
  INSERT INTO gateway_local_epoch VALUES(OLD.environment,1,0) ON CONFLICT(environment) DO UPDATE SET epoch=epoch+1,subscriptions=subscriptions+0;
  INSERT INTO gateway_local_epoch VALUES(NEW.environment,1,0) ON CONFLICT(environment) DO UPDATE SET epoch=epoch+1,subscriptions=subscriptions+0;
END;
DROP TRIGGER config_body_capture_insert;
CREATE TRIGGER config_body_capture_insert AFTER INSERT ON body_capture BEGIN
  INSERT INTO gateway_local_epoch VALUES(NEW.environment,1,0) ON CONFLICT(environment) DO UPDATE SET epoch=epoch+1,subscriptions=subscriptions+0;
END;
DROP TRIGGER config_body_capture_delete;
CREATE TRIGGER config_body_capture_delete AFTER DELETE ON body_capture BEGIN
  INSERT INTO gateway_local_epoch VALUES(OLD.environment,1,0) ON CONFLICT(environment) DO UPDATE SET epoch=epoch+1,subscriptions=subscriptions+0;
END;
DROP TRIGGER config_body_capture_update;
CREATE TRIGGER config_body_capture_update AFTER UPDATE ON body_capture BEGIN
  INSERT INTO gateway_local_epoch VALUES(OLD.environment,1,0) ON CONFLICT(environment) DO UPDATE SET epoch=epoch+1,subscriptions=subscriptions+0;
  INSERT INTO gateway_local_epoch VALUES(NEW.environment,1,0) ON CONFLICT(environment) DO UPDATE SET epoch=epoch+1,subscriptions=subscriptions+0;
END;

-- Only this scheduler's successfully drilled files can enter the rotation set.
CREATE TABLE backup_generation (
  id INTEGER PRIMARY KEY, destination TEXT NOT NULL, name TEXT NOT NULL,
  identity TEXT NOT NULL, UNIQUE(destination,name)
);

-- An ordinary settings write also touches resource.updated_at. It is not a document
-- input. Keep all other resource columns conservative, including changes to owners.
DROP TRIGGER config_resource_update;
DROP TRIGGER mark_resource_update;
CREATE TRIGGER config_resource_update AFTER UPDATE OF id,kind,name,application_id,api_version,lifecycle,sunset_at,created_at,summary,description,tags_json,docs_url,icon,visibility,discovery_url,domain,subdomain,kafka_topic,platform_role,generated_from ON resource BEGIN
  UPDATE gateway_config_epoch SET epoch=epoch+1 WHERE singleton=1;
END;
CREATE TRIGGER mark_resource_update AFTER UPDATE OF id,kind,name,application_id,api_version,lifecycle,sunset_at,created_at,summary,description,tags_json,docs_url,icon,visibility,discovery_url,domain,subdomain,kafka_topic,platform_role,generated_from ON resource BEGIN
  INSERT INTO gateway_config_mark (scope, seq) VALUES ('resource:' || OLD.id, (SELECT COALESCE(MAX(seq), 0) + 1 FROM gateway_config_mark))
    ON CONFLICT (scope) DO UPDATE SET seq = excluded.seq;
  INSERT INTO gateway_config_mark (scope, seq) VALUES ('resource:' || NEW.id, (SELECT COALESCE(MAX(seq), 0) + 1 FROM gateway_config_mark))
    ON CONFLICT (scope) DO UPDATE SET seq = excluded.seq;
END;
