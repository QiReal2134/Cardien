/* ==========================================================================
   Zero-dependency Text, URL Sanitization & Excerpt Helpers
   Kept separate from `markdown.ts` so feed/list/carousel chunks never pull
   `marked` (~40 KB) or `dompurify` (~32 KB) into initial page bundles.
   ========================================================================== */

const UNSAFE_URL_CHARS = /[\\\x00-\x20\x7F<>"'`]/;
const SENTINEL_ORIGIN = 'https://cardien.invalid';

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

const MAX_EXCERPT_CACHE_ENTRIES = 200;
const MAX_EXCERPT_INPUT_LEN = 16_384;
const excerptCache = new Map<string, string>();

export function extractPlainExcerpt(markdown: string, maxLen = 180): string {
  const raw = String(markdown || '');
  if (!raw.trim()) return '';
  const canCache = raw.length <= MAX_EXCERPT_INPUT_LEN;
  const cacheKey = canCache ? `${maxLen}\0${raw}` : '';
  if (canCache) {
    const cached = excerptCache.get(cacheKey);
    if (cached !== undefined) {
      excerptCache.delete(cacheKey);
      excerptCache.set(cacheKey, cached);
      return cached;
    }
  }

  const text = raw
    .replace(/```[\s\S]*?```/g, ' [代码] ')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, (_, alt: string) => (alt ? `[图片:${alt}]` : '[图片]'))
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^[#>*\-\s]+/gm, '')
    .replace(/[`*_~]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  const result = text.length <= maxLen ? text : `${text.slice(0, maxLen).trimEnd()}…`;

  if (canCache) {
    if (excerptCache.size >= MAX_EXCERPT_CACHE_ENTRIES) {
      const oldest = excerptCache.keys().next().value;
      if (oldest !== undefined) excerptCache.delete(oldest);
    }
    excerptCache.set(cacheKey, result);
  }
  return result;
}

export function escapeHtml(str: string): string {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const MAX_SEARCH_REGEX_CACHE = 32;
const searchRegexCache = new Map<string, RegExp>();

function getSearchRegex(query: string): RegExp | null {
  const trimmed = String(query || '').trim();
  if (!trimmed) return null;
  const cached = searchRegexCache.get(trimmed);
  if (cached) {
    searchRegexCache.delete(trimmed);
    searchRegexCache.set(trimmed, cached);
    cached.lastIndex = 0;
    return cached;
  }
  const terms = Array.from(
    new Set(trimmed.split(/\s+/).filter((t) => t.length > 0))
  )
    .slice(0, 5)
    .sort((a, b) => b.length - a.length);
  if (terms.length === 0) return null;
  const pattern = terms.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  try {
    const re = new RegExp(pattern, 'gi');
    if (searchRegexCache.size >= MAX_SEARCH_REGEX_CACHE) {
      const oldest = searchRegexCache.keys().next().value;
      if (oldest !== undefined) searchRegexCache.delete(oldest);
    }
    searchRegexCache.set(trimmed, re);
    return re;
  } catch {
    return null;
  }
}

export function highlightSearchHtml(text: string, query: string): string {
  const raw = String(text || '');
  const re = getSearchRegex(query);
  if (!re) return escapeHtml(raw);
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
}
