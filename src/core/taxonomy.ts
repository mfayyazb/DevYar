import { permitsAutoDestination, type Settings } from '../config.ts';
import { normalize } from './extractor.ts';
import { originalPost, positiveId, type Draft, type ResourceMeta } from './model.ts';
import { InputError, optionalString } from './validator.ts';

export type LibraryTopic = {
  id: number; name: string; parent_id: number | null; chat_id: number | null; thread_id: number | null; active: number;
};
export type LibrarySubject = { id: number; name: string; active: number };
export type Taxonomy = { topics: LibraryTopic[]; subjects: LibrarySubject[] };

export function secondaryTopicChoices(catalog: Taxonomy, primary: unknown) {
  if (!positiveId(primary)) return [];
  return catalog.topics.filter(({ active, id, parent_id }) =>
    active && id !== primary && (parent_id === null || parent_id === primary));
}

export async function taxonomy(db: D1Database): Promise<Taxonomy> {
  const [topics, subjects] = await db.batch([
    db.prepare('SELECT * FROM library_topics ORDER BY id'),
    db.prepare('SELECT * FROM library_subjects ORDER BY id'),
  ]);
  return { topics: topics.results as LibraryTopic[], subjects: subjects.results as LibrarySubject[] };
}

export function taxonomyForSource(catalog: Taxonomy, draft: Draft, config: Settings): Taxonomy {
  const source = draft.metadata.telegram;
  if (!source) return catalog;
  const roots = new Set(catalog.topics.filter(({ active, parent_id, chat_id, thread_id }) =>
    active && parent_id === null && thread_id !== null && permitsAutoDestination(config, chat_id ?? source.chat_id, thread_id))
    .map(({ id }) => id));
  return { subjects: catalog.subjects, topics: catalog.topics.filter(({ active, id, parent_id }) =>
    active && roots.has(parent_id ?? id)) };
}

export async function libraryTopic(db: D1Database, id: number) {
  return db.prepare('SELECT * FROM library_topics WHERE id=? AND active=1').bind(id).first<LibraryTopic>();
}

export async function saveTaxonomyItem(db: D1Database, type: 'topics' | 'subjects', input: Record<string, unknown>, id?: number) {
  const name = optionalString(input.name, 70, 'عنوان');
  if (!name || !normalize(name)) throw new InputError('عنوان معتبر وارد کنید.');
  if (type === 'subjects') {
    const row = id === undefined ? await db.prepare(`INSERT INTO library_subjects(name)
      SELECT ? WHERE NOT EXISTS (SELECT 1 FROM library_subjects WHERE name=? COLLATE NOCASE AND active=1) RETURNING *`)
      .bind(name, name).first() : await db.prepare(`UPDATE library_subjects SET name=? WHERE id=? AND active=1
      AND NOT EXISTS (SELECT 1 FROM library_subjects WHERE id!=? AND name=? COLLATE NOCASE AND active=1) RETURNING *`)
      .bind(name, id, id, name).first();
    if (!row) throw new InputError('موضوع پیدا نشد یا نام آن تکراری است.', 409);
    return row;
  }
  const existing = id === undefined ? null : await libraryTopic(db, id);
  if (id !== undefined && !existing) throw new InputError('تاپیک پیدا نشد.', 404);
  const parent = input.parent_id === undefined ? existing?.parent_id ?? null : input.parent_id;
  const chat = input.chat_id === undefined ? existing?.chat_id ?? null : input.chat_id;
  const thread = input.thread_id === undefined ? existing?.thread_id ?? null : input.thread_id;
  if ((parent !== null && !positiveId(parent)) || (thread !== null && !positiveId(thread)) ||
      (chat !== null && (typeof chat !== 'number' || !Number.isSafeInteger(chat) || chat >= 0)) ||
      (chat !== null && thread === null)) throw new InputError('شناسهٔ گروه، تاپیک یا والد معتبر نیست.');
  if (existing && existing.parent_id !== parent) throw new InputError('برای تغییر والد، تاپیک تازه بسازید.');
  const row = id === undefined ? await db.prepare(`INSERT INTO library_topics(name,parent_id,chat_id,thread_id)
    SELECT ?,?,?,? WHERE (? IS NULL OR EXISTS (SELECT 1 FROM library_topics WHERE id=? AND parent_id IS NULL AND active=1))
    AND NOT EXISTS (SELECT 1 FROM library_topics WHERE parent_id IS ? AND name=? COLLATE NOCASE AND active=1) RETURNING *`)
    .bind(name, parent, chat, thread, parent, parent, parent, name).first() :
    await db.prepare(`UPDATE library_topics SET name=?,chat_id=?,thread_id=? WHERE id=? AND active=1
      AND NOT EXISTS (SELECT 1 FROM library_topics WHERE id!=? AND parent_id IS ? AND name=? COLLATE NOCASE AND active=1) RETURNING *`)
      .bind(name, chat, thread, id, id, parent, name).first();
  if (!row) throw new InputError('نام تاپیک تکراری است یا والد فعال و اصلی نیست.', 409);
  return row;
}

export async function archiveTaxonomyItem(db: D1Database, type: 'topics' | 'subjects', id: number) {
  const statement = type === 'topics' ? db.prepare(`UPDATE library_topics SET active=0 WHERE id=? AND active=1
    AND NOT EXISTS (SELECT 1 FROM library_topics WHERE parent_id=? AND active=1)`).bind(id, id) :
    db.prepare('UPDATE library_subjects SET active=0 WHERE id=? AND active=1').bind(id);
  if (!(await statement.run()).meta.changes) throw new InputError('گزینه فعال نیست یا تاپیک فرعی فعال دارد.', 409);
}

const subjectPatterns: [number, RegExp][] = [
  [1, /\b(image|illustration|midjourney|photoshop)\b|تصویر|عکس|گرافیک/u],
  [2, /\bprompts?\b|پرامپت|دستور متنی/u],
  [3, /\b(3d|blender|three\.?js|webgpu)\b|سه بعدی/u],
  [4, /\b(audio music|music|suno|midi)\b|موسیقی|آهنگ/u],
  [5, /\bcodex\b|کدکس/u],
  [6, /\b(ai|llm|gemini|gpt|claude)\b|هوش مصنوعی|مدل زبانی/u],
  [7, /\b(programming|coding|typescript|python|javascript|repository)\b|کدنویسی|برنامه نویسی|سورس کد/u],
  [8, /\b(ui|ux|figma)\b|رابط کاربری|تجربه کاربری/u],
  [9, /\b(video|ffmpeg)\b|ویدیو|ویدئو|فیلم/u],
  [10, /\b(audio|tts|asr|podcast)\b|گویندگی|پادکست|گفتار|صدا/u],
  [11, /\b(game|unity|godot|unreal)\b|بازی سازی|موتور بازی/u],
  [12, /\b(animation|motion graphics)\b|انیمیشن|موشن گرافیک/u],
  [13, /\b(website|web|react|next\.?js|css)\b|وب سایت|توسعه وب/u],
  [14, /\b(security|privacy|encryption)\b|امنیت|رمزنگاری|حریم خصوصی/u],
  [15, /\b(analytics|dataset|data science)\b|تحلیل داده|مجموعه داده|علم داده/u],
  [16, /\b(agent|mcp|assistant|chatbot)\b|دستیار|ایجنت/u],
  [17, /\b(automation|workflow|n8n)\b|اتوماسیون|خودکارسازی/u],
  [18, /\b(tutorial|course|workshop)\b|آموزش|دوره آموزشی/u],
  [19, /\b(docker|cloudflare|database|kubernetes)\b|زیرساخت|دیتابیس/u],
  [20, /\b(physics|robotics|science|quantum)\b|فناوری|علمی|رباتیک/u],
];
const initialSubjectNames = ['', 'تصویر', 'پرامپت', 'سه‌بعدی', 'موسیقی', 'کدکس', 'هوش مصنوعی', 'برنامه‌نویسی',
  'طراحی رابط کاربری', 'ویدئو', 'صدا و گفتار', 'بازی‌سازی', 'انیمیشن', 'وب', 'امنیت', 'داده و تحلیل',
  'دستیارهای هوشمند', 'اتوماسیون', 'آموزش', 'زیرساخت', 'علم و فناوری'];
const developmentSubjectPatterns = new Map<string, RegExp>([
  ['بکاند', /\b(?:back[ -]?end|server[ -]side)\b|بک[ -]?ا?ند|سمت سرور/u],
  ['فرانتاند', /\b(?:front[ -]?end|client[ -]side)\b|فرانت[ -]?ا?ند|سمت کاربر/u],
  ['دیتابیس', /\b(?:data[ -]?base|sql|postgres(?:ql)?|sqlite|mysql|mongodb|cloudflare d1)\b|دیتا[ -]?بیس|پایگاه داده/u],
]);

export function inferTaxonomy(draft: Draft, catalog: Taxonomy, suggestion: Record<string, unknown> = {}, context = draft.content): ResourceMeta {
  const { metadata } = draft;
  const evidence = normalize(context.replace(/https?:\/\/\S+/giu, ' '));
  const activeTopics = catalog.topics.filter(({ active }) => active);
  const roots = activeTopics.filter(({ parent_id }) => parent_id === null);
  const proposed = activeTopics.find(({ id }) => id === suggestion.primary_topic_id);
  const matches = (name: string) => ` ${evidence} `.includes(` ${normalize(name)} `);
  const mainText = normalize(originalPost(draft).replace(/https?:\/\/\S+/giu, ' '));
  const named = activeTopics.find(({ name }) => ` ${mainText} `.includes(` ${normalize(name)} `));
  const current = metadata.telegram;
  const byThread = current && activeTopics.find(({ chat_id, thread_id }) =>
    current.topic_id > 1 && thread_id === current.topic_id && (chat_id ?? current.chat_id) === current.chat_id);
  const explicitChoice = Object.hasOwn(suggestion, 'primary_topic_id');
  const detected = explicitChoice ? proposed : named ?? byThread;
  const primary = metadata.primary_topic_id !== undefined ? metadata.primary_topic_id :
    roots.find(({ id }) => id === (detected?.parent_id ?? detected?.id))?.id ?? (explicitChoice ? null : undefined);
  const proposedSecondary = Array.isArray(suggestion.secondary_topic_ids) ? suggestion.secondary_topic_ids : [];
  const secondary = metadata.secondary_topic_ids ?? secondaryTopicChoices(catalog, primary).filter(({ id, name }) =>
    proposedSecondary.includes(id) || id === detected?.id || matches(name)).map(({ id }) => id);
  const proposedSubjects = Array.isArray(suggestion.subject_ids) ? suggestion.subject_ids : [];
  const regexSubjects = new Set(subjectPatterns.filter(([, pattern]) => pattern.test(evidence)).map(([id]) => id));
  const subjects = metadata.subject_ids ?? catalog.subjects.filter(({ id, name, active }) =>
    active && (proposedSubjects.includes(id) || (name === initialSubjectNames[id] && regexSubjects.has(id)) || matches(name) ||
      developmentSubjectPatterns.get(normalize(name).replace(/[ -]/g, ''))?.test(evidence)))
    .map(({ id }) => id);
  return { ...metadata, primary_topic_id: primary, secondary_topic_ids: secondary.length ? secondary : undefined,
    subject_ids: subjects.length ? subjects : undefined };
}

export function editTaxonomy(metadata: ResourceMeta, input: Record<string, unknown>, catalog: Taxonomy): ResourceMeta {
  const primary = input.primary_topic_id === undefined ? metadata.primary_topic_id : input.primary_topic_id;
  if (input.primary_topic_id !== undefined && primary !== null &&
      !catalog.topics.some((item) => item.id === primary && item.active && item.parent_id === null)) {
    throw new InputError('تاپیک اصلی معتبر نیست.');
  }
  const allowed = (field: string, ids: number[], previous: number[]) => {
    const chosen = input[field];
    if (chosen === undefined) return previous.filter((id) => ids.includes(id));
    if (!Array.isArray(chosen) || chosen.some((id) => !ids.includes(id))) throw new InputError('یکی از گزینه‌ها معتبر نیست.');
    return [...new Set(chosen)] as number[];
  };
  const secondaryIds = secondaryTopicChoices(catalog, primary).map(({ id }) => id);
  return { ...metadata, primary_topic_id: primary as number | null | undefined,
    secondary_topic_ids: allowed('secondary_topic_ids', secondaryIds, metadata.secondary_topic_ids ?? []),
    subject_ids: input.subject_ids === undefined ? metadata.subject_ids :
      allowed('subject_ids', catalog.subjects.filter(({ active }) => active).map(({ id }) => id), metadata.subject_ids ?? []) };
}
