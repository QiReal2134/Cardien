/* ==========================================================================
   Route Context & Shared Helpers · 统一信封、Zod 解析、审计、词库缓存与 Realtime 广播
   ========================================================================== */

import type { Context } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { and, asc, eq, inArray, isNull, lte, ne, or, sql, type SQL } from 'drizzle-orm';
import type { z } from 'zod';
import { ERROR_CODES } from '../../shared/constants';
import type { AppEnv } from '../env';
import type { DbClient, DbExecutor } from '../db/client';
import { ilikeEscaped } from '../db/escape';
import { getSiteConfigRow } from '../db/queries/config';
import { auditLogs, blocks, forbiddenWords, mediaAssets, posts, sessions, users } from '../db/schema';
import type { KvStore } from '../services/cache-kv';
import type { DnsLookupFn } from '../services/extensions';
import type { ForbiddenWordRule, ModerationPipelineResult, ModerationService } from '../services/moderation';
import { randomId } from '../services/password';
import type { StorageService } from '../services/storage-r2';
import type { SmsSender } from '../services/sms';
import type { MailSender } from '../services/mailer';
import type { AuthSession, AuthUser } from '../middleware/auth';
import { isNotEffectivelyBannedOrNullSql, isNotEffectivelyBannedSql } from './ban-filter';

export type RealtimeBroadcastFn = (
  roomId: string,
  event: string,
  payload: Record<string, unknown>
) => Promise<void>;

export interface AppDeps {
  schedulerEnabled?: boolean;
  db: DbClient;
  kv: KvStore;
  storage: StorageService;
  smsSender: SmsSender;
  mailSender?: MailSender;
  env: AppEnv;
  moderation: ModerationService;
  now?: () => number;
  resolveSocketIp?: (req: Request) => string | undefined;
  realtimeBroadcast?: RealtimeBroadcastFn;
  fetchFn?: typeof fetch;
  dnsLookup?: DnsLookupFn;
  waitUntil?: (promise: Promise<unknown>) => void;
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

export function hasExecutionCtx(c: Context): boolean {
  try {
    const ctx = c.executionCtx;
    return Boolean(ctx && typeof ctx.waitUntil === 'function');
  } catch {
    return false;
  }
}

export function scheduleBackground(
  c: Context,
  deps: Pick<AppDeps, 'waitUntil'>,
  promise: Promise<unknown>
): void {
  const safePromise = promise.catch((err) => {
    console.error('[bg-task]', err);
  });
  try {
    const ctx = c.executionCtx;
    if (ctx && typeof ctx.waitUntil === 'function') {
      ctx.waitUntil(safePromise);
      return;
    }
  } catch {
    /* non-worker runtime (Vitest/Node) */
  }
  if (deps.waitUntil) {
    deps.waitUntil(safePromise);
    return;
  }
  void safePromise;
}

// With no background runner, the caller waits for delivery before returning.
export function notifyReview(
  c: AppContext,
  deps: AppDeps,
  result: ModerationPipelineResult | null,
  targetType: 'post' | 'comment' | 'direct_message',
  targetId?: string,
) {
  if (!result?.shouldAlertAdmin) return;
  const alert = deps.moderation.notifyHighRisk({
    result, targetType, ...(targetId === undefined ? {} : { targetId }),
    adminUrl: resolveAdminUrl(deps.env),
  });
  if (hasExecutionCtx(c) || deps.waitUntil) return scheduleBackground(c, deps, alert);
  return alert.catch((err) => console.error('[webhook]', err));
}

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
): Promise<string> {
  const id = randomId('log');
  await db.insert(auditLogs).values({
    id,
    actorId: actor?.id ?? null,
    actorName: actor?.name || '系统',
    action,
    targetType,
    targetId: targetId ?? null,
    detail: typeof detail === 'string' ? { message: detail } : detail,
    createdAt: now,
  });
  return id;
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

export const BLOCKS_SUMMARY_CACHE_KEY = 'blocks:summary:v1';
const BLOCKS_SUMMARY_CACHE_TTL_SEC = 30;

export interface CachedBlockSummary {
  id: string;
  slug: string;
  name: string;
  description: string;
  isAnonymous: boolean;
  isPrivate: boolean;
  sortOrder: number;
  postCount: number;
  createdAt: string;
}

/**
 * 批量聚合查询全部板块与公开帖计数（用单次 GROUP BY 替代每行相关子查询，并带 30s KV 缓存）。
 */
export async function loadBlocksWithPostCounts(
  db: DbExecutor,
  kv?: KvStore | null,
  now: Date = new Date()
): Promise<CachedBlockSummary[]> {
  if (kv) {
    try {
      const cached = await kv.get(BLOCKS_SUMMARY_CACHE_KEY);
      if (cached) {
        const parsed = JSON.parse(cached) as CachedBlockSummary[];
        if (Array.isArray(parsed)) return parsed;
      }
    } catch {
      /* ignore cache miss */
    }
  }

  const [blockRows, countRows] = await Promise.all([
    db
      .select({
        id: blocks.id,
        slug: blocks.slug,
        name: blocks.name,
        description: blocks.description,
        isAnonymous: blocks.isAnonymous,
        isPrivate: blocks.isPrivate,
        sortOrder: blocks.sortOrder,
        createdAt: blocks.createdAt,
      })
      .from(blocks)
      .orderBy(asc(blocks.sortOrder), asc(blocks.createdAt)),
    db
      .select({
        blockId: posts.blockId,
        cnt: sql<number>`COUNT(*)::int`,
      })
      .from(posts)
      .leftJoin(users, eq(users.id, posts.authorId))
      .where(
        and(
          isNull(posts.parentId),
          eq(posts.isDeleted, false),
          eq(posts.isArchived, false),
          eq(posts.status, 'published'),
          eq(posts.visibility, 'public'),
          isNotEffectivelyBannedOrNullSql(now)
        )
      )
      .groupBy(posts.blockId),
  ]);

  const countByBlock = new Map<string, number>();
  for (const r of countRows) {
    if (r.blockId) countByBlock.set(r.blockId, Number(r.cnt ?? 0));
  }

  const summary: CachedBlockSummary[] = blockRows.map((b) => ({
    id: b.id,
    slug: b.slug,
    name: b.name,
    description: b.description,
    isAnonymous: b.isAnonymous,
    isPrivate: b.isPrivate,
    sortOrder: b.sortOrder,
    postCount: countByBlock.get(b.id) ?? 0,
    createdAt: b.createdAt instanceof Date ? b.createdAt.toISOString() : String(b.createdAt),
  }));

  if (kv) {
    try {
      await kv.put(BLOCKS_SUMMARY_CACHE_KEY, JSON.stringify(summary), {
        expirationTtl: BLOCKS_SUMMARY_CACHE_TTL_SEC,
      });
    } catch {
      /* ignore cache write failure */
    }
  }

  return summary;
}

export async function invalidateBlocksCache(kv?: KvStore | null): Promise<void> {
  if (!kv) return;
  try {
    await kv.delete(BLOCKS_SUMMARY_CACHE_KEY);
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

/**
 * 评论可见根评约束：一级评论直接通过；子回复必须挂在未删、未归档、已发布且作者未被有效封禁的一级评论之下。
 */
export function hasLiveRootCommentSql(parentId: string | typeof posts.parentId, now: Date = new Date()): SQL {
  const nowIso = now.toISOString();
  return or(
    isNull(posts.replyToId),
    sql`EXISTS (
      SELECT 1 FROM posts rc
      INNER JOIN users rcu ON rcu.id = rc.author_id
      WHERE rc.id = COALESCE(${posts.rootCommentId}, ${posts.replyToId})
        AND rc.parent_id = ${parentId}
        AND rc.reply_to_id IS NULL
        AND rc.is_deleted = FALSE
        AND rc.is_archived = FALSE
        AND rc.status = 'published'
        AND (rcu.is_banned = FALSE OR (rcu.banned_until IS NOT NULL AND rcu.banned_until <= ${nowIso}::timestamptz))
    )`
  )!;
}

export async function recountParentComments(
  db: DbExecutor,
  parentId: string | null,
  now: Date = new Date()
): Promise<void> {
  if (!parentId) return;
  /* 先锁定父帖行，防止与并发评论插入（comment_count + 1）产生计数覆盖漂移 */
  await db
    .select({ id: posts.id })
    .from(posts)
    .where(eq(posts.id, parentId))
    .for('update')
    .limit(1);

  const rows = await db
    .select({ cnt: sql<number>`COUNT(*)::int` })
    .from(posts)
    .innerJoin(users, eq(users.id, posts.authorId))
    .where(
      and(
        eq(posts.parentId, parentId),
        eq(posts.status, 'published'),
        eq(posts.isDeleted, false),
        eq(posts.isArchived, false),
        isNotEffectivelyBannedSql(now),
        hasLiveRootCommentSql(parentId, now)
      )
    );
  await db
    .update(posts)
    .set({ commentCount: Number(rows[0]?.cnt ?? 0) })
    .where(eq(posts.id, parentId));
}

/**
 * 删帖后回收孤儿已过审媒体：仅当该媒体未被任何其他未删主帖、用户头像或站点配置（海报/鸣谢）引用时，
 * 才删除 media_assets 行与底层对象，绝不破坏跨帖去重共享媒体或黑名单记录。
 */
export async function reclaimOrphanPostMedia(
  db: DbClient,
  storage: StorageService,
  deletedPostId: string,
  mediaIds: readonly string[]
): Promise<string[]> {
  const uniqueIds = [...new Set(mediaIds.filter((id): id is string => typeof id === 'string' && id.length > 0))].sort();
  if (uniqueIds.length === 0) return [];

  const reclaimedKeys: string[] = [];
  const reclaimedIds: string[] = [];

  await db.transaction(async (tx) => {
    for (const mid of uniqueIds) {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`media-vis:${mid}`}))`);
    }

    const assets = await tx
      .select({
        id: mediaAssets.id,
        r2Key: mediaAssets.r2Key,
        status: mediaAssets.status,
      })
      .from(mediaAssets)
      .where(and(inArray(mediaAssets.id, uniqueIds), eq(mediaAssets.status, 'approved')));

    if (assets.length === 0) return;

    const { config } = await getSiteConfigRow(tx);
    const configUrls = [
      ...(Array.isArray(config.posterSlides) ? config.posterSlides.map((s) => String(s?.url || '').trim()) : []),
      ...(Array.isArray(config.credits) ? config.credits.map((c) => String(c?.avatarUrl || '').trim()) : []),
    ].filter(Boolean);

    for (const asset of assets) {
      const otherPostRefs = await tx
        .select({ id: posts.id })
        .from(posts)
        .where(
          and(
            ne(posts.id, deletedPostId),
            isNull(posts.parentId),
            eq(posts.isDeleted, false),
            sql`${posts.mediaIds} @> CAST(${JSON.stringify([asset.id])} AS JSONB)`
          )
        )
        .limit(1);
      if (otherPostRefs.length > 0) continue;

      const publicUrl = storage.getPublicUrl(asset.r2Key);
      const encodedKey = asset.r2Key.split('/').map(encodeURIComponent).join('/');
      if (
        configUrls.some(
          (u) => (publicUrl && u === publicUrl) || u.includes(asset.r2Key) || u.includes(encodedKey)
        )
      ) {
        continue;
      }

      const avatarConds: SQL[] = [ilikeEscaped(users.avatarUrl, asset.r2Key)];
      if (encodedKey !== asset.r2Key) avatarConds.push(ilikeEscaped(users.avatarUrl, encodedKey));
      if (publicUrl) avatarConds.push(eq(users.avatarUrl, publicUrl));
      const avatarRefs = await tx
        .select({ id: users.id })
        .from(users)
        .where(or(...avatarConds)!)
        .limit(1);
      if (avatarRefs.length > 0) continue;

      const deleted = await tx
        .delete(mediaAssets)
        .where(and(eq(mediaAssets.id, asset.id), eq(mediaAssets.status, 'approved')))
        .returning({ id: mediaAssets.id });
      if (deleted.length > 0) {
        reclaimedIds.push(asset.id);
        reclaimedKeys.push(asset.r2Key);
      }
    }
  });

  for (const key of reclaimedKeys) {
    await storage.deleteObject(key).catch((err) => {
      console.warn('[media] orphan deleteObject failed', {
        key,
        error: err instanceof Error ? err.message : String(err),
      });
    });
  }

  return reclaimedIds;
}

export interface HydratedMediaItem {
  id: string;
  url: string | null;
  visibility: 'public' | 'private';
  status: string;
  mimeType: string;
  mediaKind?: 'image' | 'audio' | 'video' | 'file';
  originalName?: string | null;
  sizeBytes?: number;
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
      mediaKind: mediaAssets.mediaKind,
      originalName: mediaAssets.originalName,
      sizeBytes: mediaAssets.sizeBytes,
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
      mediaKind: r.mediaKind,
      originalName: r.originalName ?? null,
      sizeBytes: Number(r.sizeBytes ?? 0),
    });
  }
  return map;
}
