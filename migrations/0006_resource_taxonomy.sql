ALTER TABLE resources ADD COLUMN channel TEXT;

CREATE TABLE library_topics (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 70),
  parent_id INTEGER REFERENCES library_topics(id),
  chat_id INTEGER CHECK (chat_id < 0),
  thread_id INTEGER CHECK (thread_id > 0),
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0,1))
) STRICT;

CREATE UNIQUE INDEX library_topics_active_name ON library_topics(coalesce(parent_id, 0), name COLLATE NOCASE) WHERE active=1;

WITH legacy AS (
  SELECT item.key, item.type, item.value FROM app_settings,
    json_each(CASE WHEN json_valid(json_extract(overrides,'$.TOPIC_MAPPING'))
      THEN json_extract(overrides,'$.TOPIC_MAPPING') ELSE '{}' END) item WHERE app_settings.id=1
), destinations AS (
  SELECT key, CASE WHEN type='integer' THEN value ELSE json_extract(value,'$.thread_id') END AS thread_id,
    CASE WHEN type='object' THEN json_extract(value,'$.chat_id') END AS chat_id
  FROM legacy WHERE type='integer' OR (type='object' AND coalesce(json_extract(value,'$.enabled'),1)=1)
)
INSERT OR IGNORE INTO library_topics(name,chat_id,thread_id)
SELECT CASE key
  WHEN 'llm_coding' THEN 'مدل‌های زبانی و کدنویسی'
  WHEN '3d_simulation' THEN 'سه‌بعدی و شبیه‌سازی'
  WHEN 'video_audio' THEN 'ویدئو و صدا'
  WHEN 'image_design' THEN 'تصویر و طراحی'
  WHEN 'tools_infrastructure' THEN 'ابزار و زیرساخت'
  WHEN 'ai_llm' THEN 'هوش مصنوعی و مدل‌های زبانی'
  WHEN 'coding_software' THEN 'کدنویسی و نرم‌افزار'
  WHEN 'science_technology' THEN 'علم و فناوری'
  WHEN 'business_economy' THEN 'کسب‌وکار و اقتصاد'
  ELSE 'سایر' END, chat_id, thread_id
FROM destinations WHERE thread_id>0 AND (chat_id IS NULL OR chat_id<0);

CREATE TABLE library_subjects (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 70),
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0,1))
) STRICT;

CREATE UNIQUE INDEX library_subjects_active_name ON library_subjects(name COLLATE NOCASE) WHERE active=1;

INSERT INTO library_subjects(id,name) VALUES
  (1,'تصویر'), (2,'پرامپت'), (3,'سه‌بعدی'), (4,'موسیقی'), (5,'کدکس'),
  (6,'هوش مصنوعی'), (7,'برنامه‌نویسی'), (8,'طراحی رابط کاربری'), (9,'ویدئو'), (10,'صدا و گفتار'),
  (11,'بازی‌سازی'), (12,'انیمیشن'), (13,'وب'), (14,'امنیت'), (15,'داده و تحلیل'),
  (16,'دستیارهای هوشمند'), (17,'اتوماسیون'), (18,'آموزش'), (19,'زیرساخت'), (20,'علم و فناوری');

UPDATE resources SET channel=(
  SELECT CASE WHEN nullif(json_extract(m.metadata,'$.forward_origin.chat.username'),'') IS NOT NULL
    THEN '@' || json_extract(m.metadata,'$.forward_origin.chat.username')
    ELSE substr(json_extract(m.metadata,'$.forward_origin.chat.title'),1,160) END
  FROM messages m WHERE m.chat_id=json_extract(resources.metadata,'$.telegram.chat_id')
    AND m.message_id=json_extract(resources.metadata,'$.telegram.root_id')
    AND json_extract(m.metadata,'$.forward_origin.type')='channel'
) WHERE source='telegram';
