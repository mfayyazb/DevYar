import { boundedInt } from '../config.ts';
import { readResource, type Store, type ResourceRow } from '../db/store.ts';
import { normalize, searchAliases, topicName } from './extractor.ts';
import { isCategory, isKind, resourceCategories, type Resource } from './model.ts';
import { InputError } from './validator.ts';

const shared = "status = 'approved' AND visibility = 'shared'";
export const isShared = (resource: Resource) => resource.status === 'approved' && resource.visibility === 'shared';
export function sharedView(resource: Resource) {
  const { id, title, content, summary, category, kind, topics, links, source, created_at, updated_at } = resource;
  return { id, title, content, summary, category, categories: resourceCategories(resource), kind, topics, links, source, created_at, updated_at,
    attachments: resource.metadata.attachments?.map(({ type, file_name, mime_type, file_size }) =>
      ({ type, file_name, mime_type, file_size })) ?? [] };
}

export async function search(store: Store, params: URLSearchParams) {
  const q = normalize((params.get('query') ?? params.get('q') ?? '').slice(0, 300));
  const tokens = searchAliases(q).length > 1 ? [q] : q.split(' ').filter(Boolean).slice(0, 10);
  const kind = params.get('kind');
  const category = params.get('category');
  if ((kind && !isKind(kind)) || (category && !isCategory(category))) throw new InputError('Invalid kind or category');
  const limit = boundedInt(params.get('limit'), 20, 1, 100);
  const offset = boundedInt(params.get('offset'), 0, 0, 100000);
  const topics = [...new Set(params.getAll('topics').flatMap((value) => value.split(',')).map(topicName).filter(Boolean))].slice(0, 20);
  const where: string[] = [shared];
  const args: (string | number)[] = [];
  if (category) {
    where.push(`(category = ? OR EXISTS
      (SELECT 1 FROM json_each(resources.metadata, '$.secondary_categories') WHERE value = ?))`);
    args.push(category, category);
  }
  if (kind) {
    where.push('kind = ?');
    args.push(kind);
  }
  for (const [flag, type] of [['has_repository', 'repository'], ['has_website', 'website']]) {
    const value = params.get(flag);
    if (value === null) continue;
    if (value !== 'true' && value !== 'false') throw new InputError(`Invalid ${flag}`);
    where.push(`${value === 'false' ? 'NOT ' : ''}EXISTS
      (SELECT 1 FROM json_each(resources.links) WHERE json_extract(value, '$.type') = ?)`);
    args.push(type);
  }
  for (const [name, operator] of [['from', '>='], ['to', '<']]) {
    const value = params.get(name);
    if (!value) continue;
    const day = /^\d{4}-\d{2}-\d{2}$/.test(value);
    const time = day ? Date.parse(`${value}T00:00:00Z`) :
      /(?:Z|[+-]\d\d:\d\d)$/i.test(value) ? Date.parse(value) : NaN;
    if (!Number.isFinite(time) || (day && new Date(time).toISOString().slice(0, 10) !== value)) throw new InputError(`Invalid ${name}`);
    where.push(`created_at ${operator} ?`);
    args.push(time / 1000 + (day && name === 'to' ? 86400 : 0));
  }
  if (topics.length) {
    where.push(`NOT EXISTS (SELECT 1 FROM json_each(?) incoming
      WHERE NOT EXISTS (SELECT 1 FROM json_each(resources.topics) item WHERE item.value = incoming.value))`);
    args.push(JSON.stringify(topics));
  }

  const cleaned = (column: string) => `lower(replace(replace(replace(replace(replace(replace(
    ${column}, 'ي', 'ی'), 'ى', 'ی'), 'ك', 'ک'), char(8204), ' '), char(8205), ' '), char(10), ' '))`;
  const blob = cleaned("title || ' ' || content || ' ' || coalesce(summary, '') || ' ' || topics || ' ' || links");
  let score = '0 AS score';
  const rankArgs: string[] = [];
  if (tokens.length) {
    const variants = JSON.stringify(tokens.map(searchAliases));
    where.push(`NOT EXISTS (SELECT 1 FROM json_each(?) terms
      WHERE NOT EXISTS (SELECT 1 FROM json_each(terms.value) alias WHERE instr(${blob}, alias.value) > 0))`);
    args.push(variants);
    if (params.get('sort') !== 'recent') {
      score = `(SELECT count(*) FROM json_each(?) terms
        WHERE EXISTS (SELECT 1 FROM json_each(terms.value) alias
          WHERE instr(${cleaned('title')}, alias.value) > 0)) AS score`;
      rankArgs.push(variants);
    }
  }
  const { results } = await store.db.prepare(`SELECT resources.*, ${score} FROM resources WHERE ${where.join(' AND ')}
    ORDER BY score DESC, created_at DESC, id LIMIT ? OFFSET ?`).bind(...rankArgs, ...args, limit + 1, offset).all<ResourceRow>();
  return { items: results.slice(0, limit).map((row) => sharedView(readResource(row))), limit, offset,
    next_offset: results.length > limit ? offset + limit : null };
}

export async function listTopics(store: Store) {
  const { results } = await store.db.prepare(`SELECT t.value AS topic, count(*) AS count
    FROM resources, json_each(resources.topics) t WHERE ${shared}
    GROUP BY t.value ORDER BY count DESC, topic LIMIT 200`).all<{ topic: string; count: number }>();
  return results;
}

export async function duplicates(store: Store, resource: Resource) {
  const links = (resource.pending_update ?? resource).links.map(({ url }) => url.replace(/\/$/, ''));
  if (!links.length) return 0;
  const row = await store.db.prepare(`SELECT count(*) AS count FROM resources WHERE id != ?
    AND ${shared} AND EXISTS (SELECT 1 FROM json_each(resources.links) old
      JOIN json_each(?) incoming ON rtrim(json_extract(old.value, '$.url'), '/') = incoming.value)`)
    .bind(resource.id, JSON.stringify(links)).first<{ count: number }>();
  return row?.count ?? 0;
}
