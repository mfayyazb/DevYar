CREATE TABLE telegram_topics (
  chat_id INTEGER NOT NULL,
  topic_id INTEGER NOT NULL CHECK (topic_id > 0),
  name TEXT,
  last_seen INTEGER NOT NULL,
  name_updated_at INTEGER,
  PRIMARY KEY (chat_id, topic_id)
) STRICT;

INSERT INTO telegram_topics (chat_id, topic_id, name, last_seen, name_updated_at)
SELECT chat_id, topic_id, (
  SELECT json_extract(named.metadata, '$.topic_name') FROM messages named
  WHERE named.chat_id = m.chat_id AND named.topic_id = m.topic_id
    AND json_extract(named.metadata, '$.topic_name') IS NOT NULL
  ORDER BY named.updated_at DESC LIMIT 1
), max(updated_at), max(CASE WHEN json_extract(metadata, '$.topic_name') IS NOT NULL THEN updated_at END)
FROM messages m WHERE topic_id > 0 GROUP BY chat_id, topic_id;
