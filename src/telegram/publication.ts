import type { Store } from '../db/store.ts';
import type { Settings } from '../config.ts';
import { clipped, now, type Resource } from '../core/model.ts';
import { sentId, TelegramClient, TelegramFailure } from './client.ts';

export async function publish(store: Store, resource: Resource, client: TelegramClient, config: Settings) {
  const telegram = resource.metadata.telegram;
  const queue = telegram?.publication;
  if (!telegram || !queue || resource.status !== 'approved' || resource.visibility !== 'shared') return;
  if (queue.status === 'sending' && (queue.claimed_at ?? 0) <= now() - 120) {
    await store.publication(resource, { ...queue, status: 'uncertain', error: 'interrupted_delivery' });
    return;
  }
  if (queue.status !== 'queued') return;
  const target = queue.target_topic_id;
  if (!target || !config.chats.has(telegram.chat_id) || config.internal.has(telegram.topic_id) ||
      ![...config.topics.values()].includes(target) || telegram.protected) {
    await store.publication(resource, { ...queue, status: 'skipped', error: 'source_or_target_restricted' });
    return;
  }
  let state = { ...queue, status: 'sending' as const, claimed_at: now(), error: undefined };
  let current = await store.publication(resource, state);
  if (!current) return;
  let message = state.message_id;
  try {
    if (!message) {
      message = telegram.topic_id === target ? telegram.root_id : sentId(await client.call('forwardMessage', {
        chat_id: telegram.chat_id, from_chat_id: telegram.chat_id, message_id: telegram.root_id, message_thread_id: target,
      }));
      state = { ...state, message_id: message };
      const saved = await store.publication(current, state);
      if (!saved) return;
      current = saved;
    }
    const text = clipped([
      '🤖 DevYar', resource.title, `نوع: ${resource.kind}`, resource.summary ?? '',
      resource.topics.slice(0, 8).map((tag) => `#${tag.replace(/[-.]/g, '_')}`).join(' '),
      `ثبت‌شده در کتابخانه DevYar\nID: ${resource.id}`,
    ].filter(Boolean).join('\n\n'), 3500);
    const infoId = sentId(await client.send(telegram.chat_id, target, text, message));
    await store.publication(current, { ...state, status: 'published', info_message_id: infoId });
  } catch (error) {
    const knownFailure = error instanceof TelegramFailure && !error.uncertain;
    await store.publication(current, { ...state, message_id: message, status: knownFailure ? 'failed' : 'uncertain',
      error: error instanceof TelegramFailure ? error.reason : 'interrupted_delivery' });
  }
}
