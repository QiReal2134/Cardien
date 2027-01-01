/* ==========================================================================
   Post Routes · 帖子、评论、置顶、点赞、收藏、投票、搜索（P1-1/P1-3）与用户资料
   全部写路径采用 Drizzle 事务（根治 P1-2 & P1-9）+ 四层审核 + 脱敏拦截提示
   ========================================================================== */

import { Hono } from 'hono';
import { and, asc, desc, eq, inArray, isNotNull, isNull, like, ne, or, sql, type SQL } from 'drizzle-orm';
import {
  ERROR_CODES,
  isValidPostId,
  type PostStatus,
} from '../../shared/constants';
import {
  COMMENT_EXP_REWARD,
  POST_EXP_REWARD,
  computeLevelFromExp,
  computeLevelInfo,
  getShanghaiDateKey,
  getShanghaiYesterdayKey,
  resolveUserTitles,
  type CustomTitleBadge,
} from '../../shared/levels';
import { isEffectivelyBanned } from '../../shared/ban';
import { isPluginEnabled } from '../../shared/plugins';
import {
  BLOCK_PERM,
  PERM,
  computeNameColor,
  hasBlockPerm,
  hasPerm,
  isSiteOwner,
  canPublishRootPost,
  parsePerm,
} from '../../shared/permissions';
import {
  createCommentSchema,
  createPostSchema,
  deletePostSchema,
  getCommentsQuerySchema,
  getPostQuerySchema,
  getUserProfileQuerySchema,
  pinPostSchema,
  searchPostsQuerySchema,
  toggleBookmarkSchema,
  toggleLikeSchema,
  updatePostSchema,
} from '../../shared/schemas/post';
import { isPgUniqueViolation, type DbClient, type DbExecutor } from '../db/client';
import { ilikeEscaped } from '../db/escape';
import { getCachedSiteConfigRow } from '../db/queries/config';
import { loadCustomTitlesForUsers } from '../db/queries/custom-titles';
import { resolveUserIdentifiers } from '../db/queries/user-lookup';
import { bumpUserExp } from '../db/queries/exp';
import {
  canUserSeePost,
  chunkIds,
  formatPostAuthor,
  preloadUserPollVotes,
  preloadVisibilityContext,
  serializePostItem,
  type AuthUserContext,
  type FeedPostQueryRow,
  type SerializedPostItem,
} from '../db/queries/pinned';
import {
  auditLogs,
  blockMembers,
  blocks,
  bookmarks,
  follows,
  mediaAssets,
  moderationLogs,
  notifications,
  pinnedItems,
  postLikes,
  postVisibilityAllow,
  posts,
  publicationOutbox,
  postTags,
  tags,
  users,
} from '../db/schema';
import type { AuthUser } from '../middleware/auth';
import { checkRouteRateLimit } from '../middleware/rate-limit';
import { canAdminCap, canManageAllBlocks } from '../../shared/permissions';
import { sanitizeTextInput } from '../middleware/security';
import { preparePoll } from '../installed';
import { randomId, randomNumericId } from '../services/password';
import { ALLOWED_UPLOAD_MIMES, type AllowedUploadMime, type StorageService } from '../services/storage-r2';
import {
  loadPostTagsMap,
  publishDueScheduledPosts,
  refreshPostTagCounts,
  savePostRevision,
  syncPostTags,
} from '../services/blog-helpers';
import { dispatchRuntimeWebhooks } from '../services/extensions';
import { deliverPublication, recordFirstPublication } from '../services/publication';
import {
  fail,
  hasExecutionCtx,
  hasLiveRootCommentSql,
  hydrateApprovedMediaMap,
  invalidateBlocksCache,
  loadEnabledForbiddenWords,
  ok,
  parseJsonBody,
  parseQuery,
  reclaimOrphanPostMedia,
  resolveAdminUrl,
  resolveOwnSiteHostname,
  scheduleBackground,
  writeAudit,
  type AppContext,
  type AppDeps,
  type AppHonoEnv,
  type HydratedMediaItem,
} from './context';
import { isNotEffectivelyBannedOrNullSql, isNotEffectivelyBannedSql } from './ban-filter';
import { publicPostCondition, publicationTime } from '../db/queries/public-post';

interface NormalizedPollOption {
  index: number;
  label: string;
  text: string;
  votes: number;
  count: number;
}

export interface NormalizedPollData {
  question: string;
  options: NormalizedPollOption[];
  totalVotes: number;
  voteId?: string;
  title?: string;
  expiresAt?: string | null;
  multiple?: boolean;
}

export function normalizePollObject(raw: unknown): NormalizedPollData | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (!Array.isArray(obj.options)) return null;

  const options: NormalizedPollOption[] = obj.options.map((opt, idx) => {
    if (typeof opt === 'string') {
      return { index: idx, label: opt, text: opt, votes: 0, count: 0 };
    }
    const rec = (opt && typeof opt === 'object' ? opt : {}) as Record<string, unknown>;
    const label = String(rec.label ?? rec.text ?? `选项 ${idx + 1}`);
    const votes = Math.max(0, Math.floor(Number(rec.votes ?? rec.count ?? 0) || 0));
    return { index: idx, label, text: label, votes, count: votes };
  });

  const totalVotes = options.reduce((sum, o) => sum + o.votes, 0);
  return {
    question: String(obj.question ?? obj.title ?? ''),
    options,
    totalVotes,
    ...(typeof obj.voteId === 'string' ? { voteId: obj.voteId } : {}),
    ...(typeof obj.title === 'string' ? { title: obj.title } : {}),
    ...(obj.expiresAt !== undefined ? { expiresAt: obj.expiresAt as string | null } : {}),
    ...(typeof obj.multiple === 'boolean' ? { multiple: obj.multiple } : {}),
  };
}

const VIEW_MILESTONES = new Set([10, 50, 100, 500, 1000, 5000, 10000]);

function toFlatPostDto(
  item: SerializedPostItem,
  mediaMap: Map<string, HydratedMediaItem>,
  authorRole?: string | null,
  viewCount?: number | null
) {
  const media = item.mediaIds
    .map((id) => mediaMap.get(id))
    .filter((m): m is HydratedMediaItem => Boolean(m));
  const poll = normalizePollObject(item.poll);

  return {
    ...item,
    viewCount: Number(viewCount ?? 0),
    media,
    poll,
    blockId: item.block?.id ?? null,
    blockSlug: item.block?.slug ?? null,
    blockName: item.block?.name ?? null,
    authorId: item.author.id,
    authorName: item.author.name,
    authorRole: item.author.isAnonymous ? null : (authorRole ?? null),
    authorLevel: item.author.level,
    authorNameColor: item.author.nameColor,
    authorAvatarUrl: item.author.avatarUrl,
    authorSpecialTitle: item.author.specialTitle,
    authorCustomTitles: item.author.customTitles,
    authorIsVerified: item.author.isVerified,
    isAnonymous: item.author.isAnonymous,
    /** 仅站长下发：匿名帖真实作者昵称 */
    authorRealName: item.author.realName ?? null,
  };
}

const POST_SELECT_FIELDS = {
  id: posts.id,
  authorId: posts.authorId,
  blockId: posts.blockId,
  parentId: posts.parentId,
  title: posts.title,
  slug: posts.slug,
  seriesName: posts.seriesName,
  scheduledAt: posts.scheduledAt,
  publishedAt: posts.publishedAt,
  tocEnabled: posts.tocEnabled,
  customSeo: posts.customSeo,
  content: posts.content,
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
};

const POST_EXCERPT_SELECT_FIELDS = {
  ...POST_SELECT_FIELDS,
  content: sql<string>`SUBSTRING(${posts.content} FROM 1 FOR 601)`,
};

function toAuthCtx(user: AuthUser | null | undefined): AuthUserContext | null {
  return user ? { id: user.id, permissions: user.permissions, role: user.role } : null;
}

function buildVisibilityWhereConditions(user: AuthUser | null): SQL[] {
  const conds: SQL[] = [];
  if (!user) {
    conds.push(eq(posts.visibility, 'public'));
    conds.push(or(isNull(blocks.isPrivate), eq(blocks.isPrivate, false))!);
    return conds;
  }

  conds.push(
    or(
      eq(posts.visibility, 'public'),
      eq(posts.authorId, user.id),
      and(
        eq(posts.visibility, 'selected'),
        sql`EXISTS (
          SELECT 1 FROM ${postVisibilityAllow} pva
          WHERE pva.post_id = ${posts.id} AND pva.user_id = ${user.id}
        )`
      )
    )!
  );

  if (!canManageAllBlocks(user.permissions, user.role)) {
    const viewBit = Number(BLOCK_PERM.VIEW);
    conds.push(
      or(
        isNull(blocks.isPrivate),
        eq(blocks.isPrivate, false),
        sql`EXISTS (
          SELECT 1 FROM ${blockMembers} bm
          WHERE bm.block_id = ${blocks.id}
            AND bm.user_id = ${user.id}
            AND (bm.permissions & ${viewBit}) = ${viewBit}
        )`
      )!
    );
  }
  return conds;
}

async function preloadUserPostFlags(
  db: DbExecutor,
  rowsList: readonly FeedPostQueryRow[],
  user: AuthUser | null,
  pollsEnabled: boolean
): Promise<{ likedSet: Set<string>; bmSet: Set<string>; pollVoteMap: Map<string, number> }> {
  const likedSet = new Set<string>();
  const bmSet = new Set<string>();
  const pollVoteMap = new Map<string, number>();
  if (!user || rowsList.length === 0) return { likedSet, bmSet, pollVoteMap };

  const postIds = rowsList.map((r) => r.id);
  await Promise.all([
    (async () => {
      for (const chunk of chunkIds(postIds)) {
        const rows = await db
          .select({ targetId: postLikes.targetId })
          .from(postLikes)
          .where(
            and(
              eq(postLikes.userId, user.id),
              eq(postLikes.targetType, 'post'),
              inArray(postLikes.targetId, chunk)
            )
          );
        for (const r of rows) likedSet.add(r.targetId);
      }
    })(),
    (async () => {
      for (const chunk of chunkIds(postIds)) {
        const rows = await db
          .select({ postId: bookmarks.postId })
          .from(bookmarks)
          .where(and(eq(bookmarks.userId, user.id), inArray(bookmarks.postId, chunk)));
        for (const r of rows) bmSet.add(r.postId);
      }
    })(),
    (async () => {
      if (!pollsEnabled) return;
      const voted = await preloadUserPollVotes(db, rowsList, user.id);
      for (const [postId, optionIndex] of voted) pollVoteMap.set(postId, optionIndex);
    })(),
  ]);

  return { likedSet, bmSet, pollVoteMap };
}

async function serializeVisiblePosts(
  db: DbExecutor,
  storage: StorageService,
  rowsList: readonly FeedPostQueryRow[],
  user: AuthUser | null,
  pollsEnabled: boolean
) {
  const authCtx = toAuthCtx(user);
  const allMediaIds = rowsList.flatMap((r) => (Array.isArray(r.mediaIds) ? r.mediaIds : []));
  const [{ likedSet, bmSet, pollVoteMap }, visCtx, mediaMap, customTitleMap, postTagsMap] = await Promise.all([
    preloadUserPostFlags(db, rowsList, user, pollsEnabled),
    preloadVisibilityContext(db, rowsList, authCtx),
    hydrateApprovedMediaMap(db, storage, allMediaIds),
    loadCustomTitlesForUsers(db, rowsList.map((r) => r.authorId)),
    loadPostTagsMap(db, rowsList.map((r) => r.id)),
  ]);

  const includeReviewReason = Boolean(user && hasPerm(user.permissions, PERM.MODERATE_POST));
  const revealAnonymousAuthor = Boolean(user && isSiteOwner(user.role));
  const items = [];
  for (const r of rowsList) {
    if (await canUserSeePost(db, r, authCtx, visCtx)) {
      const serialized = serializePostItem(
        r,
        {
          liked: likedSet.has(r.id),
          bookmarked: bmSet.has(r.id),
          votedIndex: pollVoteMap.get(r.id) ?? null,
          tags: postTagsMap.get(r.id) ?? [],
        },
        { excerptLimit: 600, includeReviewReason, customTitleMap, revealAnonymousAuthor, pollsEnabled }
      );
      items.push(toFlatPostDto(serialized, mediaMap, r.authorRole, (r as { viewCount?: number }).viewCount));
    }
  }
  return items;
}

export async function findVisiblePublishedPost(
  db: DbExecutor,
  postId: string,
  user: AuthUser | null,
  now: Date = new Date()
) {
  if (!isValidPostId(postId)) return null;
  const rows = await db
    .select({
      id: posts.id,
      authorId: posts.authorId,
      blockId: posts.blockId,
      parentId: posts.parentId,
      title: posts.title,
      visibility: posts.visibility,
      isPinned: posts.isPinned,
      status: posts.status,
      isDeleted: posts.isDeleted,
      isArchived: posts.isArchived,
      pollJson: posts.pollJson,
      blockIsPrivate: blocks.isPrivate,
      blockIsAnonymous: blocks.isAnonymous,
      blockSlug: blocks.slug,
    })
    .from(posts)
    .innerJoin(users, eq(users.id, posts.authorId))
    .leftJoin(blocks, eq(blocks.id, posts.blockId))
    .where(
      and(
        eq(posts.id, postId),
        isNull(posts.parentId),
        eq(posts.isDeleted, false),
        eq(posts.isArchived, false),
        eq(posts.status, 'published'),
        isNotEffectivelyBannedSql(now)
      )
    )
    .limit(1);

  const row = rows[0];
  if (!row || !(await canUserSeePost(db, row, toAuthCtx(user)))) return null;
  return row;
}

async function canPinPost(
  db: DbExecutor,
  user: AuthUser | null,
  blockId: string | null
): Promise<boolean> {
  if (!user) return false;
  if (hasPerm(user.permissions, PERM.PIN_POST)) return true;
  if (!blockId) return false;
  const rows = await db
    .select({ permissions: blockMembers.permissions })
    .from(blockMembers)
    .where(and(eq(blockMembers.blockId, blockId), eq(blockMembers.userId, user.id)))
    .limit(1);
  return Boolean(rows[0] && hasBlockPerm(rows[0].permissions, BLOCK_PERM.PIN_POST));
}

type VisibilityTargetsResult =
  | { ok: true; ids: string[] }
  | { ok: false; response: Response };

/**
 * 解析「指定可见范围」的用户标识（ID / 用户名 / 昵称；仅站长允许按手机号）。
 * 昵称重名返回 409 + 候选列表；无有效目标返回 400。发帖与发布后改可见性共用。
 */
async function resolveSelectedVisibilityTargets(
  c: AppContext,
  db: DbClient,
  requestedTargets: readonly string[],
  caller: AuthUser
): Promise<VisibilityTargetsResult> {
  const targets = [...new Set(requestedTargets.map((v) => String(v || '').trim()).filter(Boolean))];
  if (targets.length === 0) {
    return {
      ok: false,
      response: fail(c, ERROR_CODES.VALIDATION_ERROR, '指定可见范围时请至少填写一位用户', 400),
    };
  }

  const canManageUsers = canAdminCap(caller.permissions, 'manageUsers', caller.role);
  const resolved = await resolveUserIdentifiers(db, targets, {
    allowPhone: caller.role === 'super_admin',
  });
  const ambiguous: string[] = [];
  const unresolved: string[] = [];
  const ids: string[] = [];
  for (const key of targets) {
    const candidates = resolved.get(key) ?? [];
    if (candidates.length === 0) unresolved.push(key);
    else if (candidates.length > 1) ambiguous.push(key);
    else ids.push(candidates[0]!.id);
  }

  if (unresolved.length > 0) {
    return {
      ok: false,
      response: fail(
        c,
        ERROR_CODES.VALIDATION_ERROR,
        `指定可见范围包含无效的用户：${unresolved.slice(0, 5).join('、')}`,
        400
      ),
    };
  }
  if (ambiguous.length > 0) {
    const detail = ambiguous.slice(0, 5).map((key) => ({
      input: key,
      candidates: (resolved.get(key) ?? []).map((item) => ({
        id: item.id,
        name: item.name,
        ...(canManageUsers ? { username: item.username } : {}),
      })),
    }));
    return {
      ok: false,
      response: fail(
        c,
        ERROR_CODES.VALIDATION_ERROR,
        `以下昵称对应多位用户，请改用用户名：${ambiguous.slice(0, 5).join('、')}`,
        409,
        { ambiguous: detail }
      ),
    };
  }

  const allowedUserIds = ids.filter((id) => id !== caller.id);
  if (allowedUserIds.length === 0) {
    return {
      ok: false,
      response: fail(c, ERROR_CODES.VALIDATION_ERROR, '指定可见范围内没有有效的其他用户', 400),
    };
  }
  return { ok: true, ids: allowedUserIds };
}

interface CommentQueryRow {
  id: string;
  parentId: string | null;
  replyToId: string | null;
  rootCommentId: string | null;
  authorId: string;
  content: string;
  isAnonymous: boolean;
  status: string;
  createdAt: Date | string;
  authorName: string | null;
  authorColor: string | null;
  authorBadge: string | null;
  authorLevel: number | null;
  authorRole: string | null;
  authorSpecialTitle: string | null;
  authorIsVerified?: boolean | null;
  authorIsBanned: boolean | null;
}

const COMMENT_SELECT_FIELDS = {
  id: posts.id,
  parentId: posts.parentId,
  replyToId: posts.replyToId,
  rootCommentId: posts.rootCommentId,
  authorId: posts.authorId,
  content: posts.content,
  isAnonymous: posts.isAnonymous,
  status: posts.status,
  createdAt: posts.createdAt,
  authorName: users.name,
  authorColor: users.nameColor,
  authorAvatarUrl: users.avatarUrl,
  authorBadge: users.badge,
  authorLevel: users.level,
  authorRole: users.role,
  authorSpecialTitle: users.specialTitle,
  authorIsVerified: users.isVerified,
  authorIsBanned: users.isBanned,
};

function toCommentDto(
  r: CommentQueryRow,
  postId: string,
  replyToName: string | null = null,
  customTitleMap?: ReadonlyMap<string, CustomTitleBadge[]>,
  revealAnonymous = false,
) {
  const author = formatPostAuthor(r, customTitleMap?.get(r.authorId) ?? [], revealAnonymous);
  return {
    id: r.id,
    postId,
    content: r.content,
    author,
    authorId: author.id,
    authorName: author.name,
    authorRole: r.isAnonymous ? null : r.authorRole,
    authorLevel: author.level,
    authorNameColor: author.nameColor,
    authorAvatarUrl: author.avatarUrl,
    authorSpecialTitle: author.specialTitle,
    authorCustomTitles: author.customTitles,
    authorIsVerified: author.isVerified,
    isAnonymous: author.isAnonymous,
    /** 仅站长下发：匿名评论真实作者昵称 */
    authorRealName: author.realName ?? null,
    status: r.status,
    replyToId: r.replyToId ?? null,
    replyToName,
    createdAt: r.createdAt instanceof Date ? r.createdAt.toISOString() : String(r.createdAt),
  };
}

export function createPostRoutes(deps: AppDeps) {
  const { db, kv, storage, env, moderation } = deps;
  const pollsEnabled = async () => isPluginEnabled((await getCachedSiteConfigRow(db, kv)).config, 'polls');

  return new Hono<AppHonoEnv>()
    .get('/post', async (c) => {
      const user = c.get('user');
      const rawId = c.req.query('id');
      const rawSlug = c.req.query('slug');

      // Local and embedded applications may not have a scheduler.
      if (!deps.schedulerEnabled) await publishDueScheduledPosts(db, {
        kv,
        mailSender: deps.mailSender,
        siteOrigin: env.SITE_ORIGIN || new URL(c.req.url).origin,
        fetchFn: deps.fetchFn,
        now: new Date(deps.now ? deps.now() : Date.now()),
      }).catch(error => console.error('[scheduler]', error));

      /* 1. 单帖详情（支持数字 ID 或语义化 slug） */
      if (rawId !== undefined || rawSlug !== undefined) {
        const cleanSlug = rawSlug?.trim().toLowerCase();
        const idInput = rawId?.trim() || '';
        if (rawId !== undefined && !isValidPostId(idInput)) {
          return fail(c, ERROR_CODES.INVALID_ID, '无效的帖子 ID', 400);
        }

        const nowMs = deps.now ? deps.now() : Date.now();
        const rows = await db
          .select({ ...POST_SELECT_FIELDS, publiclyVisible: publicPostCondition(new Date(nowMs)) })
          .from(posts)
          .leftJoin(users, eq(users.id, posts.authorId))
          .leftJoin(blocks, eq(blocks.id, posts.blockId))
          .where(
            and(
              cleanSlug ? and(eq(posts.slug, cleanSlug), eq(posts.isDeleted, false)) : eq(posts.id, idInput),
              isNull(posts.parentId),
            ),
          )
          .limit(1);

        const row = rows[0];
        const id = row?.id ?? idInput;
        const canBypassBan = Boolean(
          user && (user.id === row?.authorId || hasPerm(user.permissions, PERM.MODERATE_POST))
        );
        if (
          !row ||
          (isEffectivelyBanned(row.authorIsBanned, row.authorBannedUntil, nowMs) && !canBypassBan) ||
          !(await canUserSeePost(db, row, toAuthCtx(user)))
        ) {
          return fail(c, ERROR_CODES.NOT_FOUND, '帖子不存在或无权查看', 404);
        }

        let liked = false;
        const { config } = await getCachedSiteConfigRow(db, kv);
        const showPoll = Boolean(row.pollJson) && isPluginEnabled(config, 'polls');
        let bookmarked = false;
        let hasVoted = false;
        let votedIndex: number | null = null;
        let votedIndices: number[] = [];
        let canPin = false;
        const clientIp = c.get('clientIp') || 'unknown';
        const viewerKey = user ? `u:${user.id}` : `ip:${clientIp}`;
        const shouldCountView = !user || (
          row.authorId !== user.id && !canAdminCap(user.permissions, 'moderatePost', user.role)
        );
        const mediaIds = Array.isArray(row.mediaIds) ? row.mediaIds : [];

        const userFlagsPromise = user
          ? Promise.all([
              db
                .select({ targetId: postLikes.targetId })
                .from(postLikes)
                .where(
                  and(
                    eq(postLikes.userId, user.id),
                    eq(postLikes.targetType, 'post'),
                    eq(postLikes.targetId, id)
                  )
                )
                .limit(1),
              db
                .select({ postId: bookmarks.postId })
                .from(bookmarks)
                .where(and(eq(bookmarks.userId, user.id), eq(bookmarks.postId, id)))
                .limit(1),
              showPoll
                ? db
                    .select({
                      targetType: postLikes.targetType,
                      optionIndex: postLikes.optionIndex,
                    })
                    .from(postLikes)
                    .where(
                      and(
                        eq(postLikes.userId, user.id),
                        eq(postLikes.targetId, id),
                        or(eq(postLikes.targetType, 'poll'), like(postLikes.targetType, 'poll_opt_%'))
                      )
                    )
                : Promise.resolve([]),
              canPinPost(db, user, row.blockId),
            ])
          : Promise.resolve(null);

        const viewCountPromise = (async (): Promise<{ viewCount: number } | undefined> => {
          if (!shouldCountView) return undefined;
          const viewHits = await kv.incrWithTtl(`view:${id}:${viewerKey}`, 300).catch(() => 0);
          if (viewHits !== 1) return undefined;
          const updatedRows = await db
            .update(posts)
            .set({ viewCount: sql`${posts.viewCount} + 1` })
            .where(and(eq(posts.id, id), isNull(posts.parentId), eq(posts.status, 'published')))
            .returning({ viewCount: posts.viewCount });
          return updatedRows[0];
        })();

        const isOwner = Boolean(user && row.authorId === user.id);
        const allowRowsPromise =
          isOwner && row.visibility === 'selected'
            ? db
                .select({ userId: postVisibilityAllow.userId })
                .from(postVisibilityAllow)
                .where(eq(postVisibilityAllow.postId, id))
            : Promise.resolve(null);

        const [userFlags, viewUpdated, mediaMap, customTitleMap, allowRows, postTagsMap] = await Promise.all([
          userFlagsPromise,
          viewCountPromise,
          hydrateApprovedMediaMap(db, storage, mediaIds),
          loadCustomTitlesForUsers(db, [row.authorId]),
          allowRowsPromise,
          loadPostTagsMap(db, [row.id]),
        ]);

        if (userFlags) {
          const [lk, bm, vk, userCanPin] = userFlags;
          liked = lk.length > 0;
          bookmarked = bm.length > 0;
          const pollMainRows = vk.filter((r) => r.targetType === 'poll');
          const pollOptRows = vk.filter((r) => r.targetType.startsWith('poll_opt_'));
          hasVoted = pollMainRows.length > 0;
          votedIndex = pollMainRows.length > 0 ? Number(pollMainRows[0]?.optionIndex ?? 0) : null;
          votedIndices =
            pollOptRows.length > 0
              ? pollOptRows
                  .map((r) => Number(r.optionIndex ?? -1))
                  .filter((n) => Number.isInteger(n) && n >= 0)
                  .sort((a, b) => a - b)
              : votedIndex !== null
                ? [votedIndex]
                : [];
          canPin = userCanPin;
        }

        const nextViewCount = Number(viewUpdated?.viewCount ?? row.viewCount ?? 0);
        if (viewUpdated && VIEW_MILESTONES.has(nextViewCount) && row.authorId) {
          const ntfPromise = db
            .insert(notifications)
            .values({
              id: randomId('ntf'),
              userId: row.authorId,
              actorId: null,
              type: 'milestone',
              title: `你的文章浏览量达到 ${nextViewCount}`,
              body: row.title || '无标题',
              link: `/post/${id}`,
              isRead: false,
            })
            .catch(() => {});
          if (hasExecutionCtx(c) || deps.waitUntil) {
            scheduleBackground(c, deps, ntfPromise);
          } else {
            await ntfPromise;
          }
        }

        const includeReviewReason = Boolean(user && hasPerm(user.permissions, PERM.MODERATE_POST));
        const serialized = serializePostItem(
          row,
          { liked, bookmarked, votedIndex, tags: postTagsMap.get(row.id) ?? [] },
          {
            pollsEnabled: showPoll,
            includeReviewReason,
            customTitleMap,
            revealAnonymousAuthor: Boolean(user && isSiteOwner(user.role)),
          }
        );
        const postDto = toFlatPostDto(serialized, mediaMap, row.authorRole, nextViewCount);
        const allowedUserIds = allowRows ? allowRows.map((r) => r.userId) : undefined;
        const postPayload = allowedUserIds ? { ...postDto, allowedUserIds } : postDto;

        return ok(c, {
          id: postDto.id,
          loginWall: config.loginWall,
          post: { ...postPayload, publiclyVisible: row.publiclyVisible === true },
          ...(allowedUserIds ? { allowedUserIds } : {}),
          canPin,
          hasVoted,
          votedIndex,
          votedIndices,
          isOwner,
        });
      }

      /* 2. 列表（收藏 / 我的 / 板块 / 全部） */
      const parsed = parseQuery(c, getPostQuerySchema);
      if (!parsed.ok) return parsed.response;
      const savedOnly = parsed.data.saved === '1';
      const mineOnly = parsed.data.mine === '1';
      const draftsOnly = parsed.data.drafts === '1';
      const likedOnly = parsed.data.liked === '1';
      if ((savedOnly || mineOnly || draftsOnly || likedOnly) && !user) {
        return fail(c, ERROR_CODES.UNAUTHORIZED, '请先登录', 401);
      }

      const limit = parsed.data.limit ?? 50;
      const offset = parsed.data.offset ?? 0;
      const blockSlug = parsed.data.block?.trim();
      const tagSlug = parsed.data.tag?.trim().toLowerCase();
      const seriesFilter = parsed.data.series?.trim();

      const conds: SQL[] = [
        isNull(posts.parentId),
        eq(posts.isDeleted, false),
        eq(posts.isArchived, false),
      ];

      if (draftsOnly && user) {
        conds.push(eq(posts.authorId, user.id));
        conds.push(or(inArray(posts.status, ['draft', 'scheduled']), and(eq(posts.status, 'pending'), isNotNull(posts.scheduledAt)))!);
      } else if (mineOnly && user) {
        conds.push(eq(posts.authorId, user.id));
      } else {
        const listNow = new Date(deps.now ? deps.now() : Date.now());
        conds.push(eq(posts.status, 'published'));
        conds.push(isNotEffectivelyBannedOrNullSql(listNow));
      }

      conds.push(...buildVisibilityWhereConditions(user));
      // Do not let the author-role filter deanonymize past forum posts.
      if (parsed.data.ownerOnly === '1') conds.push(eq(users.role, 'super_admin'), eq(posts.isAnonymous, false));

      if (blockSlug && blockSlug !== 'all') {
        conds.push(eq(blocks.slug, blockSlug));
      }
      if (seriesFilter) {
        conds.push(eq(posts.seriesName, seriesFilter));
      }
      if (tagSlug) {
        conds.push(
          sql`EXISTS (
            SELECT 1 FROM ${postTags} pt
            JOIN ${tags} tg ON tg.id = pt.tag_id
            WHERE pt.post_id = ${posts.id} AND tg.slug = ${tagSlug}
          )`,
        );
      }
      if (parsed.data.year !== undefined) {
        const yr = parsed.data.year;
        const mo = parsed.data.month;
        const startDate = new Date(Date.UTC(yr, mo ? mo - 1 : 0, 1, 0, 0, 0));
        const endDate = mo
          ? new Date(Date.UTC(yr, mo, 1, 0, 0, 0))
          : new Date(Date.UTC(yr + 1, 0, 1, 0, 0, 0));
        conds.push(sql`${publicationTime} >= ${startDate.toISOString()}::timestamptz`);
        conds.push(sql`${publicationTime} < ${endDate.toISOString()}::timestamptz`);
      }

      // Filter and rank the entire personal collection before paginating.
      const { q, sort } = parsed.data;
      if (q && parsed.data.ownerOnly === '1') {
        conds.push(or(ilikeEscaped(posts.title, q), ilikeEscaped(posts.content, q))!);
      } else if (q && (mineOnly || draftsOnly || savedOnly || likedOnly)) {
        conds.push(or(ilikeEscaped(posts.title, q), ilikeEscaped(posts.content, q), ilikeEscaped(blocks.name, q))!);
      }
      const chronological = [desc(draftsOnly ? posts.createdAt : publicationTime), asc(posts.id)];
      const personalOrder = sort === 'likes' ? [desc(posts.likeCount), ...chronological]
        : sort === 'views' ? [desc(posts.viewCount), ...chronological]
        : sort === 'latest' ? chronological : null;

      let rawList: FeedPostQueryRow[];
      if (savedOnly && user) {
        rawList = await db
          .select(POST_EXCERPT_SELECT_FIELDS)
          .from(posts)
          .innerJoin(
            bookmarks,
            and(eq(bookmarks.postId, posts.id), eq(bookmarks.userId, user.id))
          )
          .leftJoin(users, eq(users.id, posts.authorId))
          .leftJoin(blocks, eq(blocks.id, posts.blockId))
          .where(and(...conds))
          .orderBy(...(personalOrder ?? [desc(bookmarks.createdAt), asc(posts.id)]))
          .limit(limit + 1)
          .offset(offset);
      } else if (likedOnly && user) {
        rawList = await db
          .select(POST_EXCERPT_SELECT_FIELDS)
          .from(posts)
          .innerJoin(
            postLikes,
            and(
              eq(postLikes.targetId, posts.id),
              eq(postLikes.targetType, 'post'),
              eq(postLikes.userId, user.id)
            )
          )
          .leftJoin(users, eq(users.id, posts.authorId))
          .leftJoin(blocks, eq(blocks.id, posts.blockId))
          .where(and(...conds))
          .orderBy(...(personalOrder ?? [desc(postLikes.createdAt), asc(posts.id)]))
          .limit(limit + 1)
          .offset(offset);
      } else {
        rawList = await db
          .select(POST_EXCERPT_SELECT_FIELDS)
          .from(posts)
          .leftJoin(users, eq(users.id, posts.authorId))
          .leftJoin(blocks, eq(blocks.id, posts.blockId))
          .where(and(...conds))
          // Explicit latest is chronological across pages. Legacy callers without a sort retain pins.
          .orderBy(...(mineOnly && personalOrder ? personalOrder
            : sort === 'latest' ? chronological : [desc(posts.isPinned), ...chronological]))
          .limit(limit + 1)
          .offset(offset);
      }

      const hasMore = rawList.length > limit;
      const sliced = hasMore ? rawList.slice(0, limit) : rawList;
      const nextOffset = hasMore && offset + limit <= 2000 ? offset + limit : null;
      const items = await serializeVisiblePosts(db, storage, sliced, user, await pollsEnabled());

      return ok(c, {
        items,
        hasMore: nextOffset !== null,
        nextOffset,
      });
    })

    .post('/post', async (c) => {
      const user = c.get('user');
      if (!user) return fail(c, ERROR_CODES.UNAUTHORIZED, '请先登录后再发帖', 401);
      if (!hasPerm(user.permissions, PERM.CREATE_POST)) {
        return fail(c, ERROR_CODES.FORBIDDEN, '账号暂无发帖权限', 403);
      }

      const nowMs = deps.now ? deps.now() : Date.now();
      const rl = await checkRouteRateLimit(kv, 'create_post', user.id, 10, 60_000, nowMs);
      if (!rl.allowed) {
        c.header('Retry-After', String(rl.retryAfterSec));
        return fail(c, ERROR_CODES.RATE_LIMITED, '发帖过于频繁，请稍后再试', 429);
      }

      const parsed = await parseJsonBody(c, createPostSchema);
      if (!parsed.ok) return parsed.response;
      const body = parsed.data;

      const rawTitle = sanitizeTextInput(body.title, { singleLine: true });
      const rawContent = sanitizeTextInput(body.content);
      if (!rawTitle || rawTitle.length > 80) {
        return fail(c, ERROR_CODES.INVALID_INPUT, '标题需为 1–80 个字符', 400);
      }
      if (!rawContent || rawContent.length > 20_000) {
        return fail(c, ERROR_CODES.INVALID_INPUT, '正文需为 1–20000 个字符', 400);
      }

      const blockSlugOrId = (body.block || body.blockId || '').trim();
      const { config } = await getCachedSiteConfigRow(db, kv);
      if (!canPublishRootPost(user, config.siteMode)) {
        return fail(c, ERROR_CODES.FORBIDDEN, '仅站长可发表博客文章', 403);
      }
      if (!blockSlugOrId && config.siteMode !== 'blog') {
        return fail(c, ERROR_CODES.INVALID_BLOCK, '请选择发布板块', 400);
      }
      const [block] = await db.select().from(blocks)
        .where(blockSlugOrId
          ? or(eq(blocks.slug, blockSlugOrId), eq(blocks.id, blockSlugOrId))
          : eq(blocks.isPrivate, false))
        .orderBy(asc(blocks.sortOrder), asc(blocks.id)).limit(1);
      if (blockSlugOrId && !block) return fail(c, ERROR_CODES.INVALID_BLOCK, '指定的板块不存在', 400);

      if (block?.isPrivate && !canManageAllBlocks(user.permissions, user.role)) {
        const bmRows = await db
          .select({ permissions: blockMembers.permissions })
          .from(blockMembers)
          .where(and(eq(blockMembers.blockId, block.id), eq(blockMembers.userId, user.id)))
          .limit(1);
        const memberPerm = bmRows[0] ? parsePerm(bmRows[0].permissions) : 0n;
        if ((memberPerm & BLOCK_PERM.VIEW) !== BLOCK_PERM.VIEW) {
          return fail(c, ERROR_CODES.INVALID_BLOCK, '指定的板块不存在', 400);
        }
        if ((memberPerm & BLOCK_PERM.POST) !== BLOCK_PERM.POST) {
          return fail(c, ERROR_CODES.FORBIDDEN, '无权在该私密板块发帖', 403);
        }
      }

      if (body.pollOptions?.length && !isPluginEnabled(config, 'polls')) {
        return fail(c, ERROR_CODES.NOT_FOUND, '该功能模块未启用', 404);
      }
      /* 校验附加媒体：拒绝未完成隔离上传或已拦截媒体，防止未审先露 */
      const mediaIds = [...new Set((body.mediaIds ?? []).filter(Boolean))];
      const requirePrivateMedia = body.visibility !== 'public' || Boolean(block?.isPrivate);
      const initialMediaVisibility = new Map<string, string>();
      let hasReviewMedia = false;
      if (mediaIds.length > 0) {
        const mediaRows = await db
          .select({
            id: mediaAssets.id,
            uploaderId: mediaAssets.uploaderId,
            visibility: mediaAssets.visibility,
            status: mediaAssets.status,
          })
          .from(mediaAssets)
          .where(inArray(mediaAssets.id, mediaIds));

        if (mediaRows.length !== mediaIds.length) {
          return fail(c, ERROR_CODES.MEDIA_NOT_READY, '部分图片不存在或尚未完成上传校验', 400);
        }
        for (const m of mediaRows) {
          initialMediaVisibility.set(m.id, m.visibility);
          if (m.status === 'blocked') {
            return fail(c, ERROR_CODES.CONTENT_BLOCKED, '附件图片未通过内容安全审核', 400);
          }
          if (m.status === 'quarantine') {
            return fail(c, ERROR_CODES.MEDIA_NOT_READY, '图片尚未完成上传校验，请稍候重试', 400);
          }
          if (requirePrivateMedia && m.visibility !== 'private') {
            return fail(c, ERROR_CODES.VALIDATION_ERROR, '私密帖子或私密板块仅支持附加私密图片', 400);
          }
          if (m.uploaderId !== user.id) {
            return fail(c, ERROR_CODES.FORBIDDEN, '无权引用他人上传的图片资源', 403);
          }
          if (m.status === 'review') {
            hasReviewMedia = true;
          }
        }
      }

      /* 提前计算匿名状态，防止匿名帖拦截审计泄露作者身份 */
      const wantAnon = typeof body.isAnonymous === 'boolean' ? body.isAnonymous : block?.isAnonymous;
      if (body.isAnonymous === true && !config.allowAnonymous) {
        return fail(c, ERROR_CODES.FORBIDDEN, '匿名发布已关闭，帖子未发布', 403);
      }
      const isAnon = Boolean(config.allowAnonymous && wantAnon);
      const auditActor = isAnon
        ? { id: null, name: '匿名用户' }
        : { id: user.id, name: user.name };

      const [rules, userPostCountRows] = await Promise.all([
        loadEnabledForbiddenWords(db, kv),
        db
          .select({ c: sql<number>`COUNT(*)::int` })
          .from(posts)
          .where(
            and(
              eq(posts.authorId, user.id),
              isNull(posts.parentId),
              eq(posts.isDeleted, false),
              eq(posts.status, 'published')
            )
          ),
      ]);
      const userPostCount = Number(userPostCountRows[0]?.c ?? 0);

      const now = new Date(nowMs);

      /* 前置校验指定可见白名单，避免无效目标消耗云端审核配额或污染 duplicate 计数与审核日志 */
      let allowedUserIds: string[] = [];
      if (body.visibility === 'selected') {
        const targets = await resolveSelectedVisibilityTargets(
          c,
          db,
          body.allowedUserIds ?? [],
          user
        );
        if (!targets.ok) return targets.response;
        allowedUserIds = targets.ids;
      }

      const poll = body.pollOptions?.length ? preparePoll(body, user.permissions, rules, nowMs) : null;
      if (poll && !poll.ok) {
        if (poll.blockedWords) {
          await writeAudit(db, auditActor, 'block_forbidden_post', 'post', null,
            { message: '发帖投票选项触发内容安全拦截', words: poll.blockedWords }, now);
        }
        return fail(c, poll.code, poll.message, poll.status);
      }
      const isModerator = hasPerm(user.permissions, PERM.MODERATE_POST);
      const modResult = await moderation.moderateContent({
        targetType: 'post',
        title: rawTitle,
        content: rawContent,
        extraText: poll?.text,
        skipDuplicateCheck: body.status === 'draft',
        userId: user.id,
        isAnonymous: isAnon,
        userPostCount,
        hasImages: mediaIds.length > 0,
        isSensitiveBlock: Boolean(block?.isAnonymous),
        nightGuardOnlyAnonAndSensitive: true,
        bypassModeHold: isModerator,
        mode: config.moderationMode,
        nightGuardWindow: config.nightGuardWindow,
        ownSiteHostname: resolveOwnSiteHostname(env, c.req.url),
        forbiddenWords: rules,
        now,
      });

      if (modResult.decision === 'block') {
        await db.transaction(async (tx) => {
          await tx.insert(moderationLogs).values({
            id: randomId('mod'),
            targetType: 'post',
            targetId: 'blocked_submission',
            stage: modResult.internalDetail.stages[modResult.internalDetail.stages.length - 1]?.stage ?? 'local_ac',
            decision: 'block',
            riskTags: modResult.internalDetail.riskTags,
            rawSnapshot: `${rawTitle}\n${rawContent}`.slice(0, 2000),
            detail: modResult.internalDetail as unknown as Record<string, unknown>,
            operatorId: null,
            createdAt: now,
          });
          await writeAudit(
            tx,
            auditActor,
            'block_forbidden_post',
            'post',
            null,
            {
              message: `发帖触发四层审核拦截`,
              reasonSummary: modResult.internalDetail.reasonSummary,
              riskTags: modResult.internalDetail.riskTags,
            },
            now
          );
        });

        if (modResult.shouldAlertAdmin) {
          const alertPromise = moderation.notifyHighRisk({
            result: modResult,
            targetType: 'post',
            adminUrl: resolveAdminUrl(env, '/admin/review'),
          });
          if (hasExecutionCtx(c) || deps.waitUntil) {
            scheduleBackground(c, deps, alertPromise);
          } else {
            await alertPromise.catch((err) => console.error('[webhook]', err));
          }
        }

        /* 严禁向普通用户泄露具体命中词！仅返回脱敏大类提示 */
        return fail(
          c,
          ERROR_CODES.CONTENT_BLOCKED,
          modResult.userMessage || '内容不符合社区规范，暂无法发布',
          400,
          modResult.careNotice ? { careNotice: modResult.careNotice } : undefined
        );
      }

      const finalTitle = modResult.sanitizedTitle.trim();
      const finalContent = modResult.sanitizedContent.trim();
      if (!finalTitle || !finalContent) {
        return fail(c, ERROR_CODES.CONTENT_BLOCKED, '内容不符合社区规范，暂无法发布', 400);
      }

      const desiredStatus = body.status ?? 'published';
      if (desiredStatus === 'scheduled') {
        const schedDate = body.scheduledAt ? new Date(body.scheduledAt) : null;
        if (!schedDate || Number.isNaN(schedDate.getTime()) || schedDate.getTime() <= nowMs) {
          return fail(c, ERROR_CODES.VALIDATION_ERROR, '定时发布时间必须晚于当前时间', 400);
        }
      }
      const scheduledAtDate = desiredStatus === 'scheduled' && body.scheduledAt ? new Date(body.scheduledAt) : null;
      const cleanSlug = body.slug ? body.slug.trim().toLowerCase() : null;
      if (cleanSlug) {
        const dupSlug = await db
          .select({ id: posts.id })
          .from(posts)
          .where(and(eq(posts.slug, cleanSlug), eq(posts.isDeleted, false)))
          .limit(1);
        if (dupSlug.length > 0) {
          return fail(c, ERROR_CODES.CONFLICT, `Slug「${cleanSlug}」已被占用`, 409);
        }
      }
      const cleanSeriesName = body.seriesName ? sanitizeTextInput(body.seriesName, { singleLine: true }).slice(0, 60) || null : null;
      const cleanTags = Array.isArray(body.tags) ? body.tags : [];

      const postStatus: Exclude<PostStatus, 'folded'> =
        desiredStatus === 'draft'
          ? 'draft'
          : hasReviewMedia || poll?.hitReview || modResult.postStatus === 'pending'
            ? 'pending'
            : desiredStatus;

      const internalReasonParts: string[] = [];
      if (modResult.internalDetail.reasonSummary) {
        internalReasonParts.push(modResult.internalDetail.reasonSummary);
      }
      if (poll?.hitReview) internalReasonParts.push('投票选项命中人工审核规则');
      if (hasReviewMedia) internalReasonParts.push('附带待审核图片');
      const internalReviewReason =
        (postStatus === 'pending' || poll?.hitReview) && internalReasonParts.length > 0
          ? internalReasonParts.join('；')
          : null;

      const pollJson = poll?.build(finalTitle) ?? null;
      if (pollJson && body.pollDurationHours) {
        pollJson.durationMs = body.pollDurationHours * 3600_000;
      }

      let pid = '';
      let postExpAwarded = false;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const candidate = randomNumericId(12);
        try {
          /* 单事务原子落库：发帖 + 标签 + 修订版本 + 可见白名单 + bumpUserExp + 审核日志 + 审计日志（根治 P1-2 & P1-9） */
          await db.transaction(async (tx) => {
            if (mediaIds.length > 0) {
              for (const mid of [...mediaIds].sort()) {
                await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`media-vis:${mid}`}))`);
              }
              const lockedMediaRows = await tx
                .select({
                  id: mediaAssets.id,
                  uploaderId: mediaAssets.uploaderId,
                  visibility: mediaAssets.visibility,
                  status: mediaAssets.status,
                })
                .from(mediaAssets)
                .where(inArray(mediaAssets.id, mediaIds));
              if (lockedMediaRows.length !== mediaIds.length) {
                throw new Error('MEDIA_STATE_CHANGED');
              }
              for (const m of lockedMediaRows) {
                if (m.uploaderId !== user.id || m.status === 'blocked' || m.status === 'quarantine') {
                  throw new Error('MEDIA_STATE_CHANGED');
                }
                if (requirePrivateMedia && m.visibility !== 'private') {
                  throw new Error('MEDIA_VISIBILITY_CHANGED');
                }
                if (!requirePrivateMedia && initialMediaVisibility.get(m.id) === 'public' && m.visibility !== 'public') {
                  throw new Error('MEDIA_VISIBILITY_CHANGED');
                }
              }
            }
            await tx.insert(posts).values({
              id: candidate,
              authorId: user.id,
              blockId: block?.id ?? null,
              parentId: null,
              title: finalTitle,
              slug: cleanSlug,
              seriesName: cleanSeriesName,
              scheduledAt: scheduledAtDate,
              publishedAt: null,
              tocEnabled: body.tocEnabled !== false,
              customSeo: body.customSeo ?? null,
              content: finalContent,
              mediaIds,
              pollJson,
              isAnonymous: isAnon,
              visibility: body.visibility,
              isPinned: false,
              status: postStatus,
              reviewReason: internalReviewReason,
              likeCount: 0,
              commentCount: 0,
              reportCount: 0,
              isDeleted: false,
              isArchived: false,
              createdAt: now,
              updatedAt: now,
            });

            if (cleanTags.length > 0) {
              await syncPostTags(tx, candidate, cleanTags);
            }
            await savePostRevision(tx, {
              postId: candidate,
              editorId: user.id,
              title: finalTitle,
              content: finalContent,
              summary: postStatus === 'draft' ? '保存草稿' : postStatus === 'scheduled' ? '定时发布' : '首次发布',
              now,
            });

            if (allowedUserIds.length > 0) {
              const validTargets = await tx
                .select({ id: users.id })
                .from(users)
                .where(inArray(users.id, allowedUserIds));
              if (validTargets.length !== allowedUserIds.length) {
                throw new Error('SELECTED_VISIBILITY_TARGETS_CHANGED');
              }
              if (validTargets.length > 0) {
                await tx
                  .insert(postVisibilityAllow)
                  .values(validTargets.map((u) => ({ postId: candidate, userId: u.id })))
                  .onConflictDoNothing();
              }
            }

            if (postStatus === 'published') {
              postExpAwarded = (await recordFirstPublication(tx, candidate, now))?.expAwarded ?? false;
            }

            if (modResult.internalDetail.stages.length > 0) {
              await tx.insert(moderationLogs).values(
                modResult.internalDetail.stages.map((st) => ({
                  id: randomId('mod'),
                  targetType: 'post' as const,
                  targetId: candidate,
                  stage: st.stage,
                  decision: st.decision,
                  riskTags: st.riskTags,
                  rawSnapshot: postStatus === 'pending' ? `${rawTitle}\n${rawContent}`.slice(0, 2000) : null,
                  detail: {
                    ...st.detail,
                    reasonSummary: modResult.internalDetail.reasonSummary,
                    appliedMode: modResult.internalDetail.appliedMode,
                    modeReason: modResult.internalDetail.modeReason,
                    expAwarded: postExpAwarded,
                  },
                  operatorId: null,
                  createdAt: now,
                }))
              );
            }

            await writeAudit(
              tx,
              auditActor,
              postStatus === 'pending' ? 'submit_review_post' : 'create_post',
              'post',
              candidate,
              {
                message:
                  postStatus === 'pending'
                    ? `提交帖子《${finalTitle.slice(0, 24)}》进入人工审核`
                    : `发布帖子《${finalTitle.slice(0, 24)}》`,
                status: postStatus,
                expAwarded: postExpAwarded,
                ...(internalReviewReason ? { reasonSummary: internalReviewReason } : {}),
              },
              now
            );
          });

          pid = candidate;
          break;
        } catch (err) {
          if (err instanceof Error && err.message === 'SELECTED_VISIBILITY_TARGETS_CHANGED') {
            return fail(c, ERROR_CODES.VALIDATION_ERROR, '指定可见范围包含无效或已变更的用户，请重新选择', 400);
          }
          if (err instanceof Error && err.message === 'MEDIA_VISIBILITY_CHANGED') {
            return fail(c, ERROR_CODES.VALIDATION_ERROR, '附件图片可见范围已变更，请重新选择后重试', 400);
          }
          if (err instanceof Error && err.message === 'MEDIA_STATE_CHANGED') {
            return fail(c, ERROR_CODES.MEDIA_NOT_READY, '附件图片状态已变更，请刷新后重试', 400);
          }
          if (!isPgUniqueViolation(err) || attempt === 2) throw err;
        }
      }

      if (postStatus === 'published') {
        await invalidateBlocksCache(kv);
        scheduleBackground(c, deps, deliverPublication(db, pid, {
          kv, now, mailSender: deps.mailSender, siteOrigin: env.SITE_ORIGIN || new URL(c.req.url).origin, fetchFn: deps.fetchFn,
        }));
      }

      if (modResult.shouldAlertAdmin) {
        const alertPromise = moderation.notifyHighRisk({
          result: modResult,
          targetType: 'post',
          targetId: pid,
          adminUrl: resolveAdminUrl(env, '/admin/review'),
        });
        if (hasExecutionCtx(c) || deps.waitUntil) {
          scheduleBackground(c, deps, alertPromise);
        } else {
          await alertPromise.catch((err) => console.error('[webhook]', err));
        }
      }

      const [createdRows, mediaMap, createdTagsMap] = await Promise.all([
        db
          .select(POST_SELECT_FIELDS)
          .from(posts)
          .leftJoin(users, eq(users.id, posts.authorId))
          .leftJoin(blocks, eq(blocks.id, posts.blockId))
          .where(eq(posts.id, pid))
          .limit(1),
        hydrateApprovedMediaMap(db, storage, mediaIds),
        loadPostTagsMap(db, [pid]),
      ]);

      const created = createdRows[0];
      if (!created) return fail(c, ERROR_CODES.INTERNAL_ERROR, '帖子创建后读取失败', 500);

      const customTitleMap = new Map([[created.authorId, user.customTitles ?? []]]);
      const serialized = serializePostItem(created, { tags: createdTagsMap.get(pid) ?? [] }, {
        includeReviewReason: false,
        customTitleMap,
        revealAnonymousAuthor: isSiteOwner(user.role),
      });
      const postDto = toFlatPostDto(serialized, mediaMap, created.authorRole);

      return ok(c, {
        id: postDto.id,
        post: postDto,
        status: postStatus,
        needsReview: postStatus === 'pending',
        message: modResult.userMessage ?? (postStatus === 'pending' ? '内容已提交，正在等待管理员审核后展示' : null),
        careNotice: modResult.careNotice,
        expAwarded: postExpAwarded ? POST_EXP_REWARD : 0,
        sanitized: modResult.decision === 'replace' || Boolean(poll?.replaced),
      });
    })

    /* 帖子置顶切换（无权限或不存在统一返回 404，防止 ID 枚举） */
    .post('/post/pin', async (c) => {
      const user = c.get('user');
      const parsed = await parseJsonBody(c, pinPostSchema);
      if (!parsed.ok) {
        return fail(c, ERROR_CODES.NOT_FOUND, '未找到目标帖子', 404);
      }
      if (!user) return fail(c, ERROR_CODES.NOT_FOUND, '未找到目标帖子', 404);

      const nowMs = deps.now ? deps.now() : Date.now();
      const rl = await checkRouteRateLimit(kv, 'pin_post', user.id, 30, 60_000, nowMs);
      if (!rl.allowed) {
        c.header('Retry-After', String(rl.retryAfterSec));
        return fail(c, ERROR_CODES.RATE_LIMITED, '操作过于频繁，请稍后再试', 429);
      }

      const id = parsed.data.id;
      const row = await findVisiblePublishedPost(db, id, user, new Date(nowMs));
      if (!row || row.visibility === 'private' || !(await canPinPost(db, user, row.blockId))) {
        return fail(c, ERROR_CODES.NOT_FOUND, '未找到目标帖子', 404);
      }

      const prevPinned = Boolean(row.isPinned);
      const nextPinned = !prevPinned;
      const now = new Date(nowMs);

      const updated = await db.transaction(async (tx) => {
        const res = await tx
          .update(posts)
          .set({ isPinned: nextPinned, updatedAt: now })
          .where(
            and(
              eq(posts.id, id),
              eq(posts.isPinned, prevPinned),
              eq(posts.isDeleted, false),
              eq(posts.isArchived, false),
              eq(posts.status, 'published')
            )
          )
          .returning({ id: posts.id });

        if (res.length === 0) return false;
        if (!nextPinned) {
          await tx
            .delete(pinnedItems)
            .where(and(eq(pinnedItems.targetType, 'post'), eq(pinnedItems.targetId, id)));
        }

        await writeAudit(
          tx,
          { id: user.id, name: user.name },
          nextPinned ? 'pin_post' : 'unpin_post',
          'post',
          id,
          { message: `${nextPinned ? '置顶' : '取消置顶'}《${String(row.title || '').slice(0, 24)}》` },
          now
        );
        return true;
      });

      if (!updated) {
        return fail(c, ERROR_CODES.CONFLICT, '帖子状态已变更，请刷新后重试', 409);
      }

      return ok(c, { pinned: nextPinned });
    })

    /* 作者修改帖子内容（重跑审核）或可见范围（公开 / 仅自己 / 指定用户） */
    .patch('/post', async (c) => {
      const user = c.get('user');
      if (!user) return fail(c, ERROR_CODES.UNAUTHORIZED, '请先登录', 401);

      const nowMs = deps.now ? deps.now() : Date.now();
      const rl = await checkRouteRateLimit(kv, 'update_post_visibility', user.id, 20, 60_000, nowMs);
      if (!rl.allowed) {
        c.header('Retry-After', String(rl.retryAfterSec));
        return fail(c, ERROR_CODES.RATE_LIMITED, '操作过于频繁，请稍后再试', 429);
      }

      const parsed = await parseJsonBody(c, updatePostSchema);
      if (!parsed.ok) return parsed.response;
      const { id } = parsed.data;

      const rows = await db
        .select({
          id: posts.id,
          authorId: posts.authorId,
          blockId: posts.blockId,
          title: posts.title,
          slug: posts.slug,
          seriesName: posts.seriesName,
          scheduledAt: posts.scheduledAt,
          publishedAt: posts.publishedAt,
          updatedAt: posts.updatedAt,
          tocEnabled: posts.tocEnabled,
          customSeo: posts.customSeo,
          content: posts.content,
          visibility: posts.visibility,
          status: posts.status,
          reviewReason: posts.reviewReason,
          isAnonymous: posts.isAnonymous,
          isDeleted: posts.isDeleted,
          isArchived: posts.isArchived,
          mediaIds: posts.mediaIds,
          blockIsPrivate: blocks.isPrivate,
          blockIsAnonymous: blocks.isAnonymous,
          blockSlug: blocks.slug,
          authorIsBanned: users.isBanned,
          authorBannedUntil: users.bannedUntil,
        })
        .from(posts)
        .leftJoin(users, eq(users.id, posts.authorId))
        .leftJoin(blocks, eq(blocks.id, posts.blockId))
        .where(and(eq(posts.id, id), isNull(posts.parentId)))
        .limit(1);

      const row = rows[0];
      if (!row || row.isDeleted || row.isArchived) {
        return fail(c, ERROR_CODES.NOT_FOUND, '帖子不存在或已删除', 404);
      }
      if (row.authorId !== user.id) {
        /* 仅当请求者本来就能看到该帖时返回 403，否则统一 404 防止私密帖 ID 枚举 */
        const canSee =
          (!isEffectivelyBanned(row.authorIsBanned, row.authorBannedUntil, nowMs) || hasPerm(user.permissions, PERM.MODERATE_POST)) &&
          (await canUserSeePost(db, row, toAuthCtx(user)));
        if (!canSee) {
          return fail(c, ERROR_CODES.NOT_FOUND, '帖子不存在或已删除', 404);
        }
        return fail(c, ERROR_CODES.FORBIDDEN, '只能修改自己发布的帖子', 403);
      }
      if (row.status === 'rejected') {
        return fail(c, ERROR_CODES.FORBIDDEN, '已拒绝的帖子不可再编辑', 403);
      }

      const nextVisibility = parsed.data.visibility ?? row.visibility;
      const isContentEdit =
        parsed.data.title !== undefined ||
        parsed.data.content !== undefined ||
        parsed.data.mediaIds !== undefined ||
        parsed.data.status !== undefined || parsed.data.scheduledAt !== undefined;

      const nextSlug =
        parsed.data.slug !== undefined
          ? parsed.data.slug
            ? parsed.data.slug.trim().toLowerCase()
            : null
          : row.slug;
      if (nextSlug && nextSlug !== row.slug) {
        const dupSlug = await db
          .select({ id: posts.id })
          .from(posts)
          .where(and(eq(posts.slug, nextSlug), ne(posts.id, id), eq(posts.isDeleted, false)))
          .limit(1);
        if (dupSlug.length > 0) {
          return fail(c, ERROR_CODES.CONFLICT, `Slug「${nextSlug}」已被占用`, 409);
        }
      }
      const nextSeriesName =
        parsed.data.seriesName !== undefined
          ? parsed.data.seriesName
            ? sanitizeTextInput(parsed.data.seriesName, { singleLine: true }).slice(0, 60) || null
            : null
          : row.seriesName;
      const nextTocEnabled = parsed.data.tocEnabled !== undefined ? parsed.data.tocEnabled : row.tocEnabled;
      const nextCustomSeo = parsed.data.customSeo !== undefined ? parsed.data.customSeo : row.customSeo;
      let nextScheduledAt = row.scheduledAt;
      if (parsed.data.status === 'scheduled' || parsed.data.scheduledAt !== undefined) {
        const cand = parsed.data.scheduledAt === undefined ? row.scheduledAt
          : parsed.data.scheduledAt ? new Date(parsed.data.scheduledAt) : null;
        if ((parsed.data.status === 'scheduled' || (!parsed.data.status && row.status === 'scheduled')) &&
            (!cand || Number.isNaN(cand.getTime()) || cand.getTime() <= nowMs)) {
          return fail(c, ERROR_CODES.VALIDATION_ERROR, '定时发布时间必须晚于当前时间', 400);
        }
        nextScheduledAt = cand ?? null;
      }

      if (isContentEdit && !hasPerm(user.permissions, PERM.CREATE_POST)) {
        return fail(c, ERROR_CODES.FORBIDDEN, '当前账号已被禁言，无法编辑帖子内容', 403);
      }

      const existingMediaIds = Array.isArray(row.mediaIds) ? row.mediaIds.filter(Boolean) : [];
      const existingMediaSet = new Set(existingMediaIds);
      const nextMediaIds =
        parsed.data.mediaIds !== undefined
          ? [...new Set(parsed.data.mediaIds.filter(Boolean))]
          : existingMediaIds;
      const isPrivatizing = row.visibility === 'public' && nextVisibility !== 'public' && !row.blockIsPrivate;

      let hasReviewMedia = false;
      if (
        (isContentEdit || (nextVisibility === 'public' && row.visibility !== 'public')) &&
        nextMediaIds.length > 0
      ) {
        const mediaRows = await db
          .select({
            id: mediaAssets.id,
            uploaderId: mediaAssets.uploaderId,
            r2Key: mediaAssets.r2Key,
            visibility: mediaAssets.visibility,
            status: mediaAssets.status,
          })
          .from(mediaAssets)
          .where(inArray(mediaAssets.id, nextMediaIds));

        if (mediaRows.length !== nextMediaIds.length) {
          return fail(c, ERROR_CODES.MEDIA_NOT_READY, '部分图片不存在或尚未完成上传校验', 400);
        }
        const requirePrivateMedia = nextVisibility !== 'public' || Boolean(row.blockIsPrivate);
        for (const m of mediaRows) {
          if (m.status === 'blocked') {
            return fail(c, ERROR_CODES.CONTENT_BLOCKED, '附件图片未通过内容安全审核', 400);
          }
          if (m.status === 'quarantine') {
            return fail(c, ERROR_CODES.MEDIA_NOT_READY, '图片尚未完成上传校验，请稍候重试', 400);
          }
          if (m.uploaderId !== user.id) {
            return fail(c, ERROR_CODES.FORBIDDEN, '无权引用他人上传的图片资源', 403);
          }
          const eligibleForPrivateMigration =
            isPrivatizing &&
            existingMediaSet.has(m.id) &&
            m.status === 'approved' &&
            m.visibility === 'public' &&
            m.r2Key.startsWith('approved/public/');
          if (requirePrivateMedia && m.visibility !== 'private' && !eligibleForPrivateMigration) {
            return fail(c, ERROR_CODES.VALIDATION_ERROR, '私密帖子或私密板块仅支持附加私密图片', 400);
          }
          if (m.status === 'review') {
            hasReviewMedia = true;
          }
        }
      }

      const rawNextTitle =
        parsed.data.title !== undefined
          ? sanitizeTextInput(parsed.data.title, { singleLine: true })
          : row.title;
      const rawNextContent =
        parsed.data.content !== undefined
          ? sanitizeTextInput(parsed.data.content)
          : row.content;

      if (!rawNextTitle || !rawNextContent) {
        return fail(c, ERROR_CODES.VALIDATION_ERROR, '标题和正文不能为空', 400);
      }

      const now = new Date(nowMs);
      const auditActor = row.isAnonymous
        ? { id: null, name: '匿名用户' }
        : { id: user.id, name: user.name };

      let finalTitle = row.title;
      let finalContent = row.content;
      let nextStatus: PostStatus = row.status;
      let nextReviewReason: string | null = row.reviewReason ?? null;
      let editModResult: Awaited<ReturnType<typeof moderation.moderateContent>> | null = null;

      if (isContentEdit) {
        const [{ config }, rules, userPostCountRows] = await Promise.all([
          getCachedSiteConfigRow(db, kv),
          loadEnabledForbiddenWords(db, kv),
          db
            .select({ c: sql<number>`COUNT(*)::int` })
            .from(posts)
            .where(
              and(
                eq(posts.authorId, user.id),
                isNull(posts.parentId),
                eq(posts.isDeleted, false),
                eq(posts.status, 'published')
              )
            ),
        ]);
        const isModerator = hasPerm(user.permissions, PERM.MODERATE_POST);
        editModResult = await moderation.moderateContent({
          targetType: 'post',
          title: rawNextTitle,
          skipDuplicateCheck: row.status !== 'draft' || (parsed.data.status ?? 'draft') === 'draft' || Boolean(row.publishedAt),
          content: rawNextContent,
          userId: user.id,
          isAnonymous: row.isAnonymous,
          userPostCount: Number(userPostCountRows[0]?.c ?? 0),
          hasImages: nextMediaIds.length > 0,
          isSensitiveBlock: Boolean(row.blockIsAnonymous),
          nightGuardOnlyAnonAndSensitive: true,
          bypassModeHold: isModerator,
          mode: config.moderationMode,
          nightGuardWindow: config.nightGuardWindow,
          ownSiteHostname: resolveOwnSiteHostname(env, c.req.url),
          forbiddenWords: rules,
          now,
        });

        if (editModResult.decision === 'block') {
          await db.transaction(async (tx) => {
            await tx.insert(moderationLogs).values({
              id: randomId('mod'),
              targetType: 'post',
              targetId: id,
              stage:
                editModResult!.internalDetail.stages[
                  editModResult!.internalDetail.stages.length - 1
                ]?.stage ?? 'local_ac',
              decision: 'block',
              riskTags: editModResult!.internalDetail.riskTags,
              rawSnapshot: `${rawNextTitle}\n${rawNextContent}`.slice(0, 2000),
              detail: editModResult!.internalDetail as unknown as Record<string, unknown>,
              operatorId: null,
              createdAt: now,
            });
            await writeAudit(
              tx,
              auditActor,
              'block_forbidden_post_edit',
              'post',
              id,
              {
                message: '编辑帖子触发内容安全拦截',
                reasonSummary: editModResult!.internalDetail.reasonSummary,
                riskTags: editModResult!.internalDetail.riskTags,
              },
              now
            );
          });
          if (editModResult.shouldAlertAdmin) {
            const alertPromise = moderation.notifyHighRisk({
              result: editModResult,
              targetType: 'post',
              targetId: id,
              adminUrl: resolveAdminUrl(env, '/admin/review'),
            });
            if (hasExecutionCtx(c) || deps.waitUntil) {
              scheduleBackground(c, deps, alertPromise);
            } else {
              await alertPromise.catch((err) => console.error('[webhook]', err));
            }
          }
          return fail(
            c,
            ERROR_CODES.CONTENT_BLOCKED,
            editModResult.userMessage || '内容不符合社区规范，暂无法保存',
            400,
            editModResult.careNotice ? { careNotice: editModResult.careNotice } : undefined
          );
        }

        finalTitle = editModResult.sanitizedTitle.trim();
        finalContent = editModResult.sanitizedContent.trim();
        if (!finalTitle || !finalContent) {
          return fail(c, ERROR_CODES.CONTENT_BLOCKED, '内容不符合社区规范，暂无法保存', 400);
        }

        const requested = parsed.data.status ?? row.status;
        if (row.status === 'folded') {
          nextStatus = 'folded';
        } else if (row.status === 'pending' && requested === 'draft') {
          nextStatus = 'draft';
          nextReviewReason = row.reviewReason ?? '待人工审核';
        } else if (row.status === 'pending') {
          // Edits cannot release a moderation hold. Cancelling a plan keeps the hold.
          nextStatus = 'pending';
          if (parsed.data.status === 'draft' || parsed.data.status === 'published') nextScheduledAt = null;
        } else if (requested === 'draft') {
          nextStatus = 'draft';
          nextReviewReason = row.reviewReason;
        } else {
          const heldDraft = row.status === 'draft' && Boolean(row.reviewReason);
          nextStatus = hasReviewMedia || heldDraft || editModResult.postStatus === 'pending'
            ? 'pending' : requested === 'scheduled' ? 'scheduled' : 'published';
          if (requested !== 'scheduled') nextScheduledAt = null;
          nextReviewReason = nextStatus === 'pending'
            ? editModResult.internalDetail.reasonSummary || (hasReviewMedia ? '附带待审核图片' : row.reviewReason)
            : null;
        }
      }

      const shouldUpdateAllowList =
        parsed.data.visibility !== undefined || parsed.data.allowedUserIds !== undefined;
      let allowedUserIds: string[] = [];
      if (nextVisibility === 'selected' && shouldUpdateAllowList) {
        const targets = await resolveSelectedVisibilityTargets(
          c,
          db,
          parsed.data.allowedUserIds ?? [],
          user
        );
        if (!targets.ok) return targets.response;
        allowedUserIds = targets.ids;
      }

      /* 改为非公开时，仅迁移「本人上传且无其他活跃公开帖引用」的公开图片，防止跨用户劫持公开图 */
      const mediaIds = nextMediaIds;
      const mediaToMove: Array<{ id: string; r2Key: string; mimeType: string }> = [];
      if (nextVisibility !== 'public' && mediaIds.length > 0) {
        const assets = await db
          .select({
            id: mediaAssets.id,
            uploaderId: mediaAssets.uploaderId,
            r2Key: mediaAssets.r2Key,
            visibility: mediaAssets.visibility,
            status: mediaAssets.status,
            mimeType: mediaAssets.mimeType,
          })
          .from(mediaAssets)
          .where(inArray(mediaAssets.id, mediaIds));

        const candidateAssets = assets.filter(
          (a) =>
            a.uploaderId === user.id &&
            a.visibility === 'public' &&
            a.status !== 'blocked' &&
            a.r2Key.startsWith('approved/public/')
        );
        if (candidateAssets.length > 0) {
          const otherPublicRefs = await db
            .select({ mediaIds: posts.mediaIds })
            .from(posts)
            .where(
              and(
                ne(posts.id, id),
                isNull(posts.parentId),
                eq(posts.isDeleted, false),
                eq(posts.isArchived, false),
                eq(posts.visibility, 'public'),
                or(
                  ...candidateAssets.map(
                    (a) => sql`${posts.mediaIds} @> CAST(${JSON.stringify([a.id])} AS JSONB)`
                  )
                )
              )
            );
          const referencedIds = new Set<string>();
          for (const ref of otherPublicRefs) {
            if (Array.isArray(ref.mediaIds)) {
              for (const mid of ref.mediaIds) {
                if (typeof mid === 'string') referencedIds.add(mid);
              }
            }
          }
          for (const a of candidateAssets) {
            if (!referencedIds.has(a.id)) {
              mediaToMove.push({ id: a.id, r2Key: a.r2Key, mimeType: a.mimeType });
            }
          }
        }

        if (mediaToMove.length > 0 && typeof storage.moveApprovedObject !== 'function') {
          return fail(
            c,
            ERROR_CODES.VALIDATION_ERROR,
            '帖子附带的公开图片无法转为私密，请先删除图片后再修改可见范围',
            400
          );
        }
      }

      const movedMedia: Array<{ id: string; r2Key: string; safeMime?: AllowedUploadMime }> = [];
      const rollbackMovedMedia = async () => {
        for (let i = movedMedia.length - 1; i >= 0; i -= 1) {
          const mv = movedMedia[i]!;
          try {
            await storage.moveApprovedObject!(mv.r2Key, 'public', mv.safeMime);
          } catch (rbErr) {
            console.error('[post] moveApprovedObject rollback failed', {
              mediaId: mv.id,
              r2Key: mv.r2Key,
              error: rbErr instanceof Error ? rbErr.message : String(rbErr),
            });
          }
        }
      };

      for (const m of mediaToMove) {
        try {
          const safeMime: AllowedUploadMime | undefined = ALLOWED_UPLOAD_MIMES.has(m.mimeType)
            ? (m.mimeType as AllowedUploadMime)
            : undefined;
          const moved = await storage.moveApprovedObject!(m.r2Key, 'private', safeMime);
          movedMedia.push({ id: m.id, r2Key: moved.key, safeMime });
        } catch (err) {
          await rollbackMovedMedia();
          console.warn('[post] moveApprovedObject failed', {
            mediaId: m.id,
            error: err instanceof Error ? err.message : String(err),
          });
          return fail(
            c,
            ERROR_CODES.STORAGE_UNAVAILABLE,
            '图片转为私密失败，可见范围未修改，请稍后重试',
            503
          );
        }
      }

      const conflictedMedia: Array<{ id: string; r2Key: string; safeMime?: AllowedUploadMime }> = [];
      const requirePrivateMedia = nextVisibility !== 'public' || Boolean(row.blockIsPrivate);
      const updated = await db.transaction(async (tx) => {
        if (mediaIds.length > 0 && (nextVisibility === 'public' || parsed.data.mediaIds !== undefined)) {
          for (const mid of [...new Set(mediaIds)].sort()) {
            await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`media-vis:${mid}`}))`);
          }
          const lockedMediaRows = await tx
            .select({
              id: mediaAssets.id,
              uploaderId: mediaAssets.uploaderId,
              visibility: mediaAssets.visibility,
              status: mediaAssets.status,
            })
            .from(mediaAssets)
            .where(inArray(mediaAssets.id, mediaIds));
          if (lockedMediaRows.length !== mediaIds.length) {
            throw new Error('MEDIA_STATE_CHANGED');
          }
          for (const m of lockedMediaRows) {
            if (m.status === 'blocked' || m.status === 'quarantine') {
              throw new Error('MEDIA_STATE_CHANGED');
            }
            if (parsed.data.mediaIds !== undefined && m.uploaderId !== user.id) {
              throw new Error('MEDIA_STATE_CHANGED');
            }
            if (requirePrivateMedia && m.visibility !== 'private' && !movedMedia.some((mv) => mv.id === m.id)) {
              throw new Error('MEDIA_VISIBILITY_CHANGED');
            }
          }
        }

        const shouldUnpin = nextVisibility !== 'public' || nextStatus !== 'published';
        const res = await tx
          .update(posts)
          .set({
            title: finalTitle,
            content: finalContent,
            slug: nextSlug,
            seriesName: nextSeriesName,
            scheduledAt: nextStatus === 'scheduled' || nextStatus === 'pending' ? nextScheduledAt : null,
            tocEnabled: nextTocEnabled,
            customSeo: nextCustomSeo,
            mediaIds: nextMediaIds,
            visibility: nextVisibility,
            status: nextStatus,
            reviewReason: nextReviewReason,
            ...(shouldUnpin ? { isPinned: false } : {}),
            updatedAt: now,
          })
          .where(
            and(
              eq(posts.id, id),
              eq(posts.authorId, user.id),
              isNull(posts.parentId),
              eq(posts.isDeleted, false),
              eq(posts.isArchived, false),
              eq(posts.status, row.status),
              sql`date_trunc('milliseconds', ${posts.updatedAt}) = ${row.updatedAt.toISOString()}::timestamptz`
            )
          )
          .returning({ id: posts.id });

        if (res.length === 0) return false;

        if (parsed.data.tags !== undefined) {
          await syncPostTags(tx, id, parsed.data.tags);
        } else if (nextStatus !== row.status || nextVisibility !== row.visibility) {
          await refreshPostTagCounts(tx, id);
        }
        if (nextStatus === 'published' && !row.publishedAt) {
          await recordFirstPublication(tx, id, now);
        }
        if (finalTitle !== row.title || finalContent !== row.content || parsed.data.revisionSummary) {
          await savePostRevision(tx, {
            postId: id,
            editorId: user.id,
            title: finalTitle,
            content: finalContent,
            summary: parsed.data.revisionSummary || '编辑更新',
            now,
          });
        }

        if (shouldUnpin) {
          await tx
            .delete(pinnedItems)
            .where(and(eq(pinnedItems.targetType, 'post'), eq(pinnedItems.targetId, id)));
        }

        if (shouldUpdateAllowList) {
          await tx.delete(postVisibilityAllow).where(eq(postVisibilityAllow.postId, id));
          if (nextVisibility === 'selected' && allowedUserIds.length > 0) {
            const validTargets = await tx
              .select({ id: users.id })
              .from(users)
              .where(inArray(users.id, allowedUserIds));
            if (validTargets.length !== allowedUserIds.length) {
              throw new Error('SELECTED_VISIBILITY_TARGETS_CHANGED');
            }
            await tx
              .insert(postVisibilityAllow)
              .values(validTargets.map((u) => ({ postId: id, userId: u.id })))
              .onConflictDoNothing();
          }
        }

        for (const mv of [...movedMedia].sort((a, b) => a.id.localeCompare(b.id))) {
          await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`media-vis:${mv.id}`}))`);
          const otherPublicRefs = await tx
            .select({ id: posts.id })
            .from(posts)
            .where(
              and(
                ne(posts.id, id),
                isNull(posts.parentId),
                eq(posts.isDeleted, false),
                eq(posts.isArchived, false),
                eq(posts.visibility, 'public'),
                sql`${posts.mediaIds} @> CAST(${JSON.stringify([mv.id])} AS JSONB)`
              )
            )
            .limit(1);
          if (otherPublicRefs.length > 0) {
            conflictedMedia.push(mv);
            continue;
          }
          await tx
            .update(mediaAssets)
            .set({ r2Key: mv.r2Key, visibility: 'private', updatedAt: now })
            .where(and(eq(mediaAssets.id, mv.id), eq(mediaAssets.uploaderId, user.id)));
        }

        if (editModResult) {
          await tx.insert(moderationLogs).values({
            id: randomId('mod'),
            targetType: 'post',
            targetId: id,
            stage:
              editModResult.internalDetail.stages[
                editModResult.internalDetail.stages.length - 1
              ]?.stage ?? 'local_ac',
            decision: editModResult.decision,
            riskTags: editModResult.internalDetail.riskTags,
            rawSnapshot: `${rawNextTitle}\n${rawNextContent}`.slice(0, 2000),
            detail: editModResult.internalDetail as unknown as Record<string, unknown>,
            operatorId: null,
            createdAt: now,
          });
        }

        await writeAudit(
          tx,
          auditActor,
          isContentEdit ? 'edit_post' : 'update_post_visibility',
          'post',
          id,
          {
            message: isContentEdit
              ? `编辑帖子《${finalTitle.slice(0, 24)}》`
              : `将《${String(row.title || '').slice(0, 24)}》可见范围改为 ${nextVisibility}`,
            visibility: nextVisibility,
            status: nextStatus,
            allowedCount: allowedUserIds.length,
            movedMedia: movedMedia.length,
          },
          now
        );
        return true;
      }).catch(async (err) => {
        await rollbackMovedMedia();
        if (err instanceof Error && err.message === 'SELECTED_VISIBILITY_TARGETS_CHANGED') {
          return 'targets_changed' as const;
        }
        if (err instanceof Error && err.message === 'MEDIA_VISIBILITY_CHANGED') {
          return 'media_visibility_changed' as const;
        }
        if (err instanceof Error && err.message === 'MEDIA_STATE_CHANGED') {
          return 'media_state_changed' as const;
        }
        throw err;
      });

      if (updated === 'targets_changed') {
        return fail(c, ERROR_CODES.VALIDATION_ERROR, '指定可见范围包含无效或已变更的用户，请重新选择', 400);
      }
      if (updated === 'media_visibility_changed') {
        return fail(c, ERROR_CODES.VALIDATION_ERROR, '附件图片可见范围已变更，请重新选择后重试', 400);
      }
      if (updated === 'media_state_changed') {
        return fail(c, ERROR_CODES.MEDIA_NOT_READY, '附件图片状态已变更，请刷新后重试', 400);
      }
      if (!updated) {
        await rollbackMovedMedia();
        return fail(c, ERROR_CODES.CONFLICT, '帖子状态已变更，请刷新后重试', 409);
      }

      if (editModResult?.shouldAlertAdmin) {
        const alertPromise = moderation.notifyHighRisk({
          result: editModResult,
          targetType: 'post',
          targetId: id,
          adminUrl: resolveAdminUrl(env, '/admin/review'),
        });
        if (hasExecutionCtx(c) || deps.waitUntil) {
          scheduleBackground(c, deps, alertPromise);
        } else {
          await alertPromise.catch((err) => console.error('[webhook]', err));
        }
      }

      if (conflictedMedia.length > 0) {
        for (const mv of conflictedMedia) {
          try {
            await storage.moveApprovedObject!(mv.r2Key, 'public', mv.safeMime);
          } catch (rbErr) {
            console.error('[post] moveApprovedObject conflict rollback failed', {
              mediaId: mv.id,
              r2Key: mv.r2Key,
              error: rbErr instanceof Error ? rbErr.message : String(rbErr),
            });
          }
        }
      }

      if (nextStatus === 'published' && !row.publishedAt) {
        scheduleBackground(c, deps, deliverPublication(db, id, {
          kv, now, mailSender: deps.mailSender, siteOrigin: env.SITE_ORIGIN || new URL(c.req.url).origin, fetchFn: deps.fetchFn,
        }));
      }
      if (row.visibility !== nextVisibility || row.status !== nextStatus) {
        await invalidateBlocksCache(kv);
      }

      return ok(c, {
        id,
        title: finalTitle,
        content: finalContent,
        mediaIds: nextMediaIds,
        visibility: nextVisibility,
        status: nextStatus,
        allowedCount: allowedUserIds.length,
      });
    })

    /* 作者删除自己的帖子（软删除，连同评论与置顶记录一并下架） */
    .delete('/post', async (c) => {
      const user = c.get('user');
      if (!user) return fail(c, ERROR_CODES.UNAUTHORIZED, '请先登录', 401);

      const nowMs = deps.now ? deps.now() : Date.now();
      const rl = await checkRouteRateLimit(kv, 'delete_own_post', user.id, 20, 60_000, nowMs);
      if (!rl.allowed) {
        c.header('Retry-After', String(rl.retryAfterSec));
        return fail(c, ERROR_CODES.RATE_LIMITED, '操作过于频繁，请稍后再试', 429);
      }

      const parsed = await parseJsonBody(c, deletePostSchema);
      if (!parsed.ok) return parsed.response;
      const { id } = parsed.data;

      const rows = await db
        .select({
          id: posts.id,
          authorId: posts.authorId,
          blockId: posts.blockId,
          title: posts.title,
          visibility: posts.visibility,
          status: posts.status,
          isAnonymous: posts.isAnonymous,
          isDeleted: posts.isDeleted,
          isArchived: posts.isArchived,
          mediaIds: posts.mediaIds,
          blockIsPrivate: blocks.isPrivate,
          authorIsBanned: users.isBanned,
          authorBannedUntil: users.bannedUntil,
        })
        .from(posts)
        .leftJoin(users, eq(users.id, posts.authorId))
        .leftJoin(blocks, eq(blocks.id, posts.blockId))
        .where(and(eq(posts.id, id), isNull(posts.parentId)))
        .limit(1);

      const row = rows[0];
      if (!row) return fail(c, ERROR_CODES.NOT_FOUND, '帖子不存在或已删除', 404);
      if (row.authorId !== user.id) {
        const canSee =
          !row.isDeleted &&
          (!isEffectivelyBanned(row.authorIsBanned, row.authorBannedUntil, nowMs) || hasPerm(user.permissions, PERM.MODERATE_POST)) &&
          (await canUserSeePost(db, row, toAuthCtx(user)));
        if (!canSee) {
          return fail(c, ERROR_CODES.NOT_FOUND, '帖子不存在或已删除', 404);
        }
        return fail(c, ERROR_CODES.FORBIDDEN, '只能删除自己发布的帖子', 403);
      }
      if (row.isDeleted) return ok(c, { deleted: true, id, alreadyDeleted: true });

      const { config } = await getCachedSiteConfigRow(db, kv);
      const now = new Date(nowMs);
      const auditActor = row.isAnonymous
        ? { id: null, name: '匿名用户' }
        : { id: user.id, name: user.name };

      const deleted = await db.transaction(async (tx) => {
        const res = await tx
          .update(posts)
          .set({ isDeleted: true, isPinned: false, updatedAt: now })
          .where(
            and(
              eq(posts.id, id),
              eq(posts.authorId, user.id),
              isNull(posts.parentId),
              eq(posts.isDeleted, false)
            )
          )
          .returning({ id: posts.id, status: posts.status, publishedAt: posts.publishedAt });
        if (res.length === 0) return false;
        const wasPublished = res[0]!.publishedAt != null || res[0]!.status === 'published';
        await refreshPostTagCounts(tx, id, undefined, now);

        await tx
          .update(posts)
          .set({ isDeleted: true, updatedAt: now })
          .where(and(eq(posts.parentId, id), eq(posts.isDeleted, false)));

        await tx
          .delete(pinnedItems)
          .where(and(eq(pinnedItems.targetType, 'post'), eq(pinnedItems.targetId, id)));

        if (wasPublished && isPluginEnabled(config, 'levels')) {
          // Legacy posts earned EXP by default. New posts explicitly record a skipped
          // award at publication or first approval, even across plugin toggles.
          const uRows = await tx
            .select({ id: users.id, role: users.role, exp: users.exp })
            .from(users)
            .where(and(
              eq(users.id, user.id),
              sql`COALESCE((SELECT ${publicationOutbox.expAwarded} FROM ${publicationOutbox} WHERE ${publicationOutbox.id} = ${id}), NOT EXISTS (
                SELECT 1 FROM ${auditLogs}
                WHERE ${auditLogs.targetId} = ${id} AND ${auditLogs.targetType} = 'post'
                  AND ${auditLogs.action} = 'create_post' AND ${auditLogs.detail}->>'expAwarded' = 'false'
              ) AND NOT EXISTS (
                SELECT 1 FROM ${moderationLogs}
                WHERE ${moderationLogs.targetId} = ${id} AND ${moderationLogs.targetType} = 'post'
                  AND ${moderationLogs.stage} = 'human' AND ${moderationLogs.decision} = 'approve'
                  AND ${moderationLogs.detail}->>'expAwarded' = 'false'
              ))`,
            ))
            .for('update')
            .limit(1);
          const uRow = uRows[0];
          if (uRow) {
            const nextExp = Math.max(0, Number(uRow.exp ?? 0) - POST_EXP_REWARD);
            const nextLevel = computeLevelFromExp(nextExp);
            const nextColor = computeNameColor(uRow.role, nextLevel);
            await tx
              .update(users)
              .set({ exp: nextExp, level: nextLevel, nameColor: nextColor, updatedAt: now })
              .where(eq(users.id, user.id));
          }
        }

        await writeAudit(
          tx,
          auditActor,
          'delete_own_post',
          'post',
          id,
          { message: `删除自己的帖子《${String(row.title || '').slice(0, 24)}》` },
          now
        );
        return true;
      });

      if (!deleted) {
        return fail(c, ERROR_CODES.CONFLICT, '帖子状态已变更，请刷新后重试', 409);
      }

      if (Array.isArray(row.mediaIds) && row.mediaIds.length > 0) {
        await reclaimOrphanPostMedia(db, storage, id, row.mediaIds).catch((err) => {
          console.warn('[post] reclaimOrphanPostMedia failed', {
            postId: id,
            error: err instanceof Error ? err.message : String(err),
          });
        });
      }

      await invalidateBlocksCache(kv);
      return ok(c, { deleted: true, id });
    })

    .get('/post/comments', async (c) => {
      const user = c.get('user');
      const parsed = parseQuery(c, getCommentsQuerySchema);
      if (!parsed.ok) return parsed.response;

      const postId = (parsed.data.postId || parsed.data.id || '').trim();
      const parentRows = await db
        .select({
          id: posts.id,
          authorId: posts.authorId,
          blockId: posts.blockId,
          visibility: posts.visibility,
          status: posts.status,
          isDeleted: posts.isDeleted,
          isArchived: posts.isArchived,
          mediaIds: posts.mediaIds,
          blockIsPrivate: blocks.isPrivate,
          authorIsBanned: users.isBanned,
          authorBannedUntil: users.bannedUntil,
        })
        .from(posts)
        .leftJoin(users, eq(users.id, posts.authorId))
        .leftJoin(blocks, eq(blocks.id, posts.blockId))
        .where(and(eq(posts.id, postId), isNull(posts.parentId)))
        .limit(1);

      const nowMs = deps.now ? deps.now() : Date.now();
      const nowDate = new Date(nowMs);
      const parent = parentRows[0];
      const canBypassBan = Boolean(
        user && (user.id === parent?.authorId || hasPerm(user.permissions, PERM.MODERATE_POST))
      );
      if (
        !parent ||
        (isEffectivelyBanned(parent.authorIsBanned, parent.authorBannedUntil, nowMs) && !canBypassBan) ||
        !(await canUserSeePost(db, parent, toAuthCtx(user)))
      ) {
        return fail(c, ERROR_CODES.NOT_FOUND, '原帖不存在或无权查看', 404);
      }

      const limit = parsed.data.limit ?? 20;
      const offset = parsed.data.offset ?? 0;

      const commentCond = and(
        eq(posts.parentId, postId),
        eq(posts.isDeleted, false),
        eq(posts.isArchived, false),
        eq(posts.status, 'published'),
        isNotEffectivelyBannedSql(nowDate)
      );

      // A root page contains bounded previews. Each thread can then page
      // independently, without a busy thread crowding out its neighbours.
      const { rootId } = parsed.data;
      const replyOffset = rootId ? parsed.data.replyOffset ?? 0 : 0;
      const replyLimit = rootId ? 100 : 10;
      const [countRows, rows] = await Promise.all([
        db
          .select({ c: sql<number>`COUNT(*)::int` })
          .from(posts)
          .innerJoin(users, eq(users.id, posts.authorId))
          .where(and(commentCond, hasLiveRootCommentSql(postId, nowDate))),
        db
          .select(COMMENT_SELECT_FIELDS)
          .from(posts)
          .innerJoin(users, eq(users.id, posts.authorId))
          .where(and(commentCond, isNull(posts.replyToId), rootId ? eq(posts.id, rootId) : undefined))
          .orderBy(asc(posts.createdAt), asc(posts.id))
          .limit(limit + 1)
          .offset(rootId ? 0 : offset),
      ]);

      const hasMore = rows.length > limit;
      const sliced = hasMore ? rows.slice(0, limit) : rows;
      const total = Number(countRows[0]?.c ?? 0);
      const nextOffset = hasMore && offset + sliced.length <= 2000 ? offset + sliced.length : null;

      const pageRootIds = sliced.map(r => r.id);
      const replyRows: CommentQueryRow[] = [];
      if (pageRootIds.length) {
        const ranked = db
          .select({
            ...COMMENT_SELECT_FIELDS,
            position: sql<number>`row_number() over (
              partition by coalesce(${posts.rootCommentId}, ${posts.replyToId})
              order by ${posts.createdAt}, ${posts.id}
            )`.as('reply_position'),
          })
          .from(posts)
          .innerJoin(users, eq(users.id, posts.authorId))
          .where(and(
            commentCond,
            isNotNull(posts.replyToId),
            or(
              inArray(posts.rootCommentId, pageRootIds),
              and(isNull(posts.rootCommentId), inArray(posts.replyToId, pageRootIds))
            )
          ))
          .as('ranked_replies');
        const page = await db.select().from(ranked)
          .where(sql`${ranked.position} > ${replyOffset} AND ${ranked.position} <= ${replyOffset + replyLimit + 1}`)
          .orderBy(asc(ranked.createdAt), asc(ranked.id));
        replyRows.push(...page);
      }

      const rowById = new Map<string, CommentQueryRow>();
      for (const r of sliced) rowById.set(r.id, r);
      for (const r of replyRows) rowById.set(r.id, r);
      const missingTargets = [...new Set(replyRows.map(r => r.replyToId)
        .filter((id): id is string => Boolean(id && !rowById.has(id))))];
      if (missingTargets.length) {
        const targets = await db.select(COMMENT_SELECT_FIELDS).from(posts)
          .innerJoin(users, eq(users.id, posts.authorId))
          .where(and(commentCond, inArray(posts.id, missingTargets)));
        for (const target of targets) rowById.set(target.id, target);
      }

      const customTitleMap = await loadCustomTitlesForUsers(
        db,
        [...sliced, ...replyRows].map((r) => r.authorId),
      );

      const rootIdSet = new Set(pageRootIds);
      const rootIdOf = (r: CommentQueryRow): string => {
        if (r.rootCommentId && rootIdSet.has(r.rootCommentId)) {
          return r.rootCommentId;
        }
        let cur = r;
        const seen = new Set<string>([r.id]);
        for (let depth = 0; depth < 20; depth += 1) {
          if (!cur.replyToId) return cur.id;
          const parentRow = rowById.get(cur.replyToId);
          if (!parentRow || seen.has(parentRow.id)) return cur.id;
          seen.add(parentRow.id);
          cur = parentRow;
        }
        return cur.id;
      };

      const repliesByRoot = new Map<string, ReturnType<typeof toCommentDto>[]>();
      const revealAnonymousAuthor = Boolean(user && isSiteOwner(user.role));
      for (const r of replyRows) {
        const rootId = rootIdOf(r);
        if (!rootIdSet.has(rootId) || rootId === r.id) continue;
        const target = rowById.get(r.replyToId ?? '');
        const replyToName = target
          ? target.isAnonymous
            ? '匿名用户'
            : target.authorName || '用户'
          : null;
        const list = repliesByRoot.get(rootId) ?? [];
        list.push(toCommentDto(r, postId, replyToName, customTitleMap, revealAnonymousAuthor));
        repliesByRoot.set(rootId, list);
      }

      const items = sliced.map((r) => ({
        ...toCommentDto(r, postId, null, customTitleMap, revealAnonymousAuthor),
        replies: (repliesByRoot.get(r.id) ?? []).slice(0, replyLimit),
        nextReplyOffset: (repliesByRoot.get(r.id)?.length ?? 0) > replyLimit
          ? replyOffset + replyLimit : null,
      }));

      return ok(c, {
        items,
        total,
        hasMore: nextOffset !== null,
        nextOffset,
      });
    })

    .post('/post/comments', async (c) => {
      const user = c.get('user');
      if (!user) return fail(c, ERROR_CODES.UNAUTHORIZED, '请先登录后再发表评论', 401);
      if (!hasPerm(user.permissions, PERM.CREATE_COMMENT)) {
        return fail(c, ERROR_CODES.FORBIDDEN, '暂无评论权限', 403);
      }

      const nowMs = deps.now ? deps.now() : Date.now();
      const rl = await checkRouteRateLimit(kv, 'create_comment', user.id, 20, 60_000, nowMs);
      if (!rl.allowed) {
        c.header('Retry-After', String(rl.retryAfterSec));
        return fail(c, ERROR_CODES.RATE_LIMITED, '评论过于频繁，请稍后再试', 429);
      }

      const parsed = await parseJsonBody(c, createCommentSchema);
      if (!parsed.ok) return parsed.response;
      const postId = parsed.data.postId;
      const rawContent = sanitizeTextInput(parsed.data.content);
      if (!rawContent || rawContent.length > 1000) {
        return fail(c, ERROR_CODES.INVALID_INPUT, '评论内容需为 1–1000 个字符', 400);
      }

      const [{ config }, parent] = await Promise.all([
        getCachedSiteConfigRow(db, kv),
        findVisiblePublishedPost(db, postId, user, new Date(nowMs)),
      ]);
      if (!parent) {
        return fail(c, ERROR_CODES.NOT_FOUND, '原帖不存在或不可评论', 404);
      }

      /* 回复目标必须是同一帖子下未删除、已发布的评论 */
      const replyToId = parsed.data.replyToId ?? null;
      let replyTarget: {
        id: string;
        rootCommentId: string | null;
        authorId: string;
        isAnonymous: boolean;
        authorName: string | null;
      } | null = null;
      if (replyToId) {
        const targetRows = await db
          .select({
            id: posts.id,
            parentId: posts.parentId,
            replyToId: posts.replyToId,
            rootCommentId: posts.rootCommentId,
            authorId: posts.authorId,
            isAnonymous: posts.isAnonymous,
            isDeleted: posts.isDeleted,
            isArchived: posts.isArchived,
            status: posts.status,
            authorName: users.name,
            authorIsBanned: users.isBanned,
            authorBannedUntil: users.bannedUntil,
          })
          .from(posts)
          .innerJoin(users, eq(users.id, posts.authorId))
          .where(eq(posts.id, replyToId))
          .limit(1);

        const target = targetRows[0];
        if (
          !target ||
          target.parentId !== postId ||
          target.isDeleted ||
          target.isArchived ||
          target.status !== 'published' ||
          isEffectivelyBanned(target.authorIsBanned, target.authorBannedUntil, nowMs)
        ) {
          return fail(c, ERROR_CODES.NOT_FOUND, '回复的评论不存在或已删除', 404);
        }
        if (target.rootCommentId) {
          const [rootRow] = await db
            .select({
              id: posts.id,
              isDeleted: posts.isDeleted,
              isArchived: posts.isArchived,
              status: posts.status,
              authorIsBanned: users.isBanned,
              authorBannedUntil: users.bannedUntil,
            })
            .from(posts)
            .innerJoin(users, eq(users.id, posts.authorId))
            .where(and(eq(posts.id, target.rootCommentId), eq(posts.parentId, postId), isNull(posts.replyToId)))
            .limit(1);
          if (
            !rootRow ||
            rootRow.isDeleted ||
            rootRow.isArchived ||
            rootRow.status !== 'published' ||
            isEffectivelyBanned(rootRow.authorIsBanned, rootRow.authorBannedUntil, nowMs)
          ) {
            return fail(c, ERROR_CODES.NOT_FOUND, '回复的评论不存在或已删除', 404);
          }
        }
        replyTarget = {
          id: target.id,
          rootCommentId: target.rootCommentId ?? (target.replyToId ? null : target.id),
          authorId: target.authorId,
          isAnonymous: target.isAnonymous,
          authorName: target.authorName,
        };
      }
      if (parent.blockIsPrivate && !canManageAllBlocks(user.permissions, user.role)) {
        const bmRows = await db
          .select({ permissions: blockMembers.permissions })
          .from(blockMembers)
          .where(and(eq(blockMembers.blockId, parent.blockId!), eq(blockMembers.userId, user.id)))
          .limit(1);
        if (!bmRows[0] || !hasBlockPerm(bmRows[0].permissions, BLOCK_PERM.POST)) {
          return fail(c, ERROR_CODES.FORBIDDEN, '无权在该私密板块发表评论', 403);
        }
      }

      if (parsed.data.isAnonymous === true && !config.allowAnonymous) {
        return fail(c, ERROR_CODES.FORBIDDEN, '匿名回复已关闭，回复未发布', 403);
      }
      const isAnon = parsed.data.isAnonymous === true;
      const cmtAuditActor = isAnon
        ? { id: null, name: '匿名用户' }
        : { id: user.id, name: user.name };
      const now = new Date(nowMs);
      const rules = await loadEnabledForbiddenWords(db, kv);

      const modResult = await moderation.moderateContent({
        targetType: 'comment',
        content: rawContent,
        userId: user.id,
        isAnonymous: isAnon,
        isSensitiveBlock: Boolean(parent.blockIsAnonymous),
        nightGuardOnlyAnonAndSensitive: true,
        bypassModeHold: hasPerm(user.permissions, PERM.MODERATE_POST),
        mode: config.moderationMode,
        nightGuardWindow: config.nightGuardWindow,
        ownSiteHostname: resolveOwnSiteHostname(env, c.req.url),
        forbiddenWords: rules,
        now,
      });

      if (modResult.decision === 'block') {
        await db.transaction(async (tx) => {
          await tx.insert(moderationLogs).values({
            id: randomId('mod'),
            targetType: 'comment',
            targetId: 'blocked_submission',
            stage:
              modResult.internalDetail.stages[modResult.internalDetail.stages.length - 1]?.stage ??
              'local_ac',
            decision: 'block',
            riskTags: modResult.internalDetail.riskTags,
            rawSnapshot: rawContent.slice(0, 1000),
            detail: modResult.internalDetail as unknown as Record<string, unknown>,
            operatorId: null,
            createdAt: now,
          });
          await writeAudit(
            tx,
            cmtAuditActor,
            'block_forbidden_comment',
            'post',
            postId,
            {
              message: '评论触发内容安全拦截',
              reasonSummary: modResult.internalDetail.reasonSummary,
              riskTags: modResult.internalDetail.riskTags,
            },
            now
          );
        });
        if (modResult.shouldAlertAdmin) {
          const alertPromise = moderation.notifyHighRisk({
            result: modResult,
            targetType: 'comment',
            adminUrl: resolveAdminUrl(env, '/admin/review'),
          });
          if (hasExecutionCtx(c) || deps.waitUntil) {
            scheduleBackground(c, deps, alertPromise);
          } else {
            await alertPromise.catch((err) => console.error('[webhook]', err));
          }
        }
        return fail(
          c,
          ERROR_CODES.CONTENT_BLOCKED,
          modResult.userMessage || '评论疑似包含不当信息，暂无法发布',
          400,
          modResult.careNotice ? { careNotice: modResult.careNotice } : undefined
        );
      }

      const finalContent = modResult.sanitizedContent.trim();
      if (!finalContent) {
        return fail(c, ERROR_CODES.CONTENT_BLOCKED, '评论疑似包含不当信息，暂无法发布', 400);
      }

      const commentStatus: Exclude<PostStatus, 'folded'> =
        modResult.postStatus === 'pending' ? 'pending' : 'published';
      const cid = randomId('c');

      const txResult = await db.transaction(async (tx) => {
        const aliveParent = await tx
          .select({ id: posts.id })
          .from(posts)
          .where(
            and(
              eq(posts.id, postId),
              isNull(posts.parentId),
              eq(posts.isDeleted, false),
              eq(posts.isArchived, false),
              eq(posts.status, 'published')
            )
          )
          .for('update')
          .limit(1);

        if (aliveParent.length === 0) return { inserted: false as const, expResult: null };

        await tx.insert(posts).values({
          id: cid,
          authorId: user.id,
          blockId: parent.blockId,
          parentId: postId,
          replyToId: replyTarget?.id ?? null,
          rootCommentId: replyTarget ? (replyTarget.rootCommentId ?? replyTarget.id) : null,
          title: '',
          content: finalContent,
          mediaIds: [],
          pollJson: null,
          isAnonymous: isAnon,
          visibility: 'public',
          isPinned: false,
          status: commentStatus,
          reviewReason:
            commentStatus === 'pending' ? modResult.internalDetail.reasonSummary : null,
          likeCount: 0,
          commentCount: 0,
          reportCount: 0,
          isDeleted: false,
          isArchived: false,
          createdAt: now,
          updatedAt: now,
        });

        let expResult: Awaited<ReturnType<typeof bumpUserExp>> = null;
        if (commentStatus === 'published') {
          await tx
            .update(posts)
            .set({
              commentCount: sql`${posts.commentCount} + 1`,
              updatedAt: now,
            })
            .where(eq(posts.id, postId));

          expResult = await bumpUserExp(tx, user.id, COMMENT_EXP_REWARD, {
            now, levelsEnabled: isPluginEnabled(config, 'levels'),
          });
        }

        if (commentStatus === 'pending') {
          for (const st of modResult.internalDetail.stages) {
            await tx.insert(moderationLogs).values({
              id: randomId('mod'),
              targetType: 'comment',
              targetId: cid,
              stage: st.stage,
              decision: st.decision,
              riskTags: st.riskTags,
              rawSnapshot: rawContent.slice(0, 1000),
              detail: {
                ...st.detail,
                reasonSummary: modResult.internalDetail.reasonSummary,
                appliedMode: modResult.internalDetail.appliedMode,
                modeReason: modResult.internalDetail.modeReason,
              },
              operatorId: null,
              createdAt: now,
            });
          }
        }

        await writeAudit(
          tx,
          cmtAuditActor,
          commentStatus === 'pending' ? 'submit_review_comment' : 'create_comment',
          'post',
          cid,
          { message: `发表评论至帖子 ${postId}`, postId, status: commentStatus },
          now
        );
        return { inserted: true as const, expResult };
      });

      if (!txResult.inserted) {
        return fail(c, ERROR_CODES.NOT_FOUND, '原帖不存在或不可评论', 404);
      }
      const expResult = txResult.expResult;

      if (commentStatus === 'published') {
        const siteOrigin = env.SITE_ORIGIN || new URL(c.req.url).origin;
        const postUrl = `${siteOrigin.replace(/\/+$/, '')}/post/${postId}`;
        const isPublicPost = parent.visibility === 'public' && !parent.blockIsPrivate;
        const hookPromise = isPublicPost
          ? dispatchRuntimeWebhooks(
              db,
              'post.commented',
              { postId, commentId: cid, authorName: isAnon ? '匿名用户' : user.name },
              { fetchFn: deps.fetchFn, lookupFn: deps.dnsLookup },
            )
          : Promise.resolve();
        const notifyUserId = replyTarget?.authorId ?? parent.authorId;
        const mailNotifyPromise = (async () => {
          if (!deps.mailSender?.enabled || !notifyUserId || notifyUserId === user.id) return;
          const [recipient] = await db
            .select({ email: users.email, emailVerified: users.emailVerified, emailNotifyReply: users.emailNotifyReply })
            .from(users)
            .where(eq(users.id, notifyUserId))
            .limit(1);
          if (recipient?.email && recipient.emailVerified && recipient.emailNotifyReply) {
            await deps.mailSender.send({
              to: recipient.email,
              subject: `[${config.siteName}] ${isAnon ? '匿名用户' : user.name} 回复了你`,
              text: `${finalContent.slice(0, 200)}\n\n查看详情：${postUrl}`,
            });
          }
        })();
        if (hasExecutionCtx(c) || deps.waitUntil) {
          scheduleBackground(c, deps, Promise.allSettled([hookPromise, mailNotifyPromise]));
        } else {
          void Promise.allSettled([hookPromise, mailNotifyPromise]);
        }
      }

      /* 回复提醒：仅在评论已发布时通知被回复者，防止待审核评论未经审核直接送达收件箱 */
      if (commentStatus === 'published' && replyTarget && replyTarget.authorId !== user.id) {
        await db
          .insert(notifications)
          .values({
            id: randomId('ntf'),
            userId: replyTarget.authorId,
            actorId: isAnon ? null : user.id,
            type: 'reply',
            title: `${isAnon ? '匿名用户' : user.name} 回复了你的评论`,
            body: finalContent.slice(0, 120),
            link: `/post/${postId}`,
            isRead: false,
            createdAt: now,
          })
          .catch(() => {});
      }

      if (modResult.shouldAlertAdmin) {
        const alertPromise = moderation.notifyHighRisk({
          result: modResult,
          targetType: 'comment',
          targetId: cid,
          adminUrl: resolveAdminUrl(env, '/admin/review'),
        });
        if (hasExecutionCtx(c) || deps.waitUntil) {
          scheduleBackground(c, deps, alertPromise);
        } else {
          await alertPromise.catch((err) => console.error('[webhook]', err));
        }
      }

      const nextLevel = expResult ? expResult.level : user.level;
      const nextColor = expResult ? expResult.nameColor : computeNameColor(user.role, nextLevel);
      const titles = resolveUserTitles({
        level: nextLevel,
        role: user.role,
        specialTitle: user.specialTitle,
        badge: user.badge,
      });

      const author = isAnon
        ? {
            id: null,
            name: '匿名用户',
            nameColor: null,
            avatarUrl: null,
            badge: null,
            level: null,
            levelTitle: null,
            specialTitle: null,
            titles: [] as string[],
            customTitles: [] as CustomTitleBadge[],
            isVerified: false,
            isAnonymous: true,
            realName: isSiteOwner(user.role) ? user.name : null,
          }
        : {
            id: user.id,
            name: user.name,
            nameColor: nextColor,
            avatarUrl: user.avatarUrl ?? null,
            badge: user.badge,
            level: titles.level,
            levelTitle: titles.levelTitle,
            specialTitle: titles.specialTitle,
            titles: titles.titles,
            isVerified: Boolean(user.isVerified),
            customTitles: user.customTitles,
            isAnonymous: false,
            realName: null,
          };

      const commentDto = {
        id: cid,
        postId,
        content: finalContent,
        author,
        authorId: author.id,
        authorName: author.name,
        authorRole: isAnon ? null : user.role,
        authorLevel: author.level,
        authorNameColor: author.nameColor,
        authorAvatarUrl: author.avatarUrl,
        authorSpecialTitle: author.specialTitle,
        authorCustomTitles: author.customTitles,
        isAnonymous: author.isAnonymous,
        /** 仅站长下发：匿名评论真实作者昵称 */
        authorRealName: author.realName ?? null,
        status: commentStatus,
        replyToId: replyTarget?.id ?? null,
        replyToName: replyTarget
          ? replyTarget.isAnonymous
            ? '匿名用户'
            : replyTarget.authorName || '用户'
          : null,
        createdAt: now.toISOString(),
      };

      return ok(c, {
        id: commentDto.id,
        comment: commentDto,
        status: commentStatus,
        message: modResult.userMessage,
        careNotice: modResult.careNotice,
      });
    })

    .post('/like', async (c) => {
      const user = c.get('user');
      if (!user) return fail(c, ERROR_CODES.UNAUTHORIZED, '请先登录', 401);
      if (!hasPerm(user.permissions, PERM.LIKE_CONTENT)) {
        return fail(c, ERROR_CODES.FORBIDDEN, '暂无点赞权限', 403);
      }

      const nowMs = deps.now ? deps.now() : Date.now();
      const rl = await checkRouteRateLimit(kv, 'like', user.id, 60, 60_000, nowMs);
      if (!rl.allowed) {
        c.header('Retry-After', String(rl.retryAfterSec));
        return fail(c, ERROR_CODES.RATE_LIMITED, '操作过于频繁，请稍后再试', 429);
      }

      const parsed = await parseJsonBody(c, toggleLikeSchema);
      if (!parsed.ok) return parsed.response;
      const postId = (parsed.data.id || parsed.data.targetId || '').trim();

      const target = await findVisiblePublishedPost(db, postId, user, new Date(nowMs));
      if (!target) return fail(c, ERROR_CODES.NOT_FOUND, '目标帖子不存在或无权操作', 404);

      const now = new Date(nowMs);
      const result = await db.transaction(async (tx) => {
        const deleted = await tx
          .delete(postLikes)
          .where(
            and(
              eq(postLikes.userId, user.id),
              eq(postLikes.targetType, 'post'),
              eq(postLikes.targetId, postId)
            )
          )
          .returning({ targetId: postLikes.targetId });

        let liked = false;
        let newlyLiked = false;
        if (deleted.length > 0) {
          await tx
            .update(posts)
            .set({ likeCount: sql`GREATEST(0, ${posts.likeCount} - 1)` })
            .where(eq(posts.id, postId));
          liked = false;
        } else {
          const inserted = await tx
            .insert(postLikes)
            .values({
              userId: user.id,
              targetType: 'post',
              targetId: postId,
              createdAt: now,
            })
            .onConflictDoNothing()
            .returning({ targetId: postLikes.targetId });

          if (inserted.length > 0) {
            await tx
              .update(posts)
              .set({ likeCount: sql`${posts.likeCount} + 1` })
              .where(eq(posts.id, postId));
            newlyLiked = true;
          }
          liked = true;
        }

        const updated = await tx
          .select({ likeCount: posts.likeCount })
          .from(posts)
          .where(eq(posts.id, postId))
          .limit(1);

        if (newlyLiked && target.authorId && target.authorId !== user.id) {
          const postLink = `/post/${postId}`;
          const existingNotif = await tx
            .select({ id: notifications.id })
            .from(notifications)
            .where(
              and(
                eq(notifications.userId, target.authorId),
                eq(notifications.actorId, user.id),
                eq(notifications.type, 'like'),
                eq(notifications.link, postLink)
              )
            )
            .limit(1);
          if (existingNotif.length === 0) {
            await tx
              .insert(notifications)
              .values({
                id: randomId('ntf'),
                userId: target.authorId,
                actorId: user.id,
                type: 'like',
                title: `${user.name} 赞了你的文章`,
                body: target.title || '无标题',
                link: postLink,
                isRead: false,
                createdAt: now,
              })
              .onConflictDoNothing();
          }
        }

        return { liked, newlyLiked, likeCount: Number(updated[0]?.likeCount ?? 0) };
      });

      return ok(c, { liked: result.liked, likeCount: result.likeCount });
    })

    .post('/bookmark', async (c) => {
      const user = c.get('user');
      if (!user) return fail(c, ERROR_CODES.UNAUTHORIZED, '请先登录', 401);

      const nowMs = deps.now ? deps.now() : Date.now();
      const rl = await checkRouteRateLimit(kv, 'bookmark', user.id, 60, 60_000, nowMs);
      if (!rl.allowed) {
        c.header('Retry-After', String(rl.retryAfterSec));
        return fail(c, ERROR_CODES.RATE_LIMITED, '操作过于频繁，请稍后再试', 429);
      }

      const parsed = await parseJsonBody(c, toggleBookmarkSchema);
      if (!parsed.ok) return parsed.response;
      const postId = (parsed.data.id || parsed.data.postId || '').trim();

      const target = await findVisiblePublishedPost(db, postId, user, new Date(nowMs));
      if (!target) return fail(c, ERROR_CODES.NOT_FOUND, '目标帖子不存在或无权收藏', 404);

      const now = new Date(nowMs);
      const bookmarked = await db.transaction(async (tx) => {
        const deleted = await tx
          .delete(bookmarks)
          .where(and(eq(bookmarks.userId, user.id), eq(bookmarks.postId, postId)))
          .returning({ postId: bookmarks.postId });
        if (deleted.length > 0) return false;

        await tx
          .insert(bookmarks)
          .values({ userId: user.id, postId, createdAt: now })
          .onConflictDoNothing();
        return true;
      });

      return ok(c, { bookmarked });
    })

    /* 关键词与板块搜索（单源 escapeLike + ILIKE ESCAPE '!'，根治 P1-1 & P1-3） */
    .get('/search', async (c) => {
      const user = c.get('user');
      const clientIp = c.get('clientIp') || 'unknown';
      const nowMs = deps.now ? deps.now() : Date.now();
      const rl = await checkRouteRateLimit(kv, 'search', user?.id ?? clientIp, 30, 60_000, nowMs);
      if (!rl.allowed) {
        c.header('Retry-After', String(rl.retryAfterSec));
        return fail(c, ERROR_CODES.RATE_LIMITED, '搜索过于频繁，请稍后再试', 429);
      }

      const parsed = parseQuery(c, searchPostsQuerySchema);
      if (!parsed.ok) return parsed.response;

      const q = parsed.data.q.trim();
      if (!q) return ok(c, { items: [], posts: [], total: 0, hasMore: false, nextOffset: null });

      const blockSlug = parsed.data.block?.trim();
      const tagSlug = parsed.data.tag?.trim().toLowerCase();
      const seriesFilter = parsed.data.series?.trim();
      const limit = parsed.data.limit ?? 20;
      const offset = parsed.data.offset ?? 0;

      // 多词 + 中文连续二元分词扩展（提升中文长句检索精度，兼顾 PostgreSQL 与 PGlite）
      const rawTerms = [...new Set(q.split(/\s+/).filter(Boolean))].slice(0, 5);
      const searchBigrams: string[] = [];
      for (const t of rawTerms) {
        if (/^[\u4e00-\u9fa5]{3,}$/.test(t)) {
          for (let i = 0; i < t.length - 1 && searchBigrams.length < 6; i += 2) {
            searchBigrams.push(t.slice(i, i + 2));
          }
        }
      }

      const conds: SQL[] = [
        isNull(posts.parentId),
        eq(posts.isDeleted, false),
        eq(posts.isArchived, false),
        eq(posts.status, 'published'),
        isNotEffectivelyBannedOrNullSql(new Date(nowMs)),
        ...buildVisibilityWhereConditions(user),
      ];

      if (blockSlug && blockSlug !== 'all') {
        conds.push(eq(blocks.slug, blockSlug));
      }
      if (seriesFilter) {
        conds.push(eq(posts.seriesName, seriesFilter));
      }
      if (tagSlug) {
        conds.push(
          sql`EXISTS (
            SELECT 1 FROM ${postTags}
            JOIN ${tags} ON ${tags.id} = ${postTags.tagId}
            WHERE ${postTags.postId} = ${posts.id} AND ${tags.slug} = ${tagSlug}
          )`,
        );
      }

      for (const term of rawTerms) {
        conds.push(
          or(
            ilikeEscaped(posts.title, term),
            ilikeEscaped(posts.content, term),
            ilikeEscaped(posts.seriesName, term),
            sql`EXISTS (
              SELECT 1 FROM ${postTags}
              JOIN ${tags} ON ${tags.id} = ${postTags.tagId}
              WHERE ${postTags.postId} = ${posts.id} AND ${ilikeEscaped(tags.name, term)}
            )`,
            and(eq(posts.isAnonymous, false), ilikeEscaped(users.name, term)),
            ilikeEscaped(blocks.name, term)
          )!
        );
      }

      const firstTerm = rawTerms[0]!;
      const bigramBoost =
        searchBigrams.length > 0
          ? sql` + ${sql.join(
              searchBigrams.map((bg) => sql`(CASE WHEN ${ilikeEscaped(posts.title, bg)} THEN 15 WHEN ${ilikeEscaped(posts.content, bg)} THEN 8 ELSE 0 END)`),
              sql` + `,
            )}`
          : sql``;
      const scoreExpr = sql<number>`(
        (CASE WHEN ${ilikeEscaped(posts.title, q)} THEN 120 ELSE 0 END) +
        (CASE WHEN ${ilikeEscaped(posts.seriesName, q)} THEN 70 ELSE 0 END) +
        (CASE WHEN ${ilikeEscaped(posts.content, q)} THEN 40 ELSE 0 END) +
        (CASE WHEN ${ilikeEscaped(posts.title, firstTerm)} THEN 25 ELSE 0 END) +
        (CASE WHEN ${posts.isPinned} = TRUE THEN 10 ELSE 0 END)
        ${bigramBoost}
      )`;

      const whereExpr = and(...conds);
      const [countRows, rawList] = await Promise.all([
        db
          .select({ total: sql<number>`COUNT(*)::int` })
          .from(posts)
          .leftJoin(users, eq(users.id, posts.authorId))
          .leftJoin(blocks, eq(blocks.id, posts.blockId))
          .where(whereExpr),
        db
          .select(POST_EXCERPT_SELECT_FIELDS)
          .from(posts)
          .leftJoin(users, eq(users.id, posts.authorId))
          .leftJoin(blocks, eq(blocks.id, posts.blockId))
          .where(whereExpr)
          .orderBy(
            ...(parsed.data.sort === 'hot'
              ? [desc(posts.isPinned), desc(sql`${posts.likeCount} * 2 + ${posts.commentCount}`)]
              : parsed.data.sort === 'latest' ? [] : [desc(scoreExpr)]),
            desc(publicationTime), asc(posts.id)
          )
          .limit(limit + 1)
          .offset(offset),
      ]);

      const hasMore = rawList.length > limit;
      const sliced = hasMore ? rawList.slice(0, limit) : rawList;
      const nextOffset = hasMore && offset + limit <= 300 ? offset + limit : null;
      const items = await serializeVisiblePosts(db, storage, sliced, user, await pollsEnabled());
      const total = Math.max(items.length, Number(countRows[0]?.total ?? 0));

      return ok(c, {
        items,
        total,
        hasMore: nextOffset !== null,
        nextOffset,
      });
    })

    .get('/user/profile', async (c) => {
      const user = c.get('user');
      const parsed = parseQuery(c, getUserProfileQuerySchema);
      if (!parsed.ok) return parsed.response;

      const uid = (parsed.data.id || parsed.data.userId || user?.id || '').trim();
      if (!uid) return fail(c, ERROR_CODES.NOT_FOUND, '未指定用户', 404);

      const rows = await db
        .select({
          id: users.id,
          username: users.username,
          name: users.name,
          role: users.role,
          level: users.level,
          exp: users.exp,
          nameColor: users.nameColor,
          avatarUrl: users.avatarUrl,
          badge: users.badge,
          specialTitle: users.specialTitle,
          isVerified: users.isVerified,
          isBanned: users.isBanned,
          bannedUntil: users.bannedUntil,
          checkinStreak: users.checkinStreak,
          totalCheckins: users.totalCheckins,
          lastCheckinDate: users.lastCheckinDate,
          createdAt: users.createdAt,
        })
        .from(users)
        .where(eq(users.id, uid))
        .limit(1);

      const u = rows[0];
      if (!u) return fail(c, ERROR_CODES.NOT_FOUND, '用户不存在', 404);

      const canSeeRole = Boolean(
        user && (user.id === u.id || hasPerm(user.permissions, PERM.ACCESS_ADMIN))
      );
      const canSeeUsername = Boolean(
        user && (user.id === u.id || canAdminCap(user.permissions, 'manageUsers', user.role))
      );
      const nowMs = deps.now ? deps.now() : Date.now();
      const nowDate = new Date(nowMs);
      const today = getShanghaiDateKey(nowMs);
      const yesterday = getShanghaiYesterdayKey(nowMs);
      const effectivelyBanned = isEffectivelyBanned(u.isBanned, u.bannedUntil, nowMs);
      const bannedUntilIso =
        effectivelyBanned && u.bannedUntil
          ? u.bannedUntil instanceof Date
            ? u.bannedUntil.toISOString()
            : String(u.bannedUntil)
          : null;
      if (effectivelyBanned && !canSeeRole) {
        return fail(c, ERROR_CODES.NOT_FOUND, '用户不存在', 404);
      }

      const publicProfilePostCond = and(
        eq(posts.authorId, u.id),
        isNull(posts.parentId),
        eq(posts.isDeleted, false),
        eq(posts.isArchived, false),
        eq(posts.status, 'published'),
        eq(posts.visibility, 'public'),
        eq(posts.isAnonymous, false),
        or(isNull(blocks.isPrivate), eq(blocks.isPrivate, false))
      );

      const [
        statRows,
        customTitleMap,
        followerCountRows,
        followingCountRows,
        followEdgeRows,
        recentPostRows,
        ownViewRows,
      ] = await Promise.all([
        db
          .select({
            postCount: sql<number>`COUNT(*)::int`,
            likeSum: sql<number>`COALESCE(SUM(${posts.likeCount}), 0)::int`,
          })
          .from(posts)
          .leftJoin(blocks, eq(blocks.id, posts.blockId))
          .where(publicProfilePostCond),
        loadCustomTitlesForUsers(db, [u.id]),
        db
          .select({ c: sql<number>`COUNT(*)::int` })
          .from(follows)
          .innerJoin(users, eq(users.id, follows.followerId))
          .where(and(eq(follows.followingId, u.id), isNotEffectivelyBannedSql(nowDate))),
        db
          .select({ c: sql<number>`COUNT(*)::int` })
          .from(follows)
          .innerJoin(users, eq(users.id, follows.followingId))
          .where(and(eq(follows.followerId, u.id), isNotEffectivelyBannedSql(nowDate))),
        user && user.id !== u.id
          ? db
              .select({ followerId: follows.followerId })
              .from(follows)
              .where(and(eq(follows.followerId, user.id), eq(follows.followingId, u.id)))
              .limit(1)
          : Promise.resolve([]),
        db
          .select(POST_EXCERPT_SELECT_FIELDS)
          .from(posts)
          .leftJoin(users, eq(users.id, posts.authorId))
          .leftJoin(blocks, eq(blocks.id, posts.blockId))
          .where(publicProfilePostCond)
          .orderBy(desc(publicationTime), asc(posts.id))
          .limit(10),
        user?.id === u.id
          ? db.select({ views: sql<string>`coalesce(sum(${posts.viewCount}), 0)` })
              .from(posts)
              .where(and(eq(posts.authorId, u.id), isNull(posts.parentId),
                eq(posts.isDeleted, false), eq(posts.isArchived, false)))
          : Promise.resolve([]),
      ]);

      const recentPosts = await serializeVisiblePosts(db, storage, recentPostRows, user, await pollsEnabled());
      const followerCount = Number(followerCountRows[0]?.c ?? 0);
      const followingCount = Number(followingCountRows[0]?.c ?? 0);
      const isFollowing = followEdgeRows.length > 0;

      const levelInfo = computeLevelInfo(u.exp, u.level);
      const titleInfo = resolveUserTitles({
        level: levelInfo.level,
        role: u.role,
        isBanned: effectivelyBanned,
        specialTitle: u.specialTitle,
        badge: u.badge,
      });

      const activeStreak =
        u.lastCheckinDate && (u.lastCheckinDate >= today || u.lastCheckinDate === yesterday)
          ? Number(u.checkinStreak || 0)
          : 0;

      const profile = {
        id: u.id,
        ...(canSeeUsername ? { username: u.username } : {}),
        name: u.name,
        ...(canSeeRole ? { role: u.role } : {}),
        level: levelInfo.level,
        exp: levelInfo.exp,
        levelInfo,
        nameColor: u.nameColor,
        avatarUrl: u.avatarUrl ?? null,
        badge: u.badge,
        specialTitle: titleInfo.specialTitle,
        levelTitle: titleInfo.levelTitle,
        titles: titleInfo.titles,
        customTitles: customTitleMap.get(u.id) ?? [],
        isVerified: Boolean(u.isVerified),
        isBanned: effectivelyBanned,
        bannedUntil: bannedUntilIso,
        checkinStreak: activeStreak,
        totalCheckins: Number(u.totalCheckins || 0),
        lastCheckinDate: u.lastCheckinDate || null,
        followerCount,
        followingCount,
        isFollowing,
        createdAt: u.createdAt instanceof Date ? u.createdAt.toISOString() : String(u.createdAt),
      };

      const stats = {
        posts: Number(statRows[0]?.postCount ?? 0),
        likes: Number(statRows[0]?.likeSum ?? 0),
      };

      return ok(c, {
        ...profile,
        user: profile,
        ...(ownViewRows.length ? { totalViews: Number(ownViewRows[0]?.views ?? 0) } : {}),
        stats,
        recentPosts,
      });
    });
}
