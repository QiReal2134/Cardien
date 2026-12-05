import { marked } from 'marked';
import DOMPurify from 'dompurify';

const ALLOWED_TAGS = [
  'p', 'br', 'strong', 'b', 'em', 'i', 'del', 's',
  'code', 'pre', 'blockquote', 'ul', 'ol', 'li',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr',
  'table', 'thead', 'tbody', 'tr', 'th', 'td',
  'a', 'img', 'span', 'input',
];

const ALLOWED_ATTR = [
  'href', 'title', 'target', 'rel',
  'src', 'alt', 'loading', 'decoding', 'referrerpolicy',
  'class', 'type', 'checked', 'disabled',
];

const FORBID_TAGS = [
  'script', 'style', 'iframe', 'object', 'embed',
  'form', 'svg', 'math', 'meta', 'link', 'base', 'textarea', 'button',
];

const UNSAFE_URL_CHARS = /[\\\x00-\x20\x7F<>"'`]/;
const SENTINEL_ORIGIN = 'https://rippling.invalid';

function isSafeRelativePath(url: string, blockApi: boolean): boolean {
  if (!url.startsWith('/') || url.startsWith('//')) return false;
  if (url.includes('\\')) return false;
  try {
    const parsed = new URL(url, SENTINEL_ORIGIN);
    if (parsed.origin !== SENTINEL_ORIGIN) return false;
    if (blockApi) {
      const lower = parsed.pathname.toLowerCase();
      if (lower === '/api' || lower.startsWith('/api/')) return false;
      const decoded = decodeURIComponent(lower);
      if (decoded === '/api' || decoded.startsWith('/api/')) return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function sanitizeUrl(raw: string, forImage = false): string {
  const trimmed = String(raw || '').trim();
  if (!trimmed || UNSAFE_URL_CHARS.test(trimmed)) return '';

  if (forImage) {
    if (/^https:\/\//i.test(trimmed)) return trimmed;
    if (isSafeRelativePath(trimmed, true)) return trimmed;
    return '';
  }

  if (/^(https?:|mailto:)/i.test(trimmed)) return trimmed;
  if (trimmed.startsWith('#')) return trimmed;
  if (isSafeRelativePath(trimmed, false)) return trimmed;
  return '';
}

let hooksRegistered = false;

function ensurePurifyHooks(): void {
  if (hooksRegistered || typeof window === 'undefined') return;
  hooksRegistered = true;

  DOMPurify.addHook('afterSanitizeAttributes', (node) => {
    // Strip any stray event handlers (defense-in-depth)
    if (node.attributes) {
      for (const attr of Array.from(node.attributes)) {
        if (attr.name.toLowerCase().startsWith('on')) {
          node.removeAttribute(attr.name);
        }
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
  });
}

marked.setOptions({
  gfm: true,
  breaks: true,
});

export function renderSafeMarkdown(markdown: string): string {
  const src = String(markdown || '');
  if (!src.trim()) return '';
  ensurePurifyHooks();
  const rawHtml = marked.parse(src, { async: false }) as string;
  return DOMPurify.sanitize(rawHtml, {
    ALLOWED_TAGS,
    ALLOWED_ATTR,
    FORBID_TAGS,
    ALLOW_DATA_ATTR: false,
    ALLOW_UNKNOWN_PROTOCOLS: false,
  });
}

export function extractPlainExcerpt(markdown: string, maxLen = 180): string {
  const text = String(markdown || '')
    .replace(/```[\s\S]*?```/g, ' [代码] ')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, (_, alt: string) => (alt ? `[图片:${alt}]` : '[图片]'))
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^[#>*\-\s]+/gm, '')
    .replace(/[`*_~]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (text.length <= maxLen) return text;
  return `${text.slice(0, maxLen).trimEnd()}…`;
}

export function escapeHtml(str: string): string {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function highlightSearchHtml(text: string, query: string): string {
  const safeText = escapeHtml(text);
  const terms = String(query || '')
    .trim()
    .split(/\s+/)
    .filter((t) => t.length > 0)
    .slice(0, 5);
  if (terms.length === 0) return safeText;
  const pattern = terms
    .map((t) => escapeHtml(t).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('|');
  try {
    const re = new RegExp(`(${pattern})`, 'gi');
    return safeText.replace(re, '<mark class="search-hl">$1</mark>');
  } catch {
    return safeText;
  }
}
