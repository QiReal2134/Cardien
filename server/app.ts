/* ==========================================================================
   Hono Application Factory · 7 层中间件管线 + 10 组路由链 + Hono RPC AppType
   支持完全依赖注入（db / kv / storage / env / moderation），便于 PGlite 隔离集成测试
   ========================================================================== */

import { Hono } from 'hono';
import { ERROR_CODES } from '../shared/constants';
import { parseEnv, type AppEnv, type RawEnvInput } from './env';
import type { DbClient } from './db/client';
import { ensureSeeded } from './db/seed';
import {
  createAuthMiddleware,
  createCsrfMiddleware,
  createEtagMiddleware,
  createIpRateLimitMiddleware,
  createLoginWallMiddleware,
  createSecurityMiddleware,
} from './middleware';
import {
  createKvStore,
  type EdgeOneKvBinding,
  type KvStore,
} from './services/cache-kv';
import {
  createModerationService,
  type ModerationService,
} from './services/moderation';
import { createR2Storage, type StorageService } from './services/storage-r2';
import {
  createAdminRoutes,
  createAuthRoutes,
  createBlockRoutes,
  createChatRoutes,
  createCheckinRoutes,
  createFeedbackRoutes,
  createMessageRoutes,
  createPostRoutes,
  createRecommendRoutes,
  createReportRoutes,
  createSystemRoutes,
  createUploadRoutes,
  resolveOwnSiteHostname,
  type AppDeps,
  type AppHonoEnv,
  type RealtimeBroadcastFn,
} from './routes';

export interface CreateAppOptions {
  db: DbClient;
  kv?: KvStore | EdgeOneKvBinding | null;
  storage?: StorageService | null;
  env?: AppEnv | RawEnvInput;
  moderation?: ModerationService | null;
  now?: () => number;
  resolveSocketIp?: (req: Request) => string | undefined;
  realtimeBroadcast?: RealtimeBroadcastFn;
  fetchFn?: typeof fetch;
}

const seededDbs = new WeakSet<object>();

function buildDefaultModeration(env: AppEnv, kv: KvStore, fetchFn?: typeof fetch): ModerationService {
  return createModerationService({
    kv,
    tencent:
      env.TENCENT_SECRET_ID && env.TENCENT_SECRET_KEY
        ? {
            secretId: env.TENCENT_SECRET_ID,
            secretKey: env.TENCENT_SECRET_KEY,
            fetchFn,
          }
        : null,
    llm:
      env.LLM_MOD_API_URL && env.LLM_MOD_API_KEY
        ? {
            apiUrl: env.LLM_MOD_API_URL,
            apiKey: env.LLM_MOD_API_KEY,
            model: env.LLM_MOD_MODEL || 'qwen-turbo',
            fetchFn,
          }
        : null,
    adminWebhookUrl: env.ADMIN_WEBHOOK_URL || null,
    ownSiteHostname: resolveOwnSiteHostname(env),
    webhookOptions: fetchFn ? { fetchFn } : undefined,
  });
}

function buildDefaultStorage(env: AppEnv): StorageService {
  return createR2Storage({
    endpoint: env.R2_ENDPOINT || undefined,
    bucket: env.R2_BUCKET || undefined,
    accessKeyId: env.R2_ACCESS_KEY_ID || undefined,
    secretAccessKey: env.R2_SECRET_ACCESS_KEY || undefined,
    publicCdnOrigin: env.IMG_CDN_ORIGIN || undefined,
  });
}

export function createApp(options: CreateAppOptions) {
  const env: AppEnv = parseEnv(
    (options.env ?? (process.env as RawEnvInput)) as RawEnvInput
  );
  const kv: KvStore = createKvStore(options.kv ?? null, { now: options.now });
  const storage: StorageService = options.storage ?? buildDefaultStorage(env);
  const moderation: ModerationService =
    options.moderation ?? buildDefaultModeration(env, kv, options.fetchFn);

  const deps: AppDeps = {
    db: options.db,
    kv,
    storage,
    env,
    moderation,
    now: options.now,
    resolveSocketIp: options.resolveSocketIp,
    realtimeBroadcast: options.realtimeBroadcast,
    fetchFn: options.fetchFn,
  };

  /* 严格遵循架构文档 §5.1 的 7 层请求管线顺序，并保持完整 Hono RPC 类型链 */
  const app = new Hono<AppHonoEnv>()
    /* 1. 安全头 & Body 256KB 上限 & 2. 可信 IP 提取 (EO-Connecting-IP) */
    .use(
      '/api/*',
      createSecurityMiddleware(env, {
        resolveSocketIp: options.resolveSocketIp,
      })
    )
    /* 3. KV 滑动窗口限流 & 访问计数 */
    .use(
      '/api/*',
      createIpRateLimitMiddleware({
        db: deps.db,
        kv: deps.kv,
        env: deps.env,
        now: deps.now,
      })
    )
    /* 4. 同源 CSRF (Sec-Fetch-Site / Origin) + 严格 JSON Content-Type 门禁 */
    .use('/api/*', createCsrfMiddleware(env))
    /* 开发模式按需自动初始化演示数据（生产环境永远禁用） */
    .use('/api/*', async (_c, next) => {
      if (env.AUTO_SEED && env.NODE_ENV !== 'production' && !seededDbs.has(deps.db as object)) {
        await ensureSeeded(deps.db, {
          env: {
            NODE_ENV: env.NODE_ENV,
            AUTO_SEED: 'true',
          },
        });
        seededDbs.add(deps.db as object);
      }
      await next();
    })
    /* 5. Session 解析 (HttpOnly Cookie + 重复键拒绝 + 封禁校验) */
    .use('/api/*', createAuthMiddleware(deps.db, deps.now))
    /* 6. 三档登录墙 (none / soft / hard) */
    .use('/api/*', createLoginWallMiddleware({ db: deps.db, kv: deps.kv }))
    /* 7. 弱 ETag & If-None-Match -> 304 */
    .use('/api/*', createEtagMiddleware())
    /* 挂载全部 10 组业务路由模块（链式调用以完整导出 Hono RPC AppType） */
    .route('/api', createSystemRoutes(deps))
    .route('/api/auth', createAuthRoutes(deps))
    .route('/api', createBlockRoutes(deps))
    .route('/api/recommend', createRecommendRoutes(deps))
    .route('/api', createPostRoutes(deps))
    .route('/api/chat', createChatRoutes(deps))
    .route('/api', createCheckinRoutes(deps))
    .route('/api/upload', createUploadRoutes(deps))
    .route('/api', createReportRoutes(deps))
    .route('/api', createFeedbackRoutes(deps))
    .route('/api', createMessageRoutes(deps))
    .route('/api/admin', createAdminRoutes(deps));

  app.notFound((c) => {
    return c.json(
      {
        success: false as const,
        error: {
          code: ERROR_CODES.NOT_FOUND,
          message: `未找到接口 ${c.req.method} ${c.req.path}`,
        },
      },
      404
    );
  });

  app.onError((err, c) => {
    const code =
      err && typeof err === 'object' && 'code' in err && typeof err.code === 'string'
        ? err.code
        : ERROR_CODES.INTERNAL_ERROR;
    console.error('[API Error]', {
      path: c.req.path,
      method: c.req.method,
      code,
      message: err instanceof Error ? err.message : String(err),
    });
    return c.json(
      {
        success: false as const,
        error: {
          code: ERROR_CODES.INTERNAL_ERROR,
          message: '服务器内部错误，请稍后再试',
        },
      },
      500
    );
  });

  return app;
}

export type AppType = ReturnType<typeof createApp>;
export type { AppDeps, AppHonoEnv, AppVariables, RealtimeBroadcastFn } from './routes/context';
