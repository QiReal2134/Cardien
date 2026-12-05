/* ==========================================================================
   Rippling v1.x (SQLite) -> v2.0 (PostgreSQL) Transactional Migration Script
   - Reads a v1.x SQLite database via Node built-in `node:sqlite` (`DatabaseSync`)
   - Preserves legacy `pbkdf2$` password hashes verbatim for seamless login upgrade
   - Converts booleans, TIMESTAMPTZ, 38-bit BIGINT permissions, and JSONB columns
   - Imports everything inside a single atomic PostgreSQL transaction (idempotent via ON CONFLICT DO NOTHING)

   Usage:
     npx tsx scripts/migrate-from-v1.ts --sqlite ../data/rippling.sqlite --pg "$DATABASE_URL" [--dry-run] [--migrate-sessions]
   ========================================================================== */

import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ALL_PERMISSIONS, computeNameColor, parsePerm, type UserRole } from '@shared/permissions';
import { clampLevel } from '@shared/levels';
import {
  applyInitialSchemaToPg,
  createPgDb,
  type DbClient,
} from '../server/db/client.js';
import { normalizeConfig, SITE_CONFIG_KEY } from '../server/db/queries/config.js';
import { ensureDefaultBlocks } from '../server/db/seed.js';
import {
  auditLogs,
  blockMembers,
  blocks,
  bookmarks,
  chatMessages,
  follows,
  forbiddenWords,
  ipAccessLogs,
  pinnedItems,
  postLikes,
  postVisibilityAllow,
  posts,
  sessions,
  siteConfig,
  userCheckins,
  users,
  voteRecords,
  votes,
  type ForbiddenWordAction,
  type PostPollJson,
  type PostStatus,
  type PostVisibility,
} from '../server/db/schema.js';

interface SqliteStatement {
  all: (...params: unknown[]) => Record<string, unknown>[];
}

interface SqliteDatabaseLike {
  prepare: (sql: string) => SqliteStatement;
  close: () => void;
}

export interface MigrateFromV1Options {
  sqlitePath: string;
  db: DbClient;
  dryRun?: boolean;
  /** Default false: forces fresh secure v2 sessions. When true, hashes legacy tokens with SHA-256 into `sessions.token_hash`. */
  migrateSessions?: boolean;
}

export interface MigrateFromV1Stats {
  siteConfig: number;
  users: number;
  sessions: number;
  blocks: number;
  blockMembers: number;
  posts: number;
  comments: number;
  legacyConfessions: number;
  postVisibilityAllow: number;
  postLikes: number;
  bookmarks: number;
  follows: number;
  votes: number;
  voteRecords: number;
  pinnedItems: number;
  chatMessages: number;
  userCheckins: number;
  forbiddenWords: number;
  ipAccessLogs: number;
  auditLogs: number;
}

function toBool(val: unknown, fallback = false): boolean {
  if (typeof val === 'boolean') return val;
  if (typeof val === 'number') return val !== 0;
  if (typeof val === 'string') {
    const s = val.trim().toLowerCase();
    if (s === '1' || s === 'true') return true;
    if (s === '0' || s === 'false') return false;
  }
  return fallback;
}

function toDate(val: unknown, fallback: Date = new Date()): Date {
  if (val instanceof Date && Number.isFinite(val.getTime())) return val;
  if (typeof val === 'string' && val.trim()) {
    const ms = Date.parse(val);
    if (Number.isFinite(ms)) return new Date(ms);
  }
  if (typeof val === 'number' && Number.isFinite(val)) {
    return new Date(val);
  }
  return fallback;
}

function toOptionalDate(val: unknown): Date | null {
  if (val === null || val === undefined || val === '') return null;
  if (val instanceof Date && Number.isFinite(val.getTime())) return val;
  if (typeof val === 'string' && val.trim()) {
    const ms = Date.parse(val);
    if (Number.isFinite(ms)) return new Date(ms);
  }
  if (typeof val === 'number' && Number.isFinite(val) && val > 0) {
    return new Date(val);
  }
  return null;
}

function safeParseJson<T>(raw: unknown, fallback: T): T {
  if (raw === null || raw === undefined || raw === '') return fallback;
  if (typeof raw === 'object') return raw as T;
  try {
    return JSON.parse(String(raw)) as T;
  } catch {
    return fallback;
  }
}

function toUserRole(raw: unknown): UserRole {
  const s = String(raw ?? 'user');
  if (s === 'super_admin' || s === 'admin' || s === 'user') return s;
  return 'user';
}

function toPostVisibility(raw: unknown): PostVisibility {
  const s = String(raw ?? 'public');
  if (s === 'public' || s === 'private' || s === 'selected') return s;
  return 'public';
}

function toPostStatus(raw: unknown): PostStatus {
  const s = String(raw ?? 'published');
  if (s === 'published' || s === 'pending' || s === 'rejected' || s === 'folded') return s;
  return 'published';
}

function toForbiddenAction(raw: unknown): ForbiddenWordAction {
  const s = String(raw ?? 'review');
  if (s === 'block' || s === 'review' || s === 'replace') return s;
  return 'review';
}

function parseMediaIds(raw: unknown): string[] {
  const parsed = safeParseJson<unknown>(raw, []);
  if (!Array.isArray(parsed)) return [];
  const out: string[] = [];
  for (const item of parsed) {
    if (typeof item === 'string' && item.trim()) {
      out.push(item.trim());
    } else if (item && typeof item === 'object') {
      const rec = item as Record<string, unknown>;
      const idOrUrl = rec.id ?? rec.mediaId ?? rec.url;
      if (typeof idOrUrl === 'string' && idOrUrl.trim()) {
        out.push(idOrUrl.trim());
      }
    }
  }
  return out;
}

function parsePollJson(raw: unknown): PostPollJson | null {
  const parsed = safeParseJson<unknown>(raw, null);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const rec = parsed as Record<string, unknown>;
  const options = Array.isArray(rec.options)
    ? rec.options.map((o) => String(o ?? '').trim()).filter(Boolean)
    : [];
  if (!options.length) return null;
  return { ...rec, options } as PostPollJson;
}

function parseVoteOptions(raw: unknown): string[] {
  const parsed = safeParseJson<unknown>(raw, []);
  if (!Array.isArray(parsed)) return [];
  return parsed.map((o) => String(o ?? '').trim()).filter(Boolean);
}

function parseAuditDetail(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  const str = String(raw ?? '').trim();
  if (!str) return {};
  if (str.startsWith('{')) {
    try {
      const parsed = JSON.parse(str);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // fall through to plain text wrapper
    }
  }
  return { message: str };
}

function readSqliteTable(sqlite: SqliteDatabaseLike, tableSet: ReadonlySet<string>, tableName: string): Record<string, unknown>[] {
  if (!tableSet.has(tableName)) return [];
  return sqlite.prepare(`SELECT * FROM "${tableName}"`).all();
}

/**
 * Topologically orders posts so root posts (`parent_id IS NULL`) and parent comments
 * are always inserted before any child comments referencing `parent_id`.
 */
function orderPostsTopologically(rows: Record<string, unknown>[]): {
  roots: Record<string, unknown>[];
  comments: Record<string, unknown>[];
} {
  const byId = new Map<string, Record<string, unknown>>();
  for (const r of rows) {
    const id = String(r.id ?? '');
    if (id) byId.set(id, r);
  }

  const roots: Record<string, unknown>[] = [];
  const rawComments: Record<string, unknown>[] = [];
  for (const r of rows) {
    const parentId = r.parent_id ? String(r.parent_id) : null;
    if (!parentId) {
      roots.push(r);
    } else if (byId.has(parentId)) {
      rawComments.push(r);
    }
  }

  const inserted = new Set<string>(roots.map((r) => String(r.id)));
  const orderedComments: Record<string, unknown>[] = [];
  let remaining = rawComments;

  while (remaining.length > 0) {
    const nextRemaining: Record<string, unknown>[] = [];
    let progressed = false;
    for (const r of remaining) {
      const pid = String(r.parent_id ?? '');
      if (inserted.has(pid)) {
        orderedComments.push(r);
        inserted.add(String(r.id));
        progressed = true;
      } else {
        nextRemaining.push(r);
      }
    }
    if (!progressed) {
      // Break any impossible cyclic/orphan parent reference cleanly and emit explicit warning
      const droppedIds = remaining.slice(0, 10).map((r) => String(r.id ?? ''));
      console.warn(
        `[migrate-from-v1] Skipped ${remaining.length} comment(s) with cyclic or missing parent_id (sample: ${droppedIds.join(', ')})`
      );
      break;
    }
    remaining = nextRemaining;
  }

  return { roots, comments: orderedComments };
}

async function openSqliteReadOnly(sqlitePath: string): Promise<SqliteDatabaseLike> {
  // Dynamic import so non-Node environments never eagerly require `node:sqlite`
  const mod = (await import('node:sqlite')) as unknown as {
    DatabaseSync: new (path: string, opts?: { readOnly?: boolean }) => SqliteDatabaseLike;
  };
  return new mod.DatabaseSync(sqlitePath, { readOnly: true });
}

export async function migrateSqliteToPg(options: MigrateFromV1Options): Promise<MigrateFromV1Stats> {
  const absPath = resolve(options.sqlitePath);
  if (!existsSync(absPath)) {
    throw new Error(`v1 SQLite database file not found: ${absPath}`);
  }

  const sqlite = await openSqliteReadOnly(absPath);
  try {
    const masterRows = sqlite
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`)
      .all();
    const tableSet = new Set<string>(masterRows.map((r) => String(r.name ?? '')));

    const rawConfig = readSqliteTable(sqlite, tableSet, 'site_config');
    const rawUsers = readSqliteTable(sqlite, tableSet, 'user');
    const rawSessions = options.migrateSessions ? readSqliteTable(sqlite, tableSet, 'session') : [];
    const rawBlocks = readSqliteTable(sqlite, tableSet, 'block');
    const rawBlockMembers = readSqliteTable(sqlite, tableSet, 'block_member');
    const rawPosts = readSqliteTable(sqlite, tableSet, 'post');
    const rawConfessions = readSqliteTable(sqlite, tableSet, 'confession');
    const rawVisAllow = readSqliteTable(sqlite, tableSet, 'post_visibility_allow');
    const rawLikes = readSqliteTable(sqlite, tableSet, 'post_like');
    const rawBookmarks = readSqliteTable(sqlite, tableSet, 'bookmark');
    const rawFollows = readSqliteTable(sqlite, tableSet, 'follow');
    const rawVotes = readSqliteTable(sqlite, tableSet, 'vote');
    const rawVoteRecords = readSqliteTable(sqlite, tableSet, 'vote_record');
    const rawPinned = readSqliteTable(sqlite, tableSet, 'pinned_item');
    const rawChat = readSqliteTable(sqlite, tableSet, 'chat_message');
    const rawCheckins = readSqliteTable(sqlite, tableSet, 'user_checkin');
    const rawWords = readSqliteTable(sqlite, tableSet, 'forbidden_word');
    const rawIpLogs = readSqliteTable(sqlite, tableSet, 'ip_access_log');
    const rawAuditLogs = readSqliteTable(sqlite, tableSet, 'audit_log');

    const { roots: rootPosts, comments: commentPosts } = orderPostsTopologically(rawPosts);

    const stats: MigrateFromV1Stats = {
      siteConfig: rawConfig.length,
      users: rawUsers.length,
      sessions: 0,
      blocks: rawBlocks.length,
      blockMembers: rawBlockMembers.length,
      posts: rootPosts.length,
      comments: commentPosts.length,
      legacyConfessions: rawConfessions.length,
      postVisibilityAllow: rawVisAllow.length,
      postLikes: rawLikes.length,
      bookmarks: rawBookmarks.length,
      follows: rawFollows.length,
      votes: rawVotes.length,
      voteRecords: rawVoteRecords.length,
      pinnedItems: rawPinned.length,
      chatMessages: rawChat.length,
      userCheckins: rawCheckins.length,
      forbiddenWords: rawWords.length,
      ipAccessLogs: rawIpLogs.length,
      auditLogs: rawAuditLogs.length,
    };

    if (options.dryRun) {
      return stats;
    }

    const userIds = new Set<string>(rawUsers.map((u) => String(u.id ?? '')).filter(Boolean));
    const blockIds = new Set<string>(rawBlocks.map((b) => String(b.id ?? '')).filter(Boolean));
    /* 仅记录实际成功写入的 post / vote ID，避免缺失作者导致后续关联表外键违约回滚整次迁移 */
    const insertedPostIds = new Set<string>();
    const insertedVoteIds = new Set<string>();

    await options.db.transaction(async (tx) => {
      /* 1. site_config */
      for (const row of rawConfig) {
        const key = String(row.key ?? SITE_CONFIG_KEY);
        const parsedVal = safeParseJson<Record<string, unknown>>(row.value, {});
        const value = key === SITE_CONFIG_KEY
          ? (normalizeConfig(parsedVal) as unknown as Record<string, unknown>)
          : parsedVal;
        await tx
          .insert(siteConfig)
          .values({
            key,
            value,
            initialized: toBool(row.initialized, false),
            updatedAt: toDate(row.updated_at),
          })
          .onConflictDoNothing();
      }

      /* 2. users (preserves legacy `pbkdf2$` password_hash verbatim!) */
      for (const u of rawUsers) {
        const id = String(u.id ?? '');
        if (!id) continue;
        const role = toUserRole(u.role);
        const level = clampLevel(u.level ?? 1);
        const exp = Math.max(0, Math.floor(Number(u.exp ?? 0) || 0));
        const permBig = parsePerm(u.permissions as string | number | bigint | null) & ALL_PERMISSIONS;
        await tx
          .insert(users)
          .values({
            id,
            studentId: String(u.student_id ?? id),
            email: String(u.email ?? `${id}@rippling.local`),
            name: String(u.name ?? '校园用户'),
            passwordHash: String(u.password_hash ?? ''),
            role,
            level,
            exp,
            nameColor: String(u.name_color || computeNameColor(role, level)),
            badge: u.badge ? String(u.badge) : null,
            specialTitle: u.special_title ? String(u.special_title) : null,
            permissions: permBig,
            isBanned: toBool(u.is_banned, false),
            lastCheckinDate: u.last_checkin_date ? String(u.last_checkin_date) : null,
            checkinStreak: Math.max(0, Math.floor(Number(u.checkin_streak ?? 0) || 0)),
            totalCheckins: Math.max(0, Math.floor(Number(u.total_checkins ?? 0) || 0)),
            createdAt: toDate(u.created_at),
            updatedAt: toDate(u.updated_at),
          })
          .onConflictDoNothing();
      }

      /* 3. sessions (optional: hash plaintext v1 token with SHA-256 into token_hash) */
      if (options.migrateSessions) {
        const nowMs = Date.now();
        for (const s of rawSessions) {
          const userId = String(s.user_id ?? '');
          const token = String(s.token ?? '');
          const expiresAt = toDate(s.expires_at);
          if (!userIds.has(userId) || !token || expiresAt.getTime() <= nowMs) continue;
          const tokenHash = createHash('sha256').update(token).digest('hex');
          await tx
            .insert(sessions)
            .values({
              id: String(s.id ?? `sess_${tokenHash.slice(0, 16)}`),
              tokenHash,
              userId,
              ipAddress: s.ip_address ? String(s.ip_address) : null,
              userAgent: s.user_agent ? String(s.user_agent) : null,
              expiresAt,
              createdAt: toDate(s.created_at),
            })
            .onConflictDoNothing();
          stats.sessions += 1;
        }
      }

      /* 4. blocks + ensure default blocks exist */
      await ensureDefaultBlocks(tx);
      blockIds.add('b_discussion');
      blockIds.add('b_confession');

      for (const b of rawBlocks) {
        const id = String(b.id ?? '');
        if (!id) continue;
        await tx
          .insert(blocks)
          .values({
            id,
            slug: String(b.slug ?? id),
            name: String(b.name ?? id),
            description: String(b.description ?? ''),
            isAnonymous: toBool(b.is_anonymous, false),
            isPrivate: toBool(b.is_private, false),
            sortOrder: Math.floor(Number(b.sort_order ?? 0) || 0),
            createdAt: toDate(b.created_at),
          })
          .onConflictDoNothing();
      }

      /* 5. block_members */
      for (const bm of rawBlockMembers) {
        const blockId = String(bm.block_id ?? '');
        const userId = String(bm.user_id ?? '');
        if (!blockIds.has(blockId) || !userIds.has(userId)) continue;
        await tx
          .insert(blockMembers)
          .values({
            blockId,
            userId,
            permissions: parsePerm(bm.permissions as string | number | bigint | null),
            createdAt: toDate(bm.created_at),
          })
          .onConflictDoNothing();
      }

      /* 6. posts (root posts first, then topologically ordered comments) */
      let skippedPostsCount = 0;
      const insertPostRow = async (p: Record<string, unknown>) => {
        const id = String(p.id ?? '');
        const authorId = String(p.author_id ?? '');
        if (!id || !userIds.has(authorId)) {
          skippedPostsCount += 1;
          return;
        }
        const rawBlockId = p.block_id ? String(p.block_id) : null;
        const blockId = rawBlockId && blockIds.has(rawBlockId) ? rawBlockId : null;
        const parentId = p.parent_id ? String(p.parent_id) : null;
        if (parentId && !insertedPostIds.has(parentId)) {
          skippedPostsCount += 1;
          return;
        }

        await tx
          .insert(posts)
          .values({
            id,
            authorId,
            blockId,
            parentId,
            title: String(p.title ?? ''),
            content: String(p.content ?? ''),
            mediaIds: parseMediaIds(p.media_json),
            pollJson: parsePollJson(p.poll_json),
            isAnonymous: toBool(p.is_anonymous, false),
            visibility: toPostVisibility(p.visibility),
            isPinned: toBool(p.is_pinned, false),
            status: toPostStatus(p.status),
            reviewReason: p.review_reason ? String(p.review_reason) : null,
            likeCount: Math.max(0, Math.floor(Number(p.like_count ?? 0) || 0)),
            commentCount: Math.max(0, Math.floor(Number(p.comment_count ?? 0) || 0)),
            reportCount: 0,
            isDeleted: toBool(p.is_deleted, false),
            isArchived: toBool(p.is_archived, false),
            createdAt: toDate(p.created_at),
            updatedAt: toDate(p.updated_at ?? p.created_at),
          })
          .onConflictDoNothing();
        insertedPostIds.add(id);
      };

      for (const p of rootPosts) {
        await insertPostRow(p);
      }
      for (const c of commentPosts) {
        await insertPostRow(c);
      }
      if (skippedPostsCount > 0) {
        console.warn(`[migrate-from-v1] Skipped ${skippedPostsCount} post/comment row(s) due to missing author or parent`);
      }

      /* 6b. Optional legacy v1 `confession` table converged into `posts` under `b_confession` */
      for (const cf of rawConfessions) {
        const rawId = String(cf.id ?? '');
        const authorId = String(cf.author_id ?? '');
        if (!rawId || !userIds.has(authorId)) continue;
        const migratedId = `legacy_conf_${rawId}`.slice(0, 64);
        await tx
          .insert(posts)
          .values({
            id: migratedId,
            authorId,
            blockId: 'b_confession',
            parentId: null,
            title: '',
            content: String(cf.content ?? ''),
            mediaIds: [],
            pollJson: null,
            isAnonymous: toBool(cf.is_anonymous, true),
            visibility: 'public',
            isPinned: false,
            status: 'published',
            likeCount: Math.max(0, Math.floor(Number(cf.like_count ?? 0) || 0)),
            commentCount: Math.max(0, Math.floor(Number(cf.comment_count ?? 0) || 0)),
            reportCount: 0,
            isDeleted: false,
            isArchived: toBool(cf.is_archived, false),
            createdAt: toDate(cf.created_at),
            updatedAt: toDate(cf.created_at),
          })
          .onConflictDoNothing();
        insertedPostIds.add(migratedId);
      }

      /* 7. post_visibility_allow */
      for (const r of rawVisAllow) {
        const postId = String(r.post_id ?? '');
        const userId = String(r.user_id ?? '');
        if (!insertedPostIds.has(postId) || !userIds.has(userId)) continue;
        await tx.insert(postVisibilityAllow).values({ postId, userId }).onConflictDoNothing();
      }

      /* 8. post_likes */
      let skippedOrphanLikes = 0;
      for (const r of rawLikes) {
        const userId = String(r.user_id ?? '');
        const targetType = String(r.target_type ?? 'post');
        const targetId = String(r.target_id ?? '');
        if (!userIds.has(userId) || !targetId) continue;
        if ((targetType === 'post' || targetType === 'comment') && !insertedPostIds.has(targetId)) {
          skippedOrphanLikes += 1;
          continue;
        }
        await tx
          .insert(postLikes)
          .values({
            userId,
            targetType,
            targetId,
            createdAt: toDate(r.created_at),
          })
          .onConflictDoNothing();
      }
      if (skippedOrphanLikes > 0) {
        console.warn(`[migrate-from-v1] Skipped ${skippedOrphanLikes} orphan post_like row(s) referencing missing post`);
      }

      /* 9. bookmarks */
      for (const r of rawBookmarks) {
        const userId = String(r.user_id ?? '');
        const postId = String(r.post_id ?? '');
        if (!userIds.has(userId) || !insertedPostIds.has(postId)) continue;
        await tx
          .insert(bookmarks)
          .values({
            userId,
            postId,
            createdAt: toDate(r.created_at),
          })
          .onConflictDoNothing();
      }

      /* 10. follows */
      for (const r of rawFollows) {
        const followerId = String(r.follower_id ?? '');
        const followingId = String(r.following_id ?? '');
        if (!userIds.has(followerId) || !userIds.has(followingId)) continue;
        await tx
          .insert(follows)
          .values({
            followerId,
            followingId,
            createdAt: toDate(r.created_at),
          })
          .onConflictDoNothing();
      }

      /* 11. votes & vote_records */
      for (const v of rawVotes) {
        const id = String(v.id ?? '');
        const authorId = String(v.author_id ?? '');
        if (!id || !userIds.has(authorId)) continue;
        const rawPostId = v.post_id ? String(v.post_id) : null;
        const mappedPostId = rawPostId && insertedPostIds.has(rawPostId) ? rawPostId : null;
        if (rawPostId && !mappedPostId) {
          console.warn(`[migrate-from-v1] Vote ${id} referenced missing post ${rawPostId}; stored with postId=null`);
        }
        await tx
          .insert(votes)
          .values({
            id,
            authorId,
            postId: mappedPostId,
            title: String(v.title ?? ''),
            optionsJson: parseVoteOptions(v.options_json),
            expiresAt: toOptionalDate(v.expires_at),
            isDeleted: toBool(v.is_deleted, false),
            isArchived: toBool(v.is_archived, false),
            createdAt: toDate(v.created_at),
          })
          .onConflictDoNothing();
        insertedVoteIds.add(id);
      }

      for (const vr of rawVoteRecords) {
        const voteId = String(vr.vote_id ?? '');
        const userId = String(vr.user_id ?? '');
        if (!insertedVoteIds.has(voteId) || !userIds.has(userId)) continue;
        await tx
          .insert(voteRecords)
          .values({
            voteId,
            userId,
            optionIndex: Math.max(0, Math.floor(Number(vr.option_index ?? 0) || 0)),
            createdAt: toDate(vr.created_at),
          })
          .onConflictDoNothing();
      }

      /* 12. pinned_items */
      for (const pi of rawPinned) {
        const id = String(pi.id ?? '');
        const targetType = String(pi.target_type ?? '');
        const targetId = String(pi.target_id ?? '');
        if (!id || !targetType || !targetId) continue;
        const rawPinnedBy = pi.pinned_by ? String(pi.pinned_by) : null;
        await tx
          .insert(pinnedItems)
          .values({
            id,
            targetType,
            targetId,
            pinnedBy: rawPinnedBy && userIds.has(rawPinnedBy) ? rawPinnedBy : null,
            expiresAt: toOptionalDate(pi.expires_at),
            createdAt: toDate(pi.created_at),
          })
          .onConflictDoNothing();
      }

      /* 13. chat_messages */
      for (const m of rawChat) {
        const id = String(m.id ?? '');
        const authorId = String(m.author_id ?? '');
        if (!id || !userIds.has(authorId)) continue;
        const isDeleted = toBool(m.is_deleted, false);
        await tx
          .insert(chatMessages)
          .values({
            id,
            roomId: String(m.room_id ?? 'public'),
            authorId,
            replyToId: m.reply_to_id ? String(m.reply_to_id) : null,
            content: String(m.content ?? ''),
            moderationStatus: isDeleted ? 'recalled' : 'approved',
            isDeleted,
            createdAt: toDate(m.created_at),
          })
          .onConflictDoNothing();
      }

      /* 14. user_checkins */
      for (const c of rawCheckins) {
        const id = String(c.id ?? '');
        const userId = String(c.user_id ?? '');
        const checkinDate = String(c.checkin_date ?? '');
        if (!id || !userIds.has(userId) || !checkinDate) continue;
        await tx
          .insert(userCheckins)
          .values({
            id,
            userId,
            checkinDate,
            streak: Math.max(1, Math.floor(Number(c.streak ?? 1) || 1)),
            expGained: Math.max(0, Math.floor(Number(c.exp_gained ?? 15) || 15)),
            luckValue:
              c.luck_value !== null && c.luck_value !== undefined && Number.isFinite(Number(c.luck_value))
                ? Math.floor(Number(c.luck_value))
                : null,
            dailyQuote: c.daily_quote ? String(c.daily_quote) : null,
            createdAt: toDate(c.created_at),
          })
          .onConflictDoNothing();
      }

      /* 15. forbidden_words */
      for (const fw of rawWords) {
        const id = String(fw.id ?? '');
        const word = String(fw.word ?? '').trim();
        if (!id || !word) continue;
        const rawCreator = fw.created_by ? String(fw.created_by) : null;
        await tx
          .insert(forbiddenWords)
          .values({
            id,
            word,
            category: String(fw.category ?? 'general'),
            action: toForbiddenAction(fw.action),
            isEnabled: toBool(fw.is_enabled, true),
            createdBy: rawCreator && userIds.has(rawCreator) ? rawCreator : null,
            createdAt: toDate(fw.created_at),
            updatedAt: toDate(fw.updated_at ?? fw.created_at),
          })
          .onConflictDoNothing();
      }

      /* 16. ip_access_logs */
      for (const row of rawIpLogs) {
        const ip = String(row.ip ?? '').trim();
        if (!ip) continue;
        await tx
          .insert(ipAccessLogs)
          .values({
            ip,
            hitCount: Math.max(0, Math.floor(Number(row.hit_count ?? 1) || 1)),
            blockedCount: Math.max(0, Math.floor(Number(row.blocked_count ?? 0) || 0)),
            lastMethod: String(row.last_method ?? 'GET').slice(0, 16),
            lastPath: String(row.last_path ?? '/').slice(0, 255),
            lastUserAgent: String(row.last_user_agent ?? '').slice(0, 255),
            firstSeenAt: toDate(row.first_seen_at),
            lastSeenAt: toDate(row.last_seen_at),
          })
          .onConflictDoNothing();
      }

      /* 17. audit_logs */
      for (const log of rawAuditLogs) {
        const id = String(log.id ?? '');
        if (!id) continue;
        const rawActor = log.actor_id ? String(log.actor_id) : null;
        await tx
          .insert(auditLogs)
          .values({
            id,
            actorId: rawActor && userIds.has(rawActor) ? rawActor : null,
            actorName: String(log.actor_name ?? '系统').slice(0, 128),
            action: String(log.action ?? 'legacy_action').slice(0, 64),
            targetType: String(log.target_type ?? 'system').slice(0, 64),
            targetId: log.target_id ? String(log.target_id) : null,
            detail: parseAuditDetail(log.detail),
            createdAt: toDate(log.created_at),
          })
          .onConflictDoNothing();
      }
    });

    return stats;
  } finally {
    sqlite.close();
  }
}

/* --------------------------------------------------------------------------
   CLI Entrypoint
   -------------------------------------------------------------------------- */

function parseCliArgs(argv: readonly string[]) {
  let sqlitePath = process.env.V1_SQLITE_PATH ?? '';
  let pgUrl = process.env.DATABASE_URL ?? '';
  let dryRun = false;
  let migrateSessions = false;
  let applySchema = true;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--sqlite' && argv[i + 1]) {
      sqlitePath = argv[++i];
    } else if (arg === '--pg' && argv[i + 1]) {
      pgUrl = argv[++i];
    } else if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg === '--migrate-sessions') {
      migrateSessions = true;
    } else if (arg === '--skip-schema') {
      applySchema = false;
    }
  }

  return { sqlitePath, pgUrl, dryRun, migrateSessions, applySchema };
}

const isDirectExecution =
  typeof process !== 'undefined' &&
  process.argv[1] &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isDirectExecution) {
  (async () => {
    const args = parseCliArgs(process.argv.slice(2));
    if (!args.sqlitePath) {
      console.error('Usage: tsx scripts/migrate-from-v1.ts --sqlite <path-to-v1.sqlite> --pg <DATABASE_URL> [--dry-run] [--migrate-sessions] [--skip-schema]');
      process.exit(1);
    }
    if (!args.pgUrl && !args.dryRun) {
      console.error('Missing PostgreSQL connection string: pass --pg <DATABASE_URL> or set DATABASE_URL');
      process.exit(1);
    }

    if (args.dryRun && !args.pgUrl) {
      const stats = await migrateSqliteToPg({
        sqlitePath: args.sqlitePath,
        db: {} as DbClient,
        dryRun: true,
        migrateSessions: args.migrateSessions,
      });
      console.log(JSON.stringify({ dryRun: true, stats }, null, 2));
      return;
    }

    const handle = createPgDb(args.pgUrl);
    try {
      if (args.applySchema && !args.dryRun) {
        await applyInitialSchemaToPg(handle.client);
      }
      const stats = await migrateSqliteToPg({
        sqlitePath: args.sqlitePath,
        db: handle.db,
        dryRun: args.dryRun,
        migrateSessions: args.migrateSessions,
      });
      console.log(JSON.stringify({ dryRun: args.dryRun, stats }, null, 2));
    } finally {
      await handle.close();
    }
  })().catch((err) => {
    console.error('[migrate-from-v1] Migration failed:', err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
