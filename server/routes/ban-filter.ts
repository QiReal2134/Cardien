/* ==========================================================================
   Ban Filter Helper · 统一定时封禁过期判断（SQL 与内存共用语义）
   ========================================================================== */

import { and, eq, isNotNull, isNull, lte, or, type SQL } from 'drizzle-orm';
import { users } from '../db/schema';

/**
 * 匹配「当前未被有效封禁」的用户行（包含 `is_banned = false` 或定时封禁 `banned_until <= now` 已到期）。
 * 用于 INNER JOIN users 的场景。
 */
export function isNotEffectivelyBannedSql(now: Date = new Date()): SQL {
  return or(
    eq(users.isBanned, false),
    and(isNotNull(users.bannedUntil), lte(users.bannedUntil, now))
  )!;
}

/**
 * 用于 LEFT JOIN users 的场景（兼容作者行缺失时的 NULL）。
 */
export function isNotEffectivelyBannedOrNullSql(now: Date = new Date()): SQL {
  return or(
    isNull(users.isBanned),
    eq(users.isBanned, false),
    and(isNotNull(users.bannedUntil), lte(users.bannedUntil, now))
  )!;
}
