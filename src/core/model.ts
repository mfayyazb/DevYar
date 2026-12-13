export const kinds = ['repository', 'tool', 'library', 'website', 'skill', 'mcp', 'prompt', 'model',
  'template', 'tutorial', 'news', 'idea', 'other', 'unknown'] as const;
export const categories = {
  llm_coding: '💡 LLM & Coding',
  '3d_simulation': '🧊 3D & Simulation',
  video_audio: '🎬 Video & Audio',
  image_design: '🎨 Image & Design',
  tools_infrastructure: '🛠 Tools & Infrastructure',
  other: 'سایر',
} as const;
export const linkTypes = ['repository', 'website', 'documentation', 'demo', 'download',
  'package', 'video', 'paper', 'other'] as const;
export type Kind = typeof kinds[number];
export type Category = keyof typeof categories;
export type Link = { url: string; type: typeof linkTypes[number] };
export type Fields = { title: string; content: string; summary: string | null; kind: Kind; category: Category; topics: string[]; links: Link[] };
export type Attachment = { type: string; file_id: string; file_unique_id?: string; file_name?: string; mime_type?: string; file_size?: number; message_id?: number };
export type Entity = { type: string; offset: number; length: number; url?: string };
export type MessageMeta = {
  entities?: Entity[]; attachments?: Attachment[]; forward_origin?: unknown;
  protected?: boolean; snapshot?: boolean; service?: boolean; command?: boolean; preview_claimed?: boolean;
};
export type Message = {
  chat_id: number; message_id: number; topic_id: number; reply_to_id: number | null;
  sender_id: number | null; sender_name: string | null; text: string;
  metadata: MessageMeta; created_at: number; updated_at: number;
};
export type ContextPart = { id: number; date: number; parent: number | null; sender: string | null; start: number; end: number };
export type Publication = {
  status: 'queued' | 'sending' | 'published' | 'failed' | 'uncertain' | 'skipped';
  target_topic_id?: number; message_id?: number; info_message_id?: number; error?: string; claimed_at?: number;
};
export type ResourceMeta = {
  attachments?: Attachment[];
  secondary_categories?: Category[];
  telegram?: { chat_id: number; root_id: number; topic_id: number; context_complete: boolean;
    parts: ContextPart[]; protected?: boolean; notice_command_id?: number; publication?: Publication };
};
export type Draft = Fields & { metadata: ResourceMeta; source_message_ids: number[] };
export type Resource = Draft & {
  id: string; source: 'telegram' | 'web' | 'api'; source_ref: string;
  submitted_by: string | null; status: 'pending' | 'approved' | 'rejected';
  reviewed_by: string | null; reviewed_at: number | null; visibility: 'internal' | 'shared';
  created_at: number; updated_at: number; pending_update: Draft | null; revision: number;
};
export const now = () => Math.floor(Date.now() / 1000);
export const isCategory = (value: unknown): value is Category => typeof value === 'string' && Object.hasOwn(categories, value);
export function resourceCategories(draft: Pick<Draft, 'category' | 'metadata'>): Category[] {
  const values = [draft.category, ...(draft.metadata.secondary_categories ?? [])];
  return [...new Set(values.filter((value) => value !== 'other'))];
}
export const isKind = (value: unknown): value is Kind => kinds.includes(value as Kind);
export const isLinkType = (value: unknown): value is Link['type'] => linkTypes.includes(value as Link['type']);
export const isId = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value !== 0;
export const positiveId = (value: unknown): value is number => isId(value) && value > 0;
export const clipped = (value: string, size: number) => value.slice(0, size).replace(/[\uD800-\uDBFF]$/u, '');
