-- Every change that can affect a gateway document advances this epoch in the same transaction.
-- Poll heartbeats, telemetry, quota and queues deliberately do not advance it.
CREATE TABLE gateway_config_epoch (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  epoch INTEGER NOT NULL
);
INSERT INTO gateway_config_epoch (singleton, epoch) VALUES (1, 0);

CREATE TRIGGER config_application_insert AFTER INSERT ON application BEGIN UPDATE gateway_config_epoch SET epoch = epoch + 1 WHERE singleton = 1; END;
CREATE TRIGGER config_application_update AFTER UPDATE ON application BEGIN UPDATE gateway_config_epoch SET epoch = epoch + 1 WHERE singleton = 1; END;
CREATE TRIGGER config_application_delete AFTER DELETE ON application BEGIN UPDATE gateway_config_epoch SET epoch = epoch + 1 WHERE singleton = 1; END;

CREATE TRIGGER config_product_insert AFTER INSERT ON product BEGIN UPDATE gateway_config_epoch SET epoch = epoch + 1 WHERE singleton = 1; END;
CREATE TRIGGER config_product_update AFTER UPDATE ON product BEGIN UPDATE gateway_config_epoch SET epoch = epoch + 1 WHERE singleton = 1; END;
CREATE TRIGGER config_product_delete AFTER DELETE ON product BEGIN UPDATE gateway_config_epoch SET epoch = epoch + 1 WHERE singleton = 1; END;

CREATE TRIGGER config_product_member_insert AFTER INSERT ON product_member BEGIN UPDATE gateway_config_epoch SET epoch = epoch + 1 WHERE singleton = 1; END;
CREATE TRIGGER config_product_member_update AFTER UPDATE ON product_member BEGIN UPDATE gateway_config_epoch SET epoch = epoch + 1 WHERE singleton = 1; END;
CREATE TRIGGER config_product_member_delete AFTER DELETE ON product_member BEGIN UPDATE gateway_config_epoch SET epoch = epoch + 1 WHERE singleton = 1; END;

CREATE TRIGGER config_subscription_insert AFTER INSERT ON subscription BEGIN UPDATE gateway_config_epoch SET epoch = epoch + 1 WHERE singleton = 1; END;
CREATE TRIGGER config_subscription_update AFTER UPDATE ON subscription BEGIN UPDATE gateway_config_epoch SET epoch = epoch + 1 WHERE singleton = 1; END;
CREATE TRIGGER config_subscription_delete AFTER DELETE ON subscription BEGIN UPDATE gateway_config_epoch SET epoch = epoch + 1 WHERE singleton = 1; END;

CREATE TRIGGER config_release_insert AFTER INSERT ON release BEGIN UPDATE gateway_config_epoch SET epoch = epoch + 1 WHERE singleton = 1; END;
CREATE TRIGGER config_release_update AFTER UPDATE ON release BEGIN UPDATE gateway_config_epoch SET epoch = epoch + 1 WHERE singleton = 1; END;
CREATE TRIGGER config_release_delete AFTER DELETE ON release BEGIN UPDATE gateway_config_epoch SET epoch = epoch + 1 WHERE singleton = 1; END;

CREATE TRIGGER config_resource_insert AFTER INSERT ON resource BEGIN UPDATE gateway_config_epoch SET epoch = epoch + 1 WHERE singleton = 1; END;
CREATE TRIGGER config_resource_update AFTER UPDATE ON resource BEGIN UPDATE gateway_config_epoch SET epoch = epoch + 1 WHERE singleton = 1; END;
CREATE TRIGGER config_resource_delete AFTER DELETE ON resource BEGIN UPDATE gateway_config_epoch SET epoch = epoch + 1 WHERE singleton = 1; END;

CREATE TRIGGER config_revision_insert AFTER INSERT ON revision BEGIN UPDATE gateway_config_epoch SET epoch = epoch + 1 WHERE singleton = 1; END;
CREATE TRIGGER config_revision_update AFTER UPDATE ON revision BEGIN UPDATE gateway_config_epoch SET epoch = epoch + 1 WHERE singleton = 1; END;
CREATE TRIGGER config_revision_delete AFTER DELETE ON revision BEGIN UPDATE gateway_config_epoch SET epoch = epoch + 1 WHERE singleton = 1; END;

CREATE TRIGGER config_route_insert AFTER INSERT ON route BEGIN UPDATE gateway_config_epoch SET epoch = epoch + 1 WHERE singleton = 1; END;
CREATE TRIGGER config_route_update AFTER UPDATE ON route BEGIN UPDATE gateway_config_epoch SET epoch = epoch + 1 WHERE singleton = 1; END;
CREATE TRIGGER config_route_delete AFTER DELETE ON route BEGIN UPDATE gateway_config_epoch SET epoch = epoch + 1 WHERE singleton = 1; END;

CREATE TRIGGER config_binding_insert AFTER INSERT ON binding BEGIN UPDATE gateway_config_epoch SET epoch = epoch + 1 WHERE singleton = 1; END;
CREATE TRIGGER config_binding_update AFTER UPDATE ON binding BEGIN UPDATE gateway_config_epoch SET epoch = epoch + 1 WHERE singleton = 1; END;
CREATE TRIGGER config_binding_delete AFTER DELETE ON binding BEGIN UPDATE gateway_config_epoch SET epoch = epoch + 1 WHERE singleton = 1; END;

CREATE TRIGGER config_route_gateway_insert AFTER INSERT ON route_gateway BEGIN UPDATE gateway_config_epoch SET epoch = epoch + 1 WHERE singleton = 1; END;
CREATE TRIGGER config_route_gateway_update AFTER UPDATE ON route_gateway BEGIN UPDATE gateway_config_epoch SET epoch = epoch + 1 WHERE singleton = 1; END;
CREATE TRIGGER config_route_gateway_delete AFTER DELETE ON route_gateway BEGIN UPDATE gateway_config_epoch SET epoch = epoch + 1 WHERE singleton = 1; END;

CREATE TRIGGER config_artifact_insert AFTER INSERT ON artifact BEGIN UPDATE gateway_config_epoch SET epoch = epoch + 1 WHERE singleton = 1; END;
CREATE TRIGGER config_artifact_update AFTER UPDATE ON artifact BEGIN UPDATE gateway_config_epoch SET epoch = epoch + 1 WHERE singleton = 1; END;
CREATE TRIGGER config_artifact_delete AFTER DELETE ON artifact BEGIN UPDATE gateway_config_epoch SET epoch = epoch + 1 WHERE singleton = 1; END;

CREATE TRIGGER config_tls_exception_insert AFTER INSERT ON tls_exception BEGIN UPDATE gateway_config_epoch SET epoch = epoch + 1 WHERE singleton = 1; END;
CREATE TRIGGER config_tls_exception_update AFTER UPDATE ON tls_exception BEGIN UPDATE gateway_config_epoch SET epoch = epoch + 1 WHERE singleton = 1; END;
CREATE TRIGGER config_tls_exception_delete AFTER DELETE ON tls_exception BEGIN UPDATE gateway_config_epoch SET epoch = epoch + 1 WHERE singleton = 1; END;

CREATE TRIGGER config_body_capture_insert AFTER INSERT ON body_capture BEGIN UPDATE gateway_config_epoch SET epoch = epoch + 1 WHERE singleton = 1; END;
CREATE TRIGGER config_body_capture_update AFTER UPDATE ON body_capture BEGIN UPDATE gateway_config_epoch SET epoch = epoch + 1 WHERE singleton = 1; END;
CREATE TRIGGER config_body_capture_delete AFTER DELETE ON body_capture BEGIN UPDATE gateway_config_epoch SET epoch = epoch + 1 WHERE singleton = 1; END;

CREATE TRIGGER config_policy_entry_insert AFTER INSERT ON policy_entry BEGIN UPDATE gateway_config_epoch SET epoch = epoch + 1 WHERE singleton = 1; END;
CREATE TRIGGER config_policy_entry_update AFTER UPDATE ON policy_entry BEGIN UPDATE gateway_config_epoch SET epoch = epoch + 1 WHERE singleton = 1; END;
CREATE TRIGGER config_policy_entry_delete AFTER DELETE ON policy_entry BEGIN UPDATE gateway_config_epoch SET epoch = epoch + 1 WHERE singleton = 1; END;

CREATE TRIGGER config_global_policy_entry_insert AFTER INSERT ON global_policy_entry BEGIN UPDATE gateway_config_epoch SET epoch = epoch + 1 WHERE singleton = 1; END;
CREATE TRIGGER config_global_policy_entry_update AFTER UPDATE ON global_policy_entry BEGIN UPDATE gateway_config_epoch SET epoch = epoch + 1 WHERE singleton = 1; END;
CREATE TRIGGER config_global_policy_entry_delete AFTER DELETE ON global_policy_entry BEGIN UPDATE gateway_config_epoch SET epoch = epoch + 1 WHERE singleton = 1; END;

CREATE TRIGGER config_certificate_insert AFTER INSERT ON certificate BEGIN UPDATE gateway_config_epoch SET epoch = epoch + 1 WHERE singleton = 1; END;
CREATE TRIGGER config_certificate_update AFTER UPDATE ON certificate BEGIN UPDATE gateway_config_epoch SET epoch = epoch + 1 WHERE singleton = 1; END;
CREATE TRIGGER config_certificate_delete AFTER DELETE ON certificate BEGIN UPDATE gateway_config_epoch SET epoch = epoch + 1 WHERE singleton = 1; END;

CREATE TRIGGER config_trust_anchor_insert AFTER INSERT ON trust_anchor BEGIN UPDATE gateway_config_epoch SET epoch = epoch + 1 WHERE singleton = 1; END;
CREATE TRIGGER config_trust_anchor_update AFTER UPDATE ON trust_anchor BEGIN UPDATE gateway_config_epoch SET epoch = epoch + 1 WHERE singleton = 1; END;
CREATE TRIGGER config_trust_anchor_delete AFTER DELETE ON trust_anchor BEGIN UPDATE gateway_config_epoch SET epoch = epoch + 1 WHERE singleton = 1; END;

CREATE TRIGGER config_egress_deny_rule_insert AFTER INSERT ON egress_deny_rule BEGIN UPDATE gateway_config_epoch SET epoch = epoch + 1 WHERE singleton = 1; END;
CREATE TRIGGER config_egress_deny_rule_update AFTER UPDATE ON egress_deny_rule BEGIN UPDATE gateway_config_epoch SET epoch = epoch + 1 WHERE singleton = 1; END;
CREATE TRIGGER config_egress_deny_rule_delete AFTER DELETE ON egress_deny_rule BEGIN UPDATE gateway_config_epoch SET epoch = epoch + 1 WHERE singleton = 1; END;

CREATE TRIGGER config_gateway_setting_insert AFTER INSERT ON gateway_setting BEGIN UPDATE gateway_config_epoch SET epoch = epoch + 1 WHERE singleton = 1; END;
CREATE TRIGGER config_gateway_setting_update AFTER UPDATE ON gateway_setting BEGIN UPDATE gateway_config_epoch SET epoch = epoch + 1 WHERE singleton = 1; END;
CREATE TRIGGER config_gateway_setting_delete AFTER DELETE ON gateway_setting BEGIN UPDATE gateway_config_epoch SET epoch = epoch + 1 WHERE singleton = 1; END;

CREATE TRIGGER config_app_credential_insert AFTER INSERT ON app_credential BEGIN UPDATE gateway_config_epoch SET epoch = epoch + 1 WHERE singleton = 1; END;
CREATE TRIGGER config_app_credential_update AFTER UPDATE ON app_credential BEGIN UPDATE gateway_config_epoch SET epoch = epoch + 1 WHERE singleton = 1; END;
CREATE TRIGGER config_app_credential_delete AFTER DELETE ON app_credential BEGIN UPDATE gateway_config_epoch SET epoch = epoch + 1 WHERE singleton = 1; END;
