import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { createApp } from '@server/app';
import { createPgliteDb, type PgliteDbHandle } from '@server/db/client';
import { blocks, contentReports, mediaAssets, posts, sessions, users } from '@server/db/schema';
import { createKvStore, MemoryKvStore } from '@server/services/cache-kv';
import { randomId, randomToken, sha256Hex } from '@server/services/password';
import { MemoryStorageService } from '@server/services/storage-r2';
import { createModerationService } from '@server/services/moderation';
import { STRICT_ANON_NEW_USER_POST_THRESHOLD } from '@shared/constants';
import { ADMIN_PERMISSIONS, DEFAULT_USER_PERMISSIONS } from '@shared/permissions';
import { GXSC_INSTALLED } from '@shared/plugins';

const ORIGIN = 'https://wall.school.test';
const TOKEN = 'a'.repeat(48);
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 1]);
let handle: PgliteDbHandle;
let app: ReturnType<typeof createApp>;
let storage: MemoryStorageService;
let authorCookie: string;
let moderatorCookie: string;
let authorId: string;
let moderatorId: string;

async function addUser(id: string, permissions: bigint, role: 'user' | 'admin' = 'user') {
  await handle.db.insert(users).values({
    id, username: id.replace(/[^a-z0-9_]/g, '_').slice(0, 32), name: id,
    passwordHash: 'unused', permissions, role, level: 1, exp: 0,
  });
  const token = randomToken();
  await handle.db.insert(sessions).values({
    id: randomId('s'), tokenHash: sha256Hex(token), userId: id,
    expiresAt: new Date(Date.now() + 3600_000), createdAt: new Date(),
  });
  return `cardien_session=${token}`;
}

async function req(path: string, cookie: string, body?: unknown) {
  const response = await app.request(`${ORIGIN}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      Cookie: cookie, Origin: ORIGIN, 'Sec-Fetch-Site': 'same-origin',
      'EO-Connecting-IP': '203.0.113.50',
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() as any };
}

beforeAll(async () => {
  handle = await createPgliteDb({ applySchema: true });
  storage = new MemoryStorageService();
  app = createApp({
    db: handle.db, storage, kv: new MemoryKvStore(),
    env: { NODE_ENV: 'production', SETUP_TOKEN: TOKEN, SITE_ORIGIN: ORIGIN, IP_RATE_LIMIT: 1000 },
  });
  const init = await req('/api/setup/initialize', '', {
    preset: 'legacy',
    adminUsername: 'admin', adminPassword: 'AdminPwd123!',
  });
  // Setup requires the token header; use a direct request for deterministic initialization.
  if (init.status !== 200) {
    const response = await app.request(`${ORIGIN}/api/setup/initialize`, {
      method: 'POST', headers: { Origin: ORIGIN, 'Sec-Fetch-Site': 'same-origin', 'EO-Connecting-IP': '198.51.100.80', 'Content-Type': 'application/json', 'x-setup-token': TOKEN },
      body: JSON.stringify({ preset: 'legacy', adminUsername: 'admin', adminPassword: 'AdminPwd123!' }),
    });
    expect(response.status).toBe(200);
  }
  authorId = 'review-author';
  moderatorId = 'review-moderator';
  // 站点不再预置板块：显式创建一个板块供测试发帖使用
  await handle.db.insert(blocks).values({
    id: 'b_discussion', slug: 'discussion', name: '讨论', description: '',
    isAnonymous: false, isPrivate: false, sortOrder: 1,
  });
  authorCookie = await addUser(authorId, DEFAULT_USER_PERMISSIONS);
  moderatorCookie = await addUser(moderatorId, ADMIN_PERMISSIONS, 'admin');
}, 60_000);

afterAll(async () => { await handle?.close(); });

describe('review regression fixes', () => {
  it('keeps counter updates atomic across independent store wrappers', async () => {
    const base = new MemoryKvStore();
    const a = createKvStore(base, undefined, handle.db);
    const b = createKvStore(base, undefined, handle.db);
    const values = await Promise.all(Array.from({ length: 20 }, (_, i) => (i % 2 ? a : b).incrWithTtl('atomic-test', 60)));
    expect([...values].sort((x, y) => x - y)).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
  });

  it('shows and approves private and selected pending posts', async () => {
    for (const visibility of ['private', 'selected'] as const) {
      const id = visibility === 'private' ? '900000000001' : '900000000002';
      await handle.db.insert(posts).values({ id, authorId, title: visibility, content: 'pending', visibility, status: 'pending' });
    }
    const queue = await req('/api/admin/review-queue?status=pending', moderatorCookie);
    const ids = queue.body.data.items.map((item: any) => item.id);
    expect(ids).toEqual(expect.arrayContaining(['900000000001', '900000000002']));
    for (const id of ['900000000001', '900000000002']) {
      const result = await req('/api/admin/post-status', moderatorCookie, { id, action: 'approve' });
      expect(result.status).toBe(200);
    }
  });

  it('excludes private and selected posts from public profile statistics', async () => {
    await handle.db.insert(posts).values([
      { id: '900000000011', authorId, title: 'public', content: 'x', visibility: 'public', status: 'published', likeCount: 2 },
      { id: '900000000012', authorId, title: 'private', content: 'x', visibility: 'private', status: 'published', likeCount: 8 },
      { id: '900000000013', authorId, title: 'selected', content: 'x', visibility: 'selected', status: 'published', likeCount: 10 },
    ]);
    const profile = await req(`/api/user/profile?id=${authorId}`, moderatorCookie);
    expect(profile.body.data.stats).toEqual({ posts: 1, likes: 2 });
  });

  it('counts only open reports toward the auto-fold threshold', async () => {
    await handle.db.insert(posts).values({ id: '900000000021', authorId, title: 'report', content: 'x', visibility: 'public', status: 'published' });
    for (let i = 0; i < 3; i++) {
      const cookie = await addUser(`report-old-${i}`, DEFAULT_USER_PERMISSIONS);
      expect((await req('/api/report', cookie, { targetType: 'post', targetId: '900000000021', reasonCode: 'spam' })).status).toBe(200);
    }
    await handle.db.update(contentReports).set({ status: 'resolved' }).where(eq(contentReports.targetId, '900000000021'));
    await handle.db.update(posts).set({ status: 'published' }).where(eq(posts.id, '900000000021'));
    const cookie = await addUser('report-new', DEFAULT_USER_PERMISSIONS);
    const result = await req('/api/report', cookie, { targetType: 'post', targetId: '900000000021', reasonCode: 'spam' });
    expect(result.body.data.reportCount).toBe(1);
    const [target] = await handle.db.select().from(posts).where(eq(posts.id, '900000000021'));
    expect(target.status).toBe('published');
  });

  it('enforces upload quota when two presigns race at 29 uploads', async () => {
    const uploaderId = 'quota-user';
    const cookie = await addUser(uploaderId, DEFAULT_USER_PERMISSIONS);
    for (let i = 0; i < 29; i++) {
      await handle.db.insert(mediaAssets).values({
        id: `quota-${i}`, uploaderId, r2Key: `approved/public/quota-${i}.png`,
        sha256: i.toString(16).padStart(64, '0'), mimeType: 'image/png', sizeBytes: 100,
        visibility: 'public', status: 'approved',
      });
    }
    const upload = (i: number) => req('/api/upload/presign', cookie, {
      sha256: (100 + i).toString(16).padStart(64, '0'), mimeType: 'image/png', sizeBytes: 100, visibility: 'public',
    });
    const results = await Promise.all([upload(0), upload(1)]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 429]);
    const rows = await handle.db.select().from(mediaAssets).where(eq(mediaAssets.uploaderId, uploaderId));
    expect(rows).toHaveLength(30);
  });

  it('sends unreadable uploaded objects to review instead of approving them', async () => {
    const uploaderId = 'read-fail-user';
    const cookie = await addUser(uploaderId, DEFAULT_USER_PERMISSIONS);
    await handle.db.insert(mediaAssets).values({
      id: 'read-fail-media', uploaderId, r2Key: 'quarantine/missing.png', sha256: 'f'.repeat(64),
      mimeType: 'image/png', sizeBytes: 100, visibility: 'public', status: 'quarantine',
    });
    storage.putTestObject('quarantine/missing.png', PNG);
    const readSpy = vi.spyOn(storage, 'getObjectBytes').mockResolvedValue(null);
    const result = await req('/api/upload/complete', cookie, { mediaId: 'read-fail-media' });
    readSpy.mockRestore();
    expect(result.status).toBe(200);
    expect(result.body.data.status).toBe('review');
  });

  it('never misjudges a real image as "not an image" when the magic-bytes read fails', async () => {
    const uploaderId = 'magic-fail-user';
    const cookie = await addUser(uploaderId, DEFAULT_USER_PERMISSIONS);
    await handle.db.insert(mediaAssets).values({
      id: 'magic-fail-media', uploaderId, r2Key: 'quarantine/magic-fail.png', sha256: 'a'.repeat(64),
      mimeType: 'image/png', sizeBytes: PNG.length, visibility: 'public', status: 'quarantine',
    });
    storage.putTestObject('quarantine/magic-fail.png', PNG);

    // 存储层抖动：头部 Range 读取失败，且兜底读取也拿不到字节
    const inspectSpy = vi.spyOn(storage, 'inspectObjectMagicBytes').mockResolvedValue({
      valid: false, detectedMime: null, failureKind: 'storage', reason: 'ECONNRESET', headerHex: '',
    });
    const readSpy = vi.spyOn(storage, 'getObjectBytes').mockResolvedValue(null);
    const result = await req('/api/upload/complete', cookie, { mediaId: 'magic-fail-media' });
    inspectSpy.mockRestore();
    readSpy.mockRestore();

    expect(result.status).toBe(200);
    expect(result.body.data.status).toBe('review');
    expect(result.body.error).toBeUndefined();
    // 关键：读不到 ≠ 不是图片，隔离对象必须保留，不能被误删
    expect(storage.hasObject('quarantine/magic-fail.png')).toBe(true);
    const [row] = await handle.db.select().from(mediaAssets).where(eq(mediaAssets.id, 'magic-fail-media'));
    expect(row.status).toBe('review');
    expect(row.modProvider).toBe('object_read_failed');
  });

  it('recovers a real image via fallback read when the Range header read fails', async () => {
    const uploaderId = 'magic-recover-user';
    const cookie = await addUser(uploaderId, DEFAULT_USER_PERMISSIONS);
    await handle.db.insert(mediaAssets).values({
      id: 'magic-recover-media', uploaderId, r2Key: 'quarantine/magic-recover.png', sha256: 'b'.repeat(64),
      mimeType: 'image/png', sizeBytes: PNG.length, visibility: 'public', status: 'quarantine',
    });
    storage.putTestObject('quarantine/magic-recover.png', PNG);

    const inspectSpy = vi.spyOn(storage, 'inspectObjectMagicBytes').mockResolvedValue({
      valid: false, detectedMime: null, failureKind: 'storage', reason: 'Range not supported', headerHex: '',
    });
    const result = await req('/api/upload/complete', cookie, { mediaId: 'magic-recover-media' });
    inspectSpy.mockRestore();

    expect(result.status).toBe(200);
    expect(result.body.data.status).toBe('approved');
  });

  it('reports an incomplete upload instead of "not an image" when the object is missing', async () => {
    const uploaderId = 'magic-missing-user';
    const cookie = await addUser(uploaderId, DEFAULT_USER_PERMISSIONS);
    await handle.db.insert(mediaAssets).values({
      id: 'magic-missing-media', uploaderId, r2Key: 'quarantine/never-uploaded.png', sha256: 'c'.repeat(64),
      mimeType: 'image/png', sizeBytes: 100, visibility: 'public', status: 'quarantine',
    });
    const result = await req('/api/upload/complete', cookie, { mediaId: 'magic-missing-media' });
    expect(result.status).toBe(400);
    expect(result.body.error?.code).toBe('MEDIA_NOT_READY');
    expect(result.body.error?.code).not.toBe('INVALID_MAGIC_BYTES');
  });

  it('still hard-rejects genuinely disguised SVG payloads and deletes them', async () => {
    const uploaderId = 'magic-svg-user';
    const cookie = await addUser(uploaderId, DEFAULT_USER_PERMISSIONS);
    const svgBytes = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>');
    await handle.db.insert(mediaAssets).values({
      id: 'magic-svg-media', uploaderId, r2Key: 'quarantine/evil.webp', sha256: 'd'.repeat(64),
      mimeType: 'image/webp', sizeBytes: svgBytes.length, visibility: 'public', status: 'quarantine',
    });
    storage.putTestObject('quarantine/evil.webp', svgBytes, 'image/webp');

    const result = await req('/api/upload/complete', cookie, { mediaId: 'magic-svg-media' });
    expect(result.status).toBe(400);
    expect(result.body.error?.code).toBe('INVALID_MAGIC_BYTES');
    expect(storage.hasObject('quarantine/evil.webp')).toBe(false);
    const rows = await handle.db.select().from(mediaAssets).where(eq(mediaAssets.id, 'magic-svg-media'));
    expect(rows).toHaveLength(0);
  });

  it('campus moderation publishes course notices and study comments but holds mixed promotions', async () => {
    const student = 'course-author';
    const cookie = await addUser(student, DEFAULT_USER_PERMISSIONS);
    // Exercise the site's default policy with a regular member past the new-user hold.
    await handle.db.insert(posts).values(Array.from({ length: STRICT_ANON_NEW_USER_POST_THRESHOLD }, (_, i) => ({
      id: `course-history-${i}`, authorId: student, title: '自习安排', content: '图书馆', status: 'published' as const,
    })));
    const post = await req('/api/post', cookie, {
      block: 'discussion', title: '线代考试', content: '明天 13:30-15:20 在101教室考试',
    });
    expect(post.body.data).toMatchObject({ status: 'published', needsReview: false });
    const comment = (content: string) => req('/api/post/comments', cookie, { postId: post.body.data.id, content });
    expect((await comment('考完一起刷单词吗？')).body.data.status).toBe('published');
    expect((await comment('考完一起刷单词吗？另招兼职刷单日结')).body.data.status).toBe('pending');
  });

  it('campus moderation delivers only the corrected private message after a rejected promotion', async () => {
    const sender = 'course-sender';
    const cookie = await addUser(sender, DEFAULT_USER_PERMISSIONS);
    const send = (content: string) => req('/api/messages', cookie, { toUserId: authorId, content });
    const text = '你参加微积分竞赛吗？';
    expect(await send(text + '加我 vx：test_id')).toMatchObject({
      status: 400, body: { error: { code: 'CONTENT_BLOCKED' } },
    });
    expect((await send(text)).status).toBe(201);
    const thread = await req(`/api/messages/with/${sender}`, authorCookie);
    expect(thread.body.data.items).toMatchObject([{ content: text }]);
  });

  it('lists all candidates when a private-message recipient nickname is not unique', async () => {
    const cookie = await addUser('dm-sender', DEFAULT_USER_PERMISSIONS);
    await handle.db.update(users).set({ name: 'DuplicateNick' }).where(eq(users.id, authorId));
    await handle.db.update(users).set({ name: 'DuplicateNick' }).where(eq(users.id, moderatorId));
    const result = await req('/api/messages', cookie, { toAccount: 'DuplicateNick', content: 'hello' });
    expect(result.status).toBe(409);
    const candidates = (result.body.error?.details as { candidates?: Array<{ id: string }> } | undefined)
      ?.candidates;
    expect(Array.isArray(candidates)).toBe(true);
    expect(candidates!.length).toBeGreaterThanOrEqual(2);
    expect(candidates!.some((c) => c.id === authorId)).toBe(true);
  });

  it('recounts parent comments after a published comment is rejected', async () => {
    await handle.db.insert(posts).values([
      { id: '900000000031', authorId, title: 'parent', content: 'x', visibility: 'public', status: 'published', commentCount: 1 },
      { id: '900000000032', authorId, parentId: '900000000031', title: '', content: 'comment', visibility: 'public', status: 'published' },
    ]);
    const result = await req('/api/admin/post-status', moderatorCookie, { id: '900000000032', action: 'reject' });
    expect(result.status).toBe(200);
    const [parent] = await handle.db.select().from(posts).where(eq(posts.id, '900000000031'));
    expect(parent.commentCount).toBe(0);
  });

  it.skipIf(!GXSC_INSTALLED)('registers chat moderation with waitUntil when available', async () => {
    const moderation = createModerationService();
    vi.spyOn(moderation, 'moderateChatAsync').mockResolvedValue({ shouldRecall: false } as any);
    const pending: Promise<unknown>[] = [];
    const appWithBackground = createApp({
      db: handle.db, storage, kv: new MemoryKvStore(), moderation,
      env: { NODE_ENV: 'production', SETUP_TOKEN: TOKEN, SITE_ORIGIN: ORIGIN, IP_RATE_LIMIT: 1000 },
      waitUntil: (task) => pending.push(task),
    });
    const response = await appWithBackground.request(`${ORIGIN}/api/chat/messages`, {
      method: 'POST', headers: { Cookie: authorCookie, Origin: ORIGIN, 'Sec-Fetch-Site': 'same-origin', 'EO-Connecting-IP': '198.51.100.81', 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'ordinary chat message' }),
    });
    expect(response.status).toBe(200);
    expect(pending).toHaveLength(1);
    await pending[0];
  });

  it('resolves selected visibility by student ID and does not count author views', async () => {
    const created = await req('/api/post', authorCookie, {
      title: 'selected by student id', content: 'visible to moderator', visibility: 'selected',
      allowedUserIds: [moderatorId], blockId: 'b_discussion',
    });
    expect(created.status).toBe(200);
    const postId = created.body.data.post.id;
    const [allow] = await handle.db.select().from((await import('@server/db/schema')).postVisibilityAllow)
      .where(eq((await import('@server/db/schema')).postVisibilityAllow.postId, postId));
    expect(allow.userId).toBe(moderatorId);
    await handle.db.update(posts).set({ status: 'published' }).where(eq(posts.id, postId));
    expect((await req(`/api/post?id=${postId}`, authorCookie)).status).toBe(200);
    const [post] = await handle.db.select().from(posts).where(eq(posts.id, postId));
    expect(post.viewCount).toBe(0);
  });
});
