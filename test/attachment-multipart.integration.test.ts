import { createHash } from 'node:crypto';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  type S3Client,
} from '@aws-sdk/client-s3';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '@server/app';
import { createPgliteDb, type PgliteDbHandle } from '@server/db/client';
import { mediaAssets, sessions, users } from '@server/db/schema';
import { MemoryKvStore } from '@server/services/cache-kv';
import { randomId, randomToken, sha256Hex } from '@server/services/password';
import { LocalDiskStorageService } from '@server/services/storage-local';
import { MemoryStorageService, R2StorageService } from '@server/services/storage-r2';
import {
  ATTACHMENT_UPLOAD_TIMEOUT_MS,
  ATTACHMENT_VERIFY_TIMEOUT_MS,
  MULTIPART_PART_SIZE_BYTES,
  MULTIPART_UPLOAD_THRESHOLD_BYTES,
  PRESIGN_UPLOAD_EXPIRES_SEC,
} from '@shared/constants';
import { ALL_PERMISSIONS, DEFAULT_USER_PERMISSIONS } from '@shared/permissions';

const ATTACHMENT_QUARANTINE_MS_FOR_TEST =
  PRESIGN_UPLOAD_EXPIRES_SEC * 1000 + ATTACHMENT_UPLOAD_TIMEOUT_MS + ATTACHMENT_VERIFY_TIMEOUT_MS;

const ORIGIN = 'https://multipart.example.test';
const MiB = 1024 * 1024;
const PART = MULTIPART_PART_SIZE_BYTES;
let handle: PgliteDbHandle;
const storage = new MemoryStorageService();
let nowMs = Date.now();
let app: ReturnType<typeof createApp>;

beforeAll(async () => {
  handle = await createPgliteDb({ applySchema: true });
  app = createApp({
    db: handle.db,
    storage,
    kv: new MemoryKvStore({ now: () => nowMs }),
    now: () => nowMs,
    env: { NODE_ENV: 'production', SITE_ORIGIN: ORIGIN, IP_RATE_LIMIT: 500 },
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  await handle?.close();
});

async function login(role: 'user' | 'admin' | 'super_admin', level: number) {
  const id = randomId('u');
  await handle.db.insert(users).values({
    id,
    username: id,
    name: id,
    passwordHash: 'unused',
    role,
    level,
    permissions: role === 'user' ? DEFAULT_USER_PERMISSIONS : ALL_PERMISSIONS,
  });
  const token = randomToken();
  await handle.db.insert(sessions).values({
    id: randomId('s'),
    userId: id,
    tokenHash: sha256Hex(token),
    expiresAt: new Date(nowMs + 24 * 3600_000),
  });
  return { id, cookie: `cardien_session=${token}` };
}

function post(cookie: string, path: string, body: unknown, target = app) {
  return target.request(`${ORIGIN}/api/upload/${path}`, {
    method: 'POST',
    headers: {
      Cookie: cookie,
      Origin: ORIGIN,
      'Sec-Fetch-Site': 'same-origin',
      'Content-Type': 'application/json',
      'EO-Connecting-IP': '203.0.113.60',
    },
    body: JSON.stringify(body),
  });
}

function makeMp4HeaderChunk(size: number, fillByte: number): Buffer {
  const buf = Buffer.alloc(size, fillByte);
  Buffer.from([
    0x00, 0x00, 0x00, 0x18,
    0x66, 0x74, 0x79, 0x70,
    0x69, 0x73, 0x6f, 0x6d,
    0x00, 0x00, 0x02, 0x00,
    0x69, 0x73, 0x6f, 0x6d,
    0x6d, 0x70, 0x34, 0x31,
  ]).copy(buf, 0);
  return buf;
}

describe('multipart direct upload (500 MB–1 GB support)', () => {
  it('completes a multi-part upload end-to-end, verifies SHA-256, and supports retry after promote failure', async () => {
    const owner = await login('super_admin', 1);
    const other = await login('user', 6);

    const p1 = makeMp4HeaderChunk(PART, 0x11);
    const p2 = Buffer.alloc(PART, 0x22);
    const p3 = Buffer.alloc(3 * MiB + 123, 0x33);
    const totalBytes = p1.byteLength + p2.byteLength + p3.byteLength;
    expect(totalBytes).toBeGreaterThan(MULTIPART_UPLOAD_THRESHOLD_BYTES);
    const sha256 = createHash('sha256').update(p1).update(p2).update(p3).digest('hex');

    const presignRes = await post(owner.cookie, 'presign', {
      purpose: 'attachment',
      mimeType: 'video/mp4',
      sizeBytes: totalBytes,
      sha256,
      visibility: 'public',
      filename: 'holiday_4k60.mp4',
      allowMultipart: true,
    });
    expect(presignRes.status).toBe(200);
    const presign = (await presignRes.json() as {
      data: {
        mediaId: string;
        r2Key: string;
        uploadUrl?: string;
        multipart?: { partSize: number; partCount: number; uploadId?: string };
      };
    }).data;

    expect(presign.uploadUrl).toBeUndefined();
    expect(presign.multipart).toEqual({ partSize: PART, partCount: 3 });
    // Underlying storage uploadId must never leak to clients.
    expect(presign.multipart?.uploadId).toBeUndefined();

    // Cross-user isolation on part signing & abort.
    expect((await post(other.cookie, 'multipart/part-url', { mediaId: presign.mediaId, partNumbers: [1] })).status).toBe(404);
    expect((await post(other.cookie, 'multipart/abort', { mediaId: presign.mediaId })).status).toBe(404);

    // Out-of-range part number is rejected.
    expect((await post(owner.cookie, 'multipart/part-url', { mediaId: presign.mediaId, partNumbers: [4] })).status).toBe(400);

    // Batch sign parts 1..3 and verify exact locked byte lengths.
    const partUrlsRes = await post(owner.cookie, 'multipart/part-url', {
      mediaId: presign.mediaId,
      partNumbers: [3, 1, 2],
    });
    expect(partUrlsRes.status).toBe(200);
    const partUrls = (await partUrlsRes.json() as {
      data: { parts: Array<{ partNumber: number; uploadUrl: string }> };
    }).data.parts;
    expect(partUrls.map((p) => p.partNumber)).toEqual([1, 2, 3]);
    expect(new URL(partUrls[0]!.uploadUrl).searchParams.get('contentLength')).toBe(String(PART));
    expect(new URL(partUrls[1]!.uploadUrl).searchParams.get('contentLength')).toBe(String(PART));
    expect(new URL(partUrls[2]!.uploadUrl).searchParams.get('contentLength')).toBe(String(p3.byteLength));

    // Upload parts out of order via presigned URLs.
    const etag3 = storage.putTestPartByUrl(partUrls[2]!.uploadUrl, p3);
    const etag1 = storage.putTestPartByUrl(partUrls[0]!.uploadUrl, p1);
    const etag2 = storage.putTestPartByUrl(partUrls[1]!.uploadUrl, p2);

    // Incomplete part list is rejected without destroying the upload session.
    const badComplete = await post(owner.cookie, 'complete', {
      mediaId: presign.mediaId,
      parts: [{ partNumber: 1, etag: etag1 }, { partNumber: 2, etag: etag2 }],
    });
    expect(badComplete.status).toBe(400);

    // Simulate a transient promote failure after multipart assembly; retry must not call completeMultipartUpload twice.
    const completeMpuSpy = vi.spyOn(storage, 'completeMultipartUpload');
    const promoteSpy = vi.spyOn(storage, 'promoteFromQuarantine').mockRejectedValueOnce(new Error('transient copy error'));
    const errLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const firstAttempt = await post(owner.cookie, 'complete', {
        mediaId: presign.mediaId,
        parts: [
          { partNumber: 3, etag: etag3 },
          { partNumber: 1, etag: etag1 },
          { partNumber: 2, etag: etag2 },
        ],
      });
      expect(firstAttempt.status).toBe(500);
      expect(completeMpuSpy).toHaveBeenCalledTimes(1);

      const retryAttempt = await post(owner.cookie, 'complete', {
        mediaId: presign.mediaId,
      });
      expect(retryAttempt.status).toBe(200);
      expect(completeMpuSpy).toHaveBeenCalledTimes(1);
      expect(promoteSpy).toHaveBeenCalledTimes(2);
      const done = (await retryAttempt.json() as { data: { status: string; url: string | null } }).data;
      expect(done.status).toBe('approved');
      expect(done.url).toContain('/approved/public/');

      const [row] = await handle.db.select().from(mediaAssets).where(eq(mediaAssets.id, presign.mediaId));
      expect(row?.status).toBe('approved');
      expect(row?.sizeBytes).toBe(totalBytes);
      expect(row?.sha256).toBe(sha256);
      const stored = await storage.getObjectBytes(row!.r2Key);
      expect(stored?.byteLength).toBe(totalBytes);
      expect(createHash('sha256').update(stored!).digest('hex')).toBe(sha256);
    } finally {
      errLog.mockRestore();
    }
  });

  it('recovers an already assembled object after losing the completion response', async () => {
    const owner = await login('super_admin', 1);
    const bytes = makeMp4HeaderChunk(1024, 0x55);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const parts = [{ partNumber: 1, etag: 'first' }, { partNumber: 2, etag: 'second' }];
    for (const exists of [true, false]) {
      const mediaId = randomId('m');
      const r2Key = `quarantine/${mediaId}.mp4`;
      await handle.db.insert(mediaAssets).values({
        id: mediaId, uploaderId: owner.id, r2Key, sha256, mimeType: 'video/mp4',
        mediaKind: 'video', sizeBytes: bytes.byteLength, visibility: 'public', status: 'quarantine',
        modDetail: { multipart: { uploadId: 'consumed', partSize: 512, partCount: 2 } },
      });
      if (exists) storage.putTestObject(r2Key, bytes, 'video/mp4');
      const result = await post(owner.cookie, 'complete', { mediaId, parts });
      expect(result.status).toBe(exists ? 200 : 400);
      const [row] = await handle.db.select().from(mediaAssets).where(eq(mediaAssets.id, mediaId));
      if (exists) {
        expect(row).toMatchObject({ status: 'approved', sha256 });
        expect(Buffer.from((await storage.getObjectBytes(row!.r2Key))!)).toEqual(bytes);
      } else {
        expect(row).toBeUndefined();
      }
    }
  });

  it('plans 758 MB and 1 GB multipart uploads for super_admin with exact boundary part lengths and enforces level limits', async () => {
    const owner = await login('super_admin', 1);
    const lv2 = await login('user', 2);

    // 758.32 MiB (exact size of 元旦快乐_4K60.mp4) and full 1 GiB.
    for (const sizeBytes of [795_156_698, 1024 * MiB]) {
      const expectedParts = Math.ceil(sizeBytes / PART);
      const lastPartBytes = sizeBytes - (expectedParts - 1) * PART;

      const presignRes = await post(owner.cookie, 'presign', {
        purpose: 'attachment',
        mimeType: 'video/mp4',
        sizeBytes,
        sha256: 'b'.repeat(64),
        visibility: 'public',
        allowMultipart: true,
      });
      expect(presignRes.status).toBe(200);
      const { mediaId, multipart } = (await presignRes.json() as {
        data: { mediaId: string; multipart: { partSize: number; partCount: number } };
      }).data;
      expect(multipart).toEqual({ partSize: PART, partCount: expectedParts });

      const signRes = await post(owner.cookie, 'multipart/part-url', {
        mediaId,
        partNumbers: [1, expectedParts],
      });
      expect(signRes.status).toBe(200);
      const signed = (await signRes.json() as {
        data: { parts: Array<{ partNumber: number; uploadUrl: string }> };
      }).data.parts;
      expect(new URL(signed[0]!.uploadUrl).searchParams.get('contentLength')).toBe(String(PART));
      expect(new URL(signed[1]!.uploadUrl).searchParams.get('contentLength')).toBe(String(lastPartBytes));

      // Clean up immediately via abort.
      const abortRes = await post(owner.cookie, 'multipart/abort', { mediaId });
      expect(abortRes.status).toBe(200);
    }

    // Downgraded user cannot continue signing parts beyond new level limit.
    const presignLv2 = await post(lv2.cookie, 'presign', {
      purpose: 'attachment',
      mimeType: 'video/mp4',
      sizeBytes: 60 * MiB,
      sha256: 'c'.repeat(64),
      allowMultipart: true,
    });
    expect(presignLv2.status).toBe(200);
    const { mediaId: lv2MediaId } = (await presignLv2.json() as { data: { mediaId: string } }).data;
    await handle.db.update(users).set({ level: 1 }).where(eq(users.id, lv2.id));
    const deniedPart = await post(lv2.cookie, 'multipart/part-url', {
      mediaId: lv2MediaId,
      partNumbers: [1],
    });
    expect(deniedPart.status).toBe(400);
    expect(await deniedPart.json()).toMatchObject({ error: { code: 'FILE_TOO_LARGE' } });
    await post(lv2.cookie, 'multipart/abort', { mediaId: lv2MediaId });
  });

  it('aborts expired multipart sessions during quarantine cleanup and frees quota', async () => {
    const owner = await login('super_admin', 1);
    const presignRes = await post(owner.cookie, 'presign', {
      purpose: 'attachment',
      mimeType: 'video/mp4',
      sizeBytes: 40 * MiB,
      sha256: 'd'.repeat(64),
      allowMultipart: true,
    });
    expect(presignRes.status).toBe(200);
    const { mediaId } = (await presignRes.json() as { data: { mediaId: string } }).data;
    const activeIds = storage.listMultipartUploadIds();
    expect(activeIds.length).toBeGreaterThanOrEqual(1);

    const abortSpy = vi.spyOn(storage, 'abortMultipartUpload');
    nowMs += ATTACHMENT_QUARANTINE_MS_FOR_TEST + 60_000;

    // Next presign triggers cleanup of expired quarantine multipart records.
    const nextRes = await post(owner.cookie, 'presign', {
      purpose: 'attachment',
      mimeType: 'text/plain',
      sizeBytes: 100,
      sha256: 'e'.repeat(64),
    });
    expect(nextRes.status).toBe(200);
    expect(abortSpy).toHaveBeenCalled();
    const rows = await handle.db.select().from(mediaAssets).where(eq(mediaAssets.id, mediaId));
    expect(rows).toHaveLength(0);
    for (const id of activeIds) {
      expect(storage.hasMultipartUpload(id)).toBe(false);
    }
  });

  it('supports streamed multipart upload, assembly and download on LocalDiskStorageService', async () => {
    const rootDir = await mkdtemp(join(tmpdir(), 'cardien-local-mpu-'));
    const localStorage = new LocalDiskStorageService({ rootDir });
    const localApp = createApp({
      db: handle.db,
      storage: localStorage,
      kv: new MemoryKvStore({ now: () => nowMs }),
      now: () => nowMs,
      env: { NODE_ENV: 'production', SITE_ORIGIN: ORIGIN, IP_RATE_LIMIT: 500 },
    });
    try {
      const owner = await login('super_admin', 1);
      const part1 = Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(PART - 9, 0x20)]);
      const part2 = Buffer.concat([Buffer.alloc(5 * MiB, 0x21), Buffer.from('\n%%EOF\n')]);
      const totalBytes = part1.byteLength + part2.byteLength;
      const sha256 = createHash('sha256').update(part1).update(part2).digest('hex');

      const presignRes = await post(owner.cookie, 'presign', {
        purpose: 'attachment',
        mimeType: 'application/pdf',
        sizeBytes: totalBytes,
        sha256,
        visibility: 'public',
        filename: 'manual.pdf',
        allowMultipart: true,
      }, localApp);
      expect(presignRes.status).toBe(200);
      const { mediaId, multipart } = (await presignRes.json() as {
        data: { mediaId: string; multipart: { partSize: number; partCount: number } };
      }).data;
      expect(multipart).toEqual({ partSize: PART, partCount: 2 });

      const partUrlsRes = await post(owner.cookie, 'multipart/part-url', {
        mediaId,
        partNumbers: [1, 2],
      }, localApp);
      expect(partUrlsRes.status).toBe(200);
      const partUrls = (await partUrlsRes.json() as {
        data: { parts: Array<{ partNumber: number; uploadUrl: string; headers?: Record<string, string> }> };
      }).data.parts;

      const etags: Array<{ partNumber: number; etag: string }> = [];
      for (const [idx, buf] of [[0, part1], [1, part2]] as const) {
        const putRes = await localApp.request(ORIGIN + partUrls[idx]!.uploadUrl, {
          method: 'PUT',
          headers: {
            Origin: ORIGIN,
            'Sec-Fetch-Site': 'same-origin',
            'EO-Connecting-IP': '203.0.113.60',
            'Content-Length': String(buf.byteLength),
            ...(partUrls[idx]!.headers ?? {}),
          },
          body: buf,
        });
        expect(putRes.status).toBe(200);
        const etag = putRes.headers.get('etag');
        expect(etag).toBeTruthy();
        etags.push({ partNumber: idx + 1, etag: etag! });
      }

      const compRes = await post(owner.cookie, 'complete', {
        mediaId,
        parts: etags,
      }, localApp);
      expect(compRes.status).toBe(200);
      const done = (await compRes.json() as { data: { status: string; url: string } }).data;
      expect(done.status).toBe('approved');

      const dl = await localApp.request(ORIGIN + done.url, {
        headers: { 'EO-Connecting-IP': '203.0.113.60' },
      });
      expect(dl.status).toBe(200);
      const dlBytes = new Uint8Array(await dl.arrayBuffer());
      expect(dlBytes.byteLength).toBe(totalBytes);
      expect(createHash('sha256').update(dlBytes).digest('hex')).toBe(sha256);

      // Multipart temp dir must be removed after completion.
      const mpRemaining = await readdir(join(rootDir, 'quarantine', '.multipart')).catch(() => []);
      expect(mpRemaining).toEqual([]);
    } finally {
      await rm(rootDir, { recursive: true, force: true });
    }
  });

  it('R2StorageService issues S3 CreateMultipartUpload, presigned UploadPart, CompleteMultipartUpload and idempotent Abort', async () => {
    const sent: unknown[] = [];
    const mockS3 = {
      send: vi.fn(async (cmd: unknown) => {
        sent.push(cmd);
        if (cmd instanceof CreateMultipartUploadCommand) {
          return { UploadId: 's3-upload-id-001' };
        }
        if (cmd instanceof CompleteMultipartUploadCommand) {
          return { ETag: '"merged-2"' };
        }
        if (cmd instanceof AbortMultipartUploadCommand) {
          const err = new Error('The specified upload does not exist.');
          err.name = 'NoSuchUpload';
          throw err;
        }
        return {};
      }),
    } as unknown as S3Client;

    // Presign client uses real S3Client signing; internal client calls mockS3 via s3Client override?
    // When s3Client is provided, R2StorageService uses it for both; create a real service for presign check too.
    const r2Mock = new R2StorageService({
      endpoint: 'https://img.example.test',
      bucket: 'media-bucket',
      accessKeyId: 'AKIAEXAMPLE',
      secretAccessKey: 'SECRETEXAMPLE',
      s3Client: mockS3,
    });

    const created = await r2Mock.createMultipartUpload({
      key: 'quarantine/2027/01/clip.mp4',
      contentType: 'video/mp4',
      contentLength: 795_156_698,
    });
    expect(created).toEqual({ key: 'quarantine/2027/01/clip.mp4', uploadId: 's3-upload-id-001' });
    expect(sent[0]).toBeInstanceOf(CreateMultipartUploadCommand);
    expect((sent[0] as CreateMultipartUploadCommand).input).toMatchObject({
      Bucket: 'media-bucket',
      Key: 'quarantine/2027/01/clip.mp4',
      ContentType: 'video/mp4',
    });

    await r2Mock.completeMultipartUpload('quarantine/2027/01/clip.mp4', 's3-upload-id-001', [
      { partNumber: 2, etag: '"e2"' },
      { partNumber: 1, etag: '"e1"' },
    ]);
    expect(sent[1]).toBeInstanceOf(CompleteMultipartUploadCommand);
    expect((sent[1] as CompleteMultipartUploadCommand).input).toEqual({
      Bucket: 'media-bucket',
      Key: 'quarantine/2027/01/clip.mp4',
      UploadId: 's3-upload-id-001',
      MultipartUpload: {
        Parts: [
          { PartNumber: 1, ETag: '"e1"' },
          { PartNumber: 2, ETag: '"e2"' },
        ],
      },
    });

    // NoSuchUpload during abort is treated as idempotent success.
    await expect(
      r2Mock.abortMultipartUpload('quarantine/2027/01/clip.mp4', 's3-upload-id-001'),
    ).resolves.toBeUndefined();

    // Real S3 presigner binds uploadId, partNumber, and content-length+host headers onto public endpoint.
    const r2RealSign = new R2StorageService({
      endpoint: 'https://img.example.test',
      internalEndpoint: 'http://127.0.0.1:9000',
      bucket: 'media-bucket',
      accessKeyId: 'AKIAEXAMPLE',
      secretAccessKey: 'SECRETEXAMPLE',
    });
    const signed = await r2RealSign.createPresignedUploadPartUrl({
      key: 'quarantine/2027/01/clip.mp4',
      uploadId: 's3-upload-id-001',
      partNumber: 48,
      contentLength: 6_628_314,
      expiresInSec: 300,
    });
    const parsedUrl = new URL(signed.uploadUrl);
    expect(parsedUrl.origin).toBe('https://img.example.test');
    expect(parsedUrl.pathname).toBe('/media-bucket/quarantine/2027/01/clip.mp4');
    expect(parsedUrl.searchParams.get('uploadId')).toBe('s3-upload-id-001');
    expect(parsedUrl.searchParams.get('partNumber')).toBe('48');
    expect(parsedUrl.searchParams.get('X-Amz-SignedHeaders')).toBe('content-length;host');
    expect(parsedUrl.searchParams.get('X-Amz-Expires')).toBe('300');
    expect(signed.headers).toEqual({});
  });
});
