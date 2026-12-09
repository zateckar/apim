-- ---------------------------------------------------------------------------------------------
-- v23 — what no gateway reads is not kept: two settings and three `validate` keys.
--
-- The Bun gateway was the only reader of `validateQueueDepth` and `artifactCacheMaxBytes`, and the
-- Rust gateway never read either, so both leave `shared/gateway-settings.ts`. A stored override for
-- either is inert (the resolver skips a key it does not know), but a row nothing reads is a row an
-- administrator sees on the settings screen and trusts; it goes.
--
-- `maxConcurrent`, `onSaturated` and `logEvents` were accepted on every `validate` unit and read by
-- neither gateway: the route's `validate` ignored them too, and config-build only copied them onto
-- the wire. They leave the policy vocabulary (`shared/policy.ts`), so a stored unit still carrying
-- one would fail validation and drop its whole route from the configuration document. Stripping the
-- keys here is therefore the migration, not a courtesy: it changes no behaviour, because nothing
-- was reading them.
--
-- Both `policy_entry` and `global_policy_entry` are rewritten. The triggers from schema-020 and
-- schema-022 fire on the UPDATE, so each affected route is re-rendered on the next build.
-- ---------------------------------------------------------------------------------------------

DELETE FROM gateway_setting WHERE key IN ('validateQueueDepth', 'artifactCacheMaxBytes');

UPDATE policy_entry
   SET value_json = json_remove(value_json, '$.maxConcurrent', '$.onSaturated', '$.logEvents')
 WHERE (unit_key = 'validate' OR unit_key LIKE 'operations[%].validate')
   AND json_valid(value_json)
   AND (json_type(value_json, '$.maxConcurrent') IS NOT NULL
     OR json_type(value_json, '$.onSaturated') IS NOT NULL
     OR json_type(value_json, '$.logEvents') IS NOT NULL);

UPDATE global_policy_entry
   SET value_json = json_remove(value_json, '$.maxConcurrent', '$.onSaturated', '$.logEvents')
 WHERE unit_key = 'validate'
   AND json_valid(value_json)
   AND (json_type(value_json, '$.maxConcurrent') IS NOT NULL
     OR json_type(value_json, '$.onSaturated') IS NOT NULL
     OR json_type(value_json, '$.logEvents') IS NOT NULL);
