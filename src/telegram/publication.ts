import type { Store } from '../db/store.ts';
import type { Settings } from '../config.ts';
import { clipped, now, type Resource } from '../core/model.ts';
import { publicationTarget } from '../core/resources.ts';
import { sentId, TelegramClient, TelegramFailure } from './client.ts';
import { alertOperator } from './alerts.ts';

export async function publish(store: Store, resource: Resource, client: TelegramClient, config: Settings) {
  const telegram = resource.metadata.telegram;
  const queue = telegram?.publication;
  if (!telegram || !queue || resource.status !== 'approved' || resource.visibility !== 'shared') return;
  if (queue.status === 'sending' && (queue.claimed_at ?? 0) <= now() - 120) {
    if (await store.publication(resource, { ...queue, status: 'uncertain', error: 'interrupted_delivery' })) {
      await alertOperator(config, client, resource.id, 'interrupted_delivery');
    }
    return;
  }
  if (queue.status !== 'queued' || (queue.next_at ?? 0) > now()) return;
  const target = queue.target_topic_id;
  const chat = queue.target_chat_id ?? telegram.chat_id;
  const destination = publicationTarget(resource, config);
  if (!target || !config.chats.has(telegram.chat_id) || destination?.topic !== target || destination.chat !== chat) {
    await store.publication(resource, { ...queue, status: 'skipped', error: 'source_or_target_restricted' });
    return;
  }
  let state = { ...queue, status: 'sending' as const, claimed_at: now(), error: undefined, attempts: (queue.attempts ?? 0) + 1 };
  let current = await store.publication(resource, state);
  if (!current) return;
  try {
    if (!state.message_id) {
      const sourceIds = [...new Set([telegram.root_id, ...resource.source_message_ids, ...(telegram.album_ids ?? [])])].sort((a, b) => a - b);
      const to = { chat_id: chat, from_chat_id: telegram.chat_id, ...(target > 1 ? { message_thread_id: target } : {}),
        disable_notification: config.silent };
      const sent = chat === telegram.chat_id && target === telegram.topic_id ? sourceIds : sourceIds.length === 1 ?
        [sentId(await client.call('forwardMessage', { ...to, message_id: telegram.root_id }))] :
        (await client.call('forwardMessages', { ...to, message_ids: sourceIds }) as unknown[]).map(sentId);
      if (!sent.length) throw new TelegramFailure(false, 'telegram_nothing_forwarded');
      state = { ...state, message_id: sent[0], forwarded_ids: sent };
      if (sent.length !== sourceIds.length) {
        if (await store.publication(current, { ...state, status: 'uncertain', error: 'telegram_partial_forward' })) {
          await alertOperator(config, client, resource.id, 'telegram_partial_forward');
        }
        return;
      }
      if (config.publishTags) {
        const forwarded = await store.publication(current, state);
        if (!forwarded) return;
        current = forwarded;
      }
    }
    const text = clipped([resource.title,
      resource.topics.slice(0, 10).map((tag) => `#${tag.replace(/[^\p{L}\p{N}_]+/gu, '_')}`).join(' ')].join('\n'), 1000);
    const infoId = config.publishTags ? sentId(await client.call('sendMessage', {
      chat_id: chat, ...(target > 1 ? { message_thread_id: target } : {}), text,
      reply_parameters: { message_id: state.message_id }, disable_notification: config.silent,
    })) : state.info_message_id;
    await store.publication(current, { ...state, status: 'published', info_message_id: infoId });
  } catch (error) {
    const knownFailure = error instanceof TelegramFailure && !error.uncertain;
    const retry = knownFailure && error.reason === 'telegram_429' && state.attempts < 3;
    const reason = error instanceof TelegramFailure ? error.reason : 'interrupted_delivery';
    const changed = await store.publication(current, { ...state, status: retry ? 'queued' : knownFailure ? 'failed' : 'uncertain',
      next_at: retry ? now() + 60 * state.attempts : undefined,
      error: reason });
    if (changed && !retry) await alertOperator(config, client, resource.id, reason);
  }
}
