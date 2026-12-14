CREATE TABLE bot_users (
  telegram_id INTEGER PRIMARY KEY CHECK (telegram_id > 0),
  name TEXT NOT NULL DEFAULT '',
  username TEXT,
  role TEXT NOT NULL DEFAULT 'guest' CHECK (role IN ('guest','contributor','admin')),
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0,1)),
  awaiting_code INTEGER NOT NULL DEFAULT 0 CHECK (awaiting_code IN (0,1)),
  attempt_count INTEGER NOT NULL DEFAULT 0,
  attempt_window INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;

ALTER TABLE app_settings ADD COLUMN service_checks TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(service_checks));

CREATE TABLE bot_invites (
  id TEXT PRIMARY KEY,
  digest TEXT NOT NULL UNIQUE,
  remaining INTEGER NOT NULL CHECK (remaining >= 0),
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  revoked_at INTEGER,
  last_claim TEXT
) STRICT;
