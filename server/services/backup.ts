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
  userCheckins,
  userCustomTitles,
  users,
  voteRecords,
  votes,
} from '../db/schema';
import { readCurrentVersion } from './update-check';

const TZ_OFFSET_MS = 8 * 3600_000;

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
  opts: { now?: () => number; appVersion?: string } = {},
): Promise<BackupPayload> {
  const nowMs = opts.now ? opts.now() : Date.now();
  const appVersion = opts.appVersion ?? (await readCurrentVersion());

  const [
    siteConfigRows,
    userRows,
    blockRows,
    blockMemberRows,
    postRows,
    postVisibilityAllowRows,
    postLikeRows,
    bookmarkRows,
    followRows,
    voteRows,
    voteRecordRows,
    pinnedItemRows,
    chatMessageRows,
    userCheckinRows,
    forbiddenWordRows,
    auditLogRows,
    mediaAssetRows,
    contentReportRows,
    moderationLogRows,
    directMessageRows,
    notificationRows,
    inviteCodeRows,
    customTitleRows,
    userCustomTitleRows,
  ] = await Promise.all([
    db.select().from(siteConfig),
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
      .from(users),
    db.select().from(blocks),
    db.select().from(blockMembers),
    db.select().from(posts),
    db.select().from(postVisibilityAllow),
    db.select().from(postLikes),
    db.select().from(bookmarks),
    db.select().from(follows),
    db.select().from(votes),
    db.select().from(voteRecords),
    db.select().from(pinnedItems),
    db.select().from(chatMessages),
    db.select().from(userCheckins),
    db.select().from(forbiddenWords),
    db.select().from(auditLogs),
    db.select().from(mediaAssets),
    db.select().from(contentReports),
    db.select().from(moderationLogs),
    db.select().from(directMessages),
    db.select().from(notifications),
    db.select().from(inviteCodes),
    db.select().from(customTitles),
    db.select().from(userCustomTitles),
  ]);

  const tables: Record<string, unknown[]> = {
    site_config: siteConfigRows,
    users: userRows,
    blocks: blockRows,
    block_members: blockMemberRows,
    posts: postRows,
    post_visibility_allow: postVisibilityAllowRows,
    post_likes: postLikeRows,
    bookmarks: bookmarkRows,
    follows: followRows,
    votes: voteRows,
    vote_records: voteRecordRows,
    pinned_items: pinnedItemRows,
    chat_messages: chatMessageRows,
    user_checkins: userCheckinRows,
    forbidden_words: forbiddenWordRows,
    audit_logs: auditLogRows,
    media_assets: mediaAssetRows,
    content_reports: contentReportRows,
    moderation_logs: moderationLogRows,
    direct_messages: directMessageRows,
    notifications: notificationRows,
    invite_codes: inviteCodeRows,
    custom_titles: customTitleRows,
    user_custom_titles: userCustomTitleRows,
  };

  const counts: Record<string, number> = {};
  for (const [tableName, rows] of Object.entries(tables)) {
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
