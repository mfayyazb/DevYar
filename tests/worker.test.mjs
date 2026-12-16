import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { getPlatformProxy } from 'wrangler';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import worker from '../src/index.ts';
import { enrich } from '../src/ai/provider.ts';
import { extract, topicsFromText } from '../src/core/extractor.ts';
import { now } from '../src/core/model.ts';
import { settings } from '../src/config.ts';
import { Store } from '../src/db/store.ts';
import { TelegramClient } from '../src/telegram/client.ts';
import { publish } from '../src/telegram/publication.ts';
import { webhook } from '../src/telegram/webhook.ts';
import { botRole } from '../src/core/membership.ts';

let platform, env, store, calls, failure, sequence, legacy;
let panelTestClient = 0;
const chat = -1001234567890;
const admin = { id: 700, first_name: 'مدیر' };
const member = { id: 701, first_name: 'عضو' };
const draftBy = (root) => store.source(`telegram:${chat}:${root}`);
const address = 'https://devyar.example';
const json = (data) => JSON.stringify(data);
const genericHeaders = { 'content-type': 'application/json' };

before(async () => {
  platform = await getPlatformProxy({ persist: false });
  env = { ...platform.env, ALLOWED_CHAT_IDS: String(chat), ADMIN_IDS: String(admin.id),
    TOPIC_MAPPING: json({ '3d_simulation': 20, llm_coding: 30 }), DISCUSSION_TOPIC_IDS: '1,10',
    INTERNAL_TOPIC_IDS: '9', AI_ENABLED: 'true', AI_BASE_URL: 'https://ai.example/v1',
    AI_API_KEY: 'test-key', AI_MODEL: 'test-model', APPROVAL_MODE: 'manual', PUBLISH_TAGS: 'false',
    TELEGRAM_BOT_TOKEN: '000000:test-placeholder', TELEGRAM_WEBHOOK_SECRET: 'test-secret',
    PANEL_USERNAME: 'devyar-admin', PANEL_PASSWORD: 'panel-test-password', PANEL_SESSION_KEY: 'test-key-not-for-production'.repeat(2),
    API_READ_TOKEN: 'test-read', API_WRITE_TOKEN: 'test-write', API_ADMIN_TOKEN: 'test-admin' };
  store = new Store(env.DB);
  async function migration(file) {
    const schema = await readFile(new URL(`../migrations/${file}`, import.meta.url), 'utf8');
    const statements = schema.includes('-- statement') ? schema.split(/\r?\n-- statement\r?\n/) : schema.split(';');
    await env.DB.batch(statements.map((part) => part.trim()).filter(Boolean).map((query) => env.DB.prepare(query)));
  }
  await migration('0001_library.sql');
  await migration('0002_app_settings.sql');
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO resources(id,title,content,category,source,source_ref,created_at,updated_at,topics,pending_update)
      VALUES ('legacy','قدیمی','متن اصلی','llm_coding','telegram','legacy:1',1,2,'["Three.js"]','{"title":"ویرایش"}')`),
    env.DB.prepare('UPDATE app_settings SET overrides=?,revision=9 WHERE id=1').bind(json({ TOPIC_MAPPING: json({ llm_coding: 30 }) })),
  ]);
  await migration('0003_expand_resource_taxonomy.sql');
  await migration('0004_telegram_membership.sql');
  await migration('0005_telegram_topics.sql');
  await migration('0006_resource_taxonomy.sql');
  await env.DB.prepare("UPDATE resources SET links=?,channel='@legacy' WHERE id='legacy'")
    .bind(json([{ url: 'https://example.com/demo', type: 'demo' }])).run();
  await migration('0007_resource_links_origins.sql');
  await env.DB.prepare("UPDATE resources SET kind='mcp',metadata=?,pending_update=? WHERE id='legacy'")
    .bind(json({ additional_kinds: ['library', 'advertisement'] }),
      json({ title: 'ویرایش', kind: 'template', metadata: { additional_kinds: ['advertisement'] } })).run();
  const beforeKindMigration = await store.resource('legacy');
  await migration('0008_single_resource_kind.sql');
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO resources(id,title,content,source,source_ref,created_at,updated_at,metadata)
      VALUES ('legacy-links','لینک‌های قدیمی','متن اصلی','telegram',?,1,2,?)`)
      .bind(`telegram:${chat}:91`, json({ telegram: { chat_id: chat, root_id: 91, topic_id: 10 } })),
    env.DB.prepare(`INSERT INTO resource_origins(resource_id,source,external_ref,captured_at)
      VALUES ('legacy-links','telegram',?,1)`).bind(`telegram:${chat}:92`),
    ...[[91, { id: -1002000000001, username: 'PublicOrigin' }], [92, { id: -1002000000002 }]].map(([id, source]) =>
      env.DB.prepare('INSERT INTO messages(chat_id,message_id,topic_id,metadata,created_at,updated_at) VALUES(?,?,10,?,1,2)')
        .bind(chat, id, json({ forward_origin: { type: 'channel', chat: source, message_id: id + 100 } }))),
  ]);
  await migration('0009_subjects_and_telegram_message_links.sql');
  legacy = { record: await store.resource('legacy'), settings: await env.DB.prepare('SELECT * FROM app_settings').first(),
    topic: await env.DB.prepare('SELECT thread_id FROM library_topics LIMIT 1').first('thread_id'), origins: await store.origins('legacy'),
    links: await store.origins('legacy-links'),
    raw: await env.DB.prepare("SELECT kind,metadata,pending_update FROM resources WHERE id='legacy'").first(), beforeKindMigration };
});
beforeEach(async (context) => {
  panelTestClient++;
  await env.DB.batch(['DELETE FROM messages', 'DELETE FROM telegram_topics', 'DELETE FROM resources', 'DELETE FROM bot_invites',
    'DELETE FROM bot_users', 'DELETE FROM library_topics', 'DELETE FROM library_subjects WHERE id>23',
    "INSERT INTO bot_users(telegram_id,role,created_at,updated_at) VALUES(701,'contributor',1,1)",
    "UPDATE app_settings SET overrides = '{}', revision = 1, updated_at = NULL, service_checks = '{}' WHERE id = 1"].map((sql) => env.DB.prepare(sql)));
  calls = [];
  sequence = 900;
  failure = null;
  env.AI_ALLOW_INTERNAL = undefined;
  context.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(new URL(url).hostname, 'ai.example');
    const body = JSON.parse(init.body);
    return aiReply(body.response_format ? '{}' : 'پاسخ آزمایشی');
  });
});
after(async () => { await platform?.dispose(); });

const aiReply = (content) => Response.json({ choices: [{ message: { content } }] });
function request(path, method = 'GET', token, data) {
  return new Request(address + path, { method, headers: {
    ...genericHeaders, ...(token ? { authorization: `Bearer ${token}` } : {}),
  }, ...(data === undefined ? {} : { body: json(data) }) });
}
const callWorker = (path, method, token, data) => worker.fetch(request(path, method, token, data), env);
const fixture = async (url, init) => {
  const method = new URL(url).pathname.split('/').at(-1);
  const args = JSON.parse(init.body);
  calls.push({ method, args });
  if (failure?.method === method) {
    const type = failure.type;
    failure = null;
    if (type === 'timeout') throw new Error('test timeout');
    return Response.json({ ok: false, error_code: 400 }, { status: 400 });
  }
  if (method === 'forwardMessages') return Response.json({ ok: true, result: args.message_ids.map(() => ({ message_id: sequence++ })) });
  return Response.json({ ok: true, result: { message_id: sequence++ } });
};
const telegram = () => new TelegramClient(env.TELEGRAM_BOT_TOKEN, fixture);
const wire = (message_id, message_thread_id = 10, text, other = {}) => ({
  message_id, message_thread_id, chat: { id: chat, type: 'supergroup', is_forum: true },
  date: now() - 10, from: member, ...(text === undefined ? {} : { text }), ...other,
});
function reply(id, parent, text = '@DevYar_bot #3D', other = {}) {
  const { reply_to_message: _, ...snapshot } = parent;
  return wire(id, parent.message_thread_id, text, { reply_to_message: snapshot, ...other });
}
async function update(data, secret = env.TELEGRAM_WEBHOOK_SECRET) {
  const req = new Request(address + '/telegram/webhook', { method: 'POST',
    headers: { ...genericHeaders, 'x-telegram-bot-api-secret-token': secret }, body: json({ update_id: 1, ...data }) });
  return webhook(req, env, store, fixture);
}
const message = (msg) => update({ message: msg });
const review = (resource, action = 'a', sender = admin, previewId = 899) => update({ callback_query: {
  id: 'test-callback', from: sender, message: wire(previewId, resource.metadata.telegram.topic_id),
  data: `d:${resource.id}:${resource.revision.toString(36)}:${action}`,
} });
async function submit(input, key, token = env.API_WRITE_TOKEN) {
  const req = request('/api/v1/resources', 'POST', token, input);
  req.headers.set('idempotency-key', key);
  return worker.fetch(req, env);
}
async function approve(id, revision = 1) {
  return callWorker(`/api/v1/admin/resources/${id}/review`, 'POST', env.API_ADMIN_TOKEN,
    { decision: 'approve', revision, library_only: true });
}

function panel(path, method = 'GET', data, cookie, origin = address, key) {
  const req = request(`/admin/api/${path}`, method, undefined, data);
  req.headers.set('cf-connecting-ip', `192.0.2.${panelTestClient}`);
  if (cookie) req.headers.set('cookie', cookie);
  if (origin) req.headers.set('origin', origin);
  if (key) req.headers.set('idempotency-key', key);
  return worker.fetch(req, env);
}
const panelLogin = () => panel('login', 'POST', { username: env.PANEL_USERNAME, password: env.PANEL_PASSWORD });
const privateWire = (id, from, text) => wire(id, undefined, text, { chat: { id: from.id, type: 'private' }, from });

test('D1 has the expected application tables and responds to health checks', async () => {
  const rows = await env.DB.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY name").all();
  assert.deepEqual(rows.results.map((row) => row.name), ['app_settings', 'bot_invites', 'bot_users', 'library_subjects',
    'library_topics', 'messages', 'resource_links', 'resource_origins', 'resources', 'telegram_topics']);
  assert.deepEqual(await (await callWorker('/health')).json(), { status: 'ok', database: 'd1' });
});

test('scheduled cleanup follows the panel interval and only removes old cached messages', async () => {
  const secondPerDay = 86400;
  const time = now();
  const tick = (daysLater) => worker.scheduled({ scheduledTime: (time + daysLater * secondPerDay) * 1000 }, env);
  const login = await panelLogin();
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const initial = await (await panel('settings', 'GET', undefined, cookie)).json();
  assert.equal(initial.values.MESSAGE_CLEANUP_INTERVAL_DAYS, '7');
  assert.equal(initial.values.MESSAGE_RETENTION_DAYS, '7');
  const invalid = await panel('settings', 'PUT', {
    revision: initial.revision, values: { MESSAGE_CLEANUP_INTERVAL_DAYS: '0' },
  }, cookie);
  assert.equal(invalid.status, 400);
  const saved = await panel('settings', 'PUT', {
    revision: initial.revision, values: { MESSAGE_CLEANUP_INTERVAL_DAYS: '3', MESSAGE_RETENTION_DAYS: '7' },
  }, cookie);
  assert.equal(saved.status, 200);

  await env.DB.batch([[11, 8], [12, 6], [13, 1]].map(([id, age]) => env.DB.prepare(`INSERT INTO messages
    (chat_id,message_id,text,created_at,updated_at) VALUES (?,?,'پیام موقت',?,?)`)
    .bind(chat, id, time - age * secondPerDay, time)));
  await env.DB.prepare(`INSERT INTO resources(id,title,content,status,source,source_ref,source_message_ids,created_at,updated_at)
    VALUES ('retained','منبع تأییدشده','متن ثبت‌شده','approved','telegram','retained:11','[11]',?,?)`)
    .bind(time - 8 * secondPerDay, time).run();

  await tick(0);
  assert.equal(await store.message(chat, 11), null);
  assert.ok(await store.message(chat, 12));
  await tick(2);
  assert.ok(await store.message(chat, 12));
  await tick(3);
  assert.equal(await store.message(chat, 12), null);
  assert.ok(await store.message(chat, 13));
  assert.deepEqual((await store.resource('retained')).source_message_ids, [11]);
  const status = await (await panel('status', 'GET', undefined, cookie)).json();
  assert.equal(status.service_checks.message_cleanup_at, time + 3 * secondPerDay);
});

test('migration preserves an old combined category, tags, pending edit and topic settings', () => {
  assert.equal(legacy.record.category, 'llm_coding');
  assert.equal(legacy.record.content, 'متن اصلی');
  assert.deepEqual(legacy.record.topics, ['Three.js']);
  assert.equal(legacy.record.pending_update.title, 'ویرایش');
  assert.equal(legacy.settings.revision, 9);
  assert.equal(JSON.parse(legacy.settings.overrides).TOPIC_MAPPING, '{"llm_coding":30}');
  assert.equal(legacy.topic, 30);
  assert.equal(legacy.record.links[0].type, 'demo');
  assert.equal(legacy.origins[0].channel, '@legacy');
  assert.equal(legacy.beforeKindMigration.kind, 'skill');
  assert.equal(legacy.raw.kind, 'skill');
  assert.deepEqual(JSON.parse(legacy.raw.metadata), { advertisement: true });
  assert.deepEqual(JSON.parse(legacy.raw.pending_update), { title: 'ویرایش', kind: 'prompt', metadata: { advertisement: true } });
  assert.deepEqual(legacy.links.map(({ message_url, original_message_url }) => [message_url, original_message_url]), [
    ['https://t.me/c/1234567890/10/91', 'https://t.me/PublicOrigin/191'],
    ['https://t.me/c/1234567890/10/92', 'https://t.me/c/2000000002/192'],
  ]);
  assert.equal(legacy.origins[0].original_message_url, null);
});

test('extracts links, hashtags, captions, Persian and English aliases without AI', () => {
  const content = 'ابزار ساخت محیط سه‌بعدی با React.js #پایتون\nدمو: everyicon.dev\nhttps://github.com/demo/icons?utm_source=x';
  const value = extract([{ text: content, metadata: { entities: [{ type: 'text_link', url: 'https://pypi.org/project/example/', offset: 0, length: 4 }] } }], content, []);
  assert.deepEqual(value.links.map((link) => link.type), ['package', 'demo', 'repository']);
  assert.deepEqual(new Set(value.topics), new Set(['python', 'react', '3d']));
  assert.equal(value.content, content);
  assert.equal(extract([{ text: 'پرامپت: متن آزمایشی', metadata: {} }], 'پرامپت: متن آزمایشی', []).kind, 'prompt');
  assert.equal(extract([{ text: 'ایده: یک ابزار بسازیم', metadata: {} }], 'ایده: یک ابزار بسازیم', []).kind, 'idea');
  assert.deepEqual(topicsFromText('#ReactJS #سه_بعدی'), ['react', '3d']);
});

test('stores WeedsJS and ProcThreeTree demo links separately from their repositories', async () => {
  const examples = [
    ['WeedsJS', 'maxliebscher.github.io/WeedsJS', 'github.com/maxliebscher/weedsjs'],
    ['ProcThreeTree', 'samg-coder.github.io/ProcThreeTree', 'github.com/SamG-Coder/ProcThreeTree'],
  ];
  const cookie = (await panelLogin()).headers.get('set-cookie').split(';')[0];
  for (const [title, demo, repository] of examples) {
    const body = { title, content: `${title} برای تولید گیاهان سه‌بعدی\nتست آنلاین:\n\n${demo}\nسورس کد:\n${repository}` };
    const created = await panel('resources', 'POST', body, cookie, address, title);
    assert.equal(created.status, 201);
    const resource = await created.json();
    assert.deepEqual(resource.links.map(({ type }) => type), ['demo', 'repository']);
    const edited = await panel(`resources/${resource.id}`, 'PATCH', { revision: resource.revision,
      links: [{ url: `https://${demo}`, type: 'demo', label: 'تست آنلاین', is_primary: false },
        { url: `https://${repository}`, type: 'repository', is_primary: true }], extras: { output_formats: ['GLB'] },
    }, cookie);
    assert.equal(edited.status, 200);
    const { results } = await env.DB.prepare('SELECT role,label,is_primary FROM resource_links WHERE resource_id=? ORDER BY id')
      .bind(resource.id).all();
    assert.deepEqual(results, [{ role: 'demo', label: 'تست آنلاین', is_primary: 0 },
      { role: 'repository', label: null, is_primary: 1 }]);
    assert.deepEqual((await edited.json()).extras, { output_formats: ['GLB'] });
  }
});

test('the bot and the panel can attach distinct origins to one approved resource after confirmation', async () => {
  const posted = now() - 150;
  const firstText = 'ایوانا ابزاری سبک و چندپلتفرمی است.\nhttps://github.com/Iwanian/Iwana-VPN';
  const profile = (username) => ({ forward_origin: { type: 'channel', chat: { username }, message_id: 48, date: posted } });
  const capture = async (id, body, origin) => {
    const root = wire(id, 10, body, origin);
    await message(root);
    await message(reply(id + 1, root));
    return draftBy(id);
  };
  const existing = await capture(1101, firstText, profile('Linuxor'));
  await review(existing, 'b');
  await env.DB.prepare('UPDATE app_settings SET overrides=? WHERE id=1').bind(json({ APPROVAL_MODE: 'automatic' })).run();
  const incoming = await capture(1111, `${firstText}?utm_source=telegram`, profile('OtherSource'));
  assert.equal(incoming.status, 'pending');
  const preview = calls.find(({ method, args }) => method === 'sendMessage' && args.reply_parameters?.message_id === 1112);
  const choice = preview.args.reply_markup.inline_keyboard.flat().find(({ callback_data }) => callback_data.endsWith(':j0'));
  const marker = await env.DB.prepare("SELECT message_id FROM messages WHERE json_extract(metadata,'$.preview.id')=?")
    .bind(incoming.id).first('message_id');
  await update({ callback_query: { id: 'attach-source', from: member, message: wire(marker, 10), data: choice.callback_data } });
  assert.equal(await store.resource(incoming.id), null);
  assert.equal((await draftBy(1111)).id, existing.id);
  assert.equal((await draftBy(1101)).content, firstText);
  assert.deepEqual((await store.origins(existing.id)).map(({ channel, published_at }) => [channel, published_at]),
    [['@Linuxor', posted], ['@OtherSource', posted]]);
  assert.deepEqual((await store.origins(existing.id)).map(({ message_url, original_message_url }) => [message_url, original_message_url]), [
    ['https://t.me/c/1234567890/10/1101', 'https://t.me/Linuxor/48'],
    ['https://t.me/c/1234567890/10/1111', 'https://t.me/OtherSource/48'],
  ]);
  await message(reply(1113, wire(1111, 10, firstText)));
  assert.equal((await store.origins(existing.id)).length, 2);
  assert.equal(calls.some(({ method }) => method === 'forwardMessage'), false);

  await env.DB.prepare("UPDATE app_settings SET overrides='{}' WHERE id=1").run();
  const book = 'ترجمهٔ فارسی Clean Code در سی‌شارپ\nhttps://github.com/hheydarian/clean-code-in-csharp-persian';
  const saved = await capture(1121, book, profile('FirstReader'));
  await review(saved, 'b');
  const copy = await capture(1131, book, profile('SecondReader'));
  const cookie = (await panelLogin()).headers.get('set-cookie').split(';')[0];
  const details = await (await panel(`resources/${copy.id}`, 'GET', undefined, cookie)).json();
  assert.deepEqual(details.origin_candidates.map(({ id }) => id), [saved.id]);
  const stale = await panel(`resources/${copy.id}/attach-origin`, 'POST', { revision: copy.revision + 1, target_id: saved.id }, cookie);
  assert.equal(stale.status, 409);
  const attached = await panel(`resources/${copy.id}/attach-origin`, 'POST', { revision: copy.revision, target_id: saved.id }, cookie);
  assert.equal(attached.status, 200);
  const resource = await (await panel(`resources/${saved.id}`, 'GET', undefined, cookie)).json();
  assert.deepEqual(resource.origins.map(({ channel }) => channel), ['@FirstReader', '@SecondReader']);
  assert.ok(resource.origins.every(({ message_url }) => message_url.startsWith('https://t.me/c/')));
  assert.deepEqual(resource.origins.map(({ original_message_url }) => original_message_url), [
    'https://t.me/FirstReader/48', 'https://t.me/SecondReader/48',
  ]);
});

test('the development subjects appear in Telegram and the panel, and an unavailable source link stays empty', async () => {
  const cookie = (await panelLogin()).headers.get('set-cookie').split(';')[0];
  const session = await (await panel('session', 'GET', undefined, cookie)).json();
  const names = ['بک‌اند', 'فرانت‌اند', 'دیتابیس'];
  const subjects = session.taxonomy.subjects.filter(({ name }) => names.includes(name));
  assert.deepEqual(subjects.map(({ name }) => name), names);
  const source = wire(1161, 10, 'اتصال بکند به frontend با PostgreSQL', {
    forward_origin: { type: 'chat', sender_chat: { id: -1002000000000, username: 'GroupOrigin' } },
  });
  await message(source);
  await message(reply(1162, source, '@DevYar_bot'));
  const resource = await draftBy(1161);
  assert.ok(subjects.every(({ id }) => resource.metadata.subject_ids.includes(id)));
  await review(resource, 'su2');
  const options = calls.filter(({ method }) => method === 'editMessageText').at(-1).args.reply_markup.inline_keyboard.flat();
  assert.ok(names.every((name) => options.some(({ text }) => text === `✓ ${name}`)));
  const detail = await (await panel(`resources/${resource.id}`, 'GET', undefined, cookie)).json();
  assert.equal(detail.origins[0].message_url, 'https://t.me/c/1234567890/10/1161');
  assert.equal(detail.origins[0].original_message_url, null);
});

test('captures nested replies and branches, excludes adjacent topics, and deduplicates delivery', async () => {
  const root = wire(101, 10, 'React Three Fiber\nhttps://github.com/pmndrs/react-three-fiber');
  const child = reply(102, root, 'ThreeJS برای محیط سه‌بعدی');
  const otherBranch = reply(103, root, 'در داشبورد امتحان شد', { caption: 'تصویر' });
  const grandchild = reply(104, child, 'برای رندر مناسب است');
  for (const msg of [root, child, otherBranch, grandchild, wire(105, 10, 'گفتگوی مستقل'), wire(106, 20, 'رشتهٔ دیگر')]) await message(msg);
  assert.equal(calls.length, 0);
  const capture = reply(107, grandchild);
  await Promise.all([message(capture), message(capture)]);
  const pending = await draftBy(101);
  assert.ok(pending);
  assert.equal(pending.category, '3d_simulation');
  assert.equal(pending.metadata.telegram.context_complete, true);
  assert.deepEqual(pending.source_message_ids, [101, 102, 103, 104]);
  assert.equal(pending.content, root.text);
  assert.equal(calls.filter(({ method }) => method === 'sendMessage').length, 1);
  assert.equal((await callWorker(`/api/v1/resources/${pending.id}`, 'GET', env.API_READ_TOKEN)).status, 404);
  await review(pending, 'a', { id: 725, first_name: 'بدون مجوز' });
  assert.equal((await draftBy(101)).status, 'pending');
  await Promise.all([review(pending), review(pending)]);
  const published = await draftBy(101);
  assert.equal(published.status, 'approved');
  assert.equal(published.metadata.telegram.publication.status, 'published');
  const posts = calls.filter(({ method, args }) => method === 'forwardMessage' && args.message_thread_id === 20);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].args.message_id, 101);
  assert.equal(calls.filter(({ method, args }) => method === 'sendMessage' && args.message_thread_id === 20).length, 0);
  const forward = wire(published.metadata.telegram.publication.forwarded_ids[0], 20, 'بازنشر');
  await message(reply(forward.message_id + 4, forward, '@DevYar_bot'));
  assert.equal((await env.DB.prepare('SELECT count(*) AS n FROM resources').first()).n, 1);
  await message(reply(108, root, 'یادداشت پس از انتشار'));
  await message(reply(109, root));
  const next = await draftBy(101);
  assert.doesNotMatch(next.content, /پس از انتشار/);
  assert.equal(next.pending_update.content, root.text);
  assert.ok(next.pending_update.source_message_ids.includes(108));
  await review(next, 'r');
  assert.equal((await draftBy(101)).status, 'approved');
  assert.equal((await draftBy(101)).pending_update, null);
});

test('stores parent snapshots when missing, excludes topic creation and retains image captions', async () => {
  const forumCreated = wire(10, 10, undefined, { forum_topic_created: { name: 'Discussion' } });
  const photo = reply(141, forumCreated, undefined, {
    text: undefined, caption: 'نمونه تصویر', photo: [{ file_id: 'photo-fixture', file_unique_id: 'unique-fixture' }],
  });
  await message(reply(142, photo));
  const pending = await draftBy(141);
  assert.equal(pending.content, 'نمونه تصویر');
  assert.equal(pending.metadata.telegram.context_complete, false);
  assert.equal(pending.metadata.attachments[0].file_id, 'photo-fixture');
  assert.deepEqual(pending.source_message_ids, [141]);
  await message(photo);
  await message(reply(143, photo));
  assert.equal((await draftBy(141)).metadata.telegram.context_complete, true);
  await message(wire(144, 10, undefined, { document: { file_id: 'document-fixture', file_name: 'sample.txt' } }));
  await message(reply(145, wire(144, 10, undefined, { document: { file_id: 'document-fixture', file_name: 'sample.txt' } })));
  assert.equal((await draftBy(144)).metadata.attachments[0].file_name, 'sample.txt');
});

test('retries confirmed forward failures and does not retry ambiguity', async () => {
  const overrides = json({ PUBLISH_TAGS: 'true' });
  await env.DB.prepare('UPDATE app_settings SET overrides=?').bind(overrides).run();
  const root = wire(201, 10, 'React ThreeJS');
  await message(root);
  await message(reply(202, root));
  failure = { method: 'forwardMessage', type: 'rejected' };
  await review(await draftBy(201));
  const failed = await draftBy(201);
  assert.equal(failed.status, 'approved');
  assert.equal(failed.metadata.telegram.publication.status, 'failed');
  assert.equal(failed.metadata.telegram.publication.info_message_id, undefined);
  await store.publication(failed, { ...failed.metadata.telegram.publication, status: 'queued' });
  await publish(store, await draftBy(201), telegram(), settings({ ...env, PUBLISH_TAGS: 'true' }));
  assert.equal((await draftBy(201)).metadata.telegram.publication.status, 'published');
  assert.equal(calls.filter(({ method, args }) => method === 'sendMessage' && args.message_thread_id === 20).length, 0);
  assert.equal(calls.filter(({ method }) => method === 'forwardMessage').length, 2);
  const another = wire(203, 10, 'Second Three.js');
  await message(another);
  await message(reply(204, another));
  failure = { method: 'forwardMessage', type: 'timeout' };
  await review(await draftBy(203));
  const uncertain = await draftBy(203);
  assert.equal(uncertain.metadata.telegram.publication.status, 'uncertain');
  await publish(store, uncertain, telegram(), settings(env));
  assert.equal(calls.filter(({ method }) => method === 'forwardMessage').length, 3);
});

test('same-topic publication skips the forward and stale callbacks stay inactive', async () => {
  const root = wire(251, 20, 'پروژه ThreeJS');
  await message(root);
  await message(reply(252, root, '@DevYar_bot'));
  const pending = await draftBy(251);
  await review(pending, 'y4');
  await review(pending);
  assert.equal((await draftBy(251)).status, 'pending');
  await review(await draftBy(251));
  assert.equal((await draftBy(251)).metadata.telegram.publication.message_id, 251);
  assert.equal(calls.filter(({ method }) => method === 'forwardMessage').length, 0);
});

test('Telegram edits the same preview for categories, one resource kind, tags and approval', async () => {
  const root = wire(271, 10, 'این MCP در Excalidraw نقاشی می‌کند، با صدای مداد.');
  await message(root);
  await message(reply(272, root, '@DevYar_bot'));
  let resource = await draftBy(271);
  assert.equal(resource.kind, 'skill');
  assert.equal(resource.category, 'coding_software');
  assert.deepEqual(resource.metadata.secondary_categories, ['image_design']);
  assert.deepEqual(resource.topics, ['mcp']);
  await review(resource, 'c');
  await review(resource, 'c2');
  resource = await draftBy(271);
  assert.deepEqual(resource.metadata.secondary_categories, ['image_design', 'video_audio']);
  await review(resource, 'p3');
  resource = await draftBy(271);
  assert.equal(resource.category, 'image_design');
  assert.deepEqual(resource.metadata.secondary_categories, ['coding_software', 'video_audio']);
  await review(resource, 'k');
  const kindButtons = calls.filter(({ method }) => method === 'editMessageText').at(-1).args.reply_markup.inline_keyboard.flat();
  assert.equal(kindButtons.length, 10);
  assert.deepEqual(kindButtons.filter(({ text }) => text.startsWith('✓')).map(({ text }) => text), ['✓ افزونهٔ دستیار']);
  await review(resource, 'k1'); // A button from the old multiselect menu can only refresh it.
  resource = await draftBy(271);
  assert.equal(resource.kind, 'skill');
  await review(resource, 'y0');
  resource = await draftBy(271);
  assert.equal(resource.kind, 'tool');
  await review(resource, 'y1');
  resource = await draftBy(271);
  assert.equal(resource.kind, 'library');
  assert.equal(resource.metadata.additional_kinds, undefined);
  assert.equal(resource.metadata.kind_selected, true);
  await review(resource, 't');
  const edits = () => calls.filter(({ method }) => method === 'editMessageText');
  const original = wire(899, 10, edits().at(-1).args.text, {
    from: { id: 888, is_bot: true, username: 'DevYar_bot', first_name: 'DevYar' },
  });
  await message(wire(915, 10, '/tags Excalidraw، رسم دیاگرام, MCP', { from: admin, reply_to_message: original }));
  resource = await draftBy(271);
  assert.deepEqual(resource.topics, ['Excalidraw', 'رسم دیاگرام', 'MCP']);
  await review(resource, 'b');
  assert.equal((await draftBy(271)).status, 'approved');
  assert.equal(calls.filter(({ method }) => method === 'sendMessage').length, 1);
  assert.ok(edits().length >= 7);
  assert.ok(edits().every(({ args }) => args.message_id === 899));
  assert.deepEqual(edits().at(-1).args.reply_markup.inline_keyboard, []);
  const search = await callWorker('/api/v1/search?category=coding_software&topics=excalidraw', 'GET', env.API_READ_TOKEN);
  assert.deepEqual((await search.json()).items[0].categories, ['image_design', 'coding_software', 'video_audio']);
});

test('AI proposes one of the nine kinds in Telegram and the panel, and a manual override survives reanalysis', async (context) => {
  let requests = 0;
  const provider = context.mock.method(globalThis, 'fetch', async (_url, init) => {
    requests++;
    const body = JSON.parse(init.body);
    assert.match(body.messages[0].content, /exactly one kind from tool, library, skill, model, prompt, tutorial, news, project, idea/);
    const input = JSON.parse(body.messages[1].content);
    assert.equal(input.hints.kind, requests === 3 ? 'prompt' : 'skill');
    return aiReply(json({ kind: 'tutorial', summary: 'این نوشته روش ساخت یک افزونه برای دستیار کدنویسی را توضیح می‌دهد.' }));
  });
  const content = 'Codex Skill\nاین نوشته روش ساخت افزونه برای کدکس را مرحله‌به‌مرحله توضیح می‌دهد.';
  const root = wire(961, 10, content);
  await message(root);
  await message(reply(962, root, '@DevYar_bot'));
  const suggested = await draftBy(961);
  assert.equal(suggested.kind, 'tutorial');
  const preview = calls.find(({ method }) => method === 'sendMessage');
  assert.match(preview.args.text, /^نوع مطلب: آموزش یا مرجع$/mu);
  const previewId = await env.DB.prepare("SELECT message_id FROM messages WHERE json_extract(metadata,'$.preview.id')=?")
    .bind(suggested.id).first('message_id');
  await review(suggested, 'y0', member, previewId);
  const editedPreview = calls.find(({ method }) => method === 'editMessageText');
  assert.equal(editedPreview.args.message_id, previewId);
  assert.match(editedPreview.args.text, /^نوع مطلب: ابزار یا برنامه$/mu);
  assert.equal(calls.filter(({ method }) => method === 'sendMessage').length, 1);

  const cookie = (await panelLogin()).headers.get('set-cookie').split(';')[0];
  const session = await (await panel('session', 'GET', undefined, cookie)).json();
  assert.deepEqual(session.kinds, ['tool', 'library', 'skill', 'model', 'prompt', 'tutorial', 'news', 'project', 'idea']);
  assert.equal(session.kindLabels.prompt, 'پرامپت یا قالب آماده');
  const created = await panel('resources', 'POST', { content, visibility: 'shared' }, cookie, address, 'ai-single-kind');
  assert.equal(created.status, 201);
  let resource = await created.json();
  assert.equal(resource.kind, 'tutorial');
  assert.equal((await panel(`resources/${resource.id}`, 'PATCH', { revision: resource.revision, kinds: ['prompt', 'model'] }, cookie)).status, 400);
  const edited = await panel(`resources/${resource.id}`, 'PATCH', { revision: resource.revision, kind: 'prompt' }, cookie);
  assert.equal(edited.status, 200);
  resource = await edited.json();
  const refreshed = await panel(`resources/${resource.id}/analyze`, 'POST', { revision: resource.revision }, cookie);
  assert.equal(refreshed.status, 200);
  assert.equal((await refreshed.json()).kind, 'prompt');
  assert.equal(provider.mock.callCount(), 3);
});

test('changing a resource kind preserves the advertising publication rule', async () => {
  const root = wire(963, 10, 'آگهی: ابزار MCP برای ساخت دیاگرام');
  await message(root);
  await message(reply(964, root, '@DevYar_bot'));
  let resource = await draftBy(963);
  assert.equal(resource.metadata.advertisement, true);
  await review(resource, 'y0');
  resource = await draftBy(963);
  assert.equal(resource.kind, 'tool');
  await review(resource, 'a');
  assert.equal((await draftBy(963)).metadata.telegram.publication.error, 'ads_disabled');
  assert.ok(calls.every(({ method }) => method !== 'forwardMessage'));
});

test('Telegram shows related top-level topics and appends tags from a reply to the same preview', async () => {
  const cookie = (await panelLogin()).headers.get('set-cookie').split(';')[0];
  const addTopic = async (name, thread_id) => (await panel('taxonomy/topics', 'POST', {
    name, chat_id: chat, thread_id,
  }, cookie)).json();
  const primary = await addTopic('3D & Simulation', 16);
  const design = await addTopic('Image & Design', 12);
  const coding = await addTopic('LLM & Coding', 36);
  const root = wire(281, 10, 'دنیای سه‌بعدی با لایه‌های دوبعدی #Dithering');
  await message(root);
  await message(reply(282, root, '@DevYar_bot'));
  const edits = () => calls.filter(({ method }) => method === 'editMessageText');
  const current = () => draftBy(281);
  await review(await current(), `m${primary.id}`, member);
  await review(await current(), 'ts', member);
  const displayed = edits().at(-1).args;
  const keys = displayed.reply_markup.inline_keyboard.flat().map(({ text }) => text);
  assert.ok(keys.some((text) => text.includes('Image & Design')));
  assert.ok(keys.some((text) => text.includes('LLM & Coding')));
  assert.ok(keys.every((text) => !text.includes('3D & Simulation')));
  await review(await current(), `s${design.id}`, member);
  assert.deepEqual((await current()).metadata.secondary_topic_ids, [design.id]);
  const edited = await panel(`resources/${(await current()).id}`, 'PATCH', {
    revision: (await current()).revision, secondary_topic_ids: [design.id, coding.id],
  }, cookie);
  assert.equal(edited.status, 200);

  await review(await current(), 't', member);
  assert.match(edits().at(-1).args.text, /Reply.*تگ‌های تازه/u);
  const previewMessage = wire(899, 10, edits().at(-1).args.text, {
    from: { id: 888, is_bot: true, username: 'DevYar_bot', first_name: 'DevYar' },
  });
  const before = (await current()).topics;
  await message(reply(283, previewMessage, 'تگ کاربر دیگر', { from: admin }));
  assert.deepEqual((await current()).topics, before);
  await message(reply(284, previewMessage, 'WebGL، Depth Buffer, dithering'));
  assert.deepEqual((await current()).topics, [...before, 'WebGL', 'Depth Buffer']);
  assert.equal(edits().at(-1).args.message_id, 899);
  assert.ok(edits().at(-1).args.reply_markup.inline_keyboard.flat().some(({ text }) => text === 'تگ‌ها'));
  assert.equal(calls.filter(({ method }) => method === 'sendMessage').length, 1);
  await review(await current(), 'a', member);
  const published = await current();
  assert.deepEqual(published.metadata.secondary_topic_ids, [design.id, coding.id]);
  assert.deepEqual(calls.filter(({ method }) => method === 'forwardMessage').map(({ args }) => args.message_thread_id), [16]);
});

test('expires temporary messages and keeps approved internal content out of the shared API', async () => {
  const root = wire(301, 9, 'محتوای محرمانهٔ تیم');
  await message(root);
  await message(reply(302, root));
  assert.equal(await draftBy(301), null);
  env.AI_ALLOW_INTERNAL = 'true';
  await message(reply(304, root));
  const pending = await draftBy(301);
  await review(pending, 'b');
  await worker.scheduled({ scheduledTime: (now() + settings(env).retention + 1) * 1000 }, env);
  assert.equal(await store.message(chat, 301), null);
  const item = await draftBy(301);
  assert.equal(item.content, root.text);
  assert.equal(item.visibility, 'internal');
  assert.equal(item.metadata.telegram.publication.status, 'skipped');
  assert.equal((await callWorker(`/api/v1/resources/${item.id}`, 'GET', env.API_READ_TOKEN)).status, 404);
  assert.ok(!(await message(wire(303, 88, 'unlisted'))).bodyUsed);
  assert.equal((await store.message(chat, 303)).topic_id, 88);
  assert.equal((await update({ message: root }, 'incorrect-secret')).status, 401);
});

test('AI is optional, respects internal scope and falls back on timeout or invalid output', async () => {
  const content = 'استفاده از React در ساخت ابزار تیم';
  const draft = { ...extract([{ text: content, metadata: {} }], content, []), metadata: {}, source_message_ids: [] };
  const enabled = { ...env, AI_ENABLED: 'true' };
  let requests = 0;
  const mock = { suggest: async () => { requests++; return { title: 'React', summary: 'ساخت ابزار تیم', category: 'llm_coding', topics: ['React', 'imaginary'] }; } };
  assert.equal(await enrich(draft, { ...env, AI_ENABLED: 'false' }, false, mock), draft);
  assert.equal(await enrich(draft, enabled, true, mock), draft);
  assert.equal(await enrich(draft, { ...enabled, AI_API_KEY: undefined }, false), draft);
  assert.equal(requests, 0);
  assert.equal((await enrich(draft, enabled, false, mock)).summary, 'ساخت ابزار تیم');
  assert.equal((await enrich(draft, enabled, false, mock)).content, content);
  assert.equal(await enrich(draft, enabled, false, { suggest: async () => { throw new Error('timeout'); } }), draft);
  assert.equal(await enrich(draft, enabled, false, { suggest: async () => ({ kind: 'invalid' }) }), draft);
});

test('outbound Telegram and AI requests keep the Worker fetch receiver', async (testContext) => {
  testContext.mock.method(globalThis, 'fetch', async function (url, init) {
    assert.equal(this, globalThis);
    if (new URL(url).hostname === 'api.telegram.org') return fixture(url, init);
    return Response.json({ choices: [{ message: { content: json({ summary: 'ابزار تیم' }) } }] });
  });
  const client = new TelegramClient(env.TELEGRAM_BOT_TOKEN);
  const sent = await client.send(chat, 1, 'پیش‌نمایش');
  assert.equal(sent.message_id, 900);
  const content = 'ابزار تیم';
  const draft = { ...extract([{ text: content, metadata: {} }], content, []), metadata: {}, source_message_ids: [] };
  const enhanced = await enrich(draft, { ...env, AI_ENABLED: 'true', AI_BASE_URL: 'https://ai.example/v1',
    AI_API_KEY: 'test-key', AI_MODEL: 'test-model' }, false);
  assert.equal(enhanced.summary, content);
});

test('Telegram health check authenticates requests and reports safe configuration errors', async (testContext) => {
  const outbound = testContext.mock.method(globalThis, 'fetch', async () =>
    Response.json({ ok: true, result: { username: 'DevYar_bot' } }));
  const probe = request('/health/telegram');
  assert.equal((await worker.fetch(probe, env)).status, 401);
  assert.equal(outbound.mock.callCount(), 0);
  probe.headers.set('x-telegram-bot-api-secret-token', env.TELEGRAM_WEBHOOK_SECRET);
  assert.deepEqual(await (await worker.fetch(probe, env)).json(), { status: 'ok', telegram: 'reachable' });
  const invalid = await worker.fetch(probe, { ...env, TELEGRAM_BOT_TOKEN: 'TELEGRAM_BOT_TOKEN=bad' });
  assert.equal(invalid.status, 503);
  assert.deepEqual(await invalid.json(), { error: 'telegram_token_format' });
  assert.equal(outbound.mock.callCount(), 1);
});

test('panel login protects CRUD, monitoring and settings, and a saved topic routes an approved source', async (context) => {
  const sessionRequest = panel;
  assert.equal((await sessionRequest('resources', 'GET')).status, 401);
  assert.equal((await sessionRequest('login', 'POST', { username: 'devyar-admin', password: 'wrong' })).status, 401);
  const login = await panelLogin();
  assert.equal(login.status, 200);
  const header = login.headers.get('set-cookie');
  assert.match(header, /Secure; HttpOnly; SameSite=Strict/);
  const cookie = header.split(';')[0];
  const before = await (await sessionRequest('settings', 'GET', undefined, cookie)).json();
  assert.equal(before.values.AI_API_KEY, undefined);
  context.mock.method(globalThis, 'fetch', async (url) => new URL(url).hostname === 'ai.example' ? aiReply('{}') : Response.json({
    ok: true, result: { url: address + '/telegram/webhook', pending_update_count: 2 },
  }));
  assert.equal((await (await panel('probe', 'POST', { service: 'telegram' }, cookie)).json()).matches, true);
  const monitoring = await (await panel('status', 'GET', undefined, cookie)).json();
  assert.equal(monitoring.service_checks.telegram.matches, true);
  assert.equal(monitoring.service_checks.telegram.pending, 2);
  assert.equal(monitoring.authorized_users, 2);
  const mutation = { revision: before.revision, values: { TOPIC_MAPPING: '{"image_design":40}', MESSAGE_RETENTION_DAYS: '45' } };
  assert.equal((await sessionRequest('settings', 'PUT', mutation, cookie, 'https://another.example')).status, 403);
  assert.equal((await sessionRequest('settings', 'PUT', mutation, cookie)).status, 200);
  assert.equal((await sessionRequest('settings', 'PUT', mutation, cookie)).status, 409);

  const root = wire(411, 10, 'ابزار طراحی تصویر\nمتن کامل که در پیام انتشار تکرار نمی‌شود');
  await message(root);
  await message(reply(412, root, '@DevYar_bot'));
  let resource = await draftBy(411);
  assert.equal(resource.status, 'pending');
  assert.match(calls[0].args.text, /تاپیک اصلی: .*Image & Design/);
  assert.doesNotMatch(calls[0].args.text, /متن کامل که در پیام انتشار تکرار نمی‌شود/);
  assert.ok(calls.every(({ args }) => args.message_thread_id !== 40));
  await review(resource, 'a');
  resource = await draftBy(411);
  assert.equal(resource.status, 'approved');
  assert.equal(resource.metadata.telegram.publication.target_topic_id, 40);
  const post = calls.find(({ method, args }) => method === 'forwardMessage' && args.message_thread_id === 40);
  assert.equal(post.args.message_id, 411);
  assert.equal(post.args.from_chat_id, chat);
  assert.equal(post.args.text, undefined);
  const info = await (await sessionRequest(`resources/${resource.id}`, 'GET', undefined, cookie)).json();
  assert.equal(info.telegram_links.length, 1);
  const updated = await (await sessionRequest(`resources/${resource.id}`, 'PATCH',
    { revision: info.revision, title: 'عنوان اصلاح‌شده' }, cookie)).json();
  assert.equal(updated.status, 'approved');
  assert.equal(updated.pending_update, null);
  assert.equal(updated.title, 'عنوان اصلاح‌شده');
  assert.deepEqual(updated.metadata.telegram.publication, info.metadata.telegram.publication);
  const created = await sessionRequest('resources', 'POST', { content: 'Panel source', visibility: 'shared' }, cookie, address, 'panel-test');
  assert.equal(created.status, 201);
  const manual = await created.json();
  const editResponse = await sessionRequest(`resources/${manual.id}`, 'PATCH', { revision: 1, topics: ['پنل', 'test'] }, cookie);
  assert.deepEqual((await editResponse.json()).topics, ['پنل', 'test']);
  const deleted = await sessionRequest(`resources/${manual.id}`, 'DELETE', { revision: 2, confirmation: manual.id }, cookie);
  assert.equal(deleted.status, 200);
  assert.equal(await store.resource(manual.id), null);
});

test('REST supports independent write, admin and read access, search filters, and exports', async () => {
  const data = { content: 'كتابخانهٔ Three.js و React\nhttps://github.com/demo/project', visibility: 'shared',
    kind: 'library', category: '3d_simulation', summary: 'رندر سه‌بعدی' };
  assert.equal((await submit(data, 'rest-1', env.API_READ_TOKEN)).status, 401);
  const created = await submit(data, 'rest-1');
  assert.equal(created.status, 201);
  const { id } = await created.json();
  assert.equal((await submit(data, 'rest-1')).status, 200);
  assert.equal((await submit({ ...data, content: 'other' }, 'rest-1')).status, 409);
  assert.equal((await callWorker('/api/v1/search', 'GET')).status, 401);
  assert.equal((await callWorker('/api/v1/admin/pending', 'GET', env.API_READ_TOKEN)).status, 401);
  assert.equal((await approve(id)).status, 200);
  assert.equal((await approve(id)).status, 409);
  for (const query of ['کتابخانه', 'threejs', 'رندر سه بعدی', 'react']) {
    const search = await callWorker('/api/v1/search?' + new URLSearchParams({
      query, category: '3d_simulation', kind: 'library', topics: 'three.js', has_repository: 'true', limit: '1',
    }), 'GET', env.API_READ_TOKEN);
    assert.equal(search.status, 200);
    assert.equal((await search.json()).items[0]?.id, id, query);
  }
  for (const format of ['json', 'csv', 'markdown']) {
    const exported = await callWorker(`/api/v1/export?format=${format}`, 'GET', env.API_READ_TOKEN);
    assert.equal(exported.status, 200);
    assert.match(await exported.text(), /Three\.js/);
  }
});

test('one-use private invite grants capture, switches through the panel, and can be revoked', async () => {
  const guest = { id: 702, username: 'contributor_test', first_name: 'آزمایشی' };
  const second = { id: 703, first_name: 'دوم' };
  const root = wire(501, 10, 'ابزار طراحی تصویر');
  await message(root);
  await message(reply(502, root, '@DevYar_bot', { from: guest }));
  assert.equal(await draftBy(501), null);
  assert.equal((await panel('invites', 'POST', { hours: 2, uses: 1 })).status, 401);
  const cookie = (await panelLogin()).headers.get('set-cookie').split(';')[0];
  const inviteResult = await panel('invites', 'POST', { hours: 2, uses: 1 }, cookie);
  assert.equal(inviteResult.status, 201);
  const invite = await inviteResult.json();
  for (const [index, user] of [guest, second].entries()) {
    const start = privateWire(1, user, '/start');
    await message(start);
    await update({ callback_query: { id: 'invite-' + index, data: 'invite-activate', message: start, from: user } });
  }
  await message(wire(503, 10, invite.code, { from: guest }));
  assert.equal(await botRole(env.DB, settings(env), guest.id), 'guest');
  await Promise.all([message(privateWire(2, guest, invite.code)), message(privateWire(2, second, invite.code))]);
  const authorized = [];
  for (const user of [guest, second]) {
    if (await botRole(env.DB, settings(env), user.id) === 'contributor') authorized.push(user);
  }
  assert.equal(authorized.length, 1);
  const [contributor] = authorized;
  const invites = await (await panel('invites', 'GET', undefined, cookie)).json();
  assert.equal(invites.items[0].remaining, 0);
  assert.equal(JSON.stringify(invites).includes(invite.code), false);
  await message(reply(504, root, '@DevYar_bot', { from: contributor }));
  assert.equal((await draftBy(501)).status, 'pending');
  await review(await draftBy(501), 'b', contributor.id === guest.id ? second : guest);
  assert.equal((await draftBy(501)).status, 'pending');
  const manual = wire(507, 10, 'منبع دوم آزمایشی');
  await message(manual);
  await message(reply(508, manual, '@DevYar_bot', { from: contributor }));
  await review(await draftBy(507), 'b', contributor);
  assert.equal((await draftBy(507)).reviewed_by, String(contributor.id));

  const { revision } = await (await panel('settings', 'GET', undefined, cookie)).json();
  const destinationChat = -1001234567891;
  assert.equal((await panel('settings', 'PUT', { revision, values: { APPROVAL_MODE: 'automatic', CAPTURE_NOTICE: 'reaction',
    TOPIC_MAPPING: json({ image_design: { chat_id: destinationChat, thread_id: 45, enabled: true } }),
  } }, cookie)).status, 200);
  await message(reply(505, root, 'اطلاعات بیشتر دربارهٔ طراحی تصویر'));
  await message(reply(506, root, '@DevYar_bot', { from: contributor }));
  assert.equal((await draftBy(501)).status, 'pending');

  const album = wire(511, 10, undefined, { caption: 'ابزار طراحی تصویر', media_group_id: 'album-1',
    photo: [{ file_id: 'mock-photo', file_unique_id: 'mock-photo' }] });
  await message(album);
  await message(wire(512, 10, undefined, { media_group_id: 'album-1',
    video: { file_id: 'mock-video', file_unique_id: 'mock-video' } }));
  const mention = reply(513, album, '@DevYar_bot', { from: contributor });
  await Promise.all([message(mention), message(mention)]);
  const captured = await draftBy(511);
  assert.equal(captured.status, 'approved');
  assert.equal(captured.metadata.telegram.publication.status, 'published');
  assert.deepEqual(captured.source_message_ids, [511, 512]);
  const deliveries = calls.filter((entry) => entry.method === 'forwardMessages');
  assert.equal(deliveries.length, 1);
  assert.deepEqual(deliveries[0].args, {
    chat_id: destinationChat, from_chat_id: chat, message_thread_id: 45, disable_notification: false, message_ids: [511, 512],
  });
  assert.ok(calls.some((entry) => entry.method === 'setMessageReaction'), calls.map((entry) => entry.method).join(', '));
  assert.equal(calls.some((entry) => entry.method === 'sendMessage' && entry.args.chat_id === destinationChat), false);
  const userPath = 'users/' + contributor.id;
  const users = await (await panel('users', 'GET', undefined, cookie)).json();
  assert.equal(users.items.find((item) => item.telegram_id === contributor.id).role, 'contributor');
  assert.equal((await panel(userPath, 'PATCH', { role: 'contributor', active: false }, cookie)).status, 200);
  const denied = wire(521, 10, 'پیام پس از لغو دسترسی');
  await message(denied);
  await message(reply(522, denied, '@DevYar_bot', { from: contributor }));
  assert.equal(await draftBy(521), null);
});

test('Telegram saves a resource only after a successful AI response', async (context) => {
  const previous = env.AI_API_KEY;
  env.AI_API_KEY = 'test-key';
  try {
    await env.DB.prepare('UPDATE app_settings SET overrides=? WHERE id=1').bind(json({
      APPROVAL_MODE: 'automatic', AI_ENABLED: 'true', AI_BASE_URL: 'https://ai.example/v1', AI_MODEL: 'test',
    })).run();
    const root = wire(601, 10, 'Excalidraw MCP ابزاری برای رسم دیاگرام معماری نرم‌افزار است. https://excalidraw.com');
    let recover = false;
    const provider = context.mock.method(globalThis, 'fetch', async (_url, init) => {
      assert.equal(await draftBy(601), null);
      assert.match(JSON.parse(init.body).messages[0].content, /Persian/);
      if (!recover) return new Response('', { status: 503 });
      return Response.json({ choices: [{ message: { content: json({
        title: 'رسم دیاگرام معماری با Excalidraw MCP', summary: 'این ابزار برای رسم دیاگرام معماری نرم‌افزار کاربرد دارد.',
        kind: 'skill', category: 'coding_software', secondary_categories: ['image_design'],
        topics: ['Excalidraw', 'MCP', 'رسم دیاگرام', 'خفن'],
      }) } }] });
    });
    await message(root);
    await message(reply(602, root, '@DevYar_bot'));
    assert.equal(await draftBy(601), null);
    assert.equal(calls.at(-1).args.text, 'هوش مصنوعی متصل نیست.');
    assert.deepEqual(await store.processingJobs(now(), 4), []);
    recover = true;
    await message(reply(603, root, '@DevYar_bot'));
    const approved = await draftBy(601);
    assert.equal(provider.mock.callCount(), 2);
    assert.equal(approved.status, 'approved');
    assert.equal(approved.title, 'رسم دیاگرام معماری با Excalidraw MCP');
    assert.match(approved.summary, /معماری نرم‌افزار/);
    assert.equal(approved.kind, 'skill');
    assert.equal(approved.category, 'coding_software');
    assert.deepEqual(approved.metadata.secondary_categories, ['image_design']);
    assert.ok(approved.topics.includes('رسم دیاگرام'));
    assert.ok(!approved.topics.includes('خفن'));
    assert.equal(approved.metadata.telegram.publication.error, 'destination_missing');
  } finally { env.AI_API_KEY = previous; }
});

test('standalone mentions answer in their own topic without saving a resource or the question text', async (context) => {
  let available = true;
  const provider = context.mock.method(globalThis, 'fetch', async (_url, init) => {
    const input = JSON.parse(init.body);
    assert.equal(input.messages[1].content, 'جاوااسکریپت چیه؟');
    assert.equal(input.response_format, undefined);
    if (!available) return new Response('', { status: 503 });
    return aiReply('جاوااسکریپت یک زبان برنامه‌نویسی است.');
  });
  const question = wire(614, 27, '@DevYar_bot جاوااسکریپت چیه؟');
  await Promise.all([message(question), message(question)]);
  assert.equal(provider.mock.callCount(), 1);
  assert.equal(calls.at(-1).args.message_thread_id, 27);
  assert.equal(calls.at(-1).args.reply_parameters.message_id, 614);
  assert.match(calls.at(-1).args.text, /برنامه‌نویسی/);
  assert.equal((await store.message(chat, 614)).text, '');
  available = false;
  await message({ ...question, message_id: 615 });
  assert.equal(calls.at(-1).args.text, 'هوش مصنوعی متصل نیست.');
  assert.equal(await env.DB.prepare('SELECT count(*) FROM resources').first('count(*)'), 0);
});

test('panel filters approved resources and merges tag aliases after confirming the count', async () => {
  const cookie = (await panelLogin()).headers.get('set-cookie').split(';')[0];
  const { id } = await (await submit({ content: 'نمونهٔ طراحی و برنامه‌نویسی', visibility: 'shared',
    kind: 'library', categories: ['coding_software','image_design'], topics: ['Three.js', 'WebGPU'] }, 'tag-merge')).json();
  await approve(id);
  const params = new URLSearchParams({ q: 'طراحی', category: 'coding_software', related: 'image_design',
    status: 'approved', kind: 'library', tag: 'threejs', from: '2000-01-01' });
  const list = await (await panel('resources?' + params, 'GET', undefined, cookie)).json();
  assert.deepEqual(list.items.map((row) => row.id), [id]);
  const merge = { from: 'threejs', to: 'WebGPU' };
  assert.deepEqual(await (await panel('tags/merge', 'POST', merge, cookie)).json(), { affected: 1 });
  assert.equal((await panel('tags/merge', 'POST', { ...merge, apply: true, expected: 0 }, cookie)).status, 409);
  assert.equal((await panel('tags/merge', 'POST', { ...merge, apply: true, expected: 1 }, cookie)).status, 200);
  assert.deepEqual((await store.resource(id)).topics, ['WebGPU']);
  const search = await (await callWorker('/api/v1/search?category=image_design&category_scope=related&topics=webgpu&kind=library',
    'GET', env.API_READ_TOKEN)).json();
  assert.deepEqual(search.items.map((row) => row.id), [id]);
  assert.equal(search.items[0].kind, 'library');
  assert.deepEqual(search.items[0].kinds, ['library']);
});

test('all topics are active by default, panel can restrict them, and a member forwards from General to one primary destination', async () => {
  const cookie = (await panelLogin()).headers.get('set-cookie').split(';')[0];
  await message(wire(635, 635, undefined, { forum_topic_created: { name: 'طراحی و تصویر' } }));
  const sample = wire(637, 635, 'محتوای تاپیک تازه');
  await message(sample);
  await message(reply(638, sample, '@DevYar_bot'));
  assert.equal((await draftBy(637)).status, 'pending');

  const root = wire(641, 1, 'ابزار طراحی تصویر و MCP');
  await message(root);
  await message(reply(642, root, '@DevYar_bot #تصویر'));
  const draft = await draftBy(641);
  assert.equal(draft.category, 'image_design');
  assert.deepEqual(draft.metadata.secondary_categories, ['coding_software']);
  await review(draft, 'a', member);
  assert.match(calls.at(-1).args.text, /Image & Design.*تنظیمات تاپیک‌ها/);
  assert.equal((await draftBy(641)).status, 'pending');

  const config = await (await panel('settings', 'GET', undefined, cookie)).json();
  assert.ok(config.known_topics.some(({ topic_id, name }) => topic_id === 635 && name === 'طراحی و تصویر'));
  assert.equal(config.values.TOPIC_SCOPE, 'all');
  const result = await panel('settings', 'PUT', { revision: config.revision, values: { TOPIC_SCOPE: 'selected',
    DISCUSSION_TOPIC_IDS: '1', TOPIC_MAPPING: json({ image_design: { thread_id: 635, chat_id: chat }, coding_software: 30 }),
  } }, cookie);
  assert.equal(result.status, 200);
  const inactive = wire(643, 635, 'پیام تازه در تاپیک غیرفعال');
  await message(inactive);
  await message(reply(644, inactive, '@DevYar_bot'));
  assert.equal(await store.message(chat, 643), null);
  await message(wire(646, 646, undefined, { forum_topic_created: { name: 'خارج از محدودهٔ فعال' } }));
  const settingsAfter = await (await panel('settings', 'GET', undefined, cookie)).json();
  assert.ok(settingsAfter.known_topics.some(({ topic_id, name }) => topic_id === 646 && name === 'خارج از محدودهٔ فعال'));
  await message(wire(645, 635, '/topic@DevYar_bot'));
  assert.match(calls.at(-1).args.text, /شناسه تاپیک: 635/);
  await review(draft, 'a', member);
  const approved = await draftBy(641);
  assert.equal(approved.status, 'approved');
  assert.equal(approved.reviewed_by, String(member.id));
  assert.equal(approved.metadata.telegram.publication.status, 'published');
  assert.deepEqual(calls.filter(({ method }) => method === 'forwardMessage').map(({ args }) =>
    [args.from_chat_id, args.message_id, args.message_thread_id]), [[chat, 641, 635]]);
});

test('managed topics, curated subjects and tags are independent and only the channel post is forwarded', async (context) => {
  const cookie = (await panelLogin()).headers.get('set-cookie').split(';')[0];
  const create = await panel('taxonomy/topics', 'POST', { name: 'استودیو', chat_id: chat, thread_id: 35 }, cookie);
  assert.equal(create.status, 201);
  const primary = await create.json();
  await message(wire(700, 1, `/topicadd رندر | ${primary.id} | 37`, { from: member }));
  const child = await env.DB.prepare('SELECT * FROM library_topics WHERE name=?').bind('رندر').first();
  assert.equal(child.parent_id, primary.id);
  await message(wire(701, 1, '/subjectadd جلوه‌های بصری', { from: member }));
  const subject = await env.DB.prepare("SELECT * FROM library_subjects WHERE name='جلوه‌های بصری'").first();
  await message(wire(702, 1, '/subjectadd دستهٔ مهمان', { from: { id: 725, first_name: 'بدون مجوز' } }));
  assert.equal(await env.DB.prepare('SELECT count(*) AS count FROM library_subjects WHERE id>23').first('count'), 1);
  assert.equal((await panel(`taxonomy/topics/${primary.id}`, 'DELETE', undefined, cookie)).status, 409);

  context.mock.method(globalThis, 'fetch', async (_url, init) => {
    const request = JSON.parse(JSON.parse(init.body).messages[1].content);
    assert.ok(request.catalog.topics.some(({ id, parent_id }) => id === child.id && parent_id === primary.id));
    return aiReply(json({ title: 'رندر سه‌بعدی', primary_topic_id: primary.id,
      secondary_topic_ids: [child.id, 100000], subject_ids: [subject.id, 100000], topics: ['VFX'] }));
  });
  const root = wire(703, 1, 'نمونهٔ سه‌بعدی https://example.com/tutorial', { forward_origin: {
    type: 'channel', chat: { id: -1001234567893, type: 'channel', username: 'linuxor', title: 'Linuxor' }, message_id: 70,
  } });
  await message(root);
  await message(reply(704, root, 'در این نمونه تکنیک VFX را ببینید.'));
  await message(reply(705, root, '@DevYar_bot'));
  let resource = await draftBy(703);
  assert.equal(resource.channel, '@linuxor');
  assert.equal(resource.metadata.primary_topic_id, primary.id);
  assert.deepEqual(resource.metadata.secondary_topic_ids, [child.id]);
  assert.deepEqual(resource.metadata.subject_ids, [3, subject.id]);
  assert.ok(resource.topics.includes('VFX'));
  assert.deepEqual(resource.source_message_ids, [703, 704]);
  const preview = calls.find(({ method, args }) => method === 'sendMessage' && args.reply_parameters?.message_id === 705);
  assert.match(preview.args.text, /تاپیک اصلی: استودیو\nتاپیک‌های فرعی: رندر\nموضوعات: سه‌بعدی، جلوه‌های بصری/u);
  assert.match(preview.args.text, /example\.com\/tutorial/);
  assert.doesNotMatch(preview.args.text, /شناسه|بازبینی|خلاصه|Linuxor/i);
  await review(resource, `u${subject.id}`, member);
  resource = await draftBy(703);
  assert.deepEqual(resource.metadata.subject_ids, [3]);
  const allSubjects = [3, ...Array.from({ length: 20 }, (_, index) => index + 1), subject.id];
  const edited = await panel(`resources/${resource.id}`, 'PATCH', { revision: resource.revision, subject_ids: allSubjects }, cookie);
  assert.equal(edited.status, 200);
  resource = await edited.json();
  assert.equal(resource.metadata.subject_ids.length, 21);
  await review(resource, 'a', member);
  assert.deepEqual(calls.filter(({ method }) => method === 'forwardMessage').map(({ args }) =>
    [args.message_thread_id, args.message_id]), [[35, 703]]);
  assert.equal(calls.some(({ method }) => method === 'forwardMessages'), false);
  const query = await callWorker(`/api/v1/search?library_topic=${child.id}&subject=${subject.id}`, 'GET', env.API_READ_TOKEN);
  const [published] = (await query.json()).items;
  assert.equal(published.id, resource.id);
  assert.equal(published.channel, '@linuxor');
  await message(wire(706, 1, `/topicdel ${child.id}`, { from: member }));
  assert.equal(await env.DB.prepare('SELECT active FROM library_topics WHERE id=?').bind(child.id).first('active'), 0);
  assert.deepEqual((await draftBy(703)).metadata.secondary_topic_ids, [child.id]);
});

test('AI routes by the original post and auto-publication stays inside the configured destinations', async (context) => {
  const cookie = (await panelLogin()).headers.get('set-cookie').split(';')[0];
  const addTopic = async (name, thread_id) => (await panel('taxonomy/topics', 'POST', { name, thread_id, chat_id: chat }, cookie)).json();
  const video = await addTopic('Video & Audio', 14);
  const coding = await addTopic('LLM & Coding', 36);
  const inner = await addTopic('Inner Production', 27);
  const general = await addTopic('General', 1);
  const config = await (await panel('settings', 'GET', undefined, cookie)).json();
  assert.equal((await panel('settings', 'PUT', {
    revision: config.revision, values: { AUTO_PUBLISH_DESTINATIONS: `${chat}:1` },
  }, cookie)).status, 400);
  assert.equal((await panel('settings', 'PUT', {
    revision: config.revision, values: { APPROVAL_MODE: 'automatic', AUTO_PUBLISH_DESTINATIONS: `${chat}:14,${chat}:36` },
  }, cookie)).status, 200);
  const botCalls = [];
  context.mock.method(globalThis, 'fetch', async (url, init) => {
    const body = JSON.parse(init.body);
    if (new URL(url).pathname.endsWith('/editForumTopic')) {
      botCalls.push(body);
      return Response.json({ ok: true, result: true });
    }
    const input = JSON.parse(body.messages[1].content);
    assert.deepEqual(input.catalog.topics.map(({ id }) => id), [video.id, coding.id]);
    assert.ok(!input.catalog.topics.some(({ id }) => id === general.id || id === inner.id));
    assert.match(body.messages[0].content, /main use case or output of original_post/);
    if (input.text.includes('HyperFrames')) {
      assert.match(input.original_post, /خروجی ویدئو/);
      assert.doesNotMatch(input.original_post, /دیتابیس/);
      assert.match(input.text, /دیتابیس/);
      return aiReply(json({ primary_topic_id: video.id }));
    }
    return aiReply(json({ primary_topic_id: inner.id }));
  });
  const root = wire(731, 1, 'HyperFrames ابزار HTML و Codex با خروجی ویدئو');
  await message(root);
  await message(reply(732, root, 'در زیرساخت تیم دیتابیس هم داریم.'));
  await message(reply(733, root, '@DevYar_bot'));
  const resource = await draftBy(731);
  assert.equal(resource.metadata.primary_topic_id, video.id);
  assert.equal(resource.metadata.telegram.publication.target_topic_id, 14);
  assert.equal(resource.metadata.telegram.publication.automatic, true);

  const another = wire(734, 1, 'گفتگوی داخلی');
  await message(another);
  await message(reply(735, another, '@DevYar_bot'));
  const excluded = await draftBy(734);
  assert.equal(excluded.metadata.primary_topic_id, null);
  assert.equal(excluded.metadata.telegram.publication.status, 'skipped');
  assert.deepEqual(calls.filter(({ method }) => method === 'forwardMessage').map(({ args }) => args.message_thread_id), [14]);
  assert.equal((await panel(`taxonomy/topics/${general.id}/sync-name`, 'POST', undefined, cookie)).status, 400);
  assert.equal((await panel(`taxonomy/topics/${video.id}/sync-name`, 'POST', undefined, cookie)).status, 200);
  assert.deepEqual(botCalls, [{ chat_id: chat, message_thread_id: 14, name: 'Video & Audio' }]);
});

test('official MCP client negotiates Streamable HTTP and cannot read unapproved resources', async () => {
  const pending = await (await submit({ content: 'مورد تأییدنشده', visibility: 'shared' }, 'pending-mcp')).json();
  const shared = await (await submit({ content: 'مورد تایید شده\nhttps://example.com', visibility: 'shared' }, 'shared-mcp')).json();
  const internal = await (await submit({ content: 'مورد داخلی' }, 'internal-mcp')).json();
  await approve(shared.id);
  await approve(internal.id);
  const client = new Client({ name: 'devyar-test-client', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(address + '/mcp'), {
    requestInit: { headers: { authorization: `Bearer ${env.API_READ_TOKEN}` } },
    fetch: (url, init) => worker.fetch(new Request(url, init), env),
  });
  try {
    await client.connect(transport);
    assert.equal((await client.listTools()).tools.length, 5);
    for (const { id } of [pending, internal]) {
      assert.equal((await client.callTool({ name: 'get_resource', arguments: { id } })).isError, true);
    }
    const list = await client.callTool({ name: 'search_resources', arguments: { query: 'تایید' } });
    assert.deepEqual(JSON.parse(list.content[0].text).items.map((item) => item.id), [shared.id]);
  } finally { await client.close(); }
});
