import type { Settings } from '../config.ts';
import { now, positiveId } from './model.ts';
import { InputError } from './validator.ts';

type User = { id: number; username?: string; first_name?: string; last_name?: string };
export type BotRole = 'owner' | 'admin' | 'contributor' | 'guest';
export const manages = (role: BotRole) => role === 'owner' || role === 'admin';
async function digest(code: string) {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(code)));
  return [...hash].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

export async function botRole(db: D1Database, config: Settings, id: number | undefined): Promise<BotRole> {
  if (!positiveId(id)) return 'guest';
  if (config.admins.has(id)) return 'owner';
  const role = await db.prepare('SELECT role FROM bot_users WHERE telegram_id = ? AND active = 1').bind(id).first('role');
  return role === 'admin' || role === 'contributor' ? role : 'guest';
}

export async function identify(db: D1Database, user: User, awaiting = false) {
  const time = now();
  await db.prepare(`INSERT INTO bot_users(telegram_id,name,username,awaiting_code,created_at,updated_at)
    VALUES(?,?,?,?,?,?) ON CONFLICT(telegram_id) DO UPDATE SET name=excluded.name,username=excluded.username,
    awaiting_code=CASE WHEN bot_users.active=1 AND bot_users.role='guest' THEN excluded.awaiting_code ELSE 0 END,
    updated_at=excluded.updated_at`)
    .bind(user.id, [user.first_name, user.last_name].filter(Boolean).join(' ').slice(0, 150),
      user.username?.slice(0, 64) ?? null, awaiting ? 1 : 0, time, time).run();
}

export async function awaitingInvite(db: D1Database, user: number) {
  return Boolean(await db.prepare(`SELECT 1 FROM bot_users WHERE telegram_id=? AND role='guest' AND active=1
    AND awaiting_code=1`).bind(user).first());
}

export async function redeemInvite(db: D1Database, user: number, raw: string) {
  const time = now();
  const attempt = await db.prepare(`UPDATE bot_users SET
    attempt_count=CASE WHEN attempt_window<=? THEN 1 ELSE attempt_count+1 END,
    attempt_window=CASE WHEN attempt_window<=? THEN ? ELSE attempt_window END
    WHERE telegram_id=? AND active=1 AND role='guest' AND awaiting_code=1
    AND (attempt_window<=? OR attempt_count<5)`).bind(time - 900, time - 900, time, user, time - 900).run();
  if (attempt.meta.changes !== 1) return 'limited';
  const code = raw.trim();
  if (!/^dy_[a-f0-9]{32}$/.test(code)) return 'invalid';
  const hash = await digest(code);
  const nonce = crypto.randomUUID();
  const [, activated] = await db.batch([
    db.prepare(`UPDATE bot_invites SET remaining=remaining-1,last_claim=?
      WHERE digest=? AND remaining>0 AND revoked_at IS NULL AND expires_at>?
      AND EXISTS(SELECT 1 FROM bot_users WHERE telegram_id=? AND role='guest' AND active=1 AND awaiting_code=1)`)
      .bind(nonce, hash, time, user),
    db.prepare(`UPDATE bot_users SET role='contributor',awaiting_code=0,attempt_count=0,updated_at=?
      WHERE telegram_id=? AND role='guest' AND active=1 AND EXISTS(SELECT 1 FROM bot_invites WHERE digest=? AND last_claim=?)`)
      .bind(time, user, hash, nonce),
  ]);
  return activated.meta.changes === 1 ? 'success' : 'invalid';
}

export async function createInvite(db: D1Database, hours: unknown, uses: unknown) {
  if (!positiveId(hours) || hours > 720 || !positiveId(uses) || uses > 100) throw new InputError('اعتبار یا تعداد استفادهٔ کد نامعتبر است.');
  const code = `dy_${crypto.randomUUID().replace(/-/g, '')}`;
  const id = crypto.randomUUID();
  const time = now();
  const expires = time + hours * 3600;
  await db.prepare('INSERT INTO bot_invites(id,digest,remaining,expires_at,created_at) VALUES(?,?,?,?,?)')
    .bind(id, await digest(code), uses, expires, time).run();
  return { id, code, expires_at: expires, remaining: uses };
}

export async function changeUser(db: D1Database, config: Settings, id: number, role: unknown, active: unknown) {
  if (config.admins.has(id)) throw new InputError('دسترسی مالک از این صفحه قابل تغییر نیست.', 409);
  if (!positiveId(id) || !['contributor','admin','guest'].includes(String(role)) || typeof active !== 'boolean') {
    throw new InputError('نقش یا وضعیت کاربر نامعتبر است.');
  }
  const result = await db.prepare('UPDATE bot_users SET role=?,active=?,awaiting_code=0,updated_at=? WHERE telegram_id=?')
    .bind(role, active ? 1 : 0, now(), id).run();
  if (result.meta.changes !== 1) throw new InputError('کاربر پیدا نشد.', 404);
}
