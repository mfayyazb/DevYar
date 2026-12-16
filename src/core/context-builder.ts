import { clipped, resourceCategories, type Attachment, type Category, type ContextPart, type Draft, type Message, type Resource } from './model.ts';
import { extract, isAdvertisement, linkIdentity } from './extractor.ts';
import type { Store } from '../db/store.ts';
import type { Settings } from '../config.ts';
import { forwardedMessageLink } from '../telegram/links.ts';

type Context = {
  root: number; topic: number; chat: number; complete: boolean;
  rows: Message[]; previous: Resource | null;
  albumIds?: number[];
};

export async function buildContext(store: Store, chat: number, topic: number, start: number, config: Settings): Promise<Context> {
  const chain = await store.ancestors(chat, topic, start, config.maxMessages);
  const tail = chain.findLast((item) => !item.metadata.service);
  const album = tail?.metadata.media_group ? await store.album(chat, topic, tail.metadata.media_group) : [];
  const earlier = await store.previousContext(chat, topic, [start, ...[...chain, ...album]
    .filter((item) => !item.metadata.service).map((item) => item.message_id)]);
  const root = earlier?.metadata.telegram?.root_id ?? album[0]?.message_id ?? tail?.message_id ?? start;
  const isMissing = !tail || tail.metadata.snapshot ||
    (tail.reply_to_id !== null && !chain.some((row) => row.message_id === tail?.reply_to_id));
  const rootExists = [...chain, ...album].some((row) => row.message_id === root && !row.metadata.snapshot);
  let complete = !isMissing && rootExists;
  const remaining = await store.descendants(chat, topic, root, config.maxMessages + 1);
  const rows = new Map<number, Message>();
  for (const row of [...remaining, ...chain, ...album]) {
    if (row.metadata.command || row.metadata.service) continue;
    rows.set(row.message_id, row);
    if (row.metadata.snapshot) complete = false;
  }
  if (rows.size > config.maxMessages) complete = false;
  return { root, topic, chat, complete, rows: [...rows.values()].sort((a, b) => a.created_at - b.created_at || a.message_id - b.message_id),
    previous: earlier, albumIds: album.length ? album.map((row) => row.message_id) : undefined };
}

export function contextDraft(context: Context, commandId: number, config: Settings, explicit?: Category) {
  const base = context.previous?.pending_update ?? context.previous;
  const baseMeta = base?.metadata.telegram;
  const oldParts = baseMeta?.parts ?? [];
  const content = base?.content ?? '';
  const parts = new Map<number, { part: ContextPart; text: string }>();
  for (const part of oldParts) parts.set(part.id, { part, text: content.slice(part.start, part.end) });
  let remaining = config.maxChars - content.length;
  let complete = context.complete;
  const accepted: Message[] = [];
  for (const row of context.rows) {
    const old = parts.get(row.message_id);
    const available = remaining + (old?.text.length ?? 0);
    const separator = !old && parts.size ? 2 : 0;
    if ((!old && parts.size >= config.maxMessages) || available < separator ||
        (old && row.text.length > available && !row.text.startsWith(old.text))) {
      complete = false;
      continue;
    }
    const text = clipped(row.text, Math.max(0, available - separator));
    if (text.length < row.text.length) complete = false;
    remaining = available - separator - text.length;
    parts.set(row.message_id, { part: {
      id: row.message_id, date: row.created_at, parent: row.reply_to_id ?? old?.part.parent ?? null,
      sender: row.sender_name, start: 0, end: 0,
    }, text });
    accepted.push({ ...row, text });
  }
  const ordered = [...parts.values()].sort((a, b) => a.part.date - b.part.date || a.part.id - b.part.id);
  let combined = '';
  for (const entry of ordered) {
    if (combined) combined += '\n\n';
    entry.part.start = combined.length;
    combined += entry.text;
    entry.part.end = combined.length;
  }
  const attachmentsById = new Map<string, Attachment>();
  for (const item of base?.metadata.attachments ?? []) attachmentsById.set(item.file_unique_id ?? item.file_id, item);
  for (const row of accepted) for (const item of row.metadata.attachments ?? []) {
    const key = item.file_unique_id ?? item.file_id;
    if (!attachmentsById.has(key) && attachmentsById.size >= 24) { complete = false; continue; }
    attachmentsById.set(key, { ...item, message_id: row.message_id });
  }
  const attachments = [...attachmentsById.values()];
  if (!combined.trim() && !attachments.length) return null;
  const snapshot = ordered.map(({ part, text }) => ({
    text, metadata: accepted.find((message) => message.message_id === part.id)?.metadata ?? {},
  }));
  const mappedCategories = [...config.destinations].filter(([key, target]) => key !== 'other' &&
    target.enabled && target.topic === context.topic && context.topic > 1 && (target.chat ?? context.chat) === context.chat);
  const category = mappedCategories.length === 1 ? mappedCategories[0][0] : undefined;
  const original = parts.get(context.root)?.text ?? '';
  if (!original.trim() && !attachments.length) return null;
  const { secondaryCategories, ...fields } = extract(snapshot, combined, attachments, explicit, category, original);
  const primary = explicit ?? base?.category ?? fields.category;
  const extraCategories = (base ? resourceCategories(base) : [fields.category, ...secondaryCategories])
    .filter((key) => key !== 'other' && key !== primary);
  const newLinks = new Map(fields.links.map((link) => [linkIdentity(link.url), link]));
  for (const link of base?.links ?? []) {
    const key = linkIdentity(link.url);
    if (newLinks.has(key) || newLinks.size < 40) newLinks.set(key, link);
  }
  const root = context.rows.find((row) => row.message_id === context.root);
  const origin = root?.metadata.forward_origin as
    { type?: string; date?: number; chat?: { username?: string; title?: string } } | undefined;
  const handle = origin?.chat?.username;
  const channel = origin?.type === 'channel' ? (typeof handle === 'string' && /^[a-z0-9_]{3,32}$/iu.test(handle) ?
    '@' + handle : typeof origin.chat?.title === 'string' ? clipped(origin.chat.title, 160) : null) : null;
  const attribution = !channel && /(?:^|\n)(@[a-z\d_]{3,32}(?:\s*~\s*[a-z\d_@.-]{1,48})?)\s*$/iu.exec(original)?.[1];
  const protectedContent = Boolean(baseMeta?.protected || accepted.some((row) => row.metadata.protected));
  const draft: Draft = { ...fields, content: original, extras: base?.extras,
    channel: channel ?? base?.channel ?? context.previous?.channel,
    title: base?.title ?? fields.title,
    summary: base?.summary ?? fields.summary,
    category: primary,
    kind: base?.metadata.kind_selected ? base.kind : fields.kind,
    topics: [...new Set([...(base?.topics ?? []), ...fields.topics])].slice(0, 30),
    links: [...newLinks.values()],
    source_message_ids: ordered.map(({ part }) => part.id),
    metadata: { ...base?.metadata, attachments, secondary_categories: extraCategories.length ? extraCategories : undefined,
      advertisement: (base?.metadata.advertisement || isAdvertisement(original)) || undefined, telegram: {
      chat_id: context.chat, topic_id: context.topic, root_id: context.root,
      parts: ordered.map(({ part }) => ({ ...part, start: 0, end: part.id === context.root ? original.length : 0 })),
      original_only: true, published_at: origin?.date ?? root?.created_at ?? baseMeta?.published_at,
      original_message_url: protectedContent ? undefined : forwardedMessageLink(origin) ?? baseMeta?.original_message_url,
      attribution_hint: attribution || baseMeta?.attribution_hint, context_complete: complete, notice_command_id: commandId,
      album_ids: context.albumIds ?? baseMeta?.album_ids,
      explicit_category: Boolean(explicit || category || baseMeta?.explicit_category),
      protected: protectedContent,
    } },
  };
  return { draft, contextText: combined };
}
