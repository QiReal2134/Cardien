/* ==========================================================================
   Report Routes · 第 4 层社区举报去重 + 3 人自动折叠熔断 + 管理员 Webhook 告警
   ========================================================================== */

import { Hono } from 'hono';
import { and, eq, sql } from 'drizzle-orm';
import {
  ERROR_CODES,
  REPORT_AUTO_FOLD_THRESHOLD,
} from '../../shared/constants';
import { isEffectivelyBanned } from '../../shared/ban';
import { createReportSchema } from '../../shared/schemas/report';
import { PERM, hasPerm } from '../../shared/permissions';
import { isPgUniqueViolation } from '../db/client';
import { canUserSeePost } from '../db/queries/pinned';
import {
  blocks,
  chatMessages,
  contentReports,
  moderationLogs,
  pinnedItems,
  posts,
  users,
} from '../db/schema';
import { checkRouteRateLimit } from '../middleware/rate-limit';
import { sanitizeTextInput } from '../middleware/security';
import { evaluateReportThreshold } from '../services/moderation';
import { dispatchRuntimeWebhooks } from '../services/extensions';
import { refreshPostTagCounts } from '../services/blog-helpers';
import { randomId } from '../services/password';
import {
  broadcastChatEvent,
  fail,
  invalidateBlocksCache,
  ok,
  parseJsonBody,
  recountParentComments,
  resolveAdminUrl,
  scheduleBackground,
  writeAudit,
  type AppDeps,
  type AppHonoEnv,
} from './context';
import { isNotEffectivelyBannedSql } from './ban-filter';

class DuplicateReportError extends Error {}

export function createReportRoutes(deps: AppDeps) {
  const { db, kv, env, moderation } = deps;

  return new Hono<AppHonoEnv>().post('/report', async (c) => {
    const user = c.get('user');
    if (!user) return fail(c, ERROR_CODES.UNAUTHORIZED, '请先登录后再提交举报', 401);
    if (!hasPerm(user.permissions, PERM.CREATE_COMMENT)) {
      return fail(c, ERROR_CODES.FORBIDDEN, '当前账号已被禁言，暂无法提交举报', 403);
    }

    const nowMs = deps.now ? deps.now() : Date.now();
    const rl = await checkRouteRateLimit(kv, 'report', user.id, 20, 60_000, nowMs);
    if (!rl.allowed) {
      c.header('Retry-After', String(rl.retryAfterSec));
      return fail(c, ERROR_CODES.RATE_LIMITED, '举报过于频繁，请稍后再试', 429);
    }

    const parsed = await parseJsonBody(c, createReportSchema);
    if (!parsed.ok) return parsed.response;
    const { targetType, targetId, reasonCode } = parsed.data;
    const detail = sanitizeTextInput(parsed.data.detail || '').slice(0, 500);

    let chatRoomId: string | null = null;
    /* 管理员/官方公告作者的内容不参与「3 人举报自动折叠」，防止小号凑数下架官方公告并取消置顶 */
    let isOfficialAuthor = false;

    /* 校验被举报对象存在且当前用户有权看到，避免越权探测 */
    if (targetType === 'post' || targetType === 'comment') {
      const targetRows = await db
        .select({
          id: posts.id,
          parentId: posts.parentId,
          authorId: posts.authorId,
          blockId: posts.blockId,
          visibility: posts.visibility,
          status: posts.status,
          isDeleted: posts.isDeleted,
          isArchived: posts.isArchived,
          blockIsPrivate: blocks.isPrivate,
          authorRole: users.role,
          authorPermissions: users.permissions,
          authorIsBanned: users.isBanned,
          authorBannedUntil: users.bannedUntil,
        })
        .from(posts)
        .leftJoin(blocks, eq(blocks.id, posts.blockId))
        .leftJoin(users, eq(users.id, posts.authorId))
        .where(eq(posts.id, targetId))
        .limit(1);

      const target = targetRows[0];
      if (!target || target.isDeleted) {
        return fail(c, ERROR_CODES.NOT_FOUND, '举报目标不存在或已删除', 404);
      }
      if (isEffectivelyBanned(target.authorIsBanned, target.authorBannedUntil, nowMs) && !hasPerm(user.permissions, PERM.MODERATE_POST)) {
        return fail(c, ERROR_CODES.NOT_FOUND, '举报目标不存在或已删除', 404);
      }
      if (target.authorId === user.id) {
        return fail(c, ERROR_CODES.INVALID_OPERATION, '不能举报自己发布的内容', 400);
      }
      isOfficialAuthor = Boolean(
        (target.authorRole && target.authorRole !== 'user') ||
          hasPerm(target.authorPermissions, PERM.ACCESS_ADMIN)
      );
      if (targetType === 'post' && target.parentId !== null) {
        return fail(c, ERROR_CODES.NOT_FOUND, '举报目标不存在', 404);
      }
      if (targetType === 'comment' && target.parentId === null) {
        return fail(c, ERROR_CODES.NOT_FOUND, '举报目标不存在', 404);
      }

      if (targetType === 'post') {
        const canSee = await canUserSeePost(db, target, {
          id: user.id,
          permissions: user.permissions,
          role: user.role,
        });
        if (!canSee) {
          return fail(c, ERROR_CODES.NOT_FOUND, '举报目标不存在或无权查看', 404);
        }
      } else {
        /* targetType === 'comment'：必须校验所属父帖可见性，防止越权探测/折叠私密帖或私密板块评论 */
        if (target.status !== 'published') {
          return fail(c, ERROR_CODES.NOT_FOUND, '举报目标不存在或无权查看', 404);
        }
        const parentRows = await db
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
          .leftJoin(blocks, eq(blocks.id, posts.blockId))
          .leftJoin(users, eq(users.id, posts.authorId))
          .where(eq(posts.id, target.parentId!))
          .limit(1);

        const parent = parentRows[0];
        const canSeeParent =
          parent &&
          !isEffectivelyBanned(parent.authorIsBanned, parent.authorBannedUntil, nowMs) &&
          (await canUserSeePost(db, parent, {
            id: user.id,
            permissions: user.permissions,
            role: user.role,
          }));
        if (!canSeeParent) {
          return fail(c, ERROR_CODES.NOT_FOUND, '举报目标不存在或无权查看', 404);
        }
      }
    } else if (targetType === 'chat_message') {
      const msgRows = await db
        .select({
          id: chatMessages.id,
          roomId: chatMessages.roomId,
          authorId: chatMessages.authorId,
          moderationStatus: chatMessages.moderationStatus,
          isDeleted: chatMessages.isDeleted,
          authorRole: users.role,
          authorPermissions: users.permissions,
          authorIsBanned: users.isBanned,
          authorBannedUntil: users.bannedUntil,
        })
        .from(chatMessages)
        .leftJoin(users, eq(users.id, chatMessages.authorId))
        .where(eq(chatMessages.id, targetId))
        .limit(1);
      const msg = msgRows[0];
      if (
        !msg ||
        msg.isDeleted ||
        msg.moderationStatus !== 'approved' ||
        (isEffectivelyBanned(msg.authorIsBanned, msg.authorBannedUntil, nowMs) && !hasPerm(user.permissions, PERM.MODERATE_POST))
      ) {
        return fail(c, ERROR_CODES.NOT_FOUND, '消息不存在或已撤回', 404);
      }
      if (msg.authorId === user.id) {
        return fail(c, ERROR_CODES.INVALID_OPERATION, '不能举报自己发送的消息', 400);
      }
      isOfficialAuthor = Boolean(
        (msg.authorRole && msg.authorRole !== 'user') ||
          hasPerm(msg.authorPermissions, PERM.ACCESS_ADMIN)
      );
      chatRoomId = msg.roomId;
    }

    const now = new Date(nowMs);
    const reportId = randomId('rep');
    let distinctCount = 0;
    let autoFolded = false;
    let newlyFolded = false;
    let reasonList: string[] = [reasonCode];

    try {
      await db.transaction(async (tx) => {
        /* 串行化同一目标的并发举报计数，防止 READ COMMITTED 下 2/3 号举报互相不可见而跳过自动折叠 */
        if (targetType === 'post' || targetType === 'comment') {
          await tx
            .select({ id: posts.id })
            .from(posts)
            .where(eq(posts.id, targetId))
            .for('update')
            .limit(1);
        } else if (targetType === 'chat_message') {
          await tx
            .select({ id: chatMessages.id })
            .from(chatMessages)
            .where(eq(chatMessages.id, targetId))
            .for('update')
            .limit(1);
        }

        const inserted = await tx
          .insert(contentReports)
          .values({
            id: reportId,
            targetType,
            targetId,
            reporterId: user.id,
            reasonCode,
            detail,
            status: 'open',
            createdAt: now,
          })
          .onConflictDoNothing()
          .returning({ id: contentReports.id });

        if (inserted.length === 0) {
          throw new DuplicateReportError();
        }

        const countRows = await tx
          .select({
            cnt: sql<number>`COUNT(DISTINCT ${contentReports.reporterId})::int`,
          })
          .from(contentReports)
          .innerJoin(users, eq(users.id, contentReports.reporterId))
          .where(
            and(
              eq(contentReports.targetType, targetType),
              eq(contentReports.targetId, targetId),
              eq(contentReports.status, 'open'),
              isNotEffectivelyBannedSql(now)
            )
          );

        distinctCount = Number(countRows[0]?.cnt ?? 1);
        const evalRes = evaluateReportThreshold(distinctCount, REPORT_AUTO_FOLD_THRESHOLD);
        autoFolded = evalRes.shouldAutoFold && !isOfficialAuthor;

        if (targetType === 'post' || targetType === 'comment') {
          await tx
            .update(posts)
            .set({ reportCount: distinctCount, updatedAt: now })
            .where(eq(posts.id, targetId));

          if (autoFolded) {
            const foldedRows = await tx
              .update(posts)
              .set({
                status: 'folded',
                isPinned: false,
                reviewReason: `收到 ${distinctCount} 位不同用户举报，已自动折叠待审`,
                updatedAt: now,
              })
              .where(
                and(
                  eq(posts.id, targetId),
                  eq(posts.isDeleted, false),
                  eq(posts.status, 'published')
                )
              )
              .returning({ id: posts.id, parentId: posts.parentId });

            if (foldedRows.length > 0) {
              newlyFolded = true;
              await recountParentComments(tx, foldedRows[0]?.parentId ?? null, now);
              if (targetType === 'post') await refreshPostTagCounts(tx, targetId, undefined, now);
              await tx
                .delete(pinnedItems)
                .where(and(eq(pinnedItems.targetType, 'post'), eq(pinnedItems.targetId, targetId)));
            }
          }
        } else if (targetType === 'chat_message' && autoFolded) {
          const recalledRows = await tx
            .update(chatMessages)
            .set({ isDeleted: true, moderationStatus: 'recalled', recalledAt: now })
            .where(and(eq(chatMessages.id, targetId), eq(chatMessages.isDeleted, false)))
            .returning({ id: chatMessages.id });
          newlyFolded = recalledRows.length > 0;
        }

        if (newlyFolded) {
          const allReasonRows = await tx
            .select({ reasonCode: contentReports.reasonCode })
            .from(contentReports)
            .where(
              and(
                eq(contentReports.targetType, targetType),
                eq(contentReports.targetId, targetId),
                eq(contentReports.status, 'open')
              )
            );
          reasonList = [...new Set(allReasonRows.map((r) => r.reasonCode))];

          await tx.insert(moderationLogs).values({
            id: randomId('mod'),
            targetType,
            targetId,
            stage: 'report_fold',
            decision: 'fold',
            riskTags: reasonList,
            rawSnapshot: null,
            detail: { reportCount: distinctCount, reasons: reasonList },
            operatorId: null,
            createdAt: now,
          });

          await writeAudit(
            tx,
            null,
            'report_autofold',
            targetType,
            targetId,
            {
              message: `内容 ${targetType}:${targetId} 收到 ${distinctCount} 人举报，触发自动折叠`,
              reportCount: distinctCount,
              reasons: reasonList,
            },
            now
          );
        }
      });
    } catch (err) {
      if (err instanceof DuplicateReportError || isPgUniqueViolation(err)) {
        return fail(c, ERROR_CODES.ALREADY_REPORTED, '你已经举报过该内容，请等待管理员处理', 409);
      }
      throw err;
    }

    scheduleBackground(c, deps, dispatchRuntimeWebhooks(
      db, 'report.created', { reportId, targetType, targetId, reasonCode, autoFolded }, { fetchFn: deps.fetchFn, lookupFn: deps.dnsLookup },
    ));

    if (newlyFolded) {
      if (targetType === 'post') {
        await invalidateBlocksCache(kv);
      }

      scheduleBackground(
        c,
        deps,
        moderation.notifyReportAutofold({
          targetType,
          targetId,
          reportCount: distinctCount,
          reasons: reasonList,
          adminUrl: resolveAdminUrl(env, '/admin/review'),
        })
      );

      if (targetType === 'chat_message' && chatRoomId) {
        scheduleBackground(
          c,
          deps,
          broadcastChatEvent(deps, chatRoomId, 'recall_message', {
            id: targetId,
            roomId: chatRoomId,
          })
        );
      }
    }

    return ok(c, {
      reported: true,
      reportId,
      reportCount: distinctCount,
      autoFolded,
      message: autoFolded
        ? '举报已提交，该内容已达到社区保护阈值并自动折叠转待审'
        : '举报已提交，感谢共同维护社区环境',
    });
  });
}
