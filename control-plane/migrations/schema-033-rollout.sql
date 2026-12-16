CREATE TABLE poll_rollout (
  environment TEXT PRIMARY KEY,
  revision INTEGER NOT NULL,
  mode TEXT NOT NULL CHECK(mode IN ('automatic','paused','rollback')),
  pinned_json TEXT NOT NULL
);
