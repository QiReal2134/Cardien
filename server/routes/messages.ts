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
import { and, desc, eq, inArray, or, sql } from 'drizzle-orm';
import { ERROR_CODES } from '../../shared/constants';
import { directMessages, notifications, users } from '../db/schema';
import { randomId } from '../services/password';
import { fail as apiErr, ok as apiOk, type AppDeps, type AppHonoEnv } from './context';

export function createMessageRoutes(deps: AppDeps) {
  return new Hono<AppHonoEnv>()
    .get('/messages/unread', async (c) => {
      const user = c.get('user');
      if (!user) {
        return apiOk(c, { unreadMessages: 0, unreadNotifications: 0 });
      }

      const [dmRow] = await deps.db
        .select({ count: sql<number>`count(*)::int` })
        .from(directMessages)
        .where(and(eq(directMessages.recipientId, user.id), eq(directMessages.isRead, false)));

      const [notifRow] = await deps.db
        .select({ count: sql<number>`count(*)::int` })
        .from(notifications)
        .where(and(eq(notifications.userId, user.id), eq(notifications.isRead, false)));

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

      const peerIds = [...peerMap.keys()];
      const peerUsers = peerIds.length
        ? await deps.db
            .select({
              id: users.id,
              name: users.name,
              studentId: users.studentId,
              role: users.role,
              level: users.level,
              nameColor: users.nameColor,
            })
            .from(users)
            .where(inArray(users.id, peerIds))
        : [];
      const userById = new Map(peerUsers.map((u) => [u.id, u]));

      const items = [...peerMap.values()]
        .sort((a, b) => b.lastAt.getTime() - a.lastAt.getTime())
        .map((conv) => {
          const peer = userById.get(conv.peerId);
          return {
            peerId: conv.peerId,
            peerName: peer?.name || '校园同学',
            peerStudentId: peer?.studentId || '',
            peerRole: peer?.role || 'user',
            peerLevel: peer?.level || 1,
            peerNameColor: peer?.nameColor || null,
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

      const [peer] = await deps.db
        .select({
          id: users.id,
          name: users.name,
          studentId: users.studentId,
          role: users.role,
          level: users.level,
          nameColor: users.nameColor,
        })
        .from(users)
        .where(eq(users.id, peerId))
        .limit(1);

      if (!peer) {
        return apiErr(c, ERROR_CODES.NOT_FOUND, '未找到该用户', 404);
      }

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
        .where(
          or(
            and(eq(directMessages.senderId, user.id), eq(directMessages.recipientId, peerId)),
            and(eq(directMessages.senderId, peerId), eq(directMessages.recipientId, user.id))
          )
        )
        .orderBy(desc(directMessages.createdAt))
        .limit(100);

      return apiOk(c, {
        peer,
        items: rows.reverse().map((m) => ({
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

      let body: Record<string, unknown>;
      try {
        body = (await c.req.json()) as Record<string, unknown>;
      } catch {
        return apiErr(c, ERROR_CODES.VALIDATION_ERROR, '请求体必须是合法 JSON', 400);
      }

      const toUserId = typeof body.toUserId === 'string' ? body.toUserId.trim() : '';
      const toAccount = typeof body.toAccount === 'string' ? body.toAccount.trim() : '';
      const rawContent = typeof body.content === 'string' ? body.content.trim() : '';

      if (!rawContent || rawContent.length > 2000) {
        return apiErr(c, ERROR_CODES.VALIDATION_ERROR, '私信内容需在 1–2000 字之间', 400);
      }

      let recipient: { id: string; name: string } | undefined;
      if (toUserId) {
        const [u] = await deps.db
          .select({ id: users.id, name: users.name })
          .from(users)
          .where(eq(users.id, toUserId))
          .limit(1);
        recipient = u;
      } else if (toAccount) {
        const [u] = await deps.db
          .select({ id: users.id, name: users.name })
          .from(users)
          .where(
            or(
              eq(users.studentId, toAccount),
              eq(users.email, toAccount),
              eq(users.name, toAccount)
            )
          )
          .limit(1);
        recipient = u;
      }

      if (!recipient) {
        return apiErr(c, ERROR_CODES.NOT_FOUND, '未找到收件人', 404);
      }
      if (recipient.id === user.id) {
        return apiErr(c, ERROR_CODES.VALIDATION_ERROR, '不能给自己发私信', 400);
      }

      const id = randomId('dm');
      const now = new Date(deps.now ? deps.now() : Date.now());
      await deps.db.insert(directMessages).values({
        id,
        senderId: user.id,
        recipientId: recipient.id,
        content: rawContent,
        isRead: false,
        createdAt: now,
      });

      await deps.db.insert(notifications).values({
        id: randomId('ntf'),
        userId: recipient.id,
        actorId: user.id,
        type: 'dm',
        title: `${user.name} 发来一条私信`,
        body: rawContent.slice(0, 120),
        link: `/messages?peer=${encodeURIComponent(user.id)}`,
        isRead: false,
        createdAt: now,
      });

      return apiOk(
        c,
        {
          message: {
            id,
            senderId: user.id,
            recipientId: recipient.id,
            content: rawContent,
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

      let id = '';
      try {
        const body = (await c.req.json()) as Record<string, unknown>;
        if (typeof body?.id === 'string') id = body.id.trim();
      } catch {
        // empty body marks all read
      }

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
