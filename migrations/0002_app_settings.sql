CREATE TABLE app_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  overrides TEXT NOT NULL CHECK (json_valid(overrides) AND json_type(overrides) = 'object'),
  revision INTEGER NOT NULL CHECK (revision > 0),
  updated_at INTEGER
) STRICT;

INSERT INTO app_settings (id, overrides, revision) VALUES (1, '{}', 1);
