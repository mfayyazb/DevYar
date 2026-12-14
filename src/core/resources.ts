import type { Settings } from '../config.ts';
import type { Store } from '../db/store.ts';
import { extract, normalize } from './extractor.ts';
import { isCategory, isId, type Category, type Draft, type Publication, type Resource } from './model.ts';
import { fields, InputError, optionalString } from './validator.ts';

function updateFields(draft: Draft, data: Record<string, unknown>): Draft {
  const revised = fields(draft, data);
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
  return { ...revised, category, source_message_ids: draft.source_message_ids,
    metadata: { ...draft.metadata, secondary_categories: secondary?.length ? secondary : undefined } };
}

export async function submit(store: Store, data: Record<string, unknown>, key: string | null) {
  if (!key || !/^[\w.:-]{1,120}$/.test(key)) throw new InputError('Idempotency-Key is required');
  const content = data.content;
  if (typeof content !== 'string' || !normalize(content) || content.length > 48000 || content.includes('\u0000')) {
    throw new InputError('Invalid content');
  }
  const source = data.source === 'web' ? 'web' : 'api';
  const { secondaryCategories, ...extracted } = extract([{ text: content, metadata: {} }], content, []);
  const draft = updateFields({ ...extracted, metadata: { secondary_categories: secondaryCategories }, source_message_ids: [] }, data);
  if (data.visibility !== undefined && data.visibility !== 'internal' && data.visibility !== 'shared') throw new InputError('Invalid visibility');
  const input = {
    source: source as 'web' | 'api', source_ref: `${source}:${key}`, submitted_by: optionalString(data.submitted_by, 100, 'submitted_by'),
    visibility: data.visibility === 'shared' ? 'shared' as const : 'internal' as const,
  };
  const result = await store.insert(draft, input);
  if (!result.inserted && result.resource.content !== content) throw new InputError('Idempotency-Key already used', 409);
  return result;
}

export async function edit(store: Store, resource: Resource, data: Record<string, unknown>) {
  if ('visibility' in data || 'metadata' in data) throw new InputError('Provenance is fixed');
  const draft = resource.pending_update ?? resource;
  if (!Object.hasOwn(data, 'content')) return store.stage(resource, updateFields(draft, data));
  if (resource.source === 'telegram') throw new InputError('متن پیام اصلی تلگرام قابل تغییر نیست.');
  const content = data.content;
  if (typeof content !== 'string' || !normalize(content) || content.length > 48000 || content.includes('\u0000')) {
    throw new InputError('متن منبع معتبر نیست.');
  }
  return store.stage(resource, updateFields({ ...draft, content }, data));
}

export function revisionMatches(resource: Resource, value: unknown) {
  return isId(value) && value === resource.revision;
}

export function publicationTopic(draft: Draft, config: Settings) {
  return publicationTarget(draft, config)?.topic;
}

export function publicationTarget(draft: Draft, config: Settings) {
  const source = draft.metadata.telegram;
  const destination = config.destinations.get(draft.category);
  if (!source || !destination?.enabled || source.protected || !config.publication ||
      config.internal.has(source.topic_id) || (draft.kind === 'advertisement' && !config.ads)) return undefined;
  const chat = destination.chat ?? source.chat_id;
  if (config.chats.has(chat) && config.internal.has(destination.topic)) return undefined;
  return { chat, topic: destination.topic };
}

export function publicationFor(resource: Resource, config: Settings, libraryOnly: boolean, automatic = false): Publication | undefined {
  const draft = resource.pending_update ?? resource;
  if (!draft.metadata.telegram) return undefined;
  if (resource.visibility === 'internal' || draft.metadata.telegram.protected || libraryOnly || !config.publication) {
    return { status: 'skipped' };
  }
  if (draft.kind === 'advertisement' && !config.ads) return { status: 'skipped', error: 'ads_disabled' };
  if (automatic && draft.category === 'other' && !config.publishOther) {
    return { status: 'skipped', error: 'uncategorized' };
  }
  const target = publicationTarget(draft, config);
  if (!target) {
    const destination = config.destinations.get(draft.category);
    if (automatic) return { status: 'skipped', error: !destination ? 'destination_missing' :
      destination.enabled ? 'destination_restricted' : 'destination_disabled' };
    throw new InputError('تاپیک دستهٔ اصلی را تنظیم کنید یا فقط در کتابخانه ثبت کنید.');
  }
  return { status: 'queued', target_chat_id: target.chat, target_topic_id: target.topic };
}
