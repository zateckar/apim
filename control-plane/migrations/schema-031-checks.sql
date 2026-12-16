CREATE TABLE saved_check (
  id TEXT PRIMARY KEY,
  actor TEXT NOT NULL REFERENCES principal(id) ON DELETE CASCADE,
  resource_id TEXT NOT NULL REFERENCES resource(id) ON DELETE CASCADE,
  publisher TEXT NOT NULL REFERENCES application(id) ON DELETE CASCADE,
  subscription_id TEXT REFERENCES subscription(id) ON DELETE CASCADE,
  environment TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  collection TEXT NOT NULL,
  name TEXT NOT NULL,
  schedule TEXT NOT NULL CHECK(schedule IN ('manual','hourly','promotion')),
  expected_enc TEXT NOT NULL,
  next_at TEXT NOT NULL,
  promotion_id TEXT,
  last_json TEXT,
  UNIQUE(actor, resource_id, collection, name, environment)
);
CREATE INDEX checks_due ON saved_check(next_at) WHERE schedule <> 'manual';
