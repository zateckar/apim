-- ---------------------------------------------------------------------------------------------
-- v24 — what a reader has read is kept per reader, on the control plane.
--
-- Until now "read" lived in each browser's localStorage, so a message read on one device was unread
-- on another, and clearing the browser marked the whole mailbox unread again. A row here says that
-- one principal has read one outbox event. It is a marker rather than a state machine: nothing moves
-- it between states, and an absent row simply means "unread".
--
-- The key is the pair, so two readers of the same message keep separate answers, and removing either
-- the reader or the event removes the marker with it. No existing table is rebuilt, so the runner
-- does not need to toggle foreign keys for this step.
-- ---------------------------------------------------------------------------------------------

CREATE TABLE mail_read_state (
  principal_id         TEXT NOT NULL REFERENCES principal(id) ON DELETE CASCADE,
  integration_event_id TEXT NOT NULL REFERENCES integration_event(id) ON DELETE CASCADE,
  read_at              TEXT NOT NULL,
  PRIMARY KEY (principal_id, integration_event_id)
);
