-- Global rules and the exceptions to them (openspec/specs/api-policy-controls).
--
-- `global_policy_entry` held one value per unit, and an API's own value beat it. A global rule now
-- outranks the API's own rules, an environment may hold several of one type in an administrator's
-- order, and the only way round one is an exception stored apart from what the owner can write.
--
-- The rows are converted by `migrate-global-rules.ts`, which drops the old table when it is done:
-- telling a copy from a deviation needs the comparison by effect, and SQL has none.
CREATE TABLE global_rule (
  id          TEXT PRIMARY KEY NOT NULL,
  environment TEXT NOT NULL,
  -- Lowest first. A later rule wins over an earlier one where the two touch the same thing.
  position    INTEGER NOT NULL,
  unit_key    TEXT NOT NULL,
  value_json  TEXT NOT NULL CHECK (json_valid(value_json)),
  owner_may   TEXT NOT NULL CHECK (owner_may IN ('fixed','stricter','replace')),
  enabled     INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0,1)),
  updated_by  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);
CREATE INDEX global_rule_by_environment ON global_rule(environment, position);

-- `off`: the rule does not apply to this API. `value`: it applies with this value instead.
CREATE TABLE global_rule_exception (
  rule_id     TEXT NOT NULL REFERENCES global_rule(id) ON DELETE CASCADE,
  resource_id TEXT NOT NULL REFERENCES resource(id) ON DELETE CASCADE,
  kind        TEXT NOT NULL CHECK (kind IN ('off','value')),
  value_json  TEXT CHECK ((kind = 'value') = (value_json IS NOT NULL) AND (value_json IS NULL OR json_valid(value_json))),
  reason      TEXT NOT NULL,
  created_by  TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  PRIMARY KEY (rule_id, resource_id)
) WITHOUT ROWID;
CREATE INDEX global_rule_exception_by_resource ON global_rule_exception(resource_id);

-- An environment is given its subscription-key rule once. Without this row an administrator who
-- removed the rule would find it back after the next restart.
CREATE TABLE global_rule_seed (
  environment TEXT PRIMARY KEY NOT NULL,
  seeded_at   TEXT NOT NULL
) WITHOUT ROWID;

CREATE TRIGGER config_global_rule_insert AFTER INSERT ON global_rule BEGIN UPDATE gateway_config_epoch SET epoch = epoch + 1 WHERE singleton = 1; END;
CREATE TRIGGER config_global_rule_update AFTER UPDATE ON global_rule BEGIN UPDATE gateway_config_epoch SET epoch = epoch + 1 WHERE singleton = 1; END;
CREATE TRIGGER config_global_rule_delete AFTER DELETE ON global_rule BEGIN UPDATE gateway_config_epoch SET epoch = epoch + 1 WHERE singleton = 1; END;
CREATE TRIGGER config_global_rule_exception_insert AFTER INSERT ON global_rule_exception BEGIN UPDATE gateway_config_epoch SET epoch = epoch + 1 WHERE singleton = 1; END;
CREATE TRIGGER config_global_rule_exception_update AFTER UPDATE ON global_rule_exception BEGIN UPDATE gateway_config_epoch SET epoch = epoch + 1 WHERE singleton = 1; END;
CREATE TRIGGER config_global_rule_exception_delete AFTER DELETE ON global_rule_exception BEGIN UPDATE gateway_config_epoch SET epoch = epoch + 1 WHERE singleton = 1; END;

-- A rule reaches every route in its environment. An exception reaches one API.
CREATE TRIGGER mark_global_rule_insert AFTER INSERT ON global_rule BEGIN
  INSERT INTO gateway_config_mark (scope, seq) VALUES ('environment:' || NEW.environment, (SELECT COALESCE(MAX(seq), 0) + 1 FROM gateway_config_mark))
    ON CONFLICT (scope) DO UPDATE SET seq = excluded.seq;
END;
CREATE TRIGGER mark_global_rule_update AFTER UPDATE ON global_rule BEGIN
  INSERT INTO gateway_config_mark (scope, seq) VALUES ('environment:' || OLD.environment, (SELECT COALESCE(MAX(seq), 0) + 1 FROM gateway_config_mark))
    ON CONFLICT (scope) DO UPDATE SET seq = excluded.seq;
  INSERT INTO gateway_config_mark (scope, seq) VALUES ('environment:' || NEW.environment, (SELECT COALESCE(MAX(seq), 0) + 1 FROM gateway_config_mark))
    ON CONFLICT (scope) DO UPDATE SET seq = excluded.seq;
END;
CREATE TRIGGER mark_global_rule_delete AFTER DELETE ON global_rule BEGIN
  INSERT INTO gateway_config_mark (scope, seq) VALUES ('environment:' || OLD.environment, (SELECT COALESCE(MAX(seq), 0) + 1 FROM gateway_config_mark))
    ON CONFLICT (scope) DO UPDATE SET seq = excluded.seq;
END;
CREATE TRIGGER mark_global_rule_exception_insert AFTER INSERT ON global_rule_exception BEGIN
  INSERT INTO gateway_config_mark (scope, seq) VALUES ('resource:' || NEW.resource_id, (SELECT COALESCE(MAX(seq), 0) + 1 FROM gateway_config_mark))
    ON CONFLICT (scope) DO UPDATE SET seq = excluded.seq;
END;
CREATE TRIGGER mark_global_rule_exception_update AFTER UPDATE ON global_rule_exception BEGIN
  INSERT INTO gateway_config_mark (scope, seq) VALUES ('resource:' || OLD.resource_id, (SELECT COALESCE(MAX(seq), 0) + 1 FROM gateway_config_mark))
    ON CONFLICT (scope) DO UPDATE SET seq = excluded.seq;
  INSERT INTO gateway_config_mark (scope, seq) VALUES ('resource:' || NEW.resource_id, (SELECT COALESCE(MAX(seq), 0) + 1 FROM gateway_config_mark))
    ON CONFLICT (scope) DO UPDATE SET seq = excluded.seq;
END;
CREATE TRIGGER mark_global_rule_exception_delete AFTER DELETE ON global_rule_exception BEGIN
  INSERT INTO gateway_config_mark (scope, seq) VALUES ('resource:' || OLD.resource_id, (SELECT COALESCE(MAX(seq), 0) + 1 FROM gateway_config_mark))
    ON CONFLICT (scope) DO UPDATE SET seq = excluded.seq;
END;
