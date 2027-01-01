/* ==========================================================================
   DB Queries · Pinned Items, Visibility & Post Serialization (Drizzle + PG)
   - Post pinning truth: `posts.is_pinned = TRUE`
   - Vote / auxiliary pinning: unexpired rows in `pinned_items`
   ========================================================================== */

import { and, desc, eq, gt, inArray, isNull, ne, or, sql } from 'drizzle-orm';
import { isEffectivelyBanned } from '@shared/ban';
import { resolveUserTitles, type CustomTitleBadge } from '@shared/levels';
import { BLOCK_PERM, PERM, canManageAllBlocks, hasBlockPerm, hasPerm, type PermInput } from '@shared/permissions';
import type { DbExecutor } from '../client.js';
import { publicationTime } from './public-post.js';
import { loadCustomTitlesForUsers } from './custom-titles.js';
import { isNotEffectivelyBannedOrNullSql } from '../../routes/ban-filter.js';
import {
  blockMembers,
  blocks,
  pinnedItems,
  postLikes,
  postTags,
  postVisibilityAllow,
  posts,
  tags,
  users,
  votes,
  type PostCustomSeo,
  type PostPollJson,
  type PostStatus,
  type PostVisibility,
} from '../schema.js';

const IN_CHUNK = 80;
export const MAX_PINNED_ITEMS = 30;

export interface AuthUserContext {
  id: string;
  permissions: PermInput;
  role?: string | null;
}

export interface PostVisibilityRow {
  id: string;
  authorId: string;
  blockId: string | null;
  visibility: PostVisibility | string;
  status: PostStatus | string;
  isDeleted: boolean;
  isArchived: boolean;
  blockIsPrivate: boolean | null;
}

export interface FeedPostQueryRow extends PostVisibilityRow {
  parentId: string | null;
  title: string;
  slug?: string | null;
  seriesName?: string | null;
  scheduledAt?: Date | null;
  publishedAt?: Date | null;
  tocEnabled?: boolean | null;
  customSeo?: PostCustomSeo | null;
  content: string;
  mediaIds: string[] | null;
  pollJson: PostPollJson | null;
  isAnonymous: boolean;
  isPinned: boolean;
  reviewReason: string | null;
  likeCount: number;
  commentCount: number;
  viewCount?: number | null;
  reportCount: number;
  createdAt: Date;
  updatedAt: Date;
  authorName: string | null;
  authorColor: string | null;
  authorAvatarUrl?: string | null;
  authorBadge: string | null;
  authorLevel: number | null;
  authorRole: string | null;
  authorSpecialTitle: string | null;
  authorIsVerified?: boolean | null;
  authorIsBanned: boolean | null;
  authorBannedUntil?: Date | string | null;
  blockName: string | null;
  blockSlug: string | null;
}

export interface SerializedAuthor {
  id: string | null;
  name: string;
  nameColor: string | null;
  avatarUrl: string | null;
  badge: string | null;
  level: number | null;
  levelTitle: string | null;
  specialTitle: string | null;
  titles: string[];
  /** 管理员授予的自定义称号（名称 + 颜色） */
  customTitles: CustomTitleBadge[];
  isVerified: boolean;
  isAnonymous: boolean;
  /** 仅站长可见：匿名帖真实作者昵称（其他角色恒为 null） */
  realName?: string | null;
}

export interface SerializedPostTag {
  id: string;
  slug: string;
  name: string;
  color: string;
}

export interface SerializedPostItem {
  type: 'post';
  targetType: 'post';
  targetId: string;
  id: string;
  slug: string | null;
  seriesName: string | null;
  tags: SerializedPostTag[];
  tocEnabled: boolean;
  customSeo: PostCustomSeo | null;
  scheduledAt: string | null;
  publishedAt: string | null;
  title: string;
  content: string;
  contentTruncated?: boolean;
  mediaIds: string[];
  media: unknown[];
  poll: PostPollJson | null;
  block: { id: string; name: string; slug: string } | null;
  author: SerializedAuthor;
  authorRole: string | null;
  visibility: PostVisibility | string;
  isPinned: boolean;
  isArchived: boolean;
  status: PostStatus | string;
  reviewReason: string | null;
  likeCount: number;
  commentCount: number;
  viewCount: number;
  reportCount: number;
  liked: boolean;
  bookmarked: boolean;
  hasVoted: boolean;
  votedIndex: number | null;
  score?: number;
  createdAt: string;
  updatedAt: string;
}

export interface SerializedPinnedVoteItem {
  type: 'vote';
  targetType: 'vote';
  targetId: string;
  id: string;
  title: string;
  options: string[];
  expiresAt: string | null;
  isPinned: true;
  createdAt: string;
}

export type PinnedFeedItem = SerializedPostItem | SerializedPinnedVoteItem;

export interface VisibilityContext {
  allowPostIds: Set<string>;
  memberBlockIds: Set<string>;
}

export interface SerializePostUserState {
  liked?: boolean;
  bookmarked?: boolean;
  media?: unknown[];
  tags?: SerializedPostTag[];
  /** 用户在该帖投票中选中的选项下标；未投票为 null / undefined */
  votedIndex?: number | null;
}

export interface SerializePostOptions {
  excerptLimit?: number;
  pollsEnabled?: boolean;
  includeReviewReason?: boolean;
  /** 按 authorId 预加载好的自定义称号映射 */
  customTitleMap?: ReadonlyMap<string, CustomTitleBadge[]>;
  /** 站长（super_admin）为 true 时，在匿名作者上附带真实昵称 */
  revealAnonymousAuthor?: boolean;
  /** 可选时钟，用于统一定时封禁过期与置顶有效期判断 */
  now?: Date;
}

export function chunkIds(ids: readonly string[], size: number = IN_CHUNK): string[][] {
  const unique = [...new Set(ids.filter(Boolean))];
  const chunks: string[][] = [];
  for (let i = 0; i < unique.length; i += size) {
    chunks.push(unique.slice(i, i + size));
  }
  return chunks;
}

export async function loadViewableBlockIds(db: DbExecutor, userId: string | null | undefined): Promise<Set<string>> {
  const set = new Set<string>();
  if (!userId) return set;

  const rows = await db
    .select({
      blockId: blockMembers.blockId,
      permissions: blockMembers.permissions,
    })
    .from(blockMembers)
    .where(eq(blockMembers.userId, userId));

  for (const r of rows) {
    if (hasBlockPerm(r.permissions, BLOCK_PERM.VIEW)) {
      set.add(r.blockId);
    }
  }
  return set;
}

export async function canUserViewPrivateBlock(
  db: DbExecutor,
  blockId: string | null | undefined,
  userId: string | null | undefined,
): Promise<boolean> {
  if (!blockId || !userId) return false;
  const rows = await db
    .select({ permissions: blockMembers.permissions })
    .from(blockMembers)
    .where(and(eq(blockMembers.blockId, blockId), eq(blockMembers.userId, userId)))
    .limit(1);

  const mem = rows[0];
  return Boolean(mem && hasBlockPerm(mem.permissions, BLOCK_PERM.VIEW));
}

export function formatPostAuthor(
  row: {
    isAnonymous: boolean;
    authorId: string;
    authorName?: string | null;
    authorColor?: string | null;
    authorAvatarUrl?: string | null;
    authorBadge?: string | null;
    authorLevel?: number | null;
    authorRole?: string | null;
    authorSpecialTitle?: string | null;
    authorIsVerified?: boolean | null;
    authorIsBanned?: boolean | null;
    authorBannedUntil?: Date | string | null;
  },
  customTitles: readonly CustomTitleBadge[] = [],
  revealAnonymous = false,
): SerializedAuthor {
  if (row.isAnonymous) {
    return {
      id: null,
      name: '匿名用户',
      nameColor: null,
      avatarUrl: null,
      badge: null,
      level: null,
      levelTitle: null,
      specialTitle: null,
      titles: [],
      customTitles: [],
      isVerified: false,
      isAnonymous: true,
      realName: revealAnonymous ? (row.authorName || null) : null,
    };
  }
  const effectiveBanned =
    row.authorBannedUntil !== undefined
      ? isEffectivelyBanned(Boolean(row.authorIsBanned), row.authorBannedUntil)
      : Boolean(row.authorIsBanned);
  const titleInfo = resolveUserTitles({
    level: row.authorLevel ?? 1,
    role: row.authorRole ?? 'user',
    isBanned: effectiveBanned,
    specialTitle: row.authorSpecialTitle ?? null,
    badge: row.authorBadge ?? null,
  });
  return {
    id: row.authorId,
    name: row.authorName || '用户',
    nameColor: row.authorColor || '#5E5E5E',
    avatarUrl: row.authorAvatarUrl ?? null,
    badge: row.authorBadge || null,
    level: titleInfo.level,
    levelTitle: titleInfo.levelTitle,
    specialTitle: titleInfo.specialTitle,
    titles: titleInfo.titles,
    customTitles: [...customTitles],
    isVerified: Boolean(row.authorIsVerified),
    isAnonymous: false,
  };
}

export async function preloadVisibilityContext(
  db: DbExecutor,
  postRows: readonly PostVisibilityRow[],
  user: AuthUserContext | null | undefined,
  preloadedMemberBlocks: ReadonlySet<string> | null = null,
): Promise<VisibilityContext> {
  const ctx: VisibilityContext = {
    allowPostIds: new Set<string>(),
    memberBlockIds: preloadedMemberBlocks ? new Set<string>(preloadedMemberBlocks) : new Set<string>(),
  };
  if (!user || !postRows.length) return ctx;

  const selectedIds = postRows
    .filter((r) => r.visibility === 'selected' && r.authorId !== user.id)
    .map((r) => r.id);

  const needPrivateBlock =
    !preloadedMemberBlocks &&
    !canManageAllBlocks(user.permissions, user.role) &&
    postRows.some((r) => Boolean(r.blockIsPrivate) && Boolean(r.blockId));

  const tasks: Promise<void>[] = [];

  if (selectedIds.length) {
    tasks.push(
      (async () => {
        for (const chunk of chunkIds(selectedIds)) {
          const rows = await db
            .select({ postId: postVisibilityAllow.postId })
            .from(postVisibilityAllow)
            .where(and(eq(postVisibilityAllow.userId, user.id), inArray(postVisibilityAllow.postId, chunk)));
          for (const r of rows) {
            ctx.allowPostIds.add(r.postId);
          }
        }
      })(),
    );
  }

  if (needPrivateBlock) {
    tasks.push(
      loadViewableBlockIds(db, user.id).then((set) => {
        for (const id of set) ctx.memberBlockIds.add(id);
      }),
    );
  }

  if (tasks.length) {
    await Promise.all(tasks);
  }
  return ctx;
}

export async function canUserSeePost(
  db: DbExecutor,
  postRow: PostVisibilityRow | null | undefined,
  user: AuthUserContext | null | undefined,
  ctx: VisibilityContext | null = null,
): Promise<boolean> {
  if (!postRow || postRow.isDeleted || postRow.isArchived) return false;

  if (postRow.status !== 'published') {
    if (!user) return false;
    if (user.id !== postRow.authorId && !hasPerm(user.permissions, PERM.MODERATE_POST)) {
      return false;
    }
  }

  if (postRow.visibility === 'private') {
    return Boolean(user && user.id === postRow.authorId);
  }

  if (postRow.visibility === 'selected') {
    if (!user) return false;
    if (user.id !== postRow.authorId) {
      if (ctx) {
        if (!ctx.allowPostIds.has(postRow.id)) return false;
      } else {
        const allow = await db
          .select({ postId: postVisibilityAllow.postId })
          .from(postVisibilityAllow)
          .where(and(eq(postVisibilityAllow.postId, postRow.id), eq(postVisibilityAllow.userId, user.id)))
          .limit(1);
        if (!allow.length) return false;
      }
    }
  }

  if (postRow.blockIsPrivate) {
    if (!user) return false;
    if (!canManageAllBlocks(user.permissions, user.role)) {
      if (!postRow.blockId) return false;
      if (ctx) {
        if (!ctx.memberBlockIds.has(postRow.blockId)) return false;
      } else {
        const canView = await canUserViewPrivateBlock(db, postRow.blockId, user.id);
        if (!canView) return false;
      }
    }
  }

  return true;
}

function toIsoString(val: Date | string | null | undefined): string {
  if (val instanceof Date) return val.toISOString();
  return val ? String(val) : new Date(0).toISOString();
}

export function serializePostItem(
  row: FeedPostQueryRow,
  userState: SerializePostUserState = {},
  opts: SerializePostOptions = {},
): SerializedPostItem {
  const rawContent = String(row.content ?? '');
  const limit = Number(opts.excerptLimit ?? 0);
  const contentTruncated = limit > 0 && rawContent.length > limit;
  const content = contentTruncated ? `${rawContent.slice(0, limit)}…` : rawContent;
  const mediaIds = Array.isArray(row.mediaIds) ? row.mediaIds.filter((id): id is string => typeof id === 'string') : [];

  return {
    type: 'post',
    targetType: 'post',
    targetId: row.id,
    id: row.id,
    slug: row.slug ?? null,
    seriesName: row.seriesName ?? null,
    tags: Array.isArray(userState.tags) ? userState.tags : [],
    tocEnabled: row.tocEnabled !== false,
    customSeo: row.customSeo ?? null,
    scheduledAt: row.scheduledAt ? toIsoString(row.scheduledAt) : null,
    publishedAt: row.publishedAt ? toIsoString(row.publishedAt) : null,
    title: row.title || '',
    content,
    ...(contentTruncated ? { contentTruncated: true } : {}),
    mediaIds,
    media: Array.isArray(userState.media) ? userState.media : [],
    poll: opts.pollsEnabled !== false ? row.pollJson ?? null : null,
    block: row.blockId
      ? { id: row.blockId, name: row.blockName || '未分类', slug: row.blockSlug || '' }
      : null,
    author: formatPostAuthor(row, opts.customTitleMap?.get(row.authorId) ?? [], opts.revealAnonymousAuthor === true),
    authorRole: row.isAnonymous && !opts.revealAnonymousAuthor ? null : (row.authorRole ?? null),
    visibility: row.visibility,
    isPinned: Boolean(row.isPinned),
    isArchived: Boolean(row.isArchived),
    status: row.status,
    reviewReason: opts.includeReviewReason && row.status !== 'published' ? (row.reviewReason ?? null) : null,
    likeCount: Number(row.likeCount ?? 0),
    commentCount: Number(row.commentCount ?? 0),
    viewCount: Number(row.viewCount ?? 0),
    reportCount: Number(row.reportCount ?? 0),
    liked: Boolean(userState.liked),
    bookmarked: Boolean(userState.bookmarked),
    hasVoted: opts.pollsEnabled !== false && userState.votedIndex != null,
    votedIndex: opts.pollsEnabled !== false ? userState.votedIndex ?? null : null,
    createdAt: toIsoString(row.createdAt),
    updatedAt: toIsoString(row.updatedAt),
  };
}

/**
 * 批量预加载当前用户在若干帖子投票中的选项下标。
 * 仅查询带 `pollJson` 的帖子；未投票的帖子不会出现在返回 Map 中。
 */
export async function preloadUserPollVotes(
  db: DbExecutor,
  rowsList: readonly { id: string; pollJson: PostPollJson | null }[],
  userId: string | null | undefined,
): Promise<Map<string, number>> {
  const votedMap = new Map<string, number>();
  if (!userId) return votedMap;

  const pollPostIds = rowsList.filter((r) => Boolean(r.pollJson)).map((r) => r.id);
  if (pollPostIds.length === 0) return votedMap;

  for (let i = 0; i < pollPostIds.length; i += IN_CHUNK) {
    const chunk = pollPostIds.slice(i, i + IN_CHUNK);
    const rows = await db
      .select({ targetId: postLikes.targetId, optionIndex: postLikes.optionIndex })
      .from(postLikes)
      .where(
        and(
          eq(postLikes.userId, userId),
          eq(postLikes.targetType, 'poll'),
          inArray(postLikes.targetId, chunk),
        ),
      );
    for (const r of rows) {
      votedMap.set(r.targetId, Number(r.optionIndex ?? 0));
    }
  }

  return votedMap;
}

async function loadTagsForPinnedPosts(
  db: DbExecutor,
  postIds: readonly string[],
): Promise<Map<string, SerializedPostTag[]>> {
  const map = new Map<string, SerializedPostTag[]>();
  if (postIds.length === 0) return map;
  for (const chunk of chunkIds(postIds)) {
    const rows = await db
      .select({
        postId: postTags.postId,
        id: tags.id,
        slug: tags.slug,
        name: tags.name,
        color: tags.color,
      })
      .from(postTags)
      .innerJoin(tags, eq(tags.id, postTags.tagId))
      .where(inArray(postTags.postId, chunk));
    for (const r of rows) {
      const list = map.get(r.postId) ?? [];
      list.push({ id: r.id, slug: r.slug, name: r.name, color: r.color });
      map.set(r.postId, list);
    }
  }
  return map;
}

/**
 * Lists active pinned items for the home feed first page (merged `posts.is_pinned`
 * and unexpired `pinned_items`, filtered by post/block visibility and excluding banned authors).
 */
export async function listActivePinned(
  db: DbExecutor,
  user: AuthUserContext | null | undefined,
  preloadedMemberBlocks: ReadonlySet<string> | null = null,
  opts: SerializePostOptions = {},
): Promise<PinnedFeedItem[]> {
  const now = opts.now ?? new Date();
  const nowMs = now.getTime();
  const seen = new Set<string>();
  const postOut: SerializedPostItem[] = [];
  const voteOut: SerializedPinnedVoteItem[] = [];

  const [postRows, extraList] = await Promise.all([
    db
      .select({
        id: posts.id,
        authorId: posts.authorId,
        blockId: posts.blockId,
        parentId: posts.parentId,
        title: posts.title,
        slug: posts.slug,
        seriesName: posts.seriesName,
        tocEnabled: posts.tocEnabled,
        customSeo: posts.customSeo,
        scheduledAt: posts.scheduledAt,
        content: sql<string>`SUBSTRING(${posts.content} FROM 1 FOR 601)`,
        mediaIds: posts.mediaIds,
        pollJson: posts.pollJson,
        isAnonymous: posts.isAnonymous,
        visibility: posts.visibility,
        isPinned: posts.isPinned,
        status: posts.status,
        reviewReason: posts.reviewReason,
        likeCount: posts.likeCount,
        commentCount: posts.commentCount,
        viewCount: posts.viewCount,
        reportCount: posts.reportCount,
        isDeleted: posts.isDeleted,
        isArchived: posts.isArchived,
        publishedAt: posts.publishedAt,
        createdAt: posts.createdAt,
        updatedAt: posts.updatedAt,
        authorName: users.name,
        authorColor: users.nameColor,
        authorAvatarUrl: users.avatarUrl,
        authorBadge: users.badge,
        authorLevel: users.level,
        authorRole: users.role,
        authorSpecialTitle: users.specialTitle,
        authorIsVerified: users.isVerified,
        authorIsBanned: users.isBanned,
        authorBannedUntil: users.bannedUntil,
        blockName: blocks.name,
        blockSlug: blocks.slug,
        blockIsPrivate: blocks.isPrivate,
      })
      .from(posts)
      .leftJoin(users, eq(users.id, posts.authorId))
      .leftJoin(blocks, eq(blocks.id, posts.blockId))
      .where(
        and(
          eq(posts.isPinned, true),
          isNull(posts.parentId),
          eq(posts.isDeleted, false),
          eq(posts.isArchived, false),
          eq(posts.status, 'published'),
          ne(posts.visibility, 'private'),
          isNotEffectivelyBannedOrNullSql(now),
        ),
      )
      .orderBy(desc(publicationTime))
      .limit(100),
    opts.pollsEnabled === false ? [] : db
      .select()
      .from(pinnedItems)
      .where(or(isNull(pinnedItems.expiresAt), gt(pinnedItems.expiresAt, now)))
      .orderBy(desc(pinnedItems.createdAt))
      .limit(100),
  ]);

  const visCtx = await preloadVisibilityContext(db, postRows, user, preloadedMemberBlocks);

  const effectiveOpts: SerializePostOptions = {
    ...opts,
    excerptLimit: opts.excerptLimit ?? 600,
  };

  const [votedMap, customTitleMap, tagsMap] = await Promise.all([
    opts.pollsEnabled === false
      ? Promise.resolve(new Map<string, number>())
      : preloadUserPollVotes(db, postRows, user?.id),
    effectiveOpts.customTitleMap
      ? Promise.resolve(effectiveOpts.customTitleMap)
      : loadCustomTitlesForUsers(db, postRows.map((r) => r.authorId)),
    loadTagsForPinnedPosts(db, postRows.map((r) => r.id)),
  ]);
  const optsWithTitles: SerializePostOptions = { ...effectiveOpts, customTitleMap };

  for (const row of postRows) {
    if (row.visibility === 'private') continue;
    if (!(await canUserSeePost(db, row, user, visCtx))) continue;
    const key = `post:${row.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const normalizedRow: FeedPostQueryRow = {
      ...row,
      authorIsBanned: isEffectivelyBanned(Boolean(row.authorIsBanned), row.authorBannedUntil, nowMs),
    };
    postOut.push(
      serializePostItem(
        normalizedRow,
        {
          votedIndex: votedMap.get(row.id) ?? null,
          tags: tagsMap.get(row.id) ?? [],
        },
        optsWithTitles,
      ),
    );
    if (postOut.length >= MAX_PINNED_ITEMS) break;
  }

  const voteIds = extraList.filter((i) => i.targetType === 'vote').map((i) => i.targetId);
  const voteMap = new Map<
    string,
    {
      id: string;
      postId: string | null;
      title: string;
      optionsJson: string[];
      expiresAt: Date | null;
      createdAt: Date;
    }
  >();

  if (voteIds.length) {
    for (const chunk of chunkIds(voteIds)) {
      const voteRows = await db
        .select({
          id: votes.id,
          postId: votes.postId,
          title: votes.title,
          optionsJson: votes.optionsJson,
          expiresAt: votes.expiresAt,
          createdAt: votes.createdAt,
        })
        .from(votes)
        .leftJoin(users, eq(users.id, votes.authorId))
        .where(
          and(
            inArray(votes.id, chunk),
            eq(votes.isDeleted, false),
            eq(votes.isArchived, false),
            or(isNull(votes.expiresAt), gt(votes.expiresAt, now)),
            isNotEffectivelyBannedOrNullSql(now),
          ),
        );
      for (const r of voteRows) {
        voteMap.set(r.id, r);
      }
    }
  }

  /* 当置顶投票关联到帖子时，必须校验关联帖子的审核状态、可见性、私有板块权限与作者封禁状态 */
  const linkedPostIds = [...voteMap.values()]
    .map((v) => v.postId)
    .filter((id): id is string => Boolean(id));
  const linkedPostMap = new Map<
    string,
    PostVisibilityRow & { authorIsBanned: boolean | null; authorBannedUntil: Date | null }
  >();
  if (linkedPostIds.length > 0) {
    for (const chunk of chunkIds(linkedPostIds)) {
      const lpRows = await db
        .select({
          id: posts.id,
          authorId: posts.authorId,
          blockId: posts.blockId,
          visibility: posts.visibility,
          status: posts.status,
          isDeleted: posts.isDeleted,
          isArchived: posts.isArchived,
          blockIsPrivate: blocks.isPrivate,
          authorIsBanned: users.isBanned,
          authorBannedUntil: users.bannedUntil,
        })
        .from(posts)
        .leftJoin(users, eq(users.id, posts.authorId))
        .leftJoin(blocks, eq(blocks.id, posts.blockId))
        .where(inArray(posts.id, chunk));
      for (const r of lpRows) {
        linkedPostMap.set(r.id, r);
      }
    }
  }
  const linkedPostVisCtx =
    linkedPostMap.size > 0
      ? await preloadVisibilityContext(db, [...linkedPostMap.values()], user, preloadedMemberBlocks)
      : null;

  const maxVotes = Math.max(0, MAX_PINNED_ITEMS - postOut.length);
  for (const item of extraList) {
    if (voteOut.length >= maxVotes) break;
    const key = `${item.targetType}:${item.targetId}`;
    if (seen.has(key)) continue;

    if (item.targetType === 'vote') {
      const vt = voteMap.get(item.targetId);
      if (!vt) continue;
      if (vt.postId) {
        const linkedPost = linkedPostMap.get(vt.postId);
        if (
          !linkedPost ||
          isEffectivelyBanned(Boolean(linkedPost.authorIsBanned), linkedPost.authorBannedUntil, nowMs) ||
          linkedPost.status !== 'published' ||
          linkedPost.visibility === 'private' ||
          !(await canUserSeePost(db, linkedPost, user, linkedPostVisCtx))
        ) {
          continue;
        }
      }
      seen.add(key);
      voteOut.push({
        type: 'vote',
        targetType: 'vote',
        targetId: vt.id,
        id: vt.id,
        title: vt.title,
        options: Array.isArray(vt.optionsJson) ? vt.optionsJson : [],
        expiresAt: vt.expiresAt ? vt.expiresAt.toISOString() : null,
        isPinned: true,
        createdAt: vt.createdAt.toISOString(),
      });
    }

    if (voteOut.length >= maxVotes) break;
  }

  return [...postOut, ...voteOut];
}
