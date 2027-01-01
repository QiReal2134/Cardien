/* ==========================================================================
   User Lookup · 按用户名 / 昵称 / 用户 ID 定位用户（默认禁止非管理员按手机号反查）
   ------------------------------------------------------------------
   站内「找人」（私信收件人、帖子指定可见范围）统一走本模块：
   - 精确匹配用户 ID、用户名（仅当调用方显式传入 allowPhone: true 时才匹配手机号）；
   - 先查唯一标识，避免同名昵称超过 MAX_CANDIDATES 时把精确匹配截断；
   - 昵称为非唯一字段，命中多人时返回候选列表由调用方决定如何处理。
   ========================================================================== */

import { and, asc, eq, inArray, or, sql } from 'drizzle-orm';
import { extractRows, type DbExecutor } from '../client.js';
import { users } from '../schema.js';
import { isNotEffectivelyBannedSql } from '../../routes/ban-filter.js';
import { chunkIds } from './pinned.js';

export interface LookupCandidate {
  id: string;
  name: string;
  username: string;
  /** 仅管理员可见字段由调用方决定是否透出 */
  phone: string | null;
}

export interface UserLookupOptions {
  excludeBanned?: boolean;
  /** 默认 false：禁止普通用户通过手机号静默枚举站内账号 */
  allowPhone?: boolean;
  now?: Date;
}

const MAX_CANDIDATES = 20;
const MAX_LOOKUP_IDENTIFIERS = 200;

/**
 * 解析单个标识符为候选用户列表。
 * - 用户 ID / 用户名（及显式允许时的手机号）：精确匹配，至多 1 条，优先于昵称查询
 * - 昵称：精确匹配，可能多条（重名）
 */
export async function findUsersByIdentifier(
  db: DbExecutor,
  raw: string,
  options: UserLookupOptions = {}
): Promise<LookupCandidate[]> {
  const key = String(raw || '').trim();
  if (!key) return [];

  const lower = key.toLowerCase();
  const allowPhone = options.allowPhone === true;
  const now = options.now ?? new Date();
  const exactConds = [eq(users.id, key), eq(users.username, lower)];
  if (allowPhone) {
    exactConds.push(eq(users.phone, key));
  }

  /* 1. 先查唯一标识（ID / username / 可选 phone），避免重名昵称把精确结果挤出 LIMIT */
  const exactRows = await db
    .select({
      id: users.id,
      name: users.name,
      username: users.username,
      phone: users.phone,
    })
    .from(users)
    .where(
      options.excludeBanned === false
        ? or(...exactConds)
        : and(isNotEffectivelyBannedSql(now), or(...exactConds))
    )
    .orderBy(asc(users.createdAt), asc(users.id))
    .limit(5);

  const exact =
    exactRows.find((r) => r.id === key) ??
    exactRows.find((r) => r.username === lower) ??
    (allowPhone ? exactRows.find((r) => r.phone === key) : undefined);
  if (exact) return [toCandidate(exact)];

  /* 2. 再按昵称精确匹配（确定性排序，避免结果抖动） */
  const nameRows = await db
    .select({
      id: users.id,
      name: users.name,
      username: users.username,
      phone: users.phone,
    })
    .from(users)
    .where(
      options.excludeBanned === false
        ? eq(users.name, key)
        : and(isNotEffectivelyBannedSql(now), eq(users.name, key))
    )
    .orderBy(asc(users.createdAt), asc(users.id))
    .limit(MAX_CANDIDATES);

  return nameRows.map(toCandidate);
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
  db: DbExecutor,
  identifiers: readonly string[],
  options: UserLookupOptions = {}
): Promise<Map<string, LookupCandidate[]>> {
  const result = new Map<string, LookupCandidate[]>();
  const unique = [...new Set(identifiers.map((v) => String(v || '').trim()).filter(Boolean))].slice(
    0,
    MAX_LOOKUP_IDENTIFIERS,
  );
  if (unique.length === 0) return result;

  const allowPhone = options.allowPhone === true;
  const now = options.now ?? new Date();

  /* 1. 先批量查询唯一标识（不受重名昵称 LIMIT 干扰），按 chunk 拆分避免超大 IN 子句 */
  const exactRows: Array<{ id: string; name: string; username: string; phone: string | null }> = [];
  for (const chunk of chunkIds(unique)) {
    const loweredChunk = chunk.map((v) => v.toLowerCase());
    const exactConds = [inArray(users.id, chunk), inArray(users.username, loweredChunk)];
    if (allowPhone) {
      exactConds.push(inArray(users.phone, chunk));
    }
    const rows = await db
      .select({
        id: users.id,
        name: users.name,
        username: users.username,
        phone: users.phone,
      })
      .from(users)
      .where(
        options.excludeBanned === false
          ? or(...exactConds)
          : and(isNotEffectivelyBannedSql(now), or(...exactConds))
      )
      .orderBy(asc(users.createdAt), asc(users.id));
    exactRows.push(...rows);
  }

  const unresolvedForName: string[] = [];
  for (const key of unique) {
    const lower = key.toLowerCase();
    const exact =
      exactRows.find((r) => r.id === key) ??
      exactRows.find((r) => r.username === lower) ??
      (allowPhone ? exactRows.find((r) => r.phone === key) : undefined);
    if (exact) {
      result.set(key, [toCandidate(exact)]);
    } else {
      unresolvedForName.push(key);
    }
  }

  /* 2. 仅对未命中唯一标识的项按昵称分批查询（按昵称独立分区截断，避免高重名昵称饿死同批其他昵称） */
  if (unresolvedForName.length > 0) {
    const nameRows: Array<{ id: string; name: string; username: string; phone: string | null }> = [];
    for (const chunk of chunkIds(unresolvedForName)) {
      const nameList = sql.join(
        chunk.map((n) => sql`${n}`),
        sql`, `,
      );
      const bannedFilter =
        options.excludeBanned === false
          ? sql``
          : sql`AND (is_banned = FALSE OR (banned_until IS NOT NULL AND banned_until <= ${now.toISOString()}::timestamptz))`;
      const res = await db.execute(sql`
        SELECT id, name, username, phone
        FROM (
          SELECT
            id,
            name,
            username,
            phone,
            ROW_NUMBER() OVER (PARTITION BY name ORDER BY created_at ASC, id ASC) AS rn
          FROM users
          WHERE name IN (${nameList}) ${bannedFilter}
        ) ranked
        WHERE rn <= ${MAX_CANDIDATES}
        ORDER BY name ASC, rn ASC
      `);
      const rows = extractRows<{ id: string; name: string; username: string; phone: string | null }>(res);
      nameRows.push(...rows);
    }

    for (const key of unresolvedForName) {
      const matches = nameRows.filter((r) => r.name === key).slice(0, MAX_CANDIDATES);
      result.set(key, matches.map(toCandidate));
    }
  }

  return result;
}
