import { secretMatches, settings, type Env, type Settings } from '../config.ts';
import { Store, readResource, resourceSelect, type ResourceRow } from '../db/store.ts';
import { categories, clipped, isCategory, isKind, kinds, maxResourceKinds, now, positiveId, resourceCategories,
  resourceKinds, type Draft, type Resource } from '../core/model.ts';
import { categoryTag, uniqueTags } from '../core/extractor.ts';
import { buildContext, contextDraft } from '../core/context-builder.ts';
import { edit, publicationFor, revisionMatches } from '../core/resources.ts';
import { search } from '../core/search.ts';
import { runtimeEnv } from '../core/runtime-settings.ts';
import { analyze, answerQuestion } from '../ai/provider.ts';
import { InputError, jsonObject, object } from '../core/validator.ts';
import { sentId, TelegramClient, type Keyboard } from './client.ts';
import { cached, mentioned, textOf, topicNameOf, topicOf, type Callback, type TelegramMessage } from './messages.ts';
import { publish } from './publication.ts';
import { awaitingInvite, botRole, identify, manages, redeemInvite } from '../core/membership.ts';
import { finishCapture, readyDraft } from './processing.ts';
import { secondaryTopicChoices, taxonomy, taxonomyForSource, type Taxonomy } from '../core/taxonomy.ts';
import { taxonomyCommand } from './taxonomy.ts';

const ok = () => Response.json({ ok: true });
const help = 'برای ثبت، روی پیام ریپلای کنید و بات را منشن کنید. برای پرسیدن سؤال، آن را همراه منشن در یک پیام جدا بفرستید.\n/search عبارت، /latest، /categories، /stats';
const aiOffline = 'هوش مصنوعی متصل نیست.';
const code = (resource: Resource, action: string) => `d:${resource.id}:${resource.revision.toString(36)}:${action}`;
const shown = (resource: Resource) => resource.pending_update ?? resource;
const reviewable = (resource: Resource) => resource.status === 'pending' || resource.pending_update !== null;
const splitTags = (text: string) => text.split(/[،,\n]/u).map((tag) => tag.trim()).filter(Boolean);
const tagGuide = 'روی همین پیام Reply بزنید و تگ‌های تازه را با ویرگول بفرستید. نمونه: WebGL، انیمیشن';
const secondaryGuide = 'تاپیک‌های مرتبط را انتخاب کنید. انتشار در تاپیک اصلی انجام می‌شود.';
const draftSignature = (draft: Draft) => JSON.stringify([draft.content, draft.category, draft.links, draft.source_message_ids,
  draft.metadata.secondary_categories, draft.metadata.attachments, draft.metadata.telegram?.context_digest,
  draft.metadata.telegram?.context_complete, draft.metadata.telegram?.protected]);

const buttonFor = (resource: Resource, text: string, action: string) => ({ text, callback_data: code(resource, action) });
const backButton = (resource: Resource) => [[buttonFor(resource, 'بازگشت', 'v')]];
function keyboard(resource: Resource): Keyboard {
  const button = (text: string, action: string) => buttonFor(resource, text, action);
  return [
    [button('تأیید و انتشار', 'a'), button('فقط ثبت در کتابخانه', 'b')],
    [button('تاپیک اصلی', 'tm'), button('تاپیک‌های فرعی', 'ts'), button('موضوعات', 'su')],
    [button('تگ‌ها', 't'), button('نوع مطلب', 'k'), button('ویرایش', 'e')],
    [button('رد', 'r')],
  ];
}

type PreviewTarget = { replyTo?: number; editId?: number; controls?: Keyboard; guide?: string; tagEditor?: number };
async function preview(store: Store, config: Settings, resource: Resource, client: TelegramClient, chat: number, topic: number,
  target: PreviewTarget = {}) {
  const draft = shown(resource);
  const catalog = await taxonomy(store.db);
  const primary = catalog.topics.find(({ id }) => id === draft.metadata.primary_topic_id)?.name ??
    (draft.metadata.primary_topic_id === undefined && config.destinations.get(draft.category)?.enabled ? config.labels[draft.category] : '');
  const secondary = catalog.topics.filter(({ id }) => draft.metadata.secondary_topic_ids?.includes(id)).map(({ name }) => name);
  const subjects = catalog.subjects.filter(({ id }) => draft.metadata.subject_ids?.includes(id)).map(({ name }) => name);
  const text = [
    draft.title,
    primary ? `تاپیک اصلی: ${primary}` : '',
    secondary.length ? `تاپیک‌های فرعی: ${secondary.join('، ')}` : '',
    subjects.length ? `موضوعات: ${subjects.join('، ')}` : '',
    draft.topics.length ? `تگ‌ها: ${draft.topics.join('، ')}` : '',
    ...draft.links.slice(0, 5).map(({ url, type, label }) => label ? `${label}: ${url}` : type === 'demo' ? `دمو: ${url}` : url),
  ].filter(Boolean).join('\n');
  const candidates = !target.controls && resource.status === 'pending' ? await store.originCandidates(resource.id) : [];
  const controls = target.controls ?? (reviewable(resource) ? [...keyboard(resource), ...candidates.map(({ title }, index) =>
    [buttonFor(resource, `ثبت منشأ برای ${clipped(title, 43)}`, `j${index}`)])] : []);
  const display = target.guide ? `${clipped(text, 3798 - target.guide.length)}\n\n${target.guide}` : clipped(text, 3800);
  let messageId = target.editId;
  if (messageId) await client.editText(chat, messageId, display, controls);
  else messageId = sentId(await client.send(chat, topic, display, target.replyTo, controls));
  await store.rememberPreview(chat, topic, messageId, { id: resource.id, revision: resource.revision,
    originTargets: candidates.map(({ id }) => id), tagEditor: target.tagEditor });
}

type TaxonomyMenu = 'tm' | 'ts' | 'su';
const taxonomyPageSize = 10;

function taxonomyChoices(resource: Resource, catalog: Taxonomy, mode: TaxonomyMenu) {
  const { primary_topic_id } = shown(resource).metadata;
  if (mode === 'su') return catalog.subjects.filter(({ active }) => active);
  if (mode === 'ts') return secondaryTopicChoices(catalog, primary_topic_id);
  return catalog.topics.filter(({ active, parent_id }) => active && parent_id === null);
}

function taxonomyKeyboard(resource: Resource, catalog: Taxonomy, mode: TaxonomyMenu, page: number): Keyboard {
  const { primary_topic_id, secondary_topic_ids, subject_ids } = shown(resource).metadata;
  const all = taxonomyChoices(resource, catalog, mode);
  const selected = mode === 'tm' ? [primary_topic_id] : mode === 'ts' ? secondary_topic_ids ?? [] : subject_ids ?? [];
  const action = mode === 'tm' ? 'm' : mode === 'ts' ? 's' : 'u';
  const size = taxonomyPageSize;
  const current = Math.min(page, Math.max(0, Math.ceil(all.length / size) - 1));
  const entries = all.slice(current * size, (current + 1) * size)
    .map(({ id, name }) => [buttonFor(resource, `${selected.includes(id) ? '✓' : '○'} ${name}`, `${action}${id}`)]);
  const pages = [];
  if (current > 0) pages.push(buttonFor(resource, 'قبلی', `${mode}${current - 1}`));
  if ((current + 1) * size < all.length) pages.push(buttonFor(resource, 'بعدی', `${mode}${current + 1}`));
  return [...entries, ...(pages.length ? [pages] : []),
    [...(mode === 'tm' && primary_topic_id ? [buttonFor(resource, 'پاک‌کردن انتخاب', 'm0')] : []), buttonFor(resource, 'بازگشت', 'v')]];
}

function categoryKeyboard(resource: Resource, config: Settings): Keyboard {
  const draft = shown(resource);
  const selected = resourceCategories(draft);
  const rows = Object.keys(categories).flatMap((key, index) => {
    if (key === 'other' || !isCategory(key)) return [];
    const active = selected.includes(key);
    const main = key === draft.category;
    const row = [buttonFor(resource, `${main ? '★' : active ? '✓' : '○'} ${config.labels[key]}`, `c${index}`)];
    if (active && !main) row.push(buttonFor(resource, 'دستهٔ اصلی', `p${index}`));
    return [row];
  });
  return [...rows, [buttonFor(resource, 'بازگشت', 'v')]];
}

function kindKeyboard(resource: Resource): Keyboard {
  const selected = resourceKinds(shown(resource));
  const buttons = kinds.filter((kind) => kind !== 'unknown').map((kind) =>
    buttonFor(resource, `${selected.includes(kind) ? '✓' : '○'} ${kind}`, `k${kinds.indexOf(kind)}`));
  const rows = Array.from({ length: Math.ceil(buttons.length / 2) }, (_, index) => buttons.slice(index * 2, index * 2 + 2));
  return [...rows, [buttonFor(resource, 'بازگشت', 'v')]];
}

function parent(message: TelegramMessage) {
  const reply = message.reply_to_message;
  return reply?.chat?.id === message.chat.id && positiveId(reply.message_id) && positiveId(reply.date) ? reply : null;
}

function previewReply(message: TelegramMessage, config: Settings) {
  const original = parent(message);
  return original?.from?.is_bot && original.from.username?.toLowerCase() === config.username &&
    topicOf(original) === topicOf(message) ? original : null;
}

async function appendTagsFromReply(store: Store, client: TelegramClient, config: Settings, message: TelegramMessage) {
  const sender = message.from?.id;
  const text = message.text?.trim();
  if (!sender || !text || text.startsWith('/') || mentioned(message, config)) return false;
  const original = previewReply(message, config);
  if (!original) return false;
  const chat = message.chat.id;
  const topic = topicOf(message);
  const marker = (await store.message(chat, original.message_id))?.metadata.preview;
  if (!marker || marker.tagEditor !== sender) return false;
  if (!manages(await botRole(store.db, config, sender))) return true;
  const resource = await store.resource(marker.id);
  if (!resource || resource.metadata.telegram?.chat_id !== chat || resource.metadata.telegram.topic_id !== topic) return true;
  const editId = original.message_id;
  if (!reviewable(resource) || !revisionMatches(resource, marker.revision)) {
    await preview(store, config, resource, client, chat, topic, { editId });
    return true;
  }
  const previous = shown(resource).topics;
  const topics = uniqueTags([...previous, ...splitTags(text)], 31);
  if (topics.length > 30 || topics.length === previous.length) {
    const guide = topics.length > 30 ? 'برای هر منبع حداکثر ۳۰ تگ می‌شود ذخیره کرد.' : 'تگ تازه‌ای پیدا نشد.';
    await preview(store, config, resource, client, chat, topic, { editId, tagEditor: sender,
      controls: backButton(resource), guide: `${guide}\n${tagGuide}` });
    return true;
  }
  const updated = await edit(store, resource, { topics });
  const current = updated ?? await store.resource(resource.id);
  if (current) await preview(store, config, current, client, chat, topic, { editId });
  return true;
}

async function capture(store: Store, client: TelegramClient, env: Env, config: Settings, message: TelegramMessage) {
  const chat = message.chat.id;
  const topic = topicOf(message);
  const parentMessage = parent(message);
  const notify = async (text: string) => {
    if (await store.claimPreview(chat, message.message_id)) await client.send(chat, topic, text, message.message_id);
  };
  if (!parentMessage) return notify('روی پیام اصلی در همین تاپیک ریپلای کنید.');
  const id = parentMessage.message_id;
  const alias = await store.telegramResource(chat, id);
  if (alias) {
    return notify(`این پیام به منبع قبلی متصل است. برای افزودن گفتگو، بات را در رشتهٔ اصلی منشن کنید.\nID: ${alias.id}`);
  }
  if (parentMessage.from?.is_bot || id === topic || !cached(message, config).reply_to_id) {
    return notify('روی پیام اصلی در همین تاپیک ریپلای کنید.');
  }
  const explicit = categoryTag(textOf(message));
  for (let attempt = 0; attempt < 3; attempt++) {
    const context = await buildContext(store, chat, topic, id, config);
    const ref = `telegram:${chat}:${context.root}`;
    const current = context.previous ?? await store.source(ref);
    if (current && current.source_ref !== ref && !context.previous) return notify('این پیام قبلاً به‌عنوان منشأ یک منبع ثبت شده است.');
    const extracted = contextDraft({ ...context, previous: current }, message.message_id, config, explicit);
    if (!extracted) return notify('متن یا پیوستی از این گفتگو در دسترس نیست.');
    const { draft, contextText } = extracted;
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(contextText));
    draft.metadata.telegram!.context_digest = btoa(String.fromCharCode(...new Uint8Array(digest)));
    if (current?.status === 'approved' && config.approval === 'automatic') {
      if (current.metadata.telegram?.notice_command_id !== message.message_id) await notify('این گفتگو قبلاً ثبت شده است.');
      return;
    }
    const processing = current?.metadata.processing;
    if (current?.status === 'pending' && processing && (['queued','processing','retry'].includes(processing.state) ||
        (processing.state === 'ready' && processing.mode === 'automatic' && config.approval === 'automatic'))) return;
    if (current && draftSignature(shown(current)) === draftSignature(draft) && current.status !== 'rejected') {
      if (current.status === 'approved' && !current.pending_update) return notify(`این گفتگو قبلاً ثبت شده است.\nID: ${current.id}`);
      if (await store.claimPreview(chat, message.message_id)) await preview(store, config, current, client, chat, topic, { replyTo: message.message_id });
      return;
    }
    const visibility = config.internal.has(topic) || draft.metadata.telegram?.protected ? 'internal' : 'shared';
    if (visibility === 'internal' && current?.visibility === 'shared') {
      return notify('این گفتگو اکنون شامل محتوای داخلی یا حفاظت‌شده است. پیشنهاد ثبت نشد.');
    }
    if (draft.metadata.telegram?.protected ||
        ((visibility === 'internal' || current?.visibility === 'internal') && env.AI_ALLOW_INTERNAL !== 'true')) {
      return notify('ارسال این پیام به هوش مصنوعی مجاز نیست.');
    }
    const catalog = taxonomyForSource(await taxonomy(store.db), draft, config);
    const result = await analyze(draft, env, visibility === 'internal' || current?.visibility === 'internal', undefined,
      Boolean(draft.metadata.telegram?.explicit_category), catalog, contextText);
    if (result.error || result.draft === draft) return notify(aiOffline);
    const processed = readyDraft(result.draft, current ? 'manual' : config.approval);
    let updated: Resource | null;
    if (!current) {
      const { resource, inserted } = await store.insert(processed, {
        source: 'telegram', source_ref: ref, submitted_by: String(message.from?.id ?? ''), visibility,
      });
      if (!inserted) continue;
      updated = await finishCapture(store, resource, env, config, client) ?? resource;
    } else {
      updated = await store.stage(current, processed);
      if (!updated) continue;
    }
    if (updated.status === 'approved' && !updated.pending_update) return;
    if (updated.metadata.processing?.mode === 'automatic' && config.approval === 'automatic') return;
    if (await store.claimPreview(chat, message.message_id)) await preview(store, config, updated, client, chat, topic, { replyTo: message.message_id });
    return;
  }
  throw new Error('Concurrent capture could not settle');
}

const allowedGroup = (message: TelegramMessage, config: Settings) =>
  config.chats.has(message.chat?.id) && ['group', 'supergroup'].includes(message.chat.type);
const groupScope = (message: TelegramMessage, config: Settings) =>
  allowedGroup(message, config) && (config.topicScope === 'all' || config.allowedTopics.has(topicOf(message)));

async function replyToQuestion(message: TelegramMessage, env: Env, config: Settings, client: TelegramClient) {
  const topic = topicOf(message);
  const mention = new RegExp(`@${config.username.replace(/[^a-z0-9_]/g, '')}(?![a-z0-9_])`, 'gi');
  const question = textOf(message).replace(mention, '').trim();
  const reply = (text: string) => client.send(message.chat.id, topic, text, message.message_id);
  if (!question) return reply('برای پرسیدن سؤال، بعد از منشن سؤال را بنویسید. برای ثبت منبع، روی پیام اصلی ریپلای کنید.');
  if (message.has_protected_content || (config.internal.has(topic) && env.AI_ALLOW_INTERNAL !== 'true')) {
    return reply('ارسال این پیام به هوش مصنوعی مجاز نیست.');
  }
  await reply(await answerQuestion(question, env) ?? aiOffline);
}

async function command(store: Store, client: TelegramClient, config: Settings, message: TelegramMessage) {
  const [whole, name, username] = /^\/([a-z_]+)(?:@([A-Za-z0-9_]+))?(?=\s|$)/i.exec(textOf(message)) ?? [];
  if (!whole || !name || (username && username.toLowerCase() !== config.username)) return;
  const chat = message.chat.id;
  const topic = topicOf(message);
  const admin = manages(await botRole(store.db, config, message.from?.id));
  const rest = textOf(message).slice(whole.length).trim();
  const send = (text: string) => client.send(chat, topic, clipped(text, 3800));
  const result = () => search(store, new URLSearchParams({ q: name === 'search' ? rest : '', limit: '8' }));
  if (/^(topics|subjects|topic(?:add|edit|del)|subject(?:add|edit|del))$/.test(name)) {
    if (!admin) return send('این دستور برای مدیر است.');
    try { return await send(await taxonomyCommand(store.db, name, rest, chat)); }
    catch (error) {
      if (error instanceof InputError) return send(error.message);
      throw error;
    }
  }
  switch (name) {
    case 'start':
    case 'help': return send(`${help}\nحافظهٔ موقت هر ${config.cleanupInterval / 86400} روز پاک‌سازی می‌شود و پیام‌های قدیمی‌تر از ${config.retention / 86400} روز حذف می‌شوند.`);
    case 'categories': return send((await taxonomy(store.db)).subjects.filter(({ active }) => active).map(({ name }) => name).join('\n'));
    case 'search':
    case 'latest': {
      if (name === 'search' && !rest) return send('نمونه: /search کتابخانهٔ React');
      const { items } = await result();
      return send(items.length ? items.map((item) => `${item.title}\n${item.links.find(({ is_primary }) => is_primary)?.url ??
        item.links[0]?.url ?? item.summary ?? ''}`).join('\n\n') : 'منبعی پیدا نشد.');
    }
    case 'stats': {
      const row = await store.db.prepare("SELECT count(*) AS count FROM resources WHERE status='approved' AND visibility='shared'").first<{ count: number }>();
      return send(`منابع تأییدشدهٔ اشتراکی: ${row?.count ?? 0}`);
    }
    case 'settings':
    case 'topic':
      if (!admin) return send('این دستور برای مدیر است.');
      return send(`شناسه گفتگو: ${chat}\nشناسه تاپیک: ${topic}\nنگهداری موقت: ${config.retention / 86400} روز`);
    case 'pending': {
      if (!admin) return send('این دستور برای مدیر است.');
      if (!groupScope(message, config)) return send('صف بررسی را در تاپیک مجاز باز کنید.');
      const { results } = await store.db.prepare(`${resourceSelect} WHERE (status='pending' OR pending_update IS NOT NULL)
        AND json_extract(metadata, '$.telegram.chat_id') = ? AND json_extract(metadata, '$.telegram.topic_id') = ?
        ORDER BY updated_at DESC LIMIT 5`).bind(chat, topic).all<ResourceRow>();
      if (!results.length) return send('این تاپیک منبعی در صف بررسی ندارد.');
      for (const resource of results.map(readResource)) await preview(store, config, resource, client, chat, topic);
      return;
    }
    case 'edit':
    case 'tags':
    case 'retry': {
      if (!admin || !groupScope(message, config)) return send('این دستور در تاپیک اصلی برای مدیر قابل استفاده است.');
      const original = previewReply(message, config);
      const marker = original && (await store.message(chat, original.message_id))?.metadata.preview;
      const match = marker ? ['', marker.id, String(marker.revision)] : name === 'retry' ? /^([a-f0-9-]{36})\s+(\d+)$/.exec(rest) :
        /^[^\n]+\nشناسه: ([a-f0-9-]{36}) \| بازبینی: (\d+)(?:\n|$)/u.exec(original?.text ?? '');
      if (!match || (name !== 'retry' && !original)) {
        return send('این دستور را در پاسخ به پیام پیش‌نمایش DevYar بفرستید.');
      }
      const resource = await store.resource(match[1]);
      if (!resource || resource.metadata.telegram?.chat_id !== chat || resource.metadata.telegram?.topic_id !== topic ||
          !revisionMatches(resource, Number(match[2]))) return send('منبع یا بازبینی در این تاپیک پیدا نشد.');
      if (name === 'retry') {
        const status = resource.metadata.telegram.publication;
        if (!status || status.status !== 'failed') return send('تلاش مجدد فقط برای خطای قطعی در دسترس است.');
        const queued = await store.publication(resource, { ...status, status: 'queued', error: undefined });
        if (queued) {
          await publish(store, queued, client, config);
          if (original) await preview(store, config, await store.resource(queued.id) ?? queued, client, chat, topic,
            { editId: original.message_id });
        }
        return send('وضعیت درخواست انتشار بررسی شد.');
      }
      if (!original || !reviewable(resource)) return send('این پیش‌نمایش دیگر در صف بازبینی نیست.');
      let updated: Resource | null;
      try {
        const change = name === 'tags' ? { topics: splitTags(rest) } :
          object(JSON.parse(rest));
        updated = await edit(store, resource, change);
      } catch (error) {
        if (error instanceof InputError || error instanceof SyntaxError) return send('اطلاعات ویرایش معتبر نیست.');
        throw error;
      }
      if (updated) await preview(store, config, updated, client, chat, topic, { editId: original.message_id });
      else await send('بازبینی تغییر کرده است. پیش‌نمایش تازه را باز کنید.');
      return;
    }
  }
}

async function callback(store: Store, client: TelegramClient, config: Settings, query: Callback) {
  if (typeof query.id !== 'string') return;
  if (query.data === 'invite-activate' && query.message?.chat.type === 'private' &&
      query.message.chat.id === query.from?.id && !query.from.is_bot) {
    const role = await botRole(store.db, config, query.from.id);
    if (role !== 'guest') return client.answer(query.id, 'دسترسی ثبت منابع فعال است.');
    await identify(store.db, query.from, true);
    await client.answer(query.id, '');
    if (await awaitingInvite(store.db, query.from.id)) {
      await client.send(query.from.id, 0, 'کد دعوت را در همین گفت‌وگوی خصوصی بفرستید.');
    } else await client.send(query.from.id, 0, 'دسترسی این حساب غیرفعال است.');
    return;
  }
  const match = /^d:([a-f0-9-]{36}):([a-z0-9]{1,10}):([a-z]{1,2}[0-9]{0,12})$/.exec(query.data ?? '');
  if (!match || !query.message || !positiveId(query.message.message_id) || !groupScope(query.message, config)) return;
  if (!query.from || query.from.is_bot || !manages(await botRole(store.db, config, query.from.id))) {
    return client.answer(query.id, 'برای بازبینی ابتدا دسترسی ثبت منابع را فعال کنید.');
  }
  const chat = query.message.chat.id;
  const topic = topicOf(query.message);
  const resource = await store.resource(match[1]);
  if (!resource || resource.metadata.telegram?.chat_id !== chat || resource.metadata.telegram?.topic_id !== topic) {
    return client.answer(query.id, 'بازبینی تغییر کرده است. /pending را باز کنید.');
  }
  const editId = query.message.message_id;
  if (!revisionMatches(resource, parseInt(match[2], 36)) || !reviewable(resource)) {
    await client.answer(query.id, reviewable(resource) ? 'بازبینی تازه بارگذاری شد.' : 'این مورد قبلاً بازبینی شده است.');
    return preview(store, config, resource, client, chat, topic, { editId });
  }
  const action = match[3];
  if (/^j[0-2]$/.test(action)) {
    const entry = (await store.message(chat, editId))?.metadata.preview;
    const target = entry?.id === resource.id && entry.revision === resource.revision && entry.originTargets?.[Number(action[1])];
    if (!target || !await store.attachOrigins(resource, target)) {
      await client.answer(query.id, 'پیشنهاد تغییر کرده است. پیش‌نمایش را دوباره باز کنید.');
      return preview(store, config, resource, client, chat, topic, { editId });
    }
    await client.answer(query.id, 'منشأ ثبت شد.');
    await client.editText(chat, editId, `پیام به‌عنوان منشأ ثبت شد.\n${(await store.resource(target))?.title ?? ''}`, []);
    return;
  }
  const back = backButton(resource);
  const menu = /^(tm|ts|su)(\d*)$/.exec(action);
  const selection = /^([msu])(\d+)$/.exec(action);
  if (menu || selection) {
    const catalog = await taxonomy(store.db);
    if (menu) {
      const mode = menu[1] as TaxonomyMenu;
      const choices = taxonomyChoices(resource, catalog, mode);
      const guide = mode === 'ts' ? choices.length ? secondaryGuide :
        shown(resource).metadata.primary_topic_id ? 'تاپیک مرتبط دیگری در کتابخانه ثبت نشده است.' : 'ابتدا تاپیک اصلی را انتخاب کنید.' :
        !choices.length ? (mode === 'su' ? 'موضوع فعالی در کتابخانه ثبت نشده است.' : 'تاپیک اصلی فعالی در کتابخانه ثبت نشده است.') : undefined;
      await client.answer(query.id, '');
      return preview(store, config, resource, client, chat, topic, { editId,
        controls: taxonomyKeyboard(resource, catalog, mode, Number(menu[2] || 0)), guide });
    }
    if (!selection) return;
    const id = Number(selection[2]);
    const metadata = shown(resource).metadata;
    const mode = selection[1] === 'm' ? 'tm' : selection[1] === 's' ? 'ts' : 'su';
    const toggle = (values: number[] = []) => values.includes(id) ? values.filter((value) => value !== id) : [...values, id];
    const change = mode === 'tm' ? { primary_topic_id: id || null } :
      mode === 'ts' ? { secondary_topic_ids: toggle(metadata.secondary_topic_ids) } : { subject_ids: toggle(metadata.subject_ids) };
    try {
      const updated = await edit(store, resource, change);
      await client.answer(query.id, updated ? 'ذخیره شد.' : 'بازبینی تغییر کرده است.');
      if (updated) {
        const index = taxonomyChoices(updated, catalog, mode).findIndex((item) => item.id === id);
        await preview(store, config, updated, client, chat, topic, { editId,
          controls: taxonomyKeyboard(updated, catalog, mode, Math.floor(Math.max(index, 0) / taxonomyPageSize)),
          guide: mode === 'ts' ? secondaryGuide : undefined });
      }
    } catch (error) {
      if (!(error instanceof InputError)) throw error;
      await client.answer(query.id, error.message);
    }
    return;
  }
  if (action === 'v' || action === 'e' || action === 't' || action === 'c' || action === 'k') {
    await client.answer(query.id, action === 'e' ? 'روی همین پیام ریپلای کنید و /edit {"title":"عنوان"} را بفرستید.' : '');
    if (action === 'v') return preview(store, config, resource, client, chat, topic, { editId });
    if (action === 'c') {
      return preview(store, config, resource, client, chat, topic, { editId, controls: categoryKeyboard(resource, config) });
    }
    if (action === 'e') return preview(store, config, resource, client, chat, topic, { editId, controls: back });
    if (action === 't') return preview(store, config, resource, client, chat, topic, { editId, controls: back, guide: tagGuide,
      tagEditor: query.from.id });
    return preview(store, config, resource, client, chat, topic, { editId, controls: kindKeyboard(resource) });
  }
  if (/^[ckp]\d+$/.test(action)) {
    const index = Number(action.slice(1));
    const category = Object.keys(categories)[index];
    const kind = kinds[index];
    const selected = resourceCategories(shown(resource));
    let change: Record<string, unknown>;
    if (action[0] === 'k') {
      if (!isKind(kind) || kind === 'unknown') return client.answer(query.id, 'گزینه نامعتبر است.');
      const currentKinds = resourceKinds(shown(resource)).filter((item) => item !== 'unknown');
      const chosen = currentKinds.includes(kind) ? currentKinds.filter((item) => item !== kind) : [...currentKinds, kind];
      if (chosen.length > maxResourceKinds) return client.answer(query.id, `حداکثر ${maxResourceKinds} نوع انتخاب کنید.`);
      change = { kinds: chosen };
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
      const controls = action[0] === 'k' ? kindKeyboard(next) : categoryKeyboard(next, config);
      await preview(store, config, next, client, chat, topic, { editId, controls });
    }
    return;
  }
  if (action !== 'a' && action !== 'b' && action !== 'r') return;
  try {
    const publication = action !== 'r' && !resource.metadata.telegram.publication
      ? await publicationFor(resource, config, store.db, action === 'b') : undefined;
    const next = await store.review(resource, String(query.from.id), action === 'r' ? 'reject' : 'approve', publication);
    await client.answer(query.id, next ? (action === 'r' ? 'رد شد.' : 'در کتابخانه تأیید شد.') : 'بازبینی تغییر کرده است.');
    if (next?.metadata.telegram?.publication?.status === 'queued') await publish(store, next, client, config);
    if (next) await preview(store, config, await store.resource(next.id) ?? next, client, chat, topic, { editId });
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
  if (message.chat.type === 'private' && update.message && message.from?.id === message.chat.id && !message.from.is_bot) {
    const role = await botRole(store.db, config, message.from.id);
    const text = textOf(message).trim();
    if (/^\/start(?:\s|$)/u.test(text)) {
      await identify(store.db, message.from);
      await client.send(message.chat.id, 0, role === 'guest' ? 'با کد دعوت، دسترسی ثبت منابع را فعال کنید.' :
        'دسترسی ثبت منابع فعال است. در گروه مجاز روی یک پیام ریپلای کنید و DevYar را منشن کنید.',
      undefined, role === 'guest' ? [[{ text: 'فعال‌سازی دسترسی ثبت منابع', callback_data: 'invite-activate' }]] : []);
    } else if (role === 'guest' && await awaitingInvite(store.db, message.from.id)) {
      const status = await redeemInvite(store.db, message.from.id, text);
      await client.send(message.chat.id, 0, status === 'success' ? 'دسترسی ثبت منابع فعال شد.' :
        status === 'limited' ? 'تعداد تلاش‌ها زیاد است. ۱۵ دقیقه دیگر امتحان کنید.' : 'کد دعوت معتبر نیست یا منقضی شده است.');
    } else if (role !== 'guest' && text.startsWith('/')) await command(store, client, config, message);
    return ok();
  }
  if (!allowedGroup(message, config)) return ok();
  const topic = topicOf(message);
  const observeTopic = message.chat.is_forum && topic > 0
    ? store.topicStatement(message.chat.id, topic, message.edit_date ?? message.date, topicNameOf(message)) : null;
  if (!groupScope(message, config)) {
    await observeTopic?.run();
    if (update.message && !message.from?.is_bot &&
        /^\/topic(?:@\w+)?\s*$/iu.test(textOf(message)) &&
        manages(await botRole(store.db, config, message.from?.id))) await command(store, client, config, message);
    return ok();
  }
  if (update.message && await appendTagsFromReply(store, client, config, message)) return ok();
  const standalone = !message.reply_to_message && mentioned(message, config);
  const saved = cached(message, config);
  const earlier = parent(message);
  const operations = [store.messageStatement(standalone ? { ...saved, text: '', metadata: { command: true } } : saved)];
  if (observeTopic) operations.push(observeTopic);
  if (earlier && !earlier.from?.is_bot && saved.reply_to_id && earlier.date >= now() - config.retention) {
    operations.unshift(store.messageStatement({ ...cached(earlier, config, true), topic_id: saved.topic_id }));
  }
  await store.db.batch(operations);
  if (saved.metadata.service || !saved.metadata.command || !message.from || message.from.is_bot) return ok();
  if ((await store.message(saved.chat_id, saved.message_id))?.metadata.preview_claimed) return ok();
  if (mentioned(message, config)) {
    const role = await botRole(store.db, config, message.from.id);
    if (role !== 'guest' && standalone) {
      if (await store.claimPreview(saved.chat_id, saved.message_id)) await replyToQuestion(message, env, config, client);
    } else if (role !== 'guest' && config.captureEnabled) await capture(store, client, env, config, message);
    else if (await store.claimPreview(saved.chat_id, saved.message_id)) {
      await client.send(saved.chat_id, saved.topic_id, role === 'guest' ?
        'برای فعال‌سازی دسترسی، در گفت‌وگوی خصوصی بات /start را بزنید.' : 'ثبت از تلگرام فعلاً غیرفعال است.', saved.message_id);
    }
  } else if (update.message && await store.claimPreview(saved.chat_id, saved.message_id)) {
    await command(store, client, config, message);
  }
  return ok();
}
