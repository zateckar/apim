-- ---------------------------------------------------------------------------------------------
-- v27 — a broker topic is adopted only when this portal created it, and a grant is told apart by
-- whether it came with its parent (kafka-workspace, "The broker is real where a stage names one" and
-- "Companions follow their parent"; review 2026-12-11 §K1 and §K2).
--
-- broker_claim: what the portal knows about the broker's topic of this name, for this row.
--   0  no create has been sent for this row
--   1  a create was sent and its answer is not known — a retry may adopt the topic it made
--   2  the topic was created by this portal — the only topic the portal deletes on the broker
--   3  the name was already on the broker, and was not this portal's: refused, never adopted
-- A row written before this is a topic the portal already has in service (ready) or has finished
-- deleting; both are treated as the portal's own. An in-flight create before this is `0`: it is not
-- adopted, because nothing says the portal sent it.
-- ---------------------------------------------------------------------------------------------
ALTER TABLE kafka_topic ADD COLUMN broker_claim INTEGER NOT NULL DEFAULT 0;
UPDATE kafka_topic SET broker_claim = 2
 WHERE state = 'ready'
    OR (state = 'deleted' AND EXISTS (
          SELECT 1 FROM integration_event e
           WHERE e.subject = kafka_topic.id AND e.kind = 'topic.create' AND e.state = 'delivered'));

-- companion: 1 when this DESCRIBE or DELETE came with its parent in the same request — DESCRIBE with a
-- READ or WRITE, DELETE with a WRITE — so it goes with that parent and is not revoked on its own. 0 when
-- it was asked for on its own, which is independent and is revoked like any other grant. The rows
-- written before this follow the same rule, applied to the request they were asked for in.
ALTER TABLE kafka_access ADD COLUMN companion INTEGER NOT NULL DEFAULT 0;
UPDATE kafka_access SET companion = 1
 WHERE operation IN ('describe', 'delete') AND EXISTS (
   SELECT 1 FROM kafka_access p
    WHERE p.request_id = kafka_access.request_id
      AND p.topic_id = kafka_access.topic_id
      AND p.principal IS kafka_access.principal
      AND ((kafka_access.operation = 'describe' AND p.operation IN ('read', 'write'))
        OR (kafka_access.operation = 'delete' AND p.operation = 'write')));
