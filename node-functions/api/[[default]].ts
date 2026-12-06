/* ==========================================================================
   EdgeOne Pages Node Functions Adapter · `/api/*` 极薄入口
   桥接 EdgeOne Pages `onRequest(context)` -> Hono `app.fetch(request)`
   ========================================================================== */

import { eq } from 'drizzle-orm';
import { parseEnv, validateStartupEnv, StartupEnvError, type AppEnv, type RawEnvInput } from '../../server/env';
import { createApp, type AppType } from '../../server/app';
import { createPgDb, type PgDbHandle } from '../../server/db/client';
import { getSiteConfigRow } from '../../server/db/queries/config';
import { users } from '../../server/db/schema';
import type { EdgeOneKvBinding } from '../../server/services/cache-kv';

export interface EdgeOneNodeContext {
  request: Request;
  env?: Record<string, unknown>;
  params?: Record<string, string | string[]>;
  waitUntil?: (promise: Promise<unknown>) => void;
}

interface CachedRuntime {
  cacheKey: string;
  envRef: Record<string, unknown> | undefined;
  bindingId: number;
  dbHandle: PgDbHandle;
  app: AppType;
  env: AppEnv;
  initialized: boolean;
  hasSuperAdmin: boolean;
}

let cachedRuntime: CachedRuntime | null = null;
let pendingInit: { cacheKey: string; promise: Promise<CachedRuntime> } | null = null;
const bindingIds = new WeakMap<object, number>();
let nextBindingId = 1;

function bindingCacheId(binding: EdgeOneKvBinding | null): number {
  if (!binding) return 0;
  const existing = bindingIds.get(binding);
  if (existing) return existing;
  const id = nextBindingId++;
  bindingIds.set(binding, id);
  return id;
}

function extractRawEnv(runtimeEnv?: Record<string, unknown>): RawEnvInput {
  const merged: RawEnvInput = { ...(process.env as RawEnvInput) };
  if (runtimeEnv && typeof runtimeEnv === 'object') {
    for (const [k, v] of Object.entries(runtimeEnv)) {
      if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
        merged[k] = v;
      }
    }
  }
  return merged;
}

function resolveEdgeOneKvBinding(runtimeEnv?: Record<string, unknown>): EdgeOneKvBinding | null {
  const candidates = [
    runtimeEnv?.RIPPLING_KV,
    runtimeEnv?.KV,
    (globalThis as Record<string, unknown>).RIPPLING_KV,
    (globalThis as Record<string, unknown>).KV,
  ];
  for (const c of candidates) {
    if (
      c &&
      typeof c === 'object' &&
      typeof (c as EdgeOneKvBinding).get === 'function' &&
      typeof (c as EdgeOneKvBinding).put === 'function' &&
      typeof (c as EdgeOneKvBinding).delete === 'function'
    ) {
      return c as EdgeOneKvBinding;
    }
  }
  return null;
}

function buildRuntimeCacheKey(env: AppEnv, bindingId: number): string {
  return JSON.stringify([
    Object.entries(env).sort(([a], [b]) => a.localeCompare(b)),
    bindingId,
  ]);
}

async function getOrCreateRuntime(context: EdgeOneNodeContext): Promise<CachedRuntime> {
  const kvBinding = resolveEdgeOneKvBinding(context.env);
  const bId = bindingCacheId(kvBinding);

  /* O(1) 热路径：同一 runtime env 引用与同一 KV 绑定直接复用已初始化的 Hono 实例与连接池 */
  if (cachedRuntime && cachedRuntime.envRef === context.env && cachedRuntime.bindingId === bId) {
    return cachedRuntime;
  }

  const rawEnv = extractRawEnv(context.env);
  const env = parseEnv(rawEnv);

  if (!env.DATABASE_URL) {
    throw new Error('DATABASE_URL 环境变量未配置，请在 EdgeOne Pages 控制台配置 Supabase PostgreSQL 连接串');
  }

  // 仅依据已解析的 AppEnv 字段与 KV 绑定生成确定性 cacheKey，避免无关宿主变量触发连接池重建
  const cacheKey = buildRuntimeCacheKey(env, bId);

  if (cachedRuntime && cachedRuntime.cacheKey === cacheKey) {
    cachedRuntime.envRef = context.env;
    return cachedRuntime;
  }

  if (pendingInit && pendingInit.cacheKey === cacheKey) {
    return pendingInit.promise;
  }

  const initPromise = (async (): Promise<CachedRuntime> => {
    const dbHandle = createPgDb(env.DATABASE_URL, {
      max: env.DB_POOL_MAX,
      prepare: false,
    });

    try {
      /* 冷启动仅查询一次初始化状态，避免生产环境移除 SETUP_TOKEN 后误报 500 */
      const [{ initialized }, saRows] = await Promise.all([
        getSiteConfigRow(dbHandle.db),
        dbHandle.db
          .select({ id: users.id })
          .from(users)
          .where(eq(users.role, 'super_admin'))
          .limit(1),
      ]);
      const hasSuperAdmin = saRows.length > 0;

      const startup = validateStartupEnv(env, { initialized, hasSuperAdmin });
      if (!startup.ok) {
        throw new StartupEnvError('ENV_STARTUP_FAILED', startup.errors.join('\n'), startup.errors);
      }

      const app = createApp({
        db: dbHandle.db,
        kv: kvBinding,
        env,
      });

      const previousHandle = cachedRuntime?.dbHandle;
      const nextRuntime: CachedRuntime = {
        cacheKey,
        envRef: context.env,
        bindingId: bId,
        dbHandle,
        app,
        env,
        initialized,
        hasSuperAdmin,
      };
      cachedRuntime = nextRuntime;

      if (previousHandle && previousHandle !== dbHandle) {
        const timer = setTimeout(() => {
          void previousHandle.close().catch(() => {});
        }, 5_000);
        if (typeof timer === 'object' && timer !== null && 'unref' in timer && typeof timer.unref === 'function') {
          timer.unref();
        }
      }

      return nextRuntime;
    } catch (err) {
      await dbHandle.close().catch(() => {});
      throw err;
    }
  })();

  pendingInit = { cacheKey, promise: initPromise };
  try {
    return await initPromise;
  } finally {
    if (pendingInit?.promise === initPromise) {
      pendingInit = null;
    }
  }
}

export async function onRequest(context: EdgeOneNodeContext): Promise<Response> {
  try {
    const runtime = await getOrCreateRuntime(context);
    const executionCtx = context.waitUntil
      ? {
          waitUntil: context.waitUntil.bind(context),
          passThroughOnException: () => {},
          props: {},
        }
      : undefined;
    return await runtime.app.fetch(context.request, context.env, executionCtx);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'EdgeOne runtime initialization failed';
    console.error('[EdgeOne Adapter Error]', { message });
    return new Response(
      JSON.stringify({
        success: false,
        error: {
          code: 'INTERNAL_ERROR',
          message: '服务端初始化失败，请检查环境变量与数据库连接配置',
        },
      }),
      {
        status: 500,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        },
      }
    );
  }
}

export default {
  onRequest,
  fetch: (
    request: Request,
    env?: Record<string, unknown>,
    ctx?: { waitUntil?: (promise: Promise<unknown>) => void }
  ) =>
    onRequest({
      request,
      env,
      waitUntil: ctx?.waitUntil?.bind(ctx),
    }),
};
