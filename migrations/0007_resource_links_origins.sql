ALTER TABLE resources ADD COLUMN extras TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(extras) AND json_type(extras)='object');

-- statement
CREATE TABLE resource_links (
  id INTEGER PRIMARY KEY,
  resource_id TEXT NOT NULL REFERENCES resources(id) ON DELETE CASCADE,
  url TEXT NOT NULL,
  url_key TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('repository','website','documentation','demo','download','package','video','paper','other')),
  label TEXT,
  is_primary INTEGER NOT NULL DEFAULT 0 CHECK (is_primary IN (0,1)),
  UNIQUE(resource_id,url_key)
) STRICT;

-- statement
CREATE INDEX resource_links_url_key ON resource_links(url_key,resource_id);

-- statement
CREATE UNIQUE INDEX resource_links_primary ON resource_links(resource_id) WHERE is_primary=1;

-- statement
CREATE TABLE resource_origins (
  id INTEGER PRIMARY KEY,
  resource_id TEXT NOT NULL REFERENCES resources(id) ON DELETE CASCADE,
  source TEXT NOT NULL CHECK (source IN ('telegram','web','api')),
  external_ref TEXT NOT NULL UNIQUE,
  message_url TEXT,
  channel TEXT,
  published_at INTEGER,
  captured_at INTEGER NOT NULL,
  captured_by TEXT,
  attribution_hint TEXT
) STRICT;

-- statement
CREATE INDEX resource_origins_resource ON resource_origins(resource_id,id);

-- statement
CREATE VIEW resource_link_snapshot AS
SELECT r.id AS resource_id, json_extract(item.value,'$.url') AS url,
  CASE WHEN instr(json_extract(item.value,'$.url'),'?') OR instr(json_extract(item.value,'$.url'),'#')
    THEN json_extract(item.value,'$.url') ELSE rtrim(json_extract(item.value,'$.url'),'/') END AS url_key,
  json_extract(item.value,'$.type') AS role, json_extract(item.value,'$.label') AS label,
  CASE WHEN EXISTS (SELECT 1 FROM json_each(r.links) choice WHERE json_type(choice.value,'$.is_primary') IS NOT NULL)
    THEN coalesce(json_extract(item.value,'$.is_primary'),0) ELSE item.key=0 END AS is_primary
FROM resources r, json_each(r.links) item;

-- statement
CREATE VIEW resource_origin_snapshot AS
SELECT r.id AS resource_id, r.source, r.source_ref AS external_ref,
  CASE WHEN r.source='telegram' AND coalesce(json_extract(r.metadata,'$.telegram.protected'),0)=0
    AND json_extract(r.metadata,'$.telegram.chat_id') < -1000000000000
    AND json_extract(r.metadata,'$.telegram.root_id') > 0 THEN
    'https://t.me/c/' || (-json_extract(r.metadata,'$.telegram.chat_id')-1000000000000) || '/' ||
    CASE WHEN json_extract(r.metadata,'$.telegram.topic_id') > 1 THEN json_extract(r.metadata,'$.telegram.topic_id') || '/' ELSE '' END ||
    json_extract(r.metadata,'$.telegram.root_id') END AS message_url,
  r.channel, json_extract(r.metadata,'$.telegram.published_at') AS published_at,
  r.created_at AS captured_at, r.submitted_by AS captured_by,
  json_extract(r.metadata,'$.telegram.attribution_hint') AS attribution_hint
FROM resources r;

-- statement
INSERT OR IGNORE INTO resource_links(resource_id,url,url_key,role,label,is_primary)
SELECT resource_id,url,url_key,role,label,is_primary FROM resource_link_snapshot;

-- statement
INSERT INTO resource_origins(resource_id,source,external_ref,message_url,channel,published_at,captured_at,captured_by,attribution_hint)
SELECT * FROM resource_origin_snapshot;

-- statement
CREATE TRIGGER resources_link_origin_insert AFTER INSERT ON resources BEGIN
  INSERT OR IGNORE INTO resource_links(resource_id,url,url_key,role,label,is_primary)
    SELECT resource_id,url,url_key,role,label,is_primary FROM resource_link_snapshot WHERE resource_id=NEW.id;
  INSERT INTO resource_origins(resource_id,source,external_ref,message_url,channel,published_at,captured_at,captured_by,attribution_hint)
    SELECT * FROM resource_origin_snapshot WHERE resource_id=NEW.id;
END;

-- statement
CREATE TRIGGER resources_link_update AFTER UPDATE OF links ON resources WHEN OLD.links IS NOT NEW.links BEGIN
  DELETE FROM resource_links WHERE resource_id=NEW.id;
  INSERT OR IGNORE INTO resource_links(resource_id,url,url_key,role,label,is_primary)
    SELECT resource_id,url,url_key,role,label,is_primary FROM resource_link_snapshot WHERE resource_id=NEW.id;
END;

-- statement
CREATE TRIGGER resources_origin_update AFTER UPDATE OF channel,metadata ON resources
WHEN OLD.channel IS NOT NEW.channel OR
  json_extract(OLD.metadata,'$.telegram.protected') IS NOT json_extract(NEW.metadata,'$.telegram.protected') OR
  json_extract(OLD.metadata,'$.telegram.published_at') IS NOT json_extract(NEW.metadata,'$.telegram.published_at') OR
  json_extract(OLD.metadata,'$.telegram.attribution_hint') IS NOT json_extract(NEW.metadata,'$.telegram.attribution_hint') BEGIN
  UPDATE resource_origins SET (message_url,channel,published_at,attribution_hint)=(
    SELECT message_url,channel,published_at,attribution_hint FROM resource_origin_snapshot WHERE resource_id=NEW.id
  ) WHERE external_ref=NEW.source_ref AND resource_id=NEW.id;
END;
