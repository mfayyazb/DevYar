import { secretMatches, settings, type Env } from '../config.ts';
import { Store, readResource, resourceSelect, type ResourceRow } from '../db/store.ts';
import { edit, publicationFor, revisionMatches, submit } from '../core/resources.ts';
import { isShared, listTopics, search, sharedView } from '../core/search.ts';
import { InputError, jsonObject } from '../core/validator.ts';
import { categoryLabels, runtimeEnv } from '../core/runtime-settings.ts';
import { taxonomy } from '../core/taxonomy.ts';

export const response = (value: unknown, status = 200) =>
  Response.json(value, { status, headers: { 'cache-control': 'no-store' } });
export const auth = (request: Request, token?: string) =>
  secretMatches(token, /^Bearer ([^\s]+)$/i.exec(request.headers.get('authorization') ?? '')?.[1] ?? null);

function exportCsv(items: Awaited<ReturnType<typeof search>>['items']) {
  const clean = (value: string) => `"${(/^[\s\u0000-\u0020]*[=+@-]|^[\t\r\n]/u.test(value) ? "'" + value : value).replaceAll('"', '""')}"`;
  return ['id,title,content,summary,kind,category,topics,links,created_at,categories,kinds,channel,primary_topic_id,secondary_topic_ids,subject_ids', ...items.map((item) =>
    [item.id, item.title, item.content, item.summary ?? '', item.kind, item.category, JSON.stringify(item.topics),
      JSON.stringify(item.links), new Date(item.created_at * 1000).toISOString(), JSON.stringify(item.categories),
      JSON.stringify(item.kinds), item.channel ?? '', String(item.primary_topic_id ?? ''),
      JSON.stringify(item.secondary_topic_ids), JSON.stringify(item.subject_ids)].map(clean).join(','))].join('\r\n');
}

export async function api(request: Request, env: Env, store: Store) {
  const url = new URL(request.url);
  const route = url.pathname.slice('/api/v1/'.length);
  if (route.startsWith('admin/')) {
    if (!await auth(request, env.API_ADMIN_TOKEN)) return response({ error: 'Unauthorized' }, 401);
    if (route === 'admin/pending' && request.method === 'GET') {
      const { results } = await store.db.prepare(`${resourceSelect} WHERE status = 'pending'
        OR pending_update IS NOT NULL ORDER BY updated_at DESC LIMIT 50`).all<ResourceRow>();
      return response({ items: results.map(readResource) });
    }
    const operation = /^admin\/resources\/([a-f0-9-]{36})(?:\/(review|retry))?$/.exec(route);
    if (!operation) return response({ error: 'Not found' }, 404);
    const resource = await store.resource(operation[1]);
    if (!resource) return response({ error: 'Not found' }, 404);
    if (!operation[2] && request.method === 'GET') return response(resource);
    if (request.method !== 'POST' && request.method !== 'PATCH') return response({ error: 'Method not allowed' }, 405);
    const data = await jsonObject(request);
    if (!revisionMatches(resource, data.revision)) throw new InputError('Stale revision', 409);
    if (operation[2] === 'retry') {
      const previous = resource.metadata.telegram?.publication;
      if (!previous || previous.status !== 'failed') throw new InputError('Only a confirmed failure can be retried', 409);
      if (!await store.publication(resource, { ...previous, status: 'queued', error: undefined, claimed_at: undefined })) {
        throw new InputError('Publication changed', 409);
      }
      return response({ queued: true }, 202);
    }
    if (operation[2] === 'review') {
      if (data.decision !== 'approve' && data.decision !== 'reject') throw new InputError('Invalid decision');
      const publication = data.decision === 'approve' && !resource.metadata.telegram?.publication
        ? await publicationFor(resource, settings(await runtimeEnv(env)), store.db, data.library_only === true) : undefined;
      const next = await store.review(resource, 'api-admin', data.decision, publication);
      return next ? response(next) : response({ error: 'Review changed' }, 409);
    }
    const next = await edit(store, resource, data);
    return next ? response(next) : response({ error: 'Revision changed' }, 409);
  }
  if (route === 'resources' && request.method === 'POST') {
    if (!await auth(request, env.API_WRITE_TOKEN)) return response({ error: 'Unauthorized' }, 401);
    const { resource, inserted } = await submit(store, await jsonObject(request), request.headers.get('idempotency-key'));
    return response({ id: resource.id }, inserted ? 201 : 200);
  }
  if (!await auth(request, env.API_READ_TOKEN)) return response({ error: 'Unauthorized' }, 401);
  if (request.method !== 'GET') return response({ error: 'Method not allowed' }, 405);
  switch (route) {
    case 'resources':
    case 'search': return response(await search(store, url.searchParams));
    case 'categories': return response(categoryLabels(await runtimeEnv(env)));
    case 'topics': return response(await listTopics(store));
    case 'taxonomy': {
      const catalog = await taxonomy(env.DB);
      return response({ topics: catalog.topics.map(({ id, name, parent_id, active }) => ({ id, name, parent_id, active })),
        subjects: catalog.subjects });
    }
    case 'export': {
      const result = await search(store, url.searchParams);
      const format = url.searchParams.get('format') || 'json';
      if (format === 'json') return response(result);
      if (format !== 'csv' && format !== 'markdown') throw new InputError('Invalid export format');
      const body = format === 'csv' ? exportCsv(result.items) : result.items.map((item) =>
        `## ${item.title}\n\n${item.summary ?? ''}\n\n${item.content}\n\n${item.links.map(({ url }) => `- <${url}>`).join('\n')}`).join('\n\n');
      return new Response(body, { headers: {
        'content-type': format === 'csv' ? 'text/csv; charset=utf-8' : 'text/markdown; charset=utf-8',
        'content-disposition': `attachment; filename="devyar.${format === 'csv' ? 'csv' : 'md'}"`,
        'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
        ...(result.next_offset === null ? {} : { 'x-next-offset': String(result.next_offset) }),
      } });
    }
    default: {
      const id = /^resources\/([a-f0-9-]{36})$/.exec(route)?.[1];
      const resource = id && await store.resource(id);
      return resource && isShared(resource) ? response(sharedView(resource)) : response({ error: 'Not found' }, 404);
    }
  }
}
