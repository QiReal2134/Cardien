/* ==========================================================================
   System Routes · 探活、初始化向导（P0-4）、站点配置、权限与首屏 Bootstrap
   ========================================================================== */

import { Hono } from 'hono';
import { and, desc, eq, isNull, or, sql } from 'drizzle-orm';
import { ERROR_CODES } from '../../shared/constants';
import {
  ALL_PERMISSIONS,
  BLOCK_PERM,
  PERM,
  canAdminCap,
  canManageAllBlocks,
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
  getSiteConfigRow,
  invalidateSiteConfigCache,
  normalizeConfig,
  SITE_CONFIG_KEY,
} from '../db/queries/config';
import { listActivePinned } from '../db/queries/pinned';
import {
  blockMembers,
  blocks,
  directMessages,
  notifications,
  posts,
  siteConfig,
  users,
} from '../db/schema';
import { toPublicAuthUser } from '../middleware/auth';
import { invalidateLoginWallCache } from '../middleware/login-wall';
import { checkRouteRateLimit } from '../middleware/rate-limit';
import { isLoopbackIp, sanitizeTextInput } from '../middleware/security';
import { hashPassword, randomId, safeTokenEqual } from '../services/password';
import {
  fail,
  loadBlocksWithPostCounts,
  ok,
  parseJsonBody,
  writeAudit,
  type AppDeps,
  type AppHonoEnv,
} from './context';
import { isNotEffectivelyBannedOrNullSql } from './ban-filter';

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

      const parsed = await parseJsonBody(c, setupInitializeSchema);
      if (!parsed.ok) return parsed.response;
      const body = parsed.data;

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

      const initConfig = normalizeConfig({
        ...current.config,
        siteName:
          sanitizeTextInput(body.siteName || '三初校园墙', { singleLine: true }) || '三初校园墙',
        siteTheme: body.siteTheme ?? 'light',
        /* 初始化向导未显式指定登录墙时沿用 'none'（与 setupInitializeSchema 及既有初始化流程保持一致） */
        loginWall: body.loginWall ?? 'none',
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

      await Promise.all([invalidateLoginWallCache(kv), invalidateSiteConfigCache(kv)]);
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
        const canManageAll = Boolean(user && canManageAllBlocks(user.permissions, user.role));
        const canGlobalPost = Boolean(user && hasPerm(user.permissions, PERM.CREATE_POST));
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
              { excerptLimit: 600, revealAnonymousAuthor: Boolean(user && isSiteOwner(user.role)) }
            )
          ),
          user
            ? db
                .select({ count: sql<number>`count(*)::int` })
                .from(directMessages)
                .where(and(eq(directMessages.recipientId, user.id), eq(directMessages.isRead, false)))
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

const DEFAULT_SITEMAP_ORIGIN = 'https://xn--ehq42h.cn';
const SITEMAP_POST_LIMIT = 200;

function escapeXml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function resolveSitemapOrigin(rawOrigin: string | undefined): string {
  const trimmed = (rawOrigin || '').trim().replace(/\/+$/, '');
  if (!trimmed) return DEFAULT_SITEMAP_ORIGIN;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return `${parsed.protocol}//${parsed.host}`;
    }
  } catch {
    /* fallback to default origin */
  }
  return DEFAULT_SITEMAP_ORIGIN;
}

interface SitemapEntry {
  loc: string;
  lastmod?: string;
  changefreq: string;
  priority: string;
}

export function createSitemapRoutes(deps: AppDeps) {
  const { db, kv, env } = deps;

  return new Hono<AppHonoEnv>().get('/sitemap.xml', async (c) => {
    const siteOrigin = resolveSitemapOrigin(env.SITE_ORIGIN);
    const { initialized, config } = await getCachedSiteConfigRow(db, kv);
    const entries: SitemapEntry[] = [];

    if (initialized && config.loginWall === 'hard') {
      entries.push({
        loc: `${siteOrigin}/`,
        changefreq: 'daily',
        priority: '1.0',
      });
    } else {
      entries.push(
        { loc: `${siteOrigin}/`, changefreq: 'hourly', priority: '1.0' },
        { loc: `${siteOrigin}/articles`, changefreq: 'daily', priority: '0.9' },
        { loc: `${siteOrigin}/toys`, changefreq: 'weekly', priority: '0.6' },
        { loc: `${siteOrigin}/privacy`, changefreq: 'monthly', priority: '0.3' },
        { loc: `${siteOrigin}/guidelines`, changefreq: 'monthly', priority: '0.3' }
      );

      if (initialized) {
        const nowDate = new Date(deps.now ? deps.now() : Date.now());
        const recentPosts = await db
          .select({
            id: posts.id,
            updatedAt: posts.updatedAt,
            createdAt: posts.createdAt,
          })
          .from(posts)
          .leftJoin(users, eq(users.id, posts.authorId))
          .leftJoin(blocks, eq(blocks.id, posts.blockId))
          .where(
            and(
              isNull(posts.parentId),
              eq(posts.isDeleted, false),
              eq(posts.isArchived, false),
              eq(posts.status, 'published'),
              eq(posts.visibility, 'public'),
              or(isNull(blocks.isPrivate), eq(blocks.isPrivate, false)),
              isNotEffectivelyBannedOrNullSql(nowDate)
            )
          )
          .orderBy(desc(posts.createdAt))
          .limit(SITEMAP_POST_LIMIT);

        for (const p of recentPosts) {
          const ts = p.updatedAt ?? p.createdAt;
          entries.push({
            loc: `${siteOrigin}/post/${encodeURIComponent(p.id)}`,
            lastmod: ts instanceof Date ? ts.toISOString() : new Date(String(ts)).toISOString(),
            changefreq: 'weekly',
            priority: '0.7',
          });
        }
      }
    }

    const urlNodes = entries
      .map((entry) => {
        const lines = [`  <url>`, `    <loc>${escapeXml(entry.loc)}</loc>`];
        if (entry.lastmod) {
          lines.push(`    <lastmod>${escapeXml(entry.lastmod)}</lastmod>`);
        }
        lines.push(`    <changefreq>${escapeXml(entry.changefreq)}</changefreq>`);
        lines.push(`    <priority>${escapeXml(entry.priority)}</priority>`);
        lines.push(`  </url>`);
        return lines.join('\n');
      })
      .join('\n');

    const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urlNodes}\n</urlset>\n`;

    return c.body(xml, 200, {
      'Content-Type': 'application/xml; charset=utf-8',
      'Cache-Control': 'public, max-age=3600',
    });
  });
}
