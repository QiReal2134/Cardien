/* ==========================================================================
   Follow Routes · 关注 / 取消关注与关注关系列表
   ========================================================================== */

import { Hono } from 'hono';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { ERROR_CODES } from '../../shared/constants';
import { isEffectivelyBanned } from '../../shared/ban';
import { computeLevelInfo, resolveUserTitles } from '../../shared/levels';
import { PERM, canAdminCap, hasPerm } from '../../shared/permissions';
import { followTargetSchema, getFollowsQuerySchema } from '../../shared/schemas/post';
import { loadCustomTitlesForUsers } from '../db/queries/custom-titles';
import { follows, notifications, users } from '../db/schema';
import { checkRouteRateLimit } from '../middleware/rate-limit';
import { randomId } from '../services/password';
import { fail, ok, parseJsonBody, parseQuery, type AppDeps, type AppHonoEnv } from './context';
import { isNotEffectivelyBannedSql } from './ban-filter';

export function createFollowRoutes(deps: AppDeps) {
  const { db, kv } = deps;

  return new Hono<AppHonoEnv>()
    .post('/follow', async (c) => {
      const user = c.get('user');
      if (!user) return fail(c, ERROR_CODES.UNAUTHORIZED, '请先登录后再关注', 401);

      const nowMs = deps.now ? deps.now() : Date.now();
      const rl = await checkRouteRateLimit(kv, 'follow_toggle', user.id, 60, 60_000, nowMs);
      if (!rl.allowed) {
        c.header('Retry-After', String(rl.retryAfterSec));
        return fail(c, ERROR_CODES.RATE_LIMITED, '操作过于频繁，请稍后再试', 429);
      }

      const parsed = await parseJsonBody(c, followTargetSchema);
      if (!parsed.ok) return parsed.response;
      const { targetId } = parsed.data;

      if (targetId === user.id) {
        return fail(c, ERROR_CODES.INVALID_INPUT, '不能关注自己', 400);
      }

      const targetRows = await db
        .select({ id: users.id, isBanned: users.isBanned, bannedUntil: users.bannedUntil })
        .from(users)
        .where(eq(users.id, targetId))
        .limit(1);
      const target = targetRows[0];
      if (!target || isEffectivelyBanned(target.isBanned, target.bannedUntil, nowMs)) {
        return fail(c, ERROR_CODES.NOT_FOUND, '用户不存在', 404);
      }

      const now = new Date(nowMs);
      const inserted = await db
        .insert(follows)
        .values({
          followerId: user.id,
          followingId: targetId,
          createdAt: now,
        })
        .onConflictDoNothing()
        .returning({ followerId: follows.followerId });

      if (inserted.length > 0) {
        const existingNotif = await db
          .select({ id: notifications.id })
          .from(notifications)
          .where(
            and(
              eq(notifications.userId, targetId),
              eq(notifications.actorId, user.id),
              eq(notifications.type, 'follow')
            )
          )
          .limit(1);
        if (existingNotif.length === 0) {
          await db.insert(notifications).values({
            id: randomId('ntf'),
            userId: targetId,
            actorId: user.id,
            type: 'follow',
            title: `${user.name} 关注了你`,
            body: '',
            link: null,
            isRead: false,
            createdAt: now,
          });
        }
      }

      return ok(c, { following: true, targetId });
    })

    .delete('/follow', async (c) => {
      const user = c.get('user');
      if (!user) return fail(c, ERROR_CODES.UNAUTHORIZED, '请先登录', 401);

      const nowMs = deps.now ? deps.now() : Date.now();
      const rl = await checkRouteRateLimit(kv, 'follow_toggle', user.id, 60, 60_000, nowMs);
      if (!rl.allowed) {
        c.header('Retry-After', String(rl.retryAfterSec));
        return fail(c, ERROR_CODES.RATE_LIMITED, '操作过于频繁，请稍后再试', 429);
      }

      const queryTargetId = (c.req.query('targetId') || '').trim();
      let targetId = queryTargetId;
      if (!targetId) {
        const parsed = await parseJsonBody(c, followTargetSchema);
        if (!parsed.ok) return parsed.response;
        targetId = parsed.data.targetId;
      } else {
        const checked = followTargetSchema.safeParse({ targetId });
        if (!checked.success) {
          return fail(c, ERROR_CODES.VALIDATION_ERROR, checked.error.issues[0]?.message || '缺少目标用户 ID', 400);
        }
        targetId = checked.data.targetId;
      }

      await db
        .delete(follows)
        .where(and(eq(follows.followerId, user.id), eq(follows.followingId, targetId)));

      return ok(c, { following: false, targetId });
    })

    .get('/follows', async (c) => {
      const user = c.get('user');
      const nowMs = deps.now ? deps.now() : Date.now();
      const clientIp = c.get('clientIp') || 'unknown';
      const rl = await checkRouteRateLimit(kv, 'follows_list', user?.id ?? clientIp, 60, 60_000, nowMs);
      if (!rl.allowed) {
        c.header('Retry-After', String(rl.retryAfterSec));
        return fail(c, ERROR_CODES.RATE_LIMITED, '操作过于频繁，请稍后再试', 429);
      }

      const parsed = parseQuery(c, getFollowsQuerySchema);
      if (!parsed.ok) return parsed.response;

      const targetUserId = (parsed.data.userId || user?.id || '').trim();
      if (!targetUserId) {
        return fail(c, ERROR_CODES.UNAUTHORIZED, '请先登录或指定用户 ID', 401);
      }

      const nowDate = new Date(nowMs);
      const targetRows = await db
        .select({ id: users.id, isBanned: users.isBanned, bannedUntil: users.bannedUntil })
        .from(users)
        .where(eq(users.id, targetUserId))
        .limit(1);
      const targetUser = targetRows[0];
      const canSeeBanned = Boolean(
        user && (user.id === targetUserId || hasPerm(user.permissions, PERM.ACCESS_ADMIN))
      );
      if (!targetUser || (isEffectivelyBanned(targetUser.isBanned, targetUser.bannedUntil, nowMs) && !canSeeBanned)) {
        return fail(c, ERROR_CODES.NOT_FOUND, '用户不存在', 404);
      }

      const type = parsed.data.type ?? 'all';
      const limit = parsed.data.limit ?? 20;
      const offset = parsed.data.offset ?? 0;

      const [followerCountRows, followingCountRows, followerRows, followingRows] = await Promise.all([
        db
          .select({ c: sql<number>`COUNT(*)::int` })
          .from(follows)
          .innerJoin(users, eq(users.id, follows.followerId))
          .where(and(eq(follows.followingId, targetUserId), isNotEffectivelyBannedSql(nowDate))),
        db
          .select({ c: sql<number>`COUNT(*)::int` })
          .from(follows)
          .innerJoin(users, eq(users.id, follows.followingId))
          .where(and(eq(follows.followerId, targetUserId), isNotEffectivelyBannedSql(nowDate))),
        type === 'all' || type === 'followers'
          ? db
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
                followedAt: follows.createdAt,
              })
              .from(follows)
              .innerJoin(users, eq(users.id, follows.followerId))
              .where(and(eq(follows.followingId, targetUserId), isNotEffectivelyBannedSql(nowDate)))
              .orderBy(desc(follows.createdAt))
              .limit(limit)
              .offset(offset)
          : Promise.resolve([]),
        type === 'all' || type === 'following'
          ? db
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
                followedAt: follows.createdAt,
              })
              .from(follows)
              .innerJoin(users, eq(users.id, follows.followingId))
              .where(and(eq(follows.followerId, targetUserId), isNotEffectivelyBannedSql(nowDate)))
              .orderBy(desc(follows.createdAt))
              .limit(limit)
              .offset(offset)
          : Promise.resolve([]),
      ]);

      const allListedIds = [...new Set([...followerRows.map((r) => r.id), ...followingRows.map((r) => r.id)])];
      const [customTitleMap, viewerFollowingRows] = await Promise.all([
        allListedIds.length > 0 ? loadCustomTitlesForUsers(db, allListedIds) : Promise.resolve(new Map()),
        user && allListedIds.length > 0
          ? db
              .select({ followingId: follows.followingId })
              .from(follows)
              .where(and(eq(follows.followerId, user.id), inArray(follows.followingId, allListedIds)))
          : Promise.resolve([]),
      ]);
      const viewerFollowingSet = new Set(viewerFollowingRows.map((r) => r.followingId));

      const canManageUsers = Boolean(user && canAdminCap(user.permissions, 'manageUsers', user.role));

      const formatList = (rows: typeof followerRows) =>
        rows.map((r) => {
          const levelInfo = computeLevelInfo(r.exp, r.level);
          const titleInfo = resolveUserTitles({
            level: levelInfo.level,
            role: r.role,
            isBanned: false,
            specialTitle: r.specialTitle,
            badge: r.badge,
          });
          return {
            id: r.id,
            ...(canManageUsers || user?.id === r.id ? { username: r.username } : {}),
            name: r.name,
            level: levelInfo.level,
            nameColor: r.nameColor,
            avatarUrl: r.avatarUrl ?? null,
            badge: r.badge,
            specialTitle: titleInfo.specialTitle,
            levelTitle: titleInfo.levelTitle,
            titles: titleInfo.titles,
            customTitles: customTitleMap.get(r.id) ?? [],
            isFollowing: viewerFollowingSet.has(r.id),
            followedAt:
              r.followedAt instanceof Date ? r.followedAt.toISOString() : String(r.followedAt),
          };
        });

      return ok(c, {
        userId: targetUserId,
        followerCount: Number(followerCountRows[0]?.c ?? 0),
        followingCount: Number(followingCountRows[0]?.c ?? 0),
        followers: formatList(followerRows),
        following: formatList(followingRows),
      });
    });
}
