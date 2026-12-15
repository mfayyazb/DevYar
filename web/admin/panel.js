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
const pageNames = { resources: 'کتابخانه', messages: 'پیام‌های تلگرام', users: 'کاربران و دعوت',
  tags: 'تگ‌ها', topics: 'تنظیمات تاپیک‌ها', settings: 'تنظیمات بات و دیتابیس', status: 'مانیتورینگ' };
const date = (value) => value ? new Date(value * 1000).toLocaleString('fa-IR', { timeZone: 'Asia/Tehran', dateStyle: 'short', timeStyle: 'short' }) : '—';
const yes = (value) => value ? 'فعال' : 'غیرفعال';
let catalog;
let tab = 'resources';
let loadSequence = 0;
const filters = { resources: { q: '', status: '', category: '', related: '', library_topic: '', subject: '', kind: '', tag: '', from: '', to: '',
  publication: '', offset: 0 }, messages: { q: '', offset: 0 } };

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
  const [data, refreshed] = await Promise.all([
    api(filters[active] ? `${active}?${new URLSearchParams(filters[active])}` : active === 'topics' ? 'settings' : active),
    active === 'topics' ? api('session') : null,
  ]);
  if (current !== loadSequence) return;
  if (refreshed) catalog = refreshed;
  if (active === 'resources' || active === 'messages') return list(data);
  if (active === 'settings' || active === 'topics') return settingsForm(data, active === 'topics');
  if (active === 'users') {
    const invites = await api('invites');
    if (current === loadSequence) users(data, invites);
    return;
  }
  if (active === 'tags') return tagLibrary(data);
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
    const definitions = catalog.taxonomy;
    const choices = [
      ['status','وضعیت',Object.entries(statusNames)], ['library_topic','تاپیک',definitions.topics.map(({ id, name }) => [id, name])],
      ['subject','موضوع',definitions.subjects.map(({ id, name }) => [id, name])], ['kind','نوع محتوا',catalog.kinds.map((kind) => [kind, kind])],
      ['publication','وضعیت انتشار',Object.entries(publicationNames)],
    ];
    const all = choices.map(([name, label, options]) => field(label, select(name, [['', 'همه'], ...options], state[name])));
    all.push(field('تگ', input('tag', state.tag)), field('از تاریخ', input('from', state.from, 'date')),
      field('تا تاریخ', input('to', state.to, 'date')));
    toolbar.append(make('details', [el('summary', 'فیلترها'), make('div', all, { class:'columns' })], { class:'filters' }));
  }
  toolbar.append(el('button', 'جست‌وجو', { type: 'submit' }));
  toolbar.addEventListener('submit', (event) => {
    event.preventDefault();
    Object.assign(state, Object.fromEntries(new FormData(toolbar)), { offset: 0 });
    void run(load);
  });
  const rows = resources ? data.items.map((row) => [
    row.title, row.channel ? el('bdi', row.channel) : '—', [row.kind, ...JSON.parse(row.additional_kinds ?? '[]')].join('، '),
    el('span', statusNames[row.status] ?? row.status, { class: 'label' }),
    publicationNames[row.publication] ?? '—', date(row.updated_at),
    make('div', [
      button('ویرایش', async () => resourceForm(await api(`resources/${row.id}`))),
      button('حذف', async () => removeResource(row), 'danger'),
    ], { class: 'actions' }),
  ]) : data.items.map((row) => [
    row.text || 'پیوست', row.sender_name || '—', String(row.topic_id), date(row.created_at),
    button('مشاهده', () => messageDetails(row)),
  ]);
  const headings = resources ? ['عنوان', 'کانال', 'نوع', 'بازبینی', 'انتشار', 'تغییر', ''] : ['پیام', 'فرستنده', 'تاپیک', 'دریافت', ''];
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
async function removeResource(row) {
  if (!confirm(`«${row.title}» از کتابخانه حذف شود؟`)) return;
  await api(`resources/${row.id}`, 'DELETE', { revision: row.revision, confirmation: row.id });
  if (dialog.open) dialog.close();
  await load();
  notice('منبع حذف شد.');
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
function tagEditor(initial = []) {
  const chips = el('div', null, { class: 'chips' });
  const entry = input('tag-entry');
  entry.maxLength = 48;
  entry.placeholder = 'افزودن تگ';
  entry.setAttribute('aria-label', 'تگ جدید');
  entry.setAttribute('list', 'known-tags');
  const known = el('datalist', null, { id: 'known-tags' });
  const values = [...initial];
  const hidden = input('topics', '', 'hidden');
  api('tags').then((data) => known.replaceChildren(...data.items.map(({ tag }) => el('option', null, { value: tag })))).catch(() => undefined);
  function render() {
    hidden.value = values.join('، ');
    chips.replaceChildren(...values.map((tag, index) => make('span', [
      el('bdi', tag), button('حذف', () => { values.splice(index, 1); render(); }, 'chip-remove'),
    ], { class: 'chip' })));
  }
  function add() {
    for (const tag of tags(entry.value)) {
      if (!values.some((value) => value.toLocaleLowerCase() === tag.toLocaleLowerCase()) && values.length < 30) values.push(tag);
    }
    entry.value = '';
    render();
  }
  entry.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' || event.key === ',' || event.key === '،') { event.preventDefault(); add(); }
  });
  render();
  return make('fieldset', [el('legend', 'تگ‌ها'), chips,
    make('div', [entry, button('افزودن تگ', add)], { class: 'actions' }), known, hidden]);
}

function linkEditor(initial = []) {
  const rows = el('div', null, { class: 'stack' });
  const names = { website: 'سایت', repository: 'سورس کد', documentation: 'مستندات', demo: 'دمو', download: 'دانلود',
    package: 'بسته', video: 'ویدئو', paper: 'مقالهٔ پژوهشی', other: 'سایر' };
  function add(value = { url: '', type: 'website' }) {
    const address = input('link-url', value.url);
    address.dir = 'ltr'; address.placeholder = 'https://…'; address.setAttribute('aria-label', 'نشانی لینک');
    const kind = select('link-type', catalog.linkTypes.map((key) => [key, names[key] ?? key]), value.type);
    kind.setAttribute('aria-label', 'نوع لینک');
    const label = input('link-label', value.label);
    label.placeholder = 'برچسب اختیاری';
    label.setAttribute('aria-label', 'برچسب لینک');
    const primary = input('link-primary', value.url, 'radio');
    primary.checked = Boolean(value.is_primary);
    const row = make('div', [make('div', [address, kind, button('حذف', () => row.remove())], { class: 'link-row' }),
      make('div', [label, make('label', [primary, el('span', 'لینک اصلی')], { class: 'check' })], { class: 'actions' })], { class: 'stack' });
    rows.append(row);
  }
  initial.forEach(add);
  return make('fieldset', [el('legend', 'لینک‌های منبع'), rows, button('افزودن لینک', () => add())]);
}
function kindEditor(work) {
  const selected = new Set([work?.kind, ...(work?.metadata.additional_kinds ?? [])].filter((kind) => kind && kind !== 'unknown'));
  const hidden = el('div', null, { hidden: '' });
  const options = catalog.kinds.filter((kind) => kind !== 'unknown').map((kind) => {
    const option = button(kind, () => {
      if (selected.has(kind)) selected.delete(kind);
      else if (selected.size < catalog.maxResourceKinds) selected.add(kind);
      else throw new Error(`حداکثر ${catalog.maxResourceKinds} نوع انتخاب کنید.`);
      option.setAttribute('aria-pressed', String(selected.has(kind)));
      save();
    }, 'kind-option');
    option.setAttribute('aria-pressed', String(selected.has(kind)));
    return option;
  });
  function save() { hidden.replaceChildren(...[...selected].map((kind) => input('kinds', kind, 'hidden'))); }
  save();
  return make('fieldset', [el('legend', 'نوع‌های مطلب'), make('div', options, { class: 'actions', dir: 'ltr' }), hidden]);
}

function resourceForm(row) {
  const editing = Boolean(row);
  const work = row?.pending_update ?? row;
  const textEditable = row?.source !== 'telegram';
  const definitions = catalog.taxonomy;
  const originalPrimary = work?.metadata.primary_topic_id;
  const primaryOptions = definitions.topics.filter(({ id, parent_id, active }) => parent_id === null && (active || id === originalPrimary));
  const first = select('primary_topic_id', [['', 'انتخاب تاپیک اصلی'], ...primaryOptions.map(({ id, name }) => [id, name])],
    String(originalPrimary ?? ''));
  const checkboxes = (name, choices, selected) => choices.map(({ id, name: label }) => {
    const check = input(name, id, 'checkbox');
    check.checked = selected.includes(id);
    return make('label', [check, el('span', label)], { class: 'check' });
  });
  const secondary = el('div', null, { class: 'columns' });
  const selectedSecondary = new Set(work?.metadata.secondary_topic_ids ?? []);
  function showSecondary() {
    for (const choice of secondary.querySelectorAll('input')) {
      if (choice.checked) selectedSecondary.add(Number(choice.value));
      else selectedSecondary.delete(Number(choice.value));
    }
    const primary = Number(first.value);
    const choices = primary ? definitions.topics.filter(({ active, id, parent_id }) =>
      active && id !== primary && (parent_id === null || parent_id === primary)) : [];
    secondary.replaceChildren(...checkboxes('secondary_topic_ids', choices, [...selectedSecondary]));
    secondary.parentElement?.toggleAttribute('hidden', !choices.length);
  }
  const subjects = checkboxes('subject_ids', definitions.subjects.filter(({ active }) => active), work?.metadata.subject_ids ?? []);
  const form = make('form', [
    field('عنوان', input('title', work?.title)),
    ...(textEditable ? [field('متن منبع', input('content', work?.content, 'textarea'))] : []),
    field('خلاصه', input('summary', work?.summary, 'textarea')),
    field('تاپیک اصلی انتشار', first),
    make('fieldset', [el('legend', 'تاپیک‌های فرعی'), secondary]),
    make('fieldset', [el('legend', 'موضوعات'), make('div', subjects, { class: 'columns' })]),
    tagEditor(work?.topics), linkEditor(work?.links),
    make('details', [el('summary', 'اطلاعات تکمیلی'), field('ویژگی‌های منبع (JSON)',
      input('extras', JSON.stringify(work?.extras ?? {}, null, 2), 'textarea'))]),
    make('details', [el('summary', 'نوع‌های مطلب'), kindEditor(work)]),
    ...(!editing ? [field('نمایش در کتابخانه', select('visibility', [['shared', 'اشتراکی'], ['internal', 'داخلی']]))] : []),
    el('button', editing ? 'ذخیرهٔ تغییرات' : 'ایجاد پیش‌نویس', { type: 'submit', class: 'primary' }),
  ]);
  showSecondary();
  first.addEventListener('change', showSecondary);
  const draftKey = crypto.randomUUID();
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    void run(async () => {
      const data = new FormData(form);
      const primary = Number(first.value) || null;
      const routing = primary !== (originalPrimary ?? null) ? { primary_topic_id: primary } : {};
      const secondaryIds = data.getAll('secondary_topic_ids').map(Number);
      const selectedSubjects = data.getAll('subject_ids').map(Number);
      const activePrimary = primaryOptions.some(({ id, active }) => id === primary && active);
      const oldSubjects = new Set(work?.metadata.subject_ids ?? []);
      const subjectsChanged = !editing ? selectedSubjects.length > 0 : definitions.subjects.some(({ id, active }) =>
        active && oldSubjects.has(id) !== selectedSubjects.includes(id));
      const topics = tags(data.get('topics'));
      const kinds = data.getAll('kinds');
      const links = [...form.querySelectorAll('[name="link-url"]')].map((address) => {
        const row = address.parentElement.parentElement;
        return { url: address.value.trim(), type: row.querySelector('[name="link-type"]').value,
          label: row.querySelector('[name="link-label"]').value.trim(), is_primary: row.querySelector('[name="link-primary"]').checked };
      }).filter(({ url }) => url);
      let extras;
      try { extras = JSON.parse(data.get('extras')); } catch { throw new Error('اطلاعات تکمیلی باید JSON معتبر باشد.'); }
      const changes = { ...(data.get('title').trim() ? { title: data.get('title') } : {}),
        summary: data.get('summary') || null, ...(editing || kinds.length ? { kinds } : {}),
        ...routing, ...(activePrimary ? { secondary_topic_ids: secondaryIds } : {}),
        ...(subjectsChanged ? { subject_ids: selectedSubjects } : {}), ...(editing || topics.length ? { topics } : {}),
        ...(editing || links.length ? { links } : {}), ...(textEditable ? { content: data.get('content') } : {}), extras };
      const updated = editing ? await api(`resources/${row.id}`, 'PATCH', { ...changes, revision: row.revision }) :
        await api('resources', 'POST', { ...changes, visibility: data.get('visibility') },
          { 'idempotency-key': draftKey });
      await load();
      resourceForm(await api(`resources/${updated.id}`));
      notice('ذخیره شد.', false, $('#dialog-notice'));
    }, form.querySelector('button[type=submit]'), $('#dialog-notice'));
  });
  const details = el('div', null, { class: 'stack' });
  if (editing) {
    if (work.channel ?? row.channel) details.append(make('p', [el('span', 'کانال '), el('bdi', work.channel ?? row.channel)]));
    details.append(el('p', `${statusNames[row.status]} · ${publicationNames[row.metadata.telegram?.publication?.status] ?? '—'} · بازبینی ${row.revision}`, { class: 'muted' }));
    for (const error of [work.metadata.processing?.error, row.metadata.telegram?.publication?.error].filter(Boolean)) {
      details.append(el('p', error, { class: 'notice error', dir: 'ltr' }));
    }
    details.append(make('details', [el('summary', 'متن اصلی'), el('p', (row.original_content ?? work.content) || 'پیوست', { class: 'body-text' })]));
    if (row.origins?.length) details.append(make('details', [el('summary', `منشأها (${row.origins.length})`),
      ...row.origins.map((origin) => make('p', [el('bdi', [origin.channel ?? origin.attribution_hint ??
        ({ telegram: 'تلگرام', web: 'پنل وب', api: 'API' })[origin.source], date(origin.published_at ?? origin.captured_at)].join(' · ')),
      ...(origin.message_url ? [document.createTextNode(' · '), el('a', 'پیام در تلگرام', {
        href: origin.message_url, target: '_blank', rel: 'noopener noreferrer',
      })] : [])])),
    ]));
    if (row.origin_candidates?.length) details.append(make('fieldset', [el('legend', 'منبع‌های دارای لینک مشترک'),
      el('p', 'با انتخاب یک منبع، منشأ این پیش‌نویس به آن وصل می‌شود.'), ...row.origin_candidates.map(({ id, title }) =>
        button(`ثبت منشأ برای ${title}`, async () => {
          const result = await api(`resources/${row.id}/attach-origin`, 'POST', { revision: row.revision, target_id: id });
          await load(); resourceForm(await api(`resources/${result.id}`));
          notice('منشأ ثبت شد.', false, $('#dialog-notice'));
        })),
    ]));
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
    actions.append(button('پردازش مجدد با AI', async () => {
      await api(`resources/${row.id}/analyze`, 'POST', { revision: row.revision });
      resourceForm(await api(`resources/${row.id}`));
      notice('پیشنهاد AI در بازبینی ثبت شد.', false, $('#dialog-notice'));
    }));
    actions.append(button('حذف منبع', async () => removeResource(row), 'danger'));
    details.append(actions);
  }
  openDialog(editing ? 'ویرایش منبع' : 'منبع جدید', details);
}

const configGroups = [
  ['تلگرام', { BOT_USERNAME: 'نام بات', ALLOWED_CHAT_IDS: 'شناسه‌های گروه', ADMIN_IDS: 'شناسه‌های مدیر تلگرام',
    CAPTURE_ENABLED: 'ثبت با منشن', APPROVAL_MODE: 'حالت تأیید منابع', CAPTURE_NOTICE: 'اعلان ثبت موفق',
    PUBLISH_TELEGRAM: 'انتشار تلگرام', PUBLISH_SILENT: 'انتشار بی‌صدا',
    PUBLISH_ADS: 'انتشار تبلیغات', PUBLISH_OTHER: 'انتشار خودکار دستهٔ سایر',
    SYSTEM_CHAT_ID: 'شناسهٔ گروه هشدار', SYSTEM_THREAD_ID: 'شناسهٔ تاپیک هشدار' }],
  ['دیتابیس', { MESSAGE_CLEANUP_INTERVAL_DAYS: 'هر چند روز پاک‌سازی شود',
    MESSAGE_RETENTION_DAYS: 'حداقل سن پیام برای حذف (روز)',
    CONTEXT_MAX_MESSAGES: 'سقف تعداد پیام‌های مرتبط', CONTEXT_MAX_CHARS: 'سقف حجم متن مرتبط' }],
  ['هوش مصنوعی', { AI_ENABLED: 'Gemini یا ارائه‌دهندهٔ سازگار', AI_BASE_URL: 'آدرس ارائه‌دهنده', AI_MODEL: 'مدل',
    AI_TIMEOUT_MS: 'مهلت پاسخ (میلی‌ثانیه)', AI_MAX_INPUT_CHARS: 'سقف متن ورودی', AI_MAX_OUTPUT_TOKENS: 'سقف توکن خروجی',
    AI_LANGUAGE: 'زبان عنوان و خلاصه' }],
];
const configChoices = Object.fromEntries(['AI_ENABLED','CAPTURE_ENABLED','PUBLISH_TELEGRAM','PUBLISH_SILENT','PUBLISH_ADS','PUBLISH_OTHER']
  .map((key) => [key, [['true','فعال'],['false','غیرفعال']]]));
Object.assign(configChoices, {
  APPROVAL_MODE: [['manual','دستی'],['automatic','خودکار']],
  CAPTURE_NOTICE: [['message','پیام کوتاه'],['reaction','واکنش'],['none','بی‌صدا']],
  AI_LANGUAGE: [['fa','فارسی'],['en','انگلیسی']],
});
function telegramTopicOptions(knownTopics) {
  return knownTopics.map(({ chat_id, topic_id, name }) => [`${chat_id}:${topic_id}`,
    `${name ?? (topic_id === 1 ? 'General' : `تاپیک ${topic_id}`)} · ${topic_id} · ${chat_id}`]);
}

function taxonomyManager(data) {
  const { topics, subjects } = catalog.taxonomy;
  const known = telegramTopicOptions(data.known_topics ?? []);
  function editor(type, row) {
    const isTopic = type === 'topics';
    const form = el('form');
    const name = input('name', row?.name);
    name.required = true;
    name.maxLength = 70;
    form.append(field('نام', name));
    const parent = select('parent', [['', 'تاپیک اصلی'], ...topics.filter(({ active, parent_id }) => active && parent_id === null)
      .map(({ id, name }) => [id, name])], String(row?.parent_id ?? ''));
    parent.disabled = Boolean(row);
    const chat = input('chat', row?.chat_id);
    const thread = input('thread', row?.thread_id);
    if (isTopic) {
      const picker = select('seen', [['', 'انتخاب تاپیک دیده‌شده'], ...known]);
      picker.addEventListener('change', () => {
        if (picker.value) [chat.value, thread.value] = picker.value.split(':');
      });
      form.append(field('والد', parent), field('تاپیک متناظر در تلگرام', picker),
        field('شناسهٔ تاپیک یا لینک خصوصی آن', thread), field('شناسهٔ گروه، در صورت نیاز', chat));
    }
    const submit = el('button', 'ذخیره', { class: 'primary', type: 'submit' });
    form.append(submit);
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      void run(async () => {
        const fields = { name: name.value };
        if (isTopic) {
          const link = /^https:\/\/t\.me\/c\/(\d+)\/(\d+)(?:\/\d+)?(?:\?[^#\s]*)?$/u.exec(thread.value.trim());
          const threadId = link?.[2] ?? thread.value.trim();
          const chatId = link ? String(-(1e12 + Number(link[1]))) : chat.value.trim();
          if (threadId && !/^[1-9]\d*$/.test(threadId) || chatId && !/^-[1-9]\d*$/.test(chatId)) {
            throw new Error('شناسهٔ تاپیک یا گروه معتبر نیست.');
          }
          Object.assign(fields, { parent_id: Number(parent.value) || null, chat_id: Number(chatId) || null, thread_id: Number(threadId) || null });
        }
        await api(`taxonomy/${type}${row ? `/${row.id}` : ''}`, row ? 'PATCH' : 'POST', fields);
        catalog = await api('session');
        dialog.close();
        await load();
        notice('ذخیره شد.');
      }, submit, $('#dialog-notice'));
    });
    openDialog(isTopic ? 'تاپیک' : 'موضوع', form);
  }
  const section = (type, title, rows) => make('section', [
    make('div', [el('h2', title), button(type === 'topics' ? 'افزودن تاپیک' : 'افزودن موضوع', () => editor(type))], { class: 'page-header' }),
    ...(rows.length ? [table(['عنوان', ''], rows.map((row) => [
      [row.name, topics.find(({ id }) => id === row.parent_id)?.name, row.thread_id ? `#${row.thread_id}` : null].filter(Boolean).join(' · '),
      make('div', [button('ویرایش', () => editor(type, row)), button('حذف', async () => {
        if (!confirm(`«${row.name}» از گزینه‌های فعال برداشته شود؟`)) return;
        await api(`taxonomy/${type}/${row.id}`, 'DELETE');
        catalog = await api('session');
        await load();
        notice('از گزینه‌های فعال برداشته شد.');
      }, 'danger'), ...(type === 'topics' && row.thread_id > 1 ? [button('همگام‌سازی نام در تلگرام', async () => {
        await api(`taxonomy/topics/${row.id}/sync-name`, 'POST');
        notice('نام تاپیک در تلگرام هماهنگ شد.');
      })] : [])], { class: 'actions' }),
    ]))] : []),
  ], { class: 'card stack' });
  return make('div', [section('topics', 'تاپیک‌های اصلی و فرعی', topics.filter(({ active }) => active)),
    section('subjects', 'موضوعات', subjects.filter(({ active }) => active))], { class: 'stack' });
}

function settingsForm(data, topicSettings) {
  const form = el('form');
  for (const [group, entries] of topicSettings ? [] : configGroups) {
    const controls = Object.entries(entries).map(([key, label]) => {
      if (configChoices[key]) return field(label, select(key, configChoices[key], data.values[key]));
      if (key === 'MESSAGE_CLEANUP_INTERVAL_DAYS' || key === 'MESSAGE_RETENTION_DAYS') {
        const days = input(key, data.values[key], 'number');
        days.min = '1';
        days.max = '180';
        days.required = true;
        return field(label, days);
      }
      return field(label, input(key, data.values[key]));
    });
    const section = make('section', [el('h2', group), make('div', controls, { class: 'columns' })], { class: 'card stack' });
    if (group === 'دیتابیس') section.append(el('p', 'پاک‌سازی فقط حافظهٔ موقت پیام‌های تلگرام را دربر می‌گیرد. منابع ثبت‌شده در کتابخانه محفوظ می‌مانند.', { class: 'muted' }));
    form.append(section);
  }
  const mapping = JSON.parse(data.values.TOPIC_MAPPING || '{}');
  const labels = JSON.parse(data.values.CATEGORY_LABELS || '{}');
  const topics = Object.entries(catalog.categories);
  if (topicSettings) {
    const known = telegramTopicOptions(data.known_topics ?? []);
    const scope = select('TOPIC_SCOPE', [['all', 'همهٔ تاپیک‌های گروه‌های مجاز'], ['selected', 'فقط تاپیک‌های انتخاب‌شده']], data.values.TOPIC_SCOPE);
    const allowed = input('DISCUSSION_TOPIC_IDS', data.values.DISCUSSION_TOPIC_IDS);
    const addTopic = select('add-topic', [['', 'انتخاب تاپیک دیده‌شده'], ...known]);
    addTopic.removeAttribute('name');
    addTopic.addEventListener('change', () => {
      if (addTopic.value) allowed.value = [...new Set([...allowed.value.split(',').map((value) => value.trim()).filter(Boolean),
        addTopic.value.split(':')[1]])].join(',');
      addTopic.value = '';
    });
    const selection = make('div', [field('شناسهٔ تاپیک‌های فعال، با ویرگول', allowed),
      field('افزودن از تاپیک‌های دیده‌شده', addTopic)], { class: 'columns' });
    selection.hidden = scope.value === 'all';
    scope.addEventListener('change', () => { selection.hidden = scope.value === 'all'; });
    form.append(make('section', [el('h2', 'فعالیت بات در تاپیک‌ها'), field('محدودهٔ فعالیت', scope), selection,
      field('شناسهٔ تاپیک‌های داخلی، با ویرگول', input('INTERNAL_TOPIC_IDS', data.values.INTERNAL_TOPIC_IDS)),
      field('مقصدهای انتشار خودکار (گروه:تاپیک، جداشده با ویرگول)',
        input('AUTO_PUBLISH_DESTINATIONS', data.values.AUTO_PUBLISH_DESTINATIONS))], { class: 'card stack' }));
    form.append(make('details', [el('summary', 'نگاشت‌های قبلی دسته‌ها'),
    el('p', 'برای هر دسته یک مقصد انتخاب کنید. اگر تاپیکی در فهرست نیست، در همان تاپیک /topic@DevYar_bot را بفرستید و شناسه‌ها را وارد کنید. گروه خالی یعنی همان گروه مبدأ.', { class: 'muted' }),
    ...topics.map(([key, label]) => {
      const current = typeof mapping[key] === 'number' ? { thread_id: mapping[key] } : mapping[key] ?? {};
      const thread = input(`topic-${key}`, current.thread_id);
      const chat = input(`chat-${key}`, current.chat_id);
      const picker = select('known-topic', [['', 'انتخاب مقصد دیده‌شده'], ...known]);
      picker.removeAttribute('name');
      picker.value = current.chat_id && current.thread_id ? `${current.chat_id}:${current.thread_id}` : '';
      picker.addEventListener('change', () => {
        if (picker.value) [chat.value, thread.value] = picker.value.split(':');
      });
      return make('div', [field(label, input(`label-${key}`, labels[key] ?? label)),
        field('مقصد دیده‌شده', picker), field('شناسهٔ تاپیک یا لینک خصوصی', thread),
        field('شناسهٔ گروه مقصد', chat),
        field('انتشار', select(`enabled-${key}`, [['true','فعال'],['false','غیرفعال']], String(current.enabled !== false))),
      ], { class: 'columns topic-config' });
    }),
    ], { class: 'card stack' }));
  }
  const save = el('button', 'ذخیرهٔ تنظیمات', { type: 'submit', class: 'primary' });
  form.append(save);
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    void run(async () => {
      const values = Object.fromEntries(new FormData(form));
      const target = {};
      const names = { ...labels };
      for (const [key] of topicSettings ? topics : []) {
        const name = `topic-${key}`;
        const raw = values[name].trim();
        const link = /^https:\/\/t\.me\/c\/(\d+)\/(\d+)(?:\/\d+)?(?:\?[^#\s]*)?$/u.exec(raw);
        const id = link?.[2] ?? raw;
        const chat = link ? String(-(1e12 + Number(link[1]))) : values[`chat-${key}`].trim();
        if (id && !/^[1-9]\d*$/.test(id)) throw new Error(`شناسهٔ تاپیک ${catalog.categories[key]} معتبر نیست.`);
        if (chat && !/^-[1-9]\d*$/.test(chat)) throw new Error('شناسهٔ گروه مقصد معتبر نیست.');
        if (id) target[key] = { thread_id: Number(id), ...(chat ? { chat_id: Number(chat) } : {}), enabled: values[`enabled-${key}`] === 'true' };
        if (values[`label-${key}`].trim() !== catalog.categories[key]) names[key] = values[`label-${key}`].trim();
        for (const field of [name, `chat-${key}`, `enabled-${key}`, `label-${key}`]) delete values[field];
      }
      if (topicSettings) {
        values.TOPIC_MAPPING = JSON.stringify(target);
        values.CATEGORY_LABELS = JSON.stringify(names);
      }
      const updated = await api('settings', 'PUT', { values, revision: data.revision });
      catalog = await api('session');
      settingsForm({ ...updated, known_topics: data.known_topics }, topicSettings); notice('تنظیمات ذخیره و اعمال شد.');
    }, save);
  });
  content.replaceChildren(...(topicSettings ? [make('div', [taxonomyManager(data), form], { class: 'stack' })] : [form]));
}

function users(data, invites) {
  const roles = { owner: 'مالک', admin: 'مدیر', contributor: 'مشارکت‌کننده با دسترسی بازبینی در تلگرام', guest: 'بدون مجوز' };
  const rows = data.items.map((row) => {
    const role = select('role', Object.entries(roles).filter(([key]) => key !== 'owner'), row.role);
    const active = select('active', [['1','فعال'],['0','غیرفعال']], String(row.active));
    return [String(row.telegram_id), row.name || row.username || '—', row.role === 'owner' ? 'مالک' : role,
      row.role === 'owner' ? 'فعال' : active, row.role === 'owner' ? '—' :
        button('ذخیره', async () => {
          await api(`users/${row.telegram_id}`, 'PATCH', { role: role.value, active: active.value === '1' });
          await load(); notice('دسترسی کاربر به‌روز شد.');
        })];
  });
  const hours = input('hours', '24', 'number');
  const uses = input('uses', '1', 'number');
  const issued = el('output', '', { dir:'ltr', 'aria-live':'polite' });
  const invitation = make('section', [el('h2','دعوت‌نامه'), make('div', [field('اعتبار (ساعت)', hours),
    field('تعداد استفاده', uses), button('ساخت کد', async () => {
      const result = await api('invites', 'POST', { hours:Number(hours.value), uses:Number(uses.value) });
      invites.items = (await api('invites')).items;
      users(data, invites);
      $('#new-invite').textContent = result.code;
      notice('کد را خصوصی به کاربر بدهید. این مقدار فقط یک بار نمایش داده می‌شود.');
    }, 'primary')], { class:'split' }), issued], { class:'card stack' });
  issued.id = 'new-invite';
  const inviteRows = invites.items.map((row) => [
    row.id.slice(0,8), String(row.remaining), date(row.expires_at), row.revoked_at ? 'لغوشده' : String(date(row.created_at)),
    row.revoked_at ? '—' : button('لغو', async () => {
      await api(`invites/${row.id}`, 'DELETE');
      await load(); notice('دعوت لغو شد.');
    }, 'danger'),
  ]);
  content.replaceChildren(make('div', [table(['شناسهٔ تلگرام','نام','نقش','دسترسی',''], rows), invitation,
    table(['شناسهٔ دعوت','مانده','انقضا','ساخت',''], inviteRows)], { class:'stack' }));
}

function tagLibrary(data) {
  const from = input('from');
  const to = input('to');
  const query = input('q', '', 'search');
  const rows = el('div');
  function display(values) {
    rows.replaceChildren(table(['تگ','تعداد منابع',''], values.items.map(({ tag, total }) =>
      [el('bdi', tag), String(total), button('انتخاب', () => { from.value = tag; })])));
  }
  display(data);
  const bar = make('div', [field('جست‌وجوی تگ', query),
    button('جست‌وجو', async () => display(await api(`tags?${new URLSearchParams({ q: query.value })}`)))], { class:'split' });
  const merge = make('section', [el('h2','ادغام یا تغییر نام تگ'), field('تگ فعلی', from), field('تگ مقصد', to),
    button('بررسی ادغام', async () => {
      const input = { from:from.value, to:to.value };
      const result = await api('tags/merge', 'POST', input);
      if (!result.affected || !confirm(`${result.affected} منبع تغییر می‌کند. ادغام انجام شود؟`)) {
        notice(`${result.affected} منبع یافت شد.`);
        return;
      }
      await api('tags/merge', 'POST', { ...input, apply:true, expected:result.affected });
      await load(); notice('تگ‌ها به‌روز شدند.');
    })], { class:'card stack' });
  content.replaceChildren(make('div', [bar, rows, merge], { class:'stack' }));
}

function metrics(data) {
  const counts = Object.fromEntries(data.library.map((item) => [item.status, item.total]));
  const lastCheck = (probe) => probe ? `${probe.connected ? 'برقرار' : probe.error ?? 'ناموفق'} · ${date(probe.checked_at)}` : 'آزمون نشده';
  const monitor = make('div', [
    ['اتصال دیتابیس', data.database === 'ok' ? 'برقرار' : 'خطا'],
    ['پیام‌های موقت تلگرام', String(data.cache?.total ?? 0)],
    ['آخرین پیام', date(data.cache?.latest)],
    ['آخرین پاک‌سازی پیام‌های موقت', date(data.service_checks?.message_cleanup_at)],
    ['پیش‌نویس‌ها', String(counts.pending ?? 0)],
    ['تأیید شده', String(counts.approved ?? 0)],
    ['رد شده', String(counts.rejected ?? 0)],
    ['کل منابع', String(Object.values(counts).reduce((sum, item) => sum + item, 0))],
    ['در حال پردازش', String(data.processing.filter(({ state }) => ['retry','queued','processing'].includes(state))
      .reduce((sum, item) => sum + item.total, 0))],
    ['کاربران مجاز', String(data.authorized_users ?? 0)],
    ['خطاهای قطعی پردازش', String(data.failed?.processing ?? 0)],
    ['خطاها و ارسال‌های نامطمئن', String(data.failed?.publication ?? 0)],
    ['آخرین آزمون تلگرام', data.telegram_configured ? lastCheck(data.service_checks?.telegram) : 'تنظیم نشده'],
    ['آخرین آزمون هوش مصنوعی', data.ai_enabled && data.ai_configured ? lastCheck(data.service_checks?.ai) : 'غیرفعال یا ناقص'],
  ].map(([label, value]) => make('div', [el('p', label, { class: 'muted' }), el('strong', value)], { class: 'card metric' })), { class: 'grid' });
  const actions = make('div', [
    button('آزمون تلگرام', async () => {
      try {
        const result = await api('probe', 'POST', { service: 'telegram' });
        await load();
        notice(result.matches ? `وب‌هوک تأیید شد · ${result.pending} در صف · آخرین خطا: ${date(result.last_error_at)}` :
          result.connected ? 'تلگرام پاسخ داد. وب‌هوک برای آدرس دیگری ثبت شده است.' : 'وب‌هوک ثبت نشده است.', !result.connected);
      } catch (error) {
        await load();
        throw error;
      }
    }),
    button('آزمون Gemini / AI', async () => {
      const result = await api('probe', 'POST', { service: 'ai' });
      await load();
      notice(result.connected ? 'مدل برای نمونهٔ آزمایشی خلاصه ساخت.' : 'از مدل خلاصهٔ قابل استفاده دریافت نشد.', !result.connected);
    }),
    button('تازه‌سازی', load),
  ], { class: 'actions' });
  const errors = data.errors?.map((row) => [row.title, row.processing ?? '—', row.delivery ?? '—',
    button('بررسی', async () => resourceForm(await api(`resources/${row.id}`)))]) ?? [];
  content.replaceChildren(make('div', [monitor, actions, el('h2','خطاهای اخیر'),
    errors.length ? table(['منبع','پردازش','انتشار',''], errors) : el('p','خطای فعالی ثبت نشده است.', { class:'muted' })], { class: 'stack' }));
}

enter().catch((error) => { loginScreen(); if (error.message !== 'ابتدا وارد پنل شوید.') notice(error.message, true, $('#login-notice')); });
