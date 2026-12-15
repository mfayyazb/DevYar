import { isCategory, isKind, isLinkType, type Fields, type Link } from './model.ts';
import { httpUrl, linkIdentity, linkKey, uniqueTags } from './extractor.ts';

export class InputError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}
export function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new InputError('Expected a JSON object');
  return value as Record<string, unknown>;
}
export async function jsonObject(input: Request | Response, byteLimit = 200000) {
  const reader = input.body?.getReader();
  if (!reader) throw new InputError('Missing JSON body');
  let size = 0;
  let text = '';
  const decoder = new TextDecoder();
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > byteLimit) throw new InputError('Request too large', 413);
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    return object(JSON.parse(text));
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    if (error instanceof InputError) throw error;
    throw new InputError('Invalid JSON');
  } finally { reader.releaseLock(); }
}
export function optionalString(value: unknown, limit: number, field: string) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || value.length > limit || value.includes('\u0000')) throw new InputError(`Invalid ${field}`);
  return value.trim() || null;
}
export function fields(base: Fields, data: Record<string, unknown>): Fields {
  const title = data.title === undefined ? base.title : optionalString(data.title, 160, 'title');
  if (!title) throw new InputError('Title is required');
  const summary = Object.hasOwn(data, 'summary') ? optionalString(data.summary, 500, 'summary') : base.summary;
  const kind = data.kind === undefined ? base.kind : data.kind;
  const category = data.category === undefined ? base.category : data.category;
  if (!isKind(kind) || !isCategory(category)) throw new InputError('Invalid kind or category');
  let topics = base.topics;
  if (data.topics !== undefined) {
    if (!Array.isArray(data.topics) || data.topics.length > 30) throw new InputError('Invalid topics');
    topics = uniqueTags(data.topics.map((topic) => optionalString(topic, 48, 'topic') ?? ''));
  }
  let links = base.links;
  if (data.links !== undefined) {
    if (!Array.isArray(data.links) || data.links.length > 40) throw new InputError('Invalid links');
    const entries = new Map<string, Link>();
    for (const value of data.links) {
      const link = object(value);
      const url = typeof link.url === 'string' && httpUrl(link.url);
      if (!url || !isLinkType(link.type)) throw new InputError('Invalid link');
      const key = linkIdentity(url.href)!;
      const label = optionalString(link.label, 120, 'link label');
      if (link.is_primary !== undefined && typeof link.is_primary !== 'boolean') throw new InputError('Invalid primary link');
      if (!entries.has(key)) entries.set(key, { url: linkKey(url.href)!, type: link.type,
        ...(label ? { label } : {}), ...(link.is_primary === undefined ? {} : { is_primary: link.is_primary }) });
    }
    links = [...entries.values()];
    if (links.filter(({ is_primary }) => is_primary).length > 1) throw new InputError('فقط یک لینک اصلی انتخاب کنید.');
  }
  return { title, content: base.content, summary, kind, category, topics, links };
}
