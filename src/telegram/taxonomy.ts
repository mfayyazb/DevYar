import { positiveId } from '../core/model.ts';
import { archiveTaxonomyItem, saveTaxonomyItem, taxonomy } from '../core/taxonomy.ts';
import { InputError } from '../core/validator.ts';

export async function taxonomyCommand(db: D1Database, command: string, text: string, chat: number) {
  const type = command.startsWith('subject') ? 'subjects' : 'topics';
  const parts = text.split('|').map((part) => part.trim());
  if (command === 'topics' || command === 'subjects') {
    const catalog = await taxonomy(db);
    const rows = type === 'subjects' ? catalog.subjects.filter(({ active }) => active).map(({ id, name }) => `${id} · ${name}`) :
      catalog.topics.filter(({ active }) => active).map(({ id, name, parent_id, thread_id }) =>
        `${id} · ${name}${parent_id ? ` ↳ ${parent_id}` : ''}${thread_id ? ` → ${thread_id}` : ''}`);
    const help = type === 'subjects' ? '/subjectadd نام\n/subjectedit شناسه | نام\n/subjectdel شناسه' :
      '/topicadd نام | والد یا 0 | شناسه یا لینک تاپیک تلگرام\n/topicedit شناسه | نام | مقصد\n/topicdel شناسه';
    return [help, ...rows].join('\n');
  }
  const adding = command.endsWith('add');
  const id = adding ? undefined : Number(parts.shift());
  if (!adding && !positiveId(id)) throw new InputError('شناسهٔ معتبر وارد کنید.');
  if (command.endsWith('del') && id !== undefined) {
    await archiveTaxonomyItem(db, type, id);
    return 'از گزینه‌های فعال برداشته شد.';
  }
  const input: Record<string, unknown> = { name: parts.shift() };
  if (type === 'topics') {
    const parent = adding ? parts.shift() : undefined;
    if (parent) input.parent_id = parent === '0' ? null : Number(parent);
    const target = parts.shift();
    if (target === '-') {
      input.chat_id = null;
      input.thread_id = null;
    } else if (target) {
      const link = /^https:\/\/t\.me\/c\/(\d+)\/(\d+)(?:\/\d+)?(?:\?[^#\s]*)?$/u.exec(target);
      if (!link && !/^\d+$/.test(target)) throw new InputError('شناسه یا لینک تاپیک تلگرام معتبر نیست.');
      input.thread_id = Number(link?.[2] ?? target);
      input.chat_id = link ? -(1e12 + Number(link[1])) : chat < 0 ? chat : null;
      if (chat >= 0 && !link) throw new InputError('در چت خصوصی، لینک کامل تاپیک مقصد را بفرستید.');
    }
  }
  const row = await saveTaxonomyItem(db, type, input, id);
  return `ذخیره شد · ${row.id} · ${row.name}`;
}
