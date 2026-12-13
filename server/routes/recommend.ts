/* ==========================================================================
   Core pin management · legacy unpin URL shared with extension targets
   ========================================================================== */

import { Hono } from 'hono';
import { and, eq, isNull } from 'drizzle-orm';
import { ERROR_CODES, isValidPostId } from '../../shared/constants';
import { isPluginEnabled } from '../../shared/plugins';
import { BLOCK_PERM, PERM, hasBlockPerm, hasPerm } from '../../shared/permissions';
import {
  recommendUnpinSchema,
} from '../../shared/schemas/post';
import { canUserSeePost } from '../db/queries/pinned';
import { getCachedSiteConfigRow } from '../db/queries/config';
import { blockMembers, blocks, pinnedItems, posts } from '../db/schema';
import { checkRouteRateLimit } from '../middleware/rate-limit';
import {
  fail,
  ok,
  readSafeJsonBody,
  writeAudit,
  type AppDeps,
  type AppHonoEnv,
} from './context';

export function createUnpinRoutes(deps: AppDeps) {
  const { db, kv } = deps;
  const pollsEnabled = async () => isPluginEnabled((await getCachedSiteConfigRow(db, kv)).config, 'polls');

  return new Hono<AppHonoEnv>()
    .delete('/pin', async (c) => {
      const user = c.get('user');
      if (!user) return fail(c, ERROR_CODES.UNAUTHORIZED, '请先登录', 401);

      const nowMs = deps.now ? deps.now() : Date.now();
      const rl = await checkRouteRateLimit(kv, 'recommend_unpin', user.id, 30, 60_000, nowMs);
      if (!rl.allowed) {
        c.header('Retry-After', String(rl.retryAfterSec));
        return fail(c, ERROR_CODES.RATE_LIMITED, '操作过于频繁，请稍后再试', 429);
      }

      let rawTargetType = (c.req.query('targetType') || '').trim();
      let rawTargetId = (c.req.query('targetId') || '').trim();
      if (!rawTargetType || !rawTargetId) {
        const body = await readSafeJsonBody(c);
        if (body) {
          rawTargetType = rawTargetType || String(body.targetType || '').trim();
          rawTargetId = rawTargetId || String(body.targetId || '').trim();
        }
      }

      const parsed = recommendUnpinSchema.safeParse({
        targetType: rawTargetType,
        targetId: rawTargetId,
      });
      if (!parsed.success) {
        const first = parsed.error.issues[0];
        return fail(c, ERROR_CODES.INVALID_INPUT, first?.message || '缺少 targetType 或 targetId', 400);
      }
      const { targetType, targetId } = parsed.data;
      if (targetType === 'vote' && !(await pollsEnabled())) {
        return fail(c, ERROR_CODES.NOT_FOUND, '该功能模块未启用', 404);
      }
      const now = new Date(nowMs);

      if (targetType === 'post') {
        if (!isValidPostId(targetId)) {
          return fail(c, ERROR_CODES.INVALID_ID, '无效的帖子 ID', 400);
        }

        const rows = await db
          .select({
            id: posts.id,
            authorId: posts.authorId,
            blockId: posts.blockId,
            visibility: posts.visibility,
            status: posts.status,
            isDeleted: posts.isDeleted,
            isArchived: posts.isArchived,
            blockIsPrivate: blocks.isPrivate,
          })
          .from(posts)
          .leftJoin(blocks, eq(blocks.id, posts.blockId))
          .where(
            and(
              eq(posts.id, targetId),
              isNull(posts.parentId),
              eq(posts.isDeleted, false),
              eq(posts.isArchived, false),
              eq(posts.status, 'published')
            )
          )
          .limit(1);

        const postRow = rows[0];
        if (
          !postRow ||
          postRow.visibility === 'private' ||
          !(await canUserSeePost(db, postRow, { id: user.id, permissions: user.permissions, role: user.role }))
        ) {
          return fail(c, ERROR_CODES.NOT_FOUND, '未找到目标帖子', 404);
        }

        let canUnpin = hasPerm(user.permissions, PERM.PIN_POST);
        if (!canUnpin && postRow.blockId) {
          const bm = await db
            .select({ permissions: blockMembers.permissions })
            .from(blockMembers)
            .where(and(eq(blockMembers.blockId, postRow.blockId), eq(blockMembers.userId, user.id)))
            .limit(1);
          canUnpin = Boolean(bm[0] && hasBlockPerm(bm[0].permissions, BLOCK_PERM.PIN_POST));
        }
        if (!canUnpin) {
          return fail(c, ERROR_CODES.NOT_FOUND, '未找到目标帖子', 404);
        }

        await db.transaction(async (tx) => {
          const delRes = await tx
            .delete(pinnedItems)
            .where(and(eq(pinnedItems.targetType, 'post'), eq(pinnedItems.targetId, targetId)))
            .returning({ id: pinnedItems.id });
          const updRes = await tx
            .update(posts)
            .set({ isPinned: false, updatedAt: now })
            .where(and(eq(posts.id, targetId), eq(posts.isPinned, true)))
            .returning({ id: posts.id });

          if (delRes.length > 0 || updRes.length > 0) {
            await writeAudit(
              tx,
              { id: user.id, name: user.name },
              'unpin_item',
              'post',
              targetId,
              { message: `取消置顶 post:${targetId}` },
              now
            );
          }
        });

        return ok(c, { pinned: false });
      }

      if (!hasPerm(user.permissions, PERM.PIN_POST)) {
        return fail(c, ERROR_CODES.FORBIDDEN, '无置顶权限', 403);
      }

      await db.transaction(async (tx) => {
        const delRes = await tx
          .delete(pinnedItems)
          .where(and(eq(pinnedItems.targetType, targetType), eq(pinnedItems.targetId, targetId)))
          .returning({ id: pinnedItems.id });
        if (delRes.length > 0) {
          await writeAudit(
            tx,
            { id: user.id, name: user.name },
            'unpin_item',
            targetType,
            targetId,
            { message: `取消置顶 ${targetType}:${targetId}` },
            now
          );
        }
      });

      return ok(c, { pinned: false });
    });
}
