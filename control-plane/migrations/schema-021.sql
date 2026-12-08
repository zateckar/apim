-- ---------------------------------------------------------------------------------------------
-- v21 — an MCP server can be generated from a REST API (mcp-from-rest).
--
-- A generated MCP server is an ordinary resource of kind `mcp`, owned by the application that owns
-- the REST API it fronts, whose definition is derived from that API's operations rather than uploaded.
-- `generated_from` is the source marker, as `kafka_topic` is for a topic's API (schema-016): the
-- definition cannot be hand-edited while it is set, and `regenerate` knows what to derive from.
--
-- JSON, not columns, because it is one fact with three parts that only this feature reads:
--   {"from":"rest","resourceId":"<the REST resource>","revision":<the REST rev last derived from>,
--    "operationIds":["…"] | null}
-- `operationIds: null` means every operation, so a new operation on the REST API is picked up by the
-- next regeneration; a list means exactly those, and an operation dropped from the REST API is reported
-- rather than silently kept. The REST resource is not a foreign key on purpose: deleting the REST API
-- leaves its generated server answering what it already has, and regeneration says the source is gone.
-- ---------------------------------------------------------------------------------------------

ALTER TABLE resource ADD COLUMN generated_from TEXT;
