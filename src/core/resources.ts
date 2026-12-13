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
        data.categories.some((item) => !isCategory(item) || item === 'other')) {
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
  if (resource.status === 'rejected') throw new InputError('Resource rejected', 409);
  if ('content' in data || 'visibility' in data || 'metadata' in data) throw new InputError('Original content and provenance are fixed');
  const draft = resource.pending_update ?? resource;
  return store.stage(resource, updateFields(draft, data));
}

export function revisionMatches(resource: Resource, value: unknown) {
  return isId(value) && value === resource.revision;
}

export function publicationFor(resource: Resource, config: Settings, libraryOnly: boolean): Publication | undefined {
  const draft = resource.pending_update ?? resource;
  if (!draft.metadata.telegram) return undefined;
  if (resource.visibility === 'internal' || draft.metadata.telegram.protected || libraryOnly) return { status: 'skipped' };
  const topic = config.topics.get(draft.category);
  if (!topic) throw new InputError('ابتدا دسته‌بندی مقصد را مشخص کنید یا فقط در کتابخانه ثبت کنید.');
  return { status: 'queued', target_topic_id: topic };
}
