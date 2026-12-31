import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { createApp } from '@server/app';
import { createPgliteDb, type PgliteDbHandle } from '@server/db/client';
import { mediaAssets, posts, sessions, users } from '@server/db/schema';
import { MemoryKvStore } from '@server/services/cache-kv';
import { randomId, randomToken, sha256Hex } from '@server/services/password';
import { MemoryStorageService } from '@server/services/storage-r2';
import { ALL_PERMISSIONS, DEFAULT_USER_PERMISSIONS } from '@shared/permissions';

const origin = 'https://review.example.test';
const storage = new MemoryStorageService();
const pdf = Buffer.from('%PDF-1.4\n%%EOF\n');
const MiB = 1024 ** 2;
let handle: PgliteDbHandle;
let app: ReturnType<typeof createApp>;
let cookie: string;

beforeAll(async () => {
  handle = await createPgliteDb({ applySchema: true });
  app = createApp({
    db: handle.db, storage, kv: new MemoryKvStore(),
    env: { NODE_ENV: 'production', SITE_ORIGIN: origin, IP_RATE_LIMIT: 500 },
  });
  await handle.db.insert(users).values([
    { id: 'author', username: 'author', name: 'Author', passwordHash: 'unused', permissions: DEFAULT_USER_PERMISSIONS },
    { id: 'owner', username: 'owner', name: 'Owner', passwordHash: 'unused', permissions: ALL_PERMISSIONS, role: 'super_admin' },
  ]);
  const token = randomToken();
  await handle.db.insert(sessions).values({
    id: randomId('s'), userId: 'owner', tokenHash: sha256Hex(token), expiresAt: new Date(Date.now() + 3600_000),
  });
  cookie = `cardien_session=${token}`;
});

afterEach(() => {
  vi.restoreAllMocks();
  storage.clear();
});
afterAll(async () => { await handle?.close(); });

async function pending(id: string, bytes: Buffer, sizeBytes = bytes.byteLength, isImage = false) {
  const r2Key = `quarantine/${id}.${isImage ? 'png' : 'pdf'}`;
  const mimeType = isImage ? 'image/png' : 'application/pdf';
  storage.putTestObject(r2Key, bytes, mimeType);
  await handle.db.insert(mediaAssets).values({
    id, uploaderId: 'author', r2Key, sha256: 'a'.repeat(64), status: 'review',
    modProvider: 'object_read_failed', mediaKind: isImage ? 'image' : 'file', mimeType, sizeBytes,
  });
  await handle.db.insert(posts).values({
    id, authorId: 'author', title: 'Attachment', content: 'pending', status: 'pending', mediaIds: [id],
  });
  return r2Key;
}

async function approve(id: string) {
  const response = await app.request(`${origin}/api/admin/post-status`, {
    method: 'POST',
    headers: {
      Cookie: cookie, Origin: origin, 'Sec-Fetch-Site': 'same-origin',
      'Content-Type': 'application/json', 'EO-Connecting-IP': '203.0.113.55',
    },
    body: JSON.stringify({ id, action: 'approve' }),
  });
  expect(response.status).toBe(200);
  const { data } = await response.json() as { data: { status: string; pendingMediaCount: number } };
  const [asset] = await handle.db.select().from(mediaAssets).where(eq(mediaAssets.id, id));
  return { data, asset };
}

it('streams and publishes a PDF above 50 MiB for an uploader raised to Lv2 by experience', async () => {
  const id = '900000010001';
  await handle.db.update(users).set({ level: 1, exp: 50 }).where(eq(users.id, 'author'));
  try {
    const bytes = Buffer.alloc(50 * MiB + 1, 32);
    pdf.copy(bytes);
    const key = await pending(id, bytes);
    const buffered = vi.spyOn(storage, 'getObjectBytes');
    const { data, asset } = await approve(id);
    expect(data).toMatchObject({ status: 'published', pendingMediaCount: 0 });
    expect(asset).toMatchObject({
      status: 'approved', mimeType: 'application/pdf', sizeBytes: bytes.length, sha256: sha256Hex(bytes),
    });
    expect(storage.hasObject(key)).toBe(false);
    expect(storage.hasObject(asset.r2Key)).toBe(true);
    expect(buffered).not.toHaveBeenCalled();
  } finally {
    // GXSC persists a level increase on publication. Restore both inputs to the next quota check.
    await handle.db.update(users).set({ level: 1, exp: 0 }).where(eq(users.id, 'author'));
  }
});

it('keeps the separate image limit when reviewing an oversized PNG', async () => {
  const id = '900000010005';
  const bytes = Buffer.alloc(5 * MiB + 1);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const key = await pending(id, bytes, bytes.length, true);
  const { data, asset } = await approve(id);
  expect(data.status).toBe('pending');
  expect(asset.status).toBe('blocked');
  expect(storage.hasObject(key)).toBe(false);
});

it('applies the uploader’s limit before reading even if the reviewer owns the site', async () => {
  const id = '900000010002';
  const key = await pending(id, pdf, 50 * MiB + 1);
  const stream = vi.spyOn(storage, 'openObjectStream');
  const { data, asset } = await approve(id);
  expect(data).toMatchObject({ status: 'pending', pendingMediaCount: 1 });
  expect(asset).toMatchObject({ status: 'blocked', modProvider: 'invalid_upload' });
  expect(stream).not.toHaveBeenCalled();
  expect(storage.hasObject(key)).toBe(false);
});

it('refuses stored files whose actual size differs from the reservation', async () => {
  const id = '900000010003';
  const key = await pending(id, pdf, pdf.length - 1);
  const { data, asset } = await approve(id);
  expect(data.status).toBe('pending');
  expect(asset).toMatchObject({ status: 'blocked', modProvider: 'invalid_upload' });
  expect(storage.hasObject(key)).toBe(false);
});

it('retains an unreadable attachment for another review attempt', async () => {
  const id = '900000010004';
  const key = await pending(id, pdf);
  vi.spyOn(storage, 'openObjectStream').mockResolvedValueOnce(null);
  const { data, asset } = await approve(id);
  expect(data.status).toBe('pending');
  expect(asset.status).toBe('review');
  expect(storage.hasObject(key)).toBe(true);
});
