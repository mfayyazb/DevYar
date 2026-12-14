import type { Store } from '../db/store.ts';
import { normalize, topicName, uniqueTags } from '../core/extractor.ts';
import { now } from '../core/model.ts';
import { tagSql, tagVariants } from '../core/search.ts';
import { InputError, optionalString } from '../core/validator.ts';

export async function adminTags(store: Store, q: string) {
  const { results } = await store.db.prepare(`SELECT t.value AS tag, count(DISTINCT resources.id) AS total FROM resources,
    json_each(CASE WHEN pending_update IS NOT NULL THEN json_extract(pending_update,'$.topics') ELSE topics END) t
    WHERE (?='' OR instr(${tagSql('t.value')},?)>0)
    GROUP BY t.value ORDER BY total DESC, tag LIMIT 150`).bind(q, normalize(q)).all<{ tag: string; total: number }>();
  return results;
}

export async function mergeTags(store: Store, body: Record<string, unknown>, apply: boolean) {
  const from = optionalString(body.from, 48, 'تگ مبدأ');
  const to = optionalString(body.to, 48, 'تگ مقصد');
  if (!from || !to || !uniqueTags([from]).length || !uniqueTags([to]).length ||
      topicName(from) === topicName(to) && from === to) throw new InputError('تگ‌های مبدأ و مقصد معتبر نیستند.');
  const variants = JSON.stringify(tagVariants(from));
  const old = `EXISTS(SELECT 1 FROM json_each(topics) WHERE ${tagSql('value')} IN (SELECT value FROM json_each(?1)))`;
  const pending = `EXISTS(SELECT 1 FROM json_each(pending_update,'$.topics') WHERE ${tagSql('value')} IN (SELECT value FROM json_each(?1)))`;
  const condition = `(${old} OR ${pending})`;
  const row = await store.db.prepare(`SELECT count(*) AS total FROM resources WHERE ${condition}`)
    .bind(variants).first<{ total: number }>();
  const total = row?.total ?? 0;
  if (!apply) return { affected: total };
  if (body.expected !== total) throw new InputError('تعداد منابع تغییر کرده. پیش‌نمایش تازه بگیرید.', 409);
  const update = (json: string) => `(SELECT json_group_array(tag) FROM
    (SELECT CASE WHEN ${tagSql('value')} IN (SELECT value FROM json_each(?1) UNION SELECT value FROM json_each(?5)) THEN ?2 ELSE value END AS tag,
      min(key) AS pos FROM json_each(${json}) GROUP BY tag ORDER BY pos))`;
  const result = await store.db.prepare(`UPDATE resources SET
    topics=CASE WHEN ${old} THEN ${update('resources.topics')} ELSE topics END,
    pending_update=CASE WHEN ${pending} THEN json_set(pending_update,'$.topics',json(${update("json_extract(resources.pending_update,'$.topics')")}))
      ELSE pending_update END,
    revision=revision+1, updated_at=?3 WHERE ${condition}
      AND (SELECT count(*) FROM resources WHERE ${condition})=?4`)
    .bind(variants, to, now(), total, JSON.stringify(tagVariants(to))).run();
  if (result.meta.changes !== total) throw new InputError('تعداد منابع تغییر کرده. دوباره بررسی کنید.', 409);
  return { affected: result.meta.changes };
}
