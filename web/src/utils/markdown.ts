import { marked } from 'marked';
import DOMPurify from 'dompurify';
import { escapeHtml, sanitizeUrl } from './text';

export { sanitizeUrl, extractPlainExcerpt, escapeHtml } from './text';

export function highlightSearchHtml(text: string, query: string): string {
  const raw = String(text || '');
  const terms = Array.from(
    new Set(
      String(query || '')
        .trim()
        .split(/\s+/)
        .filter((t) => t.length > 0)
    )
  )
    .slice(0, 5)
    .sort((a, b) => b.length - a.length);
  if (terms.length === 0) return escapeHtml(raw);
  const pattern = terms.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  try {
    const re = new RegExp(pattern, 'gi');
    let out = '';
    let lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = re.exec(raw)) !== null) {
      if (match[0].length === 0) {
        re.lastIndex += 1;
        continue;
      }
      if (match.index > lastIndex) {
        out += escapeHtml(raw.slice(lastIndex, match.index));
      }
      out += `<mark class="search-hl">${escapeHtml(match[0])}</mark>`;
      lastIndex = match.index + match[0].length;
    }
    if (lastIndex < raw.length) {
      out += escapeHtml(raw.slice(lastIndex));
    }
    return out;
  } catch {
    return escapeHtml(raw);
  }
}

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
