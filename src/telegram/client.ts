import { positiveId } from '../core/model.ts';

export class TelegramFailure extends Error {
  constructor(readonly uncertain: boolean, readonly reason: string) { super(reason); }
}
export type Keyboard = { text: string; callback_data: string }[][];

export class TelegramClient {
  constructor(readonly token: string, readonly fetcher = fetch) {}
  async call(method: string, args: Record<string, unknown>) {
    const token = this.token.trim();
    if (!/^\d+:[A-Za-z0-9_-]+$/.test(token)) throw new TelegramFailure(false, 'telegram_token_format');
    try {
      const result = await this.fetcher.call(globalThis, `https://api.telegram.org/bot${token}/${method}`, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(7000),
        headers: { 'content-type': 'application/json' }, body: JSON.stringify(args),
      });
      if (result.status >= 500) throw new TelegramFailure(true, 'telegram_server_error');
      const data = await result.json().catch(() => null) as {
        ok?: boolean; result?: unknown; error_code?: number; description?: string;
      } | null;
      if (!data?.ok) {
        const status = data?.error_code ?? result.status;
        if (status < 400) throw new TelegramFailure(true, 'telegram_unexpected_response');
        if (status === 400 && data?.description?.includes('message is not modified')) {
          throw new TelegramFailure(false, 'telegram_message_not_modified');
        }
        if (status === 400 && method === 'editForumTopic' && /TOPIC_NOT_MODIFIED|topic (?:is )?not modified/i.test(data?.description ?? '')) {
          return true;
        }
        if (method === 'editForumTopic' && /chat_admin_required|not enough rights|administrator rights|bot is not an administrator/i.test(data?.description ?? '')) {
          throw new TelegramFailure(false, 'telegram_topic_permission');
        }
        throw new TelegramFailure(!(status >= 400 && status < 500), `telegram_${status}`);
      }
      return data.result;
    } catch (error) {
      if (error instanceof TelegramFailure) throw error;
      throw new TelegramFailure(true, 'telegram_transport_error');
    }
  }
  async send(chat: number, topic: number, text: string, replyTo?: number, keyboard?: Keyboard) {
    return this.call('sendMessage', {
      chat_id: chat, ...(topic > 1 ? { message_thread_id: topic } : {}), text,
      ...(replyTo ? { reply_parameters: { message_id: replyTo } } : {}),
      ...(keyboard?.length ? { reply_markup: { inline_keyboard: keyboard } } : {}),
      link_preview_options: { is_disabled: true },
    });
  }
  async editText(chat: number, messageId: number, text: string, keyboard: Keyboard) {
    try {
      await this.call('editMessageText', {
        chat_id: chat, message_id: messageId, text, reply_markup: { inline_keyboard: keyboard },
        link_preview_options: { is_disabled: true },
      });
    } catch (error) {
      if (!(error instanceof TelegramFailure) || error.reason !== 'telegram_message_not_modified') throw error;
    }
  }
  async answer(id: string, text: string) {
    await this.call('answerCallbackQuery', { callback_query_id: id, text }).catch(() => undefined);
  }
}

export function sentId(result: unknown) {
  const id = (result as { message_id?: unknown } | null)?.message_id;
  if (!positiveId(id)) throw new TelegramFailure(true, 'telegram_missing_message_id');
  return id;
}
