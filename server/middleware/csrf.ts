/* ==========================================================================
   CSRF & Content-Type Middleware · 同源 Sec-Fetch-Site / Origin + JSON 门禁
   ========================================================================== */

import type { MiddlewareHandler } from 'hono';
import { ERROR_CODES } from '../../shared/constants';
import { resolveTrustedOrigins, type AppEnv } from '../env';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export function checkCsrfOrigin(request: Request, env: AppEnv): boolean {
  if (SAFE_METHODS.has(request.method)) return true;

  let reqOrigin = '';
  try {
    reqOrigin = new URL(request.url).origin;
  } catch {
    return false;
  }

  const trustedSet = resolveTrustedOrigins(env);
  const isAllowedOrigin = (val: string): boolean => val === reqOrigin || trustedSet.has(val);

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

  /* 非浏览器客户端（无 Origin / Referer）放行，配合下方严格 JSON Content-Type 门禁 */
  return true;
}

export function hasStrictJsonContentType(request: Request): boolean {
  if (!WRITE_METHODS.has(request.method)) return true;

  const ct = (request.headers.get('content-type') || '').trim().toLowerCase();
  if (ct) {
    return ct === 'application/json' || ct.startsWith('application/json;');
  }

  const rawLen = (request.headers.get('content-length') || '').trim();
  const contentLen = rawLen ? Number(rawLen) : 0;
  return contentLen === 0 && request.body === null;
}

export function createCsrfMiddleware(env: AppEnv): MiddlewareHandler {
  return async (c, next) => {
    if (c.req.method === 'OPTIONS') {
      return c.body(null, 204);
    }

    if (!checkCsrfOrigin(c.req.raw, env)) {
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
