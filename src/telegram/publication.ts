import type { Store } from '../db/store.ts';
import { permitsAutoDestination, type Settings } from '../config.ts';
import { now, type Resource } from '../core/model.ts';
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
  const destination = await publicationTarget(resource, config, store.db);
  if (!target || !config.chats.has(telegram.chat_id) || destination?.topic !== target || destination.chat !== chat ||
      (queue.automatic && !permitsAutoDestination(config, chat, target))) {
    await store.publication(resource, { ...queue, status: 'skipped', error: 'source_or_target_restricted' });
    return;
  }
  let state = { ...queue, status: 'sending' as const, claimed_at: now(), error: undefined, attempts: (queue.attempts ?? 0) + 1 };
  const current = await store.publication(resource, state);
  if (!current) return;
  try {
    if (!state.message_id) {
      const sourceIds = telegram.album_ids?.includes(telegram.root_id)
        ? [...new Set(telegram.album_ids)].sort((a, b) => a - b) : [telegram.root_id];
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
    }
    await store.publication(current, { ...state, status: 'published' });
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
