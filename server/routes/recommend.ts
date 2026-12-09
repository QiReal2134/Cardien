/* ==========================================================================
   Recommend Routes · 推荐流游标分页与置顶管理
   ========================================================================== */

import { Hono } from 'hono';
import { and, eq, gt, isNull, or } from 'drizzle-orm';
import { ERROR_CODES, isValidPostId } from '../../shared/constants';
import { BLOCK_PERM, PERM, hasBlockPerm, hasPerm } from '../../shared/permissions';
import {
  recommendPinSchema,
  recommendQuerySchema,
  recommendUnpinSchema,
} from '../../shared/schemas/post';
import { canUserSeePost, type SerializedPostItem } from '../db/queries/pinned';
import { listRecommendations } from '../db/queries/recommend';
import { blockMembers, blocks, pinnedItems, posts, votes } from '../db/schema';
import { checkRouteRateLimit } from '../middleware/rate-limit';
import { randomId } from '../services/password';
import {
  fail,
  hydrateApprovedMediaMap,
  ok,
  parseJsonBody,
  parseQuery,
  readSafeJsonBody,
  writeAudit,
  type AppDeps,
  type AppHonoEnv,
} from './context';

function enrichFlatPostFields(
  item: SerializedPostItem,
  mediaMap: Map<string, { id: string; url: string | null; visibility: 'public' | 'private'; status: string; mimeType: string }>
) {
  const media = item.mediaIds
    .map((id) => mediaMap.get(id))
    .filter((m): m is NonNullable<typeof m> => Boolean(m));

  return {
    ...item,
    viewCount: Number(item.viewCount ?? 0),
    media,
    blockId: item.block?.id ?? null,
    blockSlug: item.block?.slug ?? null,
    blockName: item.block?.name ?? null,
    authorId: item.author.id,
    authorName: item.author.name,
    authorRole: item.authorRole ?? null,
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

export function createRecommendRoutes(deps: AppDeps) {
  const { db, kv, storage } = deps;

  return new Hono<AppHonoEnv>()
    .get('/', async (c) => {
      const user = c.get('user');
      const parsed = parseQuery(c, recommendQuerySchema);
      if (!parsed.ok) return parsed.response;

      const includePinned =
        parsed.data.includePinned !== '0' && parsed.data.includePinned !== 'false';

      const data = await listRecommendations(
        db,
        user ? { id: user.id, permissions: user.permissions, role: user.role } : null,
        {
          cursor: parsed.data.cursor,
          limit: parsed.data.limit,
          blockSlug: parsed.data.block,
          includePinned,
          kv,
        }
      );

      const allMediaIds: string[] = [];
      for (const it of data.items) allMediaIds.push(...it.mediaIds);
      for (const p of data.pinned) {
        if (p.type === 'post') allMediaIds.push(...p.mediaIds);
      }
      const mediaMap = await hydrateApprovedMediaMap(db, storage, allMediaIds);

      const items = data.items.map((it) => enrichFlatPostFields(it, mediaMap));
      const pinned = data.pinned.map((p) =>
        p.type === 'post' ? enrichFlatPostFields(p, mediaMap) : p
      );

      return ok(c, {
        pinned,
        items,
        nextCursor: data.nextCursor,
        hasMore: data.nextCursor !== null,
      });
    })

    .post('/pin', async (c) => {
      const user = c.get('user');
      if (!user) return fail(c, ERROR_CODES.UNAUTHORIZED, '请先登录', 401);
      if (!hasPerm(user.permissions, PERM.PIN_POST)) {
        return fail(c, ERROR_CODES.FORBIDDEN, '无置顶权限', 403);
      }

      const nowMs = deps.now ? deps.now() : Date.now();
      const rl = await checkRouteRateLimit(kv, 'recommend_pin', user.id, 30, 60_000, nowMs);
      if (!rl.allowed) {
        c.header('Retry-After', String(rl.retryAfterSec));
        return fail(c, ERROR_CODES.RATE_LIMITED, '操作过于频繁，请稍后再试', 429);
      }

      const parsed = await parseJsonBody(c, recommendPinSchema);
      if (!parsed.ok) return parsed.response;
      const { targetType, targetId, expiresAt } = parsed.data;

      let expDate: Date | null = null;
      if (expiresAt) {
        const ts = Date.parse(expiresAt);
        if (!Number.isFinite(ts) || ts <= nowMs) {
          return fail(c, ERROR_CODES.INVALID_INPUT, 'expiresAt 必须是未来的有效 ISO 时间', 400);
        }
        expDate = new Date(ts);
      }

      const now = new Date(nowMs);
      if (targetType === 'vote') {
        const vt = await db
          .select({ id: votes.id })
          .from(votes)
          .where(
            and(
              eq(votes.id, targetId),
              eq(votes.isDeleted, false),
              eq(votes.isArchived, false),
              or(isNull(votes.expiresAt), gt(votes.expiresAt, now))
            )
          )
          .limit(1);
        if (vt.length === 0) {
          return fail(c, ERROR_CODES.NOT_FOUND, '置顶目标不存在或不可置顶', 404);
        }
      } else {
        return fail(c, ERROR_CODES.NOT_FOUND, '置顶目标不存在或不可置顶', 404);
      }

      const pinOutcome = await db.transaction(async (tx) => {
        const existing = await tx
          .select({ id: pinnedItems.id, expiresAt: pinnedItems.expiresAt })
          .from(pinnedItems)
          .where(
            and(
              eq(pinnedItems.targetType, targetType),
              eq(pinnedItems.targetId, targetId)
            )
          )
          .for('update')
          .limit(1);

        if (
          existing.length > 0 &&
          (!existing[0]!.expiresAt || existing[0]!.expiresAt.getTime() > now.getTime())
        ) {
          return 'already_pinned' as const;
        }

        await tx
          .insert(pinnedItems)
          .values({
            id: randomId('pin'),
            targetType,
            targetId,
            pinnedBy: user.id,
            expiresAt: expDate,
            createdAt: now,
          })
          .onConflictDoUpdate({
            target: [pinnedItems.targetType, pinnedItems.targetId],
            set: {
              pinnedBy: user.id,
              expiresAt: expDate,
              createdAt: now,
            },
          });

        await writeAudit(
          tx,
          { id: user.id, name: user.name },
          'pin_item',
          targetType,
          targetId,
          { message: `置顶 ${targetType}:${targetId}` },
          now
        );
        return 'pinned' as const;
      });

      if (pinOutcome === 'already_pinned') {
        return fail(c, ERROR_CODES.ALREADY_PINNED, '该内容已处于置顶状态', 409);
      }

      return ok(c, {
        pinned: true,
        targetType,
        targetId,
        expiresAt: expDate ? expDate.toISOString() : null,
      });
    })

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
