/* ==========================================================================
   System Routes · 探活、初始化向导（P0-4）、站点配置、权限与首屏 Bootstrap
   ========================================================================== */

import { Hono } from 'hono';
import { and, eq, isNull, lt, or, sql } from 'drizzle-orm';
import {
  DEFAULT_SITE_CONFIG,
  ERROR_CODES,
  LEGACY_POSTER_SLIDES,
  type SetupPreset,
} from '../../shared/constants';
import { FORUM_PLUGINS, LEGACY_PLUGINS, isPluginEnabled } from '../../shared/plugins';
import { getShanghaiDateKey } from '../../shared/levels';
import {
  ALL_PERMISSIONS,
  BLOCK_PERM,
  PERM,
  canAdminCap,
  canManageAllBlocks,
  canPublishRootPost,
  computeNameColor,
  getAdminCaps,
  hasBlockPerm,
  hasPerm,
  isSiteOwner,
} from '../../shared/permissions';
import { setupInitializeSchema } from '../../shared/schemas/auth';
import { isPgUniqueViolation } from '../db/client';
import {
  getCachedSiteConfigRow,
  ensurePublicWritingBlock,
  getSiteConfigRow,
  invalidateSiteConfigCache,
  normalizeConfig,
  SITE_CONFIG_KEY,
} from '../db/queries/config';
import { listActivePinned } from '../db/queries/pinned';
import {
  blockMembers,
  directMessages,
  notifications,
  siteConfig,
  users,
} from '../db/schema';
import { toPublicAuthUser } from '../middleware/auth';
import { invalidateLoginWallCache } from '../middleware/login-wall';
import { checkRouteRateLimit } from '../middleware/rate-limit';
import { isLoopbackIp, sanitizeTextInput } from '../middleware/security';
import { hashPassword, randomId, safeTokenEqual } from '../services/password';
import { isNotEffectivelyBannedSql } from './ban-filter';
import {
  fail,
  loadBlocksWithPostCounts,
  invalidateBlocksCache,
  ok,
  readSafeJsonBody,
  scheduleBackground,
  writeAudit,
  type AppDeps,
  type AppHonoEnv,
} from './context';

class SetupConflictError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

export function createSystemRoutes(deps: AppDeps) {
  const { db, kv, env } = deps;

  return new Hono<AppHonoEnv>()
    .get('/health', (c) => {
      return ok(c, {
        ok: true,
        status: 'ok',
        time: new Date().toISOString(),
      });
    })

    .get('/setup/status', async (c) => {
      const { initialized } = await getCachedSiteConfigRow(db, kv);
      const clientIp = c.get('clientIp') || 'unknown';
      const setupTokenConfigured = Boolean(env.SETUP_TOKEN);
      const isProd = env.NODE_ENV === 'production';
      const allowLocalSetup = !isProd && (env.ALLOW_LOCAL_SETUP || isLoopbackIp(clientIp));
      const setupTokenMissing = !initialized && !setupTokenConfigured && isProd;
      const setupTokenRequired = !initialized && (setupTokenConfigured || isProd);

      const guidance = setupTokenMissing
        ? '生产模式尚未配置 SETUP_TOKEN：请使用 `openssl rand -hex 24` 生成初始化令牌并配置环境变量 SETUP_TOKEN 后重启服务，再携带 x-setup-token 请求头完成初始化。'
        : undefined;

      return ok(c, {
        initialized,
        setupTokenConfigured,
        setupTokenRequired,
        setupTokenMissing,
        allowLocalSetup,
        ...(guidance ? { guidance } : {}),
      });
    })

    .post('/setup/initialize', async (c) => {
      const clientIp = c.get('clientIp') || 'unknown';
      const nowMs = deps.now ? deps.now() : Date.now();
      const rl = await checkRouteRateLimit(kv, 'setup', clientIp, 30, 60_000, nowMs);
      if (!rl.allowed) {
        c.header('Retry-After', String(rl.retryAfterSec));
        return fail(c, ERROR_CODES.RATE_LIMITED, '初始化请求过于频繁，请稍后再试', 429);
      }

      const current = await getSiteConfigRow(db);
      if (current.initialized) {
        return fail(c, ERROR_CODES.ALREADY_INITIALIZED, '站点已完成初始化', 409);
      }

      const rawBody = await readSafeJsonBody(c);
      if (rawBody === null) {
        return fail(c, ERROR_CODES.VALIDATION_ERROR, '请求体 JSON 格式非法', 400);
      }
      const parsed = setupInitializeSchema.safeParse(rawBody);
      if (!parsed.success) {
        const first = parsed.error.issues[0];
        return fail(c, ERROR_CODES.VALIDATION_ERROR, first?.message || '提交的数据格式不符合要求', 400);
      }
      const body = parsed.data;
      const rawPreset = (body as { preset?: unknown }).preset ?? rawBody.preset;
      if (rawPreset !== undefined && rawPreset !== 'forum' && rawPreset !== 'legacy') {
        return fail(c, ERROR_CODES.VALIDATION_ERROR, '无效的站点预设', 400);
      }
      const preset: SetupPreset = rawPreset === 'legacy' ? 'legacy' : 'forum';

      const expectedSetupToken = env.SETUP_TOKEN;
      const reqHostname = new URL(c.req.url).hostname.toLowerCase();
      const isLocalHost = reqHostname === 'localhost' || reqHostname === '127.0.0.1';
      const loopbackClient = isLoopbackIp(clientIp);
      const allowTokenless =
        env.NODE_ENV !== 'production' &&
        (env.ALLOW_LOCAL_SETUP || (isLocalHost && loopbackClient));

      if (!expectedSetupToken && !allowTokenless) {
        return fail(
          c,
          ERROR_CODES.SETUP_TOKEN_REQUIRED,
          '服务端未配置 SETUP_TOKEN，生产模式下已禁用免令牌初始化。请先设置 SETUP_TOKEN（例如 openssl rand -hex 24）后重启服务，再携带 x-setup-token 请求头重试。',
          403
        );
      }

      if (expectedSetupToken) {
        const provided = (c.req.header('x-setup-token') || body.setupToken || '').trim();
        if (!safeTokenEqual(provided, expectedSetupToken)) {
          return fail(c, ERROR_CODES.FORBIDDEN, '初始化令牌无效或缺失', 403);
        }
      }

      const username = body.adminUsername;
      const pwdHash = await hashPassword(body.adminPassword);
      const now = new Date(nowMs);
      const uid = randomId('u');

      const presetBase =
        preset === 'legacy'
          ? {
              ...DEFAULT_SITE_CONFIG,
              allowAnonymous: true,
              posterEnabled: true,
              posterSlides: LEGACY_POSTER_SLIDES.map((s) => ({ ...s })),
              registrationMode: 'sms' as const,
              plugins: { ...LEGACY_PLUGINS },
            }
          : {
              ...DEFAULT_SITE_CONFIG,
              loginWall: 'none' as const,
              allowAnonymous: false,
              posterEnabled: false,
              posterSlides: [],
              registrationMode: 'account' as const,
              plugins: { ...FORUM_PLUGINS },
            };

      const initConfig = normalizeConfig({
        ...presetBase,
        siteMode: body.siteMode ?? 'forum',
        siteIntro: body.siteIntro ?? (body.siteMode === 'blog' ? '记录与随笔' : presetBase.siteIntro),
        siteName:
          sanitizeTextInput(body.siteName || DEFAULT_SITE_CONFIG.siteName, { singleLine: true }) ||
          DEFAULT_SITE_CONFIG.siteName,
        siteTheme: body.siteTheme ?? 'light',
        loginWall: body.loginWall ?? presetBase.loginWall,
      });

      try {
        await db.transaction(async (tx) => {
          // 锁住稳定的初始化哨兵，配置行尚不存在时也能串行化并发初始化。
          await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('site-initialization'))`);
          const existingCfg = await tx
            .select({ initialized: siteConfig.initialized })
            .from(siteConfig)
            .where(eq(siteConfig.key, SITE_CONFIG_KEY))
            .for('update')
            .limit(1);

          if (existingCfg[0]?.initialized) {
            throw new SetupConflictError(ERROR_CODES.ALREADY_INITIALIZED, '站点已完成初始化');
          }

          const dupAdmin = await tx
            .select({ id: users.id })
            .from(users)
            .where(eq(users.username, username))
            .limit(1);

          if (dupAdmin.length > 0) {
            throw new SetupConflictError(ERROR_CODES.ACCOUNT_EXISTS, '该管理员用户名已存在');
          }

          await tx
            .insert(siteConfig)
            .values({
              key: SITE_CONFIG_KEY,
              value: initConfig as unknown as Record<string, unknown>,
              initialized: true,
              updatedAt: now,
            })
            .onConflictDoUpdate({
              target: siteConfig.key,
              set: {
                value: initConfig as unknown as Record<string, unknown>,
                initialized: true,
                updatedAt: now,
              },
            });

          const existingSuperAdmin = await tx
            .select({ id: users.id })
            .from(users)
            .where(eq(users.role, 'super_admin'))
            .limit(1);

          let adminCreated = false;
          if (body.siteMode) await ensurePublicWritingBlock(tx, body.siteMode);
          if (existingSuperAdmin.length === 0) {
            await tx.insert(users).values({
              id: uid,
              username,
              name: '站长',
              passwordHash: pwdHash,
              role: 'super_admin',
              level: 6,
              exp: 1200,
              nameColor: computeNameColor('super_admin', 6),
              badge: '站长',
              specialTitle: 'dev',
              permissions: ALL_PERMISSIONS,
              isBanned: false,
              createdAt: now,
              updatedAt: now,
            });
            adminCreated = true;
          }

          await writeAudit(
            tx,
            adminCreated ? { id: uid, name: '站长' } : null,
            'setup_initialize',
            'site_config',
            SITE_CONFIG_KEY,
            { message: `完成站点首次初始化（站长用户名：${username}）`, username },
            now
          );
        });
      } catch (err) {
        if (err instanceof SetupConflictError) {
          return fail(c, err.code, err.message, 409);
        }
        if (isPgUniqueViolation(err)) {
          return fail(c, ERROR_CODES.ACCOUNT_EXISTS, '该管理员用户名已存在', 409);
        }
        throw err;
      }

      await Promise.all([invalidateLoginWallCache(kv), invalidateSiteConfigCache(kv), invalidateBlocksCache(kv)]);
      return ok(c, { initialized: true, config: initConfig });
    })

    .get('/config', async (c) => {
      const user = c.get('user');
      const canManageConfig = Boolean(
        user && canAdminCap(user.permissions, 'manageConfig', user.role)
      );
      const { config, updatedAt } = await getCachedSiteConfigRow(db, kv);
      if (canManageConfig) {
        c.header('Cache-Control', 'no-store');
        return ok(c, { ...config, updatedAt });
      }
      /* 对非站点配置管理员隐藏内部审核档位与夜间托管时段，避免暴露审核窗口 */
      const { moderationMode: _m, nightGuardWindow: _w, ...publicConfig } = config;
      c.header('Cache-Control', 'public, max-age=30, stale-while-revalidate=60');
      c.header('CDN-Cache-Control', 'public, max-age=30, stale-while-revalidate=120');
      c.header('Vary', 'Cookie');
      return ok(c, { ...publicConfig, updatedAt });
    })

    .get('/permissions/me', (c) => {
      const user = c.get('user');
      const permStr = user ? user.permissions : '0';
      return ok(c, {
        permissions: permStr,
        caps: getAdminCaps(permStr, user?.role ?? null),
      });
    })

    /* 首屏聚合接口（与 docs/api.md 保持一致，返回裸 JSON 对象；同步下发未读数消除首屏二次请求） */
    .get('/bootstrap', async (c) => {
      const user = c.get('user');
      const session = c.get('session');
      const clientIp = c.get('clientIp') || 'unknown';
      const { initialized, config, updatedAt } = await getCachedSiteConfigRow(db, kv);

      /* 被撤销 ENTER_SITE 的登录用户同样视为被墙拦截：不得从 /api/bootstrap 拉取可见板块与置顶帖 */
      const lacksEnterSite = Boolean(user && !hasPerm(user.permissions, PERM.ENTER_SITE));
      const wallBlocked = Boolean(
        (!user && initialized && config.loginWall !== 'none') || lacksEnterSite
      );
      const publicUser = user ? toPublicAuthUser(user) : null;

      let visibleBlocks: Array<{
        id: string;
        slug: string;
        name: string;
        description: string;
        isAnonymous: boolean;
        isPrivate: boolean;
        sortOrder: number;
        postCount: number;
        canPost: boolean;
      }> = [];
      let pinned: Awaited<ReturnType<typeof listActivePinned>> = [];
      let unreadMessages = 0;
      let unreadNotifications = 0;

      if (initialized && !wallBlocked) {
        // Count a signed-in page load from the day after registration. Concurrent
        // tabs must not write twice, and a slower request may not roll the date back.
        const nowMs = deps.now?.() ?? Date.now();
        const nowDate = new Date(nowMs);
        const today = getShanghaiDateKey(nowMs);
        if (user && getShanghaiDateKey(Date.parse(user.createdAt)) < today) {
          scheduleBackground(c, deps, db.update(users)
            .set({ lastReturnDate: today })
            .where(and(
              eq(users.id, user.id),
              or(isNull(users.lastReturnDate), lt(users.lastReturnDate, today)),
            )).execute());
        }
        const canManageAll = Boolean(user && canManageAllBlocks(user.permissions, user.role));
        const canGlobalPost = canPublishRootPost(user, config.siteMode);
        const memberPerms = new Map<string, bigint>();
        const memberBlockIds = new Set<string>();

        const bmPromise =
          user && !canManageAll
            ? db
                .select({ blockId: blockMembers.blockId, permissions: blockMembers.permissions })
                .from(blockMembers)
                .where(eq(blockMembers.userId, user.id))
                .then((bmRows) => {
                  for (const bm of bmRows) {
                    memberPerms.set(bm.blockId, bm.permissions);
                    if (hasBlockPerm(bm.permissions, BLOCK_PERM.VIEW)) {
                      memberBlockIds.add(bm.blockId);
                    }
                  }
                })
            : Promise.resolve();

        const [blockRows, activePinned, dmUnreadRows, notifUnreadRows] = await Promise.all([
          loadBlocksWithPostCounts(db, kv),
          bmPromise.then(() =>
            listActivePinned(
              db,
              user ? { id: user.id, permissions: user.permissions, role: user.role } : null,
              user && !canManageAll ? memberBlockIds : null,
              {
                excerptLimit: 600,
                revealAnonymousAuthor: Boolean(user && isSiteOwner(user.role)),
                pollsEnabled: isPluginEnabled(config, 'polls'),
                now: nowDate,
              }
            )
          ),
          user
            ? db
                .select({ count: sql<number>`count(*)::int` })
                .from(directMessages)
                .innerJoin(users, eq(users.id, directMessages.senderId))
                .where(
                  and(
                    eq(directMessages.recipientId, user.id),
                    eq(directMessages.isRead, false),
                    isNotEffectivelyBannedSql(nowDate),
                  ),
                )
            : Promise.resolve([]),
          user
            ? db
                .select({ count: sql<number>`count(*)::int` })
                .from(notifications)
                .where(and(eq(notifications.userId, user.id), eq(notifications.isRead, false)))
            : Promise.resolve([]),
        ]);

        visibleBlocks = blockRows
          .filter(
            (b) =>
              !b.isPrivate ||
              canManageAll ||
              (user ? hasBlockPerm(memberPerms.get(b.id), BLOCK_PERM.VIEW) : false)
          )
          .map((b) => ({
            id: b.id,
            slug: b.slug,
            name: b.name,
            description: b.description,
            isAnonymous: b.isAnonymous,
            isPrivate: b.isPrivate,
            sortOrder: b.sortOrder,
            postCount: Number(b.postCount || 0),
            canPost:
              canGlobalPost &&
              (!b.isPrivate ||
                canManageAll ||
                hasBlockPerm(memberPerms.get(b.id), BLOCK_PERM.POST)),
          }));
        pinned = activePinned;
        unreadMessages = Number(dmUnreadRows[0]?.count ?? 0);
        unreadNotifications = Number(notifUnreadRows[0]?.count ?? 0);
      }

      const canManageConfig = Boolean(
        user && canAdminCap(user.permissions, 'manageConfig', user.role)
      );
      const safeConfig = canManageConfig
        ? { ...config, updatedAt }
        : (() => {
            const { moderationMode: _m, nightGuardWindow: _w, ...publicConfig } = config;
            return { ...publicConfig, updatedAt };
          })();

      return c.json({
        initialized,
        setupRequired: !initialized,
        setupTokenConfigured: Boolean(env.SETUP_TOKEN),
        demoMode: env.AUTO_SEED && env.NODE_ENV !== 'production' && isLoopbackIp(clientIp),
        inviteRequired: Boolean(config.requireInviteCode),
        config: safeConfig,
        user: publicUser,
        session: session ? { id: session.id, expiresAt: session.expiresAt } : null,
        permissions: user ? user.permissions : '0',
        blocks: visibleBlocks,
        pinned,
        unreadMessages,
        unreadNotifications,
        wallBlocked,
      });
    });
}
