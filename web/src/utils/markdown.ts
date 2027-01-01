import { marked } from 'marked';
import DOMPurify from 'dompurify';
import { sanitizeUrl } from './text';

export { sanitizeUrl, extractPlainExcerpt, escapeHtml, highlightSearchHtml } from './text';

const ALLOWED_TAGS = [
  'p', 'br', 'strong', 'b', 'em', 'i', 'del', 's',
  'code', 'pre', 'blockquote', 'ul', 'ol', 'li',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr',
  'table', 'thead', 'tbody', 'tr', 'th', 'td',
  'a', 'img', 'span', 'input',
];

const ALLOWED_ATTR = [
  'id', 'href', 'title', 'target', 'rel',
  'src', 'alt', 'loading', 'decoding', 'referrerpolicy',
  'class', 'type', 'checked', 'disabled',
];

const FORBID_TAGS = [
  'script', 'style', 'iframe', 'object', 'embed',
  'form', 'svg', 'math', 'meta', 'link', 'base', 'textarea', 'button',
];

function afterSanitizeHook(node: Element): void {
  // Strip any stray event handlers (defense-in-depth)
  if (node.attributes) {
    for (const attr of Array.from(node.attributes)) {
      if (attr.name.toLowerCase().startsWith('on')) {
        node.removeAttribute(attr.name);
      }
    }
  }

  // Strip id unless it is an md-h-* heading anchor
  if (node.hasAttribute && node.hasAttribute('id')) {
    const idVal = node.getAttribute('id') || '';
    if (!/^H[1-6]$/.test(node.tagName) || !/^md-h-\d+$/.test(idVal)) {
      node.removeAttribute('id');
    }
  }

  // Prevent CSS class injection: strip class from all nodes except <code>,
  // and on <code> allow only syntax-highlighting language-* tokens.
  if (node.hasAttribute && node.hasAttribute('class')) {
    if (node.tagName === 'CODE') {
      const safeClasses = (node.getAttribute('class') || '')
        .split(/\s+/)
        .filter((token) => /^language-[a-z0-9_-]+$/i.test(token));
      if (safeClasses.length > 0) {
        node.setAttribute('class', safeClasses.join(' '));
      } else {
        node.removeAttribute('class');
      }
    } else {
      node.removeAttribute('class');
    }
  }

  if (node.tagName === 'A') {
    const href = node.getAttribute('href') || '';
    const safe = sanitizeUrl(href, false);
    if (!safe) {
      node.removeAttribute('href');
      node.removeAttribute('target');
      node.removeAttribute('rel');
    } else {
      node.setAttribute('href', safe);
      if (/^https?:\/\//i.test(safe)) {
        node.setAttribute('target', '_blank');
        node.setAttribute('rel', 'noopener noreferrer');
      } else {
        node.removeAttribute('target');
        node.removeAttribute('rel');
      }
    }
  }

  if (node.tagName === 'IMG') {
    const src = node.getAttribute('src') || '';
    const safe = sanitizeUrl(src, true);
    if (!safe) {
      node.remove();
    } else {
      node.setAttribute('src', safe);
      node.setAttribute('loading', 'lazy');
      node.setAttribute('decoding', 'async');
      node.setAttribute('referrerpolicy', 'no-referrer');
    }
  }

  if (node.tagName === 'INPUT') {
    if (node.getAttribute('type') !== 'checkbox') {
      node.remove();
    } else {
      node.setAttribute('disabled', '');
    }
  }
}

marked.setOptions({
  gfm: true,
  breaks: true,
});

const MAX_MARKDOWN_CACHE_ENTRIES = 120;
const MAX_CACHEABLE_MARKDOWN_LEN = 32_768;
const markdownCache = new Map<string, string>();

export function renderSafeMarkdown(markdown: string): string {
  const src = String(markdown || '');
  if (!src.trim()) return '';

  const canCache = typeof window !== 'undefined' && src.length <= MAX_CACHEABLE_MARKDOWN_LEN;
  if (canCache) {
    const cached = markdownCache.get(src);
    if (cached !== undefined) {
      markdownCache.delete(src);
      markdownCache.set(src, cached);
      return cached;
    }
  }

  const rawHtml = marked.parse(src, { async: false }) as string;
  const sanitizeOpts = {
    ALLOWED_TAGS,
    ALLOWED_ATTR,
    FORBID_TAGS,
    ALLOW_DATA_ATTR: false,
    ALLOW_UNKNOWN_PROTOCOLS: false,
  };
  let sanitized: string;
  let headingIdx = 0;
  const assignHeadingIds = (node: Element) => {
    if (/^H[1-6]$/.test(node.tagName)) {
      node.setAttribute('id', `md-h-${headingIdx++}`);
    }
    afterSanitizeHook(node);
  };
  if (typeof window !== 'undefined') {
    DOMPurify.addHook('afterSanitizeAttributes', assignHeadingIds);
    try {
      sanitized = DOMPurify.sanitize(rawHtml, sanitizeOpts);
    } finally {
      DOMPurify.removeHook('afterSanitizeAttributes');
    }
  } else {
    sanitized = DOMPurify.sanitize(rawHtml, sanitizeOpts);
  }

  if (canCache) {
    if (markdownCache.size >= MAX_MARKDOWN_CACHE_ENTRIES) {
      const oldest = markdownCache.keys().next().value;
      if (oldest !== undefined) markdownCache.delete(oldest);
    }
    markdownCache.set(src, sanitized);
  }

  return sanitized;
}

export interface TocHeadingItem {
  id: string;
  level: number;
  text: string;
}

function decodeBasicEntities(text: string): string {
  return text
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

export function extractMarkdownToc(markdown: string): TocHeadingItem[] {
  const src = String(markdown || '');
  if (!src.trim()) return [];

  if (typeof window !== 'undefined' && typeof document !== 'undefined') {
    const html = renderSafeMarkdown(src);
    if (!html) return [];
    const tpl = document.createElement('template');
    tpl.innerHTML = html;
    const items: TocHeadingItem[] = [];
    let fallbackIdx = 0;
    for (const el of tpl.content.querySelectorAll('h1, h2, h3, h4, h5, h6')) {
      const id = el.getAttribute('id') || `md-h-${fallbackIdx}`;
      fallbackIdx += 1;
      const level = Number(el.tagName.slice(1));
      const text = (el.textContent || '').replace(/\s+/g, ' ').trim();
      if (text && /^md-h-\d+$/.test(id) && level >= 1 && level <= 6) {
        items.push({ id, level, text });
      }
    }
    return items;
  }

  const rawHtml = (marked.parse(src, { async: false }) as string)
    .replace(/<(script|style|iframe|svg|math|object|embed|form)\b[^>]*>[\s\S]*?<\/\1>/gi, '');
  const items: TocHeadingItem[] = [];
  let idx = 0;
  const headingRe = /<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi;
  let match: RegExpExecArray | null;
  while ((match = headingRe.exec(rawHtml)) !== null) {
    const id = `md-h-${idx++}`;
    const level = Number(match[1]);
    const text = decodeBasicEntities(match[2]!.replace(/<[^>]+>/g, ''))
      .replace(/\s+/g, ' ')
      .trim();
    if (text && level >= 1 && level <= 6) {
      items.push({ id, level, text });
    }
  }
  return items;
}
