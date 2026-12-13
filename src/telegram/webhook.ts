import { secretMatches, settings, type Env, type Settings } from '../config.ts';
import { Store, readResource, type ResourceRow } from '../db/store.ts';
import { categories, clipped, isCategory, isKind, kinds, now, positiveId, resourceCategories, type Draft, type Resource } from '../core/model.ts';
import { categoryTag } from '../core/extractor.ts';
import { buildContext, contextDraft } from '../core/context-builder.ts';
import { edit, publicationFor, publicationTopic, revisionMatches } from '../core/resources.ts';
import { search } from '../core/search.ts';
import { runtimeEnv } from '../core/runtime-settings.ts';
import { enrich } from '../ai/provider.ts';
import { InputError, jsonObject, object } from '../core/validator.ts';
import { TelegramClient, type Keyboard } from './client.ts';
import { cached, mentioned, textOf, topicOf, type Callback, type TelegramMessage } from './messages.ts';
import { publish } from './publication.ts';
import { sourceLinks, telegramLink } from './links.ts';

const ok = () => Response.json({ ok: true });
const help = 'برای ثبت یک گفتگو روی یکی از پیام‌های آن ریپلای کنید و بات را منشن کنید.\n/search عبارت، /latest، /categories، /stats';
const code = (resource: Resource, action: string) => `d:${resource.id}:${resource.revision.toString(36)}:${action}`;
const shown = (resource: Resource) => resource.pending_update ?? resource;
const reviewable = (resource: Resource) => resource.status === 'pending' || resource.pending_update !== null;
const draftSignature = (draft: Draft) => JSON.stringify([draft.content, draft.category, draft.links, draft.source_message_ids,
  draft.metadata.secondary_categories, draft.metadata.attachments, draft.metadata.telegram?.context_complete, draft.metadata.telegram?.protected]);

const buttonFor = (resource: Resource, text: string, action: string) => ({ text, callback_data: code(resource, action) });
function keyboard(resource: Resource): Keyboard {
  const button = (text: string, action: string) => buttonFor(resource, text, action);
  return [
    [button('تأیید و انتشار', 'a'), button('فقط ثبت در کتابخانه', 'b')],
    [button('دسته‌بندی', 'c'), button('نوع مطلب', 'k'), button('تگ‌ها', 't'), button('ویرایش', 'e')],
    [button('رد', 'r')],
  ];
}

type PreviewTarget = { replyTo?: number; editId?: number; controls?: Keyboard; hint?: string };
async function preview(config: Settings, resource: Resource, client: TelegramClient, chat: number, topic: number,
  target: PreviewTarget = {}) {
  const draft = shown(resource);
  const selected = resourceCategories(draft);
  const destination = resource.visibility === 'shared' && !draft.metadata.telegram?.protected ? publicationTopic(draft, config) : undefined;
  const destinationUrl = destination ? telegramLink(chat, 0, destination) : null;
  const sources = sourceLinks(draft);
  const heading = resource.pending_update ? 'پیشنهاد به‌روزرسانی' : resource.status === 'pending' ? 'پیش‌نمایش DevYar' :
    resource.status === 'approved' ? '✅ در کتابخانه تأیید شد' : '⛔ رد شد';
  const text = [
    heading, `شناسه: ${resource.id} | بازبینی: ${resource.revision}`, target.hint,
    clipped(draft.title, 90), `نوع: ${draft.kind}`,
    `دسته‌ها: ${selected.map((key) => `${key === draft.category && selected.length > 1 ? '★ ' : ''}${categories[key]}`).join('، ') || categories.other}`,
    draft.summary ? `خلاصه: ${clipped(draft.summary, 180)}` : '',
    `تگ‌ها: ${draft.topics.join('، ') || '—'}`,
    destination ? `مقصد انتشار: ${destinationUrl ?? destination}` : '',
    sources.length ? `پیام‌های اصلی (${draft.source_message_ids.length}):\n${sources.join('\n')}` : '',
    draft.metadata.telegram?.context_complete === false ? 'بخشی از گفتگو در دسترس نبود یا از حد مجاز عبور کرد.' : '',
    !destination && reviewable(resource) && resource.visibility === 'shared' ?
      'تاپیک مقصد تنظیم نشده. می‌توانید فقط در کتابخانه ثبت کنید.' : '',
    resource.visibility === 'internal' ? 'منبع داخلی است و فقط دسترسی مدیریتی دارد.' : '',
  ].filter(Boolean).join('\n');
  const controls = target.controls ?? (reviewable(resource) ? keyboard(resource) : []);
  if (target.editId) return client.editText(chat, target.editId, clipped(text, 3800), controls);
  await client.send(chat, topic, clipped(text, 3800), target.replyTo, controls);
}

function categoryKeyboard(resource: Resource): Keyboard {
  const draft = shown(resource);
  const selected = resourceCategories(draft);
  const rows = Object.entries(categories).flatMap(([key, name], index) => {
    if (key === 'other' || !isCategory(key)) return [];
    const active = selected.includes(key);
    const main = key === draft.category;
    const row = [buttonFor(resource, `${main ? '★' : active ? '✓' : '○'} ${name}`, `c${index}`)];
    if (active && !main) row.push(buttonFor(resource, 'دستهٔ اصلی', `p${index}`));
    return [row];
  });
  return [...rows, [buttonFor(resource, 'بازگشت', 'v')]];
}

function parent(message: TelegramMessage) {
  const reply = message.reply_to_message;
  return reply?.chat?.id === message.chat.id && positiveId(reply.message_id) && positiveId(reply.date) ? reply : null;
}

async function capture(store: Store, client: TelegramClient, env: Env, config: Settings, message: TelegramMessage) {
  const chat = message.chat.id;
  const topic = topicOf(message);
  const parentMessage = parent(message);
  const notify = async (text: string) => {
    if (await store.claimPreview(chat, message.message_id)) await client.send(chat, topic, text, message.message_id);
  };
  if (!parentMessage) return notify('برای ثبت، روی پیام موردنظر ریپلای کنید و بات را منشن کنید.');
  const id = parentMessage.message_id;
  const alias = await store.telegramResource(chat, id);
  if (alias?.metadata.telegram && alias.metadata.telegram.topic_id !== topic) {
    return notify(`این پیام به منبع قبلی متصل است. برای افزودن گفتگو، بات را در رشتهٔ اصلی منشن کنید.\nID: ${alias.id}`);
  }
  if (id === topic || (!alias && !cached(message, config).reply_to_id)) return notify('روی یک پیام عادی در همین تاپیک ریپلای کنید.');
  const target = alias?.metadata.telegram?.root_id ?? id;
  const explicit = categoryTag(textOf(message));
  for (let attempt = 0; attempt < 3; attempt++) {
    const context = await buildContext(store, chat, topic, target, config);
    const ref = `telegram:${chat}:${context.root}`;
    const current = context.previous ?? await store.source(ref);
    const draft = contextDraft({ ...context, previous: current }, message.message_id, config, explicit);
    if (!draft) return notify('متن یا پیوستی از این گفتگو در دسترس نیست.');
    if (current && draftSignature(shown(current)) === draftSignature(draft) && current.status !== 'rejected') {
      if (current.status === 'approved' && !current.pending_update) return notify(`این گفتگو قبلاً ثبت شده است.\nID: ${current.id}`);
      if (await store.claimPreview(chat, message.message_id)) await preview(config, current, client, chat, topic, { replyTo: message.message_id });
      return;
    }
    const visibility = config.internal.has(topic) || draft.metadata.telegram?.protected ? 'internal' : 'shared';
    const proposal = await enrich(draft, env, visibility === 'internal' || current?.visibility === 'internal');
    let updated: Resource | null;
    if (!current) {
      const { resource, inserted } = await store.insert(proposal, {
        source: 'telegram', source_ref: ref, submitted_by: String(message.from?.id ?? ''), visibility,
      });
      if (!inserted) continue;
      updated = resource;
    } else {
      // Avoid exposing a new protected message in an already shared resource.
      if (visibility === 'internal' && current.visibility === 'shared') return notify('این گفتگو اکنون شامل محتوای داخلی یا حفاظت‌شده است. پیشنهاد ثبت نشد.');
      updated = await store.stage(current, proposal);
      if (!updated) continue;
    }
    if (await store.claimPreview(chat, message.message_id)) await preview(config, updated, client, chat, topic, { replyTo: message.message_id });
    return;
  }
  throw new Error('Concurrent capture could not settle');
}

function groupScope(message: TelegramMessage, config: Settings) {
  return config.chats.has(message.chat?.id) && ['group', 'supergroup'].includes(message.chat.type) &&
    config.allowedTopics.has(topicOf(message));
}

async function command(store: Store, client: TelegramClient, config: Settings, message: TelegramMessage) {
  const [whole, name, username] = /^\/([a-z_]+)(?:@([A-Za-z0-9_]+))?(?=\s|$)/i.exec(textOf(message)) ?? [];
  if (!whole || !name || (username && username.toLowerCase() !== config.username)) return;
  const chat = message.chat.id;
  const topic = topicOf(message);
  const admin = Boolean(message.from && config.admins.has(message.from.id));
  const rest = textOf(message).slice(whole.length).trim();
  const send = (text: string) => client.send(chat, topic, clipped(text, 3800));
  const result = () => search(store, new URLSearchParams({ q: name === 'search' ? rest : '', limit: '8' }));
  switch (name) {
    case 'start':
    case 'help': return send(`${help}\nپیام‌های تاپیک‌های مجاز به مدت ${config.retention / 86400} روز در حافظهٔ موقت نگهداری می‌شوند.`);
    case 'categories': return send(Object.values(categories).join('\n'));
    case 'search':
    case 'latest': {
      if (name === 'search' && !rest) return send('نمونه: /search کتابخانهٔ React');
      const { items } = await result();
      return send(items.length ? items.map((item) => `${item.title}\n${item.links[0]?.url ?? item.summary ?? ''}`).join('\n\n') : 'منبعی پیدا نشد.');
    }
    case 'stats': {
      const row = await store.db.prepare("SELECT count(*) AS count FROM resources WHERE status='approved' AND visibility='shared'").first<{ count: number }>();
      return send(`منابع تأییدشدهٔ اشتراکی: ${row?.count ?? 0}`);
    }
    case 'settings':
      if (!admin) return send('این دستور برای مدیر است.');
      return send(`شناسه گفتگو: ${chat}\nشناسه تاپیک: ${topic}\nنگهداری موقت: ${config.retention / 86400} روز`);
    case 'pending': {
      if (!admin) return send('این دستور برای مدیر است.');
      if (!groupScope(message, config)) return send('صف بررسی را در تاپیک مجاز باز کنید.');
      const { results } = await store.db.prepare(`SELECT * FROM resources WHERE (status='pending' OR pending_update IS NOT NULL)
        AND json_extract(metadata, '$.telegram.chat_id') = ? AND json_extract(metadata, '$.telegram.topic_id') = ?
        ORDER BY updated_at DESC LIMIT 5`).bind(chat, topic).all<ResourceRow>();
      if (!results.length) return send('این تاپیک منبعی در صف بررسی ندارد.');
      for (const resource of results.map(readResource)) await preview(config, resource, client, chat, topic);
      return;
    }
    case 'edit':
    case 'tags':
    case 'retry': {
      if (!admin || !groupScope(message, config)) return send('این دستور در تاپیک اصلی برای مدیر قابل استفاده است.');
      const original = name === 'retry' ? null : parent(message);
      const match = name === 'retry' ? /^([a-f0-9-]{36})\s+(\d+)$/.exec(rest) :
        /^[^\n]+\nشناسه: ([a-f0-9-]{36}) \| بازبینی: (\d+)(?:\n|$)/u.exec(original?.text ?? '');
      if (name === 'retry' && !match) return send('/retry ID REV');
      if (!match || (name !== 'retry' && (!original?.from?.is_bot ||
          original.from.username?.toLowerCase() !== config.username || topicOf(original) !== topic))) {
        return send('این دستور را در پاسخ به پیام پیش‌نمایش DevYar بفرستید.');
      }
      const resource = await store.resource(match[1]);
      if (!resource || resource.metadata.telegram?.chat_id !== chat || resource.metadata.telegram?.topic_id !== topic ||
          !revisionMatches(resource, Number(match[2]))) return send('منبع یا بازبینی در این تاپیک پیدا نشد.');
      if (name === 'retry') {
        const status = resource.metadata.telegram.publication;
        if (!status || status.status !== 'failed') return send('تلاش مجدد فقط برای خطای قطعی در دسترس است.');
        const queued = await store.publication(resource, { ...status, status: 'queued', error: undefined });
        if (queued) await publish(store, queued, client, config);
        return send('وضعیت درخواست انتشار بررسی شد.');
      }
      if (!original || !reviewable(resource)) return send('این پیش‌نمایش دیگر در صف بازبینی نیست.');
      let updated: Resource | null;
      try {
        const change = name === 'tags' ? { topics: rest.split(/[،,\n]/u).map((tag) => tag.trim()).filter(Boolean) } :
          object(JSON.parse(rest));
        updated = await edit(store, resource, change);
      } catch (error) {
        if (error instanceof InputError || error instanceof SyntaxError) return send('اطلاعات ویرایش معتبر نیست.');
        throw error;
      }
      if (updated) await preview(config, updated, client, chat, topic, { editId: original.message_id });
      else await send('بازبینی تغییر کرده است. پیش‌نمایش تازه را باز کنید.');
      return;
    }
  }
}

async function callback(store: Store, client: TelegramClient, config: Settings, query: Callback) {
  if (typeof query.id !== 'string') return;
  const match = /^d:([a-f0-9-]{36}):([a-z0-9]{1,10}):([a-z][0-9]{0,2})$/.exec(query.data ?? '');
  if (!match || !query.message || !positiveId(query.message.message_id) || !groupScope(query.message, config)) return;
  if (!query.from || query.from.is_bot || !config.admins.has(query.from.id)) return client.answer(query.id, 'فقط مدیر می‌تواند بازبینی کند.');
  const chat = query.message.chat.id;
  const topic = topicOf(query.message);
  const resource = await store.resource(match[1]);
  if (!resource || resource.metadata.telegram?.chat_id !== chat || resource.metadata.telegram?.topic_id !== topic) {
    return client.answer(query.id, 'بازبینی تغییر کرده است. /pending را باز کنید.');
  }
  const editId = query.message.message_id;
  if (!revisionMatches(resource, parseInt(match[2], 36)) || !reviewable(resource)) {
    await client.answer(query.id, reviewable(resource) ? 'بازبینی تازه بارگذاری شد.' : 'این مورد قبلاً بازبینی شده است.');
    return preview(config, resource, client, chat, topic, { editId });
  }
  const action = match[3];
  const back = [[buttonFor(resource, 'بازگشت', 'v')]];
  if (action === 'v' || action === 'e' || action === 't' || action === 'c' || action === 'k') {
    await client.answer(query.id, '');
    if (action === 'v') return preview(config, resource, client, chat, topic, { editId });
    if (action === 'c') {
      return preview(config, resource, client, chat, topic, { editId, controls: categoryKeyboard(resource),
        hint: 'چند دسته را می‌توانید انتخاب کنید. ★ دستهٔ اصلی انتشار است.' });
    }
    if (action === 'e' || action === 't') {
      const hint = action === 't' ? 'به همین پیش‌نمایش ریپلای کنید:\n/tags MCP، Excalidraw، رسم دیاگرام\nتگ‌های قبلی با این فهرست جایگزین می‌شوند. /tags بدون متن، همه را پاک می‌کند.' :
        'به همین پیش‌نمایش ریپلای کنید:\n/edit {"title":"عنوان","summary":"خلاصه"}';
      return preview(config, resource, client, chat, topic, { editId, controls: back, hint });
    }
    const buttons = kinds.map((kind, index) => buttonFor(resource, kind, `k${index}`));
    const rows = Array.from({ length: Math.ceil(buttons.length / 2) }, (_, index) => buttons.slice(index * 2, index * 2 + 2));
    return preview(config, resource, client, chat, topic, { editId, controls: [...rows, ...back] });
  }
  if (/^[ckp]\d+$/.test(action)) {
    const index = Number(action.slice(1));
    const category = Object.keys(categories)[index];
    const kind = kinds[index];
    const selected = resourceCategories(shown(resource));
    let change: Record<string, unknown> = { kind };
    if (action[0] === 'k') {
      if (!isKind(kind)) return client.answer(query.id, 'گزینه نامعتبر است.');
    } else {
      if (!isCategory(category)) return client.answer(query.id, 'گزینه نامعتبر است.');
      if (action[0] === 'p' && !selected.includes(category)) return client.answer(query.id, 'ابتدا دسته را انتخاب کنید.');
      const remaining = selected.filter((item) => item !== category);
      change = { categories: category === 'other' ? [] : action[0] === 'p' ? [category, ...remaining] :
        selected.includes(category) ? remaining : [...selected, category] };
    }
    const next = await edit(store, resource, change);
    await client.answer(query.id, next ? 'ذخیره شد.' : 'بازبینی تغییر کرده است.');
    if (next) {
      const more = action[0] === 'k' ? {} : { controls: categoryKeyboard(next),
        hint: 'چند دسته را می‌توانید انتخاب کنید. ★ دستهٔ اصلی انتشار است.' };
      await preview(config, next, client, chat, topic, { editId, ...more });
    }
    return;
  }
  if (action !== 'a' && action !== 'b' && action !== 'r') return;
  try {
    const publication = action !== 'r' && !resource.metadata.telegram.publication
      ? publicationFor(resource, config, action === 'b') : undefined;
    const next = await store.review(resource, String(query.from.id), action === 'r' ? 'reject' : 'approve', publication);
    await client.answer(query.id, next ? (action === 'r' ? 'رد شد.' : 'در کتابخانه تأیید شد.') : 'بازبینی تغییر کرده است.');
    if (next?.metadata.telegram?.publication?.status === 'queued') await publish(store, next, client, config);
    if (next) await preview(config, next, client, chat, topic, { editId });
  } catch (error) {
    if (!(error instanceof InputError)) throw error;
    await client.answer(query.id, error.message);
  }
}

export async function webhook(request: Request, env: Env, store: Store, fetcher = fetch) {
  if (request.method !== 'POST') return new Response(null, { status: 405 });
  if (!await secretMatches(env.TELEGRAM_WEBHOOK_SECRET, request.headers.get('x-telegram-bot-api-secret-token'))) {
    return new Response(null, { status: 401 });
  }
  const update = await jsonObject(request, 300000);
  env = await runtimeEnv(env);
  const config = settings(env);
  if (!env.TELEGRAM_BOT_TOKEN) return new Response(null, { status: 503 });
  const client = new TelegramClient(env.TELEGRAM_BOT_TOKEN, fetcher);
  if (update.callback_query) {
    await callback(store, client, config, update.callback_query as Callback);
    return ok();
  }
  const message = (update.message ?? update.edited_message) as TelegramMessage | undefined;
  if (!message?.chat || !positiveId(message.message_id) || !positiveId(message.date) ||
      message.date < now() - config.retention || message.from?.is_bot && !message.sender_chat) return ok();
  if (message.chat.type === 'private' && config.admins.has(message.from?.id ?? 0)) {
    if (update.message && textOf(message).startsWith('/')) await command(store, client, config, message);
    return ok();
  }
  if (!groupScope(message, config)) return ok();
  const saved = cached(message, config);
  const earlier = parent(message);
  const operations = [store.messageStatement(saved)];
  if (earlier && !earlier.from?.is_bot && saved.reply_to_id && earlier.date >= now() - config.retention) {
    operations.unshift(store.messageStatement({ ...cached(earlier, config, true), topic_id: saved.topic_id }));
  }
  await store.db.batch(operations);
  if (saved.metadata.service || !saved.metadata.command || !message.from || message.from.is_bot) return ok();
  if ((await store.message(saved.chat_id, saved.message_id))?.metadata.preview_claimed) return ok();
  if (mentioned(message, config)) {
    await capture(store, client, env, config, message);
  } else if (update.message && await store.claimPreview(saved.chat_id, saved.message_id)) {
    await command(store, client, config, message);
  }
  return ok();
}
