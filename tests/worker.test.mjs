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

let platform, env, store, calls, failure, sequence;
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
    INTERNAL_TOPIC_IDS: '9', AI_ENABLED: 'false',
    TELEGRAM_BOT_TOKEN: '000000:test-placeholder', TELEGRAM_WEBHOOK_SECRET: 'test-secret',
    PANEL_USERNAME: 'devyar-admin', PANEL_PASSWORD: 'panel-test-password', PANEL_SESSION_KEY: 'test-key-not-for-production'.repeat(2),
    API_READ_TOKEN: 'test-read', API_WRITE_TOKEN: 'test-write', API_ADMIN_TOKEN: 'test-admin' };
  store = new Store(env.DB);
  const schema = (await Promise.all(['0001_library.sql', '0002_app_settings.sql'].map((file) =>
    readFile(new URL(`../migrations/${file}`, import.meta.url), 'utf8')))).join('\n');
  await env.DB.batch(schema.split(';').map((part) => part.trim()).filter(Boolean).map((query) => env.DB.prepare(query)));
});
beforeEach(async () => {
  await env.DB.batch(['DELETE FROM messages', 'DELETE FROM resources',
    "UPDATE app_settings SET overrides = '{}', revision = 1, updated_at = NULL WHERE id = 1"].map((sql) => env.DB.prepare(sql)));
  calls = [];
  sequence = 900;
  failure = null;
});
after(async () => { await platform?.dispose(); });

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
const review = (resource, action = 'a', sender = admin) => update({ callback_query: {
  id: 'test-callback', from: sender, message: wire(899, resource.metadata.telegram.topic_id),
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

test('D1 has only the two application tables and responds to health checks', async () => {
  const rows = await env.DB.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name IN ('messages','resources') ORDER BY name").all();
  assert.deepEqual(rows.results.map((row) => row.name), ['messages', 'resources']);
  assert.deepEqual(await (await callWorker('/health')).json(), { status: 'ok', database: 'd1' });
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
  assert.doesNotMatch(pending.content, /مستقل|رشتهٔ دیگر|DevYar_bot/);
  assert.equal(calls.filter(({ method }) => method === 'sendMessage').length, 1);
  assert.equal((await callWorker(`/api/v1/resources/${pending.id}`, 'GET', env.API_READ_TOKEN)).status, 404);
  await review(pending, 'a', member);
  assert.equal((await draftBy(101)).status, 'pending');
  await Promise.all([review(pending), review(pending)]);
  const published = await draftBy(101);
  assert.equal(published.status, 'approved');
  assert.equal(published.metadata.telegram.publication.status, 'published');
  assert.equal(calls.filter(({ method }) => method === 'forwardMessage').length, 0);
  const posts = calls.filter(({ method, args }) => method === 'sendMessage' && args.message_thread_id === 20);
  assert.equal(posts.length, 1);
  assert.match(posts[0].args.text, /https:\/\/t\.me\/c\/1234567890\/10\/101/);
  assert.doesNotMatch(posts[0].args.text, /در داشبورد امتحان شد/);
  const forward = wire(published.metadata.telegram.publication.info_message_id, 20, 'بازنشر');
  await message(reply(forward.message_id + 4, forward, '@DevYar_bot'));
  assert.equal((await env.DB.prepare('SELECT count(*) AS n FROM resources').first()).n, 1);
  await message(reply(108, root, 'یادداشت پس از انتشار'));
  await message(reply(109, root));
  const next = await draftBy(101);
  assert.doesNotMatch(next.content, /پس از انتشار/);
  assert.match(next.pending_update.content, /پس از انتشار/);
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

test('uses saved delivery stage after a confirmed failure and does not retry ambiguity', async () => {
  const root = wire(201, 10, 'React ThreeJS');
  await message(root);
  await message(reply(202, root));
  failure = { method: 'sendMessage', type: 'rejected' };
  await review(await draftBy(201));
  const failed = await draftBy(201);
  assert.equal(failed.status, 'approved');
  assert.equal(failed.metadata.telegram.publication.status, 'failed');
  assert.equal(failed.metadata.telegram.publication.info_message_id, undefined);
  await store.publication(failed, { ...failed.metadata.telegram.publication, status: 'queued' });
  await publish(store, await draftBy(201), telegram(), settings(env));
  assert.equal((await draftBy(201)).metadata.telegram.publication.status, 'published');
  assert.equal(calls.filter(({ method, args }) => method === 'sendMessage' && args.message_thread_id === 20).length, 2);
  const another = wire(203, 10, 'Second Three.js');
  await message(another);
  await message(reply(204, another));
  failure = { method: 'sendMessage', type: 'timeout' };
  await review(await draftBy(203));
  const uncertain = await draftBy(203);
  assert.equal(uncertain.metadata.telegram.publication.status, 'uncertain');
  await publish(store, uncertain, telegram(), settings(env));
  assert.equal(calls.filter(({ method, args }) => method === 'sendMessage' && args.message_thread_id === 20).length, 3);
});

test('same-topic publication skips the forward and stale callbacks stay inactive', async () => {
  const root = wire(251, 20, 'پروژه ThreeJS');
  await message(root);
  await message(reply(252, root, '@DevYar_bot'));
  const pending = await draftBy(251);
  await review(pending, 'k4');
  await review(pending);
  assert.equal((await draftBy(251)).status, 'pending');
  await review(await draftBy(251));
  assert.equal(calls.find(({ method, args }) => method === 'sendMessage' && args.reply_parameters?.message_id === 251)?.args.message_thread_id, 20);
  assert.equal(calls.filter(({ method }) => method === 'forwardMessage').length, 0);
});

test('Telegram edits the same preview for multiple categories, a primary category, a kind, tags and approval', async () => {
  const root = wire(271, 10, 'این MCP در Excalidraw نقاشی می‌کند، با صدای مداد.');
  await message(root);
  await message(reply(272, root, '@DevYar_bot'));
  let resource = await draftBy(271);
  assert.equal(resource.kind, 'mcp');
  assert.equal(resource.category, 'llm_coding');
  assert.deepEqual(resource.metadata.secondary_categories, ['image_design']);
  assert.deepEqual(resource.topics, ['mcp']);
  await review(resource, 'c');
  await review(resource, 'c2');
  resource = await draftBy(271);
  assert.deepEqual(resource.metadata.secondary_categories, ['image_design', 'video_audio']);
  await review(resource, 'p3');
  resource = await draftBy(271);
  assert.equal(resource.category, 'image_design');
  assert.deepEqual(resource.metadata.secondary_categories, ['llm_coding', 'video_audio']);
  await review(resource, 'k');
  await review(resource, 'k1');
  resource = await draftBy(271);
  assert.equal(resource.kind, 'tool');
  await review(resource, 't');
  const edits = () => calls.filter(({ method }) => method === 'editMessageText');
  const original = wire(899, 10, edits().at(-1).args.text, {
    from: { id: 888, is_bot: true, username: 'DevYar_bot', first_name: 'DevYar' },
  });
  await message(wire(915, 10, '/tags Excalidraw، رسم دیاگرام, MCP', { from: admin, reply_to_message: original }));
  resource = await draftBy(271);
  assert.deepEqual(resource.topics, ['excalidraw', 'رسم-دیاگرام', 'mcp']);
  await review(resource, 'b');
  assert.equal((await draftBy(271)).status, 'approved');
  assert.equal(calls.filter(({ method }) => method === 'sendMessage').length, 1);
  assert.ok(edits().length >= 7);
  assert.ok(edits().every(({ args }) => args.message_id === 899));
  assert.deepEqual(edits().at(-1).args.reply_markup.inline_keyboard, []);
  const search = await callWorker('/api/v1/search?category=llm_coding&topics=excalidraw', 'GET', env.API_READ_TOKEN);
  assert.deepEqual((await search.json()).items[0].categories, ['image_design', 'llm_coding', 'video_audio']);
});

test('expires temporary messages and keeps approved internal content out of the shared API', async () => {
  const root = wire(301, 9, 'محتوای محرمانهٔ تیم');
  await message(root);
  await message(reply(302, root));
  const pending = await draftBy(301);
  await review(pending, 'b');
  await store.expire(now() + 1);
  assert.equal(await store.message(chat, 301), null);
  const item = await draftBy(301);
  assert.equal(item.content, root.text);
  assert.equal(item.visibility, 'internal');
  assert.equal(item.metadata.telegram.publication.status, 'skipped');
  assert.equal((await callWorker(`/api/v1/resources/${item.id}`, 'GET', env.API_READ_TOKEN)).status, 404);
  assert.ok(!(await message(wire(303, 88, 'unlisted'))).bodyUsed);
  assert.equal(await store.message(chat, 303), null);
  assert.equal((await update({ message: root }, 'incorrect-secret')).status, 401);
});

test('AI is optional, respects internal scope and falls back on timeout or invalid output', async () => {
  const content = 'استفاده از React در ساخت ابزار تیم';
  const draft = { ...extract([{ text: content, metadata: {} }], content, []), metadata: {}, source_message_ids: [] };
  const enabled = { ...env, AI_ENABLED: 'true' };
  let requests = 0;
  const mock = { suggest: async () => { requests++; return { title: 'React', summary: 'ساخت ابزار تیم', category: 'llm_coding', topics: ['React', 'imaginary'] }; } };
  assert.equal(await enrich(draft, env, false, mock), draft);
  assert.equal(await enrich(draft, enabled, true, mock), draft);
  assert.equal(await enrich(draft, enabled, false), draft);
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

test('panel login protects CRUD and settings, and a saved topic routes an approved source', async () => {
  const sessionRequest = async (path, method, data, cookie, origin = address, key) => {
    const req = request(`/admin/api/${path}`, method, undefined, data);
    if (cookie) req.headers.set('cookie', cookie);
    if (origin) req.headers.set('origin', origin);
    if (key) req.headers.set('idempotency-key', key);
    return worker.fetch(req, env);
  };
  assert.equal((await sessionRequest('resources', 'GET')).status, 401);
  assert.equal((await sessionRequest('login', 'POST', { username: 'devyar-admin', password: 'wrong' })).status, 401);
  const login = await sessionRequest('login', 'POST', { username: env.PANEL_USERNAME, password: env.PANEL_PASSWORD });
  assert.equal(login.status, 200);
  const header = login.headers.get('set-cookie');
  assert.match(header, /Secure; HttpOnly; SameSite=Strict/);
  const cookie = header.split(';')[0];
  const before = await (await sessionRequest('settings', 'GET', undefined, cookie)).json();
  assert.equal(before.values.AI_API_KEY, undefined);
  const mutation = { revision: before.revision, values: { TOPIC_MAPPING: '{"image_design":40}', MESSAGE_RETENTION_DAYS: '45' } };
  assert.equal((await sessionRequest('settings', 'PUT', mutation, cookie, 'https://another.example')).status, 403);
  assert.equal((await sessionRequest('settings', 'PUT', mutation, cookie)).status, 200);
  assert.equal((await sessionRequest('settings', 'PUT', mutation, cookie)).status, 409);

  const root = wire(411, 10, 'ابزار طراحی تصویر\nمتن کامل که در پیام انتشار تکرار نمی‌شود');
  await message(root);
  await message(reply(412, root, '@DevYar_bot'));
  let resource = await draftBy(411);
  assert.equal(resource.status, 'pending');
  assert.match(calls[0].args.text, /https:\/\/t\.me\/c\/1234567890\/40/);
  assert.doesNotMatch(calls[0].args.text, /متن کامل که در پیام انتشار تکرار نمی‌شود/);
  assert.ok(calls.every(({ args }) => args.message_thread_id !== 40));
  await review(resource, 'a');
  resource = await draftBy(411);
  assert.equal(resource.status, 'approved');
  assert.equal(resource.metadata.telegram.publication.target_topic_id, 40);
  const post = calls.find(({ method, args }) => method === 'sendMessage' && args.message_thread_id === 40);
  assert.match(post.args.text, /https:\/\/t\.me\/c\/1234567890\/10\/411/);
  assert.doesNotMatch(post.args.text, /متن کامل که در پیام انتشار تکرار نمی‌شود/);
  const info = await (await sessionRequest(`resources/${resource.id}`, 'GET', undefined, cookie)).json();
  assert.equal(info.telegram_links.length, 1);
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
