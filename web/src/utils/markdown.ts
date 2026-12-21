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

export function extractMarkdownToc(markdown: string): TocHeadingItem[] {
  const lines = String(markdown || '').replace(/\r\n?/g, '\n').split('\n');
  const items: TocHeadingItem[] = [];
  let fence = '';
  let idx = 0;
  for (const line of lines) {
    const fenceMatch = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1]![0]!;
      if (!fence) fence = marker;
      else if (fence === marker) fence = '';
      continue;
    }
    if (fence) continue;
    const hMatch = /^ {0,3}(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (hMatch) {
      const text = hMatch[2]!.replace(/[*_`~[\]()]/g, '').trim();
      if (text) {
        items.push({ id: `md-h-${idx++}`, level: hMatch[1]!.length, text });
      }
    }
  }
  return items;
}
