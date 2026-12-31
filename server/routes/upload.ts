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
} from '../../shared/schemas/upload';
import { formatUploadSizeError, getAttachmentSizeLimit } from '../../shared/levels';
import { canUserSeePost, canUserViewPrivateBlock } from '../db/queries/pinned';
import { blocks, mediaAssets, moderationLogs, posts, users, type MediaKind } from '../db/schema';
import { checkRouteRateLimit } from '../middleware/rate-limit';
import { randomId } from '../services/password';
import { inspectUploadContent } from '../services/upload-content';
import { LocalDiskStorageService } from '../services/storage-local';
import {
  buildQuarantineKey,
  detectUploadMagicBytes,
  isObjectNotFoundError,
  type PromoteResult,
} from '../services/storage-r2';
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

function getShanghaiTodayStart(nowMs: number): Date {
  const startMs =
    Math.floor((nowMs + SHANGHAI_OFFSET_MS) / 86400_000) * 86400_000 - SHANGHAI_OFFSET_MS;
  return new Date(startMs);
}

async function serveLocalObject(c: Context, storage: LocalDiskStorageService, key: string, isPublic: boolean) {
  const magic = await storage.inspectObjectMagicBytes(key, inferMimeFromKey(key));
  if (magic.failureKind === 'storage') return fail(c, ERROR_CODES.NOT_FOUND, '文件不存在', 404);
  const headers = {
    'Content-Type': magic.detectedMime || 'application/octet-stream',
    'Cache-Control': isPublic ? 'public, max-age=31536000, immutable' : 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
  };
  if (c.req.method === 'HEAD') return c.body(null, 200, headers);
  const stream = await storage.openObjectStream(key);
  if (!stream) return fail(c, ERROR_CODES.NOT_FOUND, '文件不存在', 404);
  return c.body(stream, 200, headers);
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
          .select({ id: mediaAssets.id, r2Key: mediaAssets.r2Key })
          .from(mediaAssets)
          .where(and(eq(mediaAssets.status, 'quarantine'), expired))
          .limit(20);
        if (expiredRows.length > 0) {
          const deleteResults = await Promise.allSettled(
            expiredRows.map((r) => storage.deleteObject(r.r2Key))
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
      const { mediaId } = parsed.data;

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

      const discardUpload = async () => {
        await storage.deleteObject(asset.r2Key).catch(() => {});
        await db.delete(mediaAssets).where(eq(mediaAssets.id, asset.id));
      };
      if (asset.sizeBytes > maxKindBytes) {
        await discardUpload();
        return fail(c, ERROR_CODES.FILE_TOO_LARGE, formatUploadSizeError(maxKindBytes, isImageKind), 400);
      }

      /* 1. Magic Bytes 校验：严禁 SVG/HTML/JS/伪装扩展名（不把未验真的客户端 sha256 写入全局黑名单，防止 DoS 投毒）
         关键区分：存储层读不到（网络抖动 / 鉴权 / Range 不支持 / 对象尚未可见 / 对象缺失）≠ 文件不是图片。
         只有"成功读到字节且文件头不是真图片"才是内容拦截；读不到一律不删对象、不误报，交由人工审核或提示重传。 */
      let magic = await storage.inspectObjectMagicBytes(asset.r2Key, asset.mimeType);
      if (!magic.valid && magic.failureKind === 'storage') {
        const headBytes = await storage.getObjectBytes(asset.r2Key, 32).catch(() => null);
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

      /* 2. 读取真实对象字节、重算 SHA-256 校验 + 图片 IMS 审核 */
      const [rules, content] = await Promise.all([
        isImageKind ? loadEnabledForbiddenWords(db, kv) : [],
        inspectUploadContent(storage, asset.r2Key, asset.sizeBytes, isImageKind),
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

      /* 3. 审核通过：先复制到 approved/{visibility}/（暂不删隔离源），待 DB 提交后再删隔离对象，避免 DB 失败导致源对象丢失 */
      let promoted: PromoteResult | undefined;
      try {
        promoted = await storage.promoteFromQuarantine(
          asset.r2Key, asset.visibility, magic.detectedMime, { deferDelete: true },
        );
        const approvedKey = promoted.key;
        await db.transaction(async (tx) => {
          await tx
            .update(mediaAssets)
            .set({
              r2Key: approvedKey,
              sha256: verifiedSha256,
              mimeType: magic.detectedMime!,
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
      try {
        const key = await storage.handleSignedPut(
          token, c.req.raw.body, c.req.header('content-type'), c.req.header('content-length'),
        );
        return ok(c, { key, uploaded: true });
      } catch (err) {
        const msg = err instanceof Error ? err.message : '上传失败';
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
      const rawKey = decodeURIComponent(c.req.path.slice(prefix.length));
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
        })
        .from(mediaAssets)
        .where(eq(mediaAssets.id, mediaId))
        .limit(1);

      const asset = rows[0];
      if (!asset || asset.status === 'blocked' || asset.status === 'quarantine') {
        return fail(c, ERROR_CODES.NOT_FOUND, '文件不存在或无权访问', 404);
      }

      const isAdminReviewer = canAdminCap(user.permissions, 'moderatePost', user.role);
      const isGlobalBlockManager =
        user.role === 'super_admin' || canManageAllBlocks(user.permissions, user.role);
      const isUploader = asset.uploaderId === user.id;

      let allowed = false;
      if (isUploader) {
        allowed = true;
      } else if (asset.status === 'review' && isAdminReviewer && isGlobalBlockManager) {
        allowed = true;
      } else if (asset.status === 'approved' && asset.visibility === 'public') {
        allowed = true;
      } else {
        /* 查找引用该媒体的未删非封禁帖子并严格校验访问权限 */
        const refPosts = await db
          .select({
            id: posts.id,
            authorId: posts.authorId,
            blockId: posts.blockId,
            visibility: posts.visibility,
            status: posts.status,
            isDeleted: posts.isDeleted,
            isArchived: posts.isArchived,
            blockIsPrivate: blocks.isPrivate,
          })
          .from(posts)
          .innerJoin(users, eq(users.id, posts.authorId))
          .leftJoin(blocks, eq(blocks.id, posts.blockId))
          .where(
            and(
              isNull(posts.parentId),
              eq(posts.isDeleted, false),
              eq(users.isBanned, false),
              sql`${posts.mediaIds} @> ${JSON.stringify([mediaId])}::jsonb`
            )
          )
          .limit(10);

        for (const p of refPosts) {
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
