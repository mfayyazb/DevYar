CREATE TABLE messages (
  chat_id INTEGER NOT NULL,
  message_id INTEGER NOT NULL,
  topic_id INTEGER NOT NULL DEFAULT 0,
  reply_to_id INTEGER,
  sender_id INTEGER,
  sender_name TEXT,
  text TEXT NOT NULL DEFAULT '',
  metadata TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(metadata) AND json_type(metadata) = 'object'),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (chat_id, message_id)
) STRICT;

CREATE INDEX messages_replies ON messages (chat_id, topic_id, reply_to_id, message_id);
CREATE INDEX messages_topic_date ON messages (chat_id, topic_id, created_at);
CREATE INDEX messages_expiry ON messages (created_at);

CREATE TABLE resources (
  id TEXT PRIMARY KEY NOT NULL,
  title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 160),
  content TEXT NOT NULL,
  summary TEXT CHECK (summary IS NULL OR length(summary) <= 500),
  kind TEXT NOT NULL DEFAULT 'unknown' CHECK (kind IN
    ('repository','tool','library','website','skill','mcp','prompt','model','template','tutorial','news','idea','other','unknown')),
  category TEXT NOT NULL DEFAULT 'other' CHECK (category IN
    ('llm_coding','3d_simulation','video_audio','image_design','tools_infrastructure','other')),
  topics TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(topics) AND json_type(topics) = 'array'),
  links TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(links) AND json_type(links) = 'array'),
  source TEXT NOT NULL CHECK (source IN ('telegram','web','api')),
  source_ref TEXT NOT NULL UNIQUE,
  source_message_ids TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(source_message_ids) AND json_type(source_message_ids) = 'array'),
  submitted_by TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
  reviewed_by TEXT,
  reviewed_at INTEGER,
  visibility TEXT NOT NULL DEFAULT 'internal' CHECK (visibility IN ('internal','shared')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  metadata TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(metadata) AND json_type(metadata) = 'object'),
  pending_update TEXT CHECK (pending_update IS NULL OR (json_valid(pending_update) AND json_type(pending_update) = 'object')),
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
  CHECK (content != '' OR coalesce(json_array_length(metadata, '$.attachments'), 0) > 0)
) STRICT;

CREATE INDEX resources_listing ON resources (status, visibility, created_at DESC, id);
CREATE INDEX resources_category ON resources (status, visibility, category, created_at DESC, id);
CREATE INDEX resources_kind ON resources (status, visibility, kind, created_at DESC, id);
CREATE INDEX resources_published ON resources (
  json_extract(metadata, '$.telegram.chat_id'),
  json_extract(metadata, '$.telegram.publication.message_id')
) WHERE source = 'telegram';
