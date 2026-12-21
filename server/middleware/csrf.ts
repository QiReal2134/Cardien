/* ==========================================================================
   CSRF & Content-Type Middleware · 同源 Sec-Fetch-Site / Origin + JSON 门禁
   ========================================================================== */

import type { MiddlewareHandler } from 'hono';
import { ERROR_CODES, SESSION_COOKIE_NAME } from '../../shared/constants';
import { resolveTrustedOrigins, type AppEnv } from '../env';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

function hasSessionCookie(request: Request): boolean {
  const rawCookie = request.headers.get('cookie') || '';
  if (!rawCookie) return false;
  for (const part of rawCookie.split(';')) {
    const idx = part.indexOf('=');
    if (idx !== -1 && part.slice(0, idx).trim() === SESSION_COOKIE_NAME) {
      return true;
    }
  }
  return false;
}

export function checkCsrfOrigin(
  request: Request,
  env: AppEnv,
  precomputedTrustedSet?: ReadonlySet<string>
): boolean {
  if (SAFE_METHODS.has(request.method)) return true;

  let reqOrigin = '';
  try {
    reqOrigin = new URL(request.url).origin;
  } catch {
    return false;
  }

  const trustedSet = precomputedTrustedSet ?? resolveTrustedOrigins(env);
  /* 生产环境下反代上游可能为 http://（Host 透传），不得因 reqOrigin 为 http:// 而放行明文 Origin */
  const allowReqOrigin = env.NODE_ENV !== 'production' || reqOrigin.startsWith('https://');
  const isAllowedOrigin = (val: string): boolean =>
    (allowReqOrigin && val === reqOrigin) || trustedSet.has(val);

  const secFetchSite = (request.headers.get('sec-fetch-site') || '').trim().toLowerCase();
  const origin = (request.headers.get('origin') || '').trim();

  if (secFetchSite) {
    if (secFetchSite === 'cross-site') return false;
    if (secFetchSite === 'same-site' && (!origin || !trustedSet.has(origin))) return false;
    if (secFetchSite === 'none' && (!origin || !isAllowedOrigin(origin))) return false;
    if (
      secFetchSite !== 'same-origin' &&
      secFetchSite !== 'same-site' &&
      secFetchSite !== 'none'
    ) {
      return false;
    }
  }

  if (origin) {
    return isAllowedOrigin(origin);
  }

  const referer = (request.headers.get('referer') || '').trim();
  if (referer) {
    try {
      return isAllowedOrigin(new URL(referer).origin);
    } catch {
      return false;
    }
  }

  /* 携带会话 Cookie 的写请求必须至少提供一项同源信号（Sec-Fetch-Site / Origin / Referer） */
  if (!secFetchSite && hasSessionCookie(request)) {
    return false;
  }

  /* 无会话 Cookie 的非浏览器客户端放行，配合下方严格 JSON Content-Type 门禁 */
  return true;
}

export function hasStrictJsonContentType(request: Request): boolean {
  if (!WRITE_METHODS.has(request.method)) return true;

  const ct = (request.headers.get('content-type') || '').trim().toLowerCase();
  if (ct) {
    if (request.method === 'POST') {
      try {
        if (new URL(request.url).pathname === '/api/toys/transfer/file') {
          return ct === 'multipart/form-data' || ct.startsWith('multipart/form-data;');
        }
      } catch {
        /* ignore */
      }
    }
    if (request.method === 'PUT') {
      try {
        if (new URL(request.url).pathname.startsWith('/api/upload/local-put/')) {
          return true;
        }
      } catch {
        /* ignore */
      }
    }
    return ct === 'application/json' || ct.startsWith('application/json;');
  }

  /* 携带会话 Cookie 的 POST 请求即使为空体也必须声明 application/json，阻断跨站简单表单/Beacon 写请求 */
  if (request.method === 'POST' && hasSessionCookie(request)) {
    return false;
  }

  const rawLen = (request.headers.get('content-length') || '').trim();
  const contentLen = rawLen ? Number(rawLen) : 0;
  return contentLen === 0 && request.body === null;
}

export function createCsrfMiddleware(env: AppEnv): MiddlewareHandler {
  const trustedSet = resolveTrustedOrigins(env);

  return async (c, next) => {
    if (c.req.method === 'OPTIONS') {
      return c.body(null, 204);
    }

    if (!checkCsrfOrigin(c.req.raw, env, trustedSet)) {
      return c.json(
        {
          success: false,
          error: { code: ERROR_CODES.CSRF_REJECTED, message: '非法跨站请求来源' },
        },
        403
      );
    }

    if (!hasStrictJsonContentType(c.req.raw)) {
      return c.json(
        {
          success: false,
          error: {
            code: ERROR_CODES.UNSUPPORTED_MEDIA_TYPE,
            message: '写请求必须使用 application/json',
          },
        },
        415
      );
    }

    await next();
  };
}
