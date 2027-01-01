/* ==========================================================================
   LoginWall Middleware · 三档登录墙（none / soft / hard，根治 P1-12）
   - none：游客与登录用户一致可读
   - soft：游客仅允许 GET/HEAD 访问白名单路径 + 显式允许参数集合（禁止历史翻页参数）
   - hard：游客仅允许访问白名单（auth / config / setup / bootstrap / health / permissions/me）
   ========================================================================== */

import type { MiddlewareHandler } from 'hono';
import { ERROR_CODES, type LoginWallMode } from '../../shared/constants';
import { PERM, hasPerm } from '../../shared/permissions';
import type { DbClient } from '../db/client';
import { getCachedSiteConfigRow } from '../db/queries/config';
import type { KvStore } from '../services/cache-kv';
import type { AuthUser } from './auth';

export const LOGIN_WALL_CACHE_KEY = 'site:login_wall';
const WALL_CACHE_TTL_SEC = 10;

export const ALWAYS_ALLOW_EXACT: ReadonlySet<string> = new Set([
  '/api/config',
  '/api/setup/status',
  '/api/setup/initialize',
  '/api/bootstrap',
  '/api/health',
  '/api/permissions/me',
  '/api/newsletter/confirm',
  '/api/newsletter/unsubscribe',
]);

/**
 * 软墙下按「路径 + 显式允许查询参数集合」放行（修复 CODE-REVIEW P1-12）
 */
export const SOFT_WALL_PARAM_WHITELIST: Readonly<Record<string, ReadonlySet<string>>> = {
  '/api/post': new Set(['id', 'slug']),
  '/api/post/comments': new Set(['postId', 'id', 'limit']),
  '/api/user/profile': new Set(['id', 'userId']),
  '/api/block': new Set(['id', 'slug']),
  '/api/chat/rooms': new Set<string>([]),
  '/api/chat/messages': new Set(['room', 'limit']),
  '/api/toys/transfer': new Set(['code']),
  '/api/toys/transfer/download': new Set(['code']),
  '/api/toys/quizzes': new Set(['limit']),
  '/api/toys/quiz': new Set(['code']),
  '/api/toys/amas': new Set(['limit']),
  '/api/toys/ama': new Set(['code']),
  '/api/game/leaderboard': new Set(['mode', 'limit']),
  '/api/game/lobby': new Set<string>([]),
};

export interface EffectiveLoginWall {
  initialized: boolean;
  mode: LoginWallMode;
}

export async function invalidateLoginWallCache(kv?: KvStore | null): Promise<void> {
  if (!kv) return;
  try {
    await kv.delete(LOGIN_WALL_CACHE_KEY);
  } catch {
    /* ignore */
  }
}

export async function getEffectiveLoginWall(
  db: DbClient,
  kv?: KvStore | null
): Promise<EffectiveLoginWall> {
  if (kv) {
    try {
      const cached = await kv.get(LOGIN_WALL_CACHE_KEY);
      if (cached) {
        const parsed = JSON.parse(cached) as Partial<EffectiveLoginWall>;
        if (
          typeof parsed.initialized === 'boolean' &&
          (parsed.mode === 'none' || parsed.mode === 'soft' || parsed.mode === 'hard')
        ) {
          return { initialized: parsed.initialized, mode: parsed.mode };
        }
      }
    } catch {
      /* ignore cache parse error */
    }
  }

  const { initialized, config } = await getCachedSiteConfigRow(db, kv);
  const entry: EffectiveLoginWall = {
    initialized,
    mode: initialized ? config.loginWall : 'none',
  };

  if (kv) {
    try {
      await kv.put(LOGIN_WALL_CACHE_KEY, JSON.stringify(entry), {
        expirationTtl: WALL_CACHE_TTL_SEC,
      });
    } catch {
      /* ignore cache write error */
    }
  }

  return entry;
}

function hasOnlyAllowedParams(searchParams: URLSearchParams, allowed: ReadonlySet<string>): boolean {
  for (const key of searchParams.keys()) {
    if (!allowed.has(key)) return false;
  }
  return true;
}

export function isSoftWallAllowedRequest(method: string, url: URL): boolean {
  if (method !== 'GET' && method !== 'HEAD') return false;
  if (
    url.pathname.startsWith('/api/upload/local-public/') &&
    url.pathname.length > '/api/upload/local-public/'.length
  ) {
    return Array.from(url.searchParams.keys()).length === 0;
  }
  const allowedParams = SOFT_WALL_PARAM_WHITELIST[url.pathname];
  if (!allowedParams) return false;
  if (!hasOnlyAllowedParams(url.searchParams, allowedParams)) return false;

  if (url.pathname === '/api/post') {
    return Boolean(url.searchParams.get('id')?.trim() || url.searchParams.get('slug')?.trim());
  }
  if (url.pathname === '/api/block') {
    return Boolean(url.searchParams.get('id')?.trim() || url.searchParams.get('slug')?.trim());
  }
  return true;
}

export interface LoginWallMiddlewareDeps {
  db: DbClient;
  kv?: KvStore;
}

export function createLoginWallMiddleware(deps: LoginWallMiddlewareDeps): MiddlewareHandler {
  return async (c, next) => {
    const path = c.req.path;
    if (path.startsWith('/api/auth/') || ALWAYS_ALLOW_EXACT.has(path)) {
      await next();
      return;
    }

    const user = c.get('user' as never) as AuthUser | null | undefined;
    if (user) {
      if (!hasPerm(user.permissions, PERM.ENTER_SITE)) {
        return c.json(
          {
            success: false,
            error: { code: ERROR_CODES.FORBIDDEN, message: '当前账号无权访问社区' },
          },
          403
        );
      }
      await next();
      return;
    }

    const { mode } = await getEffectiveLoginWall(deps.db, deps.kv);
    if (mode === 'none') {
      await next();
      return;
    }

    if (mode === 'soft') {
      const url = new URL(c.req.url);
      if (isSoftWallAllowedRequest(c.req.method, url)) {
        await next();
        return;
      }
    }

    return c.json(
      {
        success: false,
        error: {
          code: ERROR_CODES.LOGIN_WALL_REQUIRED,
          message: '当前社区访问受限，请先登录',
        },
      },
      401
    );
  };
}
