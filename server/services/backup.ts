/* ==========================================================================
   Backup Service · 业务数据导出（JSON，不含登录凭据、短期状态及媒体文件）
   ========================================================================== */

import { and, getTableColumns, getTableName, ne, sql, type SQL } from 'drizzle-orm';
import type { PgTable } from 'drizzle-orm/pg-core';
import type { DbClient } from '../db/client';
import {
  auditLogs,
  blockMembers,
  blocks,
  bookmarks,
  chatMessages,
  contentReports,
  customTitles,
  customPages,
  emailSubscriptions,
  gameLevelDevilMatches,
  gameLevelDevilStats,
  postRevisions,
  postTags,
  runtimeExtensions,
  tags,
  toyTrees,
  toyWishes,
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
const DEFAULT_BACKUP_PAGE_SIZE = 500;
const BACKUP_WRITE_TIMEOUT_MS = 120_000;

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

interface BackupOptions {
  now?: () => number;
  appVersion?: string;
  pageSize?: number;
  signal?: AbortSignal;
  excludeAuditId?: string;
}

// 用户字段始终使用白名单，新增的认证字段不能自动进入备份。
const userColumns = {
  id: users.id,
  username: users.username,
  phone: users.phone,
  email: users.email,
  emailVerified: users.emailVerified,
  emailNotifyReply: users.emailNotifyReply,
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
  lastReturnDate: users.lastReturnDate,
  usernameChangedAt: users.usernameChangedAt,
  createdAt: users.createdAt,
  updatedAt: users.updatedAt,
};

type ColumnKey<T extends PgTable> = keyof T['$inferSelect'] & string;

function backupTable<T extends PgTable>(table: T, ...keys: [ColumnKey<T>, ...ColumnKey<T>[]]) {
  const columns = getTableColumns(table);
  return {
    table,
    name: getTableName(table),
    keys,
    order: keys.map((key) => columns[key]),
  };
}

// 导出只包含业务数据。认证、验证码、临时文件、访问日志与待发事件不可用于 JSON 恢复。
export const excludedBackupTables = [
  'sessions', 'authLockout', 'phoneVerificationCodes', 'emailVerificationCodes',
  'userOauthAccounts', 'toyTransfers', 'ipAccessLogs', 'publicationOutbox',
] as const;

function backupFields(table: PgTable) {
  if (table === users) return userColumns;
  if (table === emailSubscriptions) {
    const { id, email, userId, status, createdAt, updatedAt } = emailSubscriptions;
    return { id, email, userId, status, createdAt, updatedAt };
  }
  if (table === toyWishes) {
    const { id, code, senderId, nickname, avatar, icon, body, createdAt } = toyWishes;
    return { id, code, senderId, nickname, avatar, icon, body, createdAt };
  }
  if (table === runtimeExtensions) {
    const { id, name, kind, enabled, configJson, createdAt, updatedAt } = runtimeExtensions;
    // Webhook 地址可能自带令牌。只保留事件列表，恢复后需重新配置。
    return { id, name, kind, enabled, createdAt, updatedAt,
      configJson: sql`CASE WHEN ${kind} = 'widget' THEN jsonb_build_object(
        'slot', ${configJson}->'slot', 'title', ${configJson}->'title', 'content', ${configJson}->'content')
        ELSE jsonb_build_object('events', ${configJson}->'events') END`,
    };
  }
  return getTableColumns(table);
}

// 按完整主键升序翻页，复合主键的比较顺序与 ORDER BY 一致。
const backupTables = [
  backupTable(siteConfig, 'key'),
  backupTable(users, 'id'),
  backupTable(blocks, 'id'),
  backupTable(blockMembers, 'blockId', 'userId'),
  backupTable(posts, 'id'),
  backupTable(postVisibilityAllow, 'postId', 'userId'),
  backupTable(postLikes, 'userId', 'targetType', 'targetId'),
  backupTable(bookmarks, 'userId', 'postId'),
  backupTable(follows, 'followerId', 'followingId'),
  backupTable(votes, 'id'),
  backupTable(voteRecords, 'voteId', 'userId'),
  backupTable(pinnedItems, 'id'),
  backupTable(chatMessages, 'id'),
  backupTable(userCheckins, 'id'),
  backupTable(forbiddenWords, 'id'),
  backupTable(auditLogs, 'id'),
  backupTable(mediaAssets, 'id'),
  backupTable(contentReports, 'id'),
  backupTable(moderationLogs, 'id'),
  backupTable(directMessages, 'id'),
  backupTable(notifications, 'id'),
  backupTable(inviteCodes, 'id'),
  backupTable(customTitles, 'id'),
  backupTable(userCustomTitles, 'userId', 'titleId'),
  backupTable(toyQuizzes, 'id'),
  backupTable(toyQuizAttempts, 'id'),
  backupTable(toyChallenges, 'id'),
  backupTable(toyChallengeQuestions, 'id'),
  backupTable(toyTrees, 'code'),
  backupTable(toyWishes, 'id'),
  backupTable(gameLevelDevilStats, 'userId'),
  backupTable(gameLevelDevilMatches, 'id'),
  backupTable(tags, 'id'),
  backupTable(postTags, 'postId', 'tagId'),
  backupTable(postRevisions, 'id'),
  backupTable(customPages, 'id'),
  backupTable(emailSubscriptions, 'id'),
  backupTable(runtimeExtensions, 'id'),
];

function stringify(value: unknown): string {
  return JSON.stringify(value, (_key, field: unknown) => {
    if (typeof field === 'bigint') return field.toString();
    if (field instanceof Uint8Array) return Buffer.from(field).toString('base64');
    return field;
  });
}

export function serializeBackupJson(payload: BackupPayload): string {
  return stringify(payload);
}

async function backupMetadata(actor: BackupPayload['exportedBy'], opts: BackupOptions) {
  const nowMs = opts.now?.() ?? Date.now();
  return {
    format: 'cardien-backup-v1' as const,
    appVersion: opts.appVersion ?? (await readCurrentVersion()),
    exportedAt: new Date(nowMs).toISOString(),
    exportedBy: { id: actor.id, name: actor.name },
  };
}

async function visitBackupPages(
  db: DbClient,
  opts: BackupOptions,
  onPage: (name: string, rows: unknown[], first: boolean) => void | Promise<void>,
): Promise<BackupPayload['counts']> {
  const requested = opts.pageSize ?? DEFAULT_BACKUP_PAGE_SIZE;
  const pageSize = Number.isFinite(requested) ? Math.max(1, Math.trunc(requested)) : DEFAULT_BACKUP_PAGE_SIZE;
  const counts: BackupPayload['counts'] = {};
  await db.transaction(
    async (tx) => {
      for (const { table, name, keys, order } of backupTables) {
        const fields = backupFields(table);
        const filter = table === auditLogs && opts.excludeAuditId
          ? ne(auditLogs.id, opts.excludeAuditId)
          : undefined;
        let after: SQL | undefined;
        let count = 0;
        for (;;) {
          opts.signal?.throwIfAborted();
          const rows: Record<string, unknown>[] = await tx
            .select(fields)
            .from(table)
            .where(and(filter, after))
            .orderBy(...order)
            .limit(pageSize);
          if (rows.length || !count) await onPage(name, rows, count === 0);
          count += rows.length;
          if (rows.length < pageSize) break;
          const last = rows[rows.length - 1];
          const cursor = keys.map((key) => sql.param(last[key]));
          after = sql`(${sql.join(order, sql`, `)}) > (${sql.join(cursor, sql`, `)})`;
        }
        counts[name] = count;
      }
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' },
  );
  return counts;
}

/** 保留需要对象的调用方式；HTTP 下载使用下方的流式接口。 */
export async function exportDatabaseBackup(
  db: DbClient,
  actor: BackupPayload['exportedBy'],
  opts: BackupOptions = {},
): Promise<BackupPayload> {
  const metadata = await backupMetadata(actor, opts);
  const tables: BackupPayload['tables'] = {};
  const counts = await visitBackupPages(db, opts, (name, rows) => {
    (tables[name] ??= []).push(...rows);
  });
  return { ...metadata, counts, tables };
}

/** 等待读端消费每一页，避免慢速下载时堆积整个备份。统计在快照提交后写到 JSON 末尾。 */
export async function streamDatabaseBackup(
  db: DbClient,
  actor: BackupPayload['exportedBy'],
  opts: BackupOptions & { onComplete?: (counts: BackupPayload['counts']) => Promise<void> } = {},
): Promise<ReadableStream<Uint8Array>> {
  const metadata = await backupMetadata(actor, opts);
  const encoder = new TextEncoder();
  let output!: TransformStreamDefaultController<Uint8Array>;
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>({
    start(controller) { output = controller; },
  });
  const writer = writable.getWriter();
  const abort = () => output.error(opts.signal?.reason);

  // 读端停滞时 writer.write 会一直等待。直接终止流，避免长期占用快照和连接。
  async function write(chunk: string) {
    opts.signal?.throwIfAborted();
    const timer = setTimeout(() => output.error(new Error('Backup write timeout')), BACKUP_WRITE_TIMEOUT_MS);
    timer.unref();
    try {
      await writer.write(encoder.encode(chunk));
    } finally {
      clearTimeout(timer);
    }
  }

  async function produce() {
    await write(`${JSON.stringify(metadata).slice(0, -1)},"tables":{`);
    let firstTable = true;
    const counts = await visitBackupPages(db, opts, async (name, rows, first) => {
      const prefix = first ? `${firstTable ? '' : '],'}"${name}":[` : ',';
      firstTable = false;
      await write(prefix + stringify(rows).slice(1, -1));
    });
    opts.signal?.throwIfAborted();
    await opts.onComplete?.(counts);
    await write(`]},"counts":${JSON.stringify(counts)}}`);
    await writer.close();
  }

  opts.signal?.addEventListener('abort', abort, { once: true });
  void produce()
    .catch((error) => {
      if (!opts.signal?.aborted && error) console.error('[Backup] Export interrupted', error);
      output.error(error);
    })
    .finally(() => opts.signal?.removeEventListener('abort', abort));
  return readable;
}
