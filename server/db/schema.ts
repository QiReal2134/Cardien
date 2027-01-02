/* ==========================================================================
   Cardien v2.0 · PostgreSQL Schema (Drizzle ORM)
   Campus domain, publishing, media governance and authentication helpers.
   Native PostgreSQL types: BIGINT (38-bit permissions), TIMESTAMPTZ, BOOLEAN, JSONB.
   ========================================================================== */

import { sql, type InferInsertModel, type InferSelectModel } from 'drizzle-orm';
import type { PostKind } from '../../shared/post-kind';
import {
  bigint,
  boolean,
  char,
  check,
  customType,
  date,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  uniqueIndex,
  varchar,
} from 'drizzle-orm/pg-core';

/* --------------------------------------------------------------------------
   Shared JSONB / Enum Value Types
   -------------------------------------------------------------------------- */

export type UserRole = 'user' | 'admin' | 'super_admin';
export type PostVisibility = 'public' | 'private' | 'selected';
export type PostStatus = 'published' | 'pending' | 'rejected' | 'folded' | 'draft' | 'scheduled';
export type MediaKind = 'image' | 'audio' | 'video' | 'file';

export interface PostCustomSeo {
  metaTitle?: string;
  metaDescription?: string;
  keywords?: string;
  canonicalUrl?: string;
}
export type ChatModerationStatus = 'approved' | 'pending' | 'recalled' | 'blocked';
export type ForbiddenWordAction = 'block' | 'review' | 'replace';
export type MediaVisibility = 'public' | 'private';
export type MediaAssetStatus = 'quarantine' | 'approved' | 'review' | 'blocked';
export type ReportTargetType = 'post' | 'comment' | 'chat_message';
export type ReportStatus = 'open' | 'resolved' | 'dismissed';
export type ModerationTargetType = 'post' | 'comment' | 'chat_message' | 'media' | 'user';
export type ModerationStage =
  | 'local_ac'
  | 'tms'
  | 'ims'
  | 'aliyun_text'
  | 'aliyun_image'
  | 'llm'
  | 'human'
  | 'report_fold';
export type ModerationDecision = 'pass' | 'review' | 'block' | 'replace' | 'fold' | 'approve' | 'reject';

export interface PostPollJson {
  voteId?: string;
  title?: string;
  question?: string;
  durationMs?: number;
  options: string[];
  expiresAt?: string | null;
  multiple?: boolean;
  [key: string]: unknown;
}

/* --------------------------------------------------------------------------
   1. site_config — Global Site Settings (JSONB)
   -------------------------------------------------------------------------- */

export const siteConfig = pgTable('site_config', {
  key: varchar('key', { length: 64 }).primaryKey(),
  value: jsonb('value').$type<Record<string, unknown>>().notNull().default({}),
  initialized: boolean('initialized').notNull().default(false),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

/* --------------------------------------------------------------------------
   2. users — Campus Users (renamed from reserved `user`)
   -------------------------------------------------------------------------- */

export const users = pgTable(
  'users',
  {
    id: varchar('id', { length: 64 }).primaryKey(),
    username: varchar('username', { length: 32 }).notNull().unique(),
    phone: varchar('phone', { length: 20 }),
    name: varchar('name', { length: 128 }).notNull(),
    passwordHash: text('password_hash').notNull(),
    role: varchar('role', { length: 32 }).$type<UserRole>().notNull().default('user'),
    level: smallint('level').notNull().default(1),
    exp: integer('exp').notNull().default(0),
    nameColor: varchar('name_color', { length: 32 }).notNull().default('#5E5E5E'),
    avatarUrl: text('avatar_url'),
    badge: varchar('badge', { length: 64 }),
    specialTitle: varchar('special_title', { length: 64 }),
    permissions: bigint('permissions', { mode: 'bigint' }).notNull().default(31n),
    isVerified: boolean('is_verified').notNull().default(false),
    isBanned: boolean('is_banned').notNull().default(false),
    bannedUntil: timestamp('banned_until', { withTimezone: true }),
    lastCheckinDate: varchar('last_checkin_date', { length: 32 }),
    checkinStreak: integer('checkin_streak').notNull().default(0),
    totalCheckins: integer('total_checkins').notNull().default(0),
    inviteUsedCount: integer('invite_used_count').notNull().default(0),
    invitedBy: varchar('invited_by', { length: 64 }),
    lastReturnDate: date('last_return_date', { mode: 'string' }),
    /** @handle（username）最近一次改名时间：用于 30 天冷却 */
    usernameChangedAt: timestamp('username_changed_at', { withTimezone: true }),
    email: varchar('email', { length: 255 }),
    emailVerified: boolean('email_verified').notNull().default(false),
    emailNotifyReply: boolean('email_notify_reply').notNull().default(true),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('uq_users_phone').on(t.phone).where(sql`${t.phone} IS NOT NULL`),
    uniqueIndex('uq_users_email').on(t.email).where(sql`${t.email} IS NOT NULL`),
    index('idx_users_created_at').on(t.createdAt),
    index('idx_users_name_created').on(t.name, t.createdAt, t.id),
    index('idx_users_invited_by').on(t.invitedBy),
    check('chk_users_role_valid', sql`${t.role} IN ('user', 'admin', 'super_admin')`),
    check('chk_users_level_range', sql`${t.level} >= 1 AND ${t.level} <= 6`),
    check('chk_users_exp_nonneg', sql`${t.exp} >= 0`),
    check('chk_users_permissions_nonneg', sql`${t.permissions} >= 0`),
  ],
);

/* --------------------------------------------------------------------------
   3. sessions — HttpOnly Cookie Sessions (SHA-256 token_hash only)
   -------------------------------------------------------------------------- */

export const sessions = pgTable(
  'sessions',
  {
    id: varchar('id', { length: 64 }).primaryKey(),
    tokenHash: char('token_hash', { length: 64 }).notNull().unique(),
    userId: varchar('user_id', { length: 64 })
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    ipAddress: varchar('ip_address', { length: 64 }),
    userAgent: varchar('user_agent', { length: 512 }),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('idx_sessions_user_created').on(t.userId, t.createdAt),
    index('idx_sessions_expires_at').on(t.expiresAt),
  ],
);

/* --------------------------------------------------------------------------
   4. auth_lockout — Per-(account_hash:ip_hash) Auth Backoff Lockout
   -------------------------------------------------------------------------- */

export const authLockout = pgTable(
  'auth_lockout',
  {
    lockKey: varchar('lock_key', { length: 128 }).primaryKey(),
    failures: integer('failures').notNull().default(0),
    lockUntil: timestamp('lock_until', { withTimezone: true }),
    resetAt: timestamp('reset_at', { withTimezone: true }).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('idx_auth_lockout_reset_at').on(t.resetAt)],
);

/* --------------------------------------------------------------------------
   4.1 phone_verification_codes — Registration SMS Codes (hashed, one-time use)
   -------------------------------------------------------------------------- */

export const phoneVerificationCodes = pgTable(
  'phone_verification_codes',
  {
    phone: varchar('phone', { length: 20 }).primaryKey(),
    codeHash: char('code_hash', { length: 64 }).notNull(),
    attempts: integer('attempts').notNull().default(0),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    consumedAt: timestamp('consumed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('idx_phone_verification_expires_at').on(t.expiresAt),
    check('chk_phone_verification_attempts_nonneg', sql`${t.attempts} >= 0`),
  ],
);

/* --------------------------------------------------------------------------
   5. blocks — Campus Discussion Boards / Blocks
   -------------------------------------------------------------------------- */

export const blocks = pgTable(
  'blocks',
  {
    id: varchar('id', { length: 64 }).primaryKey(),
    slug: varchar('slug', { length: 64 }).notNull().unique(),
    name: varchar('name', { length: 128 }).notNull(),
    description: varchar('description', { length: 500 }).notNull().default(''),
    isAnonymous: boolean('is_anonymous').notNull().default(false),
    isPrivate: boolean('is_private').notNull().default(false),
    sortOrder: integer('sort_order').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('idx_blocks_sort_order').on(t.sortOrder, t.createdAt)],
);

/* --------------------------------------------------------------------------
   6. block_members — Private Block Membership & Block-Level Permissions
   -------------------------------------------------------------------------- */

export const blockMembers = pgTable(
  'block_members',
  {
    blockId: varchar('block_id', { length: 64 })
      .notNull()
      .references(() => blocks.id, { onDelete: 'cascade' }),
    userId: varchar('user_id', { length: 64 })
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    permissions: bigint('permissions', { mode: 'bigint' }).notNull().default(1n),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.blockId, t.userId] }),
    index('idx_block_members_user_id').on(t.userId),
    check('chk_block_members_permissions_nonneg', sql`${t.permissions} >= 0`),
  ],
);

/* --------------------------------------------------------------------------
   7. posts — Posts & Threaded Comments (parent_id IS NULL for root posts)
   -------------------------------------------------------------------------- */

export const posts = pgTable(
  'posts',
  {
    id: varchar('id', { length: 64 }).primaryKey(),
    authorId: varchar('author_id', { length: 64 })
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    blockId: varchar('block_id', { length: 64 }).references(() => blocks.id, { onDelete: 'restrict' }),
    parentId: varchar('parent_id', { length: 64 }),
    /* 评论回复目标（仅评论有值）：指向被回复的评论 ID，根帖评论为 NULL */
    replyToId: varchar('reply_to_id', { length: 64 }),
    /* 评论回复所属顶层根评论 ID（仅楼中楼回复有值），避免中间回复删除后子树失联 */
    rootCommentId: varchar('root_comment_id', { length: 64 }),
    postKind: varchar('post_kind', { length: 16 }).$type<PostKind>().notNull().default('article'),
    title: varchar('title', { length: 255 }).notNull().default(''),
    slug: varchar('slug', { length: 120 }),
    seriesName: varchar('series_name', { length: 80 }),
    content: text('content').notNull(),
    mediaIds: jsonb('media_ids').$type<string[]>().notNull().default([]),
    pollJson: jsonb('poll_json').$type<PostPollJson | null>(),
    isAnonymous: boolean('is_anonymous').notNull().default(false),
    visibility: varchar('visibility', { length: 32 }).$type<PostVisibility>().notNull().default('public'),
    isPinned: boolean('is_pinned').notNull().default(false),
    status: varchar('status', { length: 32 }).$type<PostStatus>().notNull().default('published'),
    reviewReason: text('review_reason'),
    tocEnabled: boolean('toc_enabled').notNull().default(true),
    customSeo: jsonb('custom_seo').$type<PostCustomSeo | null>(),
    scheduledAt: timestamp('scheduled_at', { withTimezone: true }),
    publishedAt: timestamp('published_at', { withTimezone: true }),
    likeCount: integer('like_count').notNull().default(0),
    commentCount: integer('comment_count').notNull().default(0),
    viewCount: integer('view_count').notNull().default(0),
    reportCount: integer('report_count').notNull().default(0),
    isDeleted: boolean('is_deleted').notNull().default(false),
    isArchived: boolean('is_archived').notNull().default(false),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      columns: [t.parentId],
      foreignColumns: [t.id],
      name: 'fk_posts_parent',
    }).onDelete('cascade'),
    foreignKey({
      columns: [t.replyToId],
      foreignColumns: [t.id],
      name: 'fk_posts_reply_to',
    }).onDelete('set null'),
    foreignKey({
      columns: [t.rootCommentId],
      foreignColumns: [t.id],
      name: 'fk_posts_root_comment',
    }).onDelete('cascade'),
    index('idx_posts_publication_feed').on(t.isPinned.desc(), sql`COALESCE(${t.publishedAt}, ${t.createdAt}) DESC`, t.id.asc())
      .where(sql`${t.parentId} IS NULL AND ${t.isDeleted} = FALSE AND ${t.isArchived} = FALSE AND ${t.status} = 'published'`),
    index('idx_posts_kind_feed').on(t.postKind, sql`COALESCE(${t.publishedAt}, ${t.createdAt}) DESC`, t.id.asc())
      .where(sql`${t.parentId} IS NULL AND ${t.isDeleted} = FALSE AND ${t.isArchived} = FALSE AND ${t.status} = 'published'`),
    index('idx_posts_feed').on(t.parentId, t.isDeleted, t.isArchived, t.status, t.createdAt),
    index('idx_posts_block_feed').on(t.blockId, t.parentId, t.isDeleted, t.isArchived, t.status, t.isPinned, t.createdAt),
    index('idx_posts_pinned').on(t.isPinned, t.createdAt),
    index('idx_posts_parent_live').on(t.parentId, t.isDeleted, t.createdAt),
    index('idx_posts_parent_reply').on(t.parentId, t.replyToId, t.isDeleted, t.createdAt),
    index('idx_posts_parent_root_comment').on(t.parentId, t.rootCommentId, t.isDeleted, t.createdAt),
    index('idx_posts_reply_to').on(t.replyToId),
    index('idx_posts_author').on(t.authorId, t.createdAt),
    index('idx_posts_status_created').on(t.status, t.parentId, t.isDeleted, t.createdAt),
    index('idx_posts_media_ids_gin').using('gin', t.mediaIds),
    uniqueIndex('uq_posts_slug')
      .on(t.slug)
      .where(sql`${t.slug} IS NOT NULL AND ${t.isDeleted} = FALSE`),
    index('idx_posts_scheduled_due')
      .on(t.scheduledAt)
      .where(sql`${t.parentId} IS NULL AND ${t.isDeleted} = FALSE AND ${t.status} = 'scheduled'`),
    index('idx_posts_published_at')
      .on(t.publishedAt, t.createdAt)
      .where(sql`${t.parentId} IS NULL AND ${t.isDeleted} = FALSE AND ${t.isArchived} = FALSE AND ${t.status} = 'published'`),
    index('idx_posts_series')
      .on(t.seriesName, t.createdAt)
      .where(sql`${t.parentId} IS NULL AND ${t.isDeleted} = FALSE AND ${t.seriesName} IS NOT NULL`),
    index('idx_posts_live_root_created')
      .on(t.createdAt)
      .where(sql`${t.parentId} IS NULL AND ${t.isDeleted} = FALSE AND ${t.isArchived} = FALSE AND ${t.status} = 'published'`),
    index('idx_posts_live_block_created')
      .on(t.blockId, t.isPinned, t.createdAt)
      .where(sql`${t.parentId} IS NULL AND ${t.isDeleted} = FALSE AND ${t.isArchived} = FALSE AND ${t.status} = 'published'`),
    index('idx_posts_live_comments')
      .on(t.parentId, t.createdAt)
      .where(sql`${t.parentId} IS NOT NULL AND ${t.isDeleted} = FALSE AND ${t.status} = 'published'`),
    check('chk_posts_visibility', sql`${t.visibility} IN ('public', 'private', 'selected')`),
    check('chk_posts_kind', sql`${t.postKind} IN ('moment', 'article')`),
    check('chk_posts_status', sql`${t.status} IN ('published', 'pending', 'rejected', 'folded', 'draft', 'scheduled')`),
    check('chk_posts_counts_nonneg', sql`${t.likeCount} >= 0 AND ${t.commentCount} >= 0 AND ${t.reportCount} >= 0`),
    check('chk_posts_view_count_nonneg', sql`${t.viewCount} >= 0`),
  ],
);

/* --------------------------------------------------------------------------
   8. post_visibility_allow — Allowlist for visibility='selected' Posts
   -------------------------------------------------------------------------- */

export const postVisibilityAllow = pgTable(
  'post_visibility_allow',
  {
    postId: varchar('post_id', { length: 64 })
      .notNull()
      .references(() => posts.id, { onDelete: 'cascade' }),
    userId: varchar('user_id', { length: 64 })
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
  },
  (t) => [
    primaryKey({ columns: [t.postId, t.userId] }),
    index('idx_post_vis_allow_user_id').on(t.userId),
  ],
);

/* --------------------------------------------------------------------------
   9. post_likes — Post / Comment Likes
   -------------------------------------------------------------------------- */

export const postLikes = pgTable(
  'post_likes',
  {
    userId: varchar('user_id', { length: 64 })
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    targetType: varchar('target_type', { length: 32 }).notNull().default('post'),
    targetId: varchar('target_id', { length: 64 }).notNull(),
    /* 仅 target_type='poll' 时有值：用户投中的选项下标，用于刷新后还原投票态 */
    optionIndex: integer('option_index'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.targetType, t.targetId] }),
    index('idx_post_likes_target').on(t.targetType, t.targetId),
    check('chk_post_likes_poll_option_nonneg', sql`${t.optionIndex} IS NULL OR ${t.optionIndex} >= 0`),
  ],
);

/* --------------------------------------------------------------------------
   10. bookmarks — User Post Bookmarks
   -------------------------------------------------------------------------- */

export const bookmarks = pgTable(
  'bookmarks',
  {
    userId: varchar('user_id', { length: 64 })
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    postId: varchar('post_id', { length: 64 })
      .notNull()
      .references(() => posts.id, { onDelete: 'cascade' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.postId] }),
    index('idx_bookmarks_user_created').on(t.userId, t.createdAt),
    index('idx_bookmarks_post_id').on(t.postId),
  ],
);

/* --------------------------------------------------------------------------
   11. follows — User Follow Graph
   -------------------------------------------------------------------------- */

export const follows = pgTable(
  'follows',
  {
    followerId: varchar('follower_id', { length: 64 })
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    followingId: varchar('following_id', { length: 64 })
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.followerId, t.followingId] }),
    index('idx_follows_following_id').on(t.followingId),
    index('idx_follows_follower_created').on(t.followerId, t.createdAt),
    index('idx_follows_following_created').on(t.followingId, t.createdAt),
    check('chk_follows_not_self', sql`${t.followerId} <> ${t.followingId}`),
  ],
);

/* --------------------------------------------------------------------------
   12. votes — Polls Attached to Posts or Standalone
   -------------------------------------------------------------------------- */

export const votes = pgTable(
  'votes',
  {
    id: varchar('id', { length: 64 }).primaryKey(),
    authorId: varchar('author_id', { length: 64 })
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    postId: varchar('post_id', { length: 64 }).references(() => posts.id, { onDelete: 'cascade' }),
    title: varchar('title', { length: 255 }).notNull(),
    optionsJson: jsonb('options_json').$type<string[]>().notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    isDeleted: boolean('is_deleted').notNull().default(false),
    isArchived: boolean('is_archived').notNull().default(false),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('idx_votes_post_id').on(t.postId)],
);

/* --------------------------------------------------------------------------
   13. vote_records — Single-Vote-Per-User Ballot Records
   -------------------------------------------------------------------------- */

export const voteRecords = pgTable(
  'vote_records',
  {
    voteId: varchar('vote_id', { length: 64 })
      .notNull()
      .references(() => votes.id, { onDelete: 'cascade' }),
    userId: varchar('user_id', { length: 64 })
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    optionIndex: integer('option_index').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.voteId, t.userId] }),
    check('chk_vote_records_option_nonneg', sql`${t.optionIndex} >= 0`),
  ],
);

/* --------------------------------------------------------------------------
   14. pinned_items — Global Pinned Non-Post Entries (Votes, etc.)
   -------------------------------------------------------------------------- */

export const pinnedItems = pgTable(
  'pinned_items',
  {
    id: varchar('id', { length: 64 }).primaryKey(),
    targetType: varchar('target_type', { length: 32 }).notNull(),
    targetId: varchar('target_id', { length: 64 }).notNull(),
    pinnedBy: varchar('pinned_by', { length: 64 }).references(() => users.id, { onDelete: 'set null' }),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('uq_pinned_items_target').on(t.targetType, t.targetId),
    index('idx_pinned_items_expires').on(t.expiresAt, t.createdAt),
    index('idx_pinned_items_created_at').on(t.createdAt),
  ],
);

/* --------------------------------------------------------------------------
   15. chat_messages — Realtime Campus Chatroom Messages
   -------------------------------------------------------------------------- */

export const chatMessages = pgTable(
  'chat_messages',
  {
    id: varchar('id', { length: 64 }).primaryKey(),
    roomId: varchar('room_id', { length: 64 }).notNull().default('public'),
    authorId: varchar('author_id', { length: 64 })
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    replyToId: varchar('reply_to_id', { length: 64 }),
    content: text('content').notNull(),
    moderationStatus: varchar('moderation_status', { length: 32 })
      .$type<ChatModerationStatus>()
      .notNull()
      .default('approved'),
    isDeleted: boolean('is_deleted').notNull().default(false),
    recalledAt: timestamp('recalled_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('idx_chat_messages_room_time').on(t.roomId, t.isDeleted, t.createdAt),
    index('idx_chat_messages_author').on(t.authorId),
    index('idx_chat_messages_reply_to').on(t.replyToId),
    index('idx_chat_messages_active_time').on(t.isDeleted, t.createdAt, t.roomId, t.authorId),
    index('idx_chat_messages_room_live_poll')
      .on(t.roomId, t.createdAt, t.id)
      .where(sql`${t.isDeleted} = FALSE AND ${t.moderationStatus} = 'approved'`),
    index('idx_chat_messages_room_recalled')
      .on(t.roomId, t.createdAt)
      .where(sql`${t.isDeleted} = TRUE`),
    index('idx_chat_messages_room_recalled_at')
      .on(t.roomId, t.recalledAt)
      .where(sql`${t.isDeleted} = TRUE`),
    check(
      'chk_chat_messages_mod_status',
      sql`${t.moderationStatus} IN ('approved', 'pending', 'recalled', 'blocked')`,
    ),
  ],
);

/* --------------------------------------------------------------------------
   16. user_checkins — Daily Check-ins, Streaks, Luck & Daily Quote
   -------------------------------------------------------------------------- */

export const userCheckins = pgTable(
  'user_checkins',
  {
    id: varchar('id', { length: 64 }).primaryKey(),
    userId: varchar('user_id', { length: 64 })
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    checkinDate: varchar('checkin_date', { length: 32 }).notNull(),
    streak: integer('streak').notNull().default(1),
    expGained: integer('exp_gained').notNull().default(15),
    luckValue: integer('luck_value'),
    dailyQuote: text('daily_quote'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('uq_user_checkins_user_date').on(t.userId, t.checkinDate),
  ],
);

/* --------------------------------------------------------------------------
   17. forbidden_words — Local Layer-1 AC Automaton Lexicon
   -------------------------------------------------------------------------- */

export const forbiddenWords = pgTable(
  'forbidden_words',
  {
    id: varchar('id', { length: 64 }).primaryKey(),
    word: varchar('word', { length: 128 }).notNull().unique(),
    category: varchar('category', { length: 32 }).notNull().default('general'),
    action: varchar('action', { length: 32 }).$type<ForbiddenWordAction>().notNull().default('review'),
    isEnabled: boolean('is_enabled').notNull().default(true),
    createdBy: varchar('created_by', { length: 64 }).references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('idx_forbidden_words_enabled').on(t.isEnabled, t.action),
    check('chk_forbidden_words_action', sql`${t.action} IN ('block', 'review', 'replace')`),
  ],
);

/* --------------------------------------------------------------------------
   18. ip_access_logs — Aggregated IP Access & Rate-Limit Summary
   -------------------------------------------------------------------------- */

export const ipAccessLogs = pgTable(
  'ip_access_logs',
  {
    ip: varchar('ip', { length: 64 }).primaryKey(),
    hitCount: integer('hit_count').notNull().default(1),
    blockedCount: integer('blocked_count').notNull().default(0),
    lastMethod: varchar('last_method', { length: 16 }).notNull().default('GET'),
    lastPath: varchar('last_path', { length: 255 }).notNull().default('/'),
    lastUserAgent: varchar('last_user_agent', { length: 255 }).notNull().default(''),
    firstSeenAt: timestamp('first_seen_at', { withTimezone: true }).notNull().defaultNow(),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('idx_ip_access_logs_last_seen').on(t.lastSeenAt)],
);

/* --------------------------------------------------------------------------
   19. audit_logs — Structured Admin & Security Audit Trail (JSONB detail)
   -------------------------------------------------------------------------- */

export const auditLogs = pgTable(
  'audit_logs',
  {
    id: varchar('id', { length: 64 }).primaryKey(),
    actorId: varchar('actor_id', { length: 64 }).references(() => users.id, { onDelete: 'set null' }),
    actorName: varchar('actor_name', { length: 128 }).notNull().default('系统'),
    action: varchar('action', { length: 64 }).notNull(),
    targetType: varchar('target_type', { length: 64 }).notNull(),
    targetId: varchar('target_id', { length: 64 }),
    detail: jsonb('detail').$type<Record<string, unknown> | string>().notNull().default({}),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('idx_audit_logs_created_at').on(t.createdAt),
    index('idx_audit_logs_target').on(t.targetType, t.targetId),
  ],
);

/* --------------------------------------------------------------------------
   20. media_assets — R2 Direct-Upload Lifecycle & SHA-256 Moderation Dedup
   -------------------------------------------------------------------------- */

export const mediaAssets = pgTable(
  'media_assets',
  {
    id: varchar('id', { length: 64 }).primaryKey(),
    uploaderId: varchar('uploader_id', { length: 64 })
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    r2Key: varchar('r2_key', { length: 512 }).notNull().unique(),
    sha256: char('sha256', { length: 64 }).notNull(),
    mimeType: varchar('mime_type', { length: 64 }).notNull(),
    mediaKind: varchar('media_kind', { length: 16 }).$type<MediaKind>().notNull().default('image'),
    originalName: varchar('original_name', { length: 255 }),
    sizeBytes: bigint('size_bytes', { mode: 'number' }).notNull(),
    visibility: varchar('visibility', { length: 16 }).$type<MediaVisibility>().notNull().default('public'),
    status: varchar('status', { length: 16 }).$type<MediaAssetStatus>().notNull().default('quarantine'),
    modProvider: varchar('mod_provider', { length: 32 }),
    modDetail: jsonb('mod_detail').$type<Record<string, unknown> | null>(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('idx_media_assets_sha256_status').on(t.sha256, t.status),
    index('idx_media_assets_uploader').on(t.uploaderId, t.createdAt),
    index('idx_media_assets_status_created').on(t.status, t.createdAt),
    check('chk_media_assets_kind', sql`${t.mediaKind} IN ('image', 'audio', 'video', 'file')`),
    check('chk_media_assets_visibility', sql`${t.visibility} IN ('public', 'private')`),
    check('chk_media_assets_status', sql`${t.status} IN ('quarantine', 'approved', 'review', 'blocked')`),
    check('chk_media_assets_size_nonneg', sql`${t.sizeBytes} >= 0`),
  ],
);

/* --------------------------------------------------------------------------
   21. content_reports — Deduplicated Community Reports & Auto-Fold Trigger
   -------------------------------------------------------------------------- */

export const contentReports = pgTable(
  'content_reports',
  {
    id: varchar('id', { length: 64 }).primaryKey(),
    targetType: varchar('target_type', { length: 32 }).$type<ReportTargetType>().notNull(),
    targetId: varchar('target_id', { length: 64 }).notNull(),
    reporterId: varchar('reporter_id', { length: 64 })
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    reasonCode: varchar('reason_code', { length: 64 }).notNull(),
    detail: text('detail').notNull().default(''),
    status: varchar('status', { length: 32 }).$type<ReportStatus>().notNull().default('open'),
    resolvedBy: varchar('resolved_by', { length: 64 }).references(() => users.id, { onDelete: 'set null' }),
    resolvedAt: timestamp('resolved_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('uq_content_reports_target_reporter').on(t.targetType, t.targetId, t.reporterId),
    index('idx_content_reports_target_status').on(t.targetType, t.targetId, t.status),
    index('idx_content_reports_status_created').on(t.status, t.createdAt),
    check('chk_content_reports_target_type', sql`${t.targetType} IN ('post', 'comment', 'chat_message')`),
    check('chk_content_reports_status', sql`${t.status} IN ('open', 'resolved', 'dismissed')`),
  ],
);

/* --------------------------------------------------------------------------
   22. moderation_logs — Four-Layer Moderation Audit & Appeal Traceability
   -------------------------------------------------------------------------- */

export const moderationLogs = pgTable(
  'moderation_logs',
  {
    id: varchar('id', { length: 64 }).primaryKey(),
    targetType: varchar('target_type', { length: 32 }).$type<ModerationTargetType>().notNull(),
    targetId: varchar('target_id', { length: 64 }).notNull(),
    stage: varchar('stage', { length: 32 }).$type<ModerationStage>().notNull(),
    decision: varchar('decision', { length: 32 }).$type<ModerationDecision>().notNull(),
    riskTags: jsonb('risk_tags').$type<string[]>().notNull().default([]),
    rawSnapshot: text('raw_snapshot'),
    detail: jsonb('detail').$type<Record<string, unknown> | null>(),
    operatorId: varchar('operator_id', { length: 64 }).references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('idx_moderation_logs_target').on(t.targetType, t.targetId, t.createdAt),
    index('idx_moderation_logs_created_at').on(t.createdAt),
    check(
      'chk_moderation_logs_stage',
      sql`${t.stage} IN ('local_ac', 'tms', 'ims', 'aliyun_text', 'aliyun_image', 'llm', 'human', 'report_fold')`,
    ),
    check(
      'chk_moderation_logs_decision',
      sql`${t.decision} IN ('pass', 'review', 'block', 'replace', 'fold', 'approve', 'reject')`,
    ),
  ],
);

/* --------------------------------------------------------------------------
   23. direct_messages — 1-to-1 Campus Private Messages (DM)
   -------------------------------------------------------------------------- */

export const directMessages = pgTable(
  'direct_messages',
  {
    id: varchar('id', { length: 64 }).primaryKey(),
    senderId: varchar('sender_id', { length: 64 })
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    recipientId: varchar('recipient_id', { length: 64 })
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    content: text('content').notNull(),
    isRead: boolean('is_read').notNull().default(false),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('idx_dm_pair_created').on(t.senderId, t.recipientId, t.createdAt),
    index('idx_dm_recipient_sender_created').on(t.recipientId, t.senderId, t.createdAt),
    index('idx_dm_recipient_unread').on(t.recipientId, t.isRead, t.createdAt),
  ],
);

/* --------------------------------------------------------------------------
   24. notifications — In-App Bell Notifications (DM / Reply / Like / System)
   -------------------------------------------------------------------------- */

export const notifications = pgTable(
  'notifications',
  {
    id: varchar('id', { length: 64 }).primaryKey(),
    userId: varchar('user_id', { length: 64 })
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    actorId: varchar('actor_id', { length: 64 }).references(() => users.id, { onDelete: 'set null' }),
    type: varchar('type', { length: 32 }).notNull().default('system'),
    title: varchar('title', { length: 200 }).notNull(),
    body: text('body').notNull().default(''),
    link: varchar('link', { length: 255 }),
    isRead: boolean('is_read').notNull().default(false),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('idx_notifications_user_read').on(t.userId, t.isRead, t.createdAt),
    index('idx_notifications_user_created').on(t.userId, t.createdAt),
  ],
);

/* --------------------------------------------------------------------------
   24. invite_codes — User-issued Invite Codes with Per-Level/Role Quotas
   -------------------------------------------------------------------------- */
export const inviteCodes = pgTable(
  'invite_codes',
  {
    id: varchar('id', { length: 64 }).primaryKey(),
    code: varchar('code', { length: 32 }).notNull().unique(),
    creatorId: varchar('creator_id', { length: 64 })
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    maxUses: integer('max_uses').notNull().default(1),
    usedCount: integer('used_count').notNull().default(0),
    note: varchar('note', { length: 64 }),
    isRevoked: boolean('is_revoked').notNull().default(false),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('idx_invite_codes_creator_created').on(t.creatorId, t.createdAt),
    check('chk_invite_codes_max_uses_pos', sql`${t.maxUses} >= 1`),
    check('chk_invite_codes_used_nonneg', sql`${t.usedCount} >= 0`),
    check('chk_invite_codes_used_lte_max', sql`${t.usedCount} <= ${t.maxUses}`),
  ],
);

/* --------------------------------------------------------------------------
   25. custom_titles — 管理员自建称号库（名称 + 颜色）
   -------------------------------------------------------------------------- */

export const customTitles = pgTable(
  'custom_titles',
  {
    id: varchar('id', { length: 64 }).primaryKey(),
    name: varchar('name', { length: 32 }).notNull().unique(),
    color: varchar('color', { length: 16 }).notNull().default('#0052D9'),
    createdBy: varchar('created_by', { length: 64 }).references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('idx_custom_titles_created_at').on(t.createdAt)],
);

/* --------------------------------------------------------------------------
   26. user_custom_titles — 称号授予关系（可批量授予 / 收回）
   -------------------------------------------------------------------------- */

export const userCustomTitles = pgTable(
  'user_custom_titles',
  {
    userId: varchar('user_id', { length: 64 })
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    titleId: varchar('title_id', { length: 64 })
      .notNull()
      .references(() => customTitles.id, { onDelete: 'cascade' }),
    grantedBy: varchar('granted_by', { length: 64 }).references(() => users.id, { onDelete: 'set null' }),
    grantedAt: timestamp('granted_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.titleId] }),
    index('idx_user_custom_titles_title').on(t.titleId),
  ],
);

export type SiteConfigRecord = InferSelectModel<typeof siteConfig>;
export type UserRow = InferSelectModel<typeof users>;
export type NewUserRow = InferInsertModel<typeof users>;
export type SessionRow = InferSelectModel<typeof sessions>;
export type NewSessionRow = InferInsertModel<typeof sessions>;
export type AuthLockoutRow = InferSelectModel<typeof authLockout>;
export type PhoneVerificationCodeRow = InferSelectModel<typeof phoneVerificationCodes>;
export type NewPhoneVerificationCodeRow = InferInsertModel<typeof phoneVerificationCodes>;
export type BlockRow = InferSelectModel<typeof blocks>;
export type NewBlockRow = InferInsertModel<typeof blocks>;
export type BlockMemberRow = InferSelectModel<typeof blockMembers>;
export type PostRow = InferSelectModel<typeof posts>;
export type NewPostRow = InferInsertModel<typeof posts>;
export type VoteRow = InferSelectModel<typeof votes>;
export type VoteRecordRow = InferSelectModel<typeof voteRecords>;
export type PinnedItemRow = InferSelectModel<typeof pinnedItems>;
export type ChatMessageRow = InferSelectModel<typeof chatMessages>;
export type UserCheckinRow = InferSelectModel<typeof userCheckins>;
export type ForbiddenWordRow = InferSelectModel<typeof forbiddenWords>;
export type IpAccessLogRow = InferSelectModel<typeof ipAccessLogs>;
export type AuditLogRow = InferSelectModel<typeof auditLogs>;
export type MediaAssetRow = InferSelectModel<typeof mediaAssets>;
export type NewMediaAssetRow = InferInsertModel<typeof mediaAssets>;
export type ContentReportRow = InferSelectModel<typeof contentReports>;
export type NewContentReportRow = InferInsertModel<typeof contentReports>;
export type ModerationLogRow = InferSelectModel<typeof moderationLogs>;
export type NewModerationLogRow = InferInsertModel<typeof moderationLogs>;
export type InviteCodeRow = InferSelectModel<typeof inviteCodes>;
export type NewInviteCodeRow = InferInsertModel<typeof inviteCodes>;
export type CustomTitleRow = InferSelectModel<typeof customTitles>;
export type NewCustomTitleRow = InferInsertModel<typeof customTitles>;
export type UserCustomTitleRow = InferSelectModel<typeof userCustomTitles>;

/* --------------------------------------------------------------------------
   29-33. 玩具板块：机房极速快传 / 默契考验 / 真心话挑战
   -------------------------------------------------------------------------- */

const bytea = customType<{ data: Buffer; driverData: Buffer | Uint8Array }>({
  dataType() {
    return 'bytea';
  },
  toDriver(value: Buffer): Buffer {
    return value;
  },
  fromDriver(value: Buffer | Uint8Array): Buffer {
    return Buffer.isBuffer(value) ? value : Buffer.from(value);
  },
});

export interface ToyQuizQuestion {
  prompt: string;
  options: string[];
  correctIndex: number;
}

export const toyTransfers = pgTable(
  'toy_transfers',
  {
    id: varchar('id', { length: 64 }).primaryKey(),
    code: varchar('code', { length: 12 }).notNull().unique(),
    creatorId: varchar('creator_id', { length: 64 }).references(() => users.id, { onDelete: 'set null' }),
    textContent: text('text_content'),
    fileName: varchar('file_name', { length: 255 }),
    fileMime: varchar('file_mime', { length: 128 }),
    fileSize: integer('file_size'),
    fileData: bytea('file_data'),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('idx_toy_transfers_expires_at').on(t.expiresAt),
    check('chk_toy_transfers_file_size_nonneg', sql`${t.fileSize} IS NULL OR ${t.fileSize} >= 0`),
  ],
);

export const toyQuizzes = pgTable(
  'toy_quizzes',
  {
    id: varchar('id', { length: 64 }).primaryKey(),
    code: varchar('code', { length: 16 }).notNull().unique(),
    authorId: varchar('author_id', { length: 64 })
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    title: varchar('title', { length: 120 }).notNull(),
    questionsJson: jsonb('questions_json').$type<ToyQuizQuestion[]>().notNull(),
    attemptCount: integer('attempt_count').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('idx_toy_quizzes_author_created').on(t.authorId, t.createdAt),
    index('idx_toy_quizzes_created_at').on(t.createdAt),
    check('chk_toy_quizzes_attempt_count_nonneg', sql`${t.attemptCount} >= 0`),
  ],
);

export const toyQuizAttempts = pgTable(
  'toy_quiz_attempts',
  {
    id: varchar('id', { length: 64 }).primaryKey(),
    quizId: varchar('quiz_id', { length: 64 })
      .notNull()
      .references(() => toyQuizzes.id, { onDelete: 'cascade' }),
    userId: varchar('user_id', { length: 64 }).references(() => users.id, { onDelete: 'set null' }),
    takerName: varchar('taker_name', { length: 64 }).notNull(),
    answersJson: jsonb('answers_json').$type<number[]>().notNull(),
    correctCount: integer('correct_count').notNull(),
    score: integer('score').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('idx_toy_quiz_attempts_quiz_score').on(t.quizId, t.score, t.createdAt),
    index('idx_toy_quiz_attempts_score').on(t.score, t.createdAt),
    check('chk_toy_quiz_attempts_counts_nonneg', sql`${t.correctCount} >= 0 AND ${t.score} >= 0`),
  ],
);

export const toyTrees = pgTable('toy_trees', {
  code: varchar('code', { length: 32 }).primaryKey(),
  ownerId: varchar('owner_id', { length: 64 }).notNull().references(() => users.id, { onDelete: 'cascade' }),
  year: integer('year').notNull(),
  decor: jsonb('decor').$type<{ color: string; topper: string; snow: boolean; lights: boolean }>(),
}, t => [uniqueIndex('toy_tree_owner_year').on(t.ownerId, t.year)]);

export const toyWishes = pgTable('toy_wishes', {
  id: varchar('id', { length: 64 }).primaryKey(),
  code: varchar('code', { length: 32 }).notNull().references(() => toyTrees.code, { onDelete: 'cascade' }),
  senderId: varchar('sender_id', { length: 64 }).references(() => users.id, { onDelete: 'cascade' }),
  guestKey: varchar('guest_key', { length: 64 }),
  nickname: varchar('nickname', { length: 24 }),
  avatar: text('avatar'),
  icon: smallint('icon').notNull(),
  body: text('body').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, t => [uniqueIndex('toy_wish_sender').on(t.code, t.senderId), uniqueIndex('toy_wish_guest').on(t.code, t.guestKey)]);

export const toyChallenges = pgTable(
  'toy_challenges',
  {
    id: varchar('id', { length: 64 }).primaryKey(),
    code: varchar('code', { length: 16 }).notNull().unique(),
    authorId: varchar('author_id', { length: 64 })
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    theme: varchar('theme', { length: 120 }).notNull(),
    description: text('description').notNull().default(''),
    questionCount: integer('question_count').notNull().default(0),
    answeredCount: integer('answered_count').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('idx_toy_challenges_author_created').on(t.authorId, t.createdAt),
    index('idx_toy_challenges_created_at').on(t.createdAt),
    check('chk_toy_challenges_counts_nonneg', sql`${t.questionCount} >= 0 AND ${t.answeredCount} >= 0`),
  ],
);

export const toyChallengeQuestions = pgTable(
  'toy_challenge_questions',
  {
    id: varchar('id', { length: 64 }).primaryKey(),
    challengeId: varchar('challenge_id', { length: 64 })
      .notNull()
      .references(() => toyChallenges.id, { onDelete: 'cascade' }),
    content: text('content').notNull(),
    answer: text('answer'),
    answeredAt: timestamp('answered_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('idx_toy_challenge_questions_challenge_created').on(t.challengeId, t.createdAt)],
);

export type ToyTransferRow = InferSelectModel<typeof toyTransfers>;
export type ToyQuizRow = InferSelectModel<typeof toyQuizzes>;
export type ToyQuizAttemptRow = InferSelectModel<typeof toyQuizAttempts>;
export type ToyChallengeRow = InferSelectModel<typeof toyChallenges>;
export type ToyChallengeQuestionRow = InferSelectModel<typeof toyChallengeQuestions>;

/* --------------------------------------------------------------------------
   34-35. 游戏板块：Level Devil 排行榜与双人在线对战记录
   -------------------------------------------------------------------------- */

export const gameLevelDevilStats = pgTable(
  'game_level_devil_stats',
  {
    userId: varchar('user_id', { length: 64 })
      .primaryKey()
      .references(() => users.id, { onDelete: 'cascade' }),
    completedCount: integer('completed_count').notNull().default(0),
    keysCount: integer('keys_count').notNull().default(0),
    totalDeaths: integer('total_deaths').notNull().default(0),
    playSeconds: integer('play_seconds').notNull().default(0),
    completedLevelsJson: jsonb('completed_levels_json').$type<number[]>().notNull().default(sql`'[]'::jsonb`),
    collectedKeysJson: jsonb('collected_keys_json').$type<string[]>().notNull().default(sql`'[]'::jsonb`),
    versusWins: integer('versus_wins').notNull().default(0),
    versusLosses: integer('versus_losses').notNull().default(0),
    versusRating: integer('versus_rating').notNull().default(1000),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('idx_game_ld_stats_campaign').on(t.completedCount, t.keysCount, t.totalDeaths, t.playSeconds, t.updatedAt),
    index('idx_game_ld_stats_versus').on(t.versusRating, t.versusWins, t.versusLosses, t.updatedAt),
    check(
      'chk_game_ld_stats_nonneg',
      sql`${t.completedCount} >= 0 AND ${t.keysCount} >= 0 AND ${t.totalDeaths} >= 0 AND ${t.playSeconds} >= 0 AND ${t.versusWins} >= 0 AND ${t.versusLosses} >= 0`,
    ),
  ],
);

export const gameLevelDevilMatches = pgTable(
  'game_level_devil_matches',
  {
    id: varchar('id', { length: 64 }).primaryKey(),
    p1UserId: varchar('p1_user_id', { length: 64 })
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    p2UserId: varchar('p2_user_id', { length: 64 })
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    p1Score: integer('p1_score').notNull().default(0),
    p2Score: integer('p2_score').notNull().default(0),
    winnerUserId: varchar('winner_user_id', { length: 64 }).references(() => users.id, { onDelete: 'set null' }),
    finishReason: varchar('finish_reason', { length: 24 }).notNull().default('score'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('idx_game_ld_matches_created_at').on(t.createdAt),
    check('chk_game_ld_matches_scores_nonneg', sql`${t.p1Score} >= 0 AND ${t.p2Score} >= 0`),
  ],
);

export type GameLevelDevilStatsRow = InferSelectModel<typeof gameLevelDevilStats>;
export type GameLevelDevilMatchRow = InferSelectModel<typeof gameLevelDevilMatches>;

/* --------------------------------------------------------------------------
   36-42. Blog IA, Revisions, Custom Pages, OAuth2, SMTP Mail & Runtime Extensions
   -------------------------------------------------------------------------- */

export const tags = pgTable(
  'tags',
  {
    id: varchar('id', { length: 64 }).primaryKey(),
    slug: varchar('slug', { length: 64 }).notNull().unique(),
    name: varchar('name', { length: 64 }).notNull(),
    description: varchar('description', { length: 240 }).notNull().default(''),
    color: varchar('color', { length: 16 }).notNull().default('#376bb3'),
    postCount: integer('post_count').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('idx_tags_lower_name').on(sql`LOWER(${t.name})`),
    index('idx_tags_post_count').on(t.postCount, t.createdAt),
    check('chk_tags_post_count_nonneg', sql`${t.postCount} >= 0`),
  ],
);

export const postTags = pgTable(
  'post_tags',
  {
    postId: varchar('post_id', { length: 64 })
      .notNull()
      .references(() => posts.id, { onDelete: 'cascade' }),
    tagId: varchar('tag_id', { length: 64 })
      .notNull()
      .references(() => tags.id, { onDelete: 'cascade' }),
  },
  (t) => [
    primaryKey({ columns: [t.postId, t.tagId] }),
    index('idx_post_tags_tag_id').on(t.tagId),
  ],
);

export const postRevisions = pgTable(
  'post_revisions',
  {
    id: varchar('id', { length: 64 }).primaryKey(),
    postId: varchar('post_id', { length: 64 })
      .notNull()
      .references(() => posts.id, { onDelete: 'cascade' }),
    editorId: varchar('editor_id', { length: 64 }).references(() => users.id, { onDelete: 'set null' }),
    version: integer('version').notNull(),
    title: varchar('title', { length: 255 }).notNull().default(''),
    content: text('content').notNull(),
    summary: varchar('summary', { length: 240 }).notNull().default(''),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('uq_post_revisions_post_version').on(t.postId, t.version),
    index('idx_post_revisions_post_created').on(t.postId, t.version, t.createdAt),
    check('chk_post_revisions_version_pos', sql`${t.version} >= 1`),
  ],
);

export const customPages = pgTable(
  'custom_pages',
  {
    id: varchar('id', { length: 64 }).primaryKey(),
    slug: varchar('slug', { length: 64 }).notNull().unique(),
    title: varchar('title', { length: 120 }).notNull(),
    content: text('content').notNull(),
    summary: varchar('summary', { length: 240 }).notNull().default(''),
    isPublished: boolean('is_published').notNull().default(true),
    showInNav: boolean('show_in_nav').notNull().default(true),
    sortOrder: integer('sort_order').notNull().default(100),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('idx_custom_pages_nav').on(t.isPublished, t.showInNav, t.sortOrder, t.createdAt)],
);

export const userOauthAccounts = pgTable(
  'user_oauth_accounts',
  {
    id: varchar('id', { length: 64 }).primaryKey(),
    userId: varchar('user_id', { length: 64 })
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    provider: varchar('provider', { length: 32 }).notNull(),
    providerUserId: varchar('provider_user_id', { length: 128 }).notNull(),
    providerUsername: varchar('provider_username', { length: 128 }),
    providerEmail: varchar('provider_email', { length: 255 }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('uq_oauth_provider_uid').on(t.provider, t.providerUserId),
    index('idx_oauth_accounts_user_id').on(t.userId),
  ],
);

export const emailVerificationCodes = pgTable(
  'email_verification_codes',
  {
    email: varchar('email', { length: 255 }).primaryKey(),
    purpose: varchar('purpose', { length: 32 }).notNull().default('register'),
    codeHash: char('code_hash', { length: 64 }).notNull(),
    attempts: integer('attempts').notNull().default(0),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    consumedAt: timestamp('consumed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('idx_email_verification_expires_at').on(t.expiresAt),
    check('chk_email_verification_attempts_nonneg', sql`${t.attempts} >= 0`),
  ],
);

export const emailSubscriptions = pgTable(
  'email_subscriptions',
  {
    id: varchar('id', { length: 64 }).primaryKey(),
    email: varchar('email', { length: 255 }).notNull().unique(),
    userId: varchar('user_id', { length: 64 }).references(() => users.id, { onDelete: 'set null' }),
    status: varchar('status', { length: 24 }).notNull().default('active'),
    unsubscribeToken: char('unsubscribe_token', { length: 64 }).notNull().unique(),
    confirmToken: char('confirm_token', { length: 64 }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('idx_email_subscriptions_status').on(t.status, t.createdAt),
    check('chk_email_subscriptions_status', sql`${t.status} IN ('pending', 'active', 'unsubscribed')`),
  ],
);

export const runtimeExtensions = pgTable(
  'runtime_extensions',
  {
    id: varchar('id', { length: 64 }).primaryKey(),
    name: varchar('name', { length: 80 }).notNull(),
    kind: varchar('kind', { length: 32 }).$type<'webhook' | 'widget'>().notNull(),
    enabled: boolean('enabled').notNull().default(true),
    configJson: jsonb('config_json').$type<Record<string, unknown>>().notNull().default({}),
    lastStatus: varchar('last_status', { length: 32 }),
    lastError: text('last_error'),
    lastTriggeredAt: timestamp('last_triggered_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('idx_runtime_extensions_kind_enabled').on(t.kind, t.enabled, t.createdAt),
    check('chk_runtime_extensions_kind', sql`${t.kind} IN ('webhook', 'widget')`),
  ],
);

export const publicationOutbox = pgTable('publication_outbox', {
  id: varchar('id', { length: 64 }).primaryKey().references(() => posts.id, { onDelete: 'cascade' }),
  expAwarded: boolean('exp_awarded').notNull().default(false),
  attempts: integer('attempts').notNull().default(0),
  availableAt: timestamp('available_at', { withTimezone: true }).notNull().defaultNow(),
  completedAt: timestamp('completed_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  progress: jsonb('progress').$type<Record<string, unknown>>().notNull().default({}),
}, t => [
  index('idx_publication_outbox_due').on(t.availableAt).where(sql`${t.completedAt} IS NULL`),
]);

export type TagRow = InferSelectModel<typeof tags>;
export type PostRevisionRow = InferSelectModel<typeof postRevisions>;
export type CustomPageRow = InferSelectModel<typeof customPages>;
export type UserOauthAccountRow = InferSelectModel<typeof userOauthAccounts>;
export type EmailSubscriptionRow = InferSelectModel<typeof emailSubscriptions>;
export type RuntimeExtensionRow = InferSelectModel<typeof runtimeExtensions>;

/* --------------------------------------------------------------------------
   Schema Registry & Inferred Row Types
   -------------------------------------------------------------------------- */

export const schema = {
  publicationOutbox,
  siteConfig,
  users,
  sessions,
  authLockout,
  phoneVerificationCodes,
  blocks,
  blockMembers,
  posts,
  postVisibilityAllow,
  postLikes,
  bookmarks,
  follows,
  votes,
  voteRecords,
  pinnedItems,
  chatMessages,
  userCheckins,
  forbiddenWords,
  ipAccessLogs,
  auditLogs,
  mediaAssets,
  contentReports,
  moderationLogs,
  directMessages,
  notifications,
  inviteCodes,
  customTitles,
  userCustomTitles,
  toyTransfers,
  toyQuizzes,
  toyQuizAttempts,
  toyTrees,
  toyWishes,
  toyChallenges,
  toyChallengeQuestions,
  gameLevelDevilStats,
  gameLevelDevilMatches,
  tags,
  postTags,
  postRevisions,
  customPages,
  userOauthAccounts,
  emailVerificationCodes,
  emailSubscriptions,
  runtimeExtensions,
};

export type Schema = typeof schema;
