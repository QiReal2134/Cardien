/* ==========================================================================
   Rate Limit & Anti-Lockout Middleware · KV 滑动窗口限流 + 账号:IP 防锁死（根治 P1-4）
   ========================================================================== */

import type { MiddlewareHandler } from 'hono';
import { eq, lt, sql } from 'drizzle-orm';
import { ERROR_CODES } from '../../shared/constants';
import type { AppEnv } from '../env';
import type { DbClient } from '../db/client';
import { authLockout, ipAccessLogs } from '../db/schema';
import type { KvStore } from '../services/cache-kv';
import { sha256Hex } from '../services/password';
import { sanitizeTextInput } from './security';

export const LOCKOUT_THRESHOLD = 5;
export const MAX_LOCKOUT_FAILURES = 10;
export const LOCKOUT_WINDOW_MS = 15 * 60_000;
export const LOCKOUT_WINDOW_SEC = Math.ceil(LOCKOUT_WINDOW_MS / 1000);

export interface RateLimitResult {
  allowed: boolean;
  count: number;
  limit: number;
  retryAfterSec: number;
}

export interface AuthLockoutState {
  locked: boolean;
  failures: number;
  lockUntilMs: number;
  resetAtMs: number;
  retryAfterSec: number;
}

interface StoredLockoutPayload {
  failures: number;
  lockUntilMs: number;
  resetAtMs: number;
}

function parseKvCounter(raw: string | null): number {
  if (!raw) return 0;
  if (raw.startsWith('{')) {
    try {
      const parsed = JSON.parse(raw) as { count?: unknown };
      const num = Number(parsed?.count ?? 0);
      return Number.isFinite(num) && num > 0 ? num : 0;
    } catch {
      return 0;
    }
  }
  const num = Number(raw);
  return Number.isFinite(num) && num > 0 ? num : 0;
}

/**
 * KV 滑动窗口限流器：合并当前窗口与上一窗口按剩余时间加权的计数。
 */
export async function checkSlidingWindowLimit(
  kv: KvStore,
  keyBase: string,
  limit: number,
  windowMs: number,
  nowMs: number = Date.now()
): Promise<RateLimitResult> {
  if (!Number.isFinite(limit) || limit <= 0) {
    return { allowed: true, count: 0, limit: 0, retryAfterSec: 0 };
  }

  const safeWindowMs = Math.max(100, Math.floor(windowMs));
  const bucket = Math.floor(nowMs / safeWindowMs);
  const elapsedMs = nowMs % safeWindowMs;
  const prevWeight = Math.max(0, (safeWindowMs - elapsedMs) / safeWindowMs);
  const ttlSec = Math.max(2, Math.ceil(safeWindowMs / 1000) * 2);

  const curKey = `rl:${keyBase}:${bucket}`;
  const prevKey = `rl:${keyBase}:${bucket - 1}`;

  const [curCount, prevRaw] = await Promise.all([
    kv.incrWithTtl(curKey, ttlSec, 1),
    kv.get(prevKey),
  ]);

  const prevCount = parseKvCounter(prevRaw);
  const effectiveCount = prevCount * prevWeight + curCount;
  const allowed = effectiveCount <= limit;
  const retryAfterSec = allowed ? 0 : Math.max(1, Math.ceil((safeWindowMs - elapsedMs) / 1000));

  return {
    allowed,
    count: Math.ceil(effectiveCount),
    limit,
    retryAfterSec,
  };
}

export async function checkRouteRateLimit(
  kv: KvStore,
  scope: string,
  identity: string,
  limit: number,
  windowMs = 60_000,
  nowMs: number = Date.now()
): Promise<RateLimitResult> {
  const safeId = String(identity || 'unknown').trim().slice(0, 128) || 'unknown';
  return checkSlidingWindowLimit(kv, `${scope}:${safeId}`, limit, windowMs, nowMs);
}

/**
 * 根治 P1-4：锁定键为 `action:sha256(normalizedAccount + ':' + clientIp)`，
 * 仅锁定同一账号在同一来源 IP 的连续失败，彻底防止跨 IP 定向锁死受害者。
 */
export function buildAuthLockKey(action: string, account: string, clientIp: string): string {
  const normAcc = String(account || '').trim().toLowerCase();
  const normIp = String(clientIp || 'unknown').trim().toLowerCase() || 'unknown';
  const digest = sha256Hex(`${normAcc}:${normIp}`);
  return `${action}:${digest}`;
}

export function computeLockoutDurationMs(failures: number): number {
  if (failures < LOCKOUT_THRESHOLD) return 0;
  const capped = Math.min(MAX_LOCKOUT_FAILURES, failures);
  const exponent = Math.min(5, capped - LOCKOUT_THRESHOLD);
  return Math.min(900_000, 30_000 * 2 ** exponent);
}

function parseLockoutKv(raw: string | null): StoredLockoutPayload | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<StoredLockoutPayload>;
    if (
      parsed &&
      typeof parsed.failures === 'number' &&
      typeof parsed.lockUntilMs === 'number' &&
      typeof parsed.resetAtMs === 'number'
    ) {
      return {
        failures: parsed.failures,
        lockUntilMs: parsed.lockUntilMs,
        resetAtMs: parsed.resetAtMs,
      };
    }
    return null;
  } catch {
    return null;
  }
}

export async function getAuthLockoutState(
  db: DbClient,
  kv: KvStore,
  action: string,
  account: string,
  clientIp: string,
  nowMs: number = Date.now()
): Promise<AuthLockoutState> {
  const empty: AuthLockoutState = {
    locked: false,
    failures: 0,
    lockUntilMs: 0,
    resetAtMs: 0,
    retryAfterSec: 0,
  };
  if (!account.trim()) return empty;

  const lockKey = buildAuthLockKey(action, account, clientIp);
  const kvKey = `lockout:${lockKey}`;

  const fromKv = parseLockoutKv(await kv.get(kvKey));
  if (fromKv) {
    if (fromKv.resetAtMs <= nowMs) {
      await Promise.allSettled([
        kv.delete(kvKey),
        db.delete(authLockout).where(eq(authLockout.lockKey, lockKey)),
      ]);
      return empty;
    }
    const locked = fromKv.lockUntilMs > nowMs;
    return {
      locked,
      failures: fromKv.failures,
      lockUntilMs: fromKv.lockUntilMs,
      resetAtMs: fromKv.resetAtMs,
      retryAfterSec: locked ? Math.max(1, Math.ceil((fromKv.lockUntilMs - nowMs) / 1000)) : 0,
    };
  }

  try {
    const rows = await db
      .select({
        failures: authLockout.failures,
        lockUntil: authLockout.lockUntil,
        resetAt: authLockout.resetAt,
      })
      .from(authLockout)
      .where(eq(authLockout.lockKey, lockKey))
      .limit(1);

    const row = rows[0];
    if (!row) return empty;

    const resetAtMs = row.resetAt instanceof Date ? row.resetAt.getTime() : Date.parse(String(row.resetAt));
    const lockUntilMs = row.lockUntil
      ? row.lockUntil instanceof Date
        ? row.lockUntil.getTime()
        : Date.parse(String(row.lockUntil))
      : 0;

    if (!Number.isFinite(resetAtMs) || resetAtMs <= nowMs) {
      await db.delete(authLockout).where(eq(authLockout.lockKey, lockKey));
      return empty;
    }

    const payload: StoredLockoutPayload = {
      failures: Math.min(MAX_LOCKOUT_FAILURES, Math.max(0, Number(row.failures || 0))),
      lockUntilMs: Number.isFinite(lockUntilMs) ? lockUntilMs : 0,
      resetAtMs,
    };
    const remainingSec = Math.max(1, Math.ceil((resetAtMs - nowMs) / 1000));
    await kv.put(kvKey, JSON.stringify(payload), { expirationTtl: remainingSec });

    const locked = payload.lockUntilMs > nowMs;
    return {
      locked,
      failures: payload.failures,
      lockUntilMs: payload.lockUntilMs,
      resetAtMs: payload.resetAtMs,
      retryAfterSec: locked ? Math.max(1, Math.ceil((payload.lockUntilMs - nowMs) / 1000)) : 0,
    };
  } catch {
    return empty;
  }
}

/**
 * 记录一次认证失败：
 * - 固定 15 分钟统计窗口（resetAt 到达后硬重置，绝不因低频错误请求无限续期）；
 * - failures 封顶在 MAX_LOCKOUT_FAILURES (10)；
 * - 持久化至 KV 与 PostgreSQL `auth_lockout`。
 */
export async function recordAuthFailure(
  db: DbClient,
  kv: KvStore,
  action: string,
  account: string,
  clientIp: string,
  nowMs: number = Date.now()
): Promise<AuthLockoutState> {
  const lockKey = buildAuthLockKey(action, account, clientIp);
  const kvKey = `lockout:${lockKey}`;
  const nowDate = new Date(nowMs);
  const freshResetDate = new Date(nowMs + LOCKOUT_WINDOW_MS);

  let nextFailures = 1;
  let nextResetAtMs = nowMs + LOCKOUT_WINDOW_MS;
  let nextLockUntilMs = 0;

  try {
    /* 原子自增：在 PostgreSQL 单语句内完成窗口判定与 failures + 1，消除并发读-改-写丢计数 */
    const rows = await db
      .insert(authLockout)
      .values({
        lockKey,
        failures: 1,
        lockUntil: null,
        resetAt: freshResetDate,
        updatedAt: nowDate,
      })
      .onConflictDoUpdate({
        target: authLockout.lockKey,
        set: {
          failures: sql`CASE WHEN ${authLockout.resetAt} > ${nowDate} THEN LEAST(${MAX_LOCKOUT_FAILURES}, ${authLockout.failures} + 1) ELSE 1 END`,
          resetAt: sql`CASE WHEN ${authLockout.resetAt} > ${nowDate} THEN ${authLockout.resetAt} ELSE ${freshResetDate} END`,
          updatedAt: nowDate,
        },
      })
      .returning({
        failures: authLockout.failures,
        resetAt: authLockout.resetAt,
      });

    const row = rows[0];
    if (row) {
      nextFailures = Math.min(MAX_LOCKOUT_FAILURES, Math.max(1, Number(row.failures || 1)));
      nextResetAtMs =
        row.resetAt instanceof Date ? row.resetAt.getTime() : Date.parse(String(row.resetAt));
      if (!Number.isFinite(nextResetAtMs)) nextResetAtMs = nowMs + LOCKOUT_WINDOW_MS;
      const lockDurationMs = computeLockoutDurationMs(nextFailures);
      nextLockUntilMs = lockDurationMs > 0 ? nowMs + lockDurationMs : 0;
      if (nextLockUntilMs > 0) {
        const lockUntilDate = new Date(nextLockUntilMs);
        await db
          .update(authLockout)
          .set({
            lockUntil: sql`GREATEST(COALESCE(${authLockout.lockUntil}, ${lockUntilDate}), ${lockUntilDate})`,
            updatedAt: nowDate,
          })
          .where(eq(authLockout.lockKey, lockKey));
      }
    }
  } catch {
    /* 测试桩降级：DB 不可用时回退 KV 路径 */
    const current = await getAuthLockoutState(db, kv, action, account, clientIp, nowMs);
    const windowActive = current.resetAtMs > nowMs;
    nextFailures = windowActive ? Math.min(MAX_LOCKOUT_FAILURES, current.failures + 1) : 1;
    nextResetAtMs = windowActive ? current.resetAtMs : nowMs + LOCKOUT_WINDOW_MS;
    const lockDurationMs = computeLockoutDurationMs(nextFailures);
    nextLockUntilMs = lockDurationMs > 0 ? nowMs + lockDurationMs : 0;
  }

  const payload: StoredLockoutPayload = {
    failures: nextFailures,
    lockUntilMs: nextLockUntilMs,
    resetAtMs: nextResetAtMs,
  };
  const ttlSec = Math.max(1, Math.ceil((Math.max(nextResetAtMs, nextLockUntilMs) - nowMs) / 1000));
  await kv.put(kvKey, JSON.stringify(payload), { expirationTtl: ttlSec });

  const locked = nextLockUntilMs > nowMs;
  return {
    locked,
    failures: nextFailures,
    lockUntilMs: nextLockUntilMs,
    resetAtMs: nextResetAtMs,
    retryAfterSec: locked ? Math.max(1, Math.ceil((nextLockUntilMs - nowMs) / 1000)) : 0,
  };
}

/**
 * 密码验证成功时立即清除 `(account, ip)` 锁定记录（根治 P1-4）。
 */
export async function clearAuthLockout(
  db: DbClient,
  kv: KvStore,
  action: string,
  account: string,
  clientIp: string
): Promise<void> {
  if (!account.trim()) return;
  const lockKey = buildAuthLockKey(action, account, clientIp);
  const kvKey = `lockout:${lockKey}`;
  await Promise.allSettled([
    kv.delete(kvKey),
    db.delete(authLockout).where(eq(authLockout.lockKey, lockKey)),
  ]);
}

let ipLogPruneCounter = 0;

export async function recordIpAccess(
  db: DbClient,
  kv: KvStore,
  params: {
    ip: string;
    path: string;
    method: string;
    userAgent?: string;
    isBlocked: boolean;
    nowMs?: number;
  }
): Promise<void> {
  const ip = (params.ip || 'unknown').slice(0, 64);
  const nowMs = params.nowMs ?? Date.now();

  try {
    /* 429 洪泛保护：单秒内同一 IP 超过 5 次拦截时先在 KV 聚合，防止击穿 PG 写入 */
    const floodKey = `ipflood:${ip}:${Math.floor(nowMs / 1000)}`;
    if (params.isBlocked) {
      const blockedInSec = await kv.incrWithTtl(floodKey, 2, 1);
      if (blockedInSec > 5) {
        await kv.incrWithTtl(`ippending:hits:${ip}`, 60, 1);
        await kv.incrWithTtl(`ippending:blocked:${ip}`, 60, 1);
        return;
      }
    }

    const [pendingHitsRaw, pendingBlockedRaw] = await Promise.all([
      kv.get(`ippending:hits:${ip}`),
      kv.get(`ippending:blocked:${ip}`),
    ]);
    const pendingHits = parseKvCounter(pendingHitsRaw);
    const pendingBlocked = parseKvCounter(pendingBlockedRaw);
    if (pendingHits > 0 || pendingBlocked > 0) {
      await Promise.allSettled([
        kv.delete(`ippending:hits:${ip}`),
        kv.delete(`ippending:blocked:${ip}`),
      ]);
    }

    const hitDelta = 1 + pendingHits;
    const blockedDelta = (params.isBlocked ? 1 : 0) + pendingBlocked;
    const nowDate = new Date(nowMs);
    const safeMethod = sanitizeTextInput(params.method || 'GET', { singleLine: true }).slice(0, 16) || 'GET';
    const safePath = sanitizeTextInput(params.path || '/', { singleLine: true }).slice(0, 255) || '/';
    const safeUa = sanitizeTextInput(params.userAgent || '', { singleLine: true }).slice(0, 255);

    await db
      .insert(ipAccessLogs)
      .values({
        ip,
        hitCount: hitDelta,
        blockedCount: blockedDelta,
        lastMethod: safeMethod,
        lastPath: safePath,
        lastUserAgent: safeUa,
        firstSeenAt: nowDate,
        lastSeenAt: nowDate,
      })
      .onConflictDoUpdate({
        target: ipAccessLogs.ip,
        set: {
          hitCount: sql`${ipAccessLogs.hitCount} + ${hitDelta}`,
          blockedCount: sql`${ipAccessLogs.blockedCount} + ${blockedDelta}`,
          lastMethod: safeMethod,
          lastPath: safePath,
          lastUserAgent: safeUa,
          lastSeenAt: nowDate,
        },
      });

    ipLogPruneCounter += 1;
    if (ipLogPruneCounter >= 500) {
      ipLogPruneCounter = 0;
      const cutoff = new Date(nowMs - 90 * 86400_000);
      await db.delete(ipAccessLogs).where(lt(ipAccessLogs.lastSeenAt, cutoff));
    }
  } catch {
    /* 访问日志异常绝不阻断业务请求 */
  }
}

export interface IpRateLimitMiddlewareDeps {
  db: DbClient;
  kv: KvStore;
  env: AppEnv;
  now?: () => number;
}

export function createIpRateLimitMiddleware(deps: IpRateLimitMiddlewareDeps): MiddlewareHandler {
  return async (c, next) => {
    if (c.req.method === 'OPTIONS') {
      await next();
      return;
    }

    const clientIp = (c.get('clientIp' as never) as string | undefined) || 'unknown';
    const nowMs = deps.now ? deps.now() : Date.now();
    const limit = deps.env.IP_RATE_LIMIT;
    const windowMs = deps.env.IP_RATE_WINDOW_MS;

    const result = await checkSlidingWindowLimit(
      deps.kv,
      `ip:${clientIp}`,
      limit,
      windowMs,
      nowMs
    );

    await recordIpAccess(deps.db, deps.kv, {
      ip: clientIp,
      path: c.req.path,
      method: c.req.method,
      userAgent: c.req.header('user-agent') || '',
      isBlocked: !result.allowed,
      nowMs,
    });

    if (!result.allowed) {
      c.header('Retry-After', String(Math.max(1, result.retryAfterSec)));
      return c.json(
        {
          success: false,
          error: { code: ERROR_CODES.RATE_LIMITED, message: '请求过于频繁，请稍后再试' },
        },
        429
      );
    }

    await next();
  };
}
