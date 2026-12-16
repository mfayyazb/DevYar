import { canonicalKind, now, type Draft, type Message, type MessageMeta, type Publication, type Resource, type ResourceOrigin } from '../core/model.ts';

type JsonColumns = 'topics' | 'links' | 'source_message_ids' | 'metadata' | 'pending_update';
export type ResourceRow = Omit<Resource, JsonColumns | 'extras'> & Record<JsonColumns, string | null> & { extras: string; resolved_links: string };
type MessageRow = Omit<Message, 'metadata'> & { metadata: string };
const encode = JSON.stringify;
const parse = <T>(value: string | null, fallback: T): T => value === null ? fallback : JSON.parse(value);
export const readMessage = (row: MessageRow): Message => ({ ...row, metadata: parse<MessageMeta>(row.metadata, {}) });
function readDraft(draft: Omit<Draft, 'kind'> & { kind: string }): Draft {
  const { additional_kinds, ...metadata } = (draft.metadata ?? {}) as Draft['metadata'] & { additional_kinds?: unknown };
  const advertisement = metadata.advertisement || draft.kind === 'advertisement' ||
    (Array.isArray(additional_kinds) && additional_kinds.includes('advertisement'));
  return { ...draft, kind: canonicalKind(draft.kind) ?? 'idea', metadata: { ...metadata, advertisement: advertisement || undefined } };
}

export function readResource({ resolved_links, ...row }: ResourceRow): Resource {
  const draft = readDraft({ ...row, topics: parse(row.topics, []), links: parse(resolved_links, []),
    extras: parse(row.extras, {}), metadata: parse(row.metadata, {}), source_message_ids: parse(row.source_message_ids, []) });
  const pending = parse<Draft | null>(row.pending_update, null);
  return { ...row, ...draft, extras: draft.extras, channel: draft.channel ?? null, pending_update: pending && readDraft(pending) };
}

export const resourceColumns = `resources.*, (SELECT json_group_array(json_object('url', url, 'type', role,
  'label', label, 'is_primary', json(CASE is_primary WHEN 1 THEN 'true' ELSE 'false' END)))
  FROM (SELECT * FROM resource_links WHERE resource_id=resources.id ORDER BY id)) AS resolved_links`;
export const resourceSelect = `SELECT ${resourceColumns} FROM resources`;
export const resourceLinkSearch = `coalesce((SELECT group_concat(url || ' ' || coalesce(label,''), ' ')
  FROM resource_links WHERE resource_id=resources.id),'')`;
export const resourceChannelSearch = `coalesce((SELECT group_concat(channel, ' ')
  FROM resource_origins WHERE resource_id=resources.id),'')`;
const sharedMatch = `EXISTS (SELECT 1 FROM resource_links incoming JOIN resource_links matched ON matched.url_key=incoming.url_key
  WHERE incoming.resource_id=draft.id AND matched.resource_id=target.id
  AND incoming.role IN ('repository','website','demo','package','paper') AND matched.role IN ('repository','website','demo','package','paper'))`;
const canAttach = `draft.status='pending' AND draft.pending_update IS NULL AND draft.visibility='shared'
  AND target.status='approved' AND target.visibility='shared' AND target.id<>draft.id AND ${sharedMatch}`;

const contentColumns = 'title = ?, content = ?, summary = ?, kind = ?, category = ?, topics = ?, links = ?, source_message_ids = ?, metadata = ?, channel = coalesce(?, channel), extras = ?';
const reviewColumns = contentColumns.replace('metadata = ?', `metadata = json_patch(?, CASE
  WHEN json_extract(metadata, '$.telegram.publication') IS NULL THEN '{}'
  ELSE json_object('telegram', json_object('publication', json_extract(metadata, '$.telegram.publication'))) END)`);
const draftValues = (draft: Draft) => [
  draft.title, draft.content, draft.summary, draft.kind, draft.category,
  encode(draft.topics), encode(draft.links), encode(draft.source_message_ids), encode(draft.metadata), draft.channel ?? null, encode(draft.extras ?? {}),
];

export class Store {
  constructor(readonly db: D1Database) {}

  async resource(id: string) {
    const row = await this.db.prepare(`${resourceSelect} WHERE id = ?`).bind(id).first<ResourceRow>();
    return row && readResource(row);
  }

  async source(ref: string) {
    const row = await this.db.prepare(`${resourceSelect} WHERE id = (
      SELECT resource_id FROM resource_origins WHERE external_ref = ?)
    `).bind(ref).first<ResourceRow>();
    return row && readResource(row);
  }

  async telegramResource(chat: number, message: number) {
    const row = await this.db.prepare(`${resourceSelect} WHERE source = 'telegram'
      AND coalesce(json_extract(metadata, '$.telegram.publication.target_chat_id'), json_extract(metadata, '$.telegram.chat_id')) = ?
      AND (json_extract(metadata, '$.telegram.publication.message_id') = ?
        OR json_extract(metadata, '$.telegram.publication.info_message_id') = ?
        OR EXISTS(SELECT 1 FROM json_each(resources.metadata, '$.telegram.publication.forwarded_ids') WHERE value=?)) LIMIT 1`)
      .bind(chat, message, message, message).first<ResourceRow>();
    return row && readResource(row);
  }

  async previousContext(chat: number, topic: number, ids: number[]) {
    const row = await this.db.prepare(`${resourceSelect} WHERE source = 'telegram'
      AND json_extract(metadata, '$.telegram.chat_id') = ? AND json_extract(metadata, '$.telegram.topic_id') = ?
      AND EXISTS (SELECT 1 FROM json_each(resources.source_message_ids) ids
        JOIN json_each(?) incoming ON incoming.value = ids.value)
      ORDER BY created_at, id LIMIT 1`).bind(chat, topic, encode(ids)).first<ResourceRow>();
    return row && readResource(row);
  }

  async insert(draft: Draft, input: Pick<Resource, 'source' | 'source_ref' | 'submitted_by' | 'visibility'>) {
    const id = crypto.randomUUID();
    const time = now();
    await this.db.prepare(`INSERT INTO resources
      (id,title,content,summary,kind,category,topics,links,source_message_ids,metadata,channel,extras,
       source,source_ref,submitted_by,visibility,created_at,updated_at)
      SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM resource_origins WHERE external_ref=?)
      ON CONFLICT(source_ref) DO NOTHING`)
      .bind(id, ...draftValues(draft), input.source, input.source_ref, input.submitted_by, input.visibility, time, time,
        input.source_ref).run();
    const resource = await this.source(input.source_ref);
    if (!resource) throw new Error('Resource was not saved');
    return { resource, inserted: resource.id === id };
  }

  async origins(id: string) {
    const { results } = await this.db.prepare(`SELECT id,source,external_ref,message_url,original_message_url,channel,published_at,
      captured_at,captured_by,attribution_hint FROM resource_origins WHERE resource_id=? ORDER BY id`).bind(id).all<ResourceOrigin>();
    return results;
  }

  async originCandidates(id: string) {
    const { results } = await this.db.prepare(`SELECT target.id,target.title FROM resources draft, resources target
      WHERE draft.id=? AND ${canAttach} ORDER BY target.created_at,target.id LIMIT 3`)
      .bind(id).all<{ id: string; title: string }>();
    return results;
  }

  async attachOrigins(draft: Resource, target: string) {
    const [moved, removed] = await this.db.batch([
      this.db.prepare(`UPDATE resource_origins SET resource_id=? WHERE resource_id=? AND EXISTS (
        SELECT 1 FROM resources draft, resources target WHERE draft.id=? AND target.id=? AND draft.revision=? AND ${canAttach}
      )`).bind(target, draft.id, draft.id, target, draft.revision),
      this.db.prepare(`DELETE FROM resources WHERE id=? AND revision=? AND EXISTS (
        SELECT 1 FROM resource_origins WHERE external_ref=? AND resource_id=?
      )`).bind(draft.id, draft.revision, draft.source_ref, target),
    ]);
    return moved.meta.changes > 0 && removed.meta.changes > 0;
  }

  async stage(resource: Resource, draft: Draft) {
    // Delivery state belongs to the current approved snapshot.
    const time = now();
    const query = resource.status === 'approved'
      ? 'UPDATE resources SET pending_update = ?, updated_at = ?, revision = revision + 1 WHERE id = ? AND revision = ?'
      : `UPDATE resources SET ${contentColumns}, updated_at = ?, revision = revision + 1,
         status = 'pending', reviewed_at = NULL, reviewed_by = NULL WHERE id = ? AND revision = ?`;
    const values = resource.status === 'approved' ? [encode(draft)] : draftValues(draft);
    const result = await this.db.prepare(query).bind(...values, time, resource.id, resource.revision).run();
    return result.meta.changes > 0 ? this.resource(resource.id) : null;
  }

  async editApproved(resource: Resource, draft: Draft) {
    const result = await this.db.prepare(`UPDATE resources SET ${reviewColumns}, pending_update = NULL,
      revision = revision + 1, updated_at = ? WHERE id = ? AND revision = ? AND status = 'approved'`)
      .bind(...draftValues(draft), now(), resource.id, resource.revision).run();
    return result.meta.changes > 0 ? this.resource(resource.id) : null;
  }

  async review(resource: Resource, reviewer: string, decision: 'approve' | 'reject', publication?: Publication) {
    if (resource.status !== 'pending' && !resource.pending_update) return null;
    const draft: Draft = resource.pending_update ?? resource;
    const telegram = draft.metadata.telegram;
    const published = resource.metadata.telegram?.publication;
    const metadata = telegram ? {
      ...draft.metadata, telegram: { ...telegram, publication: published ?? publication },
    } : draft.metadata;
    const time = now();
    const keep = resource.status === 'approved' && decision === 'reject';
    const fields = decision === 'approve' ? `${reviewColumns},` : '';
    const reviewFields = keep ? '' : 'reviewed_by = ?, reviewed_at = ?,';
    const values = decision === 'approve' ? draftValues({ ...draft, metadata }) : [];
    const status = decision === 'approve' || keep ? 'approved' : 'rejected';
    const result = await this.db.prepare(`UPDATE resources SET ${fields} ${reviewFields}
      status = ?, pending_update = NULL, updated_at = ?, revision = revision + 1 WHERE id = ? AND revision = ?`)
      .bind(...values, ...(keep ? [] : [reviewer, time]), status, time, resource.id, resource.revision).run();
    return result.meta.changes > 0 ? this.resource(resource.id) : null;
  }

  messageStatement(message: Message) {
    return this.db.prepare(`INSERT INTO messages
      (chat_id,message_id,topic_id,reply_to_id,sender_id,sender_name,text,metadata,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(chat_id,message_id) DO UPDATE SET topic_id=excluded.topic_id,
        reply_to_id=excluded.reply_to_id, sender_id=excluded.sender_id, sender_name=excluded.sender_name,
        text=excluded.text, metadata=json_patch(excluded.metadata, json_object('preview_claimed',
          json_extract(messages.metadata, '$.preview_claimed'))), updated_at=excluded.updated_at
      WHERE coalesce(json_extract(excluded.metadata,'$.snapshot'), 0) = 0 AND
        (coalesce(json_extract(messages.metadata,'$.snapshot'), 0) = 1 OR messages.updated_at < excluded.updated_at)`)
      .bind(message.chat_id, message.message_id, message.topic_id, message.reply_to_id, message.sender_id,
        message.sender_name, message.text, encode(message.metadata), message.created_at, message.updated_at);
  }

  topicStatement(chat: number, topic: number, time: number, name?: string) {
    return this.db.prepare(`INSERT INTO telegram_topics(chat_id,topic_id,name,last_seen,name_updated_at) VALUES(?,?,?,?,?)
      ON CONFLICT(chat_id,topic_id) DO UPDATE SET last_seen=max(telegram_topics.last_seen,excluded.last_seen),
        name=CASE WHEN excluded.name_updated_at>=coalesce(telegram_topics.name_updated_at,0) THEN excluded.name ELSE telegram_topics.name END,
        name_updated_at=max(coalesce(telegram_topics.name_updated_at,0),coalesce(excluded.name_updated_at,0))
      WHERE excluded.last_seen>=telegram_topics.last_seen+3600 OR
        excluded.name_updated_at>=coalesce(telegram_topics.name_updated_at,0)`)
      .bind(chat, topic, name ?? null, time, name ? time : null);
  }

  async message(chat: number, id: number) {
    const row = await this.db.prepare('SELECT * FROM messages WHERE chat_id = ? AND message_id = ?')
      .bind(chat, id).first<MessageRow>();
    return row && readMessage(row);
  }

  async rememberPreview(chat: number, topic: number, message: number, preview: NonNullable<MessageMeta['preview']>) {
    const time = now();
    const metadata: MessageMeta = { service: true, command: true, preview };
    await this.db.prepare(`INSERT INTO messages(chat_id,topic_id,message_id,metadata,created_at,updated_at)
      VALUES(?,?,?,?,?,?) ON CONFLICT(chat_id,message_id) DO UPDATE SET metadata=excluded.metadata
      WHERE json_extract(messages.metadata,'$.preview.revision') IS NULL OR
        json_extract(messages.metadata,'$.preview.revision')<=json_extract(excluded.metadata,'$.preview.revision')`)
      .bind(chat, topic, message, encode(metadata), time, time).run();
  }

  async descendants(chat: number, topic: number, root: number, limit: number) {
    const { results } = await this.db.prepare(`WITH RECURSIVE tree(id) AS (
      SELECT ? UNION SELECT m.message_id FROM tree
      JOIN messages m ON m.chat_id = ? AND m.topic_id = ? AND m.reply_to_id = tree.id
      WHERE m.message_id > m.reply_to_id AND coalesce(json_extract(m.metadata, '$.service'), 0) = 0
      ORDER BY 1 LIMIT ?
    ) SELECT messages.* FROM tree JOIN messages ON messages.chat_id = ? AND messages.message_id = tree.id
      AND messages.topic_id = ? ORDER BY created_at, message_id`)
      .bind(root, chat, topic, limit, chat, topic).all<MessageRow>();
    return results.map(readMessage);
  }

  async claimPreview(chat: number, message: number) {
    const result = await this.db.prepare(`UPDATE messages SET metadata = json_set(metadata, '$.preview_claimed', json('true'))
      WHERE chat_id = ? AND message_id = ? AND json_extract(metadata, '$.preview_claimed') IS NULL`)
      .bind(chat, message).run();
    return result.meta.changes === 1;
  }

  async album(chat: number, topic: number, mediaGroup: string) {
    const { results } = await this.db.prepare(`SELECT * FROM messages WHERE chat_id=? AND topic_id=?
      AND json_extract(metadata,'$.media_group')=? ORDER BY message_id LIMIT 10`).bind(chat, topic, mediaGroup).all<MessageRow>();
    return results.map(readMessage);
  }

  async processingJobs(time: number, limit: number) {
    const { results } = await this.db.prepare(`${resourceSelect} WHERE status='pending'
      AND (json_extract(metadata,'$.processing.state') IN ('queued','retry','processing')
        OR (json_extract(metadata,'$.processing.state')='ready' AND json_extract(metadata,'$.processing.mode')='automatic'))
      AND json_extract(metadata,'$.processing.next_at')<=? ORDER BY updated_at LIMIT ?`)
      .bind(time, limit).all<ResourceRow>();
    return results.map(readResource);
  }

  async ancestors(chat: number, topic: number, start: number, limit: number) {
    const { results } = await this.db.prepare(`WITH RECURSIVE chain(id,depth) AS (
      SELECT ?, 0 UNION ALL SELECT m.reply_to_id, depth + 1 FROM chain
      JOIN messages m ON m.chat_id = ? AND m.topic_id = ? AND m.message_id = chain.id
      WHERE m.reply_to_id < m.message_id AND depth < ?
        AND coalesce(json_extract(m.metadata, '$.service'), 0) = 0
    ) SELECT messages.* FROM chain JOIN messages ON messages.chat_id = ? AND messages.message_id = chain.id
       AND messages.topic_id = ? ORDER BY depth`).bind(start, chat, topic, limit, chat, topic).all<MessageRow>();
    return results.map(readMessage);
  }

  async expireMessages(time: number, retention: number, interval: number, revision: number) {
    const expiredBefore = time - retention;
    const cleanupDue = `id=1 AND revision=?
      AND coalesce(json_extract(service_checks, '$.message_cleanup_at'), 0) <= ?`;
    await this.db.batch([
      this.db.prepare(`DELETE FROM messages WHERE (chat_id,message_id) IN (
        SELECT chat_id,message_id FROM messages WHERE created_at < ?
        AND EXISTS (SELECT 1 FROM app_settings WHERE ${cleanupDue}) ORDER BY created_at LIMIT 5000
      )`).bind(expiredBefore, revision, time - interval),
      // Check the next batch on the next cron tick until this cleanup has caught up.
      this.db.prepare(`UPDATE app_settings SET service_checks=json_set(service_checks, '$.message_cleanup_at', ?)
        WHERE ${cleanupDue} AND NOT EXISTS (SELECT 1 FROM messages WHERE created_at < ?)`)
        .bind(time, revision, time - interval, expiredBefore),
    ]);
  }

  async publication(resource: Resource, next: Publication) {
    const previous = resource.metadata.telegram?.publication;
    if (!previous) return null;
    const result = await this.db.prepare(`UPDATE resources SET metadata = json_set(metadata, '$.telegram.publication', json(?))
      WHERE id = ? AND status = 'approved'
        AND json_extract(metadata, '$.telegram.publication') = json(?)`)
      .bind(encode(next), resource.id, encode(previous)).run();
    return result.meta.changes === 1 ? this.resource(resource.id) : null;
  }

  async publicationJobs(cutoff: number, limit: number) {
    const { results } = await this.db.prepare(`${resourceSelect} WHERE source = 'telegram' AND status = 'approved'
      AND visibility = 'shared' AND ((json_extract(metadata, '$.telegram.publication.status') = 'queued'
        AND coalesce(json_extract(metadata, '$.telegram.publication.next_at'),0)<=unixepoch())
      OR (json_extract(metadata, '$.telegram.publication.status') = 'sending'
        AND json_extract(metadata, '$.telegram.publication.claimed_at') < ?)) ORDER BY created_at LIMIT ?`)
      .bind(cutoff, limit).all<ResourceRow>();
    return results.map(readResource);
  }
}
