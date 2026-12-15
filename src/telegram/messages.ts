import { clipped, isId, positiveId, type Attachment, type Entity, type Message } from '../core/model.ts';
import type { Settings } from '../config.ts';

type User = { id: number; is_bot?: boolean; username?: string; first_name?: string; last_name?: string };
type Chat = { id: number; type: string; is_forum?: boolean; title?: string };
type Media = Omit<Attachment, 'type' | 'message_id'>;
export type TelegramMessage = {
  chat: Chat; message_id: number; message_thread_id?: number; is_topic_message?: boolean;
  from?: User; sender_chat?: Chat; text?: string; caption?: string;
  entities?: Entity[]; caption_entities?: Entity[]; reply_to_message?: TelegramMessage; date: number; edit_date?: number;
  forward_origin?: unknown; has_protected_content?: boolean; external_reply?: unknown;
  media_group_id?: string;
  forum_topic_created?: { name?: unknown }; forum_topic_edited?: { name?: unknown }; forum_topic_closed?: unknown;
  forum_topic_reopened?: unknown; general_forum_topic_hidden?: unknown; general_forum_topic_unhidden?: unknown;
  document?: Media; photo?: Media[]; video?: Media; animation?: Media; voice?: Media; audio?: Media;
  video_note?: Media; sticker?: Media;
};
export type Callback = { id: string; from: User; data?: string; message?: TelegramMessage };

export const topicOf = (message: TelegramMessage) =>
  positiveId(message.message_thread_id) ? message.message_thread_id : message.chat?.is_forum ? 1 : 0;
export function topicNameOf(message: TelegramMessage) {
  const name = message.forum_topic_edited?.name ?? message.forum_topic_created?.name;
  return typeof name === 'string' && name.trim() ? clipped(name.trim(), 128) : undefined;
}
const system = (message: TelegramMessage) => Boolean(message.forum_topic_created || message.forum_topic_edited ||
  message.forum_topic_closed || message.forum_topic_reopened || message.general_forum_topic_hidden ||
  message.general_forum_topic_unhidden);
export const textOf = (message: TelegramMessage) => typeof message.text === 'string'
  ? message.text : typeof message.caption === 'string' ? message.caption : '';
const entitiesOf = (message: TelegramMessage) => (Array.isArray(message.text === undefined ? message.caption_entities : message.entities)
  ? message.text === undefined ? message.caption_entities! : message.entities! : [])
  .filter((entity) => entity && typeof entity.type === 'string' && Number.isSafeInteger(entity.offset) && entity.offset >= 0 &&
    positiveId(entity.length)).slice(0, 100)
  .map(({ type, offset, length, url }) => ({ type, offset, length, ...(typeof url === 'string' ? { url: clipped(url, 4096) } : {}) }));

export function mentioned(message: TelegramMessage, config: Settings) {
  const text = textOf(message);
  const mention = '@' + config.username;
  if (entitiesOf(message).some((entity) => entity.type === 'mention' &&
    text.slice(entity.offset, entity.offset + entity.length).toLowerCase() === mention)) return true;
  const username = config.username.replace(/[^a-z0-9_]/g, '');
  return Boolean(username) && new RegExp(`(?:^|\\s)@${username}(?![a-z0-9_])`, 'i').test(text);
}

function mediaOf(message: TelegramMessage): Attachment[] {
  const values: [string, Media | undefined][] = [
    ['document', message.document], ['photo', Array.isArray(message.photo) ? message.photo.at(-1) : undefined],
    ['video', message.video], ['animation', message.animation], ['audio', message.audio], ['voice', message.voice],
    ['video_note', message.video_note], ['sticker', message.sticker],
  ];
  return values.flatMap(([type, value]) => {
    if (typeof value?.file_id !== 'string' || value.file_id.length > 1024) return [];
    return [{ type, file_id: value.file_id,
      file_name: typeof value.file_name === 'string' ? clipped(value.file_name, 256) : undefined,
      file_unique_id: typeof value.file_unique_id === 'string' ? clipped(value.file_unique_id, 256) : undefined,
      mime_type: typeof value.mime_type === 'string' ? clipped(value.mime_type, 100) : undefined,
      file_size: positiveId(value.file_size) ? value.file_size : undefined }];
  });
}

export function cached(message: TelegramMessage, config: Settings, snapshot = false): Message {
  const topic = topicOf(message);
  const parent = message.reply_to_message;
  const replyTo = parent?.chat?.id === message.chat.id && positiveId(parent.message_id) &&
    (topicOf(parent) === topic || (!parent.message_thread_id && parent.is_topic_message === true)) && !system(parent) &&
    parent.message_id !== topic && parent.message_id < message.message_id ? parent.message_id : null;
  const sender = message.sender_chat?.title ?? [message.from?.first_name, message.from?.last_name].filter(Boolean).join(' ');
  const forward = message.forward_origin && JSON.stringify(message.forward_origin);
  return {
    chat_id: message.chat.id, message_id: message.message_id, topic_id: topic, reply_to_id: replyTo,
    sender_id: isId(message.sender_chat?.id) ? message.sender_chat.id : isId(message.from?.id) ? message.from.id : null,
    sender_name: typeof sender === 'string' && sender ? clipped(sender, 160) : null,
    text: clipped(textOf(message), 16384),
    created_at: message.date, updated_at: positiveId(message.edit_date) ? message.edit_date : message.date,
    metadata: {
      entities: entitiesOf(message), attachments: mediaOf(message),
      forward_origin: typeof forward === 'string' && forward.length <= 2500 ? message.forward_origin : undefined,
      protected: message.has_protected_content === true, snapshot: snapshot || undefined,
      media_group: typeof message.media_group_id === 'string' ? clipped(message.media_group_id, 64) : undefined,
      service: system(message) || undefined,
      command: mentioned(message, config) || /^\/[a-z_]+(?:@\w+)?(?:\s|$)/i.test(textOf(message)) || undefined,
    },
  };
}
