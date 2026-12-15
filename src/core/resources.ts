import { analyze } from '../ai/provider.ts';
import { permitsAutoDestination, type Env, type Settings } from '../config.ts';
import type { Store } from '../db/store.ts';
import { extract, isAdvertisement, normalize } from './extractor.ts';
import { canonicalKind, clipped, isCategory, isId, type Category, type Draft, type Publication, type Resource } from './model.ts';
import { fields, InputError, object, optionalString } from './validator.ts';
import { editTaxonomy, inferTaxonomy, libraryTopic, taxonomy } from './taxonomy.ts';

function updateFields(draft: Draft, data: Record<string, unknown>): Draft {
  if (data.kinds !== undefined && (!Array.isArray(data.kinds) || data.kinds.length > 1 ||
      (data.kinds.length === 1 && !canonicalKind(data.kinds[0])))) {
    throw new InputError('برای هر منبع فقط یک نوع انتخاب کنید.');
  }
  const legacyKind = Array.isArray(data.kinds) ? data.kinds[0] : undefined;
  const selectedKind = data.kind ?? legacyKind;
  const kind = canonicalKind(selectedKind);
  if ((data.kind !== undefined && !canonicalKind(data.kind)) ||
      (legacyKind !== undefined && kind !== canonicalKind(legacyKind))) throw new InputError('نوع مطلب معتبر نیست.');
  const revised = fields(draft, { ...data, kind });
  let category = revised.category;
  let secondary = draft.metadata.secondary_categories?.filter((item) => item !== category);
  if (data.categories !== undefined) {
    if (!Array.isArray(data.categories) || data.categories.length > 5 ||
        data.categories.some((item, index) => !isCategory(item) || (item === 'other' && index !== 0))) {
      throw new InputError('Invalid categories');
    }
    const [main = 'other', ...others] = [...new Set(data.categories as Category[])];
    if (data.category !== undefined && data.category !== main) throw new InputError('Primary category must be first');
    category = main;
    secondary = others;
  }
  const extras = data.extras === undefined ? draft.extras : object(data.extras);
  if (extras && JSON.stringify(extras).length > 6000) throw new InputError('حجم اطلاعات تکمیلی بیش از حد مجاز است.');
  return { ...revised, category, source_message_ids: draft.source_message_ids, extras,
    metadata: { ...draft.metadata, secondary_categories: secondary?.length ? secondary : undefined,
      kind_selected: (Boolean(kind) || draft.metadata.kind_selected) || undefined,
      advertisement: (draft.metadata.advertisement || selectedKind === 'advertisement' ||
        legacyKind === 'advertisement' || isAdvertisement(draft.content)) || undefined } };
}

export async function submit(store: Store, data: Record<string, unknown>, key: string | null, env?: Env) {
  if (!key || !/^[\w.:-]{1,120}$/.test(key)) throw new InputError('Idempotency-Key is required');
  const content = data.content;
  if (typeof content !== 'string' || !normalize(content) || content.length > 48000 || content.includes('\u0000')) {
    throw new InputError('Invalid content');
  }
  const source = data.source === 'web' ? 'web' : 'api';
  const { secondaryCategories, ...extracted } = extract([{ text: content, metadata: {} }], content, []);
  const draft = updateFields({ ...extracted, metadata: { secondary_categories: secondaryCategories }, source_message_ids: [] }, data);
  const catalog = await taxonomy(store.db);
  draft.metadata = editTaxonomy(inferTaxonomy(draft, catalog), data, catalog);
  if (data.visibility !== undefined && data.visibility !== 'internal' && data.visibility !== 'shared') throw new InputError('Invalid visibility');
  const input = {
    source: source as 'web' | 'api', source_ref: `${source}:${key}`, submitted_by: optionalString(data.submitted_by, 100, 'submitted_by'),
    visibility: data.visibility === 'shared' ? 'shared' as const : 'internal' as const,
  };
  if (env?.AI_ENABLED === 'true' && !draft.metadata.kind_selected && !await store.source(input.source_ref)) {
    const analyzed = await analyze(draft, env, input.visibility === 'internal', undefined, false, catalog);
    draft.kind = analyzed.draft.kind;
  }
  const result = await store.insert(draft, input);
  if (!result.inserted && result.resource.content !== content) throw new InputError('Idempotency-Key already used', 409);
  return result;
}

export async function edit(store: Store, resource: Resource, data: Record<string, unknown>, applyApproved = false) {
  if ('visibility' in data || 'metadata' in data || 'channel' in data) throw new InputError('Provenance is fixed');
  const draft = resource.pending_update ?? resource;
  let edited = draft;
  if (Object.hasOwn(data, 'content')) {
    if (resource.source === 'telegram') throw new InputError('متن پیام اصلی تلگرام قابل تغییر نیست.');
    const content = data.content;
    if (typeof content !== 'string' || !normalize(content) || content.length > 48000 || content.includes('\u0000')) {
      throw new InputError('متن منبع معتبر نیست.');
    }
    edited = { ...draft, content };
  }
  const updated = updateFields(edited, data);
  if (['primary_topic_id', 'secondary_topic_ids', 'subject_ids'].some((key) => Object.hasOwn(data, key))) {
    updated.metadata = editTaxonomy(updated.metadata, data, await taxonomy(store.db));
  }
  return applyApproved && resource.status === 'approved' ? store.editApproved(resource, updated) : store.stage(resource, updated);
}

export function revisionMatches(resource: Resource, value: unknown) {
  return isId(value) && value === resource.revision;
}

export async function publicationTarget(draft: Draft, config: Settings, db: D1Database) {
  const source = draft.metadata.telegram;
  if (!source || source.protected || !config.publication ||
      config.internal.has(source.topic_id) || (draft.metadata.advertisement && !config.ads)) return undefined;
  const primary = draft.metadata.primary_topic_id;
  const managed = primary == null ? null : await libraryTopic(db, primary);
  const legacy = primary === undefined ? config.destinations.get(draft.category) : undefined;
  const topic = managed?.parent_id === null ? managed.thread_id : legacy?.enabled ? legacy.topic : null;
  const chat = managed?.chat_id ?? legacy?.chat ?? source.chat_id;
  if (!topic || (config.chats.has(chat) && config.internal.has(topic))) return undefined;
  if (!managed && await db.prepare(`SELECT 1 FROM library_topics WHERE parent_id IS NULL AND active=0
    AND thread_id=? AND (chat_id IS NULL OR chat_id=?) LIMIT 1`).bind(topic, chat).first()) return undefined;
  return { chat, topic };
}

export async function publicationFor(resource: Resource, config: Settings, db: D1Database,
  libraryOnly: boolean, automatic = false): Promise<Publication | undefined> {
  const draft = resource.pending_update ?? resource;
  if (!draft.metadata.telegram) return undefined;
  if (resource.visibility === 'internal' || draft.metadata.telegram.protected || libraryOnly || !config.publication) {
    return { status: 'skipped' };
  }
  if (draft.metadata.advertisement && !config.ads) return { status: 'skipped', error: 'ads_disabled' };
  if (automatic && draft.metadata.primary_topic_id === undefined && draft.category === 'other' && !config.publishOther) {
    return { status: 'skipped', error: 'uncategorized' };
  }
  const target = await publicationTarget(draft, config, db);
  if (!target) {
    const destination = config.destinations.get(draft.category);
    if (automatic) return { status: 'skipped', error: !destination ? 'destination_missing' :
      destination.enabled ? 'destination_restricted' : 'destination_disabled' };
    const managed = draft.metadata.primary_topic_id && await libraryTopic(db, draft.metadata.primary_topic_id);
    const label = clipped(managed ? managed.name : config.labels[draft.category], 70);
    throw new InputError(`برای «${label}» مقصد فعال نیست. در پنل ← تنظیمات تاپیک‌ها مقصد را تعیین کنید.`);
  }
  if (automatic && !permitsAutoDestination(config, target.chat, target.topic)) {
    return { status: 'skipped', error: 'destination_restricted' };
  }
  return { status: 'queued', target_chat_id: target.chat, target_topic_id: target.topic, automatic: automatic ? true : undefined };
}
