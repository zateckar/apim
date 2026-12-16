-- SQLite review, 2026-12-14. The runner disables FK actions outside this
-- transaction and checks the rebuilt relationships before committing.
CREATE UNIQUE INDEX revision_owner ON revision(resource_id,id);
CREATE UNIQUE INDEX target_environment ON target(environment,id);
CREATE INDEX subscription_by_product_state_consumer ON subscription(product_id,state,application_id);
CREATE INDEX subscription_by_consumer_state ON subscription(application_id,state);
CREATE INDEX revision_by_artifact_resource ON revision(artifact_digest,resource_id) WHERE artifact_digest IS NOT NULL;
CREATE INDEX resource_by_name ON resource(name,id);
CREATE INDEX instance_by_target ON gateway_instance(target_id);
CREATE INDEX product_by_owner ON product(application_id);
CREATE INDEX operation_by_owner ON operation(application_id);
CREATE INDEX event_by_owner ON integration_event(application_id);

-- The composite parents ensure agreement even when each individual ID is valid.
-- Preserve rowids wherever existing readers may use them as a tie-breaker.

CREATE TEMP TABLE saved_release_plan AS SELECT rowid,id,resource_id,revision_id,environment,plan_json,plan_digest,computed_by,computed_at FROM release_plan;
DROP TABLE release_plan;
CREATE TABLE release_plan (
  id           TEXT NOT NULL PRIMARY KEY,
  resource_id  TEXT NOT NULL REFERENCES resource(id) ON DELETE CASCADE,
  revision_id  TEXT NOT NULL REFERENCES revision(id) ON DELETE CASCADE,
  environment  TEXT NOT NULL,
  plan_json    TEXT NOT NULL,
  plan_digest  TEXT NOT NULL,
  computed_by  TEXT NOT NULL,
  computed_at  TEXT NOT NULL,
  FOREIGN KEY(resource_id,revision_id) REFERENCES revision(resource_id,id) ON DELETE CASCADE
);
INSERT INTO release_plan(rowid,id,resource_id,revision_id,environment,plan_json,plan_digest,computed_by,computed_at) SELECT rowid,id,resource_id,revision_id,environment,plan_json,plan_digest,computed_by,computed_at FROM saved_release_plan;
DROP TABLE saved_release_plan;
CREATE INDEX release_plan_by_resource ON release_plan(resource_id, environment, computed_at DESC);

CREATE TEMP TABLE saved_release AS SELECT rowid,id,resource_id,revision_id,environment,state,reason,version_digest,released_by,released_at,plan_id FROM release;
DROP TABLE release;
CREATE TABLE release (
  id             TEXT NOT NULL PRIMARY KEY,
  resource_id    TEXT NOT NULL REFERENCES resource(id) ON DELETE CASCADE,
  revision_id    TEXT NOT NULL REFERENCES revision(id) ON DELETE CASCADE,
  environment    TEXT NOT NULL,
  state          TEXT NOT NULL,
  reason         TEXT,
  version_digest TEXT NOT NULL,
  released_by    TEXT NOT NULL,
  released_at    TEXT NOT NULL
, plan_id TEXT REFERENCES release_plan(id),
  FOREIGN KEY(resource_id,revision_id) REFERENCES revision(resource_id,id) ON DELETE CASCADE
);
INSERT INTO release(rowid,id,resource_id,revision_id,environment,state,reason,version_digest,released_by,released_at,plan_id) SELECT rowid,id,resource_id,revision_id,environment,state,reason,version_digest,released_by,released_at,plan_id FROM saved_release;
DROP TABLE saved_release;
CREATE INDEX release_by_resource ON release(resource_id, environment, released_at DESC);
CREATE INDEX release_by_revision ON release(revision_id, environment, state);
CREATE UNIQUE INDEX release_live ON release(resource_id, environment) WHERE state = 'converged';
CREATE TRIGGER config_release_delete AFTER DELETE ON release BEGIN
  INSERT INTO gateway_local_epoch VALUES(OLD.environment,1,0) ON CONFLICT(environment) DO UPDATE SET epoch=epoch+1,subscriptions=subscriptions+0;
END;
CREATE TRIGGER config_release_insert AFTER INSERT ON release BEGIN
  INSERT INTO gateway_local_epoch VALUES(NEW.environment,1,0) ON CONFLICT(environment) DO UPDATE SET epoch=epoch+1,subscriptions=subscriptions+0;
END;
CREATE TRIGGER config_release_update AFTER UPDATE ON release BEGIN
  INSERT INTO gateway_local_epoch VALUES(OLD.environment,1,0) ON CONFLICT(environment) DO UPDATE SET epoch=epoch+1,subscriptions=subscriptions+0;
  INSERT INTO gateway_local_epoch VALUES(NEW.environment,1,0) ON CONFLICT(environment) DO UPDATE SET epoch=epoch+1,subscriptions=subscriptions+0;
END;
CREATE TRIGGER mark_release_delete AFTER DELETE ON release BEGIN
  INSERT INTO gateway_config_mark (scope, seq) VALUES ('resource:' || OLD.resource_id, (SELECT COALESCE(MAX(seq), 0) + 1 FROM gateway_config_mark))
    ON CONFLICT (scope) DO UPDATE SET seq = excluded.seq;
END;
CREATE TRIGGER mark_release_insert AFTER INSERT ON release BEGIN
  INSERT INTO gateway_config_mark (scope, seq) VALUES ('resource:' || NEW.resource_id, (SELECT COALESCE(MAX(seq), 0) + 1 FROM gateway_config_mark))
    ON CONFLICT (scope) DO UPDATE SET seq = excluded.seq;
END;
CREATE TRIGGER mark_release_update AFTER UPDATE ON release BEGIN
  INSERT INTO gateway_config_mark (scope, seq) VALUES ('resource:' || OLD.resource_id, (SELECT COALESCE(MAX(seq), 0) + 1 FROM gateway_config_mark))
    ON CONFLICT (scope) DO UPDATE SET seq = excluded.seq;
  INSERT INTO gateway_config_mark (scope, seq) VALUES ('resource:' || NEW.resource_id, (SELECT COALESCE(MAX(seq), 0) + 1 FROM gateway_config_mark))
    ON CONFLICT (scope) DO UPDATE SET seq = excluded.seq;
END;
CREATE TRIGGER release_state_history BEFORE UPDATE ON release
WHEN new.state IN ('superseded', 'withdrawn') AND old.state <> 'converged'
BEGIN
  SELECT RAISE(ABORT, 'a release reaches superseded/withdrawn only from converged');
END;

CREATE TEMP TABLE saved_gateway_retirement AS SELECT rowid,target_id,environment FROM gateway_retirement;
DROP TABLE gateway_retirement;
CREATE TABLE gateway_retirement (
 target_id TEXT NOT NULL PRIMARY KEY REFERENCES target(id) ON DELETE CASCADE,
 environment TEXT NOT NULL,
  FOREIGN KEY(environment,target_id) REFERENCES target(environment,id) ON DELETE CASCADE
);
INSERT INTO gateway_retirement(rowid,target_id,environment) SELECT rowid,target_id,environment FROM saved_gateway_retirement;
DROP TABLE saved_gateway_retirement;

CREATE TEMP TABLE saved_route_gateway AS SELECT rowid,resource_id,environment,target_id FROM route_gateway;
DROP TABLE route_gateway;
CREATE TABLE route_gateway (
  resource_id TEXT NOT NULL REFERENCES resource(id) ON DELETE CASCADE,
  environment TEXT NOT NULL,
  target_id   TEXT NOT NULL REFERENCES target(id) ON DELETE CASCADE,
  PRIMARY KEY (resource_id, environment, target_id),
  FOREIGN KEY(environment,target_id) REFERENCES target(environment,id) ON DELETE CASCADE
);
INSERT INTO route_gateway(rowid,resource_id,environment,target_id) SELECT rowid,resource_id,environment,target_id FROM saved_route_gateway;
DROP TABLE saved_route_gateway;
CREATE INDEX route_gateway_by_target ON route_gateway (target_id);
CREATE TRIGGER config_route_gateway_delete AFTER DELETE ON route_gateway BEGIN
  INSERT INTO gateway_local_epoch VALUES(OLD.environment,1,0) ON CONFLICT(environment) DO UPDATE SET epoch=epoch+1,subscriptions=subscriptions+0;
END;
CREATE TRIGGER config_route_gateway_insert AFTER INSERT ON route_gateway BEGIN
  INSERT INTO gateway_local_epoch VALUES(NEW.environment,1,0) ON CONFLICT(environment) DO UPDATE SET epoch=epoch+1,subscriptions=subscriptions+0;
END;
CREATE TRIGGER config_route_gateway_update AFTER UPDATE ON route_gateway BEGIN
  INSERT INTO gateway_local_epoch VALUES(OLD.environment,1,0) ON CONFLICT(environment) DO UPDATE SET epoch=epoch+1,subscriptions=subscriptions+0;
  INSERT INTO gateway_local_epoch VALUES(NEW.environment,1,0) ON CONFLICT(environment) DO UPDATE SET epoch=epoch+1,subscriptions=subscriptions+0;
END;
CREATE TRIGGER mark_route_gateway_delete AFTER DELETE ON route_gateway BEGIN
  INSERT INTO gateway_config_mark (scope, seq) VALUES ('resource:' || OLD.resource_id, (SELECT COALESCE(MAX(seq), 0) + 1 FROM gateway_config_mark))
    ON CONFLICT (scope) DO UPDATE SET seq = excluded.seq;
END;
CREATE TRIGGER mark_route_gateway_insert AFTER INSERT ON route_gateway BEGIN
  INSERT INTO gateway_config_mark (scope, seq) VALUES ('resource:' || NEW.resource_id, (SELECT COALESCE(MAX(seq), 0) + 1 FROM gateway_config_mark))
    ON CONFLICT (scope) DO UPDATE SET seq = excluded.seq;
END;
CREATE TRIGGER mark_route_gateway_update AFTER UPDATE ON route_gateway BEGIN
  INSERT INTO gateway_config_mark (scope, seq) VALUES ('resource:' || OLD.resource_id, (SELECT COALESCE(MAX(seq), 0) + 1 FROM gateway_config_mark))
    ON CONFLICT (scope) DO UPDATE SET seq = excluded.seq;
  INSERT INTO gateway_config_mark (scope, seq) VALUES ('resource:' || NEW.resource_id, (SELECT COALESCE(MAX(seq), 0) + 1 FROM gateway_config_mark))
    ON CONFLICT (scope) DO UPDATE SET seq = excluded.seq;
END;
CREATE TRIGGER remember_removed_gateway AFTER DELETE ON route_gateway
WHEN EXISTS(SELECT 1 FROM target WHERE id=OLD.target_id)
BEGIN
 INSERT INTO gateway_retirement VALUES(OLD.target_id,OLD.environment) ON CONFLICT DO NOTHING;
END;

CREATE TEMP TABLE saved_policy_entry AS SELECT resource_id,environment,unit_key,value_json,origin,seeded_from_env,updated_by,updated_at FROM policy_entry;
DROP TABLE policy_entry;
CREATE TABLE policy_entry (
  resource_id     TEXT NOT NULL REFERENCES resource(id) ON DELETE CASCADE,
  environment     TEXT NOT NULL,
  unit_key        TEXT NOT NULL,
  value_json      TEXT NOT NULL CHECK(json_valid(value_json)),
  origin          TEXT NOT NULL DEFAULT 'local',
  seeded_from_env TEXT,
  updated_by      TEXT NOT NULL,
  updated_at      TEXT NOT NULL,
  PRIMARY KEY (resource_id, environment, unit_key)
) WITHOUT ROWID;
INSERT INTO policy_entry(resource_id,environment,unit_key,value_json,origin,seeded_from_env,updated_by,updated_at) SELECT resource_id,environment,unit_key,value_json,origin,seeded_from_env,updated_by,updated_at FROM saved_policy_entry;
DROP TABLE saved_policy_entry;
CREATE TRIGGER config_policy_entry_delete AFTER DELETE ON policy_entry BEGIN
  INSERT INTO gateway_local_epoch VALUES(OLD.environment,1,0) ON CONFLICT(environment) DO UPDATE SET epoch=epoch+1,subscriptions=subscriptions+0;
END;
CREATE TRIGGER config_policy_entry_insert AFTER INSERT ON policy_entry BEGIN
  INSERT INTO gateway_local_epoch VALUES(NEW.environment,1,0) ON CONFLICT(environment) DO UPDATE SET epoch=epoch+1,subscriptions=subscriptions+0;
END;
CREATE TRIGGER config_policy_entry_update AFTER UPDATE ON policy_entry
WHEN OLD.resource_id IS NOT NEW.resource_id OR OLD.environment IS NOT NEW.environment
  OR OLD.unit_key IS NOT NEW.unit_key OR OLD.value_json IS NOT NEW.value_json
BEGIN
  INSERT INTO gateway_local_epoch SELECT OLD.environment,1,0 WHERE OLD.environment IS NOT NEW.environment ON CONFLICT(environment) DO UPDATE SET epoch=epoch+1,subscriptions=subscriptions+0;
  INSERT INTO gateway_local_epoch VALUES(NEW.environment,1,0) ON CONFLICT(environment) DO UPDATE SET epoch=epoch+1,subscriptions=subscriptions+0;
END;
CREATE TRIGGER mark_policy_entry_delete AFTER DELETE ON policy_entry BEGIN
  INSERT INTO gateway_config_mark (scope, seq) VALUES ('resource:' || OLD.resource_id, (SELECT COALESCE(MAX(seq), 0) + 1 FROM gateway_config_mark))
    ON CONFLICT (scope) DO UPDATE SET seq = excluded.seq;
END;
CREATE TRIGGER mark_policy_entry_insert AFTER INSERT ON policy_entry BEGIN
  INSERT INTO gateway_config_mark (scope, seq) VALUES ('resource:' || NEW.resource_id, (SELECT COALESCE(MAX(seq), 0) + 1 FROM gateway_config_mark))
    ON CONFLICT (scope) DO UPDATE SET seq = excluded.seq;
END;
CREATE TRIGGER mark_policy_entry_update AFTER UPDATE ON policy_entry
WHEN OLD.resource_id IS NOT NEW.resource_id OR OLD.environment IS NOT NEW.environment
  OR OLD.unit_key IS NOT NEW.unit_key OR OLD.value_json IS NOT NEW.value_json
BEGIN
  INSERT INTO gateway_config_mark (scope, seq) SELECT 'resource:' || OLD.resource_id, (SELECT COALESCE(MAX(seq), 0) + 1 FROM gateway_config_mark)
    WHERE OLD.resource_id IS NOT NEW.resource_id
    ON CONFLICT (scope) DO UPDATE SET seq = excluded.seq;
  INSERT INTO gateway_config_mark (scope, seq) VALUES ('resource:' || NEW.resource_id, (SELECT COALESCE(MAX(seq), 0) + 1 FROM gateway_config_mark))
    ON CONFLICT (scope) DO UPDATE SET seq = excluded.seq;
END;

CREATE INDEX placement_by_environment ON route_gateway(environment,target_id);
CREATE INDEX plan_by_revision ON release_plan(revision_id);
CREATE INDEX release_by_plan ON release(plan_id);
CREATE INDEX release_by_environment ON release(environment,resource_id,revision_id) WHERE state='converged';

DROP TRIGGER config_subscription_update;
CREATE TRIGGER config_subscription_update AFTER UPDATE ON subscription
WHEN OLD.environment IS NOT NEW.environment OR OLD.id IS NOT NEW.id
  OR OLD.application_id IS NOT NEW.application_id OR OLD.product_id IS NOT NEW.product_id
  OR OLD.state IS NOT NEW.state OR OLD.primary_key_enc IS NOT NEW.primary_key_enc
  OR OLD.secondary_key_enc IS NOT NEW.secondary_key_enc
  OR OLD.primary_key_expired_at IS NOT NEW.primary_key_expired_at
  OR OLD.secondary_key_expired_at IS NOT NEW.secondary_key_expired_at
BEGIN
  INSERT INTO gateway_local_epoch SELECT OLD.environment,1,1 WHERE OLD.environment IS NOT NEW.environment
    ON CONFLICT(environment) DO UPDATE SET epoch=epoch+1,subscriptions=subscriptions+1;
  INSERT INTO gateway_local_epoch VALUES(NEW.environment,1,1)
    ON CONFLICT(environment) DO UPDATE SET epoch=epoch+1,subscriptions=subscriptions+1;
END;
DROP TRIGGER config_application_update;
CREATE TRIGGER config_application_update AFTER UPDATE ON application
WHEN OLD.id IS NOT NEW.id OR OLD.name IS NOT NEW.name
BEGIN UPDATE gateway_config_epoch SET epoch=epoch+1 WHERE singleton=1; END;

-- REPLACE can bypass an implicit delete trigger. Guard the identity before conflict resolution.
CREATE TRIGGER audit_no_reuse BEFORE INSERT ON audit
WHEN EXISTS(SELECT 1 FROM audit WHERE id=NEW.id)
BEGIN SELECT RAISE(ABORT,'audit is append-only'); END;
CREATE TRIGGER gateway_setting_fleet_scope_update BEFORE UPDATE ON gateway_setting
WHEN NEW.scope='fleet' AND NEW.scope_id<>''
BEGIN SELECT RAISE(ABORT,'gateway_setting: the fleet scope takes no scope_id'); END;

-- A bundle may move with its family. The transfer detaches and restores its edges
-- inside one writer transaction so neither parent update can orphan a membership.
CREATE TRIGGER product_owner_update BEFORE UPDATE OF application_id ON product
WHEN OLD.application_id IS NOT NEW.application_id AND EXISTS(SELECT 1 FROM product_member WHERE product_id=OLD.id)
BEGIN SELECT RAISE(ABORT,'detach product members before transfer'); END;
CREATE TRIGGER resource_owner_update BEFORE UPDATE OF application_id ON resource
WHEN OLD.application_id IS NOT NEW.application_id AND EXISTS(SELECT 1 FROM product_member WHERE resource_id=OLD.id)
BEGIN SELECT RAISE(ABORT,'detach product members before transfer'); END;
CREATE TRIGGER validate_product_member_insert BEFORE INSERT ON product_member
WHEN (SELECT application_id FROM product WHERE id=NEW.product_id) IS NOT (SELECT application_id FROM resource WHERE id=NEW.resource_id)
BEGIN SELECT RAISE(ABORT,'invalid product_member'); END;
CREATE TRIGGER validate_product_member_update BEFORE UPDATE ON product_member
WHEN (SELECT application_id FROM product WHERE id=NEW.product_id) IS NOT (SELECT application_id FROM resource WHERE id=NEW.resource_id)
BEGIN SELECT RAISE(ABORT,'invalid product_member'); END;
CREATE TRIGGER validate_subscription_insert BEFORE INSERT ON subscription
WHEN NEW.state NOT IN ('pending','activating','active','revoking','revoked','cancelled','rejected')
BEGIN SELECT RAISE(ABORT,'invalid subscription'); END;
CREATE TRIGGER validate_subscription_update BEFORE UPDATE ON subscription
WHEN NEW.state NOT IN ('pending','activating','active','revoking','revoked','cancelled','rejected')
BEGIN SELECT RAISE(ABORT,'invalid subscription'); END;
CREATE TRIGGER validate_usage_counter_insert BEFORE INSERT ON usage_counter
WHEN NEW.scope_kind NOT IN ('route','operation','product') OR typeof(NEW.period_sec)<>'integer' OR NEW.period_sec NOT BETWEEN 60 AND 31622400
  OR typeof(NEW.count)<>'integer' OR NEW.count<0
BEGIN SELECT RAISE(ABORT,'invalid usage_counter'); END;
CREATE TRIGGER validate_usage_counter_update BEFORE UPDATE ON usage_counter
WHEN NEW.scope_kind NOT IN ('route','operation','product') OR typeof(NEW.period_sec)<>'integer' OR NEW.period_sec NOT BETWEEN 60 AND 31622400
  OR typeof(NEW.count)<>'integer' OR NEW.count<0
BEGIN SELECT RAISE(ABORT,'invalid usage_counter'); END;
CREATE TRIGGER validate_global_policy_entry_insert BEFORE INSERT ON global_policy_entry
WHEN NOT json_valid(NEW.value_json)
BEGIN SELECT RAISE(ABORT,'invalid global_policy_entry'); END;
CREATE TRIGGER validate_global_policy_entry_update BEFORE UPDATE ON global_policy_entry
WHEN NOT json_valid(NEW.value_json)
BEGIN SELECT RAISE(ABORT,'invalid global_policy_entry'); END;
CREATE TRIGGER validate_gateway_setting_insert BEFORE INSERT ON gateway_setting
WHEN NOT json_valid(NEW.value_json)
BEGIN SELECT RAISE(ABORT,'invalid gateway_setting'); END;
CREATE TRIGGER validate_gateway_setting_update BEFORE UPDATE ON gateway_setting
WHEN NOT json_valid(NEW.value_json)
BEGIN SELECT RAISE(ABORT,'invalid gateway_setting'); END;

-- Legacy rowid keys allow NULL despite PRIMARY KEY. Keep their rowids intact.
CREATE TRIGGER identity_app_credential_insert BEFORE INSERT ON app_credential WHEN NEW.id IS NULL
BEGIN SELECT RAISE(ABORT,'NULL app_credential.id'); END;
CREATE TRIGGER identity_app_credential_update BEFORE UPDATE OF id ON app_credential WHEN NEW.id IS NULL
BEGIN SELECT RAISE(ABORT,'NULL app_credential.id'); END;
CREATE TRIGGER identity_application_insert BEFORE INSERT ON application WHEN NEW.id IS NULL
BEGIN SELECT RAISE(ABORT,'NULL application.id'); END;
CREATE TRIGGER identity_application_update BEFORE UPDATE OF id ON application WHEN NEW.id IS NULL
BEGIN SELECT RAISE(ABORT,'NULL application.id'); END;
CREATE TRIGGER identity_artifact_insert BEFORE INSERT ON artifact WHEN NEW.digest IS NULL
BEGIN SELECT RAISE(ABORT,'NULL artifact.digest'); END;
CREATE TRIGGER identity_artifact_update BEFORE UPDATE OF digest ON artifact WHEN NEW.digest IS NULL
BEGIN SELECT RAISE(ABORT,'NULL artifact.digest'); END;
CREATE TRIGGER identity_audit_insert BEFORE INSERT ON audit WHEN NEW.id IS NULL
BEGIN SELECT RAISE(ABORT,'NULL audit.id'); END;
CREATE TRIGGER identity_audit_update BEFORE UPDATE OF id ON audit WHEN NEW.id IS NULL
BEGIN SELECT RAISE(ABORT,'NULL audit.id'); END;
CREATE TRIGGER identity_auth_flow_insert BEFORE INSERT ON auth_flow WHEN NEW.state IS NULL
BEGIN SELECT RAISE(ABORT,'NULL auth_flow.state'); END;
CREATE TRIGGER identity_auth_flow_update BEFORE UPDATE OF state ON auth_flow WHEN NEW.state IS NULL
BEGIN SELECT RAISE(ABORT,'NULL auth_flow.state'); END;
CREATE TRIGGER identity_body_capture_insert BEFORE INSERT ON body_capture WHEN NEW.id IS NULL
BEGIN SELECT RAISE(ABORT,'NULL body_capture.id'); END;
CREATE TRIGGER identity_body_capture_update BEFORE UPDATE OF id ON body_capture WHEN NEW.id IS NULL
BEGIN SELECT RAISE(ABORT,'NULL body_capture.id'); END;
CREATE TRIGGER identity_certificate_insert BEFORE INSERT ON certificate WHEN NEW.id IS NULL
BEGIN SELECT RAISE(ABORT,'NULL certificate.id'); END;
CREATE TRIGGER identity_certificate_update BEFORE UPDATE OF id ON certificate WHEN NEW.id IS NULL
BEGIN SELECT RAISE(ABORT,'NULL certificate.id'); END;
CREATE TRIGGER identity_egress_deny_rule_insert BEFORE INSERT ON egress_deny_rule WHEN NEW.id IS NULL
BEGIN SELECT RAISE(ABORT,'NULL egress_deny_rule.id'); END;
CREATE TRIGGER identity_egress_deny_rule_update BEFORE UPDATE OF id ON egress_deny_rule WHEN NEW.id IS NULL
BEGIN SELECT RAISE(ABORT,'NULL egress_deny_rule.id'); END;
CREATE TRIGGER identity_gateway_config_mark_insert BEFORE INSERT ON gateway_config_mark WHEN NEW.scope IS NULL
BEGIN SELECT RAISE(ABORT,'NULL gateway_config_mark.scope'); END;
CREATE TRIGGER identity_gateway_config_mark_update BEFORE UPDATE OF scope ON gateway_config_mark WHEN NEW.scope IS NULL
BEGIN SELECT RAISE(ABORT,'NULL gateway_config_mark.scope'); END;
CREATE TRIGGER identity_gateway_instance_insert BEFORE INSERT ON gateway_instance WHEN NEW.id IS NULL
BEGIN SELECT RAISE(ABORT,'NULL gateway_instance.id'); END;
CREATE TRIGGER identity_gateway_instance_update BEFORE UPDATE OF id ON gateway_instance WHEN NEW.id IS NULL
BEGIN SELECT RAISE(ABORT,'NULL gateway_instance.id'); END;
CREATE TRIGGER identity_gateway_local_epoch_insert BEFORE INSERT ON gateway_local_epoch WHEN NEW.environment IS NULL
BEGIN SELECT RAISE(ABORT,'NULL gateway_local_epoch.environment'); END;
CREATE TRIGGER identity_gateway_local_epoch_update BEFORE UPDATE OF environment ON gateway_local_epoch WHEN NEW.environment IS NULL
BEGIN SELECT RAISE(ABORT,'NULL gateway_local_epoch.environment'); END;
CREATE TRIGGER identity_integration_event_insert BEFORE INSERT ON integration_event WHEN NEW.id IS NULL
BEGIN SELECT RAISE(ABORT,'NULL integration_event.id'); END;
CREATE TRIGGER identity_integration_event_update BEFORE UPDATE OF id ON integration_event WHEN NEW.id IS NULL
BEGIN SELECT RAISE(ABORT,'NULL integration_event.id'); END;
CREATE TRIGGER identity_job_insert BEFORE INSERT ON job WHEN NEW.id IS NULL
BEGIN SELECT RAISE(ABORT,'NULL job.id'); END;
CREATE TRIGGER identity_job_update BEFORE UPDATE OF id ON job WHEN NEW.id IS NULL
BEGIN SELECT RAISE(ABORT,'NULL job.id'); END;
CREATE TRIGGER identity_kafka_access_insert BEFORE INSERT ON kafka_access WHEN NEW.id IS NULL
BEGIN SELECT RAISE(ABORT,'NULL kafka_access.id'); END;
CREATE TRIGGER identity_kafka_access_update BEFORE UPDATE OF id ON kafka_access WHEN NEW.id IS NULL
BEGIN SELECT RAISE(ABORT,'NULL kafka_access.id'); END;
CREATE TRIGGER identity_kafka_topic_insert BEFORE INSERT ON kafka_topic WHEN NEW.id IS NULL
BEGIN SELECT RAISE(ABORT,'NULL kafka_topic.id'); END;
CREATE TRIGGER identity_kafka_topic_update BEFORE UPDATE OF id ON kafka_topic WHEN NEW.id IS NULL
BEGIN SELECT RAISE(ABORT,'NULL kafka_topic.id'); END;
CREATE TRIGGER identity_migration_notice_insert BEFORE INSERT ON migration_notice WHEN NEW.id IS NULL
BEGIN SELECT RAISE(ABORT,'NULL migration_notice.id'); END;
CREATE TRIGGER identity_migration_notice_update BEFORE UPDATE OF id ON migration_notice WHEN NEW.id IS NULL
BEGIN SELECT RAISE(ABORT,'NULL migration_notice.id'); END;
CREATE TRIGGER identity_operation_insert BEFORE INSERT ON operation WHEN NEW.id IS NULL
BEGIN SELECT RAISE(ABORT,'NULL operation.id'); END;
CREATE TRIGGER identity_operation_update BEFORE UPDATE OF id ON operation WHEN NEW.id IS NULL
BEGIN SELECT RAISE(ABORT,'NULL operation.id'); END;
CREATE TRIGGER identity_playground_call_insert BEFORE INSERT ON playground_call WHEN NEW.id IS NULL
BEGIN SELECT RAISE(ABORT,'NULL playground_call.id'); END;
CREATE TRIGGER identity_playground_call_update BEFORE UPDATE OF id ON playground_call WHEN NEW.id IS NULL
BEGIN SELECT RAISE(ABORT,'NULL playground_call.id'); END;
CREATE TRIGGER identity_poll_rollout_insert BEFORE INSERT ON poll_rollout WHEN NEW.environment IS NULL
BEGIN SELECT RAISE(ABORT,'NULL poll_rollout.environment'); END;
CREATE TRIGGER identity_poll_rollout_update BEFORE UPDATE OF environment ON poll_rollout WHEN NEW.environment IS NULL
BEGIN SELECT RAISE(ABORT,'NULL poll_rollout.environment'); END;
CREATE TRIGGER identity_principal_insert BEFORE INSERT ON principal WHEN NEW.id IS NULL
BEGIN SELECT RAISE(ABORT,'NULL principal.id'); END;
CREATE TRIGGER identity_principal_update BEFORE UPDATE OF id ON principal WHEN NEW.id IS NULL
BEGIN SELECT RAISE(ABORT,'NULL principal.id'); END;
CREATE TRIGGER identity_product_insert BEFORE INSERT ON product WHEN NEW.id IS NULL
BEGIN SELECT RAISE(ABORT,'NULL product.id'); END;
CREATE TRIGGER identity_product_update BEFORE UPDATE OF id ON product WHEN NEW.id IS NULL
BEGIN SELECT RAISE(ABORT,'NULL product.id'); END;
CREATE TRIGGER identity_promotion_schedule_insert BEFORE INSERT ON promotion_schedule WHEN NEW.id IS NULL
BEGIN SELECT RAISE(ABORT,'NULL promotion_schedule.id'); END;
CREATE TRIGGER identity_promotion_schedule_update BEFORE UPDATE OF id ON promotion_schedule WHEN NEW.id IS NULL
BEGIN SELECT RAISE(ABORT,'NULL promotion_schedule.id'); END;
CREATE TRIGGER identity_resource_insert BEFORE INSERT ON resource WHEN NEW.id IS NULL
BEGIN SELECT RAISE(ABORT,'NULL resource.id'); END;
CREATE TRIGGER identity_resource_update BEFORE UPDATE OF id ON resource WHEN NEW.id IS NULL
BEGIN SELECT RAISE(ABORT,'NULL resource.id'); END;
CREATE TRIGGER identity_revision_insert BEFORE INSERT ON revision WHEN NEW.id IS NULL
BEGIN SELECT RAISE(ABORT,'NULL revision.id'); END;
CREATE TRIGGER identity_revision_update BEFORE UPDATE OF id ON revision WHEN NEW.id IS NULL
BEGIN SELECT RAISE(ABORT,'NULL revision.id'); END;
CREATE TRIGGER identity_saved_check_insert BEFORE INSERT ON saved_check WHEN NEW.id IS NULL
BEGIN SELECT RAISE(ABORT,'NULL saved_check.id'); END;
CREATE TRIGGER identity_saved_check_update BEFORE UPDATE OF id ON saved_check WHEN NEW.id IS NULL
BEGIN SELECT RAISE(ABORT,'NULL saved_check.id'); END;
CREATE TRIGGER identity_session_insert BEFORE INSERT ON session WHEN NEW.id IS NULL
BEGIN SELECT RAISE(ABORT,'NULL session.id'); END;
CREATE TRIGGER identity_session_update BEFORE UPDATE OF id ON session WHEN NEW.id IS NULL
BEGIN SELECT RAISE(ABORT,'NULL session.id'); END;
CREATE TRIGGER identity_subscription_insert BEFORE INSERT ON subscription WHEN NEW.id IS NULL
BEGIN SELECT RAISE(ABORT,'NULL subscription.id'); END;
CREATE TRIGGER identity_subscription_update BEFORE UPDATE OF id ON subscription WHEN NEW.id IS NULL
BEGIN SELECT RAISE(ABORT,'NULL subscription.id'); END;
CREATE TRIGGER identity_target_insert BEFORE INSERT ON target WHEN NEW.id IS NULL
BEGIN SELECT RAISE(ABORT,'NULL target.id'); END;
CREATE TRIGGER identity_target_update BEFORE UPDATE OF id ON target WHEN NEW.id IS NULL
BEGIN SELECT RAISE(ABORT,'NULL target.id'); END;
CREATE TRIGGER identity_tls_exception_insert BEFORE INSERT ON tls_exception WHEN NEW.id IS NULL
BEGIN SELECT RAISE(ABORT,'NULL tls_exception.id'); END;
CREATE TRIGGER identity_tls_exception_update BEFORE UPDATE OF id ON tls_exception WHEN NEW.id IS NULL
BEGIN SELECT RAISE(ABORT,'NULL tls_exception.id'); END;
CREATE TRIGGER identity_trust_anchor_insert BEFORE INSERT ON trust_anchor WHEN NEW.id IS NULL
BEGIN SELECT RAISE(ABORT,'NULL trust_anchor.id'); END;
CREATE TRIGGER identity_trust_anchor_update BEFORE UPDATE OF id ON trust_anchor WHEN NEW.id IS NULL
BEGIN SELECT RAISE(ABORT,'NULL trust_anchor.id'); END;

ALTER TABLE revision ADD COLUMN original_bytes INTEGER CHECK(original_bytes>=0);
CREATE INDEX revision_pending_codec ON revision(id) WHERE original_bytes IS NULL AND pruned_at IS NULL;
