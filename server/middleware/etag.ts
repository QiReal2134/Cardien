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
  return `W/"${bytes.byteLength.toString(16)}-${(h1 >>> 0).toString(16)}${(h2 >>> 0).toString(16)}"`;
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

export function createEtagMiddleware(): MiddlewareHandler {
  return async (c, next) => {
    await next();

    const method = c.req.method;
    if ((method !== 'GET' && method !== 'HEAD') || !c.res || c.res.status !== 200) {
      return;
    }

    const res = c.res;
    const bodyBuf = await res.arrayBuffer();
    const bodyBytes = new Uint8Array(bodyBuf);
    const headers = new Headers(res.headers);
    const etag = headers.get('etag') || computeWeakEtag(bodyBytes);
    headers.set('ETag', etag);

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

    c.res = new Response(method === 'HEAD' ? null : bodyBytes, {
      status: 200,
      statusText: res.statusText,
      headers,
    });
  };
}
