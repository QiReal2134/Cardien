/* ==========================================================================
   Admin Routes · 后台概览、快审工作台、帖子审核、违禁词库、用户管理与站点配置
   全量统一使用 @shared/permissions `canAdminCap()` 门禁（根治 CODE-REVIEW P1-8）
   ========================================================================== */

import { createHash } from 'node:crypto';
import { Hono } from 'hono';
import {
  and,
  asc,
  desc,
  eq,
  gt,
  gte,
  inArray,
  isNull,
  lt,
  ne,
  or,
  sql,
  type SQL,
} from 'drizzle-orm';
import {
  ERROR_CODES,
  MAX_CUSTOM_TITLES_PER_USER,
  MAX_IMAGE_SIZE_BYTES,
  PRESIGN_READ_EXPIRES_SEC,
  type PostStatus,
} from '../../shared/constants';
import {
  COMMENT_EXP_REWARD,
  LEVEL_THRESHOLDS,
  POST_EXP_REWARD,
  clampLevel,
  computeLevelFromExp,
  computeLevelInfo,
  normalizeSpecialTitle,
  resolveUserTitles,
} from '../../shared/levels';
import { formatBannedLabel, isEffectivelyBanned } from '../../shared/ban';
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
  getOpLevel,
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
  adminTitleCreateSchema,
  adminTitleDeleteSchema,
  adminTitleGrantSchema,
  adminTitleRevokeSchema,
  adminTitleUpdateSchema,
  adminUpdateBlockSchema,
  adminUpdateConfigSchema,
  adminUpdateUserSchema,
  adminUsersQuerySchema,
} from '../../shared/schemas/admin';
import { MIN_IMAGE_SIZE_BYTES } from '../../shared/schemas/upload';
import { isPgUniqueViolation, type DbExecutor } from '../db/client';
import { ilikeEscaped } from '../db/escape';
import { saveSiteConfig } from '../db/queries/config';
import { loadCustomTitlesForUsers } from '../db/queries/custom-titles';
import { bumpUserExp } from '../db/queries/exp';
import { canUserViewPrivateBlock, loadViewableBlockIds } from '../db/queries/pinned';
import {
  auditLogs,
  blocks,
  contentReports,
  customTitles,
  forbiddenWords,
  ipAccessLogs,
  mediaAssets,
  moderationLogs,
  notifications,
  pinnedItems,
  posts,
  sessions,
  userCustomTitles,
  users,
} from '../db/schema';
import { invalidateUserCustomTitlesCache, type AuthUser } from '../middleware/auth';
import { invalidateLoginWallCache } from '../middleware/login-wall';
import { checkRouteRateLimit, flushIpAccessLogs } from '../middleware/rate-limit';
import { sanitizeTextInput } from '../middleware/security';
import {
  detectCampusPatterns,
  evaluateForbiddenWords,
  normalizeWord,
} from '../services/moderation';
import { randomId } from '../services/password';
import { validateNicknameWithRules } from '../services/profile';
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
  recountParentComments,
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

function requireAdminCap(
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
function canOperateOnRow(actor: AuthUser, target: OpTargetRow): boolean {
  if (target.id && target.id === actor.id) {
    return isSiteOwner(actor.role);
  }
  return canOperateOn(
    { role: actor.role, permissions: actor.permissions },
    { role: target.role ?? 'user', permissions: target.permissions ?? 0n },
  );
}

const OP_DENIED_MESSAGE = '仅可操作权限等级低于自己的账号';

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
  user: AuthUser,
  canManageBlocks: boolean,
  viewableBlockIds: Set<string> | null
): SQL[] {
  // 审核入口必须能查看所有可见性，否则待审私密帖会永久无法处理。
  const conds: SQL[] = [];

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

function parseReviewCursor(raw?: string): { createdAt: Date; id: string } | null {
  if (!raw) return null;
  const idx = raw.indexOf('|');
  if (idx === -1) return null;
  const ts = Date.parse(raw.slice(0, idx));
  const id = raw.slice(idx + 1).trim();
  if (!Number.isFinite(ts) || !id) return null;
  return { createdAt: new Date(ts), id };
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
      const monthAgo = new Date(todayStartMs - 29 * 86400_000);

      const [, viewableBlocks] = await Promise.all([
        cleanupExpiredSessions(db, now),
        !canManageBlocks ? loadViewableBlockIds(db, user.id) : Promise.resolve(null),
      ]);
      const scopeConds = buildAdminPostScopeConditions(user, canManageBlocks, viewableBlocks);

      const baseRootPostConds = [isNull(posts.parentId), eq(posts.isDeleted, false), ...scopeConds];

      const [
        postStatRows,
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
            totalPosts: sql<number>`COUNT(*)::int`,
            pendingPosts: sql<number>`COALESCE(SUM(CASE WHEN ${posts.isArchived} = false AND ${posts.status} IN ('pending', 'folded') THEN 1 ELSE 0 END), 0)::int`,
          })
          .from(posts)
          .leftJoin(blocks, eq(blocks.id, posts.blockId))
          .where(and(...baseRootPostConds)),
        db
          .select({
            newUsers: sql<number>`COALESCE(SUM(CASE WHEN ${users.createdAt} >= ${todayStart.toISOString()}::timestamptz THEN 1 ELSE 0 END), 0)::int`,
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

      const trend7d = [0, 0, 0, 0, 0, 0, 0];
      const trend30d = [0, 0, 0, 0, 0, 0, 0];
      const dailyLabels: string[] = [];
      for (let i = 6; i >= 0; i -= 1) {
        const d = new Date(todayStartMs - i * 86400_000 + SHANGHAI_OFFSET_MS);
        dailyLabels.push(
          `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`
        );
      }

      for (const r of trendHourRows) {
        const ts = r.hourKey ? Date.parse(`${r.hourKey}:00:00.000Z`) : Number.NaN;
        const cnt = Number(r.cnt || 0);
        if (!Number.isFinite(ts) || cnt <= 0) continue;
        const daysAgo = Math.floor((todayEndMs - 1 - ts) / 86400_000);
        if (daysAgo >= 0 && daysAgo < 7) trend7d[6 - daysAgo] += cnt;
        if (daysAgo >= 0 && daysAgo < 30) {
          const bucket = Math.min(6, Math.floor(((29 - daysAgo) * 7) / 30));
          trend30d[bucket] += cnt;
        }
      }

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
          pendingReviews: kpis.pendingPosts,
          blockedRequests: ipData.stats.totalBlocked,
          activeBlocks: Number(activeBlockRows[0]?.c ?? 0),
        },
        trends: { '7d': trend7d, '30d': trend30d },
        trend: dailyLabels.map((date, idx) => ({ date, count: trend7d[idx] ?? 0 })),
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
          authorName: p.isAnonymous ? '匿名同学' : p.authorName || '未知',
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

      const canManageBlocks = canAdminCap(user.permissions, 'manageBlocks', user.role);
      const canManageUsers = canAdminCap(user.permissions, 'manageUsers', user.role);
      const revealAnonymousAuthor = isSiteOwner(user.role);
      const viewableBlocks = !canManageBlocks ? await loadViewableBlockIds(db, user.id) : null;
      const scopeConds = buildAdminPostScopeConditions(user, canManageBlocks, viewableBlocks);

      const conds: SQL[] = [
        eq(posts.isDeleted, false),
        ...scopeConds,
        /* 允许待审核评论进入快审队列，防止命中复审的评论永久不可见且无审核出口 */
        ...(statusFilter === 'pending'
          ? []
          : [or(isNull(posts.parentId), eq(posts.status, 'pending'))!]),
      ];
      if (statusFilter !== 'all') {
        conds.push(eq(posts.status, statusFilter));
      }
      if (cursor) {
        conds.push(
          or(
            lt(posts.createdAt, cursor.createdAt),
            and(eq(posts.createdAt, cursor.createdAt), lt(posts.id, cursor.id))
          )!
        );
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
          status: posts.status,
          reportCount: posts.reportCount,
          reviewReason: posts.reviewReason,
          createdAt: posts.createdAt,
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
      const allMediaIds = [...new Set(sliced.flatMap((r) => (Array.isArray(r.mediaIds) ? r.mediaIds : [])))];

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

      /* 为审核员生成 5 分钟私密/隔离图片预览链接 */
      const mediaPreviewMap = new Map<
        string,
        { id: string; url: string | null; visibility: 'public' | 'private'; status: string; mimeType: string }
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
          });
        })
      );

      const items = sliced.map((p) => {
        const modAgg = modByPost.get(p.id);
        const media = (Array.isArray(p.mediaIds) ? p.mediaIds : [])
          .map((id) => mediaPreviewMap.get(id))
          .filter((m): m is NonNullable<typeof m> => Boolean(m));

        return {
          id: p.id,
          parentId: p.parentId ?? null,
          targetType: p.parentId ? ('comment' as const) : ('post' as const),
          title: p.title,
          content: p.content,
          blockName: p.blockName || '未分类',
          blockSlug: p.blockSlug || null,
          authorId: revealAnonymousAuthor || !p.isAnonymous ? p.authorId : null,
          authorName: p.isAnonymous ? '匿名同学' : p.authorName || '未知',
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
          ? `${last.createdAt instanceof Date ? last.createdAt.toISOString() : String(last.createdAt)}|${last.id}`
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

      /* 先在数据库事务内原子抢占状态更新，提交成功后再执行对象存储转正（避免并发冲突导致隔离源对象被提前删光） */
      const reviewMediasToPromote: Array<{
        id: string;
        r2Key: string;
        visibility: 'public' | 'private';
        mimeType: string;
      }> = [];

      type Outcome = { kind: 'ok' } | { kind: 'conflict' } | { kind: 'not_found' };
      const outcome: Outcome = await db.transaction(async (tx) => {
        if (action === 'approve') {
          if (postRow.status === 'pending') {
            const priorHumanReview = await tx
              .select({ id: moderationLogs.id })
              .from(moderationLogs)
              .where(
                and(
                  eq(moderationLogs.targetType, 'post'),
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
                        eq(auditLogs.action, 'create_post')
                      )
                    )
                    .limit(1)
                : [];
            const isFirstApproval =
              priorHumanReview.length === 0 && priorAutoPublishAudit.length === 0;

            const upd = await tx
              .update(posts)
              .set({
                status: 'published',
                isArchived: false,
                reviewReason: null,
                updatedAt: now,
              })
              .where(
                and(eq(posts.id, id), eq(posts.isDeleted, false), eq(posts.status, 'pending'))
              )
              .returning({ id: posts.id });

            if (upd.length === 0) return { kind: 'conflict' };
            /* 首次审核通过：若是评论则同步递增父帖 commentCount、补发评论 EXP 并发送回复通知；主帖补发发帖 EXP */
            if (isFirstApproval && postRow.parentId) {
              await tx
                .update(posts)
                .set({
                  commentCount: sql`${posts.commentCount} + 1`,
                  updatedAt: now,
                })
                .where(and(eq(posts.id, postRow.parentId), eq(posts.isDeleted, false)));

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
                const [parentPost] = await tx
                  .select({ authorId: posts.authorId })
                  .from(posts)
                  .where(and(eq(posts.id, postRow.parentId), eq(posts.isDeleted, false)))
                  .limit(1);
                recipientId = parentPost?.authorId ?? null;
              }
              if (recipientId && recipientId !== postRow.authorId) {
                const actorLabel = postRow.isAnonymous ? '匿名同学' : postRow.authorName || '同学';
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
            }
            if (isFirstApproval && postRow.authorId) {
              await bumpUserExp(
                tx,
                postRow.authorId,
                postRow.parentId ? COMMENT_EXP_REWARD : POST_EXP_REWARD,
                { now }
              );
            }
          } else {
            const upd = await tx
              .update(posts)
              .set({
                status: 'published',
                isArchived: false,
                reviewReason: null,
                updatedAt: now,
              })
              .where(and(eq(posts.id, id), eq(posts.isDeleted, false)))
              .returning({ id: posts.id });
            if (upd.length === 0) return { kind: 'not_found' };
          }

          /* 审批恢复后清零举报计数，并按实际可见评论重算父帖 commentCount（覆盖 folded/pending 恢复） */
          await tx
            .update(posts)
            .set({ reportCount: 0, updatedAt: now })
            .where(eq(posts.id, id));
          if (postRow.parentId) {
            await recountParentComments(tx, postRow.parentId);
          }

          if (Array.isArray(postRow.mediaIds) && postRow.mediaIds.length > 0) {
            const reviewMedias = await tx
              .select({
                id: mediaAssets.id,
                r2Key: mediaAssets.r2Key,
                visibility: mediaAssets.visibility,
                mimeType: mediaAssets.mimeType,
              })
              .from(mediaAssets)
              .where(and(inArray(mediaAssets.id, postRow.mediaIds), eq(mediaAssets.status, 'review')));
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
          nextStatus = 'published';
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
          await recountParentComments(tx, postRow.parentId);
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
          await recountParentComments(tx, postRow.parentId);
        }
        await tx.insert(moderationLogs).values({
          id: randomId('mod'),
          targetType: 'post',
          targetId: id,
          stage: 'human',
          decision:
            action === 'approve' ? 'approve' : action === 'hide' ? 'review' : 'reject',
          riskTags: [],
          rawSnapshot: null,
          detail: { action, reason: rejectReason || null, bannedAuthor },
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
        return { kind: 'ok' };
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
          const magic = await storage.inspectObjectMagicBytes(m.r2Key);
          const rawBytes = await storage.getObjectBytes(m.r2Key, MAX_IMAGE_SIZE_BYTES + 1);
          if (
            !magic.valid ||
            !magic.detectedMime ||
            !rawBytes ||
            rawBytes.byteLength < MIN_IMAGE_SIZE_BYTES ||
            rawBytes.byteLength > MAX_IMAGE_SIZE_BYTES
          ) {
            if (magic.failureKind === 'content' || (rawBytes && (rawBytes.byteLength < MIN_IMAGE_SIZE_BYTES || rawBytes.byteLength > MAX_IMAGE_SIZE_BYTES))) {
              await storage.deleteObject(m.r2Key).catch(() => {});
              await db
                .update(mediaAssets)
                .set({
                  status: 'blocked',
                  modProvider: 'human',
                  modDetail: { reason: 'failed_reverify_before_promote', magicReason: magic.reason ?? null },
                  updatedAt: now,
                })
                .where(and(eq(mediaAssets.id, m.id), eq(mediaAssets.status, 'review')));
            } else {
              pendingMediaCount += 1;
            }
            continue;
          }

          const actualSha256 = createHash('sha256').update(rawBytes).digest('hex');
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
                sizeBytes: rawBytes.byteLength,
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

      await invalidateBlocksCache(kv);
      return ok(c, { id, action, updated: true, status: nextStatus, bannedAuthor, pendingMediaCount });
    })

    /* 5. 更新站点配置（支持 4 档审核策略与夜间托管时段） */
    .put('/config', async (c) => {
      const gate = requireAdminCap(c, 'manageConfig');
      if (!gate.ok) return gate.response;
      const { user } = gate;

      const parsed = await parseJsonBody(c, adminUpdateConfigSchema);
      if (!parsed.ok) return parsed.response;

      const saved = await saveSiteConfig(db, parsed.data, true, kv);
      await invalidateLoginWallCache(kv);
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
        }
      );

      return ok(c, saved);
    })
    .post('/config', async (c) => {
      const gate = requireAdminCap(c, 'manageConfig');
      if (!gate.ok) return gate.response;
      const { user } = gate;

      const parsed = await parseJsonBody(c, adminUpdateConfigSchema);
      if (!parsed.ok) return parsed.response;

      const saved = await saveSiteConfig(db, parsed.data, true, kv);
      await invalidateLoginWallCache(kv);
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
        loadCustomTitlesForUsers(db, userIds),
        inviterIds.length > 0
          ? db
              .select({ id: users.id, name: users.name, username: users.username })
              .from(users)
              .where(inArray(users.id, inviterIds))
          : Promise.resolve([]),
        userIds.length > 0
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
        const canGrantTitle = canEdit && canAdminCap(user.permissions, 'manageTitles', user.role);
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
          invitedBy: u.invitedBy ?? null,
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

    /* 7.1 自定义称号库：先建称号（名称 + 颜色），再批量授予 / 收回
       独立 manageTitles 门禁；所有改动均受 op 等级约束（只能动比自己低的账号） */
    .get('/titles', async (c) => {
      const gate = requireAdminCap(c, 'manageTitles');
      if (!gate.ok) return gate.response;

      const rows = await db
        .select({
          id: customTitles.id,
          name: customTitles.name,
          color: customTitles.color,
          createdAt: customTitles.createdAt,
          holderCount: sql<number>`(
            SELECT COUNT(*)::int FROM ${userCustomTitles} uct
            WHERE uct.title_id = ${customTitles.id}
          )`,
        })
        .from(customTitles)
        .orderBy(asc(customTitles.createdAt));

      return ok(c, {
        items: rows.map((r) => ({
          id: r.id,
          name: r.name,
          color: r.color,
          holderCount: Number(r.holderCount ?? 0),
          createdAt: r.createdAt instanceof Date ? r.createdAt.toISOString() : String(r.createdAt),
        })),
      });
    })

    .post('/titles', async (c) => {
      const gate = requireAdminCap(c, 'manageTitles');
      if (!gate.ok) return gate.response;
      const { user } = gate;

      const parsed = await parseJsonBody(c, adminTitleCreateSchema);
      if (!parsed.ok) return parsed.response;
      const { name, color } = parsed.data;

      const rules = await loadEnabledForbiddenWords(db, deps.kv);
      const nameMod = evaluateForbiddenWords(rules, { content: name });
      if (nameMod.decision !== 'pass') {
        return fail(c, ERROR_CODES.FORBIDDEN_WORD, '称号名称疑似包含不当词汇', 400);
      }

      const id = randomId('ttl');
      const nowMs = deps.now ? deps.now() : Date.now();
  const now = new Date(nowMs);
      try {
        await db.transaction(async (tx) => {
          await tx.insert(customTitles).values({
            id,
            name,
            color: color.toUpperCase(),
            createdBy: user.id,
            createdAt: now,
            updatedAt: now,
          });
          await writeAudit(
            tx,
            { id: user.id, name: user.name },
            'create_title',
            'custom_title',
            id,
            { message: `新建称号「${name}」(${color.toUpperCase()})` },
            now,
          );
        });
      } catch (err) {
        if (isPgUniqueViolation(err)) {
          return fail(c, ERROR_CODES.CONFLICT, '已存在同名称号，请换一个名称', 409);
        }
        throw err;
      }

      return ok(c, { id, name, color: color.toUpperCase(), holderCount: 0 }, 201);
    })

    .patch('/titles', async (c) => {
      const gate = requireAdminCap(c, 'manageTitles');
      if (!gate.ok) return gate.response;
      const { user } = gate;

      const parsed = await parseJsonBody(c, adminTitleUpdateSchema);
      if (!parsed.ok) return parsed.response;
      const { id, name, color } = parsed.data;

      if (name !== undefined) {
        const rules = await loadEnabledForbiddenWords(db, deps.kv);
        const nameMod = evaluateForbiddenWords(rules, { content: name });
        if (nameMod.decision !== 'pass') {
          return fail(c, ERROR_CODES.FORBIDDEN_WORD, '称号名称疑似包含不当词汇', 400);
        }
      }

      try {
        const outcome = await db.transaction(async (tx) => {
          await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`custom-title:${id}`}))`);
          const existingRows = await tx.select().from(customTitles).where(eq(customTitles.id, id)).limit(1);
          const existing = existingRows[0];
          if (!existing) return { kind: 'not_found' as const };

          /* 称号改动会影响全部持有者：只要有持有者 op 不低于自己即拒绝 */
          const holders = await tx
            .select({ id: users.id, role: users.role, permissions: users.permissions })
            .from(userCustomTitles)
            .innerJoin(users, eq(users.id, userCustomTitles.userId))
            .where(eq(userCustomTitles.titleId, id));
          if (holders.some((h) => !canOperateOnRow(user, h))) {
            return { kind: 'forbidden' as const };
          }

          const next = {
            name: name ?? existing.name,
            color: (color ?? existing.color).toUpperCase(),
            updatedAt: new Date(),
          };
          await tx.update(customTitles).set(next).where(eq(customTitles.id, id));
          await writeAudit(
            tx,
            { id: user.id, name: user.name },
            'update_title',
            'custom_title',
            id,
            { message: `更新称号「${next.name}」(${next.color})` },
            next.updatedAt,
          );
          return { kind: 'ok' as const, next };
        });
        if (outcome.kind === 'not_found') {
          return fail(c, ERROR_CODES.NOT_FOUND, '称号不存在', 404);
        }
        if (outcome.kind === 'forbidden') {
          return fail(c, ERROR_CODES.FORBIDDEN, '该称号被权限等级不低于你的账号持有，无法修改', 403);
        }
        invalidateUserCustomTitlesCache(db);
        return ok(c, { id, name: outcome.next.name, color: outcome.next.color, updated: true });
      } catch (err) {
        if (isPgUniqueViolation(err)) {
          return fail(c, ERROR_CODES.CONFLICT, '已存在同名称号，请换一个名称', 409);
        }
        throw err;
      }
    })

    .delete('/titles', async (c) => {
      const gate = requireAdminCap(c, 'manageTitles');
      if (!gate.ok) return gate.response;
      const { user } = gate;

      const parsed = await parseJsonBody(c, adminTitleDeleteSchema);
      if (!parsed.ok) return parsed.response;
      const { id } = parsed.data;

      const outcome = await db.transaction(async (tx) => {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`custom-title:${id}`}))`);
        /* 删除会连带剥夺全部持有者：只要有持有者 op 不低于自己即拒绝 */
        const holders = await tx
          .select({ id: users.id, role: users.role, permissions: users.permissions })
          .from(userCustomTitles)
          .innerJoin(users, eq(users.id, userCustomTitles.userId))
          .where(eq(userCustomTitles.titleId, id));
        if (holders.some((h) => !canOperateOnRow(user, h))) {
          return { kind: 'forbidden' as const };
        }

        const [deleted] = await tx
          .delete(customTitles)
          .where(eq(customTitles.id, id))
          .returning({ id: customTitles.id, name: customTitles.name });

        if (!deleted) return { kind: 'not_found' as const };

        await writeAudit(
          tx,
          { id: user.id, name: user.name },
          'delete_title',
          'custom_title',
          id,
          { message: `删除称号「${deleted.name}」及其全部授予记录` },
          new Date(),
        );
        return { kind: 'ok' as const };
      });

      if (outcome.kind === 'forbidden') {
        return fail(c, ERROR_CODES.FORBIDDEN, '该称号被权限等级不低于你的账号持有，无法删除', 403);
      }
      if (outcome.kind === 'not_found') {
        return fail(c, ERROR_CODES.NOT_FOUND, '称号不存在', 404);
      }

      invalidateUserCustomTitlesCache(db);
      return ok(c, { id, deleted: true });
    })

    .post('/titles/grant', async (c) => {
      const gate = requireAdminCap(c, 'manageTitles');
      if (!gate.ok) return gate.response;
      const { user } = gate;

      const parsed = await parseJsonBody(c, adminTitleGrantSchema);
      if (!parsed.ok) return parsed.response;
      const { titleId, userIds } = parsed.data;

      const [title] = await db.select().from(customTitles).where(eq(customTitles.id, titleId)).limit(1);
      if (!title) return fail(c, ERROR_CODES.NOT_FOUND, '称号不存在', 404);

      const uniqueIds = [...new Set(userIds)];

      /* 单人持有上限校验 + 目标用户权限校验 + 授予必须在同一事务内完成。
         在事务内先对【每个目标用户】按 id 升序取事务级 advisory 锁，再在锁内查询目标用户、校验 op、统计与插入，
         避免事务外 TOCTOU 与并发超限。 */
      const nowMs = deps.now ? deps.now() : Date.now();
      const now = new Date(nowMs);
      const txResult = await db.transaction(async (tx) => {
        for (const uid of [...uniqueIds].sort()) {
          await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`title-grant-user:${uid}`}))`);
        }

        const targets = await tx
          .select({ id: users.id, role: users.role, permissions: users.permissions })
          .from(users)
          .where(inArray(users.id, uniqueIds));
        if (targets.length === 0) {
          return { kind: 'not_found' as const };
        }

        /* op 校验：只能授予 op 严格低于自己的账号 */
        const blocked = targets.find((t) => !canOperateOnRow(user, t));
        if (blocked) {
          return { kind: 'forbidden' as const };
        }

        const held = await tx
          .select({ userId: userCustomTitles.userId, cnt: sql<number>`COUNT(*)::int` })
          .from(userCustomTitles)
          .where(inArray(userCustomTitles.userId, uniqueIds))
          .groupBy(userCustomTitles.userId);
        const heldMap = new Map(held.map((r) => [r.userId, Number(r.cnt ?? 0)]));

        const existing = await tx
          .select({ userId: userCustomTitles.userId })
          .from(userCustomTitles)
          .where(
            and(
              eq(userCustomTitles.titleId, titleId),
              inArray(userCustomTitles.userId, uniqueIds),
            ),
          );
        const alreadyHas = new Set(existing.map((r) => r.userId));

        const grantIds = targets
          .map((t) => t.id)
          .filter((id) => !alreadyHas.has(id) && (heldMap.get(id) ?? 0) < MAX_CUSTOM_TITLES_PER_USER);

        if (grantIds.length > 0) {
          await tx
            .insert(userCustomTitles)
            .values(
              grantIds.map((uid) => ({
                userId: uid,
                titleId,
                grantedBy: user.id,
                grantedAt: now,
              })),
            )
            .onConflictDoNothing();
          await writeAudit(
            tx,
            { id: user.id, name: user.name },
            'grant_title',
            'custom_title',
            titleId,
            {
              message: `授予称号「${title.name}」给 ${grantIds.length} 位用户`,
              userIds: grantIds,
            },
            now,
          );
        }

        return {
          kind: 'ok' as const,
          toGrant: grantIds,
          skipped: uniqueIds.filter((id) => !grantIds.includes(id)),
        };
      });

      if (txResult.kind === 'not_found') return fail(c, ERROR_CODES.NOT_FOUND, '未找到目标用户', 404);
      if (txResult.kind === 'forbidden') return fail(c, ERROR_CODES.FORBIDDEN, OP_DENIED_MESSAGE, 403);
      const { toGrant, skipped } = txResult;

      for (const uid of toGrant) {
        invalidateUserCustomTitlesCache(db, uid);
      }
      return ok(c, { granted: toGrant.length, skipped, titleId });
    })

    .post('/titles/revoke', async (c) => {
      const gate = requireAdminCap(c, 'manageTitles');
      if (!gate.ok) return gate.response;
      const { user } = gate;

      const parsed = await parseJsonBody(c, adminTitleRevokeSchema);
      if (!parsed.ok) return parsed.response;
      const { titleId, userIds } = parsed.data;

      const [title] = await db.select().from(customTitles).where(eq(customTitles.id, titleId)).limit(1);
      if (!title) return fail(c, ERROR_CODES.NOT_FOUND, '称号不存在', 404);

      const uniqueIds = [...new Set(userIds)];
      /* op 校验：只能收回 op 严格低于自己的账号 */
      const targets = await db
        .select({ id: users.id, role: users.role, permissions: users.permissions })
        .from(users)
        .where(inArray(users.id, uniqueIds));
      const blocked = targets.find((t) => !canOperateOnRow(user, t));
      if (blocked) {
        return fail(c, ERROR_CODES.FORBIDDEN, OP_DENIED_MESSAGE, 403);
      }

      const nowMs = deps.now ? deps.now() : Date.now();
  const now = new Date(nowMs);
      const revoked = await db.transaction(async (tx) => {
        const removed = await tx
          .delete(userCustomTitles)
          .where(
            and(
              eq(userCustomTitles.titleId, titleId),
              inArray(userCustomTitles.userId, uniqueIds),
            ),
          )
          .returning({ userId: userCustomTitles.userId });
        await writeAudit(
          tx,
          { id: user.id, name: user.name },
          'revoke_title',
          'custom_title',
          titleId,
          { message: `收回称号「${title.name}」，影响 ${removed.length} 位用户`, userIds: uniqueIds },
          now,
        );
        return removed.length;
      });

      for (const uid of uniqueIds) {
        invalidateUserCustomTitlesCache(db, uid);
      }
      return ok(c, { revoked, titleId });
    })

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

      const existingRows = await db
        .select({ id: blocks.id, slug: blocks.slug, name: blocks.name })
        .from(blocks)
        .where(eq(blocks.id, id))
        .limit(1);
      const existing = existingRows[0];
      if (!existing) return fail(c, ERROR_CODES.NOT_FOUND, '板块不存在', 404);

      const postRows = await db
        .select({ c: sql<number>`COUNT(*)::int` })
        .from(posts)
        .where(eq(posts.blockId, id));
      const postCount = Number(postRows[0]?.c ?? 0);
      if (postCount > 0) {
        return fail(
          c,
          ERROR_CODES.CONFLICT,
          `该板块下仍有 ${postCount} 条内容，请先迁移或删除后再删除板块`,
          409
        );
      }

      await db.transaction(async (tx) => {
        await tx.delete(blocks).where(eq(blocks.id, id));
        await writeAudit(
          tx,
          { id: user.id, name: user.name },
          'delete_block',
          'block',
          id,
          { message: `删除板块「${existing.name}」(${existing.slug})` }
        );
      });

      await invalidateBlocksCache(kv);
      return ok(c, { id, deleted: true });
    })

    /* 手动检查更新：站长专属（manageConfig 为 owner-only 能力），纯只读
       不执行任何更新动作——更新由 deploy/update.sh 在服务进程外完成（见 RELEASE.md） */
    .get('/update-check', async (c) => {
      const gate = requireAdminCap(c, 'manageConfig');
      if (!gate.ok) return gate.response;

      const clientIp = c.get('clientIp') || 'unknown';
      const nowMs = deps.now ? deps.now() : Date.now();
      const rl = await checkRouteRateLimit(kv, 'admin-update-check', clientIp, 6, 60_000, nowMs);
      if (!rl.allowed) {
        c.header('Retry-After', String(rl.retryAfterSec));
        return fail(c, ERROR_CODES.RATE_LIMITED, '检查更新过于频繁，请稍后再试', 429);
      }

      const result = await checkForUpdate({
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
      const targetTag = typeof body.targetTag === 'string' ? body.targetTag.trim() : '';
      if (targetTag && !isValidUpdateTargetTag(targetTag)) {
        return fail(c, ERROR_CODES.VALIDATION_ERROR, '目标版本号格式非法', 400);
      }

      const dir = resolveUpdateStateDir(env.UPDATE_STATE_DIR);
      const result = await requestUpdate({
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
          message: `触发一键更新${targetTag ? `（目标 ${targetTag}）` : ''}`,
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
            eq(users.isBanned, false),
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
      statusTags.push(nextVerified ? '已认证同学' : '取消同学认证');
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
