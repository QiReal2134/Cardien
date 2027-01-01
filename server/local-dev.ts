/* ==========================================================================
   Local Node Dev Server · 基于 @hono/node-server（供 `npm run dev:api` 本地联调）
   支持直连 PostgreSQL (DATABASE_URL) 或零配置自动启动本地 PGlite
   ========================================================================== */

import { serve } from '@hono/node-server';
import { eq } from 'drizzle-orm';
import { ATTACHMENT_UPLOAD_TIMEOUT_MS } from '../shared/constants';
import { loadLocalEnvFiles, parseEnv, validateStartupEnv, type RawEnvInput } from './env';
import { createPgDb, createPgliteDb, type DbHandle } from './db/client';
import { getSiteConfigRow } from './db/queries/config';
import { users } from './db/schema';
import { createApp } from './app';
import { flushIpAccessLogs } from './middleware/rate-limit';
import { redactLocalMediaPath } from './middleware/security';
import { RedisKvStore } from './services/cache-kv';

async function startLocalServer(): Promise<void> {
  const loadedEnvFiles = loadLocalEnvFiles();
  if (loadedEnvFiles.length > 0) {
    console.info(`[dev:api] Loaded env from ${loadedEnvFiles.join(', ')}`);
  }
  const env = parseEnv(process.env as RawEnvInput);

  let dbHandle: DbHandle;
  if (env.DATABASE_URL) {
    dbHandle = createPgDb(env.DATABASE_URL, { max: env.DB_POOL_MAX });
    console.info('[dev:api] Connected to PostgreSQL via DATABASE_URL');
  } else {
    dbHandle = await createPgliteDb({
      dataDir: process.env.PGLITE_DATA_DIR || './.pglite-data',
      applySchema: true,
    });
    console.info('[dev:api] DATABASE_URL 未配置，已自动启用本地 PGlite（schema 已自动初始化）');
  }

  /* 启动期 Fail-Fast 校验（根治 CODE-REVIEW P0-4） */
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
    strict: false,
  });

  for (const warn of startupCheck.warnings) {
    console.warn(`[dev:api][WARN] ${warn}`);
  }
  if (!startupCheck.ok) {
    for (const err of startupCheck.errors) {
      console.error(`[dev:api][FATAL] ${err}`);
    }
    await dbHandle.close().catch(() => {});
    process.exit(1);
  }

  const socketIpMap = new WeakMap<Request, string>();
  const redisKv = env.REDIS_URL ? new RedisKvStore(env.REDIS_URL) : null;
  const app = createApp({
    db: dbHandle.db,
    env,
    kv: redisKv,
    resolveSocketIp: (req) => socketIpMap.get(req),
  });

  const logRequests = process.env.DEV_LOG_REQUESTS !== 'false';
  const server = serve(
    {
      serverOptions: env.STORAGE_DRIVER === 'local' ? { requestTimeout: ATTACHMENT_UPLOAD_TIMEOUT_MS } : undefined,
      hostname: env.HOST || '127.0.0.1',
      port: env.PORT,
      fetch: async (request, serverBindings) => {
        const incoming = (serverBindings as { incoming?: { socket?: { remoteAddress?: string } } } | undefined)
          ?.incoming;
        const remoteIp = incoming?.socket?.remoteAddress;
        if (remoteIp) {
          socketIpMap.set(request, remoteIp);
        }
        if (!logRequests) {
          return app.fetch(request);
        }
        const startedAt = performance.now();
        const response = await app.fetch(request);
        const url = new URL(request.url);
        if (url.pathname !== '/api/health' || response.status >= 400) {
          const ms = (performance.now() - startedAt).toFixed(1);
          console.info(`[api] ${request.method} ${redactLocalMediaPath(url.pathname)} -> ${response.status} (${ms}ms)`);
        }
        return response;
      },
    },
    (info) => {
      console.info(
        `[dev:api] Cardien v2.0 Hono API listening on http://${info.address}:${info.port}/api/health (${env.NODE_ENV}, driver=${dbHandle.driver})`
      );
    }
  );

  let shuttingDown = false;
  const shutdown = async (signal: string, exitCode = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.info(`[dev:api] Received ${signal}, shutting down...`);
    const forceTimer = setTimeout(() => {
      console.error('[dev:api] Graceful shutdown timed out, forcing exit');
      (server as { closeAllConnections?: () => void }).closeAllConnections?.();
      process.exit(exitCode || 1);
    }, 5_000);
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
    process.exit(exitCode);
  };

  process.once('SIGINT', () => void shutdown('SIGINT', 0));
  process.once('SIGTERM', () => void shutdown('SIGTERM', 0));
  process.on('unhandledRejection', (reason) => {
    console.error('[dev:api] unhandledRejection:', reason);
  });
  process.on('uncaughtException', (err) => {
    console.error('[dev:api] uncaughtException:', err);
    void shutdown('uncaughtException', 1);
  });
}

startLocalServer().catch((err) => {
  console.error('[dev:api] Failed to start server:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
