-- ---------------------------------------------------------------------------------------------
-- v22 — which part of the gateway document a change touched (incremental-config).
--
-- `gateway_config_epoch` (schema-020) says *that* something a document reads has changed, and every
-- cached document is thrown away when it moves. At a thousand APIs that is a 170 ms rebuild of every
-- route on every write, three times over (each gateway's document and the environment's), which is
-- what made publishing slow down as the estate grew (real-world run, 2026-12-08).
--
-- This table says *which* part. A route is a function of rows that name its resource, of its
-- environment's global policy, and of the deny rules; every trigger below marks the scope its row
-- belongs to with a sequence number larger than any before it, and the cache re-renders exactly
-- the routes whose scope moved since it last looked. Everything else in a document — subscriptions,
-- certificates, anchors, references, settings — is still rebuilt whenever the epoch moves; it is
-- small, and keeping one rule for it is worth more than the milliseconds.
--
-- Scopes: `resource:<id>`, `environment:<name>`, and `routes` (every route everywhere).
--
-- The marks are a hint the cache is allowed to trust, not the definition of the document:
-- `buildConfig` from scratch is, and the cache compares itself against it (always under test,
-- periodically in production) and starts over when they disagree. A trigger missing here is a
-- defect that comparison finds, not one a gateway serves.
-- ---------------------------------------------------------------------------------------------

CREATE TABLE gateway_config_mark (
  scope TEXT PRIMARY KEY,
  seq   INTEGER NOT NULL
);
CREATE INDEX gateway_config_mark_by_seq ON gateway_config_mark (seq);
CREATE TRIGGER mark_policy_entry_insert AFTER INSERT ON policy_entry BEGIN
  INSERT INTO gateway_config_mark (scope, seq) VALUES ('resource:' || NEW.resource_id, (SELECT COALESCE(MAX(seq), 0) + 1 FROM gateway_config_mark))
    ON CONFLICT (scope) DO UPDATE SET seq = excluded.seq;
END;
CREATE TRIGGER mark_policy_entry_update AFTER UPDATE ON policy_entry BEGIN
  INSERT INTO gateway_config_mark (scope, seq) VALUES ('resource:' || OLD.resource_id, (SELECT COALESCE(MAX(seq), 0) + 1 FROM gateway_config_mark))
    ON CONFLICT (scope) DO UPDATE SET seq = excluded.seq;
  INSERT INTO gateway_config_mark (scope, seq) VALUES ('resource:' || NEW.resource_id, (SELECT COALESCE(MAX(seq), 0) + 1 FROM gateway_config_mark))
    ON CONFLICT (scope) DO UPDATE SET seq = excluded.seq;
END;
CREATE TRIGGER mark_policy_entry_delete AFTER DELETE ON policy_entry BEGIN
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
CREATE TRIGGER mark_release_delete AFTER DELETE ON release BEGIN
  INSERT INTO gateway_config_mark (scope, seq) VALUES ('resource:' || OLD.resource_id, (SELECT COALESCE(MAX(seq), 0) + 1 FROM gateway_config_mark))
    ON CONFLICT (scope) DO UPDATE SET seq = excluded.seq;
END;

CREATE TRIGGER mark_revision_insert AFTER INSERT ON revision BEGIN
  INSERT INTO gateway_config_mark (scope, seq) VALUES ('resource:' || NEW.resource_id, (SELECT COALESCE(MAX(seq), 0) + 1 FROM gateway_config_mark))
    ON CONFLICT (scope) DO UPDATE SET seq = excluded.seq;
END;
CREATE TRIGGER mark_revision_update AFTER UPDATE ON revision BEGIN
  INSERT INTO gateway_config_mark (scope, seq) VALUES ('resource:' || OLD.resource_id, (SELECT COALESCE(MAX(seq), 0) + 1 FROM gateway_config_mark))
    ON CONFLICT (scope) DO UPDATE SET seq = excluded.seq;
  INSERT INTO gateway_config_mark (scope, seq) VALUES ('resource:' || NEW.resource_id, (SELECT COALESCE(MAX(seq), 0) + 1 FROM gateway_config_mark))
    ON CONFLICT (scope) DO UPDATE SET seq = excluded.seq;
END;
CREATE TRIGGER mark_revision_delete AFTER DELETE ON revision BEGIN
  INSERT INTO gateway_config_mark (scope, seq) VALUES ('resource:' || OLD.resource_id, (SELECT COALESCE(MAX(seq), 0) + 1 FROM gateway_config_mark))
    ON CONFLICT (scope) DO UPDATE SET seq = excluded.seq;
END;

CREATE TRIGGER mark_route_insert AFTER INSERT ON route BEGIN
  INSERT INTO gateway_config_mark (scope, seq) VALUES ('resource:' || NEW.resource_id, (SELECT COALESCE(MAX(seq), 0) + 1 FROM gateway_config_mark))
    ON CONFLICT (scope) DO UPDATE SET seq = excluded.seq;
END;
CREATE TRIGGER mark_route_update AFTER UPDATE ON route BEGIN
  INSERT INTO gateway_config_mark (scope, seq) VALUES ('resource:' || OLD.resource_id, (SELECT COALESCE(MAX(seq), 0) + 1 FROM gateway_config_mark))
    ON CONFLICT (scope) DO UPDATE SET seq = excluded.seq;
  INSERT INTO gateway_config_mark (scope, seq) VALUES ('resource:' || NEW.resource_id, (SELECT COALESCE(MAX(seq), 0) + 1 FROM gateway_config_mark))
    ON CONFLICT (scope) DO UPDATE SET seq = excluded.seq;
END;
CREATE TRIGGER mark_route_delete AFTER DELETE ON route BEGIN
  INSERT INTO gateway_config_mark (scope, seq) VALUES ('resource:' || OLD.resource_id, (SELECT COALESCE(MAX(seq), 0) + 1 FROM gateway_config_mark))
    ON CONFLICT (scope) DO UPDATE SET seq = excluded.seq;
END;

CREATE TRIGGER mark_binding_insert AFTER INSERT ON binding BEGIN
  INSERT INTO gateway_config_mark (scope, seq) VALUES ('resource:' || NEW.resource_id, (SELECT COALESCE(MAX(seq), 0) + 1 FROM gateway_config_mark))
    ON CONFLICT (scope) DO UPDATE SET seq = excluded.seq;
END;
CREATE TRIGGER mark_binding_update AFTER UPDATE ON binding BEGIN
  INSERT INTO gateway_config_mark (scope, seq) VALUES ('resource:' || OLD.resource_id, (SELECT COALESCE(MAX(seq), 0) + 1 FROM gateway_config_mark))
    ON CONFLICT (scope) DO UPDATE SET seq = excluded.seq;
  INSERT INTO gateway_config_mark (scope, seq) VALUES ('resource:' || NEW.resource_id, (SELECT COALESCE(MAX(seq), 0) + 1 FROM gateway_config_mark))
    ON CONFLICT (scope) DO UPDATE SET seq = excluded.seq;
END;
CREATE TRIGGER mark_binding_delete AFTER DELETE ON binding BEGIN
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
CREATE TRIGGER mark_route_gateway_delete AFTER DELETE ON route_gateway BEGIN
  INSERT INTO gateway_config_mark (scope, seq) VALUES ('resource:' || OLD.resource_id, (SELECT COALESCE(MAX(seq), 0) + 1 FROM gateway_config_mark))
    ON CONFLICT (scope) DO UPDATE SET seq = excluded.seq;
END;

CREATE TRIGGER mark_tls_exception_insert AFTER INSERT ON tls_exception BEGIN
  INSERT INTO gateway_config_mark (scope, seq) VALUES ('resource:' || NEW.resource_id, (SELECT COALESCE(MAX(seq), 0) + 1 FROM gateway_config_mark))
    ON CONFLICT (scope) DO UPDATE SET seq = excluded.seq;
END;
CREATE TRIGGER mark_tls_exception_update AFTER UPDATE ON tls_exception BEGIN
  INSERT INTO gateway_config_mark (scope, seq) VALUES ('resource:' || OLD.resource_id, (SELECT COALESCE(MAX(seq), 0) + 1 FROM gateway_config_mark))
    ON CONFLICT (scope) DO UPDATE SET seq = excluded.seq;
  INSERT INTO gateway_config_mark (scope, seq) VALUES ('resource:' || NEW.resource_id, (SELECT COALESCE(MAX(seq), 0) + 1 FROM gateway_config_mark))
    ON CONFLICT (scope) DO UPDATE SET seq = excluded.seq;
END;
CREATE TRIGGER mark_tls_exception_delete AFTER DELETE ON tls_exception BEGIN
  INSERT INTO gateway_config_mark (scope, seq) VALUES ('resource:' || OLD.resource_id, (SELECT COALESCE(MAX(seq), 0) + 1 FROM gateway_config_mark))
    ON CONFLICT (scope) DO UPDATE SET seq = excluded.seq;
END;

CREATE TRIGGER mark_body_capture_insert AFTER INSERT ON body_capture BEGIN
  INSERT INTO gateway_config_mark (scope, seq) VALUES ('resource:' || NEW.resource_id, (SELECT COALESCE(MAX(seq), 0) + 1 FROM gateway_config_mark))
    ON CONFLICT (scope) DO UPDATE SET seq = excluded.seq;
END;
CREATE TRIGGER mark_body_capture_update AFTER UPDATE ON body_capture BEGIN
  INSERT INTO gateway_config_mark (scope, seq) VALUES ('resource:' || OLD.resource_id, (SELECT COALESCE(MAX(seq), 0) + 1 FROM gateway_config_mark))
    ON CONFLICT (scope) DO UPDATE SET seq = excluded.seq;
  INSERT INTO gateway_config_mark (scope, seq) VALUES ('resource:' || NEW.resource_id, (SELECT COALESCE(MAX(seq), 0) + 1 FROM gateway_config_mark))
    ON CONFLICT (scope) DO UPDATE SET seq = excluded.seq;
END;
CREATE TRIGGER mark_body_capture_delete AFTER DELETE ON body_capture BEGIN
  INSERT INTO gateway_config_mark (scope, seq) VALUES ('resource:' || OLD.resource_id, (SELECT COALESCE(MAX(seq), 0) + 1 FROM gateway_config_mark))
    ON CONFLICT (scope) DO UPDATE SET seq = excluded.seq;
END;

CREATE TRIGGER mark_product_member_insert AFTER INSERT ON product_member BEGIN
  INSERT INTO gateway_config_mark (scope, seq) VALUES ('resource:' || NEW.resource_id, (SELECT COALESCE(MAX(seq), 0) + 1 FROM gateway_config_mark))
    ON CONFLICT (scope) DO UPDATE SET seq = excluded.seq;
END;
CREATE TRIGGER mark_product_member_update AFTER UPDATE ON product_member BEGIN
  INSERT INTO gateway_config_mark (scope, seq) VALUES ('resource:' || OLD.resource_id, (SELECT COALESCE(MAX(seq), 0) + 1 FROM gateway_config_mark))
    ON CONFLICT (scope) DO UPDATE SET seq = excluded.seq;
  INSERT INTO gateway_config_mark (scope, seq) VALUES ('resource:' || NEW.resource_id, (SELECT COALESCE(MAX(seq), 0) + 1 FROM gateway_config_mark))
    ON CONFLICT (scope) DO UPDATE SET seq = excluded.seq;
END;
CREATE TRIGGER mark_product_member_delete AFTER DELETE ON product_member BEGIN
  INSERT INTO gateway_config_mark (scope, seq) VALUES ('resource:' || OLD.resource_id, (SELECT COALESCE(MAX(seq), 0) + 1 FROM gateway_config_mark))
    ON CONFLICT (scope) DO UPDATE SET seq = excluded.seq;
END;

CREATE TRIGGER mark_resource_insert AFTER INSERT ON resource BEGIN
  INSERT INTO gateway_config_mark (scope, seq) VALUES ('resource:' || NEW.id, (SELECT COALESCE(MAX(seq), 0) + 1 FROM gateway_config_mark))
    ON CONFLICT (scope) DO UPDATE SET seq = excluded.seq;
END;
CREATE TRIGGER mark_resource_update AFTER UPDATE ON resource BEGIN
  INSERT INTO gateway_config_mark (scope, seq) VALUES ('resource:' || OLD.id, (SELECT COALESCE(MAX(seq), 0) + 1 FROM gateway_config_mark))
    ON CONFLICT (scope) DO UPDATE SET seq = excluded.seq;
  INSERT INTO gateway_config_mark (scope, seq) VALUES ('resource:' || NEW.id, (SELECT COALESCE(MAX(seq), 0) + 1 FROM gateway_config_mark))
    ON CONFLICT (scope) DO UPDATE SET seq = excluded.seq;
END;
CREATE TRIGGER mark_resource_delete AFTER DELETE ON resource BEGIN
  INSERT INTO gateway_config_mark (scope, seq) VALUES ('resource:' || OLD.id, (SELECT COALESCE(MAX(seq), 0) + 1 FROM gateway_config_mark))
    ON CONFLICT (scope) DO UPDATE SET seq = excluded.seq;
END;

-- An environment's global policy is merged under every route served there.
CREATE TRIGGER mark_global_policy_entry_insert AFTER INSERT ON global_policy_entry BEGIN
  INSERT INTO gateway_config_mark (scope, seq) VALUES ('environment:' || NEW.environment, (SELECT COALESCE(MAX(seq), 0) + 1 FROM gateway_config_mark))
    ON CONFLICT (scope) DO UPDATE SET seq = excluded.seq;
END;
CREATE TRIGGER mark_global_policy_entry_update AFTER UPDATE ON global_policy_entry BEGIN
  INSERT INTO gateway_config_mark (scope, seq) VALUES ('environment:' || OLD.environment, (SELECT COALESCE(MAX(seq), 0) + 1 FROM gateway_config_mark))
    ON CONFLICT (scope) DO UPDATE SET seq = excluded.seq;
  INSERT INTO gateway_config_mark (scope, seq) VALUES ('environment:' || NEW.environment, (SELECT COALESCE(MAX(seq), 0) + 1 FROM gateway_config_mark))
    ON CONFLICT (scope) DO UPDATE SET seq = excluded.seq;
END;
CREATE TRIGGER mark_global_policy_entry_delete AFTER DELETE ON global_policy_entry BEGIN
  INSERT INTO gateway_config_mark (scope, seq) VALUES ('environment:' || OLD.environment, (SELECT COALESCE(MAX(seq), 0) + 1 FROM gateway_config_mark))
    ON CONFLICT (scope) DO UPDATE SET seq = excluded.seq;
END;

-- A deny rule can take any route in any environment out of the document.
CREATE TRIGGER mark_egress_deny_rule_insert AFTER INSERT ON egress_deny_rule BEGIN
  INSERT INTO gateway_config_mark (scope, seq) VALUES ('routes', (SELECT COALESCE(MAX(seq), 0) + 1 FROM gateway_config_mark))
    ON CONFLICT (scope) DO UPDATE SET seq = excluded.seq;
END;
CREATE TRIGGER mark_egress_deny_rule_update AFTER UPDATE ON egress_deny_rule BEGIN
  INSERT INTO gateway_config_mark (scope, seq) VALUES ('routes', (SELECT COALESCE(MAX(seq), 0) + 1 FROM gateway_config_mark))
    ON CONFLICT (scope) DO UPDATE SET seq = excluded.seq;
END;
CREATE TRIGGER mark_egress_deny_rule_delete AFTER DELETE ON egress_deny_rule BEGIN
  INSERT INTO gateway_config_mark (scope, seq) VALUES ('routes', (SELECT COALESCE(MAX(seq), 0) + 1 FROM gateway_config_mark))
    ON CONFLICT (scope) DO UPDATE SET seq = excluded.seq;
END;

-- A route carries its artifact's kind and size, so the routes whose revision names the digest move
-- with the row. `WHERE true` is SQLite's parsing rule for an upsert fed by a SELECT.
CREATE TRIGGER mark_artifact_insert AFTER INSERT ON artifact BEGIN
  INSERT INTO gateway_config_mark (scope, seq)
    SELECT 'resource:' || resource_id, (SELECT COALESCE(MAX(seq), 0) + 1 FROM gateway_config_mark)
      FROM revision WHERE artifact_digest = NEW.digest AND true
    ON CONFLICT (scope) DO UPDATE SET seq = excluded.seq;
END;
CREATE TRIGGER mark_artifact_update AFTER UPDATE ON artifact BEGIN
  INSERT INTO gateway_config_mark (scope, seq)
    SELECT 'resource:' || resource_id, (SELECT COALESCE(MAX(seq), 0) + 1 FROM gateway_config_mark)
      FROM revision WHERE artifact_digest = OLD.digest AND true
    ON CONFLICT (scope) DO UPDATE SET seq = excluded.seq;
  INSERT INTO gateway_config_mark (scope, seq)
    SELECT 'resource:' || resource_id, (SELECT COALESCE(MAX(seq), 0) + 1 FROM gateway_config_mark)
      FROM revision WHERE artifact_digest = NEW.digest AND true
    ON CONFLICT (scope) DO UPDATE SET seq = excluded.seq;
END;
CREATE TRIGGER mark_artifact_delete AFTER DELETE ON artifact BEGIN
  INSERT INTO gateway_config_mark (scope, seq)
    SELECT 'resource:' || resource_id, (SELECT COALESCE(MAX(seq), 0) + 1 FROM gateway_config_mark)
      FROM revision WHERE artifact_digest = OLD.digest AND true
    ON CONFLICT (scope) DO UPDATE SET seq = excluded.seq;
END;
