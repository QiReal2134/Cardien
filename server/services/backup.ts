/* ==========================================================================
   Backup Service · 全站数据一键导出（JSON 格式，脱敏处理）
   ========================================================================== */

import type { DbClient } from '../db/client';
import {
  auditLogs,
  blockMembers,
  blocks,
  bookmarks,
  chatMessages,
  contentReports,
  customTitles,
  directMessages,
  follows,
  forbiddenWords,
  inviteCodes,
  mediaAssets,
  moderationLogs,
  notifications,
  pinnedItems,
  postLikes,
  postVisibilityAllow,
  posts,
  siteConfig,
  toyChallengeQuestions,
  toyChallenges,
  toyQuizAttempts,
  toyQuizzes,
  userCheckins,
  userCustomTitles,
  users,
  voteRecords,
  votes,
} from '../db/schema';
import { readCurrentVersion } from './update-check';

const TZ_OFFSET_MS = 8 * 3600_000;
const DEFAULT_BACKUP_PAGE_SIZE = 1000;

async function fetchTableInChunks<T>(
  fetchPage: (limit: number, offset: number) => Promise<T[]>,
  pageSize: number,
): Promise<T[]> {
  const rows: T[] = [];
  let offset = 0;
  for (;;) {
    const batch = await fetchPage(pageSize, offset);
    if (batch.length === 0) break;
    rows.push(...batch);
    if (batch.length < pageSize) break;
    offset += batch.length;
  }
  return rows;
}

export interface BackupPayload {
  format: 'cardien-backup-v1';
  appVersion: string;
  exportedAt: string;
  exportedBy: {
    id: string;
    name: string;
  };
  counts: Record<string, number>;
  tables: Record<string, unknown[]>;
}

/**
 * 生成带上海时间戳的备份文件名：cardien-backup-YYYYMMDD-HHmmss.json
 */
export function formatBackupFilename(nowMs: number = Date.now()): string {
  const d = new Date(nowMs + TZ_OFFSET_MS);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  const ss = String(d.getUTCSeconds()).padStart(2, '0');
  return `cardien-backup-${y}${m}${day}-${hh}${mm}${ss}.json`;
}

/**
 * 序列化备份载荷为格式化 JSON，安全处理 BigInt 与二进制字段
 */
export function serializeBackupJson(payload: BackupPayload): string {
  return JSON.stringify(
    payload,
    (_key, value: unknown) => {
      if (typeof value === 'bigint') {
        return value.toString();
      }
      if (value instanceof Uint8Array || Buffer.isBuffer(value)) {
        return Buffer.from(value).toString('base64');
      }
      return value;
    },
  );
}

/**
 * 导出全站持久化业务数据（排除 sessions / auth_lockout / 验证码 / passwordHash 等瞬态或凭据字段）
 */
export async function exportDatabaseBackup(
  db: DbClient,
  actor: { id: string; name: string },
  opts: { now?: () => number; appVersion?: string; pageSize?: number } = {},
): Promise<BackupPayload> {
  const nowMs = opts.now ? opts.now() : Date.now();
  const appVersion = opts.appVersion ?? (await readCurrentVersion());
  const pageSize = Math.max(1, Math.trunc(opts.pageSize ?? DEFAULT_BACKUP_PAGE_SIZE));

  const tableLoaders: Array<[string, (limit: number, offset: number) => Promise<unknown[]>]> = [
    ['site_config', (limit, offset) => db.select().from(siteConfig).limit(limit).offset(offset)],
    [
      'users',
      (limit, offset) =>
        db
          .select({
            id: users.id,
            username: users.username,
            phone: users.phone,
            name: users.name,
            role: users.role,
            level: users.level,
            exp: users.exp,
            nameColor: users.nameColor,
            avatarUrl: users.avatarUrl,
            badge: users.badge,
            specialTitle: users.specialTitle,
            permissions: users.permissions,
            isBanned: users.isBanned,
            lastCheckinDate: users.lastCheckinDate,
            checkinStreak: users.checkinStreak,
            totalCheckins: users.totalCheckins,
            inviteUsedCount: users.inviteUsedCount,
            invitedBy: users.invitedBy,
            usernameChangedAt: users.usernameChangedAt,
            createdAt: users.createdAt,
            updatedAt: users.updatedAt,
          })
          .from(users)
          .limit(limit)
          .offset(offset),
    ],
    ['blocks', (limit, offset) => db.select().from(blocks).limit(limit).offset(offset)],
    ['block_members', (limit, offset) => db.select().from(blockMembers).limit(limit).offset(offset)],
    ['posts', (limit, offset) => db.select().from(posts).limit(limit).offset(offset)],
    [
      'post_visibility_allow',
      (limit, offset) => db.select().from(postVisibilityAllow).limit(limit).offset(offset),
    ],
    ['post_likes', (limit, offset) => db.select().from(postLikes).limit(limit).offset(offset)],
    ['bookmarks', (limit, offset) => db.select().from(bookmarks).limit(limit).offset(offset)],
    ['follows', (limit, offset) => db.select().from(follows).limit(limit).offset(offset)],
    ['votes', (limit, offset) => db.select().from(votes).limit(limit).offset(offset)],
    ['vote_records', (limit, offset) => db.select().from(voteRecords).limit(limit).offset(offset)],
    ['pinned_items', (limit, offset) => db.select().from(pinnedItems).limit(limit).offset(offset)],
    ['chat_messages', (limit, offset) => db.select().from(chatMessages).limit(limit).offset(offset)],
    ['user_checkins', (limit, offset) => db.select().from(userCheckins).limit(limit).offset(offset)],
    ['forbidden_words', (limit, offset) => db.select().from(forbiddenWords).limit(limit).offset(offset)],
    ['audit_logs', (limit, offset) => db.select().from(auditLogs).limit(limit).offset(offset)],
    ['media_assets', (limit, offset) => db.select().from(mediaAssets).limit(limit).offset(offset)],
    ['content_reports', (limit, offset) => db.select().from(contentReports).limit(limit).offset(offset)],
    ['moderation_logs', (limit, offset) => db.select().from(moderationLogs).limit(limit).offset(offset)],
    ['direct_messages', (limit, offset) => db.select().from(directMessages).limit(limit).offset(offset)],
    ['notifications', (limit, offset) => db.select().from(notifications).limit(limit).offset(offset)],
    ['invite_codes', (limit, offset) => db.select().from(inviteCodes).limit(limit).offset(offset)],
    ['custom_titles', (limit, offset) => db.select().from(customTitles).limit(limit).offset(offset)],
    ['user_custom_titles', (limit, offset) => db.select().from(userCustomTitles).limit(limit).offset(offset)],
    ['toy_quizzes', (limit, offset) => db.select().from(toyQuizzes).limit(limit).offset(offset)],
    ['toy_quiz_attempts', (limit, offset) => db.select().from(toyQuizAttempts).limit(limit).offset(offset)],
    ['toy_challenges', (limit, offset) => db.select().from(toyChallenges).limit(limit).offset(offset)],
    [
      'toy_challenge_questions',
      (limit, offset) => db.select().from(toyChallengeQuestions).limit(limit).offset(offset),
    ],
  ];

  const tables: Record<string, unknown[]> = {};
  const counts: Record<string, number> = {};
  for (const [tableName, fetchPage] of tableLoaders) {
    const rows = await fetchTableInChunks(fetchPage, pageSize);
    tables[tableName] = rows;
    counts[tableName] = rows.length;
  }

  return {
    format: 'cardien-backup-v1',
    appVersion,
    exportedAt: new Date(nowMs).toISOString(),
    exportedBy: {
      id: actor.id,
      name: actor.name,
    },
    counts,
    tables,
  };
}
