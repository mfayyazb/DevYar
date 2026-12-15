import { boundedInt } from '../config.ts';
import { readResource, type Store, type ResourceRow } from '../db/store.ts';
import { normalize, searchAliases, topicName } from './extractor.ts';
import { isCategory, isKind, positiveId, resourceCategories, resourceKinds, type Resource } from './model.ts';
import { InputError } from './validator.ts';

const shared = "status = 'approved' AND visibility = 'shared'";
export const tagSql = (column: string) => `trim(lower(replace(replace(replace(replace(replace(${column},
  'ي','ی'),'ك','ک'),char(8204),' '),'_',' '),'-',' ')))`;
export const tagVariants = (value: string) => [...new Set(searchAliases(value).map((tag) => tag.replace(/[-_]/g, ' ')))];
export const tagFilter = `EXISTS(SELECT 1 FROM json_each(resources.topics) item
  JOIN json_each(?) term ON ${tagSql('item.value')}=term.value)`;
export const kindFilter = `? IN (SELECT resources.kind UNION ALL
  SELECT value FROM json_each(resources.metadata, '$.additional_kinds'))`;
export const taxonomyFilters = {
  library_topic: `? IN (SELECT json_extract(resources.metadata,'$.primary_topic_id') UNION ALL
    SELECT value FROM json_each(resources.metadata,'$.secondary_topic_ids'))`,
  subject: `EXISTS (SELECT 1 FROM json_each(resources.metadata,'$.subject_ids') WHERE value=?)`,
};
export function searchTaxonomy(params: URLSearchParams, conditions: string[], values: (string | number)[]) {
  for (const [key, sql] of Object.entries(taxonomyFilters)) {
    const raw = params.get(key);
    if (!raw) continue;
    const id = Number(raw);
    if (!positiveId(id)) throw new InputError('شناسهٔ تاپیک یا موضوع معتبر نیست.');
    conditions.push(sql);
    values.push(id);
  }
}
export const isShared = (resource: Resource) => resource.status === 'approved' && resource.visibility === 'shared';
export function sharedView(resource: Resource) {
  const { id, title, content, summary, category, kind, topics, links, source, channel, created_at, updated_at, metadata } = resource;
  return { id, title, content, summary, category, categories: resourceCategories(resource), kind, kinds: resourceKinds(resource),
    topics, links, source, channel, created_at, updated_at, primary_topic_id: metadata.primary_topic_id ?? null,
    secondary_topic_ids: metadata.secondary_topic_ids ?? [], subject_ids: metadata.subject_ids ?? [],
    attachments: resource.metadata.attachments?.map(({ type, file_name, mime_type, file_size }) =>
      ({ type, file_name, mime_type, file_size })) ?? [] };
}

export async function search(store: Store, params: URLSearchParams) {
  const q = normalize((params.get('query') ?? params.get('q') ?? '').slice(0, 300));
  const tokens = searchAliases(q).length > 1 ? [q] : q.split(' ').filter(Boolean).slice(0, 10);
  const kind = params.get('kind');
  const category = params.get('category');
  const categoryScope = params.get('category_scope');
  if ((kind && !isKind(kind)) || (category && !isCategory(category))) throw new InputError('Invalid kind or category');
  const limit = boundedInt(params.get('limit'), 20, 1, 100);
  const offset = boundedInt(params.get('offset'), 0, 0, 100000);
  const topics = [...new Set(params.getAll('topics').flatMap((value) => value.split(',')).map(topicName).filter(Boolean))].slice(0, 20);
  const where: string[] = [shared];
  const args: (string | number)[] = [];
  searchTaxonomy(params, where, args);
  if (category) {
    const related = `EXISTS (SELECT 1 FROM json_each(resources.metadata, '$.secondary_categories') WHERE value = ?)`;
    where.push(categoryScope === 'primary' ? 'category = ?' :
      categoryScope === 'related' ? related : `(category = ? OR ${related})`);
    args.push(category);
    if (categoryScope !== 'primary' && categoryScope !== 'related') args.push(category);
  }
  if (kind) {
    where.push(kindFilter);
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
  for (const tag of topics) {
    where.push(tagFilter);
    args.push(JSON.stringify(tagVariants(tag)));
  }

  const cleaned = (column: string) => `lower(replace(replace(replace(replace(replace(replace(
    ${column}, 'ي', 'ی'), 'ى', 'ی'), 'ك', 'ک'), char(8204), ' '), char(8205), ' '), char(10), ' '))`;
  const blob = cleaned("title || ' ' || content || ' ' || coalesce(summary, '') || ' ' || topics || ' ' || links || ' ' || coalesce(channel, '')");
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
