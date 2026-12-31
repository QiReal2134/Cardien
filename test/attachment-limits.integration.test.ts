import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { createApp } from '@server/app';
import { createPgliteDb, type PgliteDbHandle } from '@server/db/client';
import { mediaAssets, sessions, users } from '@server/db/schema';
import { MemoryKvStore } from '@server/services/cache-kv';
import { randomId, randomToken, sha256Hex } from '@server/services/password';
import { MemoryStorageService } from '@server/services/storage-r2';
import { ALL_PERMISSIONS, DEFAULT_USER_PERMISSIONS } from '@shared/permissions';

const ORIGIN = 'https://wall.school.test';
const MiB = 1024 * 1024;
const storage = new MemoryStorageService();
let handle: PgliteDbHandle;
let app: ReturnType<typeof createApp>;

beforeAll(async () => {
  handle = await createPgliteDb({ applySchema: true });
  app = createApp({
    db: handle.db,
    storage,
    kv: new MemoryKvStore(),
    env: { NODE_ENV: 'production', SITE_ORIGIN: ORIGIN, IP_RATE_LIMIT: 500 },
  });
});

afterAll(async () => { await handle?.close(); });

async function login(role: 'user' | 'admin' | 'super_admin', level: number) {
  const id = randomId('u');
  await handle.db.insert(users).values({
    id, username: id, name: id, passwordHash: 'unused', role, level,
    permissions: role === 'user' ? DEFAULT_USER_PERMISSIONS : ALL_PERMISSIONS,
  });
  const token = randomToken();
  await handle.db.insert(sessions).values({
    id: randomId('s'), userId: id, tokenHash: sha256Hex(token),
    expiresAt: new Date(Date.now() + 2 * 3600_000),
  });
  return { id, cookie: `cardien_session=${token}` };
}

function post(cookie: string, endpoint: 'presign' | 'complete', body: unknown, target = app) {
  return target.request(`${ORIGIN}/api/upload/${endpoint}`, {
    method: 'POST',
    headers: {
      Cookie: cookie, Origin: ORIGIN, 'Sec-Fetch-Site': 'same-origin',
      'Content-Type': 'application/json', 'EO-Connecting-IP': '203.0.113.50',
    },
    body: JSON.stringify(body),
  });
}

const attachment = { purpose: 'attachment', mimeType: 'application/pdf', sha256: 'a'.repeat(64) };

describe('attachment size by authenticated user', () => {
  it.each([
    ['user', 1, 50],
    ['user', 2, 100],
    ['user', 3, 150],
    ['user', 4, 200],
    ['user', 5, 300],
    ['user', 6, 400],
    ['admin', 2, 100],
    ['super_admin', 1, 1024],
  ] as const)('%s Lv%i accepts %i MiB and rejects the next byte', async (role, level, limit) => {
    const { cookie } = await login(role, level);
    const sizeBytes = limit * MiB;
    const allowed = await post(cookie, 'presign', { ...attachment, sizeBytes });
    expect(allowed.status).toBe(200);
    expect(await allowed.json()).toMatchObject({ data: { status: 'quarantine' } });

    const rejected = await post(cookie, 'presign', { ...attachment, sizeBytes: sizeBytes + 1 });
    expect(rejected.status).toBe(400);
    const label = limit === 1024 ? '1 GB' : `${limit} MB`;
    expect(await rejected.json()).toMatchObject({ error: { message: `单文件不能超过 ${label}` } });
  });

  it('ignores client role and level fields even for audio or video with default purpose', async () => {
    const { cookie } = await login('user', 1);
    for (const mimeType of ['audio/mpeg', 'video/mp4']) {
      const response = await post(cookie, 'presign', {
        mimeType, sha256: attachment.sha256, sizeBytes: 51 * MiB, role: 'super_admin', level: 6,
      });
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: { message: '单文件不能超过 50 MB' } });
    }
  });

  it('keeps the image limit for the owner even with attachment purpose', async () => {
    const { cookie } = await login('super_admin', 1);
    const image = { ...attachment, mimeType: 'image/png' };
    expect((await post(cookie, 'presign', { ...image, sizeBytes: 5 * MiB })).status).toBe(200);
    const rejected = await post(cookie, 'presign', { ...image, sizeBytes: 5 * MiB + 1 });
    expect(rejected.status).toBe(400);
    expect(await rejected.json()).toMatchObject({ error: { message: '单张图片不能超过 5 MB' } });
  });

  it('reserves space during a slow upload and reclaims abandoned attachments later than images', async () => {
    let now = Date.now();
    const { cookie } = await login('user', 6);
    const other = await login('user', 1);
    const [{ total }] = await handle.db.select({
      total: sql<number>`coalesce(sum(${mediaAssets.sizeBytes}), 0)::bigint`,
    }).from(mediaAssets);
    const slow = createApp({
      db: handle.db, storage, kv: new MemoryKvStore(), now: () => now,
      env: {
        NODE_ENV: 'production', SITE_ORIGIN: ORIGIN, IP_RATE_LIMIT: 500,
        MEDIA_MAX_TOTAL_BYTES: Number(total) + 400 * MiB + 512,
      },
    });
    const reserve = (by: string, sizeBytes: number, mimeType = attachment.mimeType) =>
      post(by, 'presign', { ...attachment, mimeType, sizeBytes }, slow);
    const video = await reserve(cookie, 400 * MiB, 'video/mp4');
    const image = await reserve(cookie, 512, 'image/png');
    expect([video.status, image.status]).toEqual([200, 200]);
    const videoKey = (await video.json() as { data: { r2Key: string } }).data.r2Key;
    const imageKey = (await image.json() as { data: { r2Key: string } }).data.r2Key;
    storage.putTestObject(videoKey, 'uploading');
    storage.putTestObject(imageKey, 'abandoned');
    now += 15 * 60_000;
    expect((await reserve(other.cookie, 50 * MiB)).status).toBe(429);
    expect(storage.hasObject(videoKey)).toBe(true);
    expect(storage.hasObject(imageKey)).toBe(false);
    now += 60 * 60_000;
    expect((await reserve(other.cookie, 50 * MiB)).status).toBe(200);
    expect(storage.hasObject(videoKey)).toBe(false);
  });

  it('keeps the attachment verification lock past two minutes and permits retry after a failed copy', async () => {
    const { cookie } = await login('user', 2);
    const bytes = Buffer.from('%PDF-1.4\n%%EOF\n');
    const response = await post(cookie, 'presign', { ...attachment, sizeBytes: bytes.length, sha256: sha256Hex(bytes) });
    const { data } = await response.json() as { data: { mediaId: string; r2Key: string } };
    const media = eq(mediaAssets.id, data.mediaId);
    storage.putTestObject(data.r2Key, bytes, attachment.mimeType);
    const verify = () => post(cookie, 'complete', { mediaId: data.mediaId });
    await handle.db.update(mediaAssets).set({
      modProvider: 'processing', updatedAt: new Date(Date.now() - 3 * 60_000),
    }).where(media);
    expect((await verify()).status).toBe(409);
    await handle.db.update(mediaAssets).set({ updatedAt: new Date(Date.now() - 10 * 60_000) }).where(media);
    const copy = vi.spyOn(storage, 'promoteFromQuarantine').mockRejectedValueOnce(new Error('temporary copy failure'));
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect((await verify()).status).toBe(500);
      expect(storage.hasObject(data.r2Key)).toBe(true);
      expect((await verify()).status).toBe(200);
      expect(copy).toHaveBeenCalledTimes(2);
    } finally {
      copy.mockRestore();
      log.mockRestore();
    }
  });

  it('rejects a stored attachment larger than its reserved size even within the level limit', async () => {
    const { cookie } = await login('user', 6);
    const bytes = Buffer.from('%PDF-1.4\n%%EOF\n');
    const presign = await post(cookie, 'presign', {
      ...attachment, sizeBytes: bytes.byteLength - 1, sha256: sha256Hex(bytes),
    });
    expect(presign.status).toBe(200);
    const { data } = await presign.json() as { data: { mediaId: string; r2Key: string } };
    storage.putTestObject(data.r2Key, bytes, attachment.mimeType);
    const rejected = await post(cookie, 'complete', { mediaId: data.mediaId });
    expect(rejected.status).toBe(400);
    expect(storage.hasObject(data.r2Key)).toBe(false);
  });

  it.each([1, 2])('rechecks the current Lv%i limit when completing a 51 MiB upload', async (level) => {
    const { id, cookie } = await login('user', 2);
    // Store only the PDF header and reuse a single chunk for the full verification stream.
    const header = Buffer.from('%PDF-1.4\n%%EOF\n');
    const chunk = new Uint8Array(MiB);
    chunk.set(header);
    const chunks = Array<Uint8Array>(51).fill(chunk);
    const sizeBytes = chunks.length * chunk.byteLength;
    const digest = createHash('sha256');
    for (const part of chunks) digest.update(part);
    const sha256 = digest.digest('hex');
    const presign = await post(cookie, 'presign', { ...attachment, sizeBytes, sha256 });
    expect(presign.status).toBe(200);
    const { data } = await presign.json() as { data: { mediaId: string; r2Key: string } };
    if (level === 1) await handle.db.update(users).set({ level }).where(eq(users.id, id));

    storage.putTestObject(data.r2Key, header, attachment.mimeType);
    Object.assign(storage, {
      async openObjectStream(key: string) {
        expect(key).toBe(data.r2Key);
        return new ReadableStream<Uint8Array>({
          start(controller) {
            for (const part of chunks) controller.enqueue(part);
            controller.close();
          },
        });
      },
    });
    try {
      const complete = await post(cookie, 'complete', { mediaId: data.mediaId });
      const [asset] = await handle.db.select().from(mediaAssets).where(eq(mediaAssets.id, data.mediaId));
      if (level === 1) {
        expect(complete.status).toBe(400);
        expect(await complete.json()).toMatchObject({
          error: { code: 'FILE_TOO_LARGE', message: '单文件不能超过 50 MB' },
        });
        expect(asset).toBeUndefined();
        expect(storage.hasObject(data.r2Key)).toBe(false);
      } else {
        expect(complete.status).toBe(200);
        expect(asset).toMatchObject({ status: 'approved', sizeBytes, sha256 });
      }
    } finally {
      Reflect.deleteProperty(storage, 'openObjectStream');
    }
  });
});
