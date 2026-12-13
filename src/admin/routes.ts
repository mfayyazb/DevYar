import { response } from '../api/routes.ts';
import { boundedInt, settings, type Env } from '../config.ts';
import { enrich } from '../ai/provider.ts';
import { extract, normalize } from '../core/extractor.ts';
import { categories, kinds, linkTypes, positiveId } from '../core/model.ts';
import { edit, publicationFor, revisionMatches, submit } from '../core/resources.ts';
import { configView, runtimeEnv, savedSettings, saveSettings } from '../core/runtime-settings.ts';
import { InputError, jsonObject } from '../core/validator.ts';
import { type Store } from '../db/store.ts';
import { TelegramClient, TelegramFailure } from '../telegram/client.ts';
import { sourceLinks } from '../telegram/links.ts';
import { publish } from '../telegram/publication.ts';
import { beginSession, clearSession, hasSession, requireOrigin } from './session.ts';

const sessionResponse = (cookie: string) => Response.json({ ok: true }, {
  headers: { 'set-cookie': cookie, 'cache-control': 'no-store' },
});
const searchable = (column: string) =>
  `lower(replace(replace(replace(${column}, 'ي', 'ی'), 'ك', 'ک'), char(8204), ' '))`;
const states = ['pending', 'approved', 'rejected'];

export async function panelApi(request: Request, env: Env, store: Store) {
  const url = new URL(request.url);
  const path = url.pathname.slice('/admin/api/'.length);
  const method = request.method;
  if (method !== 'GET') requireOrigin(request);
  if (path === 'login' && method === 'POST') return sessionResponse(await beginSession(request, env));
  if (path === 'logout' && method === 'POST') return sessionResponse(clearSession());
  if (!await hasSession(request, env)) return response({ error: 'ابتدا وارد پنل شوید.' }, 401);
  if (path === 'session' && method === 'GET') return response({ categories, kinds, linkTypes });
  if (path === 'settings') {
    if (method === 'GET') {
      const saved = await savedSettings(env);
      return response({ values: configView({ ...env, ...saved.overrides }), revision: saved.revision, updated_at: saved.updated_at });
    }
    if (method === 'PUT') {
      const body = await jsonObject(request, 18000);
      return response(await saveSettings(env, body.values, body.revision));
    }
  }
  if (path === 'status' && method === 'GET') {
    const active = await runtimeEnv(env);
    const [library, cache] = await env.DB.batch([
      env.DB.prepare('SELECT status, count(*) AS total FROM resources GROUP BY status'),
      env.DB.prepare('SELECT count(*) AS total, max(created_at) AS latest FROM messages'),
    ]);
    return response({ database: 'ok', library: library.results, cache: cache.results[0],
      telegram_configured: Boolean(active.TELEGRAM_BOT_TOKEN && active.TELEGRAM_WEBHOOK_SECRET),
      ai_enabled: active.AI_ENABLED === 'true', ai_configured: Boolean(active.AI_API_KEY && active.AI_MODEL && active.AI_BASE_URL),
      ai_model: active.AI_MODEL ?? null });
  }
  if (path === 'probe' && method === 'POST') {
    const active = await runtimeEnv(env);
    const body = await jsonObject(request, 1024);
    if (body.service === 'telegram') {
      if (!active.TELEGRAM_BOT_TOKEN) throw new InputError('توکن تلگرام تنظیم نشده است.');
      try {
        const client = new TelegramClient(active.TELEGRAM_BOT_TOKEN);
        const info = await client.call('getWebhookInfo', {}) as { url?: string; pending_update_count?: number; last_error_date?: number };
        return response({ connected: Boolean(info.url), matches: info.url === `${url.origin}/telegram/webhook`,
          pending: info.pending_update_count ?? 0, last_error_at: info.last_error_date ?? null });
      } catch (error) {
        if (error instanceof TelegramFailure) throw new InputError(error.reason, 502);
        throw error;
      }
    }
    if (body.service === 'ai') {
      const content = 'Excalidraw is a tool for drawing software architecture diagrams. Summarize the described tool.';
      const draft = { ...extract([{ text: content, metadata: {} }], content, []), metadata: {}, source_message_ids: [] };
      const result = await enrich(draft, active, false);
      return response({ connected: Boolean(result.summary), model: active.AI_MODEL ?? null });
    }
    throw new InputError('سرویس معتبر نیست.');
  }

  const query = normalize((url.searchParams.get('q') ?? '').slice(0, 100));
  const offset = boundedInt(url.searchParams.get('offset'), 0, 0, 100000);
  const limit = 30;
  if (path === 'resources' && method === 'GET') {
    const state = url.searchParams.get('status') || '';
    if (state && !states.includes(state)) throw new InputError('وضعیت معتبر نیست.');
    const page = await env.DB.prepare(`SELECT id, title, kind, category, topics, source, status, revision, created_at, updated_at,
      json_extract(metadata, '$.telegram.publication.status') AS publication
      FROM resources WHERE (? = '' OR status = ?) AND (? = '' OR
        instr(${searchable("title || ' ' || content || ' ' || topics")}, ?) > 0)
      ORDER BY updated_at DESC, id LIMIT ? OFFSET ?`).bind(state, state, query, query, limit + 1, offset).all();
    return response({ items: page.results.slice(0, limit), next: page.results.length > limit ? offset + limit : null });
  }
  if (path === 'resources' && method === 'POST') {
    const input = await jsonObject(request);
    const result = await submit(store, { ...input, source: 'web', submitted_by: 'panel-admin' }, request.headers.get('idempotency-key'));
    return response(result.resource, result.inserted ? 201 : 200);
  }
  if (path === 'messages' && method === 'GET') {
    const page = await env.DB.prepare(`SELECT chat_id, message_id, topic_id, sender_name, text, created_at
      FROM messages WHERE (? = '' OR instr(${searchable('text')}, ?) > 0)
      ORDER BY created_at DESC, chat_id, message_id DESC LIMIT ? OFFSET ?`).bind(query, query, limit + 1, offset).all();
    return response({ items: page.results.slice(0, limit), next: page.results.length > limit ? offset + limit : null });
  }
  const message = /^messages\/(-[1-9]\d{0,15})\/([1-9]\d{0,15})$/.exec(path);
  if (message && method === 'DELETE') {
    const [chat, id] = message.slice(1).map(Number);
    if (!Number.isSafeInteger(chat) || !positiveId(id)) throw new InputError('شناسهٔ پیام معتبر نیست.');
    const body = await jsonObject(request, 1024);
    if (body.confirmation !== `${chat}/${id}`) throw new InputError('حذف پیام تأیید نشده است.');
    const result = await env.DB.prepare('DELETE FROM messages WHERE chat_id = ? AND message_id = ?').bind(chat, id).run();
    return response({ deleted: result.meta.changes === 1 });
  }

  const detail = /^resources\/([a-f0-9-]{36})(?:\/(review|retry))?$/.exec(path);
  if (!detail) return response({ error: 'یافت نشد.' }, 404);
  const resource = await store.resource(detail[1]);
  if (!resource) return response({ error: 'منبع یافت نشد.' }, 404);
  if (!detail[2] && method === 'GET') return response({ ...resource, telegram_links: sourceLinks(resource, 40) });
  if ((!detail[2] && !['DELETE', 'PATCH'].includes(method)) || (detail[2] && method !== 'POST')) {
    return response({ error: 'روش معتبر نیست.' }, 405);
  }
  const body = await jsonObject(request);
  if (!revisionMatches(resource, body.revision)) throw new InputError('منبع تغییر کرده است. دوباره بازش کنید.', 409);

  if (method === 'DELETE') {
    if (body.confirmation !== resource.id) throw new InputError('حذف منبع تأیید نشده است.');
    const result = await env.DB.prepare(`DELETE FROM resources WHERE id = ? AND revision = ?
      AND coalesce(json_extract(metadata, '$.telegram.publication.status'), '') NOT IN ('queued','sending')`)
      .bind(resource.id, resource.revision).run();
    if (!result.meta.changes) throw new InputError('منبع تغییر کرده یا در حال انتشار است.', 409);
    return response({ deleted: true });
  }
  if (method === 'PATCH') {
    const next = await edit(store, resource, body);
    return next ? response(next) : response({ error: 'منبع تغییر کرده است.' }, 409);
  }
  const active = await runtimeEnv(env);
  const config = settings(active);
  if (detail[2] === 'retry') {
    const state = resource.metadata.telegram?.publication;
    if (!state || state.status !== 'failed') throw new InputError('برای این مورد تلاش مجدد در دسترس نیست.', 409);
    const next = await store.publication(resource, { ...state, status: 'queued', error: undefined });
    if (!next) throw new InputError('وضعیت انتشار تغییر کرده است.', 409);
    if (active.TELEGRAM_BOT_TOKEN) await publish(store, next, new TelegramClient(active.TELEGRAM_BOT_TOKEN), config);
    return response(await store.resource(resource.id));
  }
  if (body.decision !== 'approve' && body.decision !== 'reject') throw new InputError('تصمیم معتبر نیست.');
  const publication = body.decision === 'approve' && !resource.metadata.telegram?.publication
    ? publicationFor(resource, config, body.library_only === true) : undefined;
  const next = await store.review(resource, 'panel-admin', body.decision, publication);
  if (!next) throw new InputError('وضعیت بازبینی تغییر کرده است.', 409);
  if (next.metadata.telegram?.publication?.status === 'queued' && active.TELEGRAM_BOT_TOKEN) {
    await publish(store, next, new TelegramClient(active.TELEGRAM_BOT_TOKEN), config);
  }
  return response(await store.resource(resource.id));
}
