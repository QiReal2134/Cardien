/* ==========================================================================
   Hono Application Factory · 7 层中间件管线 + 13 组路由链 + Hono RPC AppType
   支持完全依赖注入（db / kv / storage / env / moderation），便于 PGlite 隔离集成测试
   ========================================================================== */

import { Hono, type MiddlewareHandler } from 'hono';
import { compress } from 'hono/compress';
import { createExtensionRoutes } from './installed';
import { ERROR_CODES } from '../shared/constants';
import { isPluginEnabled, matchPluginForApiPath } from '../shared/plugins';
import { parseEnv, type AppEnv, type RawEnvInput } from './env';
import type { DbClient } from './db/client';
import { getCachedSiteConfigRow } from './db/queries/config';
import { ensureSeeded } from './db/seed';
import {
  createAuthMiddleware,
  createBodyLimitMiddleware,
  createCsrfMiddleware,
  createEtagMiddleware,
  createIpRateLimitMiddleware,
  createLoginWallMiddleware,
  createSecurityMiddleware,
} from './middleware';
import {
  createKvStore,
  RedisKvStore,
  type ExternalKvBinding,
  type KvStore,
} from './services/cache-kv';
import { createMailSender, type MailSender } from './services/mailer';
import {
  createModerationService,
  type ModerationService,
} from './services/moderation';
import { LocalDiskStorageService } from './services/storage-local';
import { redactLocalMediaPath } from './middleware/security';
import { createR2Storage, MemoryStorageService, type StorageService } from './services/storage-r2';
import { createSmsSender, type SmsSender } from './services/sms';
import {
  createAdminRoutes,
  createAuthRoutes,
  createBlockRoutes,
  createBlogRoutes,
  createFeedbackRoutes,
  createFollowRoutes,
  createMailRoutes,
  createMessageRoutes,
  createOAuthRoutes,
  createPostRoutes,
  createUnpinRoutes,
  createReportRoutes,
  createSeoRoutes,
  createSystemRoutes,
  createUploadRoutes,
  resolveOwnSiteHostname,
  type AppDeps,
  type AppHonoEnv,
  type RealtimeBroadcastFn,
} from './routes';

export interface CreateAppOptions {
  schedulerEnabled?: boolean;
  db: DbClient;
  pageTemplate?: string;
  kv?: KvStore | ExternalKvBinding | null;
  storage?: StorageService | null;
  smsSender?: SmsSender;
  mailSender?: MailSender;
  env?: AppEnv | RawEnvInput;
  moderation?: ModerationService | null;
  now?: () => number;
  resolveSocketIp?: (req: Request) => string | undefined;
  realtimeBroadcast?: RealtimeBroadcastFn;
  fetchFn?: typeof fetch;
  waitUntil?: (promise: Promise<unknown>) => void;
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
            ...(env.TENCENT_CMS_REGION ? { region: env.TENCENT_CMS_REGION } : {}),
            ...(env.TENCENT_TMS_BIZ_TYPE ? { tmsBizType: env.TENCENT_TMS_BIZ_TYPE } : {}),
            ...(env.TENCENT_IMS_BIZ_TYPE ? { imsBizType: env.TENCENT_IMS_BIZ_TYPE } : {}),
            fetchFn,
          }
        : null,
    aliyun:
      env.GREEN_ACCESS_KEY_ID && env.GREEN_ACCESS_KEY_SECRET
        ? {
            accessKeyId: env.GREEN_ACCESS_KEY_ID,
            accessKeySecret: env.GREEN_ACCESS_KEY_SECRET,
            ...(env.GREEN_ENDPOINT ? { endpoint: env.GREEN_ENDPOINT } : {}),
            ...(env.GREEN_TEXT_SERVICE_COMMENT ? { textService: env.GREEN_TEXT_SERVICE_COMMENT } : {}),
            ...(env.GREEN_TEXT_SERVICE_CHAT ? { chatService: env.GREEN_TEXT_SERVICE_CHAT } : {}),
            ...(env.GREEN_IMAGE_SERVICE ? { imageService: env.GREEN_IMAGE_SERVICE } : {}),
            dailyTextLimit: env.GREEN_DAILY_TEXT_LIMIT,
            dailyImageLimit: env.GREEN_DAILY_IMAGE_LIMIT,
            ...(env.GREEN_FAIL_POLICY === 'pass' || env.GREEN_FAIL_POLICY === 'review'
              ? { failPolicy: env.GREEN_FAIL_POLICY }
              : {}),
            kv,
            fetchFn,
          }
        : null,
    llm:
      env.LLM_MOD_API_URL && env.LLM_MOD_API_KEY        ? {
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
  if (env.STORAGE_DRIVER === 'local') {
    const secret = env.LOCAL_STORAGE_SECRET;
    if (env.NODE_ENV === 'production' && (!secret || secret.length < 16)) {
      throw new Error(
        '生产环境启用 STORAGE_DRIVER=local 时必须配置长度至少 16 位的独立 LOCAL_STORAGE_SECRET（不得复用 SETUP_TOKEN 或回退临时随机密钥）'
      );
    }
    if ((!secret || secret.length < 16) && env.REDIS_URL) {
      console.warn(
        '[storage-local] STORAGE_DRIVER=local with REDIS_URL has no valid LOCAL_STORAGE_SECRET; falling back to ephemeral secret in non-production mode.'
      );
    }
    return new LocalDiskStorageService({
      rootDir: env.LOCAL_STORAGE_DIR || 'data/uploads',
      secret: secret && secret.length >= 16 ? secret : undefined,
    });
  }

  const endpoint = env.S3_ENDPOINT || env.R2_ENDPOINT;
  const internalEndpoint = env.S3_INTERNAL_ENDPOINT || env.R2_INTERNAL_ENDPOINT;
  const bucket = env.S3_BUCKET || env.R2_BUCKET;
  const accessKeyId = env.S3_ACCESS_KEY_ID || env.R2_ACCESS_KEY_ID;
  const secretAccessKey = env.S3_SECRET_ACCESS_KEY || env.R2_SECRET_ACCESS_KEY;
  const publicCdnOrigin = env.S3_PUBLIC_ORIGIN || env.IMG_CDN_ORIGIN;

  const hasR2Config = Boolean(endpoint || bucket || accessKeyId || secretAccessKey);
  if (env.NODE_ENV === 'production' && !hasR2Config) {
    throw new Error('生产环境必须配置完整的 R2_ENDPOINT、R2_BUCKET、R2_ACCESS_KEY_ID、R2_SECRET_ACCESS_KEY（或设置 STORAGE_DRIVER=local）');
  }
  if (hasR2Config && !(endpoint && bucket && accessKeyId && secretAccessKey)) {
    throw new Error('对象存储配置不完整：endpoint、bucket、accessKeyId、secretAccessKey 必须同时提供');
  }
  if (!hasR2Config) return new MemoryStorageService();
  return createR2Storage({
    endpoint: endpoint || undefined,
    internalEndpoint: internalEndpoint || undefined,
    region: env.STORAGE_DRIVER === 's3' ? (env.S3_REGION || 'us-east-1') : 'auto',
    forcePathStyle: env.STORAGE_DRIVER === 's3' ? env.S3_FORCE_PATH_STYLE : true,
    bucket: bucket || undefined,
    accessKeyId: accessKeyId || undefined,
    secretAccessKey: secretAccessKey || undefined,
    publicCdnOrigin: publicCdnOrigin || undefined,
  });
}

function createPluginGateMiddleware(
  deps: Pick<AppDeps, 'db' | 'kv'>
): MiddlewareHandler<AppHonoEnv> {
  return async (c, next) => {
    const pluginId = matchPluginForApiPath(c.req.path);
    if (!pluginId) {
      await next();
      return;
    }
    const { config } = await getCachedSiteConfigRow(deps.db, deps.kv);
    if (!isPluginEnabled(config, pluginId)) {
      return c.json(
        {
          success: false as const,
          error: {
            code: ERROR_CODES.NOT_FOUND,
            message: '该功能模块未启用',
          },
        },
        404
      );
    }
    await next();
  };
}

export function createApp(options: CreateAppOptions) {
  const env: AppEnv = parseEnv(
    (options.env ?? (process.env as RawEnvInput)) as RawEnvInput
  );
  const defaultKvInput = options.kv ?? (env.REDIS_URL ? new RedisKvStore(env.REDIS_URL) : null);
  const kv: KvStore = createKvStore(defaultKvInput, { now: options.now }, options.db);
  const storage: StorageService = options.storage ?? buildDefaultStorage(env);
  const smsSender: SmsSender = options.smsSender ?? createSmsSender(env, options.fetchFn);
  const mailSender: MailSender = options.mailSender ?? createMailSender(env);
  const moderation: ModerationService =
    options.moderation ?? buildDefaultModeration(env, kv, options.fetchFn);

  const deps: AppDeps = {
    db: options.db,
    schedulerEnabled: options.schedulerEnabled,
    kv,
    storage,
    smsSender,
    mailSender,
    env,
    moderation,
    now: options.now,
    resolveSocketIp: options.resolveSocketIp,
    realtimeBroadcast: options.realtimeBroadcast,
    fetchFn: options.fetchFn,
    waitUntil: options.waitUntil,
  };

  const compressMiddleware = compress();

  /* 严格遵循架构文档 §5.1 的 7 层请求管线顺序，并保持完整 Hono RPC 类型链 */
  const app = new Hono<AppHonoEnv>()
    /* 1. 安全头 & 2. 可信 IP 提取 (EO-Connecting-IP，先于限流/鉴权，不预读请求体) */
    .use(
      '/api/*',
      createSecurityMiddleware(env, {
        resolveSocketIp: options.resolveSocketIp,
        enforceBodyLimit: false,
      })
    )
    /* 3. KV 滑动窗口限流 & 内存聚合批量访问计数 */
    .use(
      '/api/*',
      createIpRateLimitMiddleware({
        db: deps.db,
        kv: deps.kv,
        env: deps.env,
        now: deps.now,
        waitUntil: deps.waitUntil,
      })
    )
    /* 4. 同源 CSRF (Sec-Fetch-Site / Origin) + 严格 JSON Content-Type 门禁 */
    .use('/api/*', createCsrfMiddleware(env))
    /* 开发模式按需自动初始化演示数据（生产环境永远禁用） */
    .use('/api/*', async (_c, next) => {
      if (env.AUTO_SEED && env.NODE_ENV !== 'production' && !seededDbs.has(deps.db as object)) {
        const procEnv = typeof process !== 'undefined' ? process.env : undefined;
        await ensureSeeded(deps.db, {
          env: {
            NODE_ENV: env.NODE_ENV,
            AUTO_SEED: 'true',
            ...(procEnv?.SEED_ADMIN_PASSWORD
              ? { SEED_ADMIN_PASSWORD: procEnv.SEED_ADMIN_PASSWORD }
              : {}),
            ...(procEnv?.SEED_USER_PASSWORD
              ? { SEED_USER_PASSWORD: procEnv.SEED_USER_PASSWORD }
              : {}),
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
    /* 6.2 内置插件开关门禁（按注册表与缓存站点配置拦截已关闭模块，返回 404 且不删除数据） */
    .use('/api/*', createPluginGateMiddleware({ db: deps.db, kv: deps.kv }))
    /* 6.5 请求体大小限制与预读缓冲（置于限流/CSRF/登录墙之后，防止未授权大包耗尽内存） */
    .use('/api/*', createBodyLimitMiddleware())
    /* 7. HTTP 响应压缩 (gzip/deflate，跳过敏感认证/管理/私密接口防 BREACH，并跳过本地流式附件避免实时压缩大文件) + 弱 ETag & If-None-Match -> 304 */
    .use('/api/*', async (c, next) => {
      const path = c.req.path;
      if (
        path === '/api/bootstrap' ||
        path.startsWith('/api/auth/') ||
        path.startsWith('/api/admin/') ||
        path.startsWith('/api/upload/private/') ||
        path.startsWith('/api/upload/local-private/') ||
        path.startsWith('/api/upload/local-public/') ||
        path === '/api/notifications' ||
        path.startsWith('/api/notifications/') ||
        path === '/api/messages' ||
        path.startsWith('/api/messages/') ||
        path === '/api/game/match/stream'
      ) {
        await next();
        return;
      }
      return compressMiddleware(c, next);
    })
    .use('/api/*', createEtagMiddleware())
    /* 挂载全部 13 组业务路由模块（链式调用以完整导出 Hono RPC AppType） */
    .route('/api', createSystemRoutes(deps))
    .route('/api/auth/oauth', createOAuthRoutes(deps))
    .route('/api/auth', createAuthRoutes(deps))
    .route('/api', createMailRoutes(deps))
    .route('/api', createBlockRoutes(deps))
    .route('/api', createFollowRoutes(deps))
    .route('/api/recommend', createUnpinRoutes(deps))
    .route('/api', createPostRoutes(deps))
    .route('/api', createBlogRoutes(deps))
    .route('/api/upload', createUploadRoutes(deps))
    .route('/api', createReportRoutes(deps))
    .route('/api', createFeedbackRoutes(deps))
    .route('/api', createMessageRoutes(deps))
    .route('/api/admin', createAdminRoutes(deps))
    .route('/api', createExtensionRoutes(deps))
    .route('/', createSeoRoutes(deps, options.pageTemplate));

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
      path: redactLocalMediaPath(c.req.path),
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
