import { api, response } from './api/routes.ts';
import { panelApi } from './admin/routes.ts';
import { secretMatches, settings, type Env } from './config.ts';
import { now } from './core/model.ts';
import { InputError } from './core/validator.ts';
import { Store } from './db/store.ts';
import { mcp } from './mcp/server.ts';
import { TelegramClient, TelegramFailure } from './telegram/client.ts';
import { publish } from './telegram/publication.ts';
import { webhook } from './telegram/webhook.ts';
import { runtimeEnv, savedSettings } from './core/runtime-settings.ts';
import { finishCapture } from './telegram/processing.ts';

export default {
  async fetch(request: Request, env: Env) {
    const path = new URL(request.url).pathname;
    const store = new Store(env.DB);
    try {
      if ((path === '/' || path === '/admin') && request.method === 'GET') return Response.redirect(new URL('/admin/', request.url).href);
      if (path.startsWith('/admin/api/')) return await panelApi(request, env, store);
      if (path === '/health' && request.method === 'GET') {
        await env.DB.prepare('SELECT id FROM resources LIMIT 1').first();
        return response({ status: 'ok', database: 'd1' });
      }
      if (path === '/health/telegram' && request.method === 'GET') {
        const secret = request.headers.get('x-telegram-bot-api-secret-token');
        if (!await secretMatches(env.TELEGRAM_WEBHOOK_SECRET, secret)) return response({ error: 'Unauthorized' }, 401);
        if (!env.TELEGRAM_BOT_TOKEN) return response({ error: 'telegram_token_missing' }, 503);
        try {
          const bot = await new TelegramClient(env.TELEGRAM_BOT_TOKEN).call('getMe', {}) as { username?: string };
          if (bot?.username?.toLowerCase() !== settings(await runtimeEnv(env)).username) {
            return response({ error: 'telegram_bot_mismatch' }, 503);
          }
          return response({ status: 'ok', telegram: 'reachable' });
        } catch (error) {
          if (error instanceof TelegramFailure) return response({ error: error.reason }, 503);
          throw error;
        }
      }
      if (path === '/telegram/webhook') return await webhook(request, env, store);
      if (path.startsWith('/api/v1/')) return await api(request, env, store);
      if (path === '/mcp') return await mcp(request, env, store);
      return response({ error: 'Not found' }, 404);
    } catch (error) {
      if (error instanceof InputError) return response({ error: error.message }, error.status);
      // Avoid recording request bodies, secrets, SQL values or upstream URLs.
      console.error('DevYar request failed', path.startsWith('/api/v1/') ? 'api' : path);
      return response({ error: 'Service unavailable' }, 503);
    }
  },
  async scheduled(event: ScheduledController, env: Env) {
    const saved = await savedSettings(env);
    env = { ...env, ...saved.overrides };
    const config = settings(env);
    const store = new Store(env.DB);
    const time = now();
    const cleanupTime = Math.floor(event.scheduledTime / 1000);
    await store.expireMessages(cleanupTime, config.retention, config.cleanupInterval, saved.revision);
    const client = env.TELEGRAM_BOT_TOKEN ? new TelegramClient(env.TELEGRAM_BOT_TOKEN) : undefined;
    for (const job of await store.processingJobs(time, 4)) await finishCapture(store, job, env, config, client);
    if (!client) return;
    for (const job of await store.publicationJobs(time - 120, 4)) await publish(store, job, client, config);
  },
} satisfies ExportedHandler<Env>;
