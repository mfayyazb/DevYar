import { analyze } from '../ai/provider.ts';
import type { Env, Settings } from '../config.ts';
import { botRole } from '../core/membership.ts';
import { now, type Draft, type Processing, type Resource } from '../core/model.ts';
import { publicationFor } from '../core/resources.ts';
import type { Store } from '../db/store.ts';
import type { TelegramClient } from './client.ts';
import { publish } from './publication.ts';
import { alertOperator } from './alerts.ts';
import { taxonomy, taxonomyForSource } from '../core/taxonomy.ts';

export function readyDraft(draft: Draft, mode: Settings['approval']): Draft {
  return { ...draft, metadata: { ...draft.metadata, processing: { state: 'ready', mode, attempts: 1, next_at: 0 } } };
}

export async function finishCapture(store: Store, resource: Resource, env: Env, config: Settings, client?: TelegramClient) {
  const task = resource.metadata.processing;
  if (!task || task.next_at > now() || resource.status !== 'pending') return null;
  if (task.state === 'ready') return approveCapture(store, resource, task, config, client);
  if (!['queued','retry','processing'].includes(task.state)) return null;
  const attempts = task.attempts + 1;
  const working: Processing = { ...task, state: 'processing', attempts, next_at: now() + 120 };
  const claimed = await store.stage(resource, { ...resource, metadata: { ...resource.metadata, processing: working } });
  if (!claimed) return null;
  const result = await analyze(claimed, env, claimed.visibility === 'internal',
    undefined, Boolean(claimed.metadata.telegram?.explicit_category), taxonomyForSource(await taxonomy(store.db), claimed, config));
  const error = result.error ?? (result.draft === claimed ? 'ai_unavailable' : undefined);
  const retry = error && result.retry && attempts < 3;
  const processing: Processing = { ...working, mode: config.approval === 'manual' ? 'manual' : task.mode,
    state: error ? retry ? 'retry' : 'failed' : 'ready',
    error, next_at: retry ? now() + 60 * attempts : 0 };
  const saved = await store.stage(claimed, { ...result.draft,
    metadata: { ...result.draft.metadata, processing } });
  if (!saved) return null;
  if (error) {
    if (client && !retry) await alertOperator(config, client, saved.id, error);
    return saved;
  }
  return approveCapture(store, saved, processing, config, client);
}

async function approveCapture(store: Store, saved: Resource, task: Processing, config: Settings, client?: TelegramClient) {
  if (task.mode !== 'automatic') return saved;
  if (config.approval !== 'automatic' || await botRole(store.db, config, Number(saved.submitted_by)) === 'guest' ||
      (await store.originCandidates(saved.id)).length > 0) {
    return store.stage(saved, { ...saved, metadata: { ...saved.metadata, processing: { ...task, mode: 'manual' } } });
  }
  const delivery = await publicationFor(saved, config, store.db, false, true);
  const approved = await store.review(saved, saved.submitted_by ?? 'auto', 'approve', delivery);
  if (!approved || !client) return approved;
  const source = approved.metadata.telegram;
  if (config.notice !== 'none' && source?.notice_command_id &&
      await store.claimPreview(source.chat_id, source.notice_command_id)) {
    if (config.notice === 'reaction') {
      await client.call('setMessageReaction', { chat_id: source.chat_id, message_id: source.notice_command_id,
        reaction: [{ type: 'emoji', emoji: '👍' }] }).catch(() => undefined);
    } else await client.send(source.chat_id, source.topic_id, 'در کتابخانه ثبت شد.', source.notice_command_id).catch(() => undefined);
  }
  if (delivery?.status === 'queued') await publish(store, approved, client, config);
  else if (delivery?.error?.startsWith('destination_')) await alertOperator(config, client, saved.id, delivery.error);
  return await store.resource(approved.id);
}
