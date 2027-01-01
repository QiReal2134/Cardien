/* ==========================================================================
   Upload Routes · R2 预签名直传（配额 + SHA-256 去重）、Magic Bytes/IMS 审核与私密图鉴权
   ========================================================================== */

import { Hono, type Context } from 'hono';
import { and, eq, gte, inArray, isNull, lt, ne, not, or, sql } from 'drizzle-orm';
import {
  ALLOWED_AUDIO_MIME_TYPES,
  ALLOWED_IMAGE_MIME_TYPES,
  ALLOWED_VIDEO_MIME_TYPES,
  ATTACHMENT_UPLOAD_TIMEOUT_MS,
  ATTACHMENT_VERIFY_TIMEOUT_MS,
  ERROR_CODES,
  MAX_IMAGE_SIZE_BYTES,
  MAX_UPLOADS_PER_DAY,
  MULTIPART_PART_SIZE_BYTES,
  MULTIPART_UPLOAD_THRESHOLD_BYTES,
  PRESIGN_MULTIPART_PART_EXPIRES_SEC,
  PRESIGN_READ_EXPIRES_SEC,
  PRESIGN_UPLOAD_EXPIRES_SEC,
  UPLOAD_MIME_TO_EXT,
} from '../../shared/constants';
import { PERM, canAdminCap, canManageAllBlocks, hasPerm } from '../../shared/permissions';
import {
  MIN_IMAGE_SIZE_BYTES,
  createUploadPresignSchema,
  privateMediaParamSchema,
  uploadCompleteSchema,
  uploadMultipartAbortSchema,
  uploadMultipartPartUrlsSchema,
} from '../../shared/schemas/upload';
import { formatUploadSizeError, getAttachmentSizeLimit } from '../../shared/levels';
import { canUserSeePost, canUserViewPrivateBlock } from '../db/queries/pinned';
import { blocks, mediaAssets, moderationLogs, posts, users, type MediaKind } from '../db/schema';
import { checkRouteRateLimit } from '../middleware/rate-limit';
import { randomId, sha256Hex } from '../services/password';
import { inspectUploadContent } from '../services/upload-content';
import { LocalDiskStorageService } from '../services/storage-local';
import {
  MAGIC_BYTES_INSPECT_BYTES,
  buildAttachmentContentDisposition,
  buildQuarantineKey,
  detectUploadMagicBytes,
  isInlineMediaMime,
  isInvalidPartError,
  isMultipartNotFoundError,
  isObjectNotFoundError,
  isPreconditionFailedError,
  type MultipartUploadPart,
  type PromoteResult,
} from '../services/storage-r2';
import { isNotEffectivelyBannedSql } from './ban-filter';
import {
  fail,
  loadEnabledForbiddenWords,
  ok,
  parseJsonBody,
  scheduleBackground,
  type AppDeps,
  type AppHonoEnv,
} from './context';

function detectMediaKind(mime: string): MediaKind {
  if ((ALLOWED_IMAGE_MIME_TYPES as readonly string[]).includes(mime)) return 'image';
  if ((ALLOWED_AUDIO_MIME_TYPES as readonly string[]).includes(mime)) return 'audio';
  if ((ALLOWED_VIDEO_MIME_TYPES as readonly string[]).includes(mime)) return 'video';
  return 'file';
}

const SHANGHAI_OFFSET_MS = 8 * 3600_000;
const DAILY_QUOTA_MESSAGE = `今日上传已达 ${MAX_UPLOADS_PER_DAY} 次，请明天再试`;
const STORAGE_QUOTA_MESSAGE = '全站存储配额已满，请联系管理员清理';
const IMAGE_QUARANTINE_MS = Math.max(300_000, PRESIGN_UPLOAD_EXPIRES_SEC * 5 * 1000);
const ATTACHMENT_QUARANTINE_MS = PRESIGN_UPLOAD_EXPIRES_SEC * 1000
  + ATTACHMENT_UPLOAD_TIMEOUT_MS + ATTACHMENT_VERIFY_TIMEOUT_MS;
const IMS_BASE64_THRESHOLD_BYTES = 3 * 1024 * 1024;
const VERIFIED_BLOCKLIST_PROVIDERS = ['tencent-ims', 'aliyun-green', 'human', 'sha256_blocklist'] as const;

function olderThan(nowMs: number, field: typeof mediaAssets.createdAt | typeof mediaAssets.updatedAt,
  imageMs: number, attachmentMs: number) {
  return or(
    and(eq(mediaAssets.mediaKind, 'image'), lt(field, new Date(nowMs - imageMs))),
    and(ne(mediaAssets.mediaKind, 'image'), lt(field, new Date(nowMs - attachmentMs))),
  );
}

function processingAvailable(nowMs: number) {
  return or(
    isNull(mediaAssets.modProvider),
    ne(mediaAssets.modProvider, 'processing'),
    olderThan(nowMs, mediaAssets.updatedAt, 120_000, ATTACHMENT_VERIFY_TIMEOUT_MS + 60_000),
  );
}

const EXT_TO_UPLOAD_MIME: Record<string, string> = Object.fromEntries(
  Object.entries(UPLOAD_MIME_TO_EXT).map(([mime, ext]) => [ext.toLowerCase(), mime]),
);
EXT_TO_UPLOAD_MIME['jpeg'] = 'image/jpeg';

function inferMimeFromKey(key: string): string | undefined {
  const dot = key.lastIndexOf('.');
  if (dot === -1) return undefined;
  return EXT_TO_UPLOAD_MIME[key.slice(dot + 1).toLowerCase()];
}

class UploadQuotaError extends Error {
  constructor(message: string) { super(message); this.name = 'UploadQuotaError'; }
}

interface MultipartModDetailState {
  uploadId: string;
  partSize: number;
  partCount: number;
}

function extractMultipartState(modDetail: unknown): MultipartModDetailState | null {
  if (!modDetail || typeof modDetail !== 'object') return null;
  const mp = (modDetail as Record<string, unknown>).multipart;
  if (!mp || typeof mp !== 'object') return null;
  const { uploadId, partSize, partCount } = mp as Record<string, unknown>;
  if (
    typeof uploadId !== 'string' ||
    !uploadId.trim() ||
    typeof partSize !== 'number' ||
    !Number.isSafeInteger(partSize) ||
    partSize < 1 ||
    typeof partCount !== 'number' ||
    !Number.isSafeInteger(partCount) ||
    partCount < 1
  ) {
    return null;
  }
  return { uploadId: uploadId.trim(), partSize, partCount };
}

function withoutMultipartState(modDetail: unknown): Record<string, unknown> | null {
  if (!modDetail || typeof modDetail !== 'object') return null;
  const rest = { ...(modDetail as Record<string, unknown>) };
  delete rest.multipart;
  return Object.keys(rest).length > 0 ? rest : null;
}

function getMultipartPartLength(
  totalBytes: number,
  partSize: number,
  partCount: number,
  partNumber: number,
): number {
  return partNumber === partCount ? totalBytes - (partCount - 1) * partSize : partSize;
}

function validateCompleteParts(
  parts: MultipartUploadPart[] | undefined,
  expectedCount: number,
): MultipartUploadPart[] | null {
  if (!parts || parts.length !== expectedCount) return null;
  const seen = new Set<number>();
  const normalized: MultipartUploadPart[] = [];
  for (const p of parts) {
    if (!Number.isSafeInteger(p.partNumber) || p.partNumber < 1 || p.partNumber > expectedCount) {
      return null;
    }
    if (seen.has(p.partNumber)) return null;
    const etag = p.etag.trim();
    if (!etag) return null;
    seen.add(p.partNumber);
    normalized.push({ partNumber: p.partNumber, etag });
  }
  if (seen.size !== expectedCount) return null;
  normalized.sort((a, b) => a.partNumber - b.partNumber);
  return normalized;
}

function getShanghaiTodayStart(nowMs: number): Date {
  const startMs =
    Math.floor((nowMs + SHANGHAI_OFFSET_MS) / 86400_000) * 86400_000 - SHANGHAI_OFFSET_MS;
  return new Date(startMs);
}

type ParsedByteRange =
  | { kind: 'none' }
  | { kind: 'unsatisfiable' }
  | { kind: 'range'; start: number; end: number };

function parseByteRange(rangeHeader: string | undefined, totalSize: number): ParsedByteRange {
  if (!rangeHeader || !rangeHeader.trim()) return { kind: 'none' };
  const raw = rangeHeader.trim();
  if (!raw.toLowerCase().startsWith('bytes=')) return { kind: 'unsatisfiable' };
  const spec = raw.slice(6).trim();
  if (!spec) return { kind: 'unsatisfiable' };
  // Multi-range requests fall back to full 200 per RFC 9110 §14.2.
  if (spec.includes(',')) return { kind: 'none' };
  if (totalSize <= 0) return { kind: 'unsatisfiable' };

  const match = /^(\d*)-(\d*)$/.exec(spec);
  if (!match) return { kind: 'unsatisfiable' };
  const [, startStr, endStr] = match;
  if (!startStr && !endStr) return { kind: 'unsatisfiable' };

  if (!startStr) {
    const suffixLen = Number(endStr);
    if (!Number.isSafeInteger(suffixLen) || suffixLen <= 0) return { kind: 'unsatisfiable' };
    const start = Math.max(0, totalSize - suffixLen);
    return { kind: 'range', start, end: totalSize - 1 };
  }

  const start = Number(startStr);
  if (!Number.isSafeInteger(start) || start < 0 || start >= totalSize) {
    return { kind: 'unsatisfiable' };
  }
  if (!endStr) {
    return { kind: 'range', start, end: totalSize - 1 };
  }
  const end = Number(endStr);
  if (!Number.isSafeInteger(end) || end < start) {
    return { kind: 'unsatisfiable' };
  }
  return { kind: 'range', start, end: Math.min(end, totalSize - 1) };
}

async function serveLocalObject(c: Context, storage: LocalDiskStorageService, key: string, isPublic: boolean) {
  const st = await storage.statObject(key);
  if (!st) return fail(c, ERROR_CODES.NOT_FOUND, '文件不存在', 404);

  const magic = await storage.inspectObjectMagicBytes(key, inferMimeFromKey(key));
  if (magic.failureKind === 'storage') return fail(c, ERROR_CODES.NOT_FOUND, '文件不存在', 404);

  const contentType = magic.detectedMime || 'application/octet-stream';
  const baseHeaders: Record<string, string> = {
    'Content-Type': contentType,
    'Cache-Control': isPublic ? 'public, max-age=31536000, immutable' : 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
    'Accept-Ranges': 'bytes',
  };
  if (!isInlineMediaMime(contentType)) {
    const slash = key.lastIndexOf('/');
    const baseName = slash >= 0 ? key.slice(slash + 1) : key;
    baseHeaders['Content-Disposition'] = buildAttachmentContentDisposition(baseName);
  }

  const parsedRange = parseByteRange(c.req.header('range'), st.sizeBytes);
  if (parsedRange.kind === 'unsatisfiable') {
    return c.body(null, 416, {
      ...baseHeaders,
      'Content-Range': `bytes */${st.sizeBytes}`,
    });
  }

  if (parsedRange.kind === 'range') {
    const { start, end } = parsedRange;
    const partialHeaders = {
      ...baseHeaders,
      'Content-Range': `bytes ${start}-${end}/${st.sizeBytes}`,
      'Content-Length': String(end - start + 1),
    };
    if (c.req.method === 'HEAD') return c.body(null, 206, partialHeaders);
    const stream = await storage.openObjectStream(key, { start, end });
    if (!stream) return fail(c, ERROR_CODES.NOT_FOUND, '文件不存在', 404);
    return c.body(stream, 206, partialHeaders);
  }

  const fullHeaders = {
    ...baseHeaders,
    'Content-Length': String(st.sizeBytes),
  };
  if (c.req.method === 'HEAD') return c.body(null, 200, fullHeaders);
  const stream = await storage.openObjectStream(key);
  if (!stream) return fail(c, ERROR_CODES.NOT_FOUND, '文件不存在', 404);
  return c.body(stream, 200, fullHeaders);
}

export function createUploadRoutes(deps: AppDeps) {
  const { db, kv, storage, env, moderation } = deps;

  return new Hono<AppHonoEnv>()
    .post('/presign', async (c) => {
      const user = c.get('user');
      if (!user) return fail(c, ERROR_CODES.UNAUTHORIZED, '请先登录后再上传', 401);
      if (!hasPerm(user.permissions, PERM.CREATE_POST)) {
        return fail(c, ERROR_CODES.FORBIDDEN, '当前账号暂无上传权限', 403);
      }

      const nowMs = deps.now ? deps.now() : Date.now();
      const rl = await checkRouteRateLimit(kv, 'upload_presign', user.id, 20, 60_000, nowMs);
      if (!rl.allowed) {
        c.header('Retry-After', String(rl.retryAfterSec));
        return fail(c, ERROR_CODES.RATE_LIMITED, '上传请求过于频繁，请稍后再试', 429);
      }

      const parsed = await parseJsonBody(c, createUploadPresignSchema(getAttachmentSizeLimit(user)));
      if (!parsed.ok) return parsed.response;
      const { sha256, mimeType, sizeBytes, visibility, purpose, filename } = parsed.data;
      const mediaKind = detectMediaKind(mimeType);
      const cleanOrigName = filename ? filename.replace(/[\r\n\x00-\x1f]/g, '').slice(0, 255) : null;

      if (purpose === 'poster') {
        if (!canAdminCap(user.permissions, 'manageConfig', user.role)) {
          return fail(c, ERROR_CODES.FORBIDDEN, '仅站长可上传站点海报图片', 403);
        }
        if (visibility !== 'public') {
          return fail(c, ERROR_CODES.VALIDATION_ERROR, '站点海报仅支持公开可见范围', 400);
        }
      }

      /* 1. 清理过期未完成 quarantine 记录（防预签名永久占用配额）并检查全站/个人配额 */
      const todayStart = getShanghaiTodayStart(nowMs);
      // 未完成的附件在传输和校验期间都要保留空间。清理、预检和事务内复查共用同一条件。
      const expired = and(
        olderThan(nowMs, mediaAssets.createdAt, IMAGE_QUARANTINE_MS, ATTACHMENT_QUARANTINE_MS),
        processingAvailable(nowMs),
      )!;
      const countsTowardQuota = or(
        inArray(mediaAssets.status, ['approved', 'review']),
        and(eq(mediaAssets.status, 'quarantine'), not(expired)),
      );

      try {
        const expiredRows = await db
          .select({ id: mediaAssets.id, r2Key: mediaAssets.r2Key, modDetail: mediaAssets.modDetail })
          .from(mediaAssets)
          .where(and(eq(mediaAssets.status, 'quarantine'), expired))
          .limit(20);
        if (expiredRows.length > 0) {
          const deleteResults = await Promise.allSettled(
            expiredRows.map(async (r) => {
              const mp = extractMultipartState(r.modDetail);
              if (mp && storage.abortMultipartUpload) {
                await storage.abortMultipartUpload(r.r2Key, mp.uploadId);
              }
              await storage.deleteObject(r.r2Key);
            })
          );
          const deletedIds = expiredRows
            .filter((_, idx) => deleteResults[idx]?.status === 'fulfilled')
            .map((r) => r.id);
          if (deletedIds.length > 0) {
            await db
              .delete(mediaAssets)
              .where(
                and(
                  inArray(mediaAssets.id, deletedIds),
                  eq(mediaAssets.status, 'quarantine'),
                  expired
                )
              );
          }
        }
        if (storage instanceof LocalDiskStorageService) {
          await storage.cleanupOrphanTempFiles(IMAGE_QUARANTINE_MS).catch(() => {});
          await storage.cleanupOrphanMultipartDirs(ATTACHMENT_QUARANTINE_MS).catch(() => {});
        }
      } catch {
        /* 尽力清理过期隔离记录，不阻断正常上传 */
      }

      const [userDailyRows, totalBytesRows, blockedMatch] = await Promise.all([
        db
          .select({ cnt: sql<number>`COUNT(*)::int` })
          .from(mediaAssets)
          .where(and(eq(mediaAssets.uploaderId, user.id), gte(mediaAssets.createdAt, todayStart))),
        db
          .select({ total: sql<number>`COALESCE(SUM(${mediaAssets.sizeBytes}), 0)::bigint` })
          .from(mediaAssets)
          .where(countsTowardQuota),
        db
          .select({ id: mediaAssets.id })
          .from(mediaAssets)
          .where(
            and(
              eq(mediaAssets.sha256, sha256),
              eq(mediaAssets.status, 'blocked'),
              inArray(mediaAssets.modProvider, [...VERIFIED_BLOCKLIST_PROVIDERS])
            )
          )
          .limit(1),
      ]);

      if (blockedMatch.length > 0) {
        return fail(c, ERROR_CODES.CONTENT_BLOCKED, '该文件未通过内容安全审核，暂无法上传', 400);
      }

      if (Number(userDailyRows[0]?.cnt ?? 0) >= MAX_UPLOADS_PER_DAY) {
        return fail(c, ERROR_CODES.QUOTA_EXCEEDED, DAILY_QUOTA_MESSAGE, 429);
      }

      const currentTotalBytes = Number(totalBytesRows[0]?.total ?? 0);
      if (env.MEDIA_MAX_TOTAL_BYTES > 0 && currentTotalBytes + sizeBytes > env.MEDIA_MAX_TOTAL_BYTES) {
        return fail(c, ERROR_CODES.QUOTA_EXCEEDED, STORAGE_QUOTA_MESSAGE, 429);
      }

      /* 2. SHA-256 审核去重：仅复用本人已通过资源，防止跨用户探测与跨用户 mediaId 引用冲突 */
      const dedupConds = [
        eq(mediaAssets.sha256, sha256),
        eq(mediaAssets.sizeBytes, sizeBytes),
        eq(mediaAssets.mediaKind, mediaKind),
        eq(mediaAssets.status, 'approved'),
        eq(mediaAssets.visibility, visibility),
        eq(mediaAssets.uploaderId, user.id),
      ];

      const dedupRows = await db
        .select({
          id: mediaAssets.id,
          r2Key: mediaAssets.r2Key,
          visibility: mediaAssets.visibility,
          status: mediaAssets.status,
        })
        .from(mediaAssets)
        .where(and(...dedupConds))
        .limit(1);

      const dedupHit = dedupRows[0];
      if (dedupHit) {
        const publicUrl =
          dedupHit.visibility === 'public' ? storage.getPublicUrl(dedupHit.r2Key) : null;
        return ok(c, {
          deduplicated: true,
          mediaId: dedupHit.id,
          status: dedupHit.status,
          url: publicUrl,
          r2Key: dedupHit.r2Key,
        });
      }

      /* 3. 配额校验 + 签发 quarantine/ 60s 预签名直传 URL
         签发必须在配额锁【之内】：早前版本先签发 URL 再进事务校验配额，
         配额冲突时虽然删了 key，但已下发给客户端的 URL 在 60 秒内仍可上传，
         产生无 media_assets 记录的孤儿对象。
         `createPresignedUploadUrl` 是本地签名（getSignedUrl 无网络往返），
         放进事务不会拉长锁持有时间。 */
      const now = new Date(nowMs);
      const mediaId = randomId('med');
      const ext = UPLOAD_MIME_TO_EXT[mimeType] ?? 'bin';
      const quarantineKey = buildQuarantineKey(ext, now, mediaId);
      const supportsMultipart = Boolean(
        storage.createMultipartUpload &&
        storage.createPresignedUploadPartUrl &&
        storage.completeMultipartUpload
      );
      const useMultipart =
        parsed.data.allowMultipart === true &&
        mediaKind !== 'image' &&
        sizeBytes > MULTIPART_UPLOAD_THRESHOLD_BYTES &&
        supportsMultipart;

      if (useMultipart) {
        try {
          await db.transaction(async (tx) => {
            const hasTotalQuota = env.MEDIA_MAX_TOTAL_BYTES > 0;
            if (hasTotalQuota) {
              await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`upload-global`}))`);
            }
            await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`upload-user:${user.id}`}))`);
            const [daily, total] = await Promise.all([
              tx.select({ cnt: sql<number>`COUNT(*)::int` }).from(mediaAssets)
                .where(and(eq(mediaAssets.uploaderId, user.id), gte(mediaAssets.createdAt, todayStart))),
              hasTotalQuota
                ? tx.select({ bytes: sql<number>`COALESCE(SUM(${mediaAssets.sizeBytes}), 0)::bigint` })
                    .from(mediaAssets)
                    .where(countsTowardQuota)
                : Promise.resolve([{ bytes: 0 }]),
            ]);
            if (Number(daily[0]?.cnt ?? 0) >= MAX_UPLOADS_PER_DAY) {
              throw new UploadQuotaError(DAILY_QUOTA_MESSAGE);
            }
            if (hasTotalQuota && Number(total[0]?.bytes ?? 0) + sizeBytes > env.MEDIA_MAX_TOTAL_BYTES) {
              throw new UploadQuotaError(STORAGE_QUOTA_MESSAGE);
            }
            await tx.insert(mediaAssets).values({
              id: mediaId,
              uploaderId: user.id,
              r2Key: quarantineKey,
              sha256,
              mimeType,
              mediaKind,
              originalName: cleanOrigName,
              sizeBytes,
              visibility,
              status: 'quarantine',
              modProvider: null,
              modDetail: purpose === 'poster' ? { purpose: 'poster' } : null,
              createdAt: now,
              updatedAt: now,
            });
          });
        } catch (err) {
          if (err instanceof UploadQuotaError) {
            return fail(c, ERROR_CODES.QUOTA_EXCEEDED, err.message, 429);
          }
          throw err;
        }

        const partSize = MULTIPART_PART_SIZE_BYTES;
        const partCount = Math.ceil(sizeBytes / partSize);
        let createdUploadId: string | undefined;
        let createdKey = quarantineKey;
        try {
          const created = await storage.createMultipartUpload!({
            key: quarantineKey,
            contentType: mimeType,
            contentLength: sizeBytes,
          });
          createdUploadId = created.uploadId;
          createdKey = created.key;
          await db
            .update(mediaAssets)
            .set({
              r2Key: created.key,
              modDetail: {
                ...(purpose === 'poster' ? { purpose: 'poster' } : {}),
                multipart: {
                  uploadId: created.uploadId,
                  partSize,
                  partCount,
                },
              },
              updatedAt: now,
            })
            .where(eq(mediaAssets.id, mediaId));
        } catch (err) {
          if (createdUploadId && storage.abortMultipartUpload) {
            await storage.abortMultipartUpload(createdKey, createdUploadId).catch(() => {});
          }
          await db.delete(mediaAssets).where(eq(mediaAssets.id, mediaId)).catch(() => {});
          throw err;
        }

        return ok(c, {
          deduplicated: false,
          mediaId,
          status: 'quarantine',
          url: null,
          r2Key: createdKey,
          multipart: {
            partSize,
            partCount,
          },
        });
      }

      let presign: Awaited<ReturnType<typeof storage.createPresignedUploadUrl>>;
      try {
        presign = await db.transaction(async (tx) => {
        // 配额检查与插入必须在同一把跨实例锁内，Serverless 并发请求也不能超额。
        const hasTotalQuota = env.MEDIA_MAX_TOTAL_BYTES > 0;
        if (hasTotalQuota) {
          await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`upload-global`}))`);
        }
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`upload-user:${user.id}`}))`);
        const [daily, total] = await Promise.all([
          tx.select({ cnt: sql<number>`COUNT(*)::int` }).from(mediaAssets)
            .where(and(eq(mediaAssets.uploaderId, user.id), gte(mediaAssets.createdAt, todayStart))),
          hasTotalQuota
            ? tx.select({ bytes: sql<number>`COALESCE(SUM(${mediaAssets.sizeBytes}), 0)::bigint` })
                .from(mediaAssets)
                .where(countsTowardQuota)
            : Promise.resolve([{ bytes: 0 }]),
        ]);
        if (Number(daily[0]?.cnt ?? 0) >= MAX_UPLOADS_PER_DAY) {
          throw new UploadQuotaError(DAILY_QUOTA_MESSAGE);
        }
        if (hasTotalQuota && Number(total[0]?.bytes ?? 0) + sizeBytes > env.MEDIA_MAX_TOTAL_BYTES) {
          throw new UploadQuotaError(STORAGE_QUOTA_MESSAGE);
        }
        /* 配额已确认，签发 URL；此时任何失败都不会留下可上传的孤儿 URL */
        const signed = await storage.createPresignedUploadUrl({
          key: quarantineKey,
          contentType: mimeType,
          contentLength: sizeBytes,
          expiresInSec: PRESIGN_UPLOAD_EXPIRES_SEC,
        });
        await tx.insert(mediaAssets).values({
          id: mediaId,
          uploaderId: user.id,
          r2Key: signed.key,
          sha256,
          mimeType,
          mediaKind,
          originalName: cleanOrigName,
          sizeBytes,
          visibility,
          status: 'quarantine',
          modProvider: null,
          modDetail: purpose === 'poster' ? { purpose: 'poster' } : null,
          createdAt: now,
          updatedAt: now,
        });
        return signed;
        });
      } catch (err) {
        if (err instanceof UploadQuotaError) {
          return fail(c, ERROR_CODES.QUOTA_EXCEEDED, err.message, 429);
        }
        throw err;
      }

      return ok(c, {
        deduplicated: false,
        mediaId,
        status: 'quarantine',
        url: null,
        uploadUrl: presign.uploadUrl,
        r2Key: presign.key,
        expiresIn: presign.expiresInSec,
        requiredHeaders: presign.headers,
      });
    })

    /* 分片直传按需批量签发分片预签名 URL（不向客户端暴露底层 uploadId，严格锁定每片字节长度） */
    .post('/multipart/part-url', async (c) => {
      const user = c.get('user');
      if (!user) return fail(c, ERROR_CODES.UNAUTHORIZED, '请先登录', 401);
      if (!hasPerm(user.permissions, PERM.CREATE_POST)) {
        return fail(c, ERROR_CODES.FORBIDDEN, '当前账号暂无上传权限', 403);
      }
      if (!storage.createPresignedUploadPartUrl) {
        return fail(c, ERROR_CODES.NOT_FOUND, '当前存储后端不支持分片上传', 404);
      }

      const nowMs = deps.now ? deps.now() : Date.now();
      const rl = await checkRouteRateLimit(kv, 'upload_multipart_part', user.id, 120, 60_000, nowMs);
      if (!rl.allowed) {
        c.header('Retry-After', String(rl.retryAfterSec));
        return fail(c, ERROR_CODES.RATE_LIMITED, '分片签名请求过于频繁，请稍后再试', 429);
      }

      const parsed = await parseJsonBody(c, uploadMultipartPartUrlsSchema);
      if (!parsed.ok) return parsed.response;
      const { mediaId, partNumbers } = parsed.data;

      const [asset] = await db
        .select({
          id: mediaAssets.id,
          uploaderId: mediaAssets.uploaderId,
          r2Key: mediaAssets.r2Key,
          mediaKind: mediaAssets.mediaKind,
          sizeBytes: mediaAssets.sizeBytes,
          status: mediaAssets.status,
          modProvider: mediaAssets.modProvider,
          modDetail: mediaAssets.modDetail,
        })
        .from(mediaAssets)
        .where(eq(mediaAssets.id, mediaId))
        .limit(1);

      if (!asset || asset.uploaderId !== user.id) {
        return fail(c, ERROR_CODES.NOT_FOUND, '未找到该上传记录', 404);
      }
      if (asset.status !== 'quarantine') {
        return fail(c, ERROR_CODES.CONFLICT, '该上传已完成或不可继续上传分片', 409);
      }
      if (asset.modProvider === 'processing') {
        return fail(c, ERROR_CODES.CONFLICT, '文件正在合并校验，请稍候', 409);
      }
      const mp = extractMultipartState(asset.modDetail);
      if (!mp) {
        return fail(c, ERROR_CODES.VALIDATION_ERROR, '该上传记录未启用分片模式', 400);
      }
      const maxKindBytes = asset.mediaKind === 'image' ? MAX_IMAGE_SIZE_BYTES : getAttachmentSizeLimit(user);
      if (asset.sizeBytes > maxKindBytes) {
        return fail(c, ERROR_CODES.FILE_TOO_LARGE, formatUploadSizeError(maxKindBytes, asset.mediaKind === 'image'), 400);
      }

      const uniqueParts = [...new Set(partNumbers)].sort((a, b) => a - b);
      for (const n of uniqueParts) {
        if (n < 1 || n > mp.partCount) {
          return fail(c, ERROR_CODES.VALIDATION_ERROR, `分片编号 ${n} 超出有效范围（1–${mp.partCount}）`, 400);
        }
      }

      const signedParts = await Promise.all(
        uniqueParts.map(async (partNumber) => {
          const contentLength = getMultipartPartLength(asset.sizeBytes, mp.partSize, mp.partCount, partNumber);
          const signed = await storage.createPresignedUploadPartUrl!({
            key: asset.r2Key,
            uploadId: mp.uploadId,
            partNumber,
            contentLength,
            expiresInSec: PRESIGN_MULTIPART_PART_EXPIRES_SEC,
          });
          return {
            partNumber,
            uploadUrl: signed.uploadUrl,
            headers: signed.headers,
            expiresIn: signed.expiresInSec,
          };
        })
      );

      return ok(c, {
        mediaId: asset.id,
        parts: signedParts,
      });
    })

    /* 中止未完成的分片上传并立即释放配额与存储碎片 */
    .post('/multipart/abort', async (c) => {
      const user = c.get('user');
      if (!user) return fail(c, ERROR_CODES.UNAUTHORIZED, '请先登录', 401);
      if (!hasPerm(user.permissions, PERM.CREATE_POST)) {
        return fail(c, ERROR_CODES.FORBIDDEN, '当前账号暂无上传权限', 403);
      }

      const nowMs = deps.now ? deps.now() : Date.now();
      const rl = await checkRouteRateLimit(kv, 'upload_multipart_abort', user.id, 60, 60_000, nowMs);
      if (!rl.allowed) {
        c.header('Retry-After', String(rl.retryAfterSec));
        return fail(c, ERROR_CODES.RATE_LIMITED, '操作过于频繁，请稍后再试', 429);
      }

      const parsed = await parseJsonBody(c, uploadMultipartAbortSchema);
      if (!parsed.ok) return parsed.response;
      const { mediaId } = parsed.data;

      const [asset] = await db
        .select({
          id: mediaAssets.id,
          uploaderId: mediaAssets.uploaderId,
          r2Key: mediaAssets.r2Key,
          status: mediaAssets.status,
          modProvider: mediaAssets.modProvider,
          modDetail: mediaAssets.modDetail,
        })
        .from(mediaAssets)
        .where(eq(mediaAssets.id, mediaId))
        .limit(1);

      if (!asset || asset.uploaderId !== user.id) {
        return fail(c, ERROR_CODES.NOT_FOUND, '未找到该上传记录', 404);
      }
      if (asset.status !== 'quarantine' || asset.modProvider === 'processing') {
        return fail(c, ERROR_CODES.CONFLICT, '当前状态不可中止上传', 409);
      }

      const deleted = await db
        .delete(mediaAssets)
        .where(
          and(
            eq(mediaAssets.id, asset.id),
            eq(mediaAssets.uploaderId, user.id),
            eq(mediaAssets.status, 'quarantine'),
            or(isNull(mediaAssets.modProvider), ne(mediaAssets.modProvider, 'processing'))
          )
        )
        .returning({ id: mediaAssets.id });

      if (deleted.length === 0) {
        return fail(c, ERROR_CODES.CONFLICT, '当前状态不可中止上传', 409);
      }

      const mp = extractMultipartState(asset.modDetail);
      if (mp && storage.abortMultipartUpload) {
        await storage.abortMultipartUpload(asset.r2Key, mp.uploadId).catch(() => {});
      }
      await storage.deleteObject(asset.r2Key).catch(() => {});

      return ok(c, { aborted: true });
    })

    .post('/complete', async (c) => {
      const user = c.get('user');
      if (!user) return fail(c, ERROR_CODES.UNAUTHORIZED, '请先登录', 401);
      if (!hasPerm(user.permissions, PERM.CREATE_POST)) {
        return fail(c, ERROR_CODES.FORBIDDEN, '当前账号暂无上传权限', 403);
      }

      const nowMs = deps.now ? deps.now() : Date.now();
      const rl = await checkRouteRateLimit(kv, 'upload_complete', user.id, 30, 60_000, nowMs);
      if (!rl.allowed) {
        c.header('Retry-After', String(rl.retryAfterSec));
        return fail(c, ERROR_CODES.RATE_LIMITED, '操作过于频繁，请稍后再试', 429);
      }

      const parsed = await parseJsonBody(c, uploadCompleteSchema);
      if (!parsed.ok) return parsed.response;
      const { mediaId, parts: submittedParts } = parsed.data;

      const rows = await db
        .select({
          id: mediaAssets.id,
          uploaderId: mediaAssets.uploaderId,
          r2Key: mediaAssets.r2Key,
          sha256: mediaAssets.sha256,
          mimeType: mediaAssets.mimeType,
          mediaKind: mediaAssets.mediaKind,
          originalName: mediaAssets.originalName,
          visibility: mediaAssets.visibility,
          status: mediaAssets.status,
          modDetail: mediaAssets.modDetail,
          sizeBytes: mediaAssets.sizeBytes,
        })
        .from(mediaAssets)
        .where(eq(mediaAssets.id, mediaId))
        .limit(1);

      const asset = rows[0];
      if (!asset || asset.uploaderId !== user.id) {
        return fail(c, ERROR_CODES.NOT_FOUND, '未找到该上传记录', 404);
      }
      const assetPurpose =
        asset.modDetail && typeof asset.modDetail === 'object'
          ? (asset.modDetail as Record<string, unknown>).purpose
          : undefined;
      if (assetPurpose === 'poster' && !canAdminCap(user.permissions, 'manageConfig', user.role)) {
        return fail(c, ERROR_CODES.FORBIDDEN, '仅站长可上传站点海报图片', 403);
      }

      if (asset.status === 'approved') {
        return ok(c, {
          mediaId: asset.id,
          status: 'approved' as const,
          url: asset.visibility === 'public' ? storage.getPublicUrl(asset.r2Key) : null,
          visibility: asset.visibility,
        });
      }
      if (asset.status === 'blocked') {
        return fail(c, ERROR_CODES.CONTENT_BLOCKED, '文件未通过内容安全审核，已被拦截', 400);
      }
      if (asset.status === 'review') {
        return ok(c, {
          mediaId: asset.id,
          status: 'review' as const,
          url: null,
          visibility: asset.visibility,
          message: '文件已转入人工审核队列',
        });
      }

      const isImageKind = asset.mediaKind === 'image';
      const maxKindBytes = isImageKind ? MAX_IMAGE_SIZE_BYTES : getAttachmentSizeLimit(user);

      const now = new Date(nowMs);

      /* 0. 原子抢占处理锁（防止并发 /complete 重复执行审核与转正导致 500 与双日志） */
      const claimed = await db
        .update(mediaAssets)
        .set({ modProvider: 'processing', updatedAt: now })
        .where(
          and(
            eq(mediaAssets.id, asset.id),
            eq(mediaAssets.status, 'quarantine'),
            processingAvailable(nowMs)
          )
        )
        .returning({ id: mediaAssets.id });

      if (claimed.length === 0) {
        return fail(c, ERROR_CODES.CONFLICT, '文件正在审核，请稍候重试', 409);
      }

      const multipartState = extractMultipartState(asset.modDetail);
      const releaseProcessingLock = async () => {
        await db.update(mediaAssets).set({ modProvider: null }).where(and(
          eq(mediaAssets.id, asset.id), eq(mediaAssets.status, 'quarantine'),
          eq(mediaAssets.modProvider, 'processing'), eq(mediaAssets.updatedAt, now),
        )).catch(() => {});
      };
      const discardUpload = async () => {
        if (multipartState && storage.abortMultipartUpload) {
          await storage.abortMultipartUpload(asset.r2Key, multipartState.uploadId).catch(() => {});
        }
        await storage.deleteObject(asset.r2Key).catch(() => {});
        await db.delete(mediaAssets).where(eq(mediaAssets.id, asset.id));
      };
      if (asset.sizeBytes > maxKindBytes) {
        await discardUpload();
        return fail(c, ERROR_CODES.FILE_TOO_LARGE, formatUploadSizeError(maxKindBytes, isImageKind), 400);
      }

      if (multipartState) {
        if (!storage.completeMultipartUpload) {
          await releaseProcessingLock();
          return fail(c, ERROR_CODES.INTERNAL_ERROR, '当前存储后端不支持完成分片上传', 500);
        }
        const normalizedParts = validateCompleteParts(submittedParts, multipartState.partCount);
        if (!normalizedParts) {
          await releaseProcessingLock();
          return fail(c, ERROR_CODES.VALIDATION_ERROR, '分片列表不完整或无效，请重新上传', 400);
        }
        try {
          await storage.completeMultipartUpload(asset.r2Key, multipartState.uploadId, normalizedParts);
        } catch (err) {
          if (isInvalidPartError(err)) {
            await releaseProcessingLock();
            return fail(c, ERROR_CODES.MEDIA_NOT_READY, '分片校验失败或有分片未上传完成，请重试', 400);
          }
          // A lost completion response consumes the upload ID even though the
          // assembled object exists. Run the normal object checks below on retry.
          if (!isMultipartNotFoundError(err)) {
            const head = await storage.getObjectBytes(asset.r2Key, 64).catch(() => null);
            if (!head?.byteLength) {
              await releaseProcessingLock();
              throw err;
            }
          }
        }
        /* 分片已合并为完整对象：清除 modDetail.multipart，防止后续转正临时失败重试时重复调用 CompleteMultipartUpload */
        await db
          .update(mediaAssets)
          .set({ modDetail: withoutMultipartState(asset.modDetail) })
          .where(eq(mediaAssets.id, asset.id));
      }

      /* 1. Magic Bytes 校验：严禁 SVG/HTML/JS/伪装扩展名（不把未验真的客户端 sha256 写入全局黑名单，防止 DoS 投毒）
         关键区分：存储层读不到（网络抖动 / 鉴权 / Range 不支持 / 对象尚未可见 / 对象缺失）≠ 文件不是图片。
         只有"成功读到字节且文件头不是真图片"才是内容拦截；读不到一律不删对象、不误报，交由人工审核或提示重传。 */
      let magic = await storage.inspectObjectMagicBytes(asset.r2Key, asset.mimeType);
      if (!magic.valid && magic.failureKind === 'storage') {
        const headBytes = await storage.getObjectBytes(asset.r2Key, MAGIC_BYTES_INSPECT_BYTES).catch(() => null);
        if (headBytes && headBytes.byteLength > 0) {
          magic = detectUploadMagicBytes(headBytes, asset.mimeType);
        }
      }

      if (!magic.valid || !magic.detectedMime) {
        const reason = magic.reason ?? 'invalid_magic_bytes';

        if (magic.failureKind === 'storage') {
          /* 对象压根不存在：客户端 PUT 未真正落地，属于上传未完成，而非图片有问题 */
          if (isObjectNotFoundError(reason)) {
            await storage.deleteObject(asset.r2Key).catch(() => {});
            await db.delete(mediaAssets).where(eq(mediaAssets.id, asset.id));
            return fail(c, ERROR_CODES.MEDIA_NOT_READY, '未检测到已上传的文件，请重新上传', 400);
          }

          /* 其余存储层故障：保留隔离对象并转人工审核，绝不误判为"不是图片" */
          console.warn(
            `[upload] magic bytes unreadable for ${asset.id} (${asset.r2Key}): ${reason}`,
          );
          await db
            .update(mediaAssets)
            .set({
              status: 'review',
              modProvider: 'object_read_failed',
              modDetail: { reason: 'magic_bytes_unreadable', detail: reason },
              updatedAt: now,
            })
            .where(eq(mediaAssets.id, asset.id));
          return ok(c, {
            mediaId: asset.id,
            status: 'review' as const,
            url: null,
            visibility: asset.visibility,
            message: '文件校验暂时不可用，已转入人工审核',
          });
        }

        await storage.deleteObject(asset.r2Key).catch(() => {});
        await db.transaction(async (tx) => {
          await tx.insert(moderationLogs).values({
            id: randomId('mod'),
            targetType: 'media',
            targetId: asset.id,
            stage: 'local_ac',
            decision: 'block',
            riskTags: ['invalid_magic_bytes'],
            rawSnapshot: null,
            detail: { reason, headerHex: magic.headerHex },
            operatorId: null,
            createdAt: now,
          });
          await tx.delete(mediaAssets).where(eq(mediaAssets.id, asset.id));
        });

        return fail(
          c,
          ERROR_CODES.INVALID_MAGIC_BYTES,
          isImageKind
            ? '图片文件校验未通过，请重新选择真实图片文件（禁止 SVG 或非图片文件）'
            : '附件格式校验未通过，请重新选择文件',
          400
        );
      }

      /* 2. 读取真实对象字节、重算 SHA-256 校验 + 同一快照复核 Magic Bytes + 图片 IMS 审核 */
      let snapshotHead: Uint8Array | null = null;
      const [rules, content] = await Promise.all([
        isImageKind ? loadEnabledForbiddenWords(db, kv) : [],
        inspectUploadContent(storage, asset.r2Key, asset.sizeBytes, isImageKind, {
          onHeadBytes: (head) => {
            snapshotHead = head;
          },
        }),
      ]);

      if (!content) {
        await db.update(mediaAssets).set({
          status: 'review', modProvider: 'object_read_failed',
          modDetail: { reason: 'object_read_failed' }, updatedAt: now,
        }).where(eq(mediaAssets.id, asset.id));
        return ok(c, {
          mediaId: asset.id, status: 'review' as const, url: null,
          visibility: asset.visibility, message: '文件校验暂时不可用，已转入人工审核',
        });
      }
      if (snapshotHead && (snapshotHead as Uint8Array).byteLength > 0) {
        const snapshotMagic = detectUploadMagicBytes(snapshotHead, asset.mimeType);
        if (!snapshotMagic.valid || !snapshotMagic.detectedMime) {
          await discardUpload();
          return fail(
            c,
            ERROR_CODES.INVALID_MAGIC_BYTES,
            isImageKind
              ? '图片文件校验未通过，请重新选择真实图片文件（禁止 SVG 或非图片文件）'
              : '附件格式校验未通过，请重新选择文件',
            400
          );
        }
        magic = snapshotMagic;
      }
      if (content.sizeBytes > maxKindBytes) {
        await discardUpload();
        return fail(c, ERROR_CODES.FILE_TOO_LARGE, formatUploadSizeError(maxKindBytes, isImageKind), 400);
      }
      if (content.sizeBytes !== asset.sizeBytes) {
        await discardUpload();
        return fail(c, ERROR_CODES.VALIDATION_ERROR, '上传文件大小与预登记不一致，请重新上传', 400);
      }
      if (isImageKind && content.sizeBytes < MIN_IMAGE_SIZE_BYTES) {
        await discardUpload();
        return fail(
          c,
          ERROR_CODES.INVALID_MAGIC_BYTES,
          '图片文件校验未通过，请重新选择真实图片文件（禁止 SVG 或非图片文件）',
          400
        );
      }

      const verifiedSha256 = content.sha256;
      const actualBlocked = await db
        .select({ id: mediaAssets.id })
        .from(mediaAssets)
        .where(
          and(
            eq(mediaAssets.sha256, verifiedSha256),
            eq(mediaAssets.status, 'blocked'),
            inArray(mediaAssets.modProvider, [...VERIFIED_BLOCKLIST_PROVIDERS])
          )
        )
        .limit(1);
      if (actualBlocked.length > 0) {
        await storage.deleteObject(asset.r2Key).catch(() => {});
        await db
          .update(mediaAssets)
          .set({
            sha256: verifiedSha256,
            status: 'blocked',
            modProvider: 'sha256_blocklist',
            modDetail: { reason: 'matched_blocked_sha256', claimedSha256: asset.sha256 },
            updatedAt: now,
          })
          .where(eq(mediaAssets.id, asset.id));
        return fail(c, ERROR_CODES.CONTENT_BLOCKED, '该文件未通过内容安全审核，暂无法上传', 400);
      }

      let imsFileUrl: string | undefined;
      if (isImageKind && content.sizeBytes > IMS_BASE64_THRESHOLD_BYTES) {
        const candidateUrl = await storage
          .createPresignedReadUrl(asset.r2Key, PRESIGN_READ_EXPIRES_SEC)
          .catch(() => null);
        if (
          candidateUrl &&
          candidateUrl.startsWith('https://') &&
          !candidateUrl.startsWith('https://r2-mock.local.test/')
        ) {
          imsFileUrl = candidateUrl;
        }
      }

      const imgMod = isImageKind
        ? await moderation.moderateImage({
            fileBytes: imsFileUrl ? undefined : content.imageBytes,
            fileUrl: imsFileUrl,
            dataId: asset.id,
            forbiddenWords: rules,
          })
        : {
            decision: 'pass' as const,
            userMessage: '',
            riskTags: [],
            ocrAcHits: [],
            ocrPatternHits: [],
            ims: { skipped: true, failed: false, decision: 'pass', label: null, score: 0 },
            aliyun: null,
          };

      const hasTencentIms = !imgMod.ims.skipped;
      const hasAliyunImg = Boolean(imgMod.aliyun && !imgMod.aliyun.skipped);
      const usedAliyunFallback = Boolean(
        imgMod.ims.failed && imgMod.aliyun && !imgMod.aliyun.skipped && !imgMod.aliyun.failed
      );
      const modProvider = usedAliyunFallback
        ? 'aliyun-green'
        : hasTencentIms
          ? 'tencent-ims'
          : hasAliyunImg
            ? 'aliyun-green'
            : 'magic_bytes';
      const modStage = usedAliyunFallback
        ? 'aliyun_image'
        : hasTencentIms
          ? 'ims'
          : hasAliyunImg
            ? 'aliyun_image'
            : 'ims';
      const modDetail: Record<string, unknown> = {
        ...(assetPurpose === 'poster' ? { purpose: 'poster' } : {}),
        detectedMime: magic.detectedMime,
        imsDecision: imgMod.ims.decision,
        imsLabel: imgMod.ims.label ?? null,
        imsScore: imgMod.ims.score,
        aliyunDecision: imgMod.aliyun?.decision ?? null,
        aliyunLabel: imgMod.aliyun?.label ?? null,
        aliyunScore: imgMod.aliyun?.score ?? null,
        aliyunError: imgMod.aliyun?.error ?? null,
        riskTags: imgMod.riskTags,
        ocrHitWords: imgMod.ocrAcHits.map((h) => h.word),
        ocrPatternCodes: imgMod.ocrPatternHits.map((p) => p.code),
      };

      if (imgMod.decision === 'block') {
        await storage.deleteObject(asset.r2Key).catch(() => {});
        await db.transaction(async (tx) => {
          await tx
            .update(mediaAssets)
            .set({
              sha256: verifiedSha256,
              status: 'blocked',
              modProvider,
              modDetail,
              updatedAt: now,
            })
            .where(eq(mediaAssets.id, asset.id));

          await tx.insert(moderationLogs).values({
            id: randomId('mod'),
            targetType: 'media',
            targetId: asset.id,
            stage: modStage,
            decision: 'block',
            riskTags: imgMod.riskTags,
            rawSnapshot: null,
            detail: modDetail,
            operatorId: null,
            createdAt: now,
          });
        });

        return fail(
          c,
          ERROR_CODES.CONTENT_BLOCKED,
          imgMod.userMessage || '图片包含不当或违规信息，已被拦截',
          400
        );
      }

      if (imgMod.decision === 'review') {
        await db.transaction(async (tx) => {
          await tx
            .update(mediaAssets)
            .set({
              sha256: verifiedSha256,
              mimeType: magic.detectedMime!,
              sizeBytes: content.sizeBytes,
              status: 'review',
              modProvider,
              modDetail,
              updatedAt: now,
            })
            .where(eq(mediaAssets.id, asset.id));

          await tx.insert(moderationLogs).values({
            id: randomId('mod'),
            targetType: 'media',
            targetId: asset.id,
            stage: modStage,
            decision: 'review',
            riskTags: imgMod.riskTags,
            rawSnapshot: null,
            detail: modDetail,
            operatorId: null,
            createdAt: now,
          });
        });

        return ok(c, {
          mediaId: asset.id,
          status: 'review' as const,
          url: null,
          visibility: asset.visibility,
          message: imgMod.userMessage || '图片已转入人工审核队列',
        });
      }

      /* 3. 审核通过：先复制到 approved/{visibility}/（绑定 ETag/指纹/SHA-256 杜绝 TOCTOU 覆盖），待 DB 提交后再删隔离对象 */
      const verifiedMime = magic.detectedMime!;
      let promoted: PromoteResult | undefined;
      try {
        promoted = await storage.promoteFromQuarantine(
          asset.r2Key,
          asset.visibility,
          verifiedMime,
          {
            deferDelete: true,
            expectedEtag: content.etag,
            expectedFingerprint: content.fingerprint,
            expectedSha256: verifiedSha256,
            verifiedBytes: isImageKind ? content.imageBytes : undefined,
            filename: asset.originalName,
          },
        );
        const approvedKey = promoted.key;
        await db.transaction(async (tx) => {
          await tx
            .update(mediaAssets)
            .set({
              r2Key: approvedKey,
              sha256: verifiedSha256,
              mimeType: verifiedMime,
              sizeBytes: content.sizeBytes,
              status: 'approved',
              modProvider,
              modDetail,
              updatedAt: now,
            })
            .where(eq(mediaAssets.id, asset.id));

          await tx.insert(moderationLogs).values({
            id: randomId('mod'),
            targetType: 'media',
            targetId: asset.id,
            stage: modStage,
            decision: 'pass',
            riskTags: imgMod.riskTags,
            rawSnapshot: null,
            detail: modDetail,
            operatorId: null,
            createdAt: now,
          });
        });
      } catch (err) {
        if (promoted) await storage.deleteObject(promoted.key).catch(() => {});
        if (isPreconditionFailedError(err)) {
          await discardUpload().catch(() => {});
          return fail(c, ERROR_CODES.CONFLICT, '文件在校验期间发生变更，请重新上传', 409);
        }
        // 保留隔离源供重试，只释放本次校验持有的处理锁。
        await db.update(mediaAssets).set({ modProvider: null }).where(and(
          eq(mediaAssets.id, asset.id), eq(mediaAssets.status, 'quarantine'),
          eq(mediaAssets.modProvider, 'processing'), eq(mediaAssets.updatedAt, now),
        )).catch(() => {});
        throw err;
      }

      scheduleBackground(c, deps, storage.deleteObject(asset.r2Key));

      return ok(c, {
        mediaId: asset.id,
        status: 'approved' as const,
        url: promoted.publicUrl,
        visibility: asset.visibility,
        mediaKind: asset.mediaKind,
        mimeType: magic.detectedMime,
        originalName: asset.originalName ?? null,
      });
    })

    /* 本地磁盘存储直传与访问接口（STORAGE_DRIVER=local 时生效） */
    .put('/local-put/:token', async (c) => {
      if (!(storage instanceof LocalDiskStorageService)) {
        return fail(c, ERROR_CODES.NOT_FOUND, '当前存储后端不支持本地直传', 404);
      }
      const token = c.req.param('token');
      const nowMs = deps.now ? deps.now() : Date.now();
      const clientIp = c.get('clientIp') || 'unknown';
      const verifiedPart = storage.verifyToken(token, 'put-part');
      const [ipRl, tokenRl] = await Promise.all([
        checkRouteRateLimit(kv, 'upload_local_put_ip', clientIp, verifiedPart ? 180 : 30, 60_000, nowMs),
        checkRouteRateLimit(kv, 'upload_local_put_tok', sha256Hex(token).slice(0, 32), 5, 60_000, nowMs),
      ]);
      if (!ipRl.allowed || !tokenRl.allowed) {
        const retryAfter = Math.max(ipRl.retryAfterSec, tokenRl.retryAfterSec, 1);
        c.header('Retry-After', String(retryAfter));
        return fail(c, ERROR_CODES.RATE_LIMITED, '本地直传请求过于频繁，请稍后再试', 429);
      }
      if (verifiedPart) {
        const [quarantineRow] = await db
          .select({ status: mediaAssets.status })
          .from(mediaAssets)
          .where(eq(mediaAssets.r2Key, verifiedPart.key))
          .limit(1);
        if (!quarantineRow || quarantineRow.status !== 'quarantine') {
          return fail(c, ERROR_CODES.CONFLICT, 'UPLOAD_TOKEN_ALREADY_USED', 409);
        }
        try {
          const res = await storage.handleSignedPutPart(
            token, c.req.raw.body, c.req.header('content-length'),
          );
          c.header('ETag', res.etag);
          c.header('Access-Control-Expose-Headers', 'ETag');
          return ok(c, { key: res.key, partNumber: res.partNumber, etag: res.etag, uploaded: true });
        } catch (err) {
          const msg = err instanceof Error ? err.message : '上传失败';
          if (msg === 'UPLOAD_IN_PROGRESS') {
            return fail(c, ERROR_CODES.CONFLICT, msg, 409);
          }
          return fail(c, ERROR_CODES.VALIDATION_ERROR, msg, 400);
        }
      }
      const verifiedPut = storage.verifyToken(token, 'put');
      if (verifiedPut) {
        const [quarantineRow] = await db
          .select({ status: mediaAssets.status })
          .from(mediaAssets)
          .where(eq(mediaAssets.r2Key, verifiedPut.key))
          .limit(1);
        if (!quarantineRow || quarantineRow.status !== 'quarantine') {
          return fail(c, ERROR_CODES.CONFLICT, 'UPLOAD_TOKEN_ALREADY_USED', 409);
        }
      }
      try {
        const key = await storage.handleSignedPut(
          token, c.req.raw.body, c.req.header('content-type'), c.req.header('content-length'),
        );
        return ok(c, { key, uploaded: true });
      } catch (err) {
        const msg = err instanceof Error ? err.message : '上传失败';
        if (
          msg === 'UPLOAD_TOKEN_ALREADY_USED' ||
          msg === 'UPLOAD_ALREADY_EXISTS' ||
          msg === 'UPLOAD_IN_PROGRESS'
        ) {
          return fail(c, ERROR_CODES.CONFLICT, msg, 409);
        }
        return fail(c, ERROR_CODES.VALIDATION_ERROR, msg, 400);
      }
    })

    .get('/local-private/:token', async (c) => {
      if (!(storage instanceof LocalDiskStorageService)) {
        return fail(c, ERROR_CODES.NOT_FOUND, '资源不存在', 404);
      }
      const payload = storage.verifyToken(c.req.param('token'), 'get');
      if (!payload) return fail(c, ERROR_CODES.UNAUTHORIZED, '访问凭证无效或已过期', 403);
      return serveLocalObject(c, storage, payload.key, false);
    })

    .get('/local-public/*', async (c) => {
      if (!(storage instanceof LocalDiskStorageService)) {
        return fail(c, ERROR_CODES.NOT_FOUND, '资源不存在', 404);
      }
      const prefix = '/api/upload/local-public/';
      let rawKey: string;
      try {
        rawKey = decodeURIComponent(c.req.path.slice(prefix.length));
      } catch {
        return fail(c, ERROR_CODES.INVALID_INPUT, '无效的资源路径', 400);
      }
      if (!rawKey.startsWith('approved/public/')) {
        return fail(c, ERROR_CODES.NOT_FOUND, '资源不存在', 404);
      }
      return serveLocalObject(c, storage, rawKey, true);
    })

    /* 私密图片 / 审核预览 5 分钟预签名读取链接（严格鉴权，杜绝越权与隔离区泄露） */
    .get('/private/:id', async (c) => {
      const user = c.get('user');
      if (!user) return fail(c, ERROR_CODES.UNAUTHORIZED, '请先登录', 401);

      const paramParsed = privateMediaParamSchema.safeParse({ id: c.req.param('id') });
      if (!paramParsed.success) {
        return fail(c, ERROR_CODES.INVALID_ID, '无效的媒体 ID', 400);
      }
      const mediaId = paramParsed.data.id;

      const rows = await db
        .select({
          id: mediaAssets.id,
          uploaderId: mediaAssets.uploaderId,
          r2Key: mediaAssets.r2Key,
          visibility: mediaAssets.visibility,
          status: mediaAssets.status,
          modDetail: mediaAssets.modDetail,
        })
        .from(mediaAssets)
        .where(eq(mediaAssets.id, mediaId))
        .limit(1);

      const asset = rows[0];
      if (!asset || asset.status === 'blocked' || asset.status === 'quarantine') {
        return fail(c, ERROR_CODES.NOT_FOUND, '文件不存在或无权访问', 404);
      }

      const now = new Date(deps.now ? deps.now() : Date.now());
      const isAdminReviewer = canAdminCap(user.permissions, 'moderatePost', user.role);
      const isGlobalBlockManager =
        user.role === 'super_admin' || canManageAllBlocks(user.permissions, user.role);
      const isUploader = asset.uploaderId === user.id;
      const assetPurpose =
        asset.modDetail && typeof asset.modDetail === 'object'
          ? (asset.modDetail as Record<string, unknown>).purpose
          : undefined;

      let allowed = false;
      if (isUploader) {
        allowed = true;
      } else if (asset.status === 'review' && isAdminReviewer && isGlobalBlockManager) {
        allowed = true;
      } else {
        /* 查找所有引用该媒体的根帖（含已删/草稿/私密），防止 deleted/draft-only 的 public 资产继续通过 /private/:id 泄露 */
        const allRefPosts = await db
          .select({
            id: posts.id,
            authorId: posts.authorId,
            blockId: posts.blockId,
            visibility: posts.visibility,
            status: posts.status,
            isDeleted: posts.isDeleted,
            isArchived: posts.isArchived,
            blockIsPrivate: blocks.isPrivate,
            authorNotBanned: sql<boolean>`(${isNotEffectivelyBannedSql(now)})`,
          })
          .from(posts)
          .innerJoin(users, eq(users.id, posts.authorId))
          .leftJoin(blocks, eq(blocks.id, posts.blockId))
          .where(
            and(
              isNull(posts.parentId),
              sql`${posts.mediaIds} @> ${JSON.stringify([mediaId])}::jsonb`
            )
          )
          .limit(20);

        for (const p of allRefPosts) {
          if (p.isDeleted || !p.authorNotBanned) continue;
          if ((p.status === 'draft' || p.status === 'scheduled') && p.authorId !== user.id) continue;
          if (
            isAdminReviewer &&
            (asset.status === 'review' || p.status === 'pending' || p.status === 'folded')
          ) {
            if (
              !p.blockIsPrivate ||
              isGlobalBlockManager ||
              (await canUserViewPrivateBlock(db, p.blockId, user.id))
            ) {
              allowed = true;
              break;
            }
          } else if (
            asset.status === 'approved' &&
            (await canUserSeePost(db, p, {
              id: user.id,
              permissions: user.permissions,
              role: user.role,
            }))
          ) {
            allowed = true;
            break;
          }
        }

        if (!allowed && asset.status === 'approved' && asset.visibility === 'public') {
          if (allRefPosts.length === 0 || assetPurpose === 'poster') {
            allowed = true;
          } else {
            const publicUrl = storage.getPublicUrl(asset.r2Key);
            if (publicUrl) {
              const avatarOwner = await db
                .select({ id: users.id })
                .from(users)
                .where(and(eq(users.avatarUrl, publicUrl), isNotEffectivelyBannedSql(now)))
                .limit(1);
              if (avatarOwner.length > 0) {
                allowed = true;
              }
            }
          }
        }
      }

      if (!allowed) {
        return fail(c, ERROR_CODES.NOT_FOUND, '文件不存在或无权访问', 404);
      }

      const url = await storage.createPresignedReadUrl(asset.r2Key, PRESIGN_READ_EXPIRES_SEC);
      return ok(c, {
        url,
        expiresIn: PRESIGN_READ_EXPIRES_SEC,
      });
    });
}
