import type { Settings } from '../config.ts';
import type { Store } from '../db/store.ts';
import { extract, normalize } from './extractor.ts';
import { isId, type Draft, type Publication, type Resource } from './model.ts';
import { fields, InputError, optionalString } from './validator.ts';

export async function submit(store: Store, data: Record<string, unknown>, key: string | null) {
  if (!key || !/^[\w.:-]{1,120}$/.test(key)) throw new InputError('Idempotency-Key is required');
  const content = data.content;
  if (typeof content !== 'string' || !normalize(content) || content.length > 48000 || content.includes('\u0000')) {
    throw new InputError('Invalid content');
  }
  const source = data.source === 'web' ? 'web' : 'api';
  const draft: Draft = {
    ...fields(extract([{ text: content, metadata: {} }], content, []), data),
    metadata: {}, source_message_ids: [],
  };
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
  return store.stage(resource, { ...fields(draft, data), metadata: draft.metadata, source_message_ids: draft.source_message_ids });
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
