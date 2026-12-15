import { categories, isCategory, positiveId, type Category } from './core/model.ts';

export type Env = {
  DB: D1Database;
  ASSETS?: Fetcher;
  PANEL_LOGIN_LIMIT?: { limit(input: { key: string }): Promise<{ success: boolean }> };
  PANEL_USERNAME?: string; PANEL_PASSWORD?: string; PANEL_SESSION_KEY?: string;
  BOT_USERNAME?: string; ALLOWED_CHAT_IDS?: string; ADMIN_IDS?: string;
  TOPIC_MAPPING?: string; TOPIC_SCOPE?: string; DISCUSSION_TOPIC_IDS?: string; INTERNAL_TOPIC_IDS?: string;
  MESSAGE_RETENTION_DAYS?: string; MESSAGE_CLEANUP_INTERVAL_DAYS?: string;
  CONTEXT_MAX_MESSAGES?: string; CONTEXT_MAX_CHARS?: string;
  AI_ENABLED?: string; AI_BASE_URL?: string; AI_MODEL?: string; AI_API_KEY?: string;
  AI_TIMEOUT_MS?: string; AI_MAX_INPUT_CHARS?: string; AI_MAX_OUTPUT_TOKENS?: string;
  AI_ALLOW_INTERNAL?: string;
  APPROVAL_MODE?: string; CAPTURE_ENABLED?: string; PUBLISH_TELEGRAM?: string; PUBLISH_TAGS?: string;
  PUBLISH_SILENT?: string; PUBLISH_ADS?: string; PUBLISH_OTHER?: string; AUTO_PUBLISH_DESTINATIONS?: string;
  CAPTURE_NOTICE?: string; AI_LANGUAGE?: string;
  SYSTEM_CHAT_ID?: string; SYSTEM_THREAD_ID?: string; CATEGORY_LABELS?: string;
  TELEGRAM_BOT_TOKEN?: string; TELEGRAM_WEBHOOK_SECRET?: string;
  API_READ_TOKEN?: string; API_WRITE_TOKEN?: string; API_ADMIN_TOKEN?: string;
};

const ids = (value = '') => new Set(value.split(',').map((part) => part.trim())
  .filter((part) => /^-?[1-9]\d{0,15}$/.test(part) && Number.isSafeInteger(Number(part))).map(Number));
export function boundedInt(value: string | null | undefined, fallback: number, min: number, max: number) {
  if (!value || !/^\d+$/.test(value)) return fallback;
  return Math.min(max, Math.max(min, Number(value)));
}

export function settings(env: Env) {
  const mapping = JSON.parse(env.TOPIC_MAPPING || '{}') as Record<string, unknown>;
  if (!mapping || typeof mapping !== 'object' || Array.isArray(mapping)) throw new Error('Invalid TOPIC_MAPPING');
  const destinations = new Map<Category, { chat?: number; topic: number; enabled: boolean }>();
  const internal = ids(env.INTERNAL_TOPIC_IDS);
  const discussion = ids(env.DISCUSSION_TOPIC_IDS);
  const automaticDestinations = env.AUTO_PUBLISH_DESTINATIONS?.trim();
  const automatic = automaticDestinations ? new Set(automaticDestinations.split(',').map((item) => item.trim())) : null;
  if (automatic && [...automatic].some((item) => {
    const [chat, topic] = item.split(':').map(Number);
    return !/^-[1-9]\d*:[1-9]\d*$/.test(item) || !Number.isSafeInteger(chat) || !positiveId(topic) || topic === 1;
  })) throw new Error('Invalid AUTO_PUBLISH_DESTINATIONS');
  for (const [category, configured] of Object.entries(mapping)) {
    const target = typeof configured === 'number' ? { thread_id: configured } :
      configured as { thread_id?: unknown; chat_id?: number; enabled?: boolean } | null;
    const id = target?.thread_id;
    const chat = target?.chat_id;
    if (!isCategory(category) || !positiveId(id) ||
        (chat !== undefined && (!Number.isSafeInteger(chat) || chat >= 0)) ||
        (target?.enabled !== undefined && typeof target.enabled !== 'boolean') ||
        (chat === undefined && internal.has(id))) {
      throw new Error('Invalid TOPIC_MAPPING');
    }
    destinations.set(category, { chat, topic: id, enabled: target?.enabled !== false });
  }
  return {
    username: (env.BOT_USERNAME || 'DevYar_bot').replace(/^@/, '').toLowerCase(),
    chats: ids(env.ALLOWED_CHAT_IDS), admins: ids(env.ADMIN_IDS), destinations, internal, automatic,
    topicScope: env.TOPIC_SCOPE === 'selected' ? 'selected' as const : 'all' as const,
    allowedTopics: discussion,
    labels: { ...categories, ...JSON.parse(env.CATEGORY_LABELS || '{}') } as Record<Category, string>,
    retention: boundedInt(env.MESSAGE_RETENTION_DAYS, 7, 1, 180) * 86400,
    cleanupInterval: boundedInt(env.MESSAGE_CLEANUP_INTERVAL_DAYS, 7, 1, 180) * 86400,
    maxMessages: boundedInt(env.CONTEXT_MAX_MESSAGES, 40, 2, 80),
    maxChars: boundedInt(env.CONTEXT_MAX_CHARS, 24000, 256, 48000),
    approval: env.APPROVAL_MODE === 'automatic' ? 'automatic' as const : 'manual' as const,
    captureEnabled: env.CAPTURE_ENABLED !== 'false',
    publication: env.PUBLISH_TELEGRAM !== 'false',
    silent: env.PUBLISH_SILENT === 'true', ads: env.PUBLISH_ADS === 'true',
    publishOther: env.PUBLISH_OTHER === 'true',
    notice: env.CAPTURE_NOTICE === 'reaction' || env.CAPTURE_NOTICE === 'none' ? env.CAPTURE_NOTICE : 'message',
    systemChat: [...ids(env.SYSTEM_CHAT_ID)][0], systemThread: [...ids(env.SYSTEM_THREAD_ID)][0],
  };
}
export type Settings = ReturnType<typeof settings>;
export const permitsAutoDestination = (config: Settings, chat: number, topic: number) =>
  topic > 1 && (!config.automatic || config.automatic.has(`${chat}:${topic}`));

export async function secretMatches(expected: string | undefined, actual: string | null) {
  if (!expected || !actual || actual.length > 1024) return false;
  const encoder = new TextEncoder();
  const [a, b] = await Promise.all([expected, actual].map(async (value) =>
    new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(value)))));
  let mismatch = 0;
  for (let index = 0; index < a.length; index++) mismatch |= a[index] ^ b[index];
  return mismatch === 0;
}
