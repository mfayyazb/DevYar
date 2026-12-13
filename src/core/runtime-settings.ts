import { settings, type Env } from '../config.ts';
import { now } from './model.ts';
import { InputError, object } from './validator.ts';

const numeric = {
  MESSAGE_RETENTION_DAYS: [30, 1, 180], CONTEXT_MAX_MESSAGES: [40, 2, 80], CONTEXT_MAX_CHARS: [24000, 256, 48000],
  AI_TIMEOUT_MS: [2500, 100, 8000], AI_MAX_INPUT_CHARS: [8000, 100, 16000], AI_MAX_OUTPUT_TOKENS: [300, 64, 800],
} as const;
export const configDefaults = {
  BOT_USERNAME: 'DevYar_bot', ALLOWED_CHAT_IDS: '', ADMIN_IDS: '', TOPIC_MAPPING: '{}',
  DISCUSSION_TOPIC_IDS: '1', INTERNAL_TOPIC_IDS: '', MESSAGE_RETENTION_DAYS: '30',
  CONTEXT_MAX_MESSAGES: '40', CONTEXT_MAX_CHARS: '24000', AI_ENABLED: 'false',
  AI_BASE_URL: '', AI_MODEL: '', AI_TIMEOUT_MS: '2500', AI_MAX_INPUT_CHARS: '8000', AI_MAX_OUTPUT_TOKENS: '300',
} as const;
type ConfigKey = keyof typeof configDefaults;
type Overrides = Partial<Record<ConfigKey, string>>;
const configKeys = Object.keys(configDefaults) as ConfigKey[];
const listKeys = new Set(['ALLOWED_CHAT_IDS', 'ADMIN_IDS', 'DISCUSSION_TOPIC_IDS', 'INTERNAL_TOPIC_IDS']);
const aiHosts = new Set(['generativelanguage.googleapis.com', 'api.groq.com', 'openrouter.ai', 'api.cloudflare.com']);

export async function savedSettings(env: Env) {
  const record = await env.DB.prepare('SELECT overrides, revision, updated_at FROM app_settings WHERE id = 1')
    .first<{ overrides: string; revision: number; updated_at: number | null }>();
  const stored = JSON.parse(record?.overrides ?? '{}');
  const overrides: Overrides = {};
  for (const key of configKeys) if (typeof stored[key] === 'string') overrides[key] = stored[key];
  return { overrides, revision: record?.revision ?? 0, updated_at: record?.updated_at ?? null };
}

export async function runtimeEnv(env: Env): Promise<Env> {
  const { overrides } = await savedSettings(env);
  return { ...env, ...overrides };
}

export function configView(env: Env) {
  return Object.fromEntries(configKeys.map((key) => [key, env[key] ?? configDefaults[key]]));
}

export async function saveSettings(env: Env, raw: unknown, revision: unknown) {
  if (!Number.isSafeInteger(revision) || typeof revision !== 'number' || revision < 1) throw new InputError('نسخهٔ تنظیمات معتبر نیست.');
  const input = object(raw);
  const saved = await savedSettings(env);
  if (saved.revision !== revision) throw new InputError('تنظیمات تغییر کرده است. صفحه را تازه کنید.', 409);
  const overrides: Overrides = { ...saved.overrides };
  for (const [name, rawValue] of Object.entries(input)) {
    if (!Object.hasOwn(configDefaults, name) || typeof rawValue !== 'string' || rawValue.length > 2000) {
      throw new InputError('یکی از تنظیمات معتبر نیست.');
    }
    const key = name as ConfigKey;
    const value = rawValue.trim();
    if (listKeys.has(name) && value && value.split(',').some((item) => {
      const id = item.trim();
      return !/^-?[1-9]\d{0,15}$/.test(id) || !Number.isSafeInteger(Number(id)) ||
        (name === 'ALLOWED_CHAT_IDS' ? Number(id) >= 0 : Number(id) <= 0);
    })) throw new InputError(`شناسه‌های ${name} معتبر نیستند.`);
    if (name === 'BOT_USERNAME' && !/^@?[a-zA-Z0-9_]{5,32}$/.test(value)) throw new InputError('نام بات معتبر نیست.');
    if (name === 'AI_ENABLED' && !['true', 'false'].includes(value)) throw new InputError('وضعیت AI معتبر نیست.');
    if (name === 'AI_MODEL' && value && !/^[\w@./:-]{1,120}$/.test(value)) throw new InputError('نام مدل معتبر نیست.');
    if (name === 'AI_BASE_URL' && value) {
      let url: URL;
      try { url = new URL(value); } catch { throw new InputError('آدرس AI معتبر نیست.'); }
      if (url.protocol !== 'https:' || !aiHosts.has(url.hostname) || url.port || url.search || url.hash ||
          url.username || url.password) throw new InputError('آدرس باید HTTPS و متعلق به ارائه‌دهندهٔ مجاز AI باشد.');
    }
    if (Object.hasOwn(numeric, name)) {
      const [, min, max] = numeric[name as keyof typeof numeric];
      if (!/^\d+$/.test(value) || Number(value) < min || Number(value) > max) {
        throw new InputError(`${name} باید بین ${min} و ${max} باشد.`);
      }
    }
    overrides[key] = value;
  }
  const effective = { ...env, ...overrides };
  try { settings(effective); } catch { throw new InputError('نگاشت تاپیک‌ها معتبر نیست یا با تاپیک‌های گفتگو و داخلی تداخل دارد.'); }
  const update = await env.DB.prepare(`UPDATE app_settings SET overrides = ?, revision = revision + 1,
    updated_at = ? WHERE id = 1 AND revision = ?`).bind(JSON.stringify(overrides), now(), revision).run();
  if (update.meta.changes !== 1) throw new InputError('تنظیمات تغییر کرده است. صفحه را تازه کنید.', 409);
  return { values: configView(effective), revision: revision + 1 };
}
