/* ==========================================================================
   EdgeOne Pages Node Functions Adapter · `/api/*` 极薄入口
   桥接 EdgeOne Pages `onRequest(context)` -> Hono `app.fetch(request)`
   ========================================================================== */

import { parseEnv, type AppEnv, type RawEnvInput } from '../../server/env';
import { createApp, type AppType } from '../../server/app';
import { createPgDb, type PgDbHandle } from '../../server/db/client';
import type { EdgeOneKvBinding } from '../../server/services/cache-kv';

export interface EdgeOneNodeContext {
  request: Request;
  env?: Record<string, unknown>;
  params?: Record<string, string | string[]>;
  waitUntil?: (promise: Promise<unknown>) => void;
}

interface CachedRuntime {
  databaseUrl: string;
  dbHandle: PgDbHandle;
  app: AppType;
  env: AppEnv;
}

let cachedRuntime: CachedRuntime | null = null;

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

function getOrCreateRuntime(context: EdgeOneNodeContext): CachedRuntime {
  const rawEnv = extractRawEnv(context.env);
  const env = parseEnv(rawEnv);

  if (!env.DATABASE_URL) {
    throw new Error('DATABASE_URL 环境变量未配置，请在 EdgeOne Pages 控制台配置 Supabase PostgreSQL 连接串');
  }

  if (cachedRuntime && cachedRuntime.databaseUrl === env.DATABASE_URL) {
    return cachedRuntime;
  }

  if (cachedRuntime) {
    void cachedRuntime.dbHandle.close().catch(() => {});
  }

  const dbHandle = createPgDb(env.DATABASE_URL, {
    max: 5,
    prepare: false,
  });

  const kvBinding = resolveEdgeOneKvBinding(context.env);
  const app = createApp({
    db: dbHandle.db,
    kv: kvBinding,
    env,
  });

  cachedRuntime = {
    databaseUrl: env.DATABASE_URL,
    dbHandle,
    app,
    env,
  };
  return cachedRuntime;
}

export async function onRequest(context: EdgeOneNodeContext): Promise<Response> {
  try {
    const runtime = getOrCreateRuntime(context);
    return await runtime.app.fetch(context.request);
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
  fetch: (request: Request, env?: Record<string, unknown>) => onRequest({ request, env }),
};
