/* ==========================================================================
   Admin Routes · 后台概览、快审工作台、帖子审核、违禁词库、用户管理与站点配置
   全量统一使用 @shared/permissions `canAdminCap()` 门禁（根治 CODE-REVIEW P1-8）
   ========================================================================== */

import { Hono } from 'hono';
import { z } from 'zod';
import {
  and,
  asc,
  desc,
  eq,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  lte,
  ne,
  or,
  sql,
  type SQL,
} from 'drizzle-orm';
import {
  ERROR_CODES,
  MAX_IMAGE_SIZE_BYTES,
  PRESIGN_READ_EXPIRES_SEC,
  type PostStatus,
} from '../../shared/constants';
import {
  COMMENT_EXP_REWARD,
  LEVEL_THRESHOLDS,
  clampLevel,
  computeLevelFromExp,
  computeLevelInfo,
  getAttachmentSizeLimit,
  getShanghaiDateKey,
  normalizeSpecialTitle,
  resolveUserTitles,
} from '../../shared/levels';
import { formatBannedLabel, isEffectivelyBanned } from '../../shared/ban';
import { GAME_INSTALLED, GXSC_INSTALLED, isPluginEnabled } from '../../shared/plugins';
import { updateComponent, updateLabels } from '../../shared/updates';
import {
  ADMIN_CAPABILITY_PERMS,
  ADMIN_PERMISSIONS,
  ALL_PERMISSIONS,
  MUTE_STRIP_PERMS,
  PERM,
  canAdminCap,
  canOperateOn,
  computeNameColor,
  getAdminCaps,
  hasPerm,
  isSiteOwner,
  parsePerm,
  type AdminCapKey,
  type UserRole,
} from '../../shared/permissions';
import {
  adminCreateBlockSchema,
  adminDeleteBlockSchema,
  adminForbiddenWordsCreateSchema,
  adminForbiddenWordsDeleteSchema,
  adminForbiddenWordsQuerySchema,
  adminForbiddenWordsTestSchema,
  adminForbiddenWordsUpdateSchema,
  adminIpLogsQuerySchema,
  adminPostStatusSchema,
  adminReviewQueueQuerySchema,
  adminUpdateBlockSchema,
  adminUpdateConfigSchema,
  adminUpdateUserSchema,
  adminUsersQuerySchema,
} from '../../shared/schemas/admin';
import { MIN_IMAGE_SIZE_BYTES, MIN_UPLOAD_SIZE_BYTES } from '../../shared/schemas/upload';
import { isPgUniqueViolation, type DbExecutor } from '../db/client';
import { ilikeEscaped } from '../db/escape';
import { getCachedSiteConfigRow, getSiteConfigRow, InvitePluginConflictError, saveSiteConfig } from '../db/queries/config';
import { loadCustomTitlesForUsers } from '../db/queries/custom-titles';
import { bumpUserExp } from '../db/queries/exp';
import { canUserViewPrivateBlock, loadViewableBlockIds } from '../db/queries/pinned';
import {
  auditLogs,
  blocks,
  contentReports,
  forbiddenWords,
  ipAccessLogs,
  mediaAssets,
  moderationLogs,
  notifications,
  pinnedItems,
  postTags,
  posts,
  sessions,
  users,
} from '../db/schema';
import { type AuthUser } from '../middleware/auth';
import { invalidateLoginWallCache } from '../middleware/login-wall';
import { checkRouteRateLimit, flushIpAccessLogs } from '../middleware/rate-limit';
import { sanitizeTextInput } from '../middleware/security';
import {
  detectCampusPatterns,
  evaluateForbiddenWords,
  normalizeWord,
} from '../services/moderation';
import { randomId } from '../services/password';
import { dispatchRuntimeWebhooks } from '../services/extensions';
import { refreshAuthorCounts } from '../services/ban-counts';
import { refreshPostTagCounts, refreshTagCounts } from '../services/blog-helpers';
import { deliverPublication, recordFirstPublication } from '../services/publication';
import { validateNicknameWithRules } from '../services/profile';
import { inspectUploadContent } from '../services/upload-content';
import { checkForUpdate } from '../services/update-check';
import { formatBackupFilename, streamDatabaseBackup } from '../services/backup';
import {
  isUpdateDirWritable,
  isValidUpdateTargetTag,
  readUpdateStatus,
  requestUpdate,
  resolveUpdateStateDir,
} from '../services/update-apply';
import {
  cleanupExpiredSessions,
  fail,
  invalidateBlocksCache,
  invalidateForbiddenWordsCache,
  loadEnabledForbiddenWords,
  ok,
  parseJsonBody,
  parseQuery,
  readSafeJsonBody,
  reclaimOrphanPostMedia,
  recountParentComments,
  scheduleBackground,
  writeAudit,
  type AppContext,
  type AppDeps,
  type AppHonoEnv,
} from './context';

const SHANGHAI_OFFSET_MS = 8 * 3600_000;
const VERIFIED_BLOCKLIST_PROVIDERS = ['tencent-ims', 'aliyun-green', 'human', 'sha256_blocklist'] as const;
const SUPER_ADMIN_REQUIRED_SELF_PERMS: bigint =
  PERM.ENTER_SITE |
  PERM.ACCESS_ADMIN |
  PERM.MANAGE_USER |
  PERM.MANAGE_CONFIG |
  PERM.MANAGE_BLOCK;

export function requireAdminCap(
  c: AppContext,
  cap: AdminCapKey
): { ok: true; user: AuthUser } | { ok: false; response: Response } {
  const user = c.get('user');
  if (!user) {
    return {
      ok: false,
      response: fail(c, ERROR_CODES.UNAUTHORIZED, '请先登录管理员账号', 401),
    };
  }
  if (!canAdminCap(user.permissions, cap, user.role)) {
    return {
      ok: false,
      response: fail(c, ERROR_CODES.FORBIDDEN, '当前账号无权执行该后台管理操作', 403),
    };
  }
  return { ok: true, user };
}

/** 目标账号的 op 判定入参（角色 + 权限位） */
interface OpTargetRow {
  id?: string | null;
  role?: string | null;
  permissions?: bigint | string | null;
}

/**
 * op 越权统一判定：仅允许操作 op 严格低于自己的目标。
 * 同级（其他管理员 / 其他站长）与更高等级一律拒绝。
 * 自身账号不适用 op 比较，沿用各接口既有的自锁防护（不能封禁/降级/剥夺自己核心权限）。
 */
export function canOperateOnRow(actor: AuthUser, target: OpTargetRow): boolean {
  if (target.id && target.id === actor.id) {
    return isSiteOwner(actor.role);
  }
  return canOperateOn(
    { role: actor.role, permissions: actor.permissions },
    { role: target.role ?? 'user', permissions: target.permissions ?? 0n },
  );
}

export const OP_DENIED_MESSAGE = '仅可操作权限等级低于自己的账号';

async function fetchIpStatsAndLogs(
  db: DbExecutor,
  limit = 50,
  blockedOnly = false
) {
  await flushIpAccessLogs(db as Parameters<typeof flushIpAccessLogs>[0]);
  const [rows, summaryRows] = await Promise.all([
    db
      .select()
      .from(ipAccessLogs)
      .where(blockedOnly ? gt(ipAccessLogs.blockedCount, 0) : undefined)
      .orderBy(desc(ipAccessLogs.lastSeenAt))
      .limit(limit),
    db
      .select({
        uniqueIps: sql<number>`COUNT(*)::int`,
        totalHits: sql<number>`COALESCE(SUM(${ipAccessLogs.hitCount}), 0)::int`,
        totalBlocked: sql<number>`COALESCE(SUM(${ipAccessLogs.blockedCount}), 0)::int`,
      })
      .from(ipAccessLogs),
  ]);

  const summary = summaryRows[0];
  return {
    stats: {
      uniqueIps: Number(summary?.uniqueIps ?? 0),
      totalHits: Number(summary?.totalHits ?? 0),
      totalBlocked: Number(summary?.totalBlocked ?? 0),
    },
    items: rows.map((r) => ({
      id: r.ip,
      ip: r.ip,
      hitCount: Number(r.hitCount ?? 0),
      count: Number(r.hitCount ?? 0),
      blockedCount: Number(r.blockedCount ?? 0),
      blocked: Number(r.blockedCount ?? 0) > 0,
      lastMethod: r.lastMethod,
      method: r.lastMethod,
      lastPath: r.lastPath,
      path: r.lastPath,
      lastUserAgent: r.lastUserAgent,
      firstSeenAt: r.firstSeenAt instanceof Date ? r.firstSeenAt.toISOString() : String(r.firstSeenAt),
      lastSeenAt: r.lastSeenAt instanceof Date ? r.lastSeenAt.toISOString() : String(r.lastSeenAt),
      createdAt: r.firstSeenAt instanceof Date ? r.firstSeenAt.toISOString() : String(r.firstSeenAt),
    })),
  };
}

function buildAdminPostScopeConditions(
  canManageBlocks: boolean,
  viewableBlockIds: Set<string> | null
): SQL[] {
  // 排除草稿与定时未发布稿件；仅对 pending / folded 暴露 private / selected 帖子，
  // 防止已发布私密帖与未发布草稿泄露给版主或生成私密媒体预览链接。
  const conds: SQL[] = [
    sql`${posts.status} NOT IN ('draft', 'scheduled')`,
    or(
      eq(posts.visibility, 'public'),
      inArray(posts.status, ['pending', 'folded'])
    )!,
  ];

  if (!canManageBlocks) {
    const allowed = viewableBlockIds ? [...viewableBlockIds] : [];
    if (allowed.length > 0) {
      conds.push(
        or(
          isNull(blocks.isPrivate),
          eq(blocks.isPrivate, false),
          inArray(posts.blockId, allowed)
        )!
      );
    } else {
      conds.push(or(isNull(blocks.isPrivate), eq(blocks.isPrivate, false))!);
    }
  }
  return conds;
}

function parseReviewCursor(raw?: string) {
  if (!raw) return null;
  const idx = raw.indexOf('|');
  if (idx === -1) return null;
  const createdAt = raw.slice(0, idx);
  const id = raw.slice(idx + 1).trim();
  if (!id || !z.string().datetime().safeParse(createdAt).success || createdAt.startsWith('0000')) return null;
  return { createdAt, id };
}

function installedUpdateComponent(value: unknown) {
  const component = updateComponent(value);
  if (component === 'gxsc' && !GXSC_INSTALLED) return null;
  if (component === 'game' && !GAME_INSTALLED) return null;
  return component;
}

export function createAdminRoutes(deps: AppDeps) {
  const { db, kv, storage, env } = deps;

  return new Hono<AppHonoEnv>()
    /* 1. 后台概览（按子权限裁剪） */
    .get('/overview', async (c) => {
      const gate = requireAdminCap(c, 'overview');
      if (!gate.ok) return gate.response;
      const { user } = gate;

      const nowMs = deps.now ? deps.now() : Date.now();
      const now = new Date(nowMs);

      const canModerate = canAdminCap(user.permissions, 'moderatePost', user.role);
      const canManageBlocks = canAdminCap(user.permissions, 'manageBlocks', user.role);
      const canManageConfig = canAdminCap(user.permissions, 'manageConfig', user.role);
      const canViewIpLogs = canAdminCap(user.permissions, 'ipLogs', user.role);

      const todayStartMs =
        Math.floor((nowMs + SHANGHAI_OFFSET_MS) / 86400_000) * 86400_000 - SHANGHAI_OFFSET_MS;
      const todayEndMs = todayStartMs + 86400_000;
      const todayStart = new Date(todayStartMs);
      const weekStart = new Date(todayStartMs - 6 * 86400_000);
      const monthAgo = new Date(todayStartMs - 29 * 86400_000);

      const [, viewableBlocks] = await Promise.all([
        cleanupExpiredSessions(db, now),
        !canManageBlocks ? loadViewableBlockIds(db, user.id) : Promise.resolve(null),
      ]);
      const scopeConds = buildAdminPostScopeConditions(canManageBlocks, viewableBlocks);

      const baseRootPostConds = [isNull(posts.parentId), eq(posts.isDeleted, false), ...scopeConds];
      const registeredThisWeek = and(gte(users.createdAt, weekStart), lte(users.createdAt, now));
      const weeklyStartDate = getShanghaiDateKey(weekStart.getTime());
      const weeklyEndDate = getShanghaiDateKey(nowMs);

      const [
        postStatRows,
        pendingCommentRows,
        userStatRows,
        activeSessionRows,
        activeBlockRows,
        trendHourRows,
        queueRows,
        recentLogRows,
        ipData,
      ] = await Promise.all([
        db
          .select({
            todayPosts: sql<number>`COALESCE(SUM(CASE WHEN ${posts.createdAt} >= ${todayStart.toISOString()}::timestamptz THEN 1 ELSE 0 END), 0)::int`,
            weeklyAuthors: sql<number>`COUNT(DISTINCT ${posts.authorId}) FILTER (
              WHERE ${posts.status} = 'published' AND NOT ${posts.isArchived}
                AND COALESCE(${posts.publishedAt}, ${posts.createdAt})
                  BETWEEN ${weekStart.toISOString()}::timestamptz AND ${now.toISOString()}::timestamptz
            )::int`,
            totalPosts: sql<number>`COUNT(*)::int`,
            pendingPosts: sql<number>`COALESCE(SUM(CASE WHEN ${posts.isArchived} = false AND ${posts.status} IN ('pending', 'folded') THEN 1 ELSE 0 END), 0)::int`,
          })
          .from(posts)
          .leftJoin(blocks, eq(blocks.id, posts.blockId))
          .where(and(...baseRootPostConds)),
        db.select({ count: sql<number>`COUNT(*)::int` })
          .from(posts).leftJoin(blocks, eq(blocks.id, posts.blockId))
          .where(and(
            isNotNull(posts.parentId), eq(posts.isDeleted, false), eq(posts.isArchived, false),
            inArray(posts.status, ['pending', 'folded']), ...scopeConds,
          )),
        db
          .select({
            newUsers: sql<number>`COALESCE(SUM(CASE WHEN ${users.createdAt} >= ${todayStart.toISOString()}::timestamptz THEN 1 ELSE 0 END), 0)::int`,
            weeklyNew: sql<number>`COUNT(*) FILTER (WHERE ${registeredThisWeek})::int`,
            weeklyInvited: sql<number>`COUNT(*) FILTER (WHERE ${registeredThisWeek} AND ${users.invitedBy} IS NOT NULL)::int`,
            weeklyReturning: sql<number>`COUNT(*) FILTER (WHERE ${users.lastReturnDate} BETWEEN ${weeklyStartDate} AND ${weeklyEndDate})::int`,
            totalUsers: sql<number>`COUNT(*)::int`,
          })
          .from(users),
        db
          .select({ c: sql<number>`COUNT(*)::int` })
          .from(sessions)
          .where(gt(sessions.expiresAt, now)),
        db.select({ c: sql<number>`COUNT(*)::int` }).from(blocks),
        db
          .select({
            hourKey: sql<string>`to_char(${posts.createdAt} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24')`,
            cnt: sql<number>`COUNT(*)::int`,
          })
          .from(posts)
          .leftJoin(blocks, eq(blocks.id, posts.blockId))
          .where(and(...baseRootPostConds, gte(posts.createdAt, monthAgo)))
          .groupBy(sql`to_char(${posts.createdAt} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24')`),
        canModerate
          ? db
              .select({
                id: posts.id,
                title: posts.title,
                authorId: posts.authorId,
                isAnonymous: posts.isAnonymous,
                status: posts.status,
                reviewReason: posts.reviewReason,
                reportCount: posts.reportCount,
                isArchived: posts.isArchived,
                isPinned: posts.isPinned,
                createdAt: posts.createdAt,
                updatedAt: posts.updatedAt,
                authorName: users.name,
                authorColor: users.nameColor,
                blockName: blocks.name,
              })
              .from(posts)
              .leftJoin(users, eq(users.id, posts.authorId))
              .leftJoin(blocks, eq(blocks.id, posts.blockId))
              .where(and(...baseRootPostConds))
              .orderBy(
                sql`CASE WHEN ${posts.status} IN ('pending', 'folded') THEN 0 ELSE 1 END`,
                desc(posts.createdAt)
              )
              .limit(50)
          : Promise.resolve([]),
        canViewIpLogs || canModerate
          ? db
              .select({
                id: auditLogs.id,
                actorName: auditLogs.actorName,
                action: auditLogs.action,
                targetType: auditLogs.targetType,
                targetId: auditLogs.targetId,
                detail: auditLogs.detail,
                createdAt: auditLogs.createdAt,
              })
              .from(auditLogs)
              .leftJoin(posts, eq(posts.id, auditLogs.targetId))
              .leftJoin(blocks, eq(blocks.id, posts.blockId))
              .where(
                canViewIpLogs
                  ? or(
                      and(
                        ne(auditLogs.targetType, 'post'),
                        ...(!canManageBlocks
                          ? [
                              ne(auditLogs.targetType, 'block'),
                              ne(auditLogs.action, 'block_forbidden_post'),
                            ]
                          : []),
                        ...(!canManageConfig
                          ? [
                              ne(auditLogs.targetType, 'site_config'),
                              ne(auditLogs.targetType, 'system'),
                            ]
                          : [])
                      ),
                      and(eq(auditLogs.targetType, 'post'), sql`${posts.id} IS NOT NULL`, ...scopeConds)
                    )
                  : or(
                      inArray(auditLogs.targetType, ['forbidden_word', 'chat_message']),
                      and(eq(auditLogs.targetType, 'post'), sql`${posts.id} IS NOT NULL`, ...scopeConds)
                    )
              )
              .orderBy(desc(auditLogs.createdAt))
              .limit(10)
          : Promise.resolve([]),
        canViewIpLogs
          ? fetchIpStatsAndLogs(db, 50)
          : Promise.resolve({
              stats: { uniqueIps: 0, totalHits: 0, totalBlocked: 0 },
              items: [],
            }),
      ]);

      // Keep the legacy seven buckets, and expose daily counts from the same query.
      const trend30d = [0, 0, 0, 0, 0, 0, 0];
      const dailyTrend: Array<{ date: string; count: number }> = [];
      for (let i = 29; i >= 0; i -= 1) {
        const d = new Date(todayStartMs - i * 86400_000 + SHANGHAI_OFFSET_MS);
        dailyTrend.push({ date: d.toISOString().slice(0, 10), count: 0 });
      }

      for (const r of trendHourRows) {
        const ts = r.hourKey ? Date.parse(`${r.hourKey}:00:00.000Z`) : Number.NaN;
        const cnt = Number(r.cnt || 0);
        if (!Number.isFinite(ts) || cnt <= 0) continue;
        const daysAgo = Math.floor((todayEndMs - 1 - ts) / 86400_000);
        if (daysAgo >= 0 && daysAgo < 30) {
          dailyTrend[29 - daysAgo]!.count += cnt;
          const bucket = Math.min(6, Math.floor(((29 - daysAgo) * 7) / 30));
          trend30d[bucket] += cnt;
        }
      }

      const trend = dailyTrend.slice(-7);
      const kpis = {
        todayPosts: Number(postStatRows[0]?.todayPosts ?? 0),
        totalPosts: Number(postStatRows[0]?.totalPosts ?? 0),
        newUsers: Number(userStatRows[0]?.newUsers ?? 0),
        totalUsers: Number(userStatRows[0]?.totalUsers ?? 0),
        pendingPosts: Number(postStatRows[0]?.pendingPosts ?? 0),
        activeSessions: Number(activeSessionRows[0]?.c ?? 0),
      };

      const formattedLogs = recentLogRows.map((l) => ({
        id: l.id,
        actorName: l.actorName,
        operatorName: l.actorName,
        action: l.action,
        targetType: l.targetType,
        targetId: l.targetId,
        detail:
          l.detail && typeof l.detail === 'object' && 'message' in l.detail
            ? String((l.detail as { message?: unknown }).message ?? '')
            : l.detail,
        createdAt: l.createdAt instanceof Date ? l.createdAt.toISOString() : String(l.createdAt),
      }));

      return ok(c, {
        kpis,
        kpi: {
          totalUsers: kpis.totalUsers,
          totalPosts: kpis.totalPosts,
          postsToday: kpis.todayPosts,
          pendingReviews: kpis.pendingPosts + Number(pendingCommentRows[0]?.count ?? 0),
          blockedRequests: ipData.stats.totalBlocked,
          activeBlocks: Number(activeBlockRows[0]?.c ?? 0),
        },
        weekly: {
          startDate: weeklyStartDate,
          endDate: weeklyEndDate,
          newUsers: Number(userStatRows[0]?.weeklyNew ?? 0),
          invitedUsers: Number(userStatRows[0]?.weeklyInvited ?? 0),
          postingUsers: Number(postStatRows[0]?.weeklyAuthors ?? 0),
          returningUsers: Number(userStatRows[0]?.weeklyReturning ?? 0),
        },
        trends: { '7d': trend.map(day => day.count), '30d': trend30d },
        trend,
        dailyTrend,
        logs: formattedLogs,
        auditLogs: formattedLogs,
        ipStats: {
          ...ipData.stats,
          rateLimitPerSec: env.IP_RATE_LIMIT,
        },
        ipSummary: {
          totalRequests: ipData.stats.totalHits,
          blockedRequests: ipData.stats.totalBlocked,
          uniqueIps: ipData.stats.uniqueIps,
        },
        ipLogs: ipData.items,
        queue: queueRows.map((p) => ({
          id: p.id,
          title: p.title,
          authorName: p.isAnonymous ? '匿名用户' : p.authorName || '未知',
          authorColor: p.isAnonymous ? null : p.authorColor || '#8A5A00',
          isAnonymous: p.isAnonymous,
          blockName: p.blockName || '未分类',
          status: p.status,
          reportCount: p.reportCount,
          reviewReason: p.reviewReason || null,
          isArchived: p.isArchived,
          isPinned: p.isPinned,
          createdAt: p.createdAt instanceof Date ? p.createdAt.toISOString() : String(p.createdAt),
          updatedAt: p.updatedAt instanceof Date ? p.updatedAt.toISOString() : String(p.updatedAt),
        })),
        caps: getAdminCaps(user.permissions, user.role),
      });
    })

    /* 2. 快审工作台队列（含内部命中词高亮详情、AI 风险标签、私密/隔离图 5 分钟预览链接） */
    .get('/review-queue', async (c) => {
      const gate = requireAdminCap(c, 'moderatePost');
      if (!gate.ok) return gate.response;
      const { user } = gate;

      const parsed = parseQuery(c, adminReviewQueueQuerySchema);
      if (!parsed.ok) return parsed.response;

      const statusFilter = parsed.data.status;
      const limit = parsed.data.limit ?? 30;
      const cursor = parseReviewCursor(parsed.data.cursor);
      if (parsed.data.cursor && !cursor) {
        return fail(c, ERROR_CODES.VALIDATION_ERROR, '审核队列游标无效', 400);
      }

      const canManageBlocks = canAdminCap(user.permissions, 'manageBlocks', user.role);
      const canManageUsers = canAdminCap(user.permissions, 'manageUsers', user.role);
      const revealAnonymousAuthor = isSiteOwner(user.role);
      const viewableBlocks = !canManageBlocks ? await loadViewableBlockIds(db, user.id) : null;
      const scopeConds = buildAdminPostScopeConditions(canManageBlocks, viewableBlocks);

      const conds: SQL[] = [
        eq(posts.isDeleted, false),
        ...scopeConds,
        // Published comments stay in their threads. Moderated comments belong
        // in every corresponding queue, including the rejected history.
        or(isNull(posts.parentId), inArray(posts.status, ['pending', 'folded', 'rejected']))!,
      ];
      if (statusFilter !== 'all') {
        conds.push(eq(posts.status, statusFilter));
      }
      if (cursor) {
        conds.push(sql`(${posts.createdAt}, ${posts.id}) < (${cursor.createdAt}::timestamptz, ${cursor.id})`);
      }

      const rows = await db
        .select({
          id: posts.id,
          parentId: posts.parentId,
          title: posts.title,
          content: posts.content,
          mediaIds: posts.mediaIds,
          authorId: posts.authorId,
          isAnonymous: posts.isAnonymous,
          visibility: posts.visibility,
          status: posts.status,
          reportCount: posts.reportCount,
          reviewReason: posts.reviewReason,
          createdAt: posts.createdAt,
          // Preserve PostgreSQL microseconds across page boundaries. Date truncates them.
          cursorTime: sql<string>`to_char(${posts.createdAt} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
          authorName: users.name,
          authorUsername: users.username,
          blockName: blocks.name,
          blockSlug: blocks.slug,
        })
        .from(posts)
        .leftJoin(users, eq(users.id, posts.authorId))
        .leftJoin(blocks, eq(blocks.id, posts.blockId))
        .where(and(...conds))
        .orderBy(desc(posts.createdAt), desc(posts.id))
        .limit(limit + 1);

      const hasMore = rows.length > limit;
      const sliced = hasMore ? rows.slice(0, limit) : rows;
      const postIds = sliced.map((r) => r.id);
      const canExposeMediaForRow = (r: { visibility: string; status: string }) =>
        r.visibility === 'public' || r.status === 'pending' || r.status === 'folded';
      const allMediaIds = [
        ...new Set(
          sliced
            .filter(canExposeMediaForRow)
            .flatMap((r) => (Array.isArray(r.mediaIds) ? r.mediaIds : []))
        ),
      ];

      const [modLogRows, mediaRows] = await Promise.all([
        postIds.length > 0
          ? db
              .select({
                targetId: moderationLogs.targetId,
                riskTags: moderationLogs.riskTags,
                detail: moderationLogs.detail,
              })
              .from(moderationLogs)
              .where(
                and(
                  inArray(moderationLogs.targetType, ['post', 'comment']),
                  inArray(moderationLogs.targetId, postIds)
                )
              )
              .orderBy(desc(moderationLogs.createdAt))
          : Promise.resolve([]),
        allMediaIds.length > 0
          ? db
              .select({
                id: mediaAssets.id,
                r2Key: mediaAssets.r2Key,
                visibility: mediaAssets.visibility,
                status: mediaAssets.status,
                mimeType: mediaAssets.mimeType,
                mediaKind: mediaAssets.mediaKind,
                originalName: mediaAssets.originalName,
                sizeBytes: mediaAssets.sizeBytes,
              })
              .from(mediaAssets)
              .where(inArray(mediaAssets.id, allMediaIds))
          : Promise.resolve([]),
      ]);

      const modByPost = new Map<
        string,
        { matchedWords: Set<string>; riskTags: Set<string>; aiSummary: string | null }
      >();
      for (const log of modLogRows) {
        let agg = modByPost.get(log.targetId);
        if (!agg) {
          agg = { matchedWords: new Set(), riskTags: new Set(), aiSummary: null };
          modByPost.set(log.targetId, agg);
        }
        if (Array.isArray(log.riskTags)) {
          for (const tag of log.riskTags) {
            if (tag && tag !== 'none') agg.riskTags.add(tag);
          }
        }
        const det = log.detail;
        if (det && typeof det === 'object') {
          const mw = (det as { matchedWords?: unknown }).matchedWords;
          if (Array.isArray(mw)) {
            for (const w of mw) {
              if (typeof w === 'string' && w) agg.matchedWords.add(w);
            }
          }
          const summary = (det as { summary?: unknown }).summary;
          if (!agg.aiSummary && typeof summary === 'string' && summary.trim()) {
            agg.aiSummary = summary.trim();
          }
        }
      }

      /* 为审核员生成 5 分钟私密/隔离媒体预览链接（附带完整类型/文件名/大小元数据供前端区分图片与大附件） */
      const mediaPreviewMap = new Map<
        string,
        {
          id: string;
          url: string | null;
          visibility: 'public' | 'private';
          status: string;
          mimeType: string;
          mediaKind: 'image' | 'audio' | 'video' | 'file';
          originalName: string | null;
          sizeBytes: number;
        }
      >();
      await Promise.all(
        mediaRows.map(async (m) => {
          let previewUrl: string | null = null;
          if (m.status !== 'blocked') {
            try {
              previewUrl = await storage.createPresignedReadUrl(m.r2Key, PRESIGN_READ_EXPIRES_SEC);
            } catch {
              previewUrl = m.visibility === 'public' ? storage.getPublicUrl(m.r2Key) : null;
            }
          }
          mediaPreviewMap.set(m.id, {
            id: m.id,
            url: previewUrl,
            visibility: m.visibility,
            status: m.status,
            mimeType: m.mimeType,
            mediaKind: m.mediaKind,
            originalName: m.originalName ?? null,
            sizeBytes: Number(m.sizeBytes ?? 0),
          });
        })
      );

      const items = sliced.map((p) => {
        const modAgg = modByPost.get(p.id);
        const media = canExposeMediaForRow(p)
          ? (Array.isArray(p.mediaIds) ? p.mediaIds : [])
              .map((id) => mediaPreviewMap.get(id))
              .filter((m): m is NonNullable<typeof m> => Boolean(m))
          : [];

        return {
          id: p.id,
          parentId: p.parentId ?? null,
          targetType: p.parentId ? ('comment' as const) : ('post' as const),
          title: p.title,
          content: p.content,
          blockName: p.blockName || '未分类',
          blockSlug: p.blockSlug || null,
          authorId: revealAnonymousAuthor || !p.isAnonymous ? p.authorId : null,
          authorName: p.isAnonymous ? '匿名用户' : p.authorName || '未知',
          authorNickname: revealAnonymousAuthor || !p.isAnonymous ? p.authorName || null : null,
          authorUsername: canManageUsers && (revealAnonymousAuthor || !p.isAnonymous) ? p.authorUsername || null : null,
          isAnonymous: p.isAnonymous,
          status: p.status,
          reportCount: p.reportCount,
          reviewReason: p.reviewReason || null,
          matchedWords: modAgg ? [...modAgg.matchedWords] : [],
          riskTags: modAgg ? [...modAgg.riskTags] : [],
          aiSummary: modAgg?.aiSummary ?? null,
          media,
          createdAt: p.createdAt instanceof Date ? p.createdAt.toISOString() : String(p.createdAt),
        };
      });

      const last = sliced[sliced.length - 1];
      const nextCursor =
        hasMore && last
          ? `${last.cursorTime}|${last.id}`
          : null;

      return ok(c, { items, nextCursor, hasMore });
    })

    /* 3. IP 访问日志明细 */
    .get('/ip-logs', async (c) => {
      const gate = requireAdminCap(c, 'ipLogs');
      if (!gate.ok) return gate.response;

      const parsed = parseQuery(c, adminIpLogsQuerySchema);
      if (!parsed.ok) return parsed.response;

      const limit = parsed.data.limit ?? 50;
      const blockedOnly = c.req.query('blockedOnly') === 'true' || c.req.query('blockedOnly') === '1';
      const ipData = await fetchIpStatsAndLogs(db, limit, blockedOnly);

      return ok(c, {
        stats: {
          ...ipData.stats,
          rateLimitPerSec: env.IP_RATE_LIMIT,
        },
        items: ipData.items,
        logs: ipData.items,
      });
    })

    /* 4. 帖子审核操作（事务性补发 EXP + 同步转正待审媒体 + 可选删帖封禁） */
    .post('/post-status', async (c) => {
      const gate = requireAdminCap(c, 'moderatePost');
      if (!gate.ok) return gate.response;
      const { user } = gate;

      const parsed = await parseJsonBody(c, adminPostStatusSchema);
      if (!parsed.ok) return parsed.response;
      const { id, action, banAuthor } = parsed.data;
      const rejectReason = sanitizeTextInput(parsed.data.reason || '', { singleLine: true }).slice(0, 120);

      const postRows = await db
        .select({
          id: posts.id,
          parentId: posts.parentId,
          replyToId: posts.replyToId,
          authorId: posts.authorId,
          authorName: users.name,
          isAnonymous: posts.isAnonymous,
          blockId: posts.blockId,
          visibility: posts.visibility,
          status: posts.status,
          scheduledAt: posts.scheduledAt,
          updatedAt: posts.updatedAt,
          title: posts.title,
          content: posts.content,
          mediaIds: posts.mediaIds,
          isDeleted: posts.isDeleted,
          blockIsPrivate: blocks.isPrivate,
        })
        .from(posts)
        .leftJoin(users, eq(users.id, posts.authorId))
        .leftJoin(blocks, eq(blocks.id, posts.blockId))
        .where(eq(posts.id, id))
        .limit(1);

      const postRow = postRows[0];
      if (!postRow) return fail(c, ERROR_CODES.NOT_FOUND, '帖子不存在', 404);

      /* 越权访问私密板块/private/selected 统一返回 404，防止 ID 枚举 */
      if (postRow.blockIsPrivate && !canAdminCap(user.permissions, 'manageBlocks', user.role)) {
        const canView = await canUserViewPrivateBlock(db, postRow.blockId, user.id);
        if (!canView) return fail(c, ERROR_CODES.NOT_FOUND, '帖子不存在', 404);
      }
      // moderatePost 是审核权限，不受普通帖子可见性限制。

      if (postRow.isDeleted && action !== 'delete') {
        return fail(c, ERROR_CODES.NOT_FOUND, '帖子已删除，无法执行该操作', 404);
      }
      if (postRow.isDeleted && action === 'delete') {
        return ok(c, { id, action, updated: true, alreadyDeleted: true, status: postRow.status });
      }

      const nowMs = deps.now ? deps.now() : Date.now();
      const now = new Date(nowMs);
      let nextStatus: PostStatus = postRow.status;
      let bannedAuthor = false;
      let awaitingMedia = false;
      interface ApprovedCommentNotify {
        parentId: string;
        commentId: string;
        isPublicPost: boolean;
        recipientId: string | null;
        authorName: string;
        content: string;
      }
      const scheduleAfterApproval = !postRow.parentId && postRow.scheduledAt && postRow.scheduledAt > now
        ? postRow.scheduledAt : null;

      /* 先在数据库事务内原子抢占状态更新，提交成功后再执行对象存储转正（避免并发冲突导致隔离源对象被提前删光） */
      const reviewMediasToPromote: Array<
        Pick<typeof mediaAssets.$inferSelect, 'id' | 'r2Key' | 'visibility' | 'mimeType' | 'mediaKind' | 'sizeBytes'> &
        { uploader: Pick<typeof users.$inferSelect, 'role' | 'level' | 'exp'> }
      > = [];

      type Outcome =
        | { kind: 'ok'; approvedCommentNotify: ApprovedCommentNotify | null }
        | { kind: 'conflict' }
        | { kind: 'not_found' };
      const modTargetType = postRow.parentId ? ('comment' as const) : ('post' as const);
      const outcome: Outcome = await db.transaction(async (tx) => {
        let expAwarded: boolean | undefined;
        let approvedCommentNotify: ApprovedCommentNotify | null = null;
        let currentMediaIds: string[] = Array.isArray(postRow.mediaIds) ? postRow.mediaIds : [];
        if (action === 'approve') {
          if (!postRow.parentId) {
            if (postRow.status === 'draft' || postRow.status === 'scheduled') return { kind: 'conflict' };
            const [live] = await tx.select({ id: posts.id }).from(posts).where(and(
              eq(posts.id, id), eq(posts.status, postRow.status), eq(posts.isDeleted, false),
              sql`date_trunc('milliseconds', ${posts.updatedAt}) = ${postRow.updatedAt.toISOString()}::timestamptz`,
            )).for('update');
            if (!live) return { kind: 'conflict' };
            if (currentMediaIds.length) {
              const approved = await tx.select({ id: mediaAssets.id }).from(mediaAssets)
                .where(and(inArray(mediaAssets.id, currentMediaIds), eq(mediaAssets.status, 'approved')));
              awaitingMedia = approved.length !== currentMediaIds.length;
            }
          }
          nextStatus = awaitingMedia ? 'pending' : scheduleAfterApproval ? 'scheduled' : 'published';
          if (postRow.status === 'pending') {
            if (postRow.parentId) {
              /* 统一先锁父帖再改子评论，避免与 POST /post/comments 或 DELETE /post 死锁 */
              await tx
                .select({ id: posts.id })
                .from(posts)
                .where(eq(posts.id, postRow.parentId))
                .for('update')
                .limit(1);
            }
            const priorHumanReview = await tx
              .select({ id: moderationLogs.id })
              .from(moderationLogs)
              .where(
                and(
                  inArray(moderationLogs.targetType, [modTargetType, 'post']),
                  eq(moderationLogs.targetId, id),
                  or(
                    and(
                      eq(moderationLogs.stage, 'human'),
                      inArray(moderationLogs.decision, ['approve', 'review'])
                    ),
                    sql`${moderationLogs.detail}->>'expAwarded' = 'true'`
                  )
                )
              )
              .limit(1);
            const priorAutoPublishAudit =
              priorHumanReview.length === 0
                ? await tx
                    .select({ id: auditLogs.id })
                    .from(auditLogs)
                    .where(
                      and(
                        eq(auditLogs.targetType, 'post'),
                        eq(auditLogs.targetId, id),
                        eq(auditLogs.action, postRow.parentId ? 'create_comment' : 'create_post')
                      )
                    )
                    .limit(1)
                : [];
            const isFirstApproval =
              priorHumanReview.length === 0 && priorAutoPublishAudit.length === 0;

            const upd = await tx
              .update(posts)
              .set({
                status: nextStatus,
                scheduledAt: awaitingMedia ? postRow.scheduledAt : scheduleAfterApproval,
                isArchived: false,
                reviewReason: awaitingMedia ? '附件待审核' : null,
                updatedAt: now,
              })
              .where(
                and(eq(posts.id, id), eq(posts.isDeleted, false), eq(posts.status, 'pending'))
              )
              .returning({ id: posts.id, mediaIds: posts.mediaIds });

            if (upd.length === 0) return { kind: 'conflict' };
            currentMediaIds = Array.isArray(upd[0]?.mediaIds) ? upd[0].mediaIds : [];
            /* 首次审核通过：若是评论则发送回复通知（commentCount 由下方 recountParentComments 统一重算）；主帖补发发帖 EXP */
            if (isFirstApproval && postRow.parentId) {
              const [parentPost] = await tx
                .select({
                  authorId: posts.authorId,
                  visibility: posts.visibility,
                  status: posts.status,
                  isArchived: posts.isArchived,
                  blockIsPrivate: blocks.isPrivate,
                })
                .from(posts)
                .leftJoin(blocks, eq(blocks.id, posts.blockId))
                .where(and(eq(posts.id, postRow.parentId), eq(posts.isDeleted, false)))
                .limit(1);

              let recipientId: string | null = null;
              if (postRow.replyToId) {
                const [replyTarget] = await tx
                  .select({ authorId: posts.authorId })
                  .from(posts)
                  .where(and(eq(posts.id, postRow.replyToId), eq(posts.isDeleted, false)))
                  .limit(1);
                recipientId = replyTarget?.authorId ?? null;
              }
              if (!recipientId) {
                recipientId = parentPost?.authorId ?? null;
              }
              const actorLabel = postRow.isAnonymous ? '匿名用户' : postRow.authorName || '用户';
              if (recipientId && recipientId !== postRow.authorId) {
                await tx
                  .insert(notifications)
                  .values({
                    id: randomId('ntf'),
                    userId: recipientId,
                    actorId: postRow.isAnonymous ? null : postRow.authorId,
                    type: 'reply',
                    title: postRow.replyToId
                      ? `${actorLabel} 回复了你的评论`
                      : `${actorLabel} 评论了你的帖子`,
                    body: String(postRow.content || '').slice(0, 120),
                    link: `/post/${postRow.parentId}`,
                    isRead: false,
                    createdAt: now,
                  })
                  .catch(() => {});
              }
              if (nextStatus === 'published') {
                const isPublicPost = Boolean(
                  parentPost &&
                    parentPost.status === 'published' &&
                    !parentPost.isArchived &&
                    parentPost.visibility === 'public' &&
                    !parentPost.blockIsPrivate
                );
                approvedCommentNotify = {
                  parentId: postRow.parentId,
                  commentId: id,
                  isPublicPost,
                  recipientId: recipientId && recipientId !== postRow.authorId ? recipientId : null,
                  authorName: actorLabel,
                  content: String(postRow.content || ''),
                };
              }
            }
            if (isFirstApproval && postRow.parentId && postRow.authorId) {
              expAwarded = Boolean(await bumpUserExp(
                tx,
                postRow.authorId,
                COMMENT_EXP_REWARD,
                { now }
              ));
            }
          } else {
            if (postRow.parentId) {
              await tx
                .select({ id: posts.id })
                .from(posts)
                .where(eq(posts.id, postRow.parentId))
                .for('update')
                .limit(1);
            }
            const upd = await tx
              .update(posts)
              .set({
                status: nextStatus,
                scheduledAt: awaitingMedia ? postRow.scheduledAt : scheduleAfterApproval,
                isArchived: false,
                reviewReason: awaitingMedia ? '附件待审核' : null,
                updatedAt: now,
              })
              .where(and(eq(posts.id, id), eq(posts.isDeleted, false)))
              .returning({ id: posts.id, mediaIds: posts.mediaIds });
            if (upd.length === 0) return { kind: 'not_found' };
            currentMediaIds = Array.isArray(upd[0]?.mediaIds) ? upd[0].mediaIds : [];
          }

          /* 审批恢复后清零举报计数，并按实际可见评论重算父帖 commentCount（覆盖 folded/pending 恢复） */
          await tx
            .update(posts)
            .set({ reportCount: 0, updatedAt: now })
            .where(eq(posts.id, id));
          if (postRow.parentId) {
            await recountParentComments(tx, postRow.parentId, now);
          }

          if (currentMediaIds.length > 0) {
            const reviewMedias = await tx
              .select({
                id: mediaAssets.id,
                r2Key: mediaAssets.r2Key,
                visibility: mediaAssets.visibility,
                mimeType: mediaAssets.mimeType,
                mediaKind: mediaAssets.mediaKind,
                sizeBytes: mediaAssets.sizeBytes,
                uploader: { role: users.role, level: users.level, exp: users.exp },
              })
              .from(mediaAssets)
              .innerJoin(users, eq(users.id, mediaAssets.uploaderId))
              .where(and(inArray(mediaAssets.id, currentMediaIds), eq(mediaAssets.status, 'review')));
            for (const m of reviewMedias) {
              if (m.r2Key.startsWith('quarantine/')) {
                reviewMediasToPromote.push(m);
              }
            }
          }

          await tx
            .update(contentReports)
            .set({ status: 'dismissed', resolvedBy: user.id, resolvedAt: now })
            .where(
              and(
                eq(contentReports.targetType, postRow.parentId ? 'comment' : 'post'),
                eq(contentReports.targetId, id),
                eq(contentReports.status, 'open')
              )
            );
        } else if (action === 'reject') {
          const upd = await tx
            .update(posts)
            .set({
              status: 'rejected',
              isPinned: false,
              ...(rejectReason ? { reviewReason: rejectReason } : {}),
              updatedAt: now,
            })
            .where(and(eq(posts.id, id), eq(posts.isDeleted, false)))
            .returning({ id: posts.id });
          if (upd.length === 0) return { kind: 'not_found' };

          await tx
            .delete(pinnedItems)
            .where(and(eq(pinnedItems.targetType, 'post'), eq(pinnedItems.targetId, id)));
          await tx
            .update(contentReports)
            .set({ status: 'resolved', resolvedBy: user.id, resolvedAt: now })
            .where(
              and(
                eq(contentReports.targetType, postRow.parentId ? 'comment' : 'post'),
                eq(contentReports.targetId, id),
                eq(contentReports.status, 'open')
              )
            );
          await recountParentComments(tx, postRow.parentId, now);
          nextStatus = 'rejected';
        } else if (action === 'archive') {
          const upd = await tx
            .update(posts)
            .set({ isArchived: true, isPinned: false, updatedAt: now })
            .where(and(eq(posts.id, id), eq(posts.isDeleted, false)))
            .returning({ id: posts.id });
          if (upd.length === 0) return { kind: 'not_found' };
          await tx
            .delete(pinnedItems)
            .where(and(eq(pinnedItems.targetType, 'post'), eq(pinnedItems.targetId, id)));
        } else if (action === 'hide') {
          /* 强制隐藏并送回复审：状态转 pending（前台立即不可见，后台复审队列可见） */
          const upd = await tx
            .update(posts)
            .set({
              status: 'pending',
              isPinned: false,
              isArchived: false,
              reviewReason: rejectReason || '管理员强制隐藏，等待复审',
              updatedAt: now,
            })
            .where(and(eq(posts.id, id), eq(posts.isDeleted, false)))
            .returning({ id: posts.id });
          if (upd.length === 0) return { kind: 'not_found' };

          await tx
            .delete(pinnedItems)
            .where(and(eq(pinnedItems.targetType, 'post'), eq(pinnedItems.targetId, id)));

          if (postRow.authorId && postRow.authorId !== user.id) {
            await tx
              .insert(notifications)
              .values({
                id: randomId('ntf'),
                userId: postRow.authorId,
                actorId: null,
                type: 'system',
                title: postRow.parentId ? '你的评论已被管理员隐藏并转入复审' : '你的帖子已被管理员隐藏并转入复审',
                body: rejectReason || '内容正在复审，通过后恢复展示',
                link: postRow.parentId ? null : `/post/${id}`,
                isRead: false,
                createdAt: now,
              })
              .catch(() => {});
          }
          nextStatus = 'pending';
        } else if (action === 'delete') {
          const upd = await tx
            .update(posts)
            .set({ isDeleted: true, isPinned: false, updatedAt: now })
            .where(and(eq(posts.id, id), eq(posts.isDeleted, false)))
            .returning({ id: posts.id });
          if (upd.length === 0) return { kind: 'not_found' };
          if (!postRow.parentId) {
            await tx
              .update(posts)
              .set({ isDeleted: true, updatedAt: now })
              .where(and(eq(posts.parentId, id), eq(posts.isDeleted, false)));
          } else if (!postRow.replyToId) {
            /* 删除一级根评论时，级联软删除该根评下的所有子回复，避免孤儿回复破坏计数与 SSR/SPA 一致性 */
            await tx
              .update(posts)
              .set({ isDeleted: true, updatedAt: now })
              .where(
                and(
                  eq(posts.parentId, postRow.parentId),
                  or(
                    eq(posts.rootCommentId, id),
                    and(isNull(posts.rootCommentId), eq(posts.replyToId, id))
                  ),
                  eq(posts.isDeleted, false)
                )
              );
          }
          await tx
            .delete(pinnedItems)
            .where(and(eq(pinnedItems.targetType, 'post'), eq(pinnedItems.targetId, id)));
          await tx
            .update(contentReports)
            .set({ status: 'resolved', resolvedBy: user.id, resolvedAt: now })
            .where(
              and(
                eq(contentReports.targetType, modTargetType),
                eq(contentReports.targetId, id),
                eq(contentReports.status, 'open')
              )
            );

          if (banAuthor && postRow.authorId && postRow.authorId !== user.id && canAdminCap(user.permissions, 'manageUsers', user.role)) {
            const authorRows = await tx
              .select({ id: users.id, role: users.role, permissions: users.permissions })
              .from(users)
              .where(eq(users.id, postRow.authorId))
              .limit(1);
            const author = authorRows[0];
            /* 连带封禁同样受 op 约束：只能封禁 op 严格低于自己的作者 */
            const canBanTarget = Boolean(author) && canOperateOnRow(user, author!);
            if (canBanTarget) {
              await tx
                .update(users)
                .set({ isBanned: true, bannedUntil: null, updatedAt: now })
                .where(eq(users.id, author.id));
              await tx.delete(sessions).where(eq(sessions.userId, author.id));
              bannedAuthor = true;
            }
          }
        }

        if (postRow.parentId && (action === 'delete' || action === 'archive' || action === 'hide')) {
          await recountParentComments(tx, postRow.parentId, now);
        }
        if (!postRow.parentId) {
          await refreshPostTagCounts(tx, id, undefined, now);
          if (action === 'approve' && nextStatus === 'published') {
            expAwarded = (await recordFirstPublication(tx, id, now))?.expAwarded;
          }
        }
        await tx.insert(moderationLogs).values({
          id: randomId('mod'),
          targetType: modTargetType,
          targetId: id,
          stage: 'human',
          decision:
            action === 'approve' ? 'approve' : action === 'hide' ? 'review' : 'reject',
          riskTags: [],
          rawSnapshot: null,
          detail: { action, reason: rejectReason || null, bannedAuthor, ...(expAwarded !== undefined && { expAwarded }) },
          operatorId: user.id,
          createdAt: now,
        });

        await writeAudit(
          tx,
          { id: user.id, name: user.name },
          `moderate_${action}`,
          'post',
          id,
          {
            message: `对《${String(postRow.title || '').slice(0, 20)}》执行 ${action}${bannedAuthor ? ' 并封禁作者' : ''}`,
            action,
            bannedAuthor,
          },
          now
        );
        return { kind: 'ok', approvedCommentNotify };
      });

      if (outcome.kind === 'conflict') {
        return fail(c, ERROR_CODES.CONFLICT, '帖子状态已变更或已删除，请刷新后重试', 409);
      }
      if (outcome.kind === 'not_found') {
        return fail(c, ERROR_CODES.NOT_FOUND, '帖子已删除，无法执行该操作', 404);
      }

      /* 事务提交成功后再将隔离区媒体重新核验 Magic Bytes / 大小 / SHA-256 黑名单后转正，禁止跳过校验直接放行 */
      let pendingMediaCount = 0;
      for (const m of reviewMediasToPromote) {
        try {
          const isImage = m.mediaKind === 'image';
          const invalidReservation = !isImage && (
            m.sizeBytes < MIN_UPLOAD_SIZE_BYTES || m.sizeBytes > getAttachmentSizeLimit({
              role: m.uploader.role,
              level: computeLevelInfo(m.uploader.exp, m.uploader.level).level,
            })
          );
          const magic = invalidReservation ? null : await storage.inspectObjectMagicBytes(m.r2Key, m.mimeType);
          const content = magic?.valid && magic.detectedMime
            ? await inspectUploadContent(storage, m.r2Key, m.sizeBytes, isImage)
            : null;
          const invalidSize = content && (isImage
            ? content.sizeBytes < MIN_IMAGE_SIZE_BYTES || content.sizeBytes > MAX_IMAGE_SIZE_BYTES
            : content.sizeBytes !== m.sizeBytes);
          if (!magic?.valid || !magic.detectedMime || !content || invalidSize) {
            if (invalidReservation || magic?.failureKind === 'content' || invalidSize) {
              await storage.deleteObject(m.r2Key).catch(() => {});
              await db
                .update(mediaAssets)
                .set({
                  status: 'blocked',
                  // 登记摘要尚未通过内容复核，严禁写入 'human' 等可信黑名单来源，避免客户端未验证 sha256 投毒全站黑名单。
                  modProvider: 'invalid_upload',
                  modDetail: { reason: 'failed_reverify_before_promote', magicReason: magic?.reason ?? null },
                  updatedAt: now,
                })
                .where(and(eq(mediaAssets.id, m.id), eq(mediaAssets.status, 'review')));
            } else {
              pendingMediaCount += 1;
            }
            continue;
          }

          const actualSha256 = content.sha256;
          const blockedHit = await db
            .select({ id: mediaAssets.id })
            .from(mediaAssets)
            .where(
              and(
                eq(mediaAssets.sha256, actualSha256),
                eq(mediaAssets.status, 'blocked'),
                inArray(mediaAssets.modProvider, [...VERIFIED_BLOCKLIST_PROVIDERS])
              )
            )
            .limit(1);
          if (blockedHit.length > 0) {
            await storage.deleteObject(m.r2Key).catch(() => {});
            await db
              .update(mediaAssets)
              .set({
                sha256: actualSha256,
                status: 'blocked',
                modProvider: 'sha256_blocklist',
                modDetail: { reason: 'matched_blocked_sha256_on_promote' },
                updatedAt: now,
              })
              .where(and(eq(mediaAssets.id, m.id), eq(mediaAssets.status, 'review')));
            continue;
          }

          const promoted = await storage.promoteFromQuarantine(
            m.r2Key,
            m.visibility,
            magic.detectedMime,
            { deferDelete: true }
          );
          try {
            await db
              .update(mediaAssets)
              .set({
                r2Key: promoted.key,
                sha256: actualSha256,
                mimeType: magic.detectedMime,
                sizeBytes: content.sizeBytes,
                status: 'approved',
                updatedAt: now,
              })
              .where(and(eq(mediaAssets.id, m.id), eq(mediaAssets.status, 'review')));
          } catch (dbErr) {
            await storage.deleteObject(promoted.key).catch(() => {});
            throw dbErr;
          }
          await storage.deleteObject(m.r2Key).catch(() => {});
        } catch (err) {
          pendingMediaCount += 1;
          console.error('[Media promotion failed]', { mediaId: m.id, error: String(err) });
        }
      }

      // Keep the article on hold while the storage provider verifies the files.
      // The author or another moderator may change it during that round trip.
      if (awaitingMedia) {
        const result = await db.transaction(async tx => {
          const [live] = await tx.select({ mediaIds: posts.mediaIds }).from(posts).where(and(
            eq(posts.id, id), eq(posts.status, 'pending'), eq(posts.updatedAt, now),
            eq(posts.isArchived, false), eq(posts.isDeleted, false),
          )).for('update');
          if (!live) return null;
          const approved = await tx.select({ id: mediaAssets.id }).from(mediaAssets)
            .where(and(inArray(mediaAssets.id, live.mediaIds), eq(mediaAssets.status, 'approved'))).for('share');
          pendingMediaCount = live.mediaIds.length - approved.length;
          if (pendingMediaCount) return 'pending';
          const readyAt = new Date(deps.now?.() ?? Date.now());
          const scheduledAt = scheduleAfterApproval && scheduleAfterApproval > readyAt ? scheduleAfterApproval : null;
          const status = scheduledAt ? 'scheduled' : 'published';
          await tx.update(posts).set({ status, scheduledAt, reviewReason: null, updatedAt: readyAt }).where(eq(posts.id, id));
          await refreshPostTagCounts(tx, id, undefined, readyAt);
          if (!scheduledAt) await recordFirstPublication(tx, id, readyAt);
          return status;
        });
        if (!result) return fail(c, ERROR_CODES.CONFLICT, '帖子状态已变更，请刷新后重试', 409);
        nextStatus = result;
      }
      if (action === 'delete' && !postRow.parentId && Array.isArray(postRow.mediaIds) && postRow.mediaIds.length > 0) {
        await reclaimOrphanPostMedia(db, storage, id, postRow.mediaIds).catch((err) => {
          console.warn('[admin] reclaimOrphanPostMedia failed', {
            postId: id,
            error: err instanceof Error ? err.message : String(err),
          });
        });
      }
      if (action === 'approve' && !postRow.parentId && nextStatus === 'published') {
        scheduleBackground(c, deps, deliverPublication(db, id, {
          kv, now: new Date(deps.now?.() ?? Date.now()), mailSender: deps.mailSender,
          siteOrigin: env.SITE_ORIGIN || new URL(c.req.url).origin, fetchFn: deps.fetchFn,
        }));
      }
      if (action === 'approve' && outcome.approvedCommentNotify && nextStatus === 'published') {
        const notifyInfo = outcome.approvedCommentNotify;
        const siteOrigin = env.SITE_ORIGIN || new URL(c.req.url).origin;
        const postUrl = `${siteOrigin.replace(/\/+$/, '')}/post/${notifyInfo.parentId}`;
        const tasks: Array<Promise<unknown>> = [];
        if (notifyInfo.isPublicPost) {
          tasks.push(
            dispatchRuntimeWebhooks(
              db,
              'post.commented',
              {
                postId: notifyInfo.parentId,
                commentId: notifyInfo.commentId,
                authorName: notifyInfo.authorName,
              },
              { fetchFn: deps.fetchFn, lookupFn: deps.dnsLookup },
            ),
          );
        }
        if (deps.mailSender?.enabled && notifyInfo.recipientId) {
          tasks.push(
            (async () => {
              const [{ config }, [recipient]] = await Promise.all([
                getCachedSiteConfigRow(db, kv),
                db
                  .select({
                    email: users.email,
                    emailVerified: users.emailVerified,
                    emailNotifyReply: users.emailNotifyReply,
                  })
                  .from(users)
                  .where(eq(users.id, notifyInfo.recipientId!))
                  .limit(1),
              ]);
              if (recipient?.email && recipient.emailVerified && recipient.emailNotifyReply) {
                await deps.mailSender!.send({
                  to: recipient.email,
                  subject: `[${config.siteName}] ${notifyInfo.authorName} 回复了你`,
                  text: `${notifyInfo.content.slice(0, 200)}\n\n查看详情：${postUrl}`,
                });
              }
            })(),
          );
        }
        if (tasks.length > 0) {
          scheduleBackground(c, deps, Promise.allSettled(tasks));
        }
      }
      if (bannedAuthor) await refreshAuthorCounts(db, [postRow.authorId], now, kv);
      else await invalidateBlocksCache(kv);
      return ok(c, { id, action, updated: true, status: nextStatus, bannedAuthor, pendingMediaCount });
    })

    /* 5. 更新站点配置（支持 4 档审核策略、夜间托管时段、注册模式与功能模块开关） */
    .on(['PUT', 'POST'], '/config', async (c) => {
      const gate = requireAdminCap(c, 'manageConfig');
      if (!gate.ok) return gate.response;
      const { user } = gate;

      const parsed = await parseJsonBody(c, adminUpdateConfigSchema);
      if (!parsed.ok) return parsed.response;

      let saved;
      try {
        saved = await saveSiteConfig(db, parsed.data, true, kv);
      } catch (err) {
        if (err instanceof InvitePluginConflictError) return fail(c, ERROR_CODES.CONFLICT, err.message, 409);
        throw err;
      }
      await invalidateLoginWallCache(kv);
      if (parsed.data.siteMode === 'blog') await invalidateBlocksCache(kv);
      await writeAudit(
        db,
        { id: user.id, name: user.name },
        'update_config',
        'site_config',
        'site_config',
        {
          message: `更新站点设置（登录墙：${saved.config.loginWall}，审核档位：${saved.config.moderationMode}）`,
          loginWall: saved.config.loginWall,
          moderationMode: saved.config.moderationMode,
          nightGuardWindow: saved.config.nightGuardWindow,
          registrationMode: saved.config.registrationMode,
          plugins: saved.config.plugins,
        }
      );

      return ok(c, saved);
    })

    /* 6. 违禁词库 CRUD + 在线测试 */
    .get('/forbidden-words', async (c) => {
      const gate = requireAdminCap(c, 'forbiddenWords');
      if (!gate.ok) return gate.response;

      const parsed = parseQuery(c, adminForbiddenWordsQuerySchema);
      if (!parsed.ok) return parsed.response;

      const categoryFilter = parsed.data.category ?? '';
      const q = (parsed.data.q || '').trim().slice(0, 64);
      const limit = parsed.data.limit ?? 500;

      const conds: SQL[] = [];
      if (categoryFilter && categoryFilter !== 'all') {
        conds.push(eq(forbiddenWords.category, categoryFilter));
      }
      if (q) {
        conds.push(ilikeEscaped(forbiddenWords.word, q));
      }

      const rows = await db
        .select()
        .from(forbiddenWords)
        .where(conds.length > 0 ? and(...conds) : undefined)
        .orderBy(desc(forbiddenWords.createdAt), asc(forbiddenWords.word))
        .limit(limit);

      const items = rows.map((r) => ({
        id: r.id,
        word: r.word,
        category: r.category,
        action: r.action,
        isEnabled: r.isEnabled,
        createdAt: r.createdAt instanceof Date ? r.createdAt.toISOString() : String(r.createdAt),
        updatedAt: r.updatedAt instanceof Date ? r.updatedAt.toISOString() : String(r.updatedAt),
      }));

      return ok(c, { items, words: items });
    })

    .post('/forbidden-words', async (c) => {
      const gate = requireAdminCap(c, 'forbiddenWords');
      if (!gate.ok) return gate.response;
      const { user } = gate;

      const parsed = await parseJsonBody(c, adminForbiddenWordsCreateSchema);
      if (!parsed.ok) return parsed.response;
      const { category, action } = parsed.data;

      const rawInput = Array.isArray(parsed.data.words)
        ? parsed.data.words
        : String(parsed.data.words || parsed.data.word || '')
            .split(/[\r\n,，;；]+/)
            .map((s) => s.trim());

      const uniqueWords = [
        ...new Set(rawInput.map((w) => normalizeWord(w)).filter((w) => w && w.length <= 40)),
      ];
      if (uniqueWords.length === 0) {
        return fail(c, ERROR_CODES.INVALID_INPUT, '请输入有效的违禁词（1–40 个字符）', 400);
      }
      if (uniqueWords.length > 100) {
        return fail(c, ERROR_CODES.INVALID_INPUT, '单次最多添加 100 个违禁词', 400);
      }

      const nowMs = deps.now ? deps.now() : Date.now();
  const now = new Date(nowMs);
      await db.transaction(async (tx) => {
        await tx
          .insert(forbiddenWords)
          .values(
            uniqueWords.map((w) => ({
              id: randomId('fw'),
              word: w,
              category,
              action,
              isEnabled: true,
              createdBy: user.id,
              createdAt: now,
              updatedAt: now,
            }))
          )
          .onConflictDoUpdate({
            target: forbiddenWords.word,
            set: {
              category,
              action,
              isEnabled: true,
              updatedAt: now,
            },
          });

        await writeAudit(
          tx,
          { id: user.id, name: user.name },
          'upsert_forbidden_words',
          'forbidden_word',
          null,
          {
            message: `更新违禁词 ${uniqueWords.length} 条（策略：${action}）`,
            count: uniqueWords.length,
            action,
            category,
          },
          now
        );
      });

      await invalidateForbiddenWordsCache(kv);
      return ok(c, { added: uniqueWords.length, words: uniqueWords });
    })

    .patch('/forbidden-words', async (c) => {
      const gate = requireAdminCap(c, 'forbiddenWords');
      if (!gate.ok) return gate.response;
      const { user } = gate;

      const parsed = await parseJsonBody(c, adminForbiddenWordsUpdateSchema);
      if (!parsed.ok) return parsed.response;
      const { id, isEnabled, category, action } = parsed.data;

      const existingRows = await db
        .select()
        .from(forbiddenWords)
        .where(eq(forbiddenWords.id, id))
        .limit(1);
      const existing = existingRows[0];
      if (!existing) return fail(c, ERROR_CODES.NOT_FOUND, '违禁词不存在', 404);

      const nextEnabled = typeof isEnabled === 'boolean' ? isEnabled : existing.isEnabled;
      const nextCategory = category ?? existing.category;
      const nextAction = action ?? existing.action;
      const nowMs = deps.now ? deps.now() : Date.now();
  const now = new Date(nowMs);

      await db.transaction(async (tx) => {
        await tx
          .update(forbiddenWords)
          .set({
            isEnabled: nextEnabled,
            category: nextCategory,
            action: nextAction,
            updatedAt: now,
          })
          .where(eq(forbiddenWords.id, id));

        await writeAudit(
          tx,
          { id: user.id, name: user.name },
          'update_forbidden_word',
          'forbidden_word',
          id,
          { message: `调整违禁词「${existing.word}」（${nextEnabled ? '启用' : '停用'} / ${nextAction}）` },
          now
        );
      });

      await invalidateForbiddenWordsCache(kv);
      return ok(c, {
        id,
        word: existing.word,
        category: nextCategory,
        action: nextAction,
        isEnabled: nextEnabled,
        updated: true,
        updatedAt: now.toISOString(),
      });
    })

    .put('/forbidden-words', async (c) => {
      const gate = requireAdminCap(c, 'forbiddenWords');
      if (!gate.ok) return gate.response;
      const { user } = gate;

      const parsed = await parseJsonBody(c, adminForbiddenWordsUpdateSchema);
      if (!parsed.ok) return parsed.response;
      const { id, isEnabled, category, action } = parsed.data;

      const existingRows = await db
        .select()
        .from(forbiddenWords)
        .where(eq(forbiddenWords.id, id))
        .limit(1);
      const existing = existingRows[0];
      if (!existing) return fail(c, ERROR_CODES.NOT_FOUND, '违禁词不存在', 404);

      const nextEnabled = typeof isEnabled === 'boolean' ? isEnabled : existing.isEnabled;
      const nextCategory = category ?? existing.category;
      const nextAction = action ?? existing.action;
      const nowMs = deps.now ? deps.now() : Date.now();
  const now = new Date(nowMs);

      await db.transaction(async (tx) => {
        await tx
          .update(forbiddenWords)
          .set({
            isEnabled: nextEnabled,
            category: nextCategory,
            action: nextAction,
            updatedAt: now,
          })
          .where(eq(forbiddenWords.id, id));

        await writeAudit(
          tx,
          { id: user.id, name: user.name },
          'update_forbidden_word',
          'forbidden_word',
          id,
          { message: `调整违禁词「${existing.word}」` },
          now
        );
      });

      await invalidateForbiddenWordsCache(kv);
      return ok(c, {
        id,
        word: existing.word,
        category: nextCategory,
        action: nextAction,
        isEnabled: nextEnabled,
        updated: true,
        updatedAt: now.toISOString(),
      });
    })

    .delete('/forbidden-words', async (c) => {
      const gate = requireAdminCap(c, 'forbiddenWords');
      if (!gate.ok) return gate.response;
      const { user } = gate;

      let rawId = (c.req.query('id') || '').trim();
      if (!rawId) {
        const body = await readSafeJsonBody(c);
        if (body) rawId = String(body.id || '').trim();
      }
      const parsed = adminForbiddenWordsDeleteSchema.safeParse({ id: rawId });
      if (!parsed.success) {
        return fail(c, ERROR_CODES.INVALID_INPUT, '缺少违禁词 ID', 400);
      }
      const id = parsed.data.id;

      const existingRows = await db
        .select({ id: forbiddenWords.id, word: forbiddenWords.word })
        .from(forbiddenWords)
        .where(eq(forbiddenWords.id, id))
        .limit(1);
      const existing = existingRows[0];
      if (!existing) return fail(c, ERROR_CODES.NOT_FOUND, '违禁词不存在', 404);

      await db.transaction(async (tx) => {
        await tx.delete(forbiddenWords).where(eq(forbiddenWords.id, id));
        await writeAudit(
          tx,
          { id: user.id, name: user.name },
          'delete_forbidden_word',
          'forbidden_word',
          id,
          { message: `删除违禁词「${existing.word}」` }
        );
      });

      await invalidateForbiddenWordsCache(kv);
      return ok(c, { deleted: true, id });
    })

    .post('/forbidden-words/test', async (c) => {
      const gate = requireAdminCap(c, 'forbiddenWords');
      if (!gate.ok) return gate.response;

      const parsed = await parseJsonBody(c, adminForbiddenWordsTestSchema);
      if (!parsed.ok) return parsed.response;

      const rules = await loadEnabledForbiddenWords(db, kv);
      const acResult = evaluateForbiddenWords(rules, {
        title: parsed.data.title,
        content: parsed.data.content,
      });
      const combined = [parsed.data.title, parsed.data.content].filter(Boolean).join('\n');
      const campusHits = detectCampusPatterns(combined);
      const privacyHits = campusHits.map((h) => `${h.code}:${h.maskedSample}`);

      let decision = acResult.decision;
      if (campusHits.length > 0 && (decision === 'pass' || decision === 'replace')) {
        decision = 'review';
      }

      return ok(c, {
        ...acResult,
        decision,
        matchedWords: acResult.words,
        sanitizedText: acResult.sanitizedContent,
        privacyHits,
        campusHits,
      });
    })

    /* 7. 用户管理（搜索使用 ilikeEscaped 根治 P1-1） */
    .get('/users', async (c) => {
      const gate = requireAdminCap(c, 'manageUsers');
      if (!gate.ok) return gate.response;
      const { user } = gate;

      const parsed = parseQuery(c, adminUsersQuerySchema);
      if (!parsed.ok) return parsed.response;
      const { config } = await getCachedSiteConfigRow(db, kv);
      const levelsEnabled = isPluginEnabled(config, 'levels');
      const invitesEnabled = isPluginEnabled(config, 'invites');
      const q = (parsed.data.q || '').trim();
      const limit = parsed.data.limit ?? 100;
      const offset = parsed.data.offset ?? 0;

      /* 手机号属站长（super_admin）专属可见字段：非站长既不能读取，也不能用手机号检索反推 */
      const isSuperAdmin = user.role === 'super_admin';

      const whereCond = q
        ? or(
            ilikeEscaped(users.name, q),
            ilikeEscaped(users.username, q),
            ...(isSuperAdmin ? [ilikeEscaped(users.phone, q)] : [])
          )
        : undefined;

      const [rows, countRows] = await Promise.all([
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
            isVerified: users.isVerified,
            isBanned: users.isBanned,
            bannedUntil: users.bannedUntil,
            invitedBy: users.invitedBy,
            lastCheckinDate: users.lastCheckinDate,
            checkinStreak: users.checkinStreak,
            totalCheckins: users.totalCheckins,
            createdAt: users.createdAt,
          })
          .from(users)
          .where(whereCond)
          .orderBy(desc(users.createdAt), desc(users.id))
          .limit(limit)
          .offset(offset),
        db
          .select({ c: sql<number>`COUNT(*)::int` })
          .from(users)
          .where(whereCond),
      ]);
      const totalCount = Number(countRows[0]?.c ?? 0);

      const inviterIds = [
        ...new Set(rows.map((r) => r.invitedBy).filter((v): v is string => Boolean(v))),
      ];
      const userIds = rows.map((r) => r.id);

      const [customTitleMap, inviterRows, registerLogs] = await Promise.all([
        loadCustomTitlesForUsers(db, levelsEnabled ? userIds : []),
        invitesEnabled && inviterIds.length > 0
          ? db
              .select({ id: users.id, name: users.name, username: users.username })
              .from(users)
              .where(inArray(users.id, inviterIds))
          : Promise.resolve([]),
        invitesEnabled && userIds.length > 0
          ? db
              .select({ targetId: auditLogs.targetId, detail: auditLogs.detail })
              .from(auditLogs)
              .where(
                and(
                  eq(auditLogs.action, 'register'),
                  eq(auditLogs.targetType, 'user'),
                  inArray(auditLogs.targetId, userIds),
                ),
              )
          : Promise.resolve([]),
      ]);

      /* 邀请人信息（注册时填写的邀请码归属者）：仅本接口的 manageUsers 门禁内可见 */
      const inviterMap = new Map<string, { id: string; name: string; username: string | null }>();
      for (const r of inviterRows) inviterMap.set(r.id, r);

      /* 注册时实际使用的邀请码：取自 register 审计日志 detail.inviteCode */
      const inviteCodeMap = new Map<string, string>();
      for (const log of registerLogs) {
        if (!log.targetId || inviteCodeMap.has(log.targetId)) continue;
        const det = log.detail;
        if (!det || typeof det !== 'object') continue;
        const code = (det as { inviteCode?: unknown }).inviteCode;
        if (typeof code === 'string' && code) inviteCodeMap.set(log.targetId, code);
      }

      const nowMs = deps.now ? deps.now() : Date.now();
      const items = rows.map((u) => {
        const effectivelyBanned = isEffectivelyBanned(u.isBanned, u.bannedUntil, nowMs);
        const bannedUntilIso =
          effectivelyBanned && u.bannedUntil
            ? u.bannedUntil instanceof Date
              ? u.bannedUntil.toISOString()
              : String(u.bannedUntil)
            : null;
        const levelInfo = computeLevelInfo(u.exp, u.level);
        const titleInfo = resolveUserTitles({
          level: levelInfo.level,
          role: u.role,
          isBanned: effectivelyBanned,
          specialTitle: u.specialTitle,
          badge: u.badge,
        });
        const targetHasAdminAccess = hasPerm(u.permissions, PERM.ACCESS_ADMIN);
        const targetIsMuted = !hasPerm(u.permissions, PERM.CREATE_COMMENT);
        /* canEdit 严格跟随 op：同级与更高等级一律不可编辑 */
        const canEdit = canOperateOnRow(user, {
          id: u.id,
          role: u.role,
          permissions: u.permissions,
        });
        const canBan = canEdit && u.id !== user.id;
        const canGrantTitle = levelsEnabled && canEdit && canAdminCap(user.permissions, 'manageTitles', user.role);
        const inviter = u.invitedBy ? inviterMap.get(u.invitedBy) ?? null : null;

        return {
          id: u.id,
          username: u.username,
          phone: isSuperAdmin ? u.phone : null,
          name: u.name,
          role: u.role,
          permissions: u.permissions.toString(),
          hasAdminAccess: targetHasAdminAccess,
          canEdit,
          canBan,
          canMute: canBan,
          canGrantTitle,
          invitedBy: invitesEnabled ? u.invitedBy ?? null : null,
          inviter: inviter
            ? { id: inviter.id, name: inviter.name, username: inviter.username ?? null }
            : null,
          inviteCode: inviteCodeMap.get(u.id) ?? null,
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
          isMuted: targetIsMuted,
          lastCheckinDate: u.lastCheckinDate || null,
          checkinStreak: Number(u.checkinStreak || 0),
          totalCheckins: Number(u.totalCheckins || 0),
          createdAt: u.createdAt instanceof Date ? u.createdAt.toISOString() : String(u.createdAt),
        };
      });

      const nextOffset = offset + items.length;
      return ok(c, {
        items,
        users: items,
        total: totalCount,
        hasMore: nextOffset < totalCount,
        nextOffset,
      });
    })

    .patch('/users', async (c) => handleUpdateAdminUser(c, deps))
    .put('/users', async (c) => handleUpdateAdminUser(c, deps))

    /* 8. 板块管理 */
    .post('/blocks', async (c) => {
      const gate = requireAdminCap(c, 'manageBlocks');
      if (!gate.ok) return gate.response;
      const { user } = gate;

      const parsed = await parseJsonBody(c, adminCreateBlockSchema);
      if (!parsed.ok) return parsed.response;
      const { slug, name, description, isAnonymous, isPrivate, sortOrder } = parsed.data;
      const id = randomId('b');
      const nowMs = deps.now ? deps.now() : Date.now();
  const now = new Date(nowMs);

      try {
        await db.transaction(async (tx) => {
          await tx.insert(blocks).values({
            id,
            slug,
            name,
            description,
            isAnonymous,
            isPrivate,
            sortOrder,
            createdAt: now,
          });
          await writeAudit(
            tx,
            { id: user.id, name: user.name },
            'create_block',
            'block',
            id,
            { message: `新建板块「${name}」(${slug})`, isPrivate, isAnonymous },
            now
          );
        });
      } catch (err) {
        if (isPgUniqueViolation(err)) {
          return fail(c, ERROR_CODES.CONFLICT, '该板块标识（slug）已存在', 409);
        }
        throw err;
      }

      await invalidateBlocksCache(kv);
      return ok(c, {
        id,
        slug,
        name,
        description,
        isAnonymous,
        isPrivate,
        sortOrder,
        createdAt: now.toISOString(),
      });
    })

    .patch('/blocks', async (c) => {
      const gate = requireAdminCap(c, 'manageBlocks');
      if (!gate.ok) return gate.response;
      const { user } = gate;

      const parsed = await parseJsonBody(c, adminUpdateBlockSchema);
      if (!parsed.ok) return parsed.response;
      const { id, name, description, isAnonymous, isPrivate, sortOrder } = parsed.data;

      const existingRows = await db
        .select()
        .from(blocks)
        .where(eq(blocks.id, id))
        .limit(1);
      const existing = existingRows[0];
      if (!existing) return fail(c, ERROR_CODES.NOT_FOUND, '板块不存在', 404);

      const next = {
        name: name ?? existing.name,
        description: description ?? existing.description,
        isAnonymous: isAnonymous ?? existing.isAnonymous,
        isPrivate: isPrivate ?? existing.isPrivate,
        sortOrder: sortOrder ?? existing.sortOrder,
      };

      await db.transaction(async (tx) => {
        await tx.update(blocks).set(next).where(eq(blocks.id, id));
        if (isPrivate !== undefined) {
          const affected = await tx.selectDistinct({ id: postTags.tagId }).from(postTags)
            .innerJoin(posts, eq(posts.id, postTags.postId)).where(eq(posts.blockId, id));
          await refreshTagCounts(tx, affected.map(tag => tag.id));
        }
        await writeAudit(
          tx,
          { id: user.id, name: user.name },
          'update_block',
          'block',
          id,
          { message: `更新板块「${next.name}」`, ...next }
        );
      });

      await invalidateBlocksCache(kv);
      return ok(c, { id, slug: existing.slug, ...next, updated: true });
    })

    /* 删除板块：仍有帖子归属时拒绝，避免历史内容失去归属 */
    .delete('/blocks', async (c) => {
      const gate = requireAdminCap(c, 'manageBlocks');
      if (!gate.ok) return gate.response;
      const { user } = gate;

      const parsed = await parseJsonBody(c, adminDeleteBlockSchema);
      if (!parsed.ok) return parsed.response;
      const { id } = parsed.data;

      const txOutcome = await db
        .transaction(async (tx) => {
          const locked = await tx
            .select({ id: blocks.id, slug: blocks.slug, name: blocks.name })
            .from(blocks)
            .where(eq(blocks.id, id))
            .for('update')
            .limit(1);
          const existing = locked[0];
          if (!existing) return { kind: 'not_found' as const };

          const postRows = await tx
            .select({ c: sql<number>`COUNT(*)::int` })
            .from(posts)
            .where(eq(posts.blockId, id));
          const postCount = Number(postRows[0]?.c ?? 0);
          if (postCount > 0) {
            return { kind: 'conflict' as const, postCount };
          }

          await tx.delete(blocks).where(eq(blocks.id, id));
          await writeAudit(
            tx,
            { id: user.id, name: user.name },
            'delete_block',
            'block',
            id,
            { message: `删除板块「${existing.name}」(${existing.slug})` }
          );
          return { kind: 'ok' as const };
        })
        .catch((err) => {
          const code =
            (err as { code?: unknown; cause?: { code?: unknown } })?.code ??
            (err as { cause?: { code?: unknown } })?.cause?.code;
          if (code === '23503') {
            return { kind: 'conflict' as const, postCount: -1 };
          }
          throw err;
        });

      if (txOutcome.kind === 'not_found') {
        return fail(c, ERROR_CODES.NOT_FOUND, '板块不存在', 404);
      }
      if (txOutcome.kind === 'conflict') {
        const msg =
          txOutcome.postCount > 0
            ? `该板块下仍有 ${txOutcome.postCount} 条内容，请先迁移或删除后再删除板块`
            : '该板块下仍有内容引用，请先迁移或删除后再删除板块';
        return fail(c, ERROR_CODES.CONFLICT, msg, 409);
      }

      await invalidateBlocksCache(kv);
      return ok(c, { id, deleted: true });
    })

    /* 手动检查更新：站长专属（manageConfig 为 owner-only 能力），纯只读
       不执行任何更新动作——更新由 deploy/update.sh 在服务进程外完成（见 RELEASE.md） */
    .get('/update-check', async (c) => {
      const gate = requireAdminCap(c, 'manageConfig');
      if (!gate.ok) return gate.response;

      const component = installedUpdateComponent(c.req.query('component'));
      if (!component) {
        return fail(c, ERROR_CODES.VALIDATION_ERROR, '更新组件不可用', 400);
      }
      const clientIp = c.get('clientIp') || 'unknown';
      const nowMs = deps.now ? deps.now() : Date.now();
      const rl = await checkRouteRateLimit(kv, `admin-update-check-${component}`, clientIp, 6, 60_000, nowMs);
      if (!rl.allowed) {
        c.header('Retry-After', String(rl.retryAfterSec));
        return fail(c, ERROR_CODES.RATE_LIMITED, '检查更新过于频繁，请稍后再试', 429);
      }

      const result = await checkForUpdate({
        component,
        fetchFn: deps.fetchFn,
        repo: env.UPDATE_CHECK_REPO,
        now: deps.now,
      });

      c.header('Cache-Control', 'no-store');
      return ok(c, result);
    })

    /* 一键更新状态：站长专属，只读（进度由 update-runner.sh 写入 status.json） */
    .get('/update-status', async (c) => {
      const gate = requireAdminCap(c, 'manageConfig');
      if (!gate.ok) return gate.response;

      const dir = resolveUpdateStateDir(env.UPDATE_STATE_DIR);
      const [status, configured] = await Promise.all([
        readUpdateStatus(dir, deps.now ? deps.now() : Date.now()),
        isUpdateDirWritable(dir),
      ]);

      c.header('Cache-Control', 'no-store');
      return ok(c, { configured, status });
    })

    /* 触发一键更新：站长专属。仅写触发文件，真正的更新由 systemd cardien-update.path 接管 */
    .post('/update-apply', async (c) => {
      const gate = requireAdminCap(c, 'manageConfig');
      if (!gate.ok) return gate.response;
      const { user } = gate;

      const clientIp = c.get('clientIp') || 'unknown';
      const nowMs = deps.now ? deps.now() : Date.now();
      const rl = await checkRouteRateLimit(kv, 'admin-update-apply', clientIp, 3, 300_000, nowMs);
      if (!rl.allowed) {
        c.header('Retry-After', String(rl.retryAfterSec));
        return fail(c, ERROR_CODES.RATE_LIMITED, '触发更新过于频繁，请稍后再试', 429);
      }

      const body = await readSafeJsonBody(c);
      if (body === null) {
        return fail(c, ERROR_CODES.VALIDATION_ERROR, '请求体 JSON 格式非法', 400);
      }
      const component = installedUpdateComponent(body.component);
      if (!component) {
        return fail(c, ERROR_CODES.VALIDATION_ERROR, '更新组件不可用', 400);
      }
      const targetTag = typeof body.targetTag === 'string' ? body.targetTag.trim() : '';
      if (targetTag && !isValidUpdateTargetTag(targetTag)) {
        return fail(c, ERROR_CODES.VALIDATION_ERROR, '目标版本号格式非法', 400);
      }

      const dir = resolveUpdateStateDir(env.UPDATE_STATE_DIR);
      const result = await requestUpdate({
        component,
        dir,
        requestedBy: user.name || user.id,
        targetTag: targetTag || null,
        now: deps.now,
      });

      if (!result.ok) {
        if (result.reason === 'in_progress') {
          return fail(c, ERROR_CODES.UPDATE_IN_PROGRESS, result.message, 409, {
            status: result.status,
          });
        }
        const status = result.reason === 'not_configured' ? 503 : 500;
        return fail(
          c,
          result.reason === 'not_configured'
            ? ERROR_CODES.UPDATE_UNAVAILABLE
            : ERROR_CODES.INTERNAL_ERROR,
          result.message,
          status
        );
      }

      await writeAudit(
        db,
        { id: user.id, name: user.name },
        'trigger_update',
        'system',
        null,
        {
          component,
          message: `更新${updateLabels[component]}${targetTag ? `（目标 ${targetTag}）` : ''}`,
          requestId: result.request.id,
        },
        new Date(nowMs)
      );

      return ok(c, { triggered: true, request: result.request }, 202);
    })

    /* 一键数据备份：站长（DEV）专属，导出全站脱敏 JSON 备份并触发浏览器下载 */
    .get('/backup', async (c) => {
      const gate = requireAdminCap(c, 'manageConfig');
      if (!gate.ok) return gate.response;
      const { user } = gate;

      const clientIp = c.get('clientIp') || 'unknown';
      const nowMs = deps.now ? deps.now() : Date.now();
      const rl = await checkRouteRateLimit(kv, 'admin-backup', clientIp, 5, 300_000, nowMs);
      if (!rl.allowed) {
        c.header('Retry-After', String(rl.retryAfterSec));
        return fail(c, ERROR_CODES.RATE_LIMITED, '备份下载过于频繁，请稍后再试', 429);
      }

      const filename = formatBackupFilename(nowMs);
      const actor = { id: user.id, name: user.name };
      // 首字节发送前记录请求；中断的下载也可追溯，不计为已生成。
      const auditId = await writeAudit(
        db, actor, 'download_backup', 'system', 'backup',
        { message: `请求下载全站数据备份（${filename}）`, filename },
        new Date(nowMs)
      );
      const body = await streamDatabaseBackup(db, actor, {
        now: () => nowMs,
        signal: c.req.raw.signal,
        excludeAuditId: auditId,
        async onComplete(counts) {
          await db.update(auditLogs).set({
            detail: { message: `下载全站数据备份（${filename}）`, filename, counts },
          }).where(eq(auditLogs.id, auditId));
        },
      });
      c.header('Content-Type', 'application/json; charset=utf-8');
      c.header('Content-Disposition', `attachment; filename="${filename}"`);
      c.header('Cache-Control', 'no-store');
      c.header('X-Accel-Buffering', 'no');
      c.header('X-Content-Type-Options', 'nosniff');
      return c.body(body, 200);
    });
}

async function handleUpdateAdminUser(c: AppContext, deps: AppDeps) {
  const gate = requireAdminCap(c, 'manageUsers');
  if (!gate.ok) return gate.response;
  const { user } = gate;
  const { db } = deps;

  const parsed = await parseJsonBody(c, adminUpdateUserSchema);
  if (!parsed.ok) return parsed.response;
  const body = parsed.data;
  const targetId = (body.id || body.userId || '').trim();

  let validatedName: string | undefined;
  if (body.name !== undefined) {
    const rules = await loadEnabledForbiddenWords(db, deps.kv);
    const nameCheck = validateNicknameWithRules(body.name, rules);
    if (!nameCheck.ok) {
      return fail(c, ERROR_CODES[nameCheck.code as keyof typeof ERROR_CODES] ?? nameCheck.code, nameCheck.message, 400);
    }
    validatedName = nameCheck.name;
  }

  const nowMs = deps.now ? deps.now() : Date.now();
  const now = new Date(nowMs);
  type AdminUserTxOutcome =
    | { kind: 'err'; code: string; message: string; status: 400 | 403 | 404 }
    | {
        kind: 'ok';
        banChanged: boolean;
        updatedDto: {
          id: string;
          username: string;
          phone: string | null;
          name: string;
          role: UserRole;
          permissions: string;
          level: number;
          exp: number;
          levelInfo: ReturnType<typeof computeLevelInfo>;
          nameColor: string;
          specialTitle: string | null;
          levelTitle: string | null;
          titles: string[];
          isVerified: boolean;
          isBanned: boolean;
          bannedUntil: string | null;
          isMuted: boolean;
        };
      };

  const txOutcome: AdminUserTxOutcome = await db.transaction(async (tx) => {
    if (body.level !== undefined || body.exp !== undefined || body.specialTitle !== undefined) {
      if (!isPluginEnabled((await getSiteConfigRow(tx, 'share')).config, 'levels')) {
        return { kind: 'err', code: ERROR_CODES.INVALID_OPERATION, message: '等级称号插件未启用', status: 400 };
      }
    }
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`admin-user:${targetId}`}))`);

    const targetRows = await tx.select().from(users).where(eq(users.id, targetId)).limit(1);
    const target = targetRows[0];
    if (!target) {
      return { kind: 'err', code: ERROR_CODES.NOT_FOUND, message: '用户不存在', status: 404 };
    }

    /* op 校验：只能改动 op 严格低于自己的账号；同级与更高一律拒绝。
       角色 / 权限掩码 / 管理称号等提权项另有 super_admin 专属校验（见下方）。 */
    if (!canOperateOnRow(user, { id: target.id, role: target.role, permissions: target.permissions })) {
      return { kind: 'err', code: ERROR_CODES.FORBIDDEN, message: OP_DENIED_MESSAGE, status: 403 };
    }

    const nextName = validatedName !== undefined ? validatedName : target.name;

    let nextSpecialTitle = target.specialTitle;
    if (body.specialTitle !== undefined) {
      if (body.specialTitle === null || body.specialTitle === '') {
        const normalizedTarget = normalizeSpecialTitle(target.specialTitle);
        if (
          (normalizedTarget === 'dev' || normalizedTarget === 'Admin') &&
          user.role !== 'super_admin'
        ) {
          return {
            kind: 'err',
            code: ERROR_CODES.FORBIDDEN,
            message: '仅超级管理员可变更管理称号',
            status: 403,
          };
        }
        nextSpecialTitle = null;
      } else {
        const normalized = normalizeSpecialTitle(body.specialTitle);
        if (!normalized) {
          return {
            kind: 'err',
            code: ERROR_CODES.INVALID_INPUT,
            message: '称号仅支持 Admin、dev 或清空',
            status: 400,
          };
        }
        if ((normalized === 'dev' || normalized === 'Admin') && user.role !== 'super_admin') {
          return {
            kind: 'err',
            code: ERROR_CODES.FORBIDDEN,
            message: '仅超级管理员可授予管理称号',
            status: 403,
          };
        }
        nextSpecialTitle = normalized;
      }
    }

    let nextRole: UserRole = target.role;
    if (body.role !== undefined && body.role !== target.role) {
      if (user.role !== 'super_admin') {
        return {
          kind: 'err',
          code: ERROR_CODES.FORBIDDEN,
          message: '仅超级管理员可调整用户角色',
          status: 403,
        };
      }
      if (target.id === user.id && body.role !== 'super_admin') {
        return {
          kind: 'err',
          code: ERROR_CODES.INVALID_OPERATION,
          message: '不能降级当前登录的超级管理员账号',
          status: 400,
        };
      }
      nextRole = body.role;
    }

    const nextVerified = typeof body.isVerified === 'boolean' ? body.isVerified : Boolean(target.isVerified);

    const nowMs = now.getTime();
    const wasBanned = isEffectivelyBanned(target.isBanned, target.bannedUntil, nowMs);
    const nextBanned = typeof body.isBanned === 'boolean' ? body.isBanned : wasBanned;
    if (target.id === user.id && nextBanned) {
      return {
        kind: 'err',
        code: ERROR_CODES.INVALID_OPERATION,
        message: '不能封禁当前登录的管理员账号',
        status: 400,
      };
    }

    let nextBannedUntil: Date | null = null;
    if (nextBanned) {
      if (body.banDurationSeconds !== undefined) {
        nextBannedUntil = new Date(nowMs + body.banDurationSeconds * 1000);
      } else if (body.bannedUntil !== undefined) {
        if (body.bannedUntil === null) {
          nextBannedUntil = null;
        } else {
          const parsedUntil = new Date(body.bannedUntil);
          if (!Number.isFinite(parsedUntil.getTime()) || parsedUntil.getTime() <= nowMs) {
            return {
              kind: 'err',
              code: ERROR_CODES.INVALID_INPUT,
              message: '封禁到期时间必须晚于当前时间',
              status: 400,
            };
          }
          nextBannedUntil = parsedUntil;
        }
      } else if (body.isBanned === undefined && wasBanned) {
        nextBannedUntil = target.bannedUntil ?? null;
      } else {
        nextBannedUntil = null;
      }
    }

    let nextPermBig = parsePerm(target.permissions);
    const prevPermBig = nextPermBig;
    if (body.permissions !== undefined) {
      if (user.role !== 'super_admin') {
        return {
          kind: 'err',
          code: ERROR_CODES.FORBIDDEN,
          message: '仅超级管理员可直接编辑权限掩码',
          status: 403,
        };
      }
      nextPermBig = parsePerm(body.permissions);
      /* 禁止站长把自己锁死在站点或后台之外：自身权限掩码必须保留核心管理位 */
      if (
        target.id === user.id &&
        user.role === 'super_admin' &&
        !hasPerm(nextPermBig, SUPER_ADMIN_REQUIRED_SELF_PERMS)
      ) {
        return {
          kind: 'err',
          code: ERROR_CODES.INVALID_OPERATION,
          message: '不能移除当前超级管理员账号的核心访问或管理权限',
          status: 400,
        };
      }
    }
    if (typeof body.isMuted === 'boolean') {
      if (target.id === user.id && body.isMuted) {
        return {
          kind: 'err',
          code: ERROR_CODES.INVALID_OPERATION,
          message: '不能禁言当前登录的管理员账号',
          status: 400,
        };
      }
      /* 禁言覆盖评论、根帖与投票三类内容产出；解禁时仅站长可恢复完整发帖/投票权限，普通管理员仅恢复评论权限以防越权恢复站长剥夺的权限位 */
      const wasMuted = !hasPerm(target.permissions, PERM.CREATE_COMMENT);
      if (body.isMuted) {
        nextPermBig = nextPermBig & ~MUTE_STRIP_PERMS;
      } else if (user.role === 'super_admin') {
        nextPermBig = nextPermBig | MUTE_STRIP_PERMS;
      } else if (wasMuted) {
        nextPermBig = nextPermBig | PERM.CREATE_COMMENT;
      }
    }

    /* 角色升降级同步权限与特殊称号（根治 AUD-008）：
       - 降级为普通用户时无条件回收全部后台能力位（含 PIN_POST），并在未显式指定称号时清除 Admin/dev 称号与管理徽章；
       - 普通用户升为管理员且未显式传 permissions 时授予标准 ADMIN_PERMISSIONS；
       - 升为超级管理员且未显式传 permissions 时授予 ALL_PERMISSIONS。 */
    let nextBadge = target.badge;
    if (nextRole === 'user' && target.role !== 'user') {
      nextPermBig = nextPermBig & ~ADMIN_CAPABILITY_PERMS;
      if (body.specialTitle === undefined) {
        const curSpecial = normalizeSpecialTitle(nextSpecialTitle);
        if (curSpecial === 'dev' || curSpecial === 'Admin') {
          nextSpecialTitle = null;
        }
      }
      if (nextBadge === '站长' || normalizeSpecialTitle(nextBadge)) {
        nextBadge = null;
      }
    } else if (nextRole === 'admin' && target.role === 'user' && body.permissions === undefined) {
      nextPermBig = nextPermBig | ADMIN_PERMISSIONS;
    } else if (nextRole === 'super_admin' && target.role !== 'super_admin' && body.permissions === undefined) {
      nextPermBig = ALL_PERMISSIONS;
    }

    const nextMuted = !hasPerm(nextPermBig, PERM.CREATE_COMMENT);

    const prevExp = Math.max(0, Number(target.exp || 0));
    let nextExp = prevExp;
    const hasExp = body.exp !== undefined;
    if (hasExp) {
      nextExp = Math.max(0, Math.floor(body.exp!));
    }

    let nextLevel = clampLevel(target.level || 1);
    if (body.level !== undefined) {
      const parsedLevel = clampLevel(body.level);
      nextLevel = parsedLevel;
      const floorExp = LEVEL_THRESHOLDS[nextLevel - 1] ?? 0;
      const nextThreshold = LEVEL_THRESHOLDS[nextLevel];
      const ceilingExp = nextThreshold !== undefined ? nextThreshold - 1 : Number.MAX_SAFE_INTEGER;
      const expEffectivelyUnchanged = !hasExp || nextExp === prevExp;
      if (expEffectivelyUnchanged) {
        if (nextExp < floorExp || nextExp > ceilingExp) {
          nextExp = floorExp;
        }
      } else if (nextExp < floorExp) {
        nextExp = floorExp;
      } else if (nextExp > ceilingExp) {
        nextExp = ceilingExp;
      }
    } else if (hasExp) {
      nextLevel = computeLevelFromExp(nextExp);
    }

    const nextColor = computeNameColor(nextRole, nextLevel);
    const removesSuperAdminPower =
      target.role === 'super_admin' &&
      (nextRole !== 'super_admin' ||
        nextBanned ||
        !hasPerm(nextPermBig, SUPER_ADMIN_REQUIRED_SELF_PERMS));

    if (removesSuperAdminPower) {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('super-admin-guard'))`);
      const otherOwners = await tx
        .select({ c: sql<number>`COUNT(*)::int` })
        .from(users)
        .where(
          and(
            eq(users.role, 'super_admin'),
            or(
              eq(users.isBanned, false),
              and(isNotNull(users.bannedUntil), lte(users.bannedUntil, now))
            ),
            sql`(${users.permissions} & ${SUPER_ADMIN_REQUIRED_SELF_PERMS}) = ${SUPER_ADMIN_REQUIRED_SELF_PERMS}`,
            ne(users.id, targetId)
          )
        );
      if (Number(otherOwners[0]?.c ?? 0) === 0) {
        return {
          kind: 'err',
          code: ERROR_CODES.INVALID_OPERATION,
          message: '不能降级、封禁或剥夺最后一个超级管理员的核心权限',
          status: 400,
        };
      }
    }

    await tx
      .update(users)
      .set({
        role: nextRole,
        level: nextLevel,
        exp: nextExp,
        name: nextName,
        nameColor: nextColor,
        badge: nextBadge,
        specialTitle: nextSpecialTitle,
        isVerified: nextVerified,
        isBanned: nextBanned,
        bannedUntil: nextBannedUntil,
        permissions: nextPermBig,
        updatedAt: now,
      })
      .where(eq(users.id, targetId));

    if (nextBanned) {
      await tx.delete(sessions).where(eq(sessions.userId, targetId));
    }

    const levelInfo = computeLevelInfo(nextExp, nextLevel);
    const titleInfo = resolveUserTitles({
      level: levelInfo.level,
      role: nextRole,
      isBanned: nextBanned,
      specialTitle: nextSpecialTitle,
      badge: nextBadge,
    });
    const statusTags: string[] = [];
    if (nextVerified !== Boolean(target.isVerified)) {
      statusTags.push(nextVerified ? '已认证用户' : '取消用户认证');
    }
    if (nextBanned) {
      const banLabel = formatBannedLabel(nextBanned, nextBannedUntil, nowMs);
      statusTags.push(banLabel ? `已封禁(${banLabel})` : '已封禁');
    }
    if (nextMuted) statusTags.push('已禁言');

    const nextBannedUntilIso = nextBannedUntil ? nextBannedUntil.toISOString() : null;

    await writeAudit(
      tx,
      { id: user.id, name: user.name },
      'update_user_title_level',
      'user',
      targetId,
      {
        message: `调整用户「${nextName}」：${titleInfo.titles.join(' + ')}${statusTags.length ? `（${statusTags.join('、')}）` : ''}`,
        prevRole: target.role,
        nextRole,
        prevPermissions: prevPermBig.toString(),
        nextPermissions: nextPermBig.toString(),
        isVerified: nextVerified,
        isBanned: nextBanned,
        bannedUntil: nextBannedUntilIso,
        isMuted: nextMuted,
        level: levelInfo.level,
        exp: levelInfo.exp,
      },
      now
    );

    return {
      kind: 'ok',
      banChanged: target.isBanned !== nextBanned || wasBanned !== nextBanned,
      updatedDto: {
        id: target.id,
        username: target.username,
        phone: user.role === 'super_admin' ? target.phone : null,
        name: nextName,
        role: nextRole,
        permissions: nextPermBig.toString(),
        level: levelInfo.level,
        exp: levelInfo.exp,
        levelInfo,
        nameColor: nextColor,
        specialTitle: titleInfo.specialTitle,
        levelTitle: titleInfo.levelTitle,
        titles: titleInfo.titles,
        isVerified: nextVerified,
        isBanned: nextBanned,
        bannedUntil: nextBannedUntilIso,
        isMuted: nextMuted,
      },
    };
  });

  if (txOutcome.kind === 'err') {
    return fail(c, txOutcome.code, txOutcome.message, txOutcome.status);
  }

  if (txOutcome.banChanged) await refreshAuthorCounts(db, [targetId], now, deps.kv);
  const customTitlesForTarget = await loadCustomTitlesForUsers(db, [targetId]).then(
    (m) => m.get(targetId) ?? []
  );
  const updatedDto = {
    ...txOutcome.updatedDto,
    customTitles: customTitlesForTarget,
  };

  return ok(c, {
    ...updatedDto,
    user: updatedDto,
  });
}
