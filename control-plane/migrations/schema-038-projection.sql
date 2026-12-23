-- Keep positions, weights and the existing docids. Only lookup and facet fields need stored text.
DROP TRIGGER remove_search_projection;
ALTER TABLE resource_fts RENAME TO previous_fts;
CREATE VIRTUAL TABLE resource_fts USING fts5(
  resource_id UNINDEXED, indexed_name, title, summary, description, indexed_tags, operations,
  name UNINDEXED, tags UNINDEXED,
  tokenize='unicode61 remove_diacritics 2', content='', contentless_delete=1, contentless_unindexed=1
);
INSERT INTO resource_fts(rowid,resource_id,indexed_name,title,summary,description,indexed_tags,operations,name,tags)
  SELECT rowid,resource_id,name,title,summary,description,tags,operations,name,tags FROM previous_fts;
DROP TABLE previous_fts;
CREATE TRIGGER remove_search_projection AFTER DELETE ON resource_search_key BEGIN
  DELETE FROM resource_fts WHERE rowid=OLD.docid;
END;

CREATE INDEX subscription_by_created ON subscription(created_at DESC,id);
