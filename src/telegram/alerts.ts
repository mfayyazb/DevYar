import type { Settings } from '../config.ts';
import type { TelegramClient } from './client.ts';

export async function alertOperator(config: Settings, client: TelegramClient, resource: string, error: string) {
  if (!/^[a-z0-9_]{1,60}$/u.test(error)) return;
  console.warn('DevYar operation', { resource, error });
  if (config.systemChat) await client.send(config.systemChat, config.systemThread ?? 0,
    `⚙️ DevYar · ${error}\n${resource}`).catch(() => undefined);
}
