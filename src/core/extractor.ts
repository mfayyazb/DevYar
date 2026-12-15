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
export function uniqueTags(values: string[], limit = 30) {
  const tags = new Map<string, string>();
  for (const raw of values) {
    const tag = raw.replace(/^#+/u, '').replace(/\s+/gu, ' ').trim();
    const key = topicName(tag);
    if (tag.length > 48 || !key || /^(خفن|جالب|خوب|عالی|cool|nice|interesting|good)$/u.test(key)) continue;
    if (!tags.has(key)) tags.set(key, tag);
  }
  return [...tags.values()].slice(0, limit);
}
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
  if (type === 'website' && /(?:\bdemo\b|(?:تست|دموی?|نسخه[ٔ‌ی\s]*)(?:[\s‌]+(?:آنلاین|زنده|تعاملی))?)\s*[:：]?\s*$/iu.test(context.slice(-70))) type = 'demo';
  return { link: { url: raw.match(/^https?:\/\//i) ? raw : url.href, type }, label };
}

export function linkKey(value: string) {
  const url = httpUrl(value);
  if (!url) return null;
  for (const key of [...url.searchParams.keys()]) if (/^(?:utm_.+|fbclid|gclid)$/i.test(key)) url.searchParams.delete(key);
  url.searchParams.sort();
  return url.href;
}

export function linkIdentity(value: string) {
  const key = linkKey(value);
  return key && (/[?#]/.test(key) ? key : key.replace(/\/+$/, ''));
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
  ['business_economy', /\b(?:earnings|revenue|profitability|market share|e-commerce)\b|سودآوری|درآمد شرکت|اقتصاد|تجارت الکترونیک/],
  ['3d_simulation', /\b(?:three\.?js|blender|unreal engine|3d|simulation|game development|video game)\b|سه بعدی|شبیه سازی|بازی سازی|بازی ویدیویی/],
  ['video_audio', /\b(?:video editing|audio|ffmpeg|tts|music)\b|ویدیو|پادکست|موسیقی|(?:تولید|ویرایش|پردازش|تبدیل|پخش) صدا/],
  ['tools_infrastructure', /\b(?:docker|cloudflare|database|kubernetes|deploy|infrastructure|ocr)\b|دیتابیس|زیرساخت|تشخیص نوری نویسه/],
  ['image_design', /\b(?:image|icon|figma|ui|liquid glass|excalidraw|diagram|drawing)\b|تصویر|آیکون|طراحی رابط|نقاشی|دیاگرام/],
  ['science_technology', /\b(?:astronomy|biology|quantum|physics|robotics)\b|زیست شناسی|فیزیک|کوانتوم|نجوم|رباتیک/],
  ['coding_software', /\b(?:mcp|coding|programming|react|typescript|software architecture)\b|کدنویسی|معماری نرم افزار|برنامه نویسی/],
  ['ai_llm', /\b(?:llm|language model|neural model|codex|claude|prompt|fine tuning)\b|پرامپت|مدل زبانی|هوش مصنوعی/],
];
const categoryTags: Record<string, Category> = {
  '3d': '3d_simulation', '3d-simulation': '3d_simulation', '3d-simulation-rendering': '3d_simulation',
  'video': 'video_audio', 'audio': 'video_audio', 'video-audio': 'video_audio', 'ویدیو': 'video_audio',
  'image': 'image_design', 'design': 'image_design', 'image-design': 'image_design', 'تصویر': 'image_design',
  'infrastructure': 'tools_infrastructure', 'tools': 'tools_infrastructure', 'tools-infrastructure': 'tools_infrastructure',
  'llm': 'ai_llm', 'ai': 'ai_llm', 'coding': 'coding_software', 'llm-coding': 'llm_coding',
  'science': 'science_technology', 'business': 'business_economy',
};
export const categoryTag = (text: string) => [...text.matchAll(/#([\p{L}\p{N}_\u200c-]+)/gu)]
  .map((match) => categoryTags[topicName(match[1])]).find(Boolean);

export const isAdvertisement = (text: string) =>
  /^(?:ad|advertisement|تبلیغ|آگهی)\s*[:：]|#تبلیغات|کد تخفیف|sponsored by/iu.test(normalize(text));

function classifyKind(text: string, heading: string, links: Link[], attachments: Attachment[]): Kind {
  if (/^(?:آموزش|راهنما|نکته|ترفند)(?:\s|[:：]|$)|\b(?:tutorial|guide|technical tip|how to)\b|ترجمه.{0,30}کتاب|کتاب آموزشی/iu.test(heading) ||
      (links.length > 0 && links.every(({ type }) => type === 'documentation'))) return 'tutorial';
  if (/\b(?:breaking news|announcement)\b|^(?:خبر|تازه ها)\s*[:：]|رونمایی کرد|قابلیت جدید.{0,45}اضافه شد/iu.test(heading)) return 'news';
  if (/^(?:idea|analysis|fact|humor|ایده|تحلیل|دیدگاه|دانستنی|طنز|شوخی)\s*[:：؟]|\bwhat if we\b/iu.test(heading)) return 'idea';
  if (/\b(?:skill|skills add)\b|(?:^|\s)مهارت(?:$|\s)/i.test(text) ||
      links.some(({ url }) => /\/skill\.md(?:[?#]|$)/i.test(url)) ||
      attachments.some((item) => /^skill\.md$/i.test(item.file_name ?? '')) || /\bmcp(?: server)?\b/i.test(text)) return 'skill';
  if (/^(?:prompt\b|پرامپت(?:\s|[:：]|$))|(?:مجموعه|کتابخونه|کتابخانه).{0,30}پرامپت|\b(?:prompt collection|prompt template|template)\b|قالب آماده|کامپوننت.{0,35}آماده/iu.test(text)) return 'prompt';
  if (/\b(?:built a|made a|prototype|my project)\b|(?:بازی|پروژه).{0,55}(?:ساختم|ساخته|ساختن)|ساختم|نمونه پیاده سازی/iu.test(text)) return 'project';
  if (/\b(?:ai model|language model|neural model)\b|مدل(?: هوش مصنوعی| زبانی)|به اسم .*model/i.test(text) ||
      links.some(({ url }) => /^https?:\/\/huggingface\.co\/(?!spaces\/|datasets\/)[\w.-]+\/[\w.-]+/i.test(url))) return 'model';
  if (/\blibrary\b|کتابخانه/i.test(text) || links.some(({ type }) => type === 'package')) return 'library';
  if (/(?:جدیدا|به تازگی).*منتشر/iu.test(heading)) return 'news';
  if (/\b(?:tool|utility)\b|ابزار|^(?:وب سایت|وبسایت|website)\s*[:：]/iu.test(text)) return 'tool';
  if (links.some(({ type }) => type === 'demo' || type === 'repository')) return 'project';
  if (links.some(({ url }) => url === linkKey(text.trim()))) return 'tool';
  return 'idea';
}

export function extract(messages: Pick<Message, 'text' | 'metadata'>[], content: string, attachments: Attachment[],
  explicit?: Category, topic?: Category, original = content): Fields & { secondaryCategories: Category[] } {
  const links = extractLinks(messages);
  const first = messages[0]?.text.trim().split(/\r?\n/, 1)[0].replace(/^#+\s+/, '').trim();
  const input = normalize(content);
  const named = /(?:به اسم|به نام|called)\s+([A-Za-z][A-Za-z0-9 ._+-]{1,75}?)(?=[؛:،!\n]|\s+(?:که|است|was|is)\b|$)/i.exec(content)?.[1]?.trim();
  const clean = first?.replace(/^(?:اقا برگام|آقا برگام|این خیلی خفنه|امروز من)\s*[!،,:-]*\s*/u, '')
    .split(/\s+/u).slice(0, 12).join(' ');
  const title = named || (first && !httpUrl(first) ? clean : links[0]?.label || first) ||
    attachments[0]?.file_name || (attachments.length ? 'پیوست تلگرام' : 'منبع بدون عنوان');
  const kind = classifyKind(normalize(original), normalize(original.split(/\r?\n/, 1)[0]), links.map(({ link }) => link), attachments);
  const mcp = /\bmcp\b/i.test(original);
  const inferred = categoryWords.filter(([, rule]) => rule.test(input)).map(([key]) => key);
  const tagged = categoryTag(content);
  const primary = kind === 'skill' && mcp ? 'coding_software' : kind === 'prompt' ? 'ai_llm' : inferred[0];
  const category = explicit ?? topic ?? tagged ?? primary ?? 'other';
  const secondaryCategories = [...new Set([tagged, ...inferred])].filter(
    (key): key is Category => Boolean(key && key !== category),
  ).slice(0, 2);
  const topics = topicsFromText(content);
  if (mcp && !topics.includes('mcp')) topics.unshift('mcp');
  return { title: clipped(title, 160), content, summary: null, category,
    secondaryCategories, kind, topics: topics.slice(0, 30), links: links.map(({ link }) => link) };
}
