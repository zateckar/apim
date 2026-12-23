-- Whether the stored request body is only its beginning (review 2026-12-23, round 4). Loaded back into
-- the form, half a body was sent as a call of its own. Rows from before this are judged by the default
-- PLAYGROUND_HISTORY_BODY_BYTES, the length a cut one has, or by the longest one where that is shorter:
-- under a smaller limit every cut body has about that length. A whole one marked by mistake only cannot be
-- loaded, and is gone after the retention.
ALTER TABLE playground_call ADD COLUMN body_truncated INTEGER NOT NULL DEFAULT 0;
UPDATE playground_call SET body_truncated = 1 WHERE length(CAST(body AS BLOB)) >=
  (SELECT min(4096, max(length(CAST(body AS BLOB))) - 2) FROM playground_call);
