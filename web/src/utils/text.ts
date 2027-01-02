/* ==========================================================================
   Zero-dependency Text, URL Sanitization & Excerpt Helpers
   Kept separate from `markdown.ts` so feed/list/carousel chunks never pull
   `marked` (~40 KB) or `dompurify` (~32 KB) into initial page bundles.
   ========================================================================== */

import { escapeHtml, extractPlainExcerpt } from '@shared/excerpt';
import type { PostItem } from '@web/api/client';
export { extractPlainExcerpt, escapeHtml } from '@shared/excerpt';

type PreviewPost = Pick<PostItem, 'postKind' | 'title' | 'content'>;

// Older lists may omit postKind on titleless short posts.
export function isMomentPreview(post: PreviewPost) {
  return post.postKind === 'moment' || (!post.postKind && !post.title?.trim() && !!post.content?.trim());
}

export function compactPostTitle(post: PreviewPost, limit: number) {
  if (isMomentPreview(post)) {
    const text = post.postKind === 'moment' ? post.content?.trim() : extractPlainExcerpt(post.content, limit);
    if (text) {
      if (text.length <= limit) return text;
      const chars = Array.from(text);
      return chars.length > limit ? chars.slice(0, limit).join('') + '…' : text;
    }
  }
  return post.title?.trim() || '无标题';
}

const UNSAFE_URL_CHARS = /[\\\x00-\x20\x7F<>"'`]/;
const SENTINEL_ORIGIN = 'https://cardien.invalid';
const SAFE_LOCAL_PUBLIC_MEDIA_RE = /^\/api\/upload\/local-public\/approved\/public\/[a-zA-Z0-9/_.-]+$/;
const SAFE_LOCAL_PRIVATE_MEDIA_RE = /^\/api\/upload\/local-private\/[a-zA-Z0-9_.-]+$/;

function isSafeLocalMediaPath(rawUrl: string, parsed: URL): boolean {
  if (parsed.search || parsed.hash) return false;
  if (rawUrl !== parsed.pathname) return false;
  let decoded: string;
  try {
    decoded = decodeURIComponent(parsed.pathname);
  } catch {
    return false;
  }
  if (decoded !== parsed.pathname) return false;
  if (decoded.includes('..') || decoded.includes('//') || decoded.endsWith('/')) return false;
  return SAFE_LOCAL_PUBLIC_MEDIA_RE.test(decoded) || SAFE_LOCAL_PRIVATE_MEDIA_RE.test(decoded);
}

function isSafeRelativePath(url: string, blockApi: boolean, allowLocalMedia = false): boolean {
  if (!url.startsWith('/') || url.startsWith('//')) return false;
  if (url.includes('\\')) return false;
  try {
    const parsed = new URL(url, SENTINEL_ORIGIN);
    if (parsed.origin !== SENTINEL_ORIGIN) return false;
    if (blockApi) {
      if (allowLocalMedia && isSafeLocalMediaPath(url, parsed)) return true;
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
    if (isSafeRelativePath(trimmed, true, true)) return trimmed;
    return '';
  }

  if (/^(https?:|mailto:)/i.test(trimmed)) return trimmed;
  if (trimmed.startsWith('#')) return trimmed;
  if (isSafeRelativePath(trimmed, false)) return trimmed;
  return '';
}

export function sanitizeInternalPath(raw: string | null | undefined, fallback = '/messages'): string {
  const trimmed = String(raw || '').trim();
  if (!trimmed || UNSAFE_URL_CHARS.test(trimmed)) return fallback;
  if (!isSafeRelativePath(trimmed, true)) return fallback;
  try {
    const parsed = new URL(trimmed, SENTINEL_ORIGIN);
    if (parsed.origin !== SENTINEL_ORIGIN) return fallback;
    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return fallback;
  }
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
