-- The broker prunes messages, but a partition's offsets and rotation must survive.
CREATE TABLE kafka_partition_offset (
  topic_id TEXT NOT NULL REFERENCES kafka_topic(id) ON DELETE CASCADE,
  partition_no INTEGER NOT NULL,
  next_offset INTEGER NOT NULL,
  automatic_writes INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (topic_id, partition_no)
);

-- Earlier versions did not distinguish explicit partition choices from automatic ones.
INSERT INTO kafka_partition_offset (topic_id, partition_no, next_offset)
SELECT topic_id, partition_no, MAX(COALESCE(msg_offset, id)) + 1
FROM kafka_message GROUP BY topic_id, partition_no;
