const MAX_EXCERPT_CACHE_ENTRIES = 200;
const MAX_EXCERPT_INPUT_LEN = 16_384;
const excerptCache = new Map<string, string>();

export function extractPlainExcerpt(markdown: string, maxLen = 180, layout: 'inline' | 'multiline' = 'inline'): string {
  const raw = String(markdown || '');
  if (!raw.trim()) return '';
  const canCache = typeof window !== 'undefined' && raw.length <= MAX_EXCERPT_INPUT_LEN;
  const cacheKey = canCache ? `${layout}\0${maxLen}\0${raw}` : '';
  if (canCache) {
    const cached = excerptCache.get(cacheKey);
    if (cached !== undefined) {
      excerptCache.delete(cacheKey);
      excerptCache.set(cacheKey, cached);
      return cached;
    }
  }

  const plain = raw
    .replace(/```[\s\S]*?```/g, code => Number.isFinite(maxLen) ? ' [代码] ' : code)
    .replace(/!\[([^\[\]]*)\]\([^)]*\)/g, (_, alt: string) => (alt ? `[图片:${alt}]` : '[图片]'))
    .replace(/\[([^\[\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^[#>*\-\s]+/gm, '')
    // A stripped underscore can turn a mention into a different member's name.
    .replace(/@[\p{L}\p{N}_][\p{L}\p{M}\p{N}_·-]{0,31}|[`*_~]/gu, part => part.startsWith('@') ? part : '')
    .trim();
  const text = layout === 'multiline'
    ? plain.replace(/\s+/g, space => /[\r\n]/.test(space) ? '\n' : ' ')
    : plain.replace(/\s+/g, ' ');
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
