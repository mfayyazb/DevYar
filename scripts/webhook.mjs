const [action, endpoint] = process.argv.slice(2);
const token = process.env.TELEGRAM_BOT_TOKEN;
if (!token || !['status', 'set'].includes(action)) {
  console.error('Set TELEGRAM_BOT_TOKEN securely in the environment. Usage: npm run webhook -- status|set [https://worker/telegram/webhook]');
  process.exit(1);
}
const secret = process.env.TELEGRAM_WEBHOOK_SECRET;
const body = {};
if (action === 'set') {
  let url;
  try { url = new URL(endpoint); } catch { /* Invalid URL is handled below. */ }
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.search || url.hash ||
      url.pathname !== '/telegram/webhook' || !/^[A-Za-z0-9_-]{1,256}$/.test(secret ?? '')) {
    console.error('An HTTPS webhook endpoint and valid TELEGRAM_WEBHOOK_SECRET are required.');
    process.exit(1);
  }
  Object.assign(body, { url: url.href, secret_token: secret, drop_pending_updates: false,
    allowed_updates: ['message', 'edited_message', 'callback_query'] });
}
try {
  const response = await fetch(`https://api.telegram.org/bot${token}/${action === 'status' ? 'getWebhookInfo' : 'setWebhook'}`, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000),
    headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const result = await response.json();
  if (!result.ok) throw new Error();
  if (action === 'status') {
    console.log(JSON.stringify({ active: Boolean(result.result.url), pending_updates: result.result.pending_update_count,
      last_error_date: result.result.last_error_date ?? null }));
  } else console.log('Webhook configured. Pending updates were retained.');
} catch {
  console.error('Telegram could not confirm the requested operation.');
  process.exitCode = 1;
}
