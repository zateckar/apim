CREATE TABLE promotion_schedule (
  id TEXT PRIMARY KEY,
  resource_id TEXT NOT NULL REFERENCES resource(id) ON DELETE CASCADE,
  application_id TEXT NOT NULL REFERENCES application(id) ON DELETE CASCADE,
  actor TEXT NOT NULL,
  environment TEXT NOT NULL,
  due_at TEXT NOT NULL,
  command_enc TEXT,
  fingerprint TEXT NOT NULL,
  request_digest TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('pending','cancelled','queued','refused')),
  operation_id TEXT,
  idempotency_key TEXT NOT NULL,
  UNIQUE(actor, idempotency_key)
);
CREATE UNIQUE INDEX one_promotion ON promotion_schedule(resource_id, environment) WHERE state='pending';
CREATE INDEX schedule_due ON promotion_schedule(due_at) WHERE state='pending';
