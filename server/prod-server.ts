/* ==========================================================================
   Production Node Server · 单机部署常驻入口（systemd / pm2 守护）
   - 仅监听回环地址，由前置 Nginx 负责 TLS、静态资源与 `/api` 反向代理
   - 强制要求 DATABASE_URL（自建 PostgreSQL），启动期严格校验环境变量
   - 客户端真实 IP 由 Nginx 以 `EO-Connecting-IP` 覆写传入，应用侧不信任其他转发头
   ========================================================================== */

import { serve } from '@hono/node-server';
import { eq } from 'drizzle-orm';
import { parseEnv, validateStartupEnv, type RawEnvInput } from './env';
import { createPgDb, type DbHandle } from './db/client';
import { getSiteConfigRow } from './db/queries/config';
import { users } from './db/schema';
import { createApp } from './app';
import { flushIpAccessLogs } from './middleware/rate-limit';

async function startProdServer(): Promise<void> {
  const env = parseEnv(process.env as RawEnvInput);

  if (!env.DATABASE_URL) {
    console.error(
      '[prod] 未配置 DATABASE_URL。单机部署需要指向本机 PostgreSQL，例如：\n' +
        '  postgresql://rippling:<密码>@127.0.0.1:5432/rippling'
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

  const app = createApp({ db: dbHandle.db, env });

  const server = serve(
    {
      hostname: env.HOST || '127.0.0.1',
      port: env.PORT,
      fetch: (request) => app.fetch(request),
    },
    (info) => {
      console.info(
        `[prod] Rippling v2.0 API listening on http://${info.address}:${info.port} (${env.NODE_ENV}, pool=${env.DB_POOL_MAX})`
      );
    }
  );

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.info(`[prod] 收到 ${signal}，开始优雅关闭…`);
    server.close();
    await flushIpAccessLogs(dbHandle.db).catch(() => {});
    await dbHandle.close().catch(() => {});
    console.info('[prod] 已安全退出');
    process.exit(0);
  };

  process.once('SIGINT', () => void shutdown('SIGINT'));
  process.once('SIGTERM', () => void shutdown('SIGTERM'));

  process.on('unhandledRejection', (reason) => {
    console.error('[prod] unhandledRejection:', reason);
  });
  process.on('uncaughtException', (err) => {
    console.error('[prod] uncaughtException:', err);
    void shutdown('uncaughtException');
  });
}

startProdServer().catch((err) => {
  console.error('[prod] 启动失败:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
