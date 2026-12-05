/* ==========================================================================
   Route Context & Shared Helpers · 统一信封、Zod 解析、审计、词库缓存与 Realtime 广播
   ========================================================================== */

import type { Context } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { and, eq, inArray, lte } from 'drizzle-orm';
import type { z } from 'zod';
import { ERROR_CODES } from '../../shared/constants';
import type { AppEnv } from '../env';
import type { DbClient, DbExecutor } from '../db/client';
import { auditLogs, forbiddenWords, mediaAssets, sessions } from '../db/schema';
import type { KvStore } from '../services/cache-kv';
import type { ForbiddenWordRule, ModerationService } from '../services/moderation';
import { randomId } from '../services/password';
import type { StorageService } from '../services/storage-r2';
import type { AuthSession, AuthUser } from '../middleware/auth';

export type RealtimeBroadcastFn = (
  roomId: string,
  event: string,
  payload: Record<string, unknown>
) => Promise<void>;

export interface AppDeps {
  db: DbClient;
  kv: KvStore;
  storage: StorageService;
  env: AppEnv;
  moderation: ModerationService;
  now?: () => number;
  resolveSocketIp?: (req: Request) => string | undefined;
  realtimeBroadcast?: RealtimeBroadcastFn;
  fetchFn?: typeof fetch;
}

export interface AppVariables {
  clientIp: string;
  isSecure: boolean;
  user: AuthUser | null;
  session: AuthSession | null;
  sessionToken: string | null;
}

export type AppHonoEnv = {
  Variables: AppVariables;
};

export type AppContext = Context<AppHonoEnv>;

export function ok<T>(c: Context, data: T, status: ContentfulStatusCode = 200) {
  return c.json({ success: true as const, data }, status);
}

export function fail(
  c: Context,
  code: string,
  message: string,
  status: ContentfulStatusCode = 400,
  details?: unknown
) {
  return c.json(
    {
      success: false as const,
      error: details !== undefined ? { code, message, details } : { code, message },
    },
    status
  );
}

function sanitizeJsonObject(val: unknown, depth = 0): unknown {
  if (depth > 20) {
    throw new Error('JSON_DEPTH_EXCEEDED');
  }
  if (!val || typeof val !== 'object') return val;
  if (Array.isArray(val)) {
    return val.map((item) => sanitizeJsonObject(item, depth + 1));
  }
  const clean: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(val)) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    clean[k] = sanitizeJsonObject(v, depth + 1);
  }
  return clean;
}

export async function readSafeJsonBody(c: Context): Promise<Record<string, unknown> | null> {
  const text = await c.req.text();
  if (!text || !text.trim()) return {};
  try {
    const parsed = JSON.parse(text, (key, value) => {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') return undefined;
      return value;
    });
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return sanitizeJsonObject(parsed) as Record<string, unknown>;
  } catch {
    return null;
  }
}

export async function parseJsonBody<S extends z.ZodTypeAny>(
  c: Context,
  schema: S
): Promise<{ ok: true; data: z.output<S> } | { ok: false; response: Response }> {
  const raw = await readSafeJsonBody(c);
  if (raw === null) {
    return {
      ok: false,
      response: fail(c, ERROR_CODES.VALIDATION_ERROR, '请求体 JSON 格式非法', 400),
    };
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    return {
      ok: false,
      response: fail(
        c,
        ERROR_CODES.VALIDATION_ERROR,
        first?.message || '提交的数据格式不符合要求',
        400
      ),
    };
  }
  return { ok: true, data: parsed.data };
}

export function parseQuery<S extends z.ZodTypeAny>(
  c: Context,
  schema: S
): { ok: true; data: z.output<S> } | { ok: false; response: Response } {
  const raw = c.req.query();
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    return {
      ok: false,
      response: fail(
        c,
        ERROR_CODES.VALIDATION_ERROR,
        first?.message || '查询参数格式不符合要求',
        400
      ),
    };
  }
  return { ok: true, data: parsed.data };
}

export async function writeAudit(
  db: DbExecutor,
  actor: { id: string | null; name: string } | null,
  action: string,
  targetType: string,
  targetId: string | null,
  detail: Record<string, unknown> | string,
  now: Date = new Date()
): Promise<void> {
  await db.insert(auditLogs).values({
    id: randomId('log'),
    actorId: actor?.id ?? null,
    actorName: actor?.name || '系统',
    action,
    targetType,
    targetId: targetId ?? null,
    detail: typeof detail === 'string' ? { message: detail } : detail,
    createdAt: now,
  });
}

export async function writeAuditSafe(
  db: DbExecutor,
  actor: { id: string | null; name: string } | null,
  action: string,
  targetType: string,
  targetId: string | null,
  detail: Record<string, unknown> | string,
  now: Date = new Date()
): Promise<void> {
  try {
    await writeAudit(db, actor, action, targetType, targetId, detail, now);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[Audit Error]', { action, targetType, message: msg });
  }
}

export const FORBIDDEN_WORDS_CACHE_KEY = 'mod:forbidden_words:v1';

export async function loadEnabledForbiddenWords(
  db: DbExecutor,
  kv?: KvStore | null
): Promise<ForbiddenWordRule[]> {
  if (kv) {
    try {
      const cached = await kv.get(FORBIDDEN_WORDS_CACHE_KEY);
      if (cached) {
        const parsed = JSON.parse(cached) as ForbiddenWordRule[];
        if (Array.isArray(parsed)) return parsed;
      }
    } catch {
      /* ignore cache miss */
    }
  }

  const rows = await db
    .select({
      id: forbiddenWords.id,
      word: forbiddenWords.word,
      category: forbiddenWords.category,
      action: forbiddenWords.action,
      isEnabled: forbiddenWords.isEnabled,
    })
    .from(forbiddenWords)
    .where(eq(forbiddenWords.isEnabled, true));

  const rules: ForbiddenWordRule[] = rows.map((r) => ({
    id: r.id,
    word: r.word,
    category: r.category,
    action: r.action,
    isEnabled: r.isEnabled,
  }));

  if (kv) {
    try {
      await kv.put(FORBIDDEN_WORDS_CACHE_KEY, JSON.stringify(rules), { expirationTtl: 60 });
    } catch {
      /* ignore cache write failure */
    }
  }

  return rules;
}

export async function invalidateForbiddenWordsCache(kv?: KvStore | null): Promise<void> {
  if (!kv) return;
  try {
    await kv.delete(FORBIDDEN_WORDS_CACHE_KEY);
  } catch {
    /* ignore */
  }
}

export async function cleanupExpiredSessions(db: DbExecutor, now: Date = new Date()): Promise<void> {
  try {
    await db.delete(sessions).where(lte(sessions.expiresAt, now));
  } catch {
    /* best-effort cleanup */
  }
}

export function resolveAdminUrl(env: AppEnv, path = '/admin/review'): string | undefined {
  if (!env.SITE_ORIGIN) return undefined;
  return `${env.SITE_ORIGIN.replace(/\/+$/, '')}${path}`;
}

export function resolveOwnSiteHostname(env: AppEnv, requestUrl?: string): string | undefined {
  for (const candidate of [env.SITE_ORIGIN, requestUrl]) {
    if (!candidate) continue;
    try {
      return new URL(candidate).hostname.toLowerCase();
    } catch {
      /* ignore */
    }
  }
  return undefined;
}

/**
 * Supabase Realtime REST Broadcast（未配置时自动无害跳过，永不阻断聊天主流程）
 */
export async function broadcastChatEvent(
  deps: Pick<AppDeps, 'env' | 'realtimeBroadcast' | 'fetchFn'>,
  roomId: string,
  event: string,
  payload: Record<string, unknown>
): Promise<void> {
  if (deps.realtimeBroadcast) {
    try {
      await deps.realtimeBroadcast(roomId, event, payload);
    } catch {
      /* isolate broadcast errors */
    }
    return;
  }

  const supabaseUrl = deps.env.SUPABASE_URL.trim().replace(/\/+$/, '');
  const serviceKey = deps.env.SUPABASE_SERVICE_ROLE_KEY.trim();
  if (!supabaseUrl || !serviceKey) return;

  const fetchFn = deps.fetchFn ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3_000);
  try {
    await fetchFn(`${supabaseUrl}/realtime/v1/api/broadcast`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        apikey: serviceKey,
        Authorization: `Bearer ${serviceKey}`,
      },
      body: JSON.stringify({
        messages: [
          {
            topic: `chat:${roomId}`,
            event,
            payload,
          },
        ],
      }),
      signal: controller.signal,
    });
  } catch {
    /* broadcast failure never disrupts persisted chat message */
  } finally {
    clearTimeout(timer);
  }
}

export interface HydratedMediaItem {
  id: string;
  url: string | null;
  visibility: 'public' | 'private';
  status: string;
  mimeType: string;
}

export async function hydrateApprovedMediaMap(
  db: DbExecutor,
  storage: StorageService,
  mediaIds: readonly string[]
): Promise<Map<string, HydratedMediaItem>> {
  const unique = [...new Set(mediaIds.filter(Boolean))];
  const map = new Map<string, HydratedMediaItem>();
  if (unique.length === 0) return map;

  const rows = await db
    .select({
      id: mediaAssets.id,
      r2Key: mediaAssets.r2Key,
      visibility: mediaAssets.visibility,
      status: mediaAssets.status,
      mimeType: mediaAssets.mimeType,
    })
    .from(mediaAssets)
    .where(and(inArray(mediaAssets.id, unique), eq(mediaAssets.status, 'approved')));

  for (const r of rows) {
    const url = r.visibility === 'public' ? storage.getPublicUrl(r.r2Key) : null;
    map.set(r.id, {
      id: r.id,
      url,
      visibility: r.visibility,
      status: r.status,
      mimeType: r.mimeType,
    });
  }
  return map;
}
