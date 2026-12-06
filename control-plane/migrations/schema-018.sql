-- ---------------------------------------------------------------------------------------------
-- v18 — a stage's own policy is the policy written there, not a copy of it.
--
-- `environment_override` held the document a stage was last *configured* with, and a promotion
-- into that stage started from it. Nothing else that writes `policy_entry` — a unit edit, a
-- copy-from, a seeded unit — updated it, so the next promotion put back what the stage had before
-- the edit. What it recorded is now read from `policy_entry.origin`: a unit set on the stage is
-- `'local'`, one a promotion carried is `'seeded'`, and a stage with any `'local'` unit keeps its
-- own document, as it is now.
--
-- Until this version the operation spine wrote every unit `'local'`, promoted or not. Rows a
-- promotion wrote into a stage that was never configured with a policy of its own become
-- `'seeded'`, which is what the promotion that reads them next has always taken them to be. A unit
-- edited on such a stage since is among them and stays replaceable, as it was.
-- ---------------------------------------------------------------------------------------------

UPDATE policy_entry
   SET origin = 'seeded'
 WHERE origin = 'local'
   AND EXISTS (
     SELECT 1 FROM operation o
      WHERE o.kind = 'promote'
        AND o.resource_id = policy_entry.resource_id
        AND o.environment = policy_entry.environment
   )
   AND NOT EXISTS (
     SELECT 1 FROM environment_override e
      WHERE e.resource_id = policy_entry.resource_id
        AND e.environment = policy_entry.environment
   );

DROP TABLE environment_override;
