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
import { z } from 'zod';
import { ERROR_CODES } from '../../shared/constants';
import { PERM, canAdminCap, hasPerm } from '../../shared/permissions';
import {
  createDirectMessageSchema,
  markNotificationsReadSchema,
} from '../../shared/schemas/chat';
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

const optionalIntParam = (min: number, max: number) =>
  z.preprocess(
    (v) => (v === '' || v === null || v === undefined ? undefined : v),
    z.coerce.number().int().min(min).max(max).optional()
  );

const messagesWithQuerySchema = z.object({
  after: z.string().trim().max(64).optional(),
  afterId: z.string().trim().max(64).optional(),
});

const notificationsQuerySchema = z.object({
  limit: optionalIntParam(1, 100),
  offset: optionalIntParam(0, 2000),
});

export function createMessageRoutes(deps: AppDeps) {
  return new Hono<AppHonoEnv>()
    .get('/messages/unread', async (c) => {
      const user = c.get('user');
      if (!user) {
        return apiOk(c, { unreadMessages: 0, unreadNotifications: 0 });
      }

      const nowDate = new Date(deps.now ? deps.now() : Date.now());
      const [[dmRow], [notifRow]] = await Promise.all([
        deps.db
          .select({ count: sql<number>`count(*)::int` })
          .from(directMessages)
          .innerJoin(users, eq(users.id, directMessages.senderId))
          .where(
            and(
              eq(directMessages.recipientId, user.id),
              eq(directMessages.isRead, false),
              isNotEffectivelyBannedSql(nowDate)
            )
          ),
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

      const nowDate = new Date(deps.now ? deps.now() : Date.now());
      const nowIso = nowDate.toISOString();
      /* SQL DISTINCT ON 按会话对端取最新一条消息，再单独聚合未读数，避免 300 行截断丢失旧会话与未读统计 */
      const [latestRes, unreadRows] = await Promise.all([
        deps.db.execute(sql`
          SELECT peer_id, content, created_at
          FROM (
            SELECT DISTINCT ON (peer_id)
              CASE WHEN dm.sender_id = ${user.id} THEN dm.recipient_id ELSE dm.sender_id END AS peer_id,
              dm.content,
              dm.created_at,
              dm.id
            FROM direct_messages dm
            INNER JOIN users peer_u
              ON peer_u.id = (CASE WHEN dm.sender_id = ${user.id} THEN dm.recipient_id ELSE dm.sender_id END)
            WHERE (dm.sender_id = ${user.id} OR dm.recipient_id = ${user.id})
              AND (peer_u.is_banned = false OR (peer_u.banned_until IS NOT NULL AND peer_u.banned_until <= CAST(${nowIso} AS TIMESTAMPTZ)))
            ORDER BY peer_id, dm.created_at DESC, dm.id DESC
          ) conv
          ORDER BY created_at DESC
          LIMIT 200
        `),
        deps.db
          .select({
            senderId: directMessages.senderId,
            unreadCount: sql<number>`count(*)::int`,
          })
          .from(directMessages)
          .where(and(eq(directMessages.recipientId, user.id), eq(directMessages.isRead, false)))
          .groupBy(directMessages.senderId),
      ]);

      const latestRows = extractRows<{
        peer_id: string;
        content: string;
        created_at: Date | string;
      }>(latestRes);
      const unreadBySender = new Map<string, number>();
      for (const r of unreadRows) {
        unreadBySender.set(r.senderId, Number(r.unreadCount ?? 0));
      }

      const canManageUsers = canAdminCap(user.permissions, 'manageUsers', user.role);
      const canSeeRole = hasPerm(user.permissions, PERM.ACCESS_ADMIN);
      const peerIds = latestRows.map((r) => r.peer_id).filter(Boolean);
      const peerUsers = peerIds.length
        ? await deps.db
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
            .where(and(inArray(users.id, peerIds), isNotEffectivelyBannedSql(nowDate)))
        : [];
      const userById = new Map(peerUsers.map((u) => [u.id, u]));

      const items = latestRows
        .filter((conv) => userById.has(conv.peer_id))
        .map((conv) => {
          const peer = userById.get(conv.peer_id)!;
          const lastAtIso =
            conv.created_at instanceof Date
              ? conv.created_at.toISOString()
              : new Date(String(conv.created_at)).toISOString();
          return {
            peerId: conv.peer_id,
            peerName: peer.name || '校园同学',
            ...(canManageUsers ? { peerUsername: peer.username || '' } : {}),
            ...(canSeeRole || conv.peer_id === user.id ? { peerRole: peer.role || 'user' } : {}),
            peerLevel: peer.level || 1,
            peerNameColor: peer.nameColor || null,
            peerAvatarUrl: peer.avatarUrl || null,
            lastMessage: conv.content,
            lastAt: lastAtIso,
            unreadCount: unreadBySender.get(conv.peer_id) ?? 0,
          };
        });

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

      const afterRaw = queryParsed.data.after || '';
      const afterId = queryParsed.data.afterId || '';
      let afterDate: Date | null = null;
      if (afterRaw) {
        afterDate = new Date(afterRaw);
        if (!Number.isFinite(afterDate.getTime())) {
          return apiErr(c, ERROR_CODES.VALIDATION_ERROR, 'after 参数时间格式无效', 400);
        }
      }
      const isDelta = Boolean(afterDate);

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

        const unreadFetchedIds = orderedRows
          .filter((m) => m.senderId === peerId && !m.isRead)
          .map((m) => m.id);
        if (unreadFetchedIds.length > 0) {
          await deps.db
            .update(directMessages)
            .set({ isRead: true })
            .where(
              and(
                inArray(directMessages.id, unreadFetchedIds),
                eq(directMessages.recipientId, user.id),
                eq(directMessages.isRead, false)
              )
            );
          for (const m of orderedRows) {
            if (unreadFetchedIds.includes(m.id)) m.isRead = true;
          }
        }
      } else {
        /* 先确定性读取最近 100 条，再仅把本次拉取到的未读消息标为已读，避免并发竞态与误标未读历史 */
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
          .where(pairCond)
          .orderBy(desc(directMessages.createdAt), desc(directMessages.id))
          .limit(100);
        orderedRows = rows.reverse();
        const unreadFetchedIds = orderedRows
          .filter((m) => m.senderId === peerId && !m.isRead)
          .map((m) => m.id);
        if (unreadFetchedIds.length > 0) {
          await deps.db
            .update(directMessages)
            .set({ isRead: true })
            .where(
              and(
                inArray(directMessages.id, unreadFetchedIds),
                eq(directMessages.recipientId, user.id),
                eq(directMessages.isRead, false)
              )
            );
          for (const m of orderedRows) {
            if (unreadFetchedIds.includes(m.id)) m.isRead = true;
          }
        }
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
      const now = new Date(nowMs);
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
        .orderBy(desc(notifications.createdAt))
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
