/* ==========================================================================
   Production Node Server · 单机部署常驻入口（systemd / pm2 守护）
   - 仅监听回环地址，由前置 Nginx 负责 TLS、静态资源与 `/api` 反向代理
   - 强制要求 DATABASE_URL（自建 PostgreSQL），启动期严格校验环境变量
   - 客户端真实 IP 由 Nginx 以 `EO-Connecting-IP` 覆写传入，应用侧不信任其他转发头
   ========================================================================== */

import { serve } from '@hono/node-server';
import { readFileSync } from 'node:fs';
import { eq } from 'drizzle-orm';
import { ATTACHMENT_UPLOAD_TIMEOUT_MS } from '../shared/constants';
import { parseEnv, validateStartupEnv, type RawEnvInput } from './env';
import { createPgDb, type DbHandle } from './db/client';
import { getSiteConfigRow } from './db/queries/config';
import { users } from './db/schema';
import { createApp } from './app';
import { flushIpAccessLogs } from './middleware/rate-limit';
import { createKvStore, RedisKvStore } from './services/cache-kv';
import { createMailSender } from './services/mailer';
import { clearExpiredBans } from './services/ban-counts';
import { getPublicationBacklog, publishDueScheduledPosts } from './services/blog-helpers';
import { retryPublications } from './services/publication';
import { cleanupExpiredTransfers } from './installed';

async function startProdServer(): Promise<void> {
  /* 生产入口强制锁定 NODE_ENV=production：未显式设置时默认 production，显式设为非 production 时 Fail-Fast */
  const rawNodeEnv = (process.env.NODE_ENV ?? '').trim().toLowerCase();
  if (rawNodeEnv && rawNodeEnv !== 'production') {
    console.error(
      `[prod][FATAL] 生产入口禁止以 NODE_ENV=${process.env.NODE_ENV} 启动，请设置 NODE_ENV=production 或改用 npm run dev:api。`
    );
    process.exit(1);
  }
  const env = parseEnv({
    ...(process.env as RawEnvInput),
    NODE_ENV: 'production',
  });

  if (!env.DATABASE_URL) {
    console.error(
      '[prod] 未配置 DATABASE_URL。单机部署需要指向本机 PostgreSQL，例如：\n' +
        '  postgresql://cardien:<密码>@127.0.0.1:5432/cardien'
    );
    process.exit(1);
  }

  const dbHandle: DbHandle = createPgDb(env.DATABASE_URL, {
    max: env.DB_POOL_MAX,
    idleTimeoutSec: 30,
    connectTimeoutSec: 10,
  });

  /* 启动期严格校验：生产缺 SITE_ORIGIN / 未初始化缺 SETUP_TOKEN 一律 Fail-Fast */
  const [{ initialized }, saRows] = await Promise.all([
    getSiteConfigRow(dbHandle.db),
    dbHandle.db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.role, 'super_admin'))
      .limit(1),
  ]);

  const startupCheck = validateStartupEnv(env, {
    initialized,
    hasSuperAdmin: saRows.length > 0,
    strict: true,
  });

  for (const warn of startupCheck.warnings) {
    console.warn(`[prod][WARN] ${warn}`);
  }
  if (!startupCheck.ok) {
    for (const err of startupCheck.errors) {
      console.error(`[prod][FATAL] ${err}`);
    }
    await dbHandle.close().catch(() => {});
    process.exit(1);
  }

  const socketIpMap = new WeakMap<Request, string>();
  const mailSender = createMailSender(env);
  const redisKv = env.REDIS_URL ? new RedisKvStore(env.REDIS_URL) : null;
  const kv = createKvStore(redisKv);
  const app = createApp({
    pageTemplate: readFileSync(new URL('../web/dist/index.html', import.meta.url), 'utf8'),
    db: dbHandle.db,
    env,
    kv,
    mailSender,
    schedulerEnabled: true,
    resolveSocketIp: (req) => socketIpMap.get(req),
    waitUntil: (p) => {
      void p.catch((err) => {
        console.error('[prod][bg-task]', err);
      });
    },
  });

  let publishing = false;
  let delivering = false;
  let cleanupAfter = 0;
  const runScheduled = () => {
    const opts = { kv, mailSender, siteOrigin: env.SITE_ORIGIN };
    if (!publishing) {
      publishing = true;
      void (async () => {
        const backlog = await getPublicationBacklog(dbHandle.db);
        if (backlog.count) {
          console.info('[prod][scheduler]', backlog);
          await publishDueScheduledPosts(dbHandle.db, { ...opts, deferDelivery: true });
        }
        await clearExpiredBans(dbHandle.db, new Date(), kv);
      })().catch(err => console.error('[prod][scheduler]', err)).finally(() => { publishing = false; });
    }
    if (!delivering) {
      delivering = true;
      void retryPublications(dbHandle.db, opts)
        .catch(err => console.error('[prod][delivery]', err)).finally(() => { delivering = false; });
    }
    if (Date.now() >= cleanupAfter) {
      cleanupAfter = Date.now() + 5 * 60_000;
      void cleanupExpiredTransfers(dbHandle.db).catch(err => console.error('[prod][transfers]', err));
    }
  };
  runScheduled();
  const scheduleTimer = setInterval(runScheduled, 30_000);
  scheduleTimer.unref();

  const server = serve(
    {
      serverOptions: env.STORAGE_DRIVER === 'local' ? { requestTimeout: ATTACHMENT_UPLOAD_TIMEOUT_MS } : undefined,
      hostname: env.HOST || '127.0.0.1',
      port: env.PORT,
      fetch: (request, serverBindings) => {
        const incoming = (serverBindings as { incoming?: { socket?: { remoteAddress?: string } } } | undefined)
          ?.incoming;
        const remoteIp = incoming?.socket?.remoteAddress;
        if (remoteIp) {
          socketIpMap.set(request, remoteIp);
        }
        return app.fetch(request);
      },
    },
    (info) => {
      console.info(
        `[prod] Cardien API listening on http://${info.address}:${info.port} (${env.NODE_ENV}, pool=${env.DB_POOL_MAX})`
      );
    }
  );
  if ('keepAliveTimeout' in server) {
    server.keepAliveTimeout = 65_000;
    server.headersTimeout = 66_000;
  }

  let shuttingDown = false;
  const shutdown = async (signal: string, exitCode = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.info(`[prod] 收到 ${signal}，开始优雅关闭…`);
    clearInterval(scheduleTimer);
    const forceTimer = setTimeout(() => {
      console.error('[prod] 优雅关闭超时，强制退出');
      (server as { closeAllConnections?: () => void }).closeAllConnections?.();
      process.exit(exitCode || 1);
    }, 10_000);
    forceTimer.unref();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      (server as { closeIdleConnections?: () => void }).closeIdleConnections?.();
    });
    await flushIpAccessLogs(dbHandle.db).catch(() => {});
    await Promise.allSettled([
      dbHandle.close().catch(() => {}),
      redisKv ? redisKv.close().catch(() => {}) : Promise.resolve(),
    ]);
    clearTimeout(forceTimer);
    console.info('[prod] 已安全退出');
    process.exit(exitCode);
  };

  process.once('SIGINT', () => void shutdown('SIGINT', 0));
  process.once('SIGTERM', () => void shutdown('SIGTERM', 0));

  process.on('unhandledRejection', (reason) => {
    console.error('[prod] unhandledRejection:', reason);
  });
  process.on('uncaughtException', (err) => {
    console.error('[prod] uncaughtException:', err);
    void shutdown('uncaughtException', 1);
  });
}

startProdServer().catch((err) => {
  console.error('[prod] 启动失败:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
