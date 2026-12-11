-- A topic's size cap per partition (kafka-workspace, "Topic size limits and cluster capacity gate").
-- NULL is a topic the portal has not capped: one made before the rule, which keeps whatever the
-- broker has until its partitions are raised or its size is changed through the portal. The broker
-- gets `retention.bytes` from this and `segment.bytes` as half of it, always together.
ALTER TABLE kafka_topic ADD COLUMN retention_bytes INTEGER;
