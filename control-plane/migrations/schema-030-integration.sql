-- Advisory checks and immutable announcements. Acknowledgement is a receipt, never authorization.
CREATE TABLE quality_profile (
  id INTEGER PRIMARY KEY CHECK(id = 1),
  checks_json TEXT NOT NULL
);
CREATE TABLE migration_notice (
  id TEXT PRIMARY KEY,
  resource_id TEXT NOT NULL REFERENCES resource(id) ON DELETE CASCADE,
  successor_id TEXT NOT NULL REFERENCES resource(id) ON DELETE CASCADE,
  environment TEXT NOT NULL,
  publisher TEXT NOT NULL REFERENCES application(id) ON DELETE CASCADE,
  target_date TEXT NOT NULL,
  created_at TEXT NOT NULL,
  CHECK (resource_id <> successor_id)
);
CREATE INDEX notices_by_resource ON migration_notice(resource_id, environment, created_at);
CREATE TABLE migration_receipt (
  notice_id TEXT NOT NULL REFERENCES migration_notice(id) ON DELETE CASCADE,
  application_id TEXT NOT NULL REFERENCES application(id) ON DELETE CASCADE,
  acknowledged_at TEXT NOT NULL,
  PRIMARY KEY (notice_id, application_id)
);
