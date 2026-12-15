import { response } from '../api/routes.ts';
import { boundedInt, settings, type Env } from '../config.ts';
import { analyze } from '../ai/provider.ts';
import { extract, normalize } from '../core/extractor.ts';
import { canonicalKind, isCategory, kindLabels, kinds, linkTypes, now, originalPost, positiveId } from '../core/model.ts';
import { changeUser, createInvite } from '../core/membership.ts';
import { edit, publicationFor, revisionMatches, submit } from '../core/resources.ts';
import { categoryLabels, configView, runtimeEnv, savedSettings, saveSettings } from '../core/runtime-settings.ts';
import { searchKind, searchTaxonomy, tagFilter, tagVariants } from '../core/search.ts';
import { InputError, jsonObject } from '../core/validator.ts';
import { resourceChannelSearch, resourceLinkSearch, type Store } from '../db/store.ts';
import { TelegramClient, TelegramFailure } from '../telegram/client.ts';
import { sourceLinks } from '../telegram/links.ts';
import { publish } from '../telegram/publication.ts';
import { beginSession, clearSession, hasSession, requireOrigin } from './session.ts';
import { adminTags, mergeTags } from './tags.ts';
import { archiveTaxonomyItem, libraryTopic, saveTaxonomyItem, taxonomy, taxonomyForSource } from '../core/taxonomy.ts';

const sessionResponse = (cookie: string) => Response.json({ ok: true }, {
  headers: { 'set-cookie': cookie, 'cache-control': 'no-store' },
});
const searchable = (column: string) =>
  `lower(replace(replace(replace(${column}, 'ي', 'ی'), 'ك', 'ک'), char(8204), ' '))`;
const states = ['pending', 'approved', 'rejected'];

async function saveProbe(db: D1Database, service: 'telegram' | 'ai', result: Record<string, unknown>) {
  await db.prepare('UPDATE app_settings SET service_checks=json_set(service_checks,?,json(?)) WHERE id=1')
    .bind(`$.${service}`, JSON.stringify({ ...result, checked_at: now() })).run();
}

export async function panelApi(request: Request, env: Env, store: Store) {
  const url = new URL(request.url);
  const path = url.pathname.slice('/admin/api/'.length);
  const method = request.method;
  if (method !== 'GET') requireOrigin(request);
  if (path === 'login' && method === 'POST') return sessionResponse(await beginSession(request, env));
  if (path === 'logout' && method === 'POST') return sessionResponse(clearSession());
  if (!await hasSession(request, env)) return response({ error: 'ابتدا وارد پنل شوید.' }, 401);
  if (path === 'session' && method === 'GET') return response({ categories: categoryLabels(await runtimeEnv(env)),
    kinds, kindLabels, linkTypes, taxonomy: await taxonomy(env.DB) });
  const syncName = /^taxonomy\/topics\/([1-9]\d*)\/sync-name$/.exec(path);
  if (syncName && method === 'POST') {
    const id = Number(syncName[1]);
    if (!positiveId(id)) throw new InputError('شناسهٔ تاپیک معتبر نیست.');
    const config = settings(await runtimeEnv(env));
    const topic = await libraryTopic(env.DB, id);
    const chat = topic?.chat_id ?? (config.chats.size === 1 ? [...config.chats][0] : undefined);
    if (!chat || !config.chats.has(chat) || !topic?.thread_id || topic.thread_id <= 1) {
      throw new InputError('برای تغییر نام، تاپیک و گروه مجاز را مشخص کنید.');
    }
    if (!env.TELEGRAM_BOT_TOKEN) throw new InputError('توکن بات تنظیم نشده است.');
    try {
      await new TelegramClient(env.TELEGRAM_BOT_TOKEN).call('editForumTopic', {
        chat_id: chat, message_thread_id: topic.thread_id, name: topic.name,
      });
    } catch (error) {
      if (error instanceof TelegramFailure) throw new InputError(`تغییر نام در تلگرام ناموفق بود (${error.reason}).`, 502);
      throw error;
    }
    await store.topicStatement(chat, topic.thread_id, now(), topic.name).run();
    return response({ ok: true });
  }
  const item = /^taxonomy\/(topics|subjects)(?:\/([1-9]\d*))?$/.exec(path);
  if (item) {
    const type = item[1] === 'topics' ? 'topics' : 'subjects';
    const id = item[2] ? Number(item[2]) : undefined;
    if (id !== undefined && !positiveId(id)) throw new InputError('شناسه معتبر نیست.');
    if ((method === 'POST' && id === undefined) || (method === 'PATCH' && id !== undefined)) {
      return response(await saveTaxonomyItem(env.DB, type, await jsonObject(request, 3000), id), id === undefined ? 201 : 200);
    }
    if (method === 'DELETE' && id !== undefined) {
      await archiveTaxonomyItem(env.DB, type, id);
      return response({ ok: true });
    }
  }
  if (path === 'users' && method === 'GET') {
    const config = settings(await runtimeEnv(env));
    const { results } = await env.DB.prepare(`SELECT telegram_id, name, username, role, active, updated_at
      FROM bot_users ORDER BY updated_at DESC LIMIT 200`).all<{ telegram_id: number; role: string; active: number }>();
    const registered = results.map((item) => config.admins.has(item.telegram_id) ? { ...item, role: 'owner', active: 1 } : item);
    for (const id of config.admins) if (!registered.some((item) => item.telegram_id === id)) {
      registered.unshift({ telegram_id: id, role: 'owner', active: 1 });
    }
    return response({ items: registered });
  }
  const identity = /^users\/([1-9]\d{0,15})$/.exec(path);
  if (identity && method === 'PATCH') {
    const input = await jsonObject(request, 3000);
    await changeUser(env.DB, settings(await runtimeEnv(env)), Number(identity[1]), input.role, input.active);
    return response({ ok: true });
  }
  if (path === 'invites' && method === 'GET') {
    const { results } = await env.DB.prepare('SELECT id,remaining,expires_at,created_at,revoked_at FROM bot_invites ORDER BY created_at DESC LIMIT 100').all();
    return response({ items: results });
  }
  if (path === 'invites' && method === 'POST') {
    const body = await jsonObject(request, 3000);
    return response(await createInvite(env.DB, body.hours, body.uses), 201);
  }
  const invite = /^invites\/([a-f0-9-]{36})$/.exec(path);
  if (invite && method === 'DELETE') {
    await env.DB.prepare('UPDATE bot_invites SET revoked_at=? WHERE id=? AND revoked_at IS NULL').bind(now(), invite[1]).run();
    return response({ ok: true });
  }
  if (path === 'tags' && method === 'GET') return response({ items: await adminTags(store, (url.searchParams.get('q') ?? '').slice(0, 48)) });
  if (path === 'tags/merge' && method === 'POST') {
    const body = await jsonObject(request, 3000);
    return response(await mergeTags(store, body, body.apply === true));
  }
  if (path === 'settings') {
    if (method === 'GET') {
      const saved = await savedSettings(env);
      const active = { ...env, ...saved.overrides };
      const groups = [...settings(active).chats];
      const { results } = await env.DB.prepare(`SELECT chat_id,topic_id,name FROM telegram_topics
        WHERE chat_id IN (SELECT value FROM json_each(?)) ORDER BY last_seen DESC,topic_id LIMIT 150`)
        .bind(JSON.stringify(groups)).all<{ chat_id: number; topic_id: number; name: string | null }>();
      return response({ values: configView(active), revision: saved.revision, updated_at: saved.updated_at, known_topics: results });
    }
    if (method === 'PUT') {
      const body = await jsonObject(request, 18000);
      return response(await saveSettings(env, body.values, body.revision));
    }
  }
  if (path === 'status' && method === 'GET') {
    const active = await runtimeEnv(env);
    const [library, cache, users, processing, errors, checks, failed] = await env.DB.batch([
      env.DB.prepare('SELECT status, count(*) AS total FROM resources GROUP BY status'),
      env.DB.prepare('SELECT count(*) AS total, max(created_at) AS latest FROM messages'),
      env.DB.prepare("SELECT count(*) AS total FROM bot_users WHERE active=1 AND role IN ('contributor','admin') AND telegram_id NOT IN (SELECT value FROM json_each(?))")
        .bind(JSON.stringify([...settings(active).admins])),
      env.DB.prepare(`SELECT json_extract(metadata,'$.processing.state') AS state,count(*) AS total FROM resources
        WHERE status='pending' AND json_extract(metadata,'$.processing.state') IS NOT NULL GROUP BY state`),
      env.DB.prepare(`SELECT id,title,status, json_extract(metadata,'$.processing.error') AS processing,
        json_extract(metadata,'$.telegram.publication.status') AS publication,
        json_extract(metadata,'$.telegram.publication.error') AS delivery
        FROM resources WHERE json_extract(metadata,'$.processing.error') IS NOT NULL OR
        json_extract(metadata,'$.telegram.publication.error') IS NOT NULL ORDER BY updated_at DESC LIMIT 20`),
      env.DB.prepare('SELECT service_checks FROM app_settings WHERE id=1'),
      env.DB.prepare(`SELECT count(*) FILTER(WHERE json_extract(metadata,'$.processing.state')='failed') AS processing,
        count(*) FILTER(WHERE json_extract(metadata,'$.telegram.publication.status') IN ('failed','uncertain')) AS publication
        FROM resources`),
    ]);
    return response({ database: 'ok', library: library.results, cache: cache.results[0],
      telegram_configured: Boolean(active.TELEGRAM_BOT_TOKEN && active.TELEGRAM_WEBHOOK_SECRET),
      ai_enabled: active.AI_ENABLED === 'true', ai_configured: Boolean(active.AI_API_KEY && active.AI_MODEL && active.AI_BASE_URL),
      ai_model: active.AI_MODEL ?? null, processing: processing.results, errors: errors.results,
      service_checks: JSON.parse((checks.results[0] as { service_checks?: string } | undefined)?.service_checks ?? '{}'),
      failed: failed.results[0],
      authorized_users: Number((users.results[0] as { total?: number } | undefined)?.total ?? 0) + settings(active).admins.size });
  }
  if (path === 'probe' && method === 'POST') {
    const active = await runtimeEnv(env);
    const body = await jsonObject(request, 1024);
    if (body.service === 'telegram') {
      if (!active.TELEGRAM_BOT_TOKEN) {
        await saveProbe(env.DB, 'telegram', { connected: false, error: 'telegram_token_missing' });
        throw new InputError('توکن تلگرام تنظیم نشده است.');
      }
      try {
        const client = new TelegramClient(active.TELEGRAM_BOT_TOKEN);
        const info = await client.call('getWebhookInfo', {}) as { url?: string; pending_update_count?: number; last_error_date?: number };
        const result = { connected: Boolean(info.url), matches: info.url === `${url.origin}/telegram/webhook`,
          pending: info.pending_update_count ?? 0, last_error_at: info.last_error_date ?? null };
        await saveProbe(env.DB, 'telegram', result);
        return response(result);
      } catch (error) {
        if (error instanceof TelegramFailure) {
          await saveProbe(env.DB, 'telegram', { connected: false, error: error.reason });
          throw new InputError(error.reason, 502);
        }
        throw error;
      }
    }
    if (body.service === 'ai') {
      const content = 'Excalidraw is a tool for drawing software architecture diagrams. Summarize the described tool.';
      const draft = { ...extract([{ text: content, metadata: {} }], content, []), metadata: {}, source_message_ids: [] };
      const { draft: analyzed, suggestedKind, error } = await analyze(draft, active, false);
      const result = { connected: Boolean(analyzed.summary), model: active.AI_MODEL ?? null, suggested_kind: suggestedKind, error };
      await saveProbe(env.DB, 'ai', result);
      return response(result);
    }
    throw new InputError('سرویس معتبر نیست.');
  }

  const query = normalize((url.searchParams.get('q') ?? '').slice(0, 100));
  const offset = boundedInt(url.searchParams.get('offset'), 0, 0, 100000);
  const limit = 30;
  if (path === 'resources' && method === 'GET') {
    const state = url.searchParams.get('status') || '';
    if (state && !states.includes(state)) throw new InputError('وضعیت معتبر نیست.');
    const conditions = ["(?='' OR status=?)",
      `(?='' OR instr(${searchable(`title || ' ' || coalesce(summary,'') || ' ' || content || ' ' || topics || ' ' || extras || ' ' ||
        ${resourceLinkSearch} || ' ' || ${resourceChannelSearch}`)},?)>0)`];
    const values: (string | number)[] = [state, state, query, query];
    searchTaxonomy(url.searchParams, conditions, values);
    searchKind(url.searchParams.get('kind'), conditions, values);
    for (const [param, sql, valid] of [
      ['category', 'category=?', isCategory],
      ['related', "EXISTS(SELECT 1 FROM json_each(resources.metadata,'$.secondary_categories') WHERE value=?)", isCategory],
      ['publication', "json_extract(metadata,'$.telegram.publication.status')=?", (value: string) =>
        ['queued','sending','published','failed','uncertain','skipped'].includes(value)],
    ] as const) {
      const value = url.searchParams.get(param);
      if (value) {
        if (!valid(value)) throw new InputError('فیلتر معتبر نیست.');
        conditions.push(sql);
        values.push(value);
      }
    }
    const tag = url.searchParams.get('tag');
    if (tag) { conditions.push(tagFilter); values.push(JSON.stringify(tagVariants(tag.slice(0, 48)))); }
    for (const [key, sql, delta] of [['from','created_at>=?',0],['to','created_at<?',86400]] as const) {
      const value = url.searchParams.get(key);
      if (!value) continue;
      const start = Date.parse(`${value}T00:00:00Z`);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(start) || new Date(start).toISOString().slice(0,10) !== value) {
        throw new InputError('تاریخ معتبر نیست.');
      }
      conditions.push(sql); values.push(Math.floor(start / 1000) + delta);
    }
    const page = await env.DB.prepare(`SELECT id, title, kind,
      category, topics, channel, source, status, revision, created_at, updated_at,
      json_extract(metadata, '$.telegram.publication.status') AS publication
      FROM resources WHERE ${conditions.join(' AND ')}
      ORDER BY updated_at DESC, id LIMIT ? OFFSET ?`).bind(...values, limit + 1, offset).all<Record<string, unknown>>();
    return response({ items: page.results.slice(0, limit).map((row) => ({ ...row, kind: canonicalKind(row.kind) ?? 'idea' })),
      next: page.results.length > limit ? offset + limit : null });
  }
  if (path === 'resources' && method === 'POST') {
    const input = await jsonObject(request);
    const result = await submit(store, { ...input, source: 'web', submitted_by: 'panel-admin' }, request.headers.get('idempotency-key'), await runtimeEnv(env));
    return response(result.resource, result.inserted ? 201 : 200);
  }
  if (path === 'messages' && method === 'GET') {
    const page = await env.DB.prepare(`SELECT chat_id, message_id, topic_id, sender_name, text, created_at
      FROM messages WHERE json_extract(metadata,'$.preview') IS NULL AND (? = '' OR instr(${searchable('text')}, ?) > 0)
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

  const detail = /^resources\/([a-f0-9-]{36})(?:\/(review|retry|analyze|attach-origin))?$/.exec(path);
  if (!detail) return response({ error: 'یافت نشد.' }, 404);
  const resource = await store.resource(detail[1]);
  if (!resource) return response({ error: 'منبع یافت نشد.' }, 404);
  if (!detail[2] && method === 'GET') return response({ ...resource, telegram_links: sourceLinks(resource, 40),
    original_content: originalPost(resource.pending_update ?? resource), origins: await store.origins(resource.id),
    origin_candidates: await store.originCandidates(resource.id) });
  if ((!detail[2] && !['DELETE', 'PATCH'].includes(method)) || (detail[2] && method !== 'POST')) {
    return response({ error: 'روش معتبر نیست.' }, 405);
  }
  const body = await jsonObject(request);
  if (!revisionMatches(resource, body.revision)) throw new InputError('منبع تغییر کرده است. دوباره بازش کنید.', 409);

  if (detail[2] === 'attach-origin') {
    if (typeof body.target_id !== 'string' || !/^[a-f0-9-]{36}$/.test(body.target_id)) throw new InputError('منبع مقصد معتبر نیست.');
    if (!await store.attachOrigins(resource, body.target_id)) throw new InputError('پیشنهاد اتصال منشأ تغییر کرده است.', 409);
    return response({ id: body.target_id });
  }

  if (method === 'DELETE') {
    if (body.confirmation !== resource.id) throw new InputError('حذف منبع تأیید نشده است.');
    const result = await env.DB.prepare(`DELETE FROM resources WHERE id = ? AND revision = ?
      AND coalesce(json_extract(metadata, '$.telegram.publication.status'), '') NOT IN ('queued','sending')`)
      .bind(resource.id, resource.revision).run();
    if (!result.meta.changes) throw new InputError('منبع تغییر کرده یا در حال انتشار است.', 409);
    return response({ deleted: true });
  }
  if (method === 'PATCH') {
    const next = await edit(store, resource, body, true);
    return next ? response(next) : response({ error: 'منبع تغییر کرده است.' }, 409);
  }
  const active = await runtimeEnv(env);
  const config = settings(active);
  if (detail[2] === 'analyze') {
    const draft = resource.pending_update ?? resource;
    if (active.AI_ENABLED !== 'true') throw new InputError('پردازش AI در تنظیمات غیرفعال است.', 409);
    const catalog = taxonomyForSource(await taxonomy(env.DB), draft, config);
    const result = await analyze(draft, active, resource.visibility === 'internal', undefined, false, catalog);
    if (result.error) {
      if (resource.status !== 'approved') await store.stage(resource, { ...draft, metadata: { ...draft.metadata,
        processing: { state: 'failed', mode: 'manual', attempts: 1, next_at: 0, error: result.error },
      } });
      throw new InputError(`پردازش AI ناموفق بود (${result.error}).`, 502);
    }
    if (result.draft === draft) throw new InputError('پردازش AI برای این محتوا در دسترس نیست.', 409);
    const next = await store.stage(resource, { ...result.draft, metadata: { ...result.draft.metadata,
      processing: { state: 'ready', mode: 'manual', attempts: 1, next_at: 0 },
    } });
    if (!next) throw new InputError('منبع تغییر کرده است. دوباره بازش کنید.', 409);
    return response(next);
  }
  if (detail[2] === 'retry') {
    const state = resource.metadata.telegram?.publication;
    if (!state || state.status !== 'failed') throw new InputError('برای این مورد تلاش مجدد در دسترس نیست.', 409);
    const next = await store.publication(resource, { ...state, status: 'queued', error: undefined, attempts: 0, next_at: undefined });
    if (!next) throw new InputError('وضعیت انتشار تغییر کرده است.', 409);
    if (active.TELEGRAM_BOT_TOKEN) await publish(store, next, new TelegramClient(active.TELEGRAM_BOT_TOKEN), config);
    return response(await store.resource(resource.id));
  }
  if (body.decision !== 'approve' && body.decision !== 'reject') throw new InputError('تصمیم معتبر نیست.');
  const publication = body.decision === 'approve' && !resource.metadata.telegram?.publication
    ? await publicationFor(resource, config, env.DB, body.library_only === true) : undefined;
  const next = await store.review(resource, 'panel-admin', body.decision, publication);
  if (!next) throw new InputError('وضعیت بازبینی تغییر کرده است.', 409);
  if (next.metadata.telegram?.publication?.status === 'queued' && active.TELEGRAM_BOT_TOKEN) {
    await publish(store, next, new TelegramClient(active.TELEGRAM_BOT_TOKEN), config);
  }
  return response(await store.resource(resource.id));
}
