/* ==========================================================================
   ETag Middleware · 弱 ETag 生成与 If-None-Match -> 304 条件响应
   ========================================================================== */

import type { MiddlewareHandler } from 'hono';

const PRESERVED_304_HEADERS = [
  'etag',
  'cache-control',
  'cdn-cache-control',
  'x-edge-cache',
  'vary',
  'content-type',
  'set-cookie',
  'permissions-policy',
  'strict-transport-security',
  'x-content-type-options',
  'x-frame-options',
  'referrer-policy',
  'cross-origin-resource-policy',
  'content-security-policy',
] as const;

export function computeWeakEtag(bytes: Uint8Array): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < bytes.byteLength; i += 1) {
    const b = bytes[i]!;
    h1 = Math.imul(h1 ^ b, 0x01000193);
    h2 = Math.imul(h2 ^ (b + i), 0x85ebca6b);
  }
  const p1 = (h1 >>> 0).toString(16).padStart(8, '0');
  const p2 = (h2 >>> 0).toString(16).padStart(8, '0');
  return `W/"${bytes.byteLength.toString(16)}-${p1}${p2}"`;
}

export function matchesIfNoneMatch(headerValue: string | undefined | null, etag: string): boolean {
  if (!headerValue) return false;
  const strongTag = etag.replace(/^W\//, '');
  return headerValue.split(',').some((raw) => {
    const token = raw.trim();
    if (!token) return false;
    return token === '*' || token === etag || token === strongTag || token.replace(/^W\//, '') === strongTag;
  });
}

const NO_STORE_CACHE_PREFIXES = [
  '/api/auth/',
  '/api/admin/',
  '/api/upload/private/',
  '/api/messages/',
  '/api/permissions/',
  '/api/checkin/status',
  '/api/notifications',
  '/api/user/profile',
  '/api/game/match/',
];
const NO_STORE_CACHE_EXACT: ReadonlySet<string> = new Set([
  '/api/bootstrap',
  '/api/setup/status',
  '/api/post',
  '/api/messages',
]);

function allowsConditionalRevalidation(path: string): boolean {
  if (NO_STORE_CACHE_EXACT.has(path)) return false;
  for (const prefix of NO_STORE_CACHE_PREFIXES) {
    if (path.startsWith(prefix)) return false;
  }
  return true;
}

function appendVaryHeader(headers: Headers, token: string): void {
  const existing = headers.get('vary');
  if (!existing) {
    headers.set('Vary', token);
    return;
  }
  const parts = existing
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (!parts.includes(token.toLowerCase())) {
    headers.set('Vary', `${existing}, ${token}`);
  }
}

export function createEtagMiddleware(): MiddlewareHandler {
  return async (c, next) => {
    await next();

    const method = c.req.method;
    if ((method !== 'GET' && method !== 'HEAD') || !c.res || c.res.status !== 200) {
      return;
    }

    const res = c.res;
    const contentType = res.headers.get('content-type') || '';
    if (contentType.toLowerCase().includes('text/event-stream')) {
      return;
    }
    const existingCacheControl = res.headers.get('cache-control') || '';
    if (res.headers.has('set-cookie') || /\bno-store\b/i.test(existingCacheControl)) {
      return;
    }

    /* 敏感路径直接强制 no-store 并跳过 ETag / 304 协商，避免浏览器磁盘缓存私密响应 */
    if (!allowsConditionalRevalidation(c.req.path)) {
      if (!existingCacheControl) {
        try {
          res.headers.set('Cache-Control', 'no-store');
        } catch {
          const cloned = new Headers(res.headers);
          cloned.set('Cache-Control', 'no-store');
          c.res = new Response(res.body, {
            status: res.status,
            statusText: res.statusText,
            headers: cloned,
          });
        }
      }
      return;
    }

    const existingEtag = res.headers.get('etag');
    if (existingEtag) {
      const headers = new Headers(res.headers);
      if (!headers.has('cache-control')) {
        headers.set('Cache-Control', 'private, no-cache');
      }
      appendVaryHeader(headers, 'Accept-Encoding');
      const effectiveCacheControl = headers.get('cache-control') || '';
      if (!/\bpublic\b/i.test(effectiveCacheControl)) {
        appendVaryHeader(headers, 'Cookie');
      }

      const ifNoneMatch = c.req.header('if-none-match');
      if (matchesIfNoneMatch(ifNoneMatch, existingEtag)) {
        const notModifiedHeaders = new Headers();
        for (const name of PRESERVED_304_HEADERS) {
          const val = headers.get(name);
          if (val !== null) notModifiedHeaders.set(name, val);
        }
        c.res = new Response(null, { status: 304, headers: notModifiedHeaders });
        return;
      }

      c.res = new Response(method === 'HEAD' ? null : res.body, {
        status: 200,
        statusText: res.statusText,
        headers,
      });
      return;
    }

    // Immutable local media has a unique URL and can be up to 1 GiB. Never buffer it for an ETag.
    if (method === 'HEAD' || c.req.path.startsWith('/api/upload/local-public/')) {
      return;
    }

    const bodyBuf = await res.arrayBuffer();
    const bodyBytes = new Uint8Array(bodyBuf);
    const headers = new Headers(res.headers);
    const etag = computeWeakEtag(bodyBytes);
    headers.set('ETag', etag);

    /* 允许浏览器保存非敏感只读接口的 ETag 并在下次请求携带 If-None-Match -> 304 */
    if (!headers.has('cache-control')) {
      headers.set('Cache-Control', 'private, no-cache');
    }

    appendVaryHeader(headers, 'Accept-Encoding');
    const effectiveCacheControl = headers.get('cache-control') || '';
    if (!/\bpublic\b/i.test(effectiveCacheControl)) {
      appendVaryHeader(headers, 'Cookie');
    }

    const ifNoneMatch = c.req.header('if-none-match');
    if (matchesIfNoneMatch(ifNoneMatch, etag)) {
      const notModifiedHeaders = new Headers();
      for (const name of PRESERVED_304_HEADERS) {
        const val = headers.get(name);
        if (val !== null) notModifiedHeaders.set(name, val);
      }
      c.res = new Response(null, { status: 304, headers: notModifiedHeaders });
      return;
    }

    c.res = new Response(bodyBytes, {
      status: 200,
      statusText: res.statusText,
      headers,
    });
  };
}
