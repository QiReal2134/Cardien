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
import { and, asc, desc, eq, gt, inArray, or, sql } from 'drizzle-orm';
import { ERROR_CODES } from '../../shared/constants';
import { PERM, canAdminCap, hasPerm } from '../../shared/permissions';
import {
  createDirectMessageSchema,
  markNotificationsReadSchema,
} from '../../shared/schemas/chat';
import { directMessages, notifications, users } from '../db/schema';
import { findUsersByIdentifier } from '../db/queries/user-lookup';
import { randomId } from '../services/password';
import { checkRouteRateLimit } from '../middleware/rate-limit';
import { sanitizeTextInput } from '../middleware/security';
import {
  fail as apiErr,
  loadEnabledForbiddenWords,
  ok as apiOk,
  parseJsonBody,
  type AppDeps,
  type AppHonoEnv,
} from './context';

export function createMessageRoutes(deps: AppDeps) {
  return new Hono<AppHonoEnv>()
    .get('/messages/unread', async (c) => {
      const user = c.get('user');
      if (!user) {
        return apiOk(c, { unreadMessages: 0, unreadNotifications: 0 });
      }

      const [[dmRow], [notifRow]] = await Promise.all([
        deps.db
          .select({ count: sql<number>`count(*)::int` })
          .from(directMessages)
          .where(and(eq(directMessages.recipientId, user.id), eq(directMessages.isRead, false))),
        deps.db
          .select({ count: sql<number>`count(*)::int` })
          .from(notifications)
          .where(and(eq(notifications.userId, user.id), eq(notifications.isRead, false))),
      ]);

      return apiOk(c, {
        unreadMessages: Number(dmRow?.count ?? 0),
        unreadNotifications: Number(notifRow?.count ?? 0),
      });
    })

    .get('/messages/conversations', async (c) => {
      const user = c.get('user');
      if (!user) {
        return apiErr(c, ERROR_CODES.UNAUTHORIZED, '请先登录', 401);
      }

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
        .where(or(eq(directMessages.senderId, user.id), eq(directMessages.recipientId, user.id)))
        .orderBy(desc(directMessages.createdAt))
        .limit(300);

      const peerMap = new Map<
        string,
        {
          peerId: string;
          lastMessage: string;
          lastAt: Date;
          unreadCount: number;
        }
      >();

      for (const r of rows) {
        const peerId = r.senderId === user.id ? r.recipientId : r.senderId;
        const existing = peerMap.get(peerId);
        const isUnread = r.recipientId === user.id && !r.isRead;
        if (!existing) {
          peerMap.set(peerId, {
            peerId,
            lastMessage: r.content,
            lastAt: r.createdAt,
            unreadCount: isUnread ? 1 : 0,
          });
        } else if (isUnread) {
          existing.unreadCount += 1;
        }
      }

      const canManageUsers = canAdminCap(user.permissions, 'manageUsers', user.role);
      const canSeeRole = hasPerm(user.permissions, PERM.ACCESS_ADMIN);
      const peerIds = [...peerMap.keys()];
      const peerUsers = peerIds.length
        ? await deps.db
            .select({
              id: users.id,
              name: users.name,
              username: users.username,
              role: users.role,
              level: users.level,
              nameColor: users.nameColor,
            })
            .from(users)
            .where(and(inArray(users.id, peerIds), eq(users.isBanned, false)))
        : [];
      const userById = new Map(peerUsers.map((u) => [u.id, u]));

      const items = [...peerMap.values()]
        .filter((conv) => userById.has(conv.peerId))
        .sort((a, b) => b.lastAt.getTime() - a.lastAt.getTime())
        .map((conv) => {
          const peer = userById.get(conv.peerId)!;
          return {
            peerId: conv.peerId,
            peerName: peer.name || '校园同学',
            ...(canManageUsers ? { peerUsername: peer.username || '' } : {}),
            ...(canSeeRole || conv.peerId === user.id ? { peerRole: peer.role || 'user' } : {}),
            peerLevel: peer.level || 1,
            peerNameColor: peer.nameColor || null,
            lastMessage: conv.lastMessage,
            lastAt: conv.lastAt.toISOString(),
            unreadCount: conv.unreadCount,
          };
        });

      return apiOk(c, { items });
    })

    .get('/messages/with/:peerId', async (c) => {
      const user = c.get('user');
      if (!user) {
        return apiErr(c, ERROR_CODES.UNAUTHORIZED, '请先登录', 401);
      }

      const peerId = String(c.req.param('peerId') || '').trim();
      if (!peerId) {
        return apiErr(c, ERROR_CODES.VALIDATION_ERROR, '缺少对方用户 ID', 400);
      }

      const canManageUsers = canAdminCap(user.permissions, 'manageUsers', user.role);
      const canSeeRole = hasPerm(user.permissions, PERM.ACCESS_ADMIN);

      const [peerRow] = await deps.db
        .select({
          id: users.id,
          name: users.name,
          username: users.username,
          role: users.role,
          level: users.level,
          nameColor: users.nameColor,
        })
        .from(users)
        .where(and(eq(users.id, peerId), eq(users.isBanned, false)))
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
      };

      const afterRaw = (c.req.query('after') || '').trim();
      const afterId = (c.req.query('afterId') || '').trim();
      const afterDate = afterRaw ? new Date(afterRaw) : null;
      const isDelta = Boolean(afterDate && Number.isFinite(afterDate.getTime()));

      const pairCond = or(
        and(eq(directMessages.senderId, user.id), eq(directMessages.recipientId, peerId)),
        and(eq(directMessages.senderId, peerId), eq(directMessages.recipientId, user.id))
      );

      let orderedRows: Array<{
        id: string;
        senderId: string;
        recipientId: string;
        content: string;
        isRead: boolean;
        createdAt: Date;
      }>;

      if (isDelta && afterDate) {
        const deltaCond = afterId
          ? or(
              gt(directMessages.createdAt, afterDate),
              and(eq(directMessages.createdAt, afterDate), gt(directMessages.id, afterId))
            )
          : gt(directMessages.createdAt, afterDate);

        orderedRows = await deps.db
          .select({
            id: directMessages.id,
            senderId: directMessages.senderId,
            recipientId: directMessages.recipientId,
            content: directMessages.content,
            isRead: directMessages.isRead,
            createdAt: directMessages.createdAt,
          })
          .from(directMessages)
          .where(and(pairCond, deltaCond))
          .orderBy(asc(directMessages.createdAt), asc(directMessages.id))
          .limit(100);

        if (orderedRows.some((m) => m.senderId === peerId && !m.isRead)) {
          await deps.db
            .update(directMessages)
            .set({ isRead: true })
            .where(
              and(
                eq(directMessages.senderId, peerId),
                eq(directMessages.recipientId, user.id),
                eq(directMessages.isRead, false)
              )
            );
        }
      } else {
        const [, rows] = await Promise.all([
          deps.db
            .update(directMessages)
            .set({ isRead: true })
            .where(
              and(
                eq(directMessages.senderId, peerId),
                eq(directMessages.recipientId, user.id),
                eq(directMessages.isRead, false)
              )
            ),
          deps.db
            .select({
              id: directMessages.id,
              senderId: directMessages.senderId,
              recipientId: directMessages.recipientId,
              content: directMessages.content,
              isRead: directMessages.isRead,
              createdAt: directMessages.createdAt,
            })
            .from(directMessages)
            .where(pairCond)
            .orderBy(desc(directMessages.createdAt))
            .limit(100),
        ]);
        orderedRows = rows.reverse();
      }

      return apiOk(c, {
        peer,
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

      const rules = await loadEnabledForbiddenWords(deps.db, deps.kv);
      const mod = await deps.moderation.moderateContent({
        targetType: 'chat',
        content: rawContent,
        userId: user.id,
        forbiddenWords: rules,
      });
      if (mod.decision === 'block' || mod.decision === 'review') {
        return apiErr(c, ERROR_CODES.CONTENT_BLOCKED, mod.userMessage || '私信内容未通过审核', 400);
      }

      const finalContent = mod.sanitizedContent.trim();
      if (!finalContent) {
        return apiErr(c, ERROR_CODES.CONTENT_BLOCKED, '私信内容未通过审核', 400);
      }

      let recipient: { id: string; name: string } | undefined;
      if (toUserId) {
        const [u] = await deps.db
          .select({ id: users.id, name: users.name })
          .from(users)
          .where(and(eq(users.id, toUserId), eq(users.isBanned, false)))
          .limit(1);
        recipient = u;
      } else if (toAccount) {
        const candidates = await findUsersByIdentifier(deps.db, toAccount);
        if (candidates.length === 0) {
          return apiErr(c, ERROR_CODES.NOT_FOUND, '未找到收件人', 404);
        }
        if (candidates.length > 1) {
          /* 昵称重名：把候选全部列出，由用户自行选择 */
          return apiErr(
            c,
            ERROR_CODES.VALIDATION_ERROR,
            `「${toAccount}」对应 ${candidates.length} 位用户，请选择具体收件人`,
            409,
            {
              candidates: candidates.map((item) => ({
                id: item.id,
                name: item.name,
                username: item.username,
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

      const id = randomId('dm');
      const now = new Date(nowMs);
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

      const rows = await deps.db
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
        .orderBy(desc(notifications.createdAt))
        .limit(50);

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
