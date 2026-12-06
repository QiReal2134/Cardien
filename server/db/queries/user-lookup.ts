/* ==========================================================================
   User Lookup · 按手机号 / 用户名 / 昵称 / 用户 ID 定位用户
   ------------------------------------------------------------------
   学号与校园邮箱已从系统移除。站内「找人」（私信收件人、帖子指定可见范围）
   统一走本模块：精确匹配用户 ID、用户名、手机号；昵称为非唯一字段，
   命中多人时返回候选列表由调用方决定如何处理。
   ========================================================================== */

import { and, eq, inArray, or } from 'drizzle-orm';
import type { DbClient } from '../client';
import { users } from '../schema';

export interface LookupCandidate {
  id: string;
  name: string;
  username: string;
  /** 仅管理员可见字段由调用方决定是否透出 */
  phone: string | null;
}

const MAX_CANDIDATES = 20;

/**
 * 解析单个标识符为候选用户列表。
 * - 用户 ID / 用户名 / 手机号：精确匹配，至多 1 条
 * - 昵称：精确匹配，可能多条（重名）
 */
export async function findUsersByIdentifier(
  db: DbClient,
  raw: string,
  options: { excludeBanned?: boolean } = {}
): Promise<LookupCandidate[]> {
  const key = String(raw || '').trim();
  if (!key) return [];

  const conditions = [
    eq(users.id, key),
    eq(users.username, key.toLowerCase()),
    eq(users.phone, key),
    eq(users.name, key),
  ];

  const rows = await db
    .select({
      id: users.id,
      name: users.name,
      username: users.username,
      phone: users.phone,
      isBanned: users.isBanned,
    })
    .from(users)
    .where(
      options.excludeBanned === false
        ? or(...conditions)
        : and(eq(users.isBanned, false), or(...conditions))
    )
    .limit(MAX_CANDIDATES);

  /* 精确 ID / 用户名 / 手机号优先：命中则只返回这一条，避免昵称重名干扰 */
  const exact = rows.find(
    (r) => r.id === key || r.username === key.toLowerCase() || r.phone === key
  );
  if (exact) return [toCandidate(exact)];

  return rows.map(toCandidate);
}

function toCandidate(row: {
  id: string;
  name: string;
  username: string;
  phone: string | null;
}): LookupCandidate {
  return { id: row.id, name: row.name, username: row.username, phone: row.phone };
}

/**
 * 批量解析（帖子「指定可见范围」）。
 * 返回每个输入标识对应的候选；调用方需自行处理 unresolved / ambiguous。
 */
export async function resolveUserIdentifiers(
  db: DbClient,
  identifiers: readonly string[]
): Promise<Map<string, LookupCandidate[]>> {
  const result = new Map<string, LookupCandidate[]>();
  const unique = [...new Set(identifiers.map((v) => String(v || '').trim()).filter(Boolean))];
  if (unique.length === 0) return result;

  const lowered = unique.map((v) => v.toLowerCase());

  const rows = await db
    .select({
      id: users.id,
      name: users.name,
      username: users.username,
      phone: users.phone,
    })
    .from(users)
    .where(
      and(
        eq(users.isBanned, false),
        or(
          inArray(users.id, unique),
          inArray(users.username, lowered),
          inArray(users.phone, unique),
          inArray(users.name, unique)
        )
      )
    )
    .limit(unique.length * MAX_CANDIDATES);

  for (const key of unique) {
    const lower = key.toLowerCase();
    const exact = rows.find(
      (r) => r.id === key || r.username === lower || r.phone === key
    );
    const matches = exact
      ? [exact]
      : rows.filter((r) => r.name === key).slice(0, MAX_CANDIDATES);
    result.set(key, matches.map(toCandidate));
  }

  return result;
}
