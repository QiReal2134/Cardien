/* ==========================================================================
   Rate Limit & Anti-Lockout Middleware · KV 滑动窗口限流 + 账号:IP 防锁死（根治 P1-4）
   ========================================================================== */

import type { MiddlewareHandler } from 'hono';
import { and, eq, isNull, lt, or, sql } from 'drizzle-orm';
import { ERROR_CODES } from '../../shared/constants';
import type { AppEnv } from '../env';
import type { DbClient } from '../db/client';
import { authLockout, ipAccessLogs } from '../db/schema';
import { MemoryKvStore, type KvStore } from '../services/cache-kv';
import { sha256Hex } from '../services/password';
import { redactLocalMediaPath, sanitizeTextInput } from './security';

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

const fallbackRateLimitStore = new MemoryKvStore({ maxEntries: 5000 });
const KV_FALLBACK_WARN_INTERVAL_MS = 60_000;
let lastKvFallbackWarnAt = 0;

function previousWindowWeight(windowMs: number, elapsedMs: number): number {
  const weight = (windowMs - elapsedMs) / windowMs;
  return weight >= 0.01 ? weight : 0;
}

// 假设期间没有新请求，按实际计数规则找最早可重试的整秒。跨窗口后，
// 当前计数仍会衰减一个窗口，重试请求本身也占一次额度。
function retryDelaySeconds(
  windowMs: number, elapsedMs: number, limit: number, current: number, previous: number
): number {
  let low = 1;
  let high = Math.ceil((2 * windowMs - elapsedMs) / 1000);
  while (low < high) {
    const seconds = Math.floor((low + high) / 2);
    const elapsed = elapsedMs + seconds * 1000;
    const count = elapsed < windowMs
      ? current + 1 + previous * previousWindowWeight(windowMs, elapsed)
      : 1 + current * previousWindowWeight(windowMs, elapsed - windowMs);
    if (count <= limit) high = seconds;
    else low = seconds + 1;
  }
  return low;
}

/**
 * KV 滑动窗口限流器：合并当前窗口与上一窗口按剩余时间加权的计数。
 * 当远端 KV（如 Redis）短暂异常时自动降级到本地内存限流器并节流告警，避免全站 500。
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
  const prevWeight = previousWindowWeight(safeWindowMs, elapsedMs);
  const ttlSec = Math.max(2, Math.ceil(safeWindowMs / 1000) * 2);

  const curKey = `rl:${keyBase}:${bucket}`;
  const prevKey = `rl:${keyBase}:${bucket - 1}`;

  let curCount: number;
  let prevRaw: string | null;
  try {
    [curCount, prevRaw] = await Promise.all([
      kv.incrWithTtl(curKey, ttlSec, 1),
      prevWeight > 0 ? kv.get(prevKey) : Promise.resolve(null),
    ]);
  } catch (err) {
    if (
      nowMs - lastKvFallbackWarnAt >= KV_FALLBACK_WARN_INTERVAL_MS ||
      nowMs < lastKvFallbackWarnAt
    ) {
      lastKvFallbackWarnAt = nowMs;
      console.warn(
        '[rate-limit] KV unavailable, falling back to local memory limiter:',
        err instanceof Error ? err.message : String(err),
      );
    }
    try {
      [curCount, prevRaw] = await Promise.all([
        fallbackRateLimitStore.incrWithTtl(curKey, ttlSec, 1),
        prevWeight > 0 ? fallbackRateLimitStore.get(prevKey) : Promise.resolve(null),
      ]);
    } catch {
      return { allowed: true, count: 0, limit, retryAfterSec: 0 };
    }
  }

  const prevCount = parseKvCounter(prevRaw);
  const effectiveCount = prevCount * prevWeight + curCount;
  const allowed = effectiveCount <= limit;
  const retryAfterSec = allowed ? 0 : retryDelaySeconds(safeWindowMs, elapsedMs, limit, curCount, prevCount);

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
  /* 身份无法解析（多为缺失可信 IP 头）时跳过，避免全站流量共享同一个 'unknown' 桶被整体限流 */
  if (safeId === 'unknown') {
    return { allowed: true, count: 0, limit, retryAfterSec: 0 };
  }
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
  /* 缺失真实 IP 时回退到账号维度锁定键（`unknown`），防止异常/直连场景下暴力破解锁死完全失效 */
  const effectiveIp = !clientIp || clientIp === 'unknown' ? 'unknown' : clientIp;

  const lockKey = buildAuthLockKey(action, account, effectiveIp);
  const kvKey = `lockout:${lockKey}`;

  // PostgreSQL 是锁定状态的唯一事实源，避免并发请求用旧 KV 快照覆盖新锁定状态。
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
    const safeResetAtMs = Number.isFinite(resetAtMs) ? resetAtMs : 0;
    const safeLockUntilMs = Number.isFinite(lockUntilMs) ? lockUntilMs : 0;

    /* 仅在统计窗口与锁定期均已过期时才清理记录，避免跨窗口边界提前解除仍在生效的锁定 */
    if (safeResetAtMs <= nowMs && safeLockUntilMs <= nowMs) {
      await db.delete(authLockout).where(eq(authLockout.lockKey, lockKey));
      return empty;
    }

    const payload: StoredLockoutPayload = {
      failures: Math.min(MAX_LOCKOUT_FAILURES, Math.max(0, Number(row.failures || 0))),
      lockUntilMs: safeLockUntilMs,
      resetAtMs: safeResetAtMs,
    };
    const locked = payload.lockUntilMs > nowMs;
    return {
      locked,
      failures: payload.failures,
      lockUntilMs: payload.lockUntilMs,
      resetAtMs: payload.resetAtMs,
      retryAfterSec: locked ? Math.max(1, Math.ceil((payload.lockUntilMs - nowMs) / 1000)) : 0,
    };
  } catch {
    /* DB 不可用时降级读取 KV 快照 */
    const fromKv = parseLockoutKv(await kv.get(kvKey).catch(() => null));
    if (!fromKv) return empty;
    if (fromKv.resetAtMs <= nowMs && fromKv.lockUntilMs <= nowMs) {
      await kv.delete(kvKey).catch(() => {});
      return empty;
    }
    const locked = fromKv.lockUntilMs > nowMs;
    return {
      locked,
      failures: Math.min(MAX_LOCKOUT_FAILURES, Math.max(0, fromKv.failures)),
      lockUntilMs: fromKv.lockUntilMs,
      resetAtMs: fromKv.resetAtMs,
      retryAfterSec: locked ? Math.max(1, Math.ceil((fromKv.lockUntilMs - nowMs) / 1000)) : 0,
    };
  }
}

/**
 * 记录一次认证失败：
 * - 固定 15 分钟统计窗口（resetAt 到达后硬重置，绝不因低频错误请求无限续期）；
 * - failures 封顶在 MAX_LOCKOUT_FAILURES (10)；
 * - 持久化至 PostgreSQL `auth_lockout`（DB 异常时降级写入 KV）。
 */
export async function recordAuthFailure(
  db: DbClient,
  kv: KvStore,
  action: string,
  account: string,
  clientIp: string,
  nowMs: number = Date.now()
): Promise<AuthLockoutState> {
  const effectiveIp = !clientIp || clientIp === 'unknown' ? 'unknown' : clientIp;
  const lockKey = buildAuthLockKey(action, account, effectiveIp);
  const kvKey = `lockout:${lockKey}`;
  const nowDate = new Date(nowMs);
  const freshResetDate = new Date(nowMs + LOCKOUT_WINDOW_MS);

  if (!account.trim()) {
    return {
      locked: false,
      failures: 0,
      lockUntilMs: 0,
      resetAtMs: 0,
      retryAfterSec: 0,
    };
  }

  let nextFailures = 1;
  let nextResetAtMs = nowMs + LOCKOUT_WINDOW_MS;
  let nextLockUntilMs = 0;
  let dbSucceeded = false;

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
          failures: sql`CASE WHEN ${authLockout.resetAt} > ${nowDate.toISOString()}::timestamptz THEN LEAST(${MAX_LOCKOUT_FAILURES}, ${authLockout.failures} + 1) ELSE 1 END`,
          resetAt: sql`CASE WHEN ${authLockout.resetAt} > ${nowDate.toISOString()}::timestamptz THEN ${authLockout.resetAt} ELSE ${freshResetDate.toISOString()}::timestamptz END`,
          lockUntil: sql`CASE WHEN ${authLockout.resetAt} <= ${nowDate.toISOString()}::timestamptz AND COALESCE(${authLockout.lockUntil}, ${nowDate.toISOString()}::timestamptz) <= ${nowDate.toISOString()}::timestamptz THEN NULL ELSE ${authLockout.lockUntil} END`,
          updatedAt: nowDate,
        },
      })
      .returning({
        failures: authLockout.failures,
        resetAt: authLockout.resetAt,
        lockUntil: authLockout.lockUntil,
      });

    const row = rows[0];
    if (row) {
      nextFailures = Math.min(MAX_LOCKOUT_FAILURES, Math.max(1, Number(row.failures || 1)));
      nextResetAtMs =
        row.resetAt instanceof Date ? row.resetAt.getTime() : Date.parse(String(row.resetAt));
      if (!Number.isFinite(nextResetAtMs)) nextResetAtMs = nowMs + LOCKOUT_WINDOW_MS;
      const existingLockMs = row.lockUntil
        ? row.lockUntil instanceof Date
          ? row.lockUntil.getTime()
          : Date.parse(String(row.lockUntil))
        : 0;
      const safeExistingLockMs = Number.isFinite(existingLockMs) && existingLockMs > nowMs ? existingLockMs : 0;
      const lockDurationMs = computeLockoutDurationMs(nextFailures);
      const computedLockUntilMs = lockDurationMs > 0 ? nowMs + lockDurationMs : 0;
      nextLockUntilMs = Math.max(safeExistingLockMs, computedLockUntilMs);
      if (computedLockUntilMs > 0) {
        const lockUntilDate = new Date(computedLockUntilMs);
        await db
          .update(authLockout)
          .set({
            lockUntil: sql`GREATEST(COALESCE(${authLockout.lockUntil}, ${lockUntilDate.toISOString()}::timestamptz), ${lockUntilDate.toISOString()}::timestamptz)`,
            updatedAt: nowDate,
          })
          .where(eq(authLockout.lockKey, lockKey));
      }
    }
    /* 1% 概率回收已过期的 auth_lockout 记录，防止凭据填充导致表无限增长 */
    if (Math.random() < 0.01) {
      await db
        .delete(authLockout)
        .where(
          and(
            lt(authLockout.resetAt, nowDate),
            or(isNull(authLockout.lockUntil), lt(authLockout.lockUntil, nowDate))
          )
        )
        .catch(() => {});
    }
    dbSucceeded = true;
  } catch {
    /* 降级：DB 不可用时回退 KV 路径并持久化锁定状态 */
    const fromKv = parseLockoutKv(await kv.get(kvKey).catch(() => null));
    const windowActive = Boolean(fromKv && fromKv.resetAtMs > nowMs);
    nextFailures = windowActive ? Math.min(MAX_LOCKOUT_FAILURES, fromKv!.failures + 1) : 1;
    nextResetAtMs = windowActive ? fromKv!.resetAtMs : nowMs + LOCKOUT_WINDOW_MS;
    const existingLockMs = fromKv && fromKv.lockUntilMs > nowMs ? fromKv.lockUntilMs : 0;
    const lockDurationMs = computeLockoutDurationMs(nextFailures);
    nextLockUntilMs = Math.max(existingLockMs, lockDurationMs > 0 ? nowMs + lockDurationMs : 0);
  }

  if (dbSucceeded) {
    await kv.delete(kvKey).catch(() => {});
  } else {
    const payload: StoredLockoutPayload = {
      failures: nextFailures,
      lockUntilMs: nextLockUntilMs,
      resetAtMs: nextResetAtMs,
    };
    const ttlSec = Math.max(60, Math.ceil((Math.max(nextResetAtMs, nextLockUntilMs) - nowMs) / 1000));
    await kv.put(kvKey, JSON.stringify(payload), { expirationTtl: ttlSec }).catch(() => {});
  }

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

interface BufferedIpEntry {
  ip: string;
  hitDelta: number;
  blockedDelta: number;
  lastMethod: string;
  lastPath: string;
  lastUserAgent: string;
  firstSeenMs: number;
  lastSeenMs: number;
}

interface IpBatchBuffer {
  entries: Map<string, BufferedIpEntry>;
  totalHits: number;
  lastFlushMs: number;
  flushing: Promise<void> | null;
}

const IP_BATCH_MAX_ENTRIES = 2_000;
const IP_BATCH_FLUSH_HITS = 50;
const IP_BATCH_FLUSH_KEYS = 100;
const IP_BATCH_FLUSH_INTERVAL_MS = 15_000;
const IP_LOG_PRUNE_PROBABILITY = 0.01;
const ipBuffers = new WeakMap<object, IpBatchBuffer>();

function getIpBuffer(db: DbClient, nowMs: number): IpBatchBuffer {
  let buf = ipBuffers.get(db as object);
  if (!buf) {
    buf = {
      entries: new Map(),
      totalHits: 0,
      lastFlushMs: nowMs,
      flushing: null,
    };
    ipBuffers.set(db as object, buf);
  }
  return buf;
}

/**
 * 将内存聚合的 IP 访问记录一次性批量写入 PostgreSQL，显著降低高并发下的 DB 写入与行锁争用。
 */
export async function flushIpAccessLogs(
  db: DbClient,
  nowMs: number = Date.now()
): Promise<void> {
  const buf = ipBuffers.get(db as object);
  if (!buf) return;
  if (buf.flushing) {
    await buf.flushing;
  }
  if (buf.entries.size === 0) return;

  const batch = Array.from(buf.entries.values());
  buf.entries.clear();
  buf.totalHits = 0;
  buf.lastFlushMs = nowMs;

  const task = (async () => {
    try {
      const rows = batch.map((e) => ({
        ip: e.ip,
        hitCount: e.hitDelta,
        blockedCount: e.blockedDelta,
        lastMethod: e.lastMethod,
        lastPath: e.lastPath,
        lastUserAgent: e.lastUserAgent,
        firstSeenAt: new Date(e.firstSeenMs),
        lastSeenAt: new Date(e.lastSeenMs),
      }));

      // 分块批量 upsert，避免单条 SQL 参数超限
      for (let i = 0; i < rows.length; i += 100) {
        const chunk = rows.slice(i, i + 100);
        await db
          .insert(ipAccessLogs)
          .values(chunk)
          .onConflictDoUpdate({
            target: ipAccessLogs.ip,
            set: {
              hitCount: sql`${ipAccessLogs.hitCount} + EXCLUDED.hit_count`,
              blockedCount: sql`${ipAccessLogs.blockedCount} + EXCLUDED.blocked_count`,
              lastMethod: sql`EXCLUDED.last_method`,
              lastPath: sql`EXCLUDED.last_path`,
              lastUserAgent: sql`EXCLUDED.last_user_agent`,
              lastSeenAt: sql`GREATEST(${ipAccessLogs.lastSeenAt}, EXCLUDED.last_seen_at)`,
            },
          });
      }

      /* 概率抽样清理（1%），即使在无状态冷启动 Serverless 环境下也能持续回收 90 天前的旧记录 */
      if (Math.random() < IP_LOG_PRUNE_PROBABILITY) {
        const cutoff = new Date(nowMs - 90 * 86400_000);
        await db.delete(ipAccessLogs).where(lt(ipAccessLogs.lastSeenAt, cutoff));
      }
    } catch {
      /* 访问日志异常绝不阻断业务请求 */
    }
  })();

  buf.flushing = task;
  try {
    await task;
  } finally {
    if (buf.flushing === task) {
      buf.flushing = null;
    }
  }
}

export async function recordIpAccess(
  db: DbClient,
  _kv: KvStore,
  params: {
    ip: string;
    path: string;
    method: string;
    userAgent?: string;
    isBlocked: boolean;
    nowMs?: number;
    waitUntil?: (promise: Promise<unknown>) => void;
  }
): Promise<void> {
  const ip = (params.ip || 'unknown').slice(0, 64);
  const nowMs = params.nowMs ?? Date.now();
  const safeMethod = sanitizeTextInput((params.method || 'GET').slice(0, 32), { singleLine: true }).slice(0, 16) || 'GET';
  const safePath = sanitizeTextInput((params.path || '/').slice(0, 512), { singleLine: true }).slice(0, 255) || '/';
  const safeUa = sanitizeTextInput((params.userAgent || '').slice(0, 512), { singleLine: true }).slice(0, 255);

  const buf = getIpBuffer(db, nowMs);
  const existing = buf.entries.get(ip);
  if (existing) {
    existing.hitDelta += 1;
    if (params.isBlocked) existing.blockedDelta += 1;
    existing.lastMethod = safeMethod;
    existing.lastPath = safePath;
    existing.lastUserAgent = safeUa;
    existing.lastSeenMs = nowMs;
  } else {
    if (buf.entries.size >= IP_BATCH_MAX_ENTRIES) {
      const oldestKey = buf.entries.keys().next().value;
      if (oldestKey !== undefined) buf.entries.delete(oldestKey);
    }
    buf.entries.set(ip, {
      ip,
      hitDelta: 1,
      blockedDelta: params.isBlocked ? 1 : 0,
      lastMethod: safeMethod,
      lastPath: safePath,
      lastUserAgent: safeUa,
      firstSeenMs: nowMs,
      lastSeenMs: nowMs,
    });
  }
  buf.totalHits += 1;

  const shouldFlush =
    buf.totalHits >= IP_BATCH_FLUSH_HITS ||
    buf.entries.size >= IP_BATCH_FLUSH_KEYS ||
    nowMs - buf.lastFlushMs >= IP_BATCH_FLUSH_INTERVAL_MS;

  if (shouldFlush && !buf.flushing) {
    const flushPromise = flushIpAccessLogs(db, nowMs);
    if (params.waitUntil) {
      params.waitUntil(flushPromise);
    } else {
      await flushPromise;
    }
  }
}

export interface IpRateLimitMiddlewareDeps {
  db: DbClient;
  kv: KvStore;
  env: AppEnv;
  now?: () => number;
  waitUntil?: (promise: Promise<unknown>) => void;
}

export function createIpRateLimitMiddleware(deps: IpRateLimitMiddlewareDeps): MiddlewareHandler {
  return async (c, next) => {
    if (c.req.method === 'OPTIONS') {
      await next();
      return;
    }

    const clientIp = (c.get('clientIp' as never) as string | undefined) || 'unknown';
    const nowMs = deps.now ? deps.now() : Date.now();
    const isGameSync = c.req.path === '/api/game/match/sync';
    /* 对高频实时同步接口采用独立高阈值滑动窗口，避免完全豁免导致未认证/恶意洪泛绕过限流与访问日志 */
    const baseLimit = deps.env.IP_RATE_LIMIT;
    const limit = isGameSync && baseLimit > 0 ? Math.max(baseLimit, 30) : baseLimit;
    const windowMs = isGameSync ? 1_000 : deps.env.IP_RATE_WINDOW_MS;
    const bucketKey = isGameSync ? `ip:game_sync:${clientIp}` : `ip:${clientIp}`;

    /* 无法解析真实来源 IP 时跳过共享桶限流：把所有流量折叠进同一个 'unknown' 桶会直接造成全站 429 */
    const result =
      clientIp === 'unknown'
        ? { allowed: true, count: 0, limit, retryAfterSec: 0 }
        : await checkSlidingWindowLimit(deps.kv, bucketKey, limit, windowMs, nowMs);

    let requestWaitUntil: ((promise: Promise<unknown>) => void) | undefined = deps.waitUntil;
    if (!requestWaitUntil) {
      try {
        const execCtx = c.executionCtx;
        if (execCtx && typeof execCtx.waitUntil === 'function') {
          requestWaitUntil = (p) => execCtx.waitUntil(p);
        }
      } catch {
        /* 非 Workers 运行时访问 executionCtx 会抛出异常，安全忽略 */
      }
    }

    await recordIpAccess(deps.db, deps.kv, {
      ip: clientIp,
      path: redactLocalMediaPath(c.req.path),
      method: c.req.method,
      userAgent: c.req.header('user-agent') || '',
      isBlocked: !result.allowed,
      nowMs,
      waitUntil: requestWaitUntil,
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
