WITH new_subjects(name) AS (VALUES ('بک‌اند'), ('فرانت‌اند'), ('دیتابیس'))
INSERT INTO library_subjects(name)
SELECT name FROM new_subjects AS seed
WHERE NOT EXISTS (
  SELECT 1 FROM library_subjects AS existing WHERE existing.active=1
    AND replace(replace(replace(replace(existing.name,'ك','ک'),char(8204),''),' ',''),'-','') =
        replace(seed.name,char(8204),'')
);

-- statement
ALTER TABLE resource_origins ADD COLUMN original_message_url TEXT;

-- statement
CREATE VIEW telegram_cached_message_links AS
SELECT chat_id, message_id,
  'https://t.me/c/' || (-chat_id-1000000000000) || '/' ||
    CASE WHEN topic_id>1 THEN topic_id || '/' ELSE '' END || message_id AS message_url,
  CASE WHEN origin_type='channel' AND typeof(original_id)='integer' AND original_id>0 THEN
    CASE WHEN typeof(username)='text' AND length(username) BETWEEN 3 AND 32 AND username NOT GLOB '*[^a-zA-Z0-9_]*'
      THEN 'https://t.me/' || username || '/' || original_id
      WHEN typeof(origin_chat_id)='integer' AND origin_chat_id < -1000000000000
      THEN 'https://t.me/c/' || (-origin_chat_id-1000000000000) || '/' || original_id END
  END AS original_message_url
FROM (
  SELECT chat_id, message_id, topic_id,
    json_extract(metadata,'$.forward_origin.type') AS origin_type,
    json_extract(metadata,'$.forward_origin.message_id') AS original_id,
    json_extract(metadata,'$.forward_origin.chat.username') AS username,
    json_extract(metadata,'$.forward_origin.chat.id') AS origin_chat_id
  FROM messages WHERE chat_id < -1000000000000 AND message_id>0
    AND coalesce(json_extract(metadata,'$.protected'),0)=0
);

-- statement
WITH recoverable AS (
  SELECT o.id, substr(o.external_ref,10) AS coordinates FROM resource_origins o
  JOIN resources r ON r.id=o.resource_id
  WHERE o.source='telegram' AND o.external_ref LIKE 'telegram:%:%'
    AND (o.message_url IS NULL OR o.original_message_url IS NULL)
    AND coalesce(json_extract(r.metadata,'$.telegram.protected'),0)=0
)
UPDATE resource_origins AS o SET message_url=coalesce(o.message_url,m.message_url),
  original_message_url=coalesce(o.original_message_url,m.original_message_url)
FROM recoverable rec JOIN telegram_cached_message_links m
  ON m.chat_id=CAST(substr(rec.coordinates,1,instr(rec.coordinates,':')-1) AS INTEGER)
  AND m.message_id=CAST(substr(rec.coordinates,instr(rec.coordinates,':')+1) AS INTEGER)
WHERE o.id=rec.id AND o.external_ref='telegram:' || m.chat_id || ':' || m.message_id
  AND (o.message_url IS NULL OR (o.original_message_url IS NULL AND m.original_message_url IS NOT NULL));

-- statement
DROP TRIGGER resources_link_origin_insert;

-- statement
CREATE TRIGGER resources_link_origin_insert AFTER INSERT ON resources BEGIN
  INSERT OR IGNORE INTO resource_links(resource_id,url,url_key,role,label,is_primary)
    SELECT resource_id,url,url_key,role,label,is_primary FROM resource_link_snapshot WHERE resource_id=NEW.id;
  INSERT INTO resource_origins(resource_id,source,external_ref,message_url,channel,published_at,captured_at,captured_by,attribution_hint,original_message_url)
    SELECT s.resource_id,s.source,s.external_ref,s.message_url,s.channel,s.published_at,s.captured_at,s.captured_by,s.attribution_hint,
      CASE WHEN s.source='telegram' AND coalesce(json_extract(NEW.metadata,'$.telegram.protected'),0)=0
        THEN coalesce(json_extract(NEW.metadata,'$.telegram.original_message_url'),m.original_message_url) END
    FROM resource_origin_snapshot s LEFT JOIN telegram_cached_message_links m
      ON m.chat_id=json_extract(NEW.metadata,'$.telegram.chat_id') AND m.message_id=json_extract(NEW.metadata,'$.telegram.root_id')
    WHERE s.resource_id=NEW.id;
END;

-- statement
DROP TRIGGER resources_origin_update;

-- statement
CREATE TRIGGER resources_origin_update AFTER UPDATE OF channel,metadata ON resources
WHEN OLD.channel IS NOT NEW.channel OR
  json_extract(OLD.metadata,'$.telegram.protected') IS NOT json_extract(NEW.metadata,'$.telegram.protected') OR
  json_extract(OLD.metadata,'$.telegram.published_at') IS NOT json_extract(NEW.metadata,'$.telegram.published_at') OR
  json_extract(OLD.metadata,'$.telegram.attribution_hint') IS NOT json_extract(NEW.metadata,'$.telegram.attribution_hint') OR
  json_extract(OLD.metadata,'$.telegram.original_message_url') IS NOT json_extract(NEW.metadata,'$.telegram.original_message_url') BEGIN
  UPDATE resource_origins SET (message_url,channel,published_at,attribution_hint)=(
    SELECT message_url,channel,published_at,attribution_hint FROM resource_origin_snapshot WHERE resource_id=NEW.id
  ), original_message_url=CASE WHEN coalesce(json_extract(NEW.metadata,'$.telegram.protected'),0)=0
    THEN coalesce(json_extract(NEW.metadata,'$.telegram.original_message_url'),original_message_url) END
  WHERE external_ref=NEW.source_ref AND resource_id=NEW.id;
END;
