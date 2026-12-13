import { isCategory, positiveId, type Category } from './core/model.ts';

export type Env = {
  DB: D1Database;
  ASSETS?: Fetcher;
  PANEL_LOGIN_LIMIT?: { limit(input: { key: string }): Promise<{ success: boolean }> };
  PANEL_USERNAME?: string; PANEL_PASSWORD?: string; PANEL_SESSION_KEY?: string;
  BOT_USERNAME?: string; ALLOWED_CHAT_IDS?: string; ADMIN_IDS?: string;
  TOPIC_MAPPING?: string; DISCUSSION_TOPIC_IDS?: string; INTERNAL_TOPIC_IDS?: string;
  MESSAGE_RETENTION_DAYS?: string; CONTEXT_MAX_MESSAGES?: string; CONTEXT_MAX_CHARS?: string;
  AI_ENABLED?: string; AI_BASE_URL?: string; AI_MODEL?: string; AI_API_KEY?: string;
  AI_TIMEOUT_MS?: string; AI_MAX_INPUT_CHARS?: string; AI_MAX_OUTPUT_TOKENS?: string;
  AI_ALLOW_INTERNAL?: string;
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
  const topics = new Map<Category, number>();
  const internal = ids(env.INTERNAL_TOPIC_IDS);
  const discussion = ids(env.DISCUSSION_TOPIC_IDS);
  for (const [category, topic] of Object.entries(mapping)) {
    if (!isCategory(category) || category === 'other' || !positiveId(topic) || topic === 1 ||
        [...topics.values()].includes(topic) || internal.has(topic) || discussion.has(topic)) {
      throw new Error('Invalid or overlapping TOPIC_MAPPING');
    }
    topics.set(category, topic);
  }
  return {
    username: (env.BOT_USERNAME || 'DevYar_bot').replace(/^@/, '').toLowerCase(),
    chats: ids(env.ALLOWED_CHAT_IDS), admins: ids(env.ADMIN_IDS), topics, discussion, internal,
    allowedTopics: new Set([...discussion, ...internal, ...topics.values()]),
    retention: boundedInt(env.MESSAGE_RETENTION_DAYS, 30, 1, 180) * 86400,
    maxMessages: boundedInt(env.CONTEXT_MAX_MESSAGES, 40, 2, 80),
    maxChars: boundedInt(env.CONTEXT_MAX_CHARS, 24000, 256, 48000),
  };
}
export type Settings = ReturnType<typeof settings>;

export async function secretMatches(expected: string | undefined, actual: string | null) {
  if (!expected || !actual || actual.length > 1024) return false;
  const encoder = new TextEncoder();
  const [a, b] = await Promise.all([expected, actual].map(async (value) =>
    new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(value)))));
  let mismatch = 0;
  for (let index = 0; index < a.length; index++) mismatch |= a[index] ^ b[index];
  return mismatch === 0;
}
