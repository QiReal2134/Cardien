/* ==========================================================================
   Direct Messages & Notifications Routes
   - GET  /api/messages/unread
   - GET  /api/messages/conversations
   - GET  /api/messages/with/:peerId
   - POST /api/messages
   - GET  /api/notifications
   - POST /api/notifications/read
   ========================================================================== */

import { Hono } from 'hono';
import { and, asc, desc, eq, gt, inArray, lt, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import { ERROR_CODES } from '../../shared/constants';
import { PERM, canAdminCap, hasPerm } from '../../shared/permissions';
import {
  createDirectMessageSchema,
  markNotificationsReadSchema,
} from '../../shared/schemas/chat';
import { optionalIntParam } from '../../shared/schemas/params';
import { resourceIdSchema } from '../../shared/schemas/post';
import { directMessages, moderationLogs, notifications, users } from '../db/schema';
import { extractRows } from '../db/client';
import { findUsersByIdentifier } from '../db/queries/user-lookup';
import { randomId } from '../services/password';
import { checkRouteRateLimit } from '../middleware/rate-limit';
import { sanitizeTextInput } from '../middleware/security';
import {
  fail as apiErr,
  hasExecutionCtx,
  loadEnabledForbiddenWords,
  ok as apiOk,
  parseJsonBody,
  parseQuery,
  resolveAdminUrl,
  scheduleBackground,
  writeAuditSafe,
  type AppDeps,
  type AppHonoEnv,
} from './context';
import { isNotEffectivelyBannedSql } from './ban-filter';

const messagesWithQuerySchema = z.object({
  after: z.string().trim().max(64).optional(),
  afterId: z.string().trim().max(64).optional(),
  before: z.string().trim().max(64).optional(),
  beforeId: z.string().trim().max(64).optional(),
}).refine(q => !(q.before && q.after), '不能同时指定 before 和 after');

const notificationsQuerySchema = z.object({
  limit: optionalIntParam(1, 100),
  offset: optionalIntParam(0, 2000),
});

/** 首屏和未读轮询共用同一快照，分别利用私信及通知的未读索引。 */
export async function loadUnreadCounts(db: AppDeps['db'], userId: string, now: Date) {
  const result = await db.execute(sql`
    SELECT
      (SELECT count(*)::int FROM direct_messages dm JOIN users ON users.id = dm.sender_id
       WHERE dm.recipient_id = ${userId} AND NOT dm.is_read AND ${isNotEffectivelyBannedSql(now)}) AS messages,
      (SELECT count(*)::int FROM notifications
       WHERE user_id = ${userId} AND NOT is_read) AS notifications
  `);
  const [row] = extractRows<{ messages: number; notifications: number }>(result);
  return { unreadMessages: Number(row.messages), unreadNotifications: Number(row.notifications) };
}

export function createMessageRoutes(deps: AppDeps) {
  return new Hono<AppHonoEnv>()
    .get('/messages/unread', async (c) => {
      const user = c.get('user');
      if (!user) {
        return apiOk(c, { unreadMessages: 0, unreadNotifications: 0 });
      }

      const nowDate = new Date(deps.now ? deps.now() : Date.now());
      return apiOk(c, await loadUnreadCounts(deps.db, user.id, nowDate));
    })

    .get('/messages/conversations', async (c) => {
      const user = c.get('user');
      if (!user) {
        return apiErr(c, ERROR_CODES.UNAUTHORIZED, '请先登录', 401);
      }

      const nowDate = new Date(deps.now ? deps.now() : Date.now());
      // 先按对端取最新消息，再关联用户和全部未读数。封禁过滤须先于会话条数上限。
      const result = await deps.db.execute(sql`
        SELECT users.id, users.name, users.username, users.role, users.level,
               users.name_color AS "nameColor", users.avatar_url AS "avatarUrl",
               conv.content, conv.created_at, unread.total
        FROM (
          SELECT DISTINCT ON (peer_id)
            CASE WHEN sender_id = ${user.id} THEN recipient_id ELSE sender_id END AS peer_id,
            content, created_at
          FROM direct_messages
          WHERE sender_id = ${user.id} OR recipient_id = ${user.id}
          ORDER BY peer_id, created_at DESC, id DESC
        ) conv
        JOIN users ON users.id = conv.peer_id
        LEFT JOIN (
          SELECT sender_id, count(*)::int AS total FROM direct_messages
          WHERE recipient_id = ${user.id} AND NOT is_read
          GROUP BY sender_id
        ) unread ON unread.sender_id = conv.peer_id
        WHERE ${isNotEffectivelyBannedSql(nowDate)}
        ORDER BY conv.created_at DESC
        LIMIT 200
      `);
      const latestRows = extractRows<Pick<typeof users.$inferSelect,
        'id' | 'name' | 'username' | 'role' | 'level' | 'nameColor' | 'avatarUrl'> & {
        content: string;
        created_at: Date | string;
        total: number | null;
      }>(result);

      const canManageUsers = canAdminCap(user.permissions, 'manageUsers', user.role);
      const canSeeRole = hasPerm(user.permissions, PERM.ACCESS_ADMIN);
      const items = latestRows.filter(peer => peer.id).map(peer => ({
        peerId: peer.id,
        peerName: peer.name || '用户',
        ...(canManageUsers ? { peerUsername: peer.username || '' } : {}),
        ...(canSeeRole || peer.id === user.id ? { peerRole: peer.role || 'user' } : {}),
        peerLevel: peer.level || 1,
        peerNameColor: peer.nameColor || null,
        peerAvatarUrl: peer.avatarUrl || null,
        lastMessage: peer.content,
        lastAt: new Date(peer.created_at).toISOString(),
        unreadCount: Number(peer.total ?? 0),
      }));

      return apiOk(c, { items });
    })

    .get('/messages/with/:peerId', async (c) => {
      const user = c.get('user');
      if (!user) {
        return apiErr(c, ERROR_CODES.UNAUTHORIZED, '请先登录', 401);
      }

      const rawPeerId = String(c.req.param('peerId') || '').trim();
      const peerParsed = resourceIdSchema.safeParse(rawPeerId);
      if (!peerParsed.success) {
        return apiErr(c, ERROR_CODES.VALIDATION_ERROR, peerParsed.error.issues[0]?.message || '缺少对方用户 ID', 400);
      }
      const peerId = peerParsed.data;

      const queryParsed = parseQuery(c, messagesWithQuerySchema);
      if (!queryParsed.ok) return queryParsed.response;

      const canManageUsers = canAdminCap(user.permissions, 'manageUsers', user.role);
      const canSeeRole = hasPerm(user.permissions, PERM.ACCESS_ADMIN);

      const nowDate = new Date(deps.now ? deps.now() : Date.now());
      const [peerRow] = await deps.db
        .select({
          id: users.id,
          name: users.name,
          username: users.username,
          role: users.role,
          level: users.level,
          nameColor: users.nameColor,
          avatarUrl: users.avatarUrl,
        })
        .from(users)
        .where(and(eq(users.id, peerId), isNotEffectivelyBannedSql(nowDate)))
        .limit(1);

      if (!peerRow) {
        return apiErr(c, ERROR_CODES.NOT_FOUND, '未找到该用户', 404);
      }

      const peer = {
        id: peerRow.id,
        name: peerRow.name,
        ...(canManageUsers ? { username: peerRow.username } : {}),
        ...(canSeeRole || peerRow.id === user.id ? { role: peerRow.role } : {}),
        level: peerRow.level,
        nameColor: peerRow.nameColor,
        avatarUrl: peerRow.avatarUrl || null,
      };

      const { after, afterId, before, beforeId } = queryParsed.data;
      const cursor = after || before;
      const isDelta = Boolean(after);
      const cursorId = isDelta ? afterId : beforeId;
      const date = cursor ? new Date(cursor) : null;
      if (date && !Number.isFinite(date.getTime())) {
        return apiErr(c, ERROR_CODES.VALIDATION_ERROR, '消息游标时间格式无效', 400);
      }

      const pairCond = or(
        and(eq(directMessages.senderId, user.id), eq(directMessages.recipientId, peerId)),
        and(eq(directMessages.senderId, peerId), eq(directMessages.recipientId, user.id))
      );

      /* 优先用 cursorId 回查 DB 原始微秒级 created_at，消除 toISOString() 截断为毫秒导致的重复或漏消息 */
      let cursorTs: Date | ReturnType<typeof sql> | null = date;
      if (cursorId) {
        const [anchor] = await deps.db
          .select({ createdAt: sql<string>`${directMessages.createdAt}::text` })
          .from(directMessages)
          .where(and(eq(directMessages.id, cursorId), pairCond))
          .limit(1);
        if (anchor) cursorTs = sql`${anchor.createdAt}::timestamptz`;
      }

      const compare = isDelta ? gt : lt;
      const order = isDelta ? asc : desc;
      const boundary = cursorTs ? or(
        compare(directMessages.createdAt, cursorTs),
        cursorId ? and(eq(directMessages.createdAt, cursorTs), compare(directMessages.id, cursorId)) : undefined
      ) : undefined;
      const rows = await deps.db
        .select({
          id: directMessages.id,
          senderId: directMessages.senderId,
          recipientId: directMessages.recipientId,
          content: directMessages.content,
          isRead: directMessages.isRead,
          createdAt: directMessages.createdAt,
        })
        .from(directMessages)
        .where(and(pairCond, boundary))
        .orderBy(order(directMessages.createdAt), order(directMessages.id))
        .limit(101);

      const hasMore = rows.length > 100;
      const orderedRows = rows.slice(0, 100);
      if (!isDelta) orderedRows.reverse();
      // Only mark the delivered page, never the lookahead row.
      const unread = orderedRows.filter(m => m.senderId === peerId && !m.isRead);
      if (unread.length) {
        await deps.db.update(directMessages).set({ isRead: true }).where(and(
          inArray(directMessages.id, unread.map(m => m.id)),
          eq(directMessages.recipientId, user.id),
          eq(directMessages.isRead, false)
        ));
        for (const row of unread) row.isRead = true;
      }

      const [remaining] = await deps.db.select({ count: sql<number>`count(*)::int` })
        .from(directMessages).where(and(
          eq(directMessages.senderId, peerId),
          eq(directMessages.recipientId, user.id),
          eq(directMessages.isRead, false)
        ));

      return apiOk(c, {
        peer,
        remainingUnread: remaining?.count ?? 0,
        hasMore,
        items: orderedRows.map((m) => ({
          id: m.id,
          senderId: m.senderId,
          recipientId: m.recipientId,
          content: m.content,
          isRead: m.isRead,
          createdAt: m.createdAt.toISOString(),
        })),
      });
    })

    .post('/messages', async (c) => {
      const user = c.get('user');
      if (!user) {
        return apiErr(c, ERROR_CODES.UNAUTHORIZED, '请先登录', 401);
      }
      if (!hasPerm(user.permissions, PERM.CREATE_COMMENT)) {
        return apiErr(c, ERROR_CODES.FORBIDDEN, '当前账号已被禁言，暂无法发送私信', 403);
      }

      const nowMs = deps.now ? deps.now() : Date.now();
      const rate = await checkRouteRateLimit(deps.kv, 'direct_message', user.id, 20, 60_000, nowMs);
      if (!rate.allowed) {
        c.header('Retry-After', String(rate.retryAfterSec));
        return apiErr(c, ERROR_CODES.RATE_LIMITED, '私信发送过于频繁，请稍后再试', 429);
      }

      const parsed = await parseJsonBody(c, createDirectMessageSchema);
      if (!parsed.ok) return parsed.response;

      const toUserId = (parsed.data.toUserId || '').trim();
      const toAccount = (parsed.data.toAccount || '').trim();
      const rawContent = sanitizeTextInput(parsed.data.content);

      if (!rawContent || rawContent.length > 2000) {
        return apiErr(c, ERROR_CODES.VALIDATION_ERROR, '私信内容需在 1–2000 字之间', 400);
      }

      const now = new Date(nowMs);
      /* 前置校验收件人有效性，避免无效/封禁/本人收件人触发付费云端审核与 duplicate 计数 */
      let recipient: { id: string; name: string } | undefined;
      if (toUserId) {
        const [u] = await deps.db
          .select({ id: users.id, name: users.name })
          .from(users)
          .where(and(eq(users.id, toUserId), isNotEffectivelyBannedSql(now)))
          .limit(1);
        recipient = u;
      } else if (toAccount) {
        const canManageUsers = canAdminCap(user.permissions, 'manageUsers', user.role);
        const candidates = await findUsersByIdentifier(deps.db, toAccount, {
          allowPhone: user.role === 'super_admin',
        });
        if (candidates.length === 0) {
          return apiErr(c, ERROR_CODES.NOT_FOUND, '未找到收件人', 404);
        }
        if (candidates.length > 1) {
          /* 昵称重名：把候选列出，仅管理员可看到 username，防止非管理员借重名枚举用户名 */
          return apiErr(
            c,
            ERROR_CODES.VALIDATION_ERROR,
            `「${toAccount}」对应 ${candidates.length} 位用户，请选择具体收件人`,
            409,
            {
              candidates: candidates.map((item) => ({
                id: item.id,
                name: item.name,
                ...(canManageUsers ? { username: item.username } : {}),
              })),
            }
          );
        }
        recipient = { id: candidates[0]!.id, name: candidates[0]!.name };
      }

      if (!recipient) {
        return apiErr(c, ERROR_CODES.NOT_FOUND, '未找到收件人', 404);
      }
      if (recipient.id === user.id) {
        return apiErr(c, ERROR_CODES.VALIDATION_ERROR, '不能给自己发私信', 400);
      }

      const rules = await loadEnabledForbiddenWords(deps.db, deps.kv);
      const mod = await deps.moderation.moderateContent({
        targetType: 'chat',
        content: rawContent,
        userId: user.id,
        forbiddenWords: rules,
        now,
      });
      if (mod.decision === 'block' || mod.decision === 'review') {
        const lastStage =
          mod.internalDetail.stages[mod.internalDetail.stages.length - 1]?.stage ?? 'local_ac';
        await deps.db
          .insert(moderationLogs)
          .values({
            id: randomId('mod'),
            targetType: 'chat_message',
            targetId: 'blocked_dm',
            stage: lastStage,
            decision: mod.decision,
            riskTags: mod.internalDetail.riskTags,
            rawSnapshot: rawContent.slice(0, 1000),
            detail: mod.internalDetail as unknown as Record<string, unknown>,
            operatorId: null,
            createdAt: now,
          })
          .catch(() => {});
        await writeAuditSafe(
          deps.db,
          { id: user.id, name: user.name },
          'block_forbidden_dm',
          'direct_message',
          null,
          {
            message: '私信触发内容安全拦截',
            reasonSummary: mod.internalDetail.reasonSummary,
            riskTags: mod.internalDetail.riskTags,
          },
          now
        );
        if (mod.shouldAlertAdmin) {
          const alertPromise = deps.moderation.notifyHighRisk({
            result: mod,
            targetType: 'direct_message',
            adminUrl: resolveAdminUrl(deps.env, '/admin/review'),
          });
          if (hasExecutionCtx(c) || deps.waitUntil) {
            scheduleBackground(c, deps, alertPromise);
          } else {
            await alertPromise.catch((err) => console.error('[webhook]', err));
          }
        }
        return apiErr(
          c,
          ERROR_CODES.CONTENT_BLOCKED,
          mod.userMessage || '私信内容未通过审核',
          400,
          mod.careNotice ? { careNotice: mod.careNotice } : undefined
        );
      }

      const finalContent = mod.sanitizedContent.trim();
      if (!finalContent) {
        return apiErr(c, ERROR_CODES.CONTENT_BLOCKED, '私信内容未通过审核', 400);
      }

      const id = randomId('dm');
      await deps.db.transaction(async (tx) => {
        await tx.insert(directMessages).values({
          id,
          senderId: user.id,
          recipientId: recipient.id,
          content: finalContent,
          isRead: false,
          createdAt: now,
        });

        await tx.insert(notifications).values({
          id: randomId('ntf'),
          userId: recipient.id,
          actorId: user.id,
          type: 'dm',
          title: `${user.name} 发来一条私信`,
          body: finalContent.slice(0, 120),
          link: `/messages?peer=${encodeURIComponent(user.id)}`,
          isRead: false,
          createdAt: now,
        });
      });

      return apiOk(
        c,
        {
          message: {
            id,
            senderId: user.id,
            recipientId: recipient.id,
            content: finalContent,
            isRead: false,
            createdAt: now.toISOString(),
          },
          peerId: recipient.id,
        },
        201
      );
    })

    .get('/notifications', async (c) => {
      const user = c.get('user');
      if (!user) {
        return apiErr(c, ERROR_CODES.UNAUTHORIZED, '请先登录', 401);
      }

      const parsed = parseQuery(c, notificationsQuerySchema);
      if (!parsed.ok) return parsed.response;
      const limit = parsed.data.limit ?? 50;
      const offset = parsed.data.offset ?? 0;

      const rawRows = await deps.db
        .select({
          id: notifications.id,
          type: notifications.type,
          title: notifications.title,
          body: notifications.body,
          link: notifications.link,
          isRead: notifications.isRead,
          createdAt: notifications.createdAt,
        })
        .from(notifications)
        .where(eq(notifications.userId, user.id))
        .orderBy(desc(notifications.createdAt), asc(notifications.id))
        .limit(limit + 1)
        .offset(offset);

      const hasMore = rawRows.length > limit;
      const rows = hasMore ? rawRows.slice(0, limit) : rawRows;
      const nextOffset = hasMore && offset + limit <= 2000 ? offset + limit : null;

      return apiOk(c, {
        items: rows.map((n) => ({
          id: n.id,
          type: n.type,
          title: n.title,
          body: n.body,
          link: n.link,
          isRead: n.isRead,
          createdAt: n.createdAt.toISOString(),
        })),
        hasMore: nextOffset !== null,
        nextOffset,
      });
    })

    .post('/notifications/read', async (c) => {
      const user = c.get('user');
      if (!user) {
        return apiErr(c, ERROR_CODES.UNAUTHORIZED, '请先登录', 401);
      }

      const parsed = await parseJsonBody(c, markNotificationsReadSchema);
      if (!parsed.ok) return parsed.response;
      const id = (parsed.data.id || '').trim();

      if (id) {
        await deps.db
          .update(notifications)
          .set({ isRead: true })
          .where(and(eq(notifications.id, id), eq(notifications.userId, user.id)));
      } else {
        await deps.db
          .update(notifications)
          .set({ isRead: true })
          .where(and(eq(notifications.userId, user.id), eq(notifications.isRead, false)));
      }

      return apiOk(c, { ok: true });
    });
}
