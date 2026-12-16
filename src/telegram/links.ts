import { positiveId, type Draft } from '../core/model.ts';

export function telegramLink(chat: number, topic: number, message: number) {
  const channel = -chat - 1_000_000_000_000;
  return channel > 0 ? `https://t.me/c/${channel}/${topic > 1 ? `${topic}/` : ''}${message}` : null;
}

export function forwardedMessageLink(value: unknown) {
  const origin = value as { type?: string; message_id?: unknown; chat?: { id?: unknown; username?: unknown } } | undefined;
  if (origin?.type !== 'channel' || !positiveId(origin.message_id)) return undefined;
  const username = origin.chat?.username;
  if (typeof username === 'string' && /^[a-z\d_]{3,32}$/iu.test(username)) return `https://t.me/${username}/${origin.message_id}`;
  const id = origin.chat?.id;
  return typeof id === 'number' && Number.isSafeInteger(id) ? telegramLink(id, 0, origin.message_id) ?? undefined : undefined;
}

export function sourceLinks(draft: Draft, limit = 5) {
  const telegram = draft.metadata.telegram;
  if (!telegram || telegram.protected) return [];
  const ids = [...new Set([telegram.root_id, ...draft.source_message_ids])];
  return ids.slice(0, limit).map((id) => telegramLink(telegram.chat_id, telegram.topic_id, id))
    .filter((link): link is string => link !== null);
}
