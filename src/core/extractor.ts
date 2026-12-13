import { clipped, type Attachment, type Category, type Fields, type Kind, type Link, type Message } from './model.ts';

export function normalize(text: string) {
  return text.normalize('NFKC').toLowerCase().replace(/ي|ى/g, 'ی').replace(/ك/g, 'ک')
    .replace(/[\u200c\u200d]/g, ' ').replace(/\s+/gu, ' ').trim();
}

const dictionary: Record<string, string[]> = {
  threejs: ['three.js', 'three js', 'threejs'], react: ['react.js', 'reactjs', 'react'],
  nextjs: ['next.js', 'nextjs'], '3d': ['سه بعدی', '3d'], '3d-rendering': ['3d rendering', 'رندر سه بعدی'],
  python: ['python', 'پایتون'], typescript: ['typescript', 'تایپ اسکریپت'],
  docker: ['docker', 'داکر'], pytorch: ['pytorch'], webgpu: ['webgpu'],
  'image-generation': ['image generation', 'تولید تصویر'], 'video-generation': ['video generation', 'تولید ویدیو'],
  'code-review': ['code review', 'بازبینی کد'], rag: ['rag'], automation: ['automation', 'خودکارسازی'],
  'web-scraping': ['web scraping', 'وب اسکرپینگ'], 'data-analysis': ['data analysis', 'تحلیل داده'],
  'ui-design': ['ui design', 'طراحی رابط'], 'open-source': ['open source', 'open-source', 'متن باز'],
  free: ['free', 'رایگان'], local: ['runs locally', 'اجرای محلی'],
  offline: ['works offline', 'آفلاین'], 'self-hosted': ['self-hosted', 'self hosted', 'خودمیزبان'],
  lightweight: ['lightweight', 'سبک وزن'],
};
const topicAliases = Object.entries(dictionary).flatMap(([topic, aliases]) => [topic, ...aliases].map((alias) => [normalize(alias), topic] as const));
const boundary = (value: string) => new RegExp(`(?:^|[^\\p{L}\\p{N}_])${value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=$|[^\\p{L}\\p{N}_])`, 'u');
const topicPatterns = topicAliases.map(([alias, topic]) => [boundary(alias), topic] as const);
export const topicName = (value: string) => {
  const cleaned = normalize(value.replace(/^#/, '')).replace(/_/g, ' ');
  return topicAliases.find(([alias]) => alias === cleaned)?.[1] ??
    cleaned.replace(/[^\p{L}\p{N}.+ -]/gu, '').replace(/ +/g, '-');
};
export const searchAliases = (term: string) => {
  const key = topicName(term);
  return [...new Set([normalize(term), normalize(key), ...(dictionary[key] ?? []).map(normalize)])];
};
export const topicsFromText = (content: string) => {
  const text = normalize(content);
  return [...new Set([
    ...[...content.matchAll(/#([\p{L}\p{N}_\u200c-]+)/gu)].map((match) => topicName(match[1])),
    ...topicPatterns.filter(([pattern]) => pattern.test(text)).map(([, topic]) => topic),
  ])].filter((topic) => topic.length > 0 && topic.length <= 48).slice(0, 30);
};

const bare = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}(?::[0-9]{1,5})?(?:[/?#][^\s<>]*)?$/i;
const file = /\.(?:css|html|js|json|md|pdf|png|py|rb|rs|sh|ts|txt|xml|ya?ml)$/i;
export function httpUrl(value: string) {
  if (!value || value.length > 4096 || /[\s\u0000-\u001f\\]/u.test(value)) return null;
  const input = /^[a-z][a-z0-9+.-]*:/i.test(value) ? value :
    bare.test(value) && (value.startsWith('www.') || !file.test(value)) ? `https://${value}` : '';
  try {
    const url = new URL(input);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
    return url;
  } catch { return null; }
}

function typedLink(raw: string, context: string): { link: Link; label: string | null } | null {
  const url = httpUrl(raw);
  if (!url) return null;
  const host = url.hostname.replace(/^www\./, '');
  const parts = url.pathname.split('/').filter(Boolean);
  let type: Link['type'] = 'website';
  let label = host;
  if ((host === 'github.com' || host === 'gitlab.com' || host === 'bitbucket.org') &&
      parts.length >= 2 && !/^(?:topics|marketplace|search|orgs|settings|sponsors|features|pricing|enterprise|login|collections|explore|apps)$/i.test(parts[0])) {
    type = 'repository';
    const sep = parts.indexOf('-');
    label = parts[host === 'gitlab.com' && sep > 1 ? sep - 1 : 1].replace(/\.git$/i, '');
  }
  if (host === 'huggingface.co' && parts.length >= 2) {
    type = 'repository';
    label = parts[/^(spaces|datasets)$/.test(parts[0]) ? 2 : 1] ?? host;
  }
  if (/^docs?\./.test(host) || parts.some((part) => /^(?:docs|documentation|reference)$/i.test(part))) type = 'documentation';
  if (['pypi.org', 'npmjs.com', 'crates.io'].includes(host) && parts.length >= 2) {
    type = 'package';
    label = parts[1];
  }
  if (['arxiv.org', 'openreview.net', 'biorxiv.org'].includes(host)) type = 'paper';
  if (['youtube.com', 'youtu.be', 'vimeo.com'].includes(host)) type = 'video';
  if (/\/(?:releases\/download|download)\//i.test(url.pathname) || /\.(?:zip|tar|gz|msi|dmg)$/i.test(url.pathname)) type = 'download';
  if (type === 'website' && /(?:demo|دمو)\s*[:：]?\s*$/i.test(context.slice(-35))) type = 'demo';
  return { link: { url: raw.match(/^https?:\/\//i) ? raw : url.href, type }, label };
}

export function linkKey(value: string) {
  const url = httpUrl(value);
  if (!url) return null;
  for (const key of [...url.searchParams.keys()]) if (/^(?:utm_.+|fbclid|gclid)$/i.test(key)) url.searchParams.delete(key);
  url.searchParams.sort();
  return url.href;
}

export function extractLinks(messages: Pick<Message, 'text' | 'metadata'>[]) {
  const values = new Map<string, { link: Link; label: string | null }>();
  const add = (value: string, before: string) => {
    const typed = typedLink(value, before);
    const key = typed && linkKey(typed.link.url);
    if (typed && key && !values.has(key) && values.size < 40) values.set(key, { ...typed, link: { ...typed.link, url: key } });
  };
  for (const { text, metadata } of messages) {
    for (const entity of metadata.entities ?? []) {
      if (entity.type === 'text_link' && entity.url) add(entity.url, text.slice(0, entity.offset));
      if (entity.type === 'url') add(text.slice(entity.offset, entity.offset + entity.length), text.slice(0, entity.offset));
    }
    for (const match of text.matchAll(/https?:\/\/[^\s<>"'«»،؛]+|(?<![\p{L}\p{N}_.@/-])(?:[a-z0-9-]{1,63}\.)+[a-z]{2,24}(?![\p{L}\p{N}_-])(?::[0-9]{1,5})?(?:[/?#][^\s<>"'«»،؛]*)?/giu)) {
      add(match[0].replace(/[.,!?،؛)\]]+$/, ''), text.slice(0, match.index));
    }
  }
  return [...values.values()];
}

const categoryWords: [Category, RegExp][] = [
  ['3d_simulation', /\b(?:three\.?js|webgpu|blender|3d|simulation)\b|سه بعدی|شبیه سازی/],
  ['video_audio', /\b(?:video|audio|ffmpeg|tts)\b|ویدیو|پادکست|(?:تولید|ویرایش|پردازش|تبدیل|پخش) صدا/],
  ['image_design', /\b(?:image|icon|design|figma|ui|excalidraw|diagram|drawing)\b|تصویر|آیکون|طراحی|نقاشی|دیاگرام/],
  ['tools_infrastructure', /\b(?:docker|cloudflare|database|kubernetes|deploy|infrastructure)\b|دیتابیس|زیرساخت/],
  ['llm_coding', /\b(?:mcp|llm|codex|claude|github copilot|skill|prompt|coding|model)\b|پرامپت|کدنویسی|هوش مصنوعی|مدل/],
];
const categoryTags: Record<string, Category> = {
  '3d': '3d_simulation', '3d-simulation': '3d_simulation', '3d-simulation-rendering': '3d_simulation',
  'video': 'video_audio', 'audio': 'video_audio', 'video-audio': 'video_audio', 'ویدیو': 'video_audio',
  'image': 'image_design', 'design': 'image_design', 'image-design': 'image_design', 'تصویر': 'image_design',
  'infrastructure': 'tools_infrastructure', 'tools': 'tools_infrastructure', 'tools-infrastructure': 'tools_infrastructure',
  'llm': 'llm_coding', 'coding': 'llm_coding', 'llm-coding': 'llm_coding',
};
export const categoryTag = (text: string) => [...text.matchAll(/#([\p{L}\p{N}_\u200c-]+)/gu)]
  .map((match) => categoryTags[topicName(match[1])]).find(Boolean);

function classifyKind(text: string, links: Link[], attachments: Attachment[]): Kind {
  if (/\b(?:skill|skills add)\b|(?:^|\s)مهارت(?:$|\s)/i.test(text) ||
      links.some(({ url }) => /\/skill\.md(?:[?#]|$)/i.test(url)) ||
      attachments.some((item) => /^skill\.md$/i.test(item.file_name ?? ''))) return 'skill';
  if (/^(?:prompt|پرامپت)\b|^پرامپت\s*[:：]|\bprompt template\b/i.test(text)) return 'prompt';
  if (/\bmcp(?: server)?\b/i.test(text)) return 'mcp';
  if (/^(?:idea\b|ایده)\s*[:：]|\bwhat if we\b/i.test(text)) return 'idea';
  if (/\b(?:ai model|language model|neural model)\b|مدل(?: هوش مصنوعی| زبانی)|به اسم .*model/i.test(text) ||
      links.some(({ url }) => /^https?:\/\/huggingface\.co\/(?!spaces\/|datasets\/)[\w.-]+\/[\w.-]+/i.test(url))) return 'model';
  if (/\blibrary\b|کتابخانه/i.test(text) || links.some(({ type }) => type === 'package')) return 'library';
  if (/\btemplate\b|قالب آماده/i.test(text)) return 'template';
  if (/\b(?:tutorial|guide)\b|^آموزش/i.test(text)) return 'tutorial';
  if (/\b(?:breaking news|announcement)\b|^(?:خبر|تازه ها)\s*[:：]|(?:جدیدا|به تازگی).*منتشر/i.test(text)) return 'news';
  if (/\b(?:tool|utility)\b|ابزار/i.test(text)) return 'tool';
  if (links.length && links.every(({ type }) => type === 'repository') &&
      (httpUrl(text.trim()) || /\b(?:github repo|repository)\b|ریپوزیتوری|سورس کد/i.test(text))) return 'repository';
  if (links.some(({ type }) => type === 'website')) return 'website';
  return 'unknown';
}

export function extract(messages: Pick<Message, 'text' | 'metadata'>[], content: string, attachments: Attachment[],
  explicit?: Category, topic?: Category): Fields & { secondaryCategories: Category[] } {
  const links = extractLinks(messages);
  const first = messages[0]?.text.trim().split(/\r?\n/, 1)[0].replace(/^#+\s+/, '').trim();
  const input = normalize(content);
  const named = /(?:به اسم|به نام|called)\s+([A-Za-z][A-Za-z0-9 ._+-]{1,75}?)(?=[؛:،!\n]|\s+(?:که|است|was|is)\b|$)/i.exec(content)?.[1]?.trim();
  const title = named || (first && !httpUrl(first) ? first : links[0]?.label || first) ||
    attachments[0]?.file_name || (attachments.length ? 'پیوست تلگرام' : 'منبع بدون عنوان');
  const kind = classifyKind(input, links.map(({ link }) => link), attachments);
  const inferred = categoryWords.filter(([, rule]) => rule.test(input)).map(([key]) => key);
  const tagged = categoryTag(content);
  const primary = kind === 'mcp' || kind === 'skill' || kind === 'prompt' ? 'llm_coding' : inferred[0];
  const category = explicit ?? topic ?? tagged ?? primary ?? 'other';
  const secondaryCategories = [...new Set([tagged, ...inferred])].filter(
    (key): key is Category => Boolean(key && key !== category),
  );
  const topics = topicsFromText(content);
  if (kind === 'mcp' && !topics.includes('mcp')) topics.unshift('mcp');
  return { title: clipped(title, 160), content, summary: null, category,
    secondaryCategories, kind, topics: topics.slice(0, 30), links: links.map(({ link }) => link) };
}
