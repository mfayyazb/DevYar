export const kinds = ['tool', 'library', 'skill', 'model', 'prompt', 'tutorial', 'news', 'project', 'idea'] as const;
export const kindLabels = {
  tool: 'ابزار یا برنامه', library: 'کتابخانه یا بستهٔ کد', skill: 'افزونهٔ دستیار', model: 'مدل هوش مصنوعی',
  prompt: 'پرامپت یا قالب آماده', tutorial: 'آموزش یا مرجع', news: 'خبر یا به‌روزرسانی',
  project: 'دمو یا نمونه‌پروژه', idea: 'یادداشت یا ایده',
} satisfies Record<Kind, string>;
const legacyKindAliases = {
  repository: 'project', website: 'tool', mcp: 'skill', template: 'prompt', technical_tip: 'tutorial',
  analysis: 'idea', fact: 'idea', humor: 'idea', advertisement: 'tool', other: 'idea', unknown: 'idea',
} as const satisfies Record<string, Kind>;
export const kindInputs = [...kinds, ...Object.keys(legacyKindAliases)] as const;
export const categories = {
  llm_coding: '💡 LLM & Coding (قدیمی)',
  '3d_simulation': '🧊 3D, Game & Simulation',
  video_audio: '🎬 Video & Audio',
  image_design: '🎨 Image & Design',
  tools_infrastructure: '🛠 Tools & Infrastructure',
  other: '📦 Other',
  ai_llm: '🧠 AI & LLM',
  coding_software: '💻 Coding & Software',
  science_technology: '🔬 Science & Technology',
  business_economy: '📈 Business & Economy',
} as const;
export const linkTypes = ['repository', 'website', 'documentation', 'demo', 'download',
  'package', 'video', 'paper', 'other'] as const;
export type Kind = typeof kinds[number];
export type Category = keyof typeof categories;
export type Link = { url: string; type: typeof linkTypes[number]; label?: string | null; is_primary?: boolean };
export type ResourceOrigin = { id: number; source: 'telegram' | 'web' | 'api'; external_ref: string;
  message_url: string | null; original_message_url: string | null; channel: string | null; published_at: number | null; captured_at: number;
  captured_by: string | null; attribution_hint: string | null };
export type Fields = { title: string; content: string; summary: string | null; kind: Kind; category: Category; topics: string[]; links: Link[] };
export type Attachment = { type: string; file_id: string; file_unique_id?: string; file_name?: string; mime_type?: string; file_size?: number; message_id?: number };
export type Entity = { type: string; offset: number; length: number; url?: string };
export type MessageMeta = {
  entities?: Entity[]; attachments?: Attachment[]; forward_origin?: unknown;
  protected?: boolean; snapshot?: boolean; service?: boolean; command?: boolean; preview_claimed?: boolean; media_group?: string;
  preview?: { id: string; revision: number; originTargets?: string[]; tagEditor?: number };
};
export type Message = {
  chat_id: number; message_id: number; topic_id: number; reply_to_id: number | null;
  sender_id: number | null; sender_name: string | null; text: string;
  metadata: MessageMeta; created_at: number; updated_at: number;
};
export type ContextPart = { id: number; date: number; parent: number | null; sender: string | null; start: number; end: number };
export type Publication = {
  status: 'queued' | 'sending' | 'published' | 'failed' | 'uncertain' | 'skipped';
  target_chat_id?: number; target_topic_id?: number; message_id?: number; info_message_id?: number;
  forwarded_ids?: number[]; error?: string; claimed_at?: number; attempts?: number; next_at?: number;
  automatic?: true;
};
export type Processing = {
  state: 'queued' | 'processing' | 'ready' | 'retry' | 'failed';
  mode: 'manual' | 'automatic';
  attempts: number; next_at: number; error?: string;
};
export type ResourceMeta = {
  attachments?: Attachment[];
  secondary_categories?: Category[];
  advertisement?: boolean;
  kind_selected?: boolean;
  primary_topic_id?: number | null;
  secondary_topic_ids?: number[];
  subject_ids?: number[];
  processing?: Processing;
  telegram?: { chat_id: number; root_id: number; topic_id: number; context_complete: boolean;
    parts: ContextPart[]; protected?: boolean; notice_command_id?: number; publication?: Publication; album_ids?: number[];
    explicit_category?: boolean; original_only?: true; context_digest?: string;
    published_at?: number; attribution_hint?: string; original_message_url?: string };
};
export type Draft = Fields & { metadata: ResourceMeta; source_message_ids: number[]; channel?: string | null;
  extras?: Record<string, unknown> };
export type Resource = Draft & {
  id: string; source: 'telegram' | 'web' | 'api'; source_ref: string;
  submitted_by: string | null; status: 'pending' | 'approved' | 'rejected';
  reviewed_by: string | null; reviewed_at: number | null; visibility: 'internal' | 'shared';
  created_at: number; updated_at: number; pending_update: Draft | null; revision: number;
  channel: string | null;
};
export const now = () => Math.floor(Date.now() / 1000);
export const isCategory = (value: unknown): value is Category => typeof value === 'string' && Object.hasOwn(categories, value);
export function resourceCategories(draft: Pick<Draft, 'category' | 'metadata'>): Category[] {
  const values = [draft.category, ...(draft.metadata.secondary_categories ?? [])];
  return [...new Set(values.filter((value) => value !== 'other'))];
}
export const isKind = (value: unknown): value is Kind => kinds.includes(value as Kind);
export function canonicalKind(value: unknown): Kind | undefined {
  if (isKind(value)) return value;
  if (typeof value === 'string' && Object.hasOwn(legacyKindAliases, value)) return legacyKindAliases[value as keyof typeof legacyKindAliases];
}
export function storedKindKeys(kind: Kind) {
  return [kind, ...Object.keys(legacyKindAliases).filter((value) => canonicalKind(value) === kind)];
}
export const isLinkType = (value: unknown): value is Link['type'] => linkTypes.includes(value as Link['type']);
export const isId = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value !== 0;
export const positiveId = (value: unknown): value is number => isId(value) && value > 0;
export const clipped = (value: string, size: number) => value.slice(0, size).replace(/[\uD800-\uDBFF]$/u, '');
export function originalPost(draft: Draft) {
  const origin = draft.metadata.telegram;
  if (origin?.original_only) return draft.content;
  const root = origin?.parts?.find(({ id }) => id === origin.root_id);
  return root ? draft.content.slice(root.start, root.end).trim() : draft.content;
}
