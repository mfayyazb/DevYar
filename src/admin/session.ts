import { secretMatches, type Env } from '../config.ts';
import { InputError, jsonObject } from '../core/validator.ts';
import { now } from '../core/model.ts';

const name = '__Host-devyar-panel';
const duration = 8 * 3600;
const encoder = new TextEncoder();
const configured = (env: Env) => Boolean(env.PANEL_USERNAME && env.PANEL_PASSWORD && (env.PANEL_SESSION_KEY?.length ?? 0) >= 32);
const stamp = (value: string) => encoder.encode(value);
async function signature(env: Env, payload: string) {
  const key = await crypto.subtle.importKey('raw', stamp(env.PANEL_SESSION_KEY!), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const bytes = new Uint8Array(await crypto.subtle.sign('HMAC', key,
    stamp(JSON.stringify([name, env.PANEL_USERNAME, env.PANEL_PASSWORD, payload]))));
  return [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}
const cookie = (value: string, age: number) => `${name}=${value}; Path=/; Max-Age=${age}; Secure; HttpOnly; SameSite=Strict`;
export const clearSession = () => cookie('', 0);

export function requireOrigin(request: Request) {
  if (request.headers.get('origin') !== new URL(request.url).origin) throw new InputError('درخواست از مبدأ معتبر نیست.', 403);
}

export async function beginSession(request: Request, env: Env) {
  if (!configured(env)) throw new InputError('اطلاعات ورود پنل هنوز تنظیم نشده است.', 503);
  if (env.PANEL_LOGIN_LIMIT && !(await env.PANEL_LOGIN_LIMIT.limit({ key: request.headers.get('cf-connecting-ip') ?? 'local' })).success) {
    throw new InputError('تعداد تلاش‌ها زیاد است. یک دقیقه صبر کنید.', 429);
  }
  const data = await jsonObject(request, 3000);
  const [user, password] = await Promise.all([
    secretMatches(env.PANEL_USERNAME, typeof data.username === 'string' ? data.username : null),
    secretMatches(env.PANEL_PASSWORD, typeof data.password === 'string' ? data.password : null),
  ]);
  if (!user || !password) throw new InputError('نام کاربری یا رمز صحیح نیست.', 401);
  const payload = `${now() + duration}.${crypto.randomUUID()}`;
  return cookie(`${payload}.${await signature(env, payload)}`, duration);
}

export async function hasSession(request: Request, env: Env) {
  if (!configured(env)) return false;
  const session = (request.headers.get('cookie') ?? '').split(';').map((part) => part.trim())
    .find((part) => part.startsWith(`${name}=`))?.slice(name.length + 1);
  const match = /^(\d{10})\.([a-f0-9-]{36})\.([a-f0-9]{64})$/.exec(session ?? '');
  if (!match || Number(match[1]) <= now()) return false;
  return secretMatches(await signature(env, `${match[1]}.${match[2]}`), match[3]);
}
