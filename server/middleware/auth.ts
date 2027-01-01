/* ==========================================================================
   Auth Middleware · HttpOnly Cookie 解析、SHA-256 会话查库与封禁检查
   ========================================================================== */

import type { MiddlewareHandler } from 'hono';
import { and, desc, eq, gt } from 'drizzle-orm';
import {
  SESSION_COOKIE_NAME,
  SESSION_REMEMBER_MAX_AGE_SEC,
  USERNAME_PATTERN,
} from '../../shared/constants';
import {
  computeLevelInfo,
  getLuckTier,
  getShanghaiDateKey,
  getShanghaiYesterdayKey,
  resolveUserTitles,
  type CustomTitleBadge,
  type LevelInfo,
  type SpecialTitle,
} from '../../shared/levels';
import { isEffectivelyBanned } from '../../shared/ban';
import type { UserRole } from '../../shared/permissions';
import { emailAddressSchema } from '../../shared/schemas/blog';
import type { DbClient } from '../db/client';
import { loadCustomTitlesForUser } from '../db/queries/custom-titles';
import { sessions, userCheckins, users } from '../db/schema';
import { sha256Hex } from '../services/password';

export const SESSION_COOKIE = SESSION_COOKIE_NAME;

export interface AuthUser {
  id: string;
  username: string;
  name: string;
  email?: string | null;
  emailVerified?: boolean;
  emailNotifyReply?: boolean;
  role: UserRole;
  level: number;
  exp: number;
  levelInfo: LevelInfo;
  nameColor: string;
  avatarUrl: string | null;
  badge: string | null;
  specialTitle: SpecialTitle | null;
  levelTitle: string;
  titles: string[];
  /** 管理员授予的自定义称号（名称 + 颜色） */
  customTitles: CustomTitleBadge[];
  checkedInToday: boolean;
  lastCheckinDate: string | null;
  lastCheckinAt: string | null;
  checkinStreak: number;
  totalCheckins: number;
  todayLuck: number | null;
  todayLuckTier: string;
  dailyQuote: string | null;
  permissions: string;
  permissionsBigInt: bigint;
  isVerified: boolean;
  isBanned: boolean;
  bannedUntil: string | null;
  /** @handle 最近一次改名时间（用于 30 天冷却提示） */
  usernameChangedAt: string | null;
  createdAt: string;
}

export interface AuthSession {
  id: string;
  expiresAt: string;
  user: AuthUser;
}

export interface ResolvedSessionResult {
  token: string | null;
  user: AuthUser | null;
  session: AuthSession | null;
  clearCookie?: boolean;
}

export function hashSessionToken(token: string): string {
  return sha256Hex(String(token || ''));
}

export function parseCookies(header: string): Record<string, string> {
  const map: Record<string, string> = Object.create(null);
  if (!header) return map;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k && k !== '__proto__' && k !== 'constructor' && k !== 'prototype') {
      try {
        map[k] = decodeURIComponent(v);
      } catch {
        map[k] = v;
      }
    }
  }
  return map;
}

export function countCookieOccurrences(header: string, name: string): number {
  if (!header || !name) return 0;
  let count = 0;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    if (part.slice(0, idx).trim() === name) count += 1;
  }
  return count;
}

export function makeSessionCookie(
  token: string,
  maxAgeSec: number = SESSION_REMEMBER_MAX_AGE_SEC,
  isSecure = false
): string {
  return `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax${isSecure ? '; Secure' : ''}; Max-Age=${maxAgeSec}`;
}

export function buildSessionCookie(
  token: string,
  maxAgeSec: number,
  isSecure: boolean,
  remember?: boolean
): string {
  if (remember === false) {
    return `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax${isSecure ? '; Secure' : ''}`;
  }
  return makeSessionCookie(token, maxAgeSec, isSecure);
}

export function clearSessionCookie(isSecure = false): string {
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax${isSecure ? '; Secure' : ''}; Max-Age=0`;
}

export interface NormalizedAccount {
  username: string;
  phone: string;
  email: string;
  isPhone: boolean;
  isEmail: boolean;
  valid: boolean;
}

const PHONE_RE = /^1[3-9]\d{9}$/;
const USERNAME_RE = USERNAME_PATTERN;

export function isPhoneAccount(raw: string): boolean {
  return PHONE_RE.test(String(raw || '').trim());
}

export function isValidUsername(raw: string): boolean {
  const clean = String(raw || '').trim().toLowerCase();
  return USERNAME_RE.test(clean) && !PHONE_RE.test(clean);
}

/**
 * 登录标识归一：手机号、已验证电子邮箱 或 用户名（统一小写）。
 */
export function normalizeAccount(account: string): NormalizedAccount {
  const clean = String(account || '').normalize('NFKC').trim().toLowerCase();
  if (!clean) {
    return { username: '', phone: '', email: '', isPhone: false, isEmail: false, valid: false };
  }
  if (PHONE_RE.test(clean)) {
    return { username: '', phone: clean, email: '', isPhone: true, isEmail: false, valid: true };
  }
  if (clean.includes('@')) {
    const emailParsed = emailAddressSchema.safeParse(clean);
    if (emailParsed.success) {
      return {
        username: '',
        phone: '',
        email: emailParsed.data,
        isPhone: false,
        isEmail: true,
        valid: true,
      };
    }
    return { username: '', phone: '', email: '', isPhone: false, isEmail: false, valid: false };
  }
  return {
    username: clean,
    phone: '',
    email: '',
    isPhone: false,
    isEmail: false,
    valid: USERNAME_RE.test(clean),
  };
}
export interface AuthUserSourceRow {
  id: string;
  username: string;
  name: string;
  email?: string | null;
  emailVerified?: boolean;
  emailNotifyReply?: boolean;
  role: UserRole;
  level: number;
  exp: number;
  nameColor: string;
  avatarUrl?: string | null;
  badge: string | null;
  specialTitle: string | null;
  permissions: bigint | string;
  isVerified?: boolean;
  isBanned: boolean;
  bannedUntil?: Date | string | null;
  lastCheckinDate: string | null;
  checkinStreak: number;
  totalCheckins: number;
  createdAt?: Date | string;
  /** 可选：调用方已预加载的自定义称号 */
  customTitles?: CustomTitleBadge[] | null;
  /** 可选：@handle 最近一次改名时间 */
  usernameChangedAt?: Date | string | null;
}

export interface LatestCheckinRow {
  checkinDate: string;
  luckValue: number | null;
  dailyQuote: string | null;
  createdAt: Date | string;
}

export function serializeAuthUser(
  row: AuthUserSourceRow,
  latestCheckin: LatestCheckinRow | null = null,
  nowMs: number = Date.now()
): AuthUser {
  const levelInfo = computeLevelInfo(row.exp, row.level);
  const titleInfo = resolveUserTitles({
    level: levelInfo.level,
    role: row.role,
    specialTitle: row.specialTitle,
    badge: row.badge,
    isBanned: row.isBanned,
  });

  const today = getShanghaiDateKey(nowMs);
  const yesterday = getShanghaiYesterdayKey(nowMs);
  const checkedInToday = Boolean(row.lastCheckinDate && row.lastCheckinDate >= today);
  const activeStreak =
    checkedInToday || row.lastCheckinDate === yesterday ? Number(row.checkinStreak || 0) : 0;

  const isTodayCheckin = Boolean(
    latestCheckin && latestCheckin.checkinDate && latestCheckin.checkinDate >= today
  );
  const todayLuck =
    isTodayCheckin && latestCheckin?.luckValue !== null && latestCheckin?.luckValue !== undefined
      ? Number(latestCheckin.luckValue)
      : null;
  const todayLuckTier = todayLuck !== null ? getLuckTier(todayLuck) : '';
  const dailyQuote =
    isTodayCheckin && latestCheckin?.dailyQuote ? String(latestCheckin.dailyQuote) : null;
  const lastCheckinAt = latestCheckin?.createdAt
    ? latestCheckin.createdAt instanceof Date
      ? latestCheckin.createdAt.toISOString()
      : String(latestCheckin.createdAt)
    : null;

  const permBig =
    typeof row.permissions === 'bigint' ? row.permissions : BigInt(row.permissions || '0');
  const createdAtIso =
    row.createdAt instanceof Date
      ? row.createdAt.toISOString()
      : row.createdAt
        ? String(row.createdAt)
        : new Date().toISOString();

  return {
    id: row.id,
    username: row.username,
    name: row.name,
    email: row.email ?? null,
    emailVerified: Boolean(row.emailVerified),
    emailNotifyReply: row.emailNotifyReply !== false,
    role: row.role,
    level: levelInfo.level,
    exp: levelInfo.exp,
    levelInfo,
    nameColor: row.nameColor,
    avatarUrl: row.avatarUrl ?? null,
    badge: row.badge,
    specialTitle: titleInfo.specialTitle,
    levelTitle: titleInfo.levelTitle,
    titles: titleInfo.titles,
    customTitles: row.customTitles ?? [],
    checkedInToday,
    lastCheckinDate: row.lastCheckinDate || null,
    lastCheckinAt,
    checkinStreak: activeStreak,
    totalCheckins: Number(row.totalCheckins || 0),
    todayLuck,
    todayLuckTier,
    dailyQuote,
    permissions: permBig.toString(),
    permissionsBigInt: permBig,
    isVerified: Boolean(row.isVerified),
    isBanned: isEffectivelyBanned(row.isBanned, row.bannedUntil, nowMs),
    bannedUntil:
      isEffectivelyBanned(row.isBanned, row.bannedUntil, nowMs) && row.bannedUntil
        ? row.bannedUntil instanceof Date
          ? row.bannedUntil.toISOString()
          : String(row.bannedUntil)
        : null,
    usernameChangedAt: row.usernameChangedAt
      ? row.usernameChangedAt instanceof Date
        ? row.usernameChangedAt.toISOString()
        : String(row.usernameChangedAt)
      : null,
    createdAt: createdAtIso,
  };
}

export function toPublicAuthUser(user: AuthUser): Omit<AuthUser, 'permissionsBigInt'> {
  const { permissionsBigInt: _omit, ...rest } = user;
  return rest;
}

const CHECKIN_DETAIL_PATHS: ReadonlySet<string> = new Set([
  '/api/bootstrap',
  '/api/auth/get-session',
  '/api/auth/me',
  '/api/checkin/status',
  '/api/checkin',
]);

const CUSTOM_TITLE_CACHE_TTL_MS = 60_000;
const CUSTOM_TITLE_CACHE_MAX_ENTRIES = 2_000;

interface CachedCustomTitlesEntry {
  titles: CustomTitleBadge[];
  expiresAt: number;
}

const customTitlesCacheByDb = new WeakMap<object, Map<string, CachedCustomTitlesEntry>>();

function getCustomTitlesCache(db: DbClient): Map<string, CachedCustomTitlesEntry> {
  let cache = customTitlesCacheByDb.get(db as object);
  if (!cache) {
    cache = new Map();
    customTitlesCacheByDb.set(db as object, cache);
  }
  return cache;
}

/**
 * 失效指定用户（或当前 DB 实例全部用户）的自定义称号微缓存。
 */
export function invalidateUserCustomTitlesCache(db: DbClient, userId?: string): void {
  const cache = customTitlesCacheByDb.get(db as object);
  if (!cache) return;
  if (userId) {
    cache.delete(userId);
  } else {
    cache.clear();
  }
}

async function loadCachedCustomTitlesForUser(
  db: DbClient,
  userId: string,
  nowMs: number
): Promise<CustomTitleBadge[]> {
  const cache = getCustomTitlesCache(db);
  const hit = cache.get(userId);
  if (hit) {
    if (hit.expiresAt > nowMs) {
      cache.delete(userId);
      cache.set(userId, hit);
      return hit.titles;
    }
    cache.delete(userId);
  }

  const titles = await loadCustomTitlesForUser(db, userId);
  if (cache.size >= CUSTOM_TITLE_CACHE_MAX_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(userId, { titles, expiresAt: nowMs + CUSTOM_TITLE_CACHE_TTL_MS });
  return titles;
}

export async function resolveSession(
  db: DbClient,
  request: Request,
  nowFn?: () => number,
  options: { includeCheckinDetails?: boolean } = {}
): Promise<ResolvedSessionResult> {
  const rawCookie = request.headers.get('cookie') || '';
  if (!rawCookie || rawCookie.length > 8192) {
    return { session: null, user: null, token: null };
  }

  /* 拒绝同名 Cookie 注入/覆盖造成的会话固定攻击 */
  if (countCookieOccurrences(rawCookie, SESSION_COOKIE) > 1) {
    return { session: null, user: null, token: null };
  }

  const cookies = parseCookies(rawCookie);
  const token = cookies[SESSION_COOKIE];
  if (!token || !/^[a-zA-Z0-9_-]{8,256}$/.test(token)) {
    return { session: null, user: null, token: null };
  }

  const nowMs = nowFn ? nowFn() : Date.now();
  const now = new Date(nowMs);
  const tokenHash = hashSessionToken(token);

  const rows = await db
    .select({
      sessionId: sessions.id,
      expiresAt: sessions.expiresAt,
      id: users.id,
      username: users.username,
      name: users.name,
      email: users.email,
      emailVerified: users.emailVerified,
      emailNotifyReply: users.emailNotifyReply,
      role: users.role,
      level: users.level,
      exp: users.exp,
      nameColor: users.nameColor,
      avatarUrl: users.avatarUrl,
      badge: users.badge,
      specialTitle: users.specialTitle,
      permissions: users.permissions,
      isVerified: users.isVerified,
      isBanned: users.isBanned,
      bannedUntil: users.bannedUntil,
      lastCheckinDate: users.lastCheckinDate,
      checkinStreak: users.checkinStreak,
      totalCheckins: users.totalCheckins,
      usernameChangedAt: users.usernameChangedAt,
      createdAt: users.createdAt,
    })
    .from(sessions)
    .innerJoin(users, eq(users.id, sessions.userId))
    .where(and(eq(sessions.tokenHash, tokenHash), gt(sessions.expiresAt, now)))
    .limit(1);

  const row = rows[0];
  if (!row) {
    return { session: null, user: null, token: null };
  }
  if (isEffectivelyBanned(row.isBanned, row.bannedUntil, nowMs)) {
    return { session: null, user: null, token: null, clearCookie: true };
  }
  if (row.isBanned) {
    // 定时封禁已到期：自动清除封禁标记
    await db
      .update(users)
      .set({ isBanned: false, bannedUntil: null, updatedAt: now })
      .where(eq(users.id, row.id));
    row.isBanned = false;
    row.bannedUntil = null;
  }

  const includeCheckinDetails = options.includeCheckinDetails ?? true;
  const [chkRows, customTitles] = await Promise.all([
    includeCheckinDetails && row.lastCheckinDate
      ? db
          .select({
            checkinDate: userCheckins.checkinDate,
            luckValue: userCheckins.luckValue,
            dailyQuote: userCheckins.dailyQuote,
            createdAt: userCheckins.createdAt,
          })
          .from(userCheckins)
          .where(eq(userCheckins.userId, row.id))
          .orderBy(desc(userCheckins.checkinDate), desc(userCheckins.createdAt))
          .limit(1)
      : Promise.resolve([]),
    loadCachedCustomTitlesForUser(db, row.id, nowMs),
  ]);
  const latestCheckin: LatestCheckinRow | null = chkRows[0] ?? null;

  const user = serializeAuthUser(row, latestCheckin, nowMs);
  user.customTitles = customTitles;
  const expiresAtIso =
    row.expiresAt instanceof Date ? row.expiresAt.toISOString() : String(row.expiresAt);

  return {
    token,
    user,
    session: {
      id: row.sessionId,
      expiresAt: expiresAtIso,
      user,
    },
  };
}

export function createAuthMiddleware(db: DbClient, nowFn?: () => number): MiddlewareHandler {
  return async (c, next) => {
    const path = c.req.path;
    const includeCheckinDetails = CHECKIN_DETAIL_PATHS.has(path);
    const resolved = await resolveSession(db, c.req.raw, nowFn, { includeCheckinDetails });
    c.set('user' as never, resolved.user as never);
    c.set('session' as never, resolved.session as never);
    c.set('sessionToken' as never, resolved.token as never);

    if (resolved.clearCookie) {
      const isSecure = Boolean(c.get('isSecure' as never));
      const cleared = clearSessionCookie(isSecure);
      c.header('Set-Cookie', cleared, { append: true });
      await next();
      const existingSetCookie = c.res.headers.get('set-cookie') || '';
      if (!existingSetCookie.includes(`${SESSION_COOKIE}=;`)) {
        try {
          c.res.headers.append('Set-Cookie', cleared);
        } catch {
          const cloned = new Headers(c.res.headers);
          cloned.append('Set-Cookie', cleared);
          c.res = new Response(c.res.body, {
            status: c.res.status,
            statusText: c.res.statusText,
            headers: cloned,
          });
        }
      }
      return;
    }

    await next();
  };
}
