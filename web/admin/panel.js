const $ = (selector) => document.querySelector(selector);
const el = (tag, text, attributes = {}) => {
  const node = document.createElement(tag);
  if (text !== null && text !== undefined) node.textContent = text;
  for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, value);
  return node;
};
const make = (tag, children, attributes) => {
  const node = el(tag, null, attributes);
  node.append(...children);
  return node;
};
const button = (text, action, className = '') => {
  const node = el('button', text, { type: 'button', class: className });
  node.addEventListener('click', () => void run(action, node));
  return node;
};
const field = (label, input) => make('label', [el('span', label), input]);
const input = (name, value = '', type = 'text') => {
  const node = el(type === 'textarea' ? 'textarea' : 'input', null, { name });
  if (type !== 'textarea') node.type = type;
  node.value = value ?? '';
  return node;
};
const select = (name, entries, value) => {
  const node = make('select', entries.map(([key, label]) => el('option', label, { value: key })), { name });
  if (value !== undefined) node.value = value;
  return node;
};
const content = $('#workspace-content');
const dialog = $('#resource-dialog');
const statusNames = { pending: 'در انتظار', approved: 'تأیید شده', rejected: 'رد شده' };
const publicationNames = { queued: 'در صف', sending: 'در حال ارسال', published: 'منتشر شده', failed: 'ناموفق',
  uncertain: 'نامشخص', skipped: 'فقط کتابخانه' };
const pageNames = { resources: 'کتابخانه', messages: 'پیام‌های تلگرام', settings: 'تنظیمات بات و دیتابیس', status: 'مانیتورینگ' };
const date = (value) => value ? new Date(value * 1000).toLocaleString('fa-IR', { timeZone: 'Asia/Tehran', dateStyle: 'short', timeStyle: 'short' }) : '—';
const yes = (value) => value ? 'فعال' : 'غیرفعال';
let catalog;
let tab = 'resources';
let loadSequence = 0;
const filters = { resources: { q: '', status: '', offset: 0 }, messages: { q: '', offset: 0 } };

function notice(text = '', error = false, node = $('#notice')) {
  node.textContent = text;
  node.classList.toggle('error', error);
}
async function api(path, method = 'GET', body, headers = {}) {
  const result = await fetch('/admin/api/' + path, { method, headers: body === undefined ? headers :
    { ...headers, 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const data = await result.json().catch(() => ({}));
  if (!result.ok) {
    if (result.status === 401 && path !== 'login') loginScreen();
    throw new Error(data.error ?? 'خطا در ارتباط با سرور');
  }
  return data;
}
async function run(action, control, output = dialog.open ? $('#dialog-notice') : $('#notice')) {
  if (control) control.disabled = true;
  if (output) notice('', false, output);
  try { return await action(); }
  catch (error) { if (output) notice(error.message, true, output); }
  finally { if (control) control.disabled = false; }
}
function loginScreen() {
  if (dialog.open) dialog.close();
  $('#panel').hidden = true;
  $('#login').hidden = false;
}
async function enter() {
  catalog = await api('session');
  $('#login').hidden = true;
  $('#panel').hidden = false;
  await load();
}
$('#login-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  void run(async () => {
    await api('login', 'POST', Object.fromEntries(new FormData(form)));
    form.reset();
    await enter();
  }, form.querySelector('button'), $('#login-notice'));
});
$('#logout').addEventListener('click', () => void run(async () => {
  await api('logout', 'POST');
  loginScreen();
}));
$('#close-dialog').addEventListener('click', () => dialog.close());
$('#add-resource').addEventListener('click', () => resourceForm());
document.querySelectorAll('[data-tab]').forEach((item) => item.addEventListener('click', () => {
  tab = item.dataset.tab;
  void run(load);
}));

async function load() {
  const current = ++loadSequence;
  $('#page-title').textContent = pageNames[tab];
  $('#add-resource').hidden = tab !== 'resources';
  document.querySelectorAll('[data-tab]').forEach((item) => {
    if (item.dataset.tab === tab) item.setAttribute('aria-current', 'page');
    else item.removeAttribute('aria-current');
  });
  content.replaceChildren(el('p', 'در حال بارگذاری…', { class: 'muted' }));
  const active = tab;
  const data = await api(filters[active] ? `${active}?${new URLSearchParams(filters[active])}` : active);
  if (current !== loadSequence) return;
  if (active === 'resources' || active === 'messages') return list(data);
  if (active === 'settings') return settingsForm(data);
  metrics(data);
}

function table(headings, rows) {
  return make('div', [make('table', [
    make('thead', [make('tr', headings.map((heading) => el('th', heading, { scope: 'col' })))]),
    make('tbody', rows.map((row) => make('tr', row.map((cell) => make('td', [cell]))))),
  ])], { class: 'table-wrap' });
}

function list(data) {
  const resources = tab === 'resources';
  const state = filters[tab];
  const query = input('q', state.q, 'search');
  query.placeholder = resources ? 'جست‌وجو در عنوان، متن و تگ‌ها' : 'جست‌وجو در پیام‌ها';
  query.setAttribute('aria-label', query.placeholder);
  const toolbar = make('form', [query], { class: 'toolbar' });
  if (resources) {
    const filter = select('status', [['', 'همهٔ وضعیت‌ها'], ...Object.entries(statusNames)], state.status);
    filter.setAttribute('aria-label', 'وضعیت منبع');
    toolbar.append(filter);
  }
  toolbar.append(el('button', 'جست‌وجو', { type: 'submit' }));
  toolbar.addEventListener('submit', (event) => {
    event.preventDefault();
    Object.assign(state, Object.fromEntries(new FormData(toolbar)), { offset: 0 });
    void run(load);
  });
  const rows = resources ? data.items.map((row) => [
    row.title, row.kind, el('span', statusNames[row.status] ?? row.status, { class: 'label' }),
    publicationNames[row.publication] ?? '—', date(row.updated_at),
    button('باز کردن', async () => resourceForm(await api(`resources/${row.id}`))),
  ]) : data.items.map((row) => [
    row.text || 'پیوست', row.sender_name || '—', String(row.topic_id), date(row.created_at),
    button('مشاهده', () => messageDetails(row)),
  ]);
  const headings = resources ? ['عنوان', 'نوع', 'بازبینی', 'انتشار', 'تغییر', ''] : ['پیام', 'فرستنده', 'تاپیک', 'دریافت', ''];
  const pager = el('div', '', { class: 'pager' });
  if (state.offset) pager.append(button('قبلی', async () => { state.offset = Math.max(0, state.offset - 30); await load(); }));
  if (data.next !== null) pager.append(button('بعدی', async () => { state.offset = data.next; await load(); }));
  content.replaceChildren(toolbar, rows.length ? table(headings, rows) : el('p', 'موردی پیدا نشد.', { class: 'card' }), pager);
}

function openDialog(title, body) {
  $('#dialog-title').textContent = title;
  $('#dialog-content').replaceChildren(el('p', '', { class: 'notice', id: 'dialog-notice', role: 'status' }), body);
  if (!dialog.open) dialog.showModal();
}
function messageDetails(row) {
  const channel = -row.chat_id - 1_000_000_000_000;
  const link = channel > 0 ? `https://t.me/c/${channel}/${row.topic_id > 1 ? `${row.topic_id}/` : ''}${row.message_id}` : null;
  openDialog('پیام تلگرام', make('section', [
    el('p', row.text || 'پیوست', { class: 'body-text' }),
    ...(link ? [el('a', 'باز کردن پیام در تلگرام', { href: link, target: '_blank', rel: 'noopener noreferrer' })] : []),
    button('حذف از حافظهٔ موقت', async () => {
      if (!confirm('این پیام از حافظهٔ موقت حذف شود؟')) return;
      const key = `${row.chat_id}/${row.message_id}`;
      await api(`messages/${key}`, 'DELETE', { confirmation: key });
      dialog.close(); await load(); notice('از حافظهٔ موقت حذف شد.');
    }, 'danger'),
  ], { class: 'stack' }));
}

const tags = (value) => value.split(/[،,\n]+/).map((tag) => tag.trim()).filter(Boolean);
function resourceForm(row) {
  const editing = Boolean(row);
  const work = row?.pending_update ?? row;
  const textEditable = row?.source !== 'telegram';
  const selected = [work?.category, ...(work?.metadata.secondary_categories ?? [])].filter((key) => key && key !== 'other');
  const first = select('primary', [['', 'بدون دستهٔ اصلی'], ...Object.entries(catalog.categories).filter(([id]) => id !== 'other')], selected[0] ?? '');
  const boxes = Object.entries(catalog.categories).filter(([id]) => id !== 'other').map(([id, label]) => {
    const check = input('categories', id, 'checkbox'); check.checked = selected.includes(id);
    return make('label', [check, el('span', label)], { class: 'check' });
  });
  const form = make('form', [
    field('عنوان', input('title', work?.title)),
    ...(textEditable ? [field('متن منبع', input('content', work?.content, 'textarea'))] : []),
    field('خلاصه', input('summary', work?.summary, 'textarea')),
    make('div', [field('نوع', select('kind', [['', 'تشخیص خودکار'], ...catalog.kinds.map((kind) => [kind, kind])], work?.kind)),
      field('دستهٔ اصلی انتشار', first)], { class: 'columns' }),
    make('fieldset', [el('legend', 'دسته‌ها'), make('div', boxes, { class: 'columns' })]),
    field('تگ‌ها، با ویرگول جدا کنید', input('topics', work?.topics.join('، '))),
    field('لینک‌های منبع، هر خط یک آدرس', input('links', work?.links.map(({ url }) => url).join('\n'), 'textarea')),
    ...(!editing ? [field('نمایش در کتابخانه', select('visibility', [['shared', 'اشتراکی'], ['internal', 'داخلی']]))] : []),
    el('button', editing ? 'ذخیرهٔ تغییرات' : 'ایجاد پیش‌نویس', { type: 'submit', class: 'primary' }),
  ]);
  const draftKey = crypto.randomUUID();
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    void run(async () => {
      const data = new FormData(form);
      const primary = data.get('primary');
      const categories = [...new Set([primary, ...data.getAll('categories')].filter(Boolean))];
      const topics = tags(data.get('topics'));
      const urls = data.get('links').split(/\r?\n/).map((url) => url.trim()).filter(Boolean);
      const existing = new Map((work?.links ?? []).map(({ url, type }) => [url, type]));
      const links = urls.map((url) => ({ url, type: existing.get(url) ?? 'website' }));
      const changes = { ...(data.get('title').trim() ? { title: data.get('title') } : {}),
        summary: data.get('summary') || null, ...(data.get('kind') ? { kind: data.get('kind') } : {}),
        ...(editing || categories.length ? { categories } : {}), ...(editing || topics.length ? { topics } : {}),
        ...(editing || links.length ? { links } : {}), ...(textEditable ? { content: data.get('content') } : {}) };
      const updated = editing ? await api(`resources/${row.id}`, 'PATCH', { ...changes, revision: row.revision }) :
        await api('resources', 'POST', { ...changes, visibility: data.get('visibility') },
          { 'idempotency-key': draftKey });
      await load();
      resourceForm(await api(`resources/${updated.id}`));
      notice('ذخیره شد.', false, $('#dialog-notice'));
    }, form.querySelector('button'), $('#dialog-notice'));
  });
  const details = el('div', null, { class: 'stack' });
  if (editing) {
    details.append(el('p', `${statusNames[row.status]} · ${publicationNames[row.metadata.telegram?.publication?.status] ?? '—'} · بازبینی ${row.revision}`, { class: 'muted' }));
    details.append(make('details', [el('summary', 'متن اصلی'), el('p', work.content || 'پیوست', { class: 'body-text' })]));
    for (const link of row.telegram_links ?? []) details.append(el('a', 'پیام در تلگرام', { href: link, target: '_blank', rel: 'noopener noreferrer' }));
  }
  details.append(form);
  if (editing) {
    const actions = el('div', null, { class: 'actions' });
    const review = (decision, libraryOnly) => async () => {
      await api(`resources/${row.id}/review`, 'POST', { decision, revision: row.revision, library_only: libraryOnly });
      dialog.close(); await load(); notice('بازبینی ثبت شد.');
    };
    if (row.status === 'pending' || row.pending_update) {
      if (row.source === 'telegram' && row.visibility === 'shared') actions.append(button('تأیید و انتشار به تاپیک', review('approve', false), 'primary'));
      actions.append(button('تأیید در کتابخانه', review('approve', true)), button('رد', review('reject', true)));
    }
    if (row.metadata.telegram?.publication?.status === 'failed') actions.append(button('تلاش مجدد انتشار', async () => {
      await api(`resources/${row.id}/retry`, 'POST', { revision: row.revision }); dialog.close(); await load();
    }));
    actions.append(button('حذف منبع', async () => {
      if (!confirm('رکورد این منبع از کتابخانه حذف شود؟')) return;
      await api(`resources/${row.id}`, 'DELETE', { revision: row.revision, confirmation: row.id });
      dialog.close(); await load(); notice('منبع حذف شد.');
    }, 'danger'));
    details.append(actions);
  }
  openDialog(editing ? 'ویرایش منبع' : 'منبع جدید', details);
}

const configGroups = [
  ['تلگرام', { BOT_USERNAME: 'نام بات', ALLOWED_CHAT_IDS: 'شناسه‌های گروه', ADMIN_IDS: 'شناسه‌های مدیر تلگرام',
    DISCUSSION_TOPIC_IDS: 'شناسهٔ تاپیک‌های گفتگو', INTERNAL_TOPIC_IDS: 'شناسهٔ تاپیک‌های داخلی' }],
  ['دیتابیس', { MESSAGE_RETENTION_DAYS: 'نگهداری پیام‌ها (روز)', CONTEXT_MAX_MESSAGES: 'سقف تعداد پیام‌های مرتبط', CONTEXT_MAX_CHARS: 'سقف حجم متن مرتبط' }],
  ['هوش مصنوعی', { AI_ENABLED: 'Gemini یا ارائه‌دهندهٔ سازگار', AI_BASE_URL: 'آدرس ارائه‌دهنده', AI_MODEL: 'مدل',
    AI_TIMEOUT_MS: 'مهلت پاسخ (میلی‌ثانیه)', AI_MAX_INPUT_CHARS: 'سقف متن ورودی', AI_MAX_OUTPUT_TOKENS: 'سقف توکن خروجی' }],
];
function settingsForm(data) {
  const form = el('form');
  for (const [group, entries] of configGroups) {
    const controls = Object.entries(entries).map(([key, label]) => field(label, key === 'AI_ENABLED'
      ? select(key, [['true', 'فعال'], ['false', 'غیرفعال']], data.values[key])
      : input(key, data.values[key])));
    form.append(make('section', [el('h2', group), make('div', controls, { class: 'columns' })], { class: 'card stack' }));
  }
  const mapping = JSON.parse(data.values.TOPIC_MAPPING || '{}');
  const topics = Object.entries(catalog.categories).filter(([key]) => key !== 'other');
  form.append(make('section', [el('h2', 'تاپیک مقصد هر دسته'),
    el('p', 'شناسهٔ عددی یا لینک تاپیک را وارد کنید.', { class: 'muted' }),
    make('div', topics.map(([key, label]) => field(label, input(`topic-${key}`, mapping[key] ?? ''))), { class: 'columns' }),
  ], { class: 'card stack' }), el('button', 'ذخیرهٔ تنظیمات', { type: 'submit', class: 'primary' }));
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    void run(async () => {
      const values = Object.fromEntries(new FormData(form));
      const target = {};
      for (const [key] of topics) {
        const name = `topic-${key}`;
        const raw = values[name].trim();
        const id = /^https:\/\/t\.me\/c\/\d+\/(\d+)/u.exec(raw)?.[1] ?? raw;
        if (id && !/^[1-9]\d*$/.test(id)) throw new Error(`شناسهٔ تاپیک ${catalog.categories[key]} معتبر نیست.`);
        if (id) target[key] = Number(id);
        delete values[name];
      }
      values.TOPIC_MAPPING = JSON.stringify(target);
      const updated = await api('settings', 'PUT', { values, revision: data.revision });
      settingsForm(updated); notice('تنظیمات ذخیره و اعمال شد.');
    }, form.querySelector('button'));
  });
  content.replaceChildren(form);
}

function metrics(data) {
  const counts = Object.fromEntries(data.library.map((item) => [item.status, item.total]));
  const monitor = make('div', [
    ['اتصال دیتابیس', data.database === 'ok' ? 'برقرار' : 'خطا'],
    ['پیام‌های ذخیره‌شده', String(data.cache?.total ?? 0)],
    ['آخرین پیام', date(data.cache?.latest)],
    ['پیش‌نویس‌ها', String(counts.pending ?? 0)],
    ['تأیید شده', String(counts.approved ?? 0)],
    ['رد شده', String(counts.rejected ?? 0)],
    ['تنظیمات تلگرام', yes(data.telegram_configured)],
    ['هوش مصنوعی', `${yes(data.ai_enabled && data.ai_configured)} · ${data.ai_model ?? '—'}`],
  ].map(([label, value]) => make('div', [el('p', label, { class: 'muted' }), el('strong', value)], { class: 'card metric' })), { class: 'grid' });
  const actions = make('div', [
    button('آزمون تلگرام', async () => {
      const result = await api('probe', 'POST', { service: 'telegram' });
      notice(result.matches ? `وب‌هوک تأیید شد · ${result.pending} در صف · آخرین خطا: ${date(result.last_error_at)}` :
        'وب‌هوک روی آدرس این پنل ثبت نشده است.', !result.matches);
    }),
    button('آزمون Gemini / AI', async () => {
      const result = await api('probe', 'POST', { service: 'ai' });
      notice(result.connected ? 'مدل برای نمونهٔ آزمایشی خلاصه ساخت.' : 'از مدل خلاصهٔ قابل استفاده دریافت نشد.', !result.connected);
    }),
    button('تازه‌سازی', load),
  ], { class: 'actions' });
  content.replaceChildren(make('div', [monitor, actions], { class: 'stack' }));
}

enter().catch((error) => { loginScreen(); if (error.message !== 'ابتدا وارد پنل شوید.') notice(error.message, true, $('#login-notice')); });
