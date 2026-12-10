/* ==========================================================================
   Backup Service · 全站数据一键导出（JSON 格式，脱敏处理）
   ========================================================================== */

import { asc } from 'drizzle-orm';
import type { DbClient, DbExecutor } from '../db/client';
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

  const buildTableLoaders = (
    exec: DbExecutor,
  ): Array<[string, (limit: number, offset: number) => Promise<unknown[]>]> => [
    [
      'site_config',
      (limit, offset) => exec.select().from(siteConfig).orderBy(asc(siteConfig.key)).limit(limit).offset(offset),
    ],
    [
      'users',
      (limit, offset) =>
        exec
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
            isVerified: users.isVerified,
            isBanned: users.isBanned,
            bannedUntil: users.bannedUntil,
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
          .orderBy(asc(users.id))
          .limit(limit)
          .offset(offset),
    ],
    ['blocks', (limit, offset) => exec.select().from(blocks).orderBy(asc(blocks.id)).limit(limit).offset(offset)],
    [
      'block_members',
      (limit, offset) =>
        exec
          .select()
          .from(blockMembers)
          .orderBy(asc(blockMembers.blockId), asc(blockMembers.userId))
          .limit(limit)
          .offset(offset),
    ],
    ['posts', (limit, offset) => exec.select().from(posts).orderBy(asc(posts.id)).limit(limit).offset(offset)],
    [
      'post_visibility_allow',
      (limit, offset) =>
        exec
          .select()
          .from(postVisibilityAllow)
          .orderBy(asc(postVisibilityAllow.postId), asc(postVisibilityAllow.userId))
          .limit(limit)
          .offset(offset),
    ],
    [
      'post_likes',
      (limit, offset) =>
        exec
          .select()
          .from(postLikes)
          .orderBy(asc(postLikes.userId), asc(postLikes.targetType), asc(postLikes.targetId))
          .limit(limit)
          .offset(offset),
    ],
    [
      'bookmarks',
      (limit, offset) =>
        exec
          .select()
          .from(bookmarks)
          .orderBy(asc(bookmarks.userId), asc(bookmarks.postId))
          .limit(limit)
          .offset(offset),
    ],
    [
      'follows',
      (limit, offset) =>
        exec
          .select()
          .from(follows)
          .orderBy(asc(follows.followerId), asc(follows.followingId))
          .limit(limit)
          .offset(offset),
    ],
    ['votes', (limit, offset) => exec.select().from(votes).orderBy(asc(votes.id)).limit(limit).offset(offset)],
    [
      'vote_records',
      (limit, offset) =>
        exec
          .select()
          .from(voteRecords)
          .orderBy(asc(voteRecords.voteId), asc(voteRecords.userId))
          .limit(limit)
          .offset(offset),
    ],
    [
      'pinned_items',
      (limit, offset) => exec.select().from(pinnedItems).orderBy(asc(pinnedItems.id)).limit(limit).offset(offset),
    ],
    [
      'chat_messages',
      (limit, offset) => exec.select().from(chatMessages).orderBy(asc(chatMessages.id)).limit(limit).offset(offset),
    ],
    [
      'user_checkins',
      (limit, offset) => exec.select().from(userCheckins).orderBy(asc(userCheckins.id)).limit(limit).offset(offset),
    ],
    [
      'forbidden_words',
      (limit, offset) =>
        exec.select().from(forbiddenWords).orderBy(asc(forbiddenWords.id)).limit(limit).offset(offset),
    ],
    [
      'audit_logs',
      (limit, offset) => exec.select().from(auditLogs).orderBy(asc(auditLogs.id)).limit(limit).offset(offset),
    ],
    [
      'media_assets',
      (limit, offset) => exec.select().from(mediaAssets).orderBy(asc(mediaAssets.id)).limit(limit).offset(offset),
    ],
    [
      'content_reports',
      (limit, offset) =>
        exec.select().from(contentReports).orderBy(asc(contentReports.id)).limit(limit).offset(offset),
    ],
    [
      'moderation_logs',
      (limit, offset) =>
        exec.select().from(moderationLogs).orderBy(asc(moderationLogs.id)).limit(limit).offset(offset),
    ],
    [
      'direct_messages',
      (limit, offset) =>
        exec.select().from(directMessages).orderBy(asc(directMessages.id)).limit(limit).offset(offset),
    ],
    [
      'notifications',
      (limit, offset) =>
        exec.select().from(notifications).orderBy(asc(notifications.id)).limit(limit).offset(offset),
    ],
    [
      'invite_codes',
      (limit, offset) => exec.select().from(inviteCodes).orderBy(asc(inviteCodes.id)).limit(limit).offset(offset),
    ],
    [
      'custom_titles',
      (limit, offset) => exec.select().from(customTitles).orderBy(asc(customTitles.id)).limit(limit).offset(offset),
    ],
    [
      'user_custom_titles',
      (limit, offset) =>
        exec
          .select()
          .from(userCustomTitles)
          .orderBy(asc(userCustomTitles.userId), asc(userCustomTitles.titleId))
          .limit(limit)
          .offset(offset),
    ],
    [
      'toy_quizzes',
      (limit, offset) => exec.select().from(toyQuizzes).orderBy(asc(toyQuizzes.id)).limit(limit).offset(offset),
    ],
    [
      'toy_quiz_attempts',
      (limit, offset) =>
        exec.select().from(toyQuizAttempts).orderBy(asc(toyQuizAttempts.id)).limit(limit).offset(offset),
    ],
    [
      'toy_challenges',
      (limit, offset) =>
        exec.select().from(toyChallenges).orderBy(asc(toyChallenges.id)).limit(limit).offset(offset),
    ],
    [
      'toy_challenge_questions',
      (limit, offset) =>
        exec.select().from(toyChallengeQuestions).orderBy(asc(toyChallengeQuestions.id)).limit(limit).offset(offset),
    ],
  ];

  const tables: Record<string, unknown[]> = {};
  const counts: Record<string, number> = {};
  await db.transaction(
    async (tx) => {
      for (const [tableName, fetchPage] of buildTableLoaders(tx)) {
        const rows = await fetchTableInChunks(fetchPage, pageSize);
        tables[tableName] = rows;
        counts[tableName] = rows.length;
      }
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' },
  );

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
