import type { Draft } from '../core/model.ts';

export function telegramLink(chat: number, topic: number, message: number) {
  const channel = -chat - 1_000_000_000_000;
  return channel > 0 ? `https://t.me/c/${channel}/${topic > 1 ? `${topic}/` : ''}${message}` : null;
}

export function sourceLinks(draft: Draft, limit = 5) {
  const telegram = draft.metadata.telegram;
  if (!telegram || telegram.protected) return [];
  const ids = [...new Set([telegram.root_id, ...draft.source_message_ids])];
  return ids.slice(0, limit).map((id) => telegramLink(telegram.chat_id, telegram.topic_id, id))
    .filter((link): link is string => link !== null);
}
