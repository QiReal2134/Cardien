import { gunzipSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { createApp } from '@server/app';
import { createPgliteDb, type PgliteDbHandle } from '@server/db/client';
import { blocks, directMessages, ipAccessLogs, notifications, posts, sessions, users } from '@server/db/schema';
import { flushIpAccessLogs } from '@server/middleware/rate-limit';
import { MemoryKvStore } from '@server/services/cache-kv';
import { randomId, randomToken, sha256Hex } from '@server/services/password';
import { MemoryStorageService } from '@server/services/storage-r2';
import { ADMIN_PERMISSIONS, DEFAULT_USER_PERMISSIONS } from '@shared/permissions';
import { apiRequest, clearApiCache } from '@web/api/client';

const ORIGIN = 'https://perf.school.test';
const SETUP_TOKEN = 'p'.repeat(48);

let handle: PgliteDbHandle;
let app: ReturnType<typeof createApp>;
let aliceCookie = '';
let adminCookie = '';
const aliceId = 'u_perf_alice';
const bobId = 'u_perf_bob';
const adminId = 'u_perf_admin';

async function addUser(id: string, permissions: bigint, role: 'user' | 'super_admin' = 'user') {
  await handle.db.insert(users).values({
    id,
    username: id.replace(/[^a-z0-9_]/g, '_').slice(0, 32),
    name: id,
    passwordHash: 'unused',
    permissions,
    role,
    level: 2,
    exp: 100,
  });
  const token = randomToken();
  await handle.db.insert(sessions).values({
    id: randomId('s'),
    tokenHash: sha256Hex(token),
    userId: id,
    expiresAt: new Date(Date.now() + 3600_000),
    createdAt: new Date(),
  });
  return `cardien_session=${token}`;
}

async function req(
  path: string,
  opts: { method?: string; cookie?: string; headers?: Record<string, string>; body?: unknown; ip?: string } = {}
) {
  const method = opts.method ?? (opts.body !== undefined ? 'POST' : 'GET');
  const headers: Record<string, string> = {
    'EO-Connecting-IP': opts.ip ?? '198.51.100.77',
    ...(opts.cookie ? { Cookie: opts.cookie } : {}),
    ...(method !== 'GET' && method !== 'HEAD'
      ? { Origin: ORIGIN, 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json' }
      : {}),
    ...(opts.headers ?? {}),
  };
  return app.request(`${ORIGIN}${path}`, {
    method,
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
}

beforeAll(async () => {
  handle = await createPgliteDb({ applySchema: true });
  app = createApp({
    db: handle.db,
    kv: new MemoryKvStore(),
    storage: new MemoryStorageService(),
    env: {
      NODE_ENV: 'production',
      SETUP_TOKEN,
      SITE_ORIGIN: ORIGIN,
      IP_RATE_LIMIT: 1000,
    },
  });

  const init = await req('/api/setup/initialize', {
    method: 'POST',
    headers: { 'x-setup-token': SETUP_TOKEN },
    body: {
      siteName: '性能优化测试墙',
      preset: 'legacy',
      adminUsername: 'admin_perf',
      adminPassword: 'AdminPwd123!',
      loginWall: 'none',
    },
  });
  expect(init.status).toBe(200);

  aliceCookie = await addUser(aliceId, DEFAULT_USER_PERMISSIONS);
  await addUser(bobId, DEFAULT_USER_PERMISSIONS);
  adminCookie = await addUser(adminId, ADMIN_PERMISSIONS, 'super_admin');

  await handle.db.insert(blocks).values({
    id: 'b_perf',
    slug: 'general',
    name: '综合',
    description: '综合讨论区',
    isAnonymous: false,
    isPrivate: false,
    sortOrder: 1,
  });

  const now = new Date();
  await handle.db.insert(posts).values([
    {
      id: '800000000001',
      authorId: aliceId,
      blockId: 'b_perf',
      title: '置顶公告测试',
      content: '这是一篇较长的置顶公告内容，用于验证 gzip 压缩和 includePinned=0 过滤效果。'.repeat(15),
      visibility: 'public',
      isPinned: true,
      status: 'published',
      createdAt: new Date(now.getTime() - 86_400_000),
      updatedAt: now,
    },
    {
      id: '800000000002',
      authorId: bobId,
      blockId: 'b_perf',
      title: '普通文章测试',
      content: '这是一篇普通文章，验证推荐流裁剪、ETag 304 与单帖去重响应体。'.repeat(20),
      visibility: 'public',
      isPinned: false,
      likeCount: 100,
      status: 'published',
      createdAt: now,
      updatedAt: now,
    },
  ]);

  await handle.db.insert(notifications).values({
    id: 'ntf_perf_1',
    userId: aliceId,
    actorId: bobId,
    type: 'system',
    title: '欢迎消息',
    body: '测试未读计数聚合',
    isRead: false,
    createdAt: now,
  });
}, 60_000);

afterAll(async () => {
  await handle?.close();
});

describe('Bandwidth, Compression, ETag & Concurrency Optimizations', () => {
  it('orders explicit latest pages by publication, retaining pins on legacy feeds and hot searches', async () => {
    const read = async (url: string) => {
      const response = await req(url, { cookie: aliceCookie });
      expect(response.status).toBe(200);
      return (await response.json()).data;
    };
    for (const url of ['/api/post?limit=1', '/api/search?q=测试&sort=hot&limit=1']) {
      expect.soft((await read(url)).items[0].id, url).toBe('800000000001');
    }
    for (const url of ['/api/post?sort=latest&limit=1', '/api/search?q=测试&sort=latest&limit=1']) {
      expect((await read(url)).items[0].id).toBe('800000000002');
      const pin = (await read(url + '&offset=1')).items[0];
      expect(pin.id).toBe('800000000001');
      expect(pin.isPinned).toBe(true);
    }
  });

  it('compresses large JSON API responses with gzip when client sends Accept-Encoding: gzip', async () => {
    const rawRes = await req('/api/post?id=800000000002', { cookie: aliceCookie });
    expect(rawRes.status).toBe(200);
    const rawText = await rawRes.text();

    const gzRes = await req('/api/post?id=800000000002', {
      cookie: aliceCookie,
      headers: { 'Accept-Encoding': 'gzip' },
    });
    expect(gzRes.status).toBe(200);
    expect(gzRes.headers.get('content-encoding')).toBe('gzip');
    expect(gzRes.headers.get('vary')?.toLowerCase()).toContain('accept-encoding');

    const gzBuf = Buffer.from(await gzRes.arrayBuffer());
    expect(gzBuf.byteLength).toBeLessThan(Buffer.byteLength(rawText));
    const decoded = JSON.parse(gunzipSync(gzBuf).toString('utf8')) as {
      success: boolean;
      data: { id: string; post: { id: string }; content?: string };
    };
    expect(decoded.success).toBe(true);
    expect(decoded.data.id).toBe('800000000002');
    expect(decoded.data.post.id).toBe('800000000002');
    // Post body is not duplicated at top level
    expect(decoded.data.content).toBeUndefined();
  });

  it('skips gzip compression on BREACH-sensitive endpoints even with Accept-Encoding: gzip', async () => {
    const cases: Array<{ path: string; cookie: string }> = [
      { path: '/api/bootstrap', cookie: aliceCookie },
      { path: '/api/auth/get-session', cookie: aliceCookie },
      { path: '/api/admin/overview', cookie: adminCookie },
      { path: '/api/messages/unread', cookie: aliceCookie },
      { path: `/api/messages/with/${bobId}`, cookie: aliceCookie },
    ];

    for (const { path, cookie } of cases) {
      const res = await req(path, {
        cookie,
        headers: { 'Accept-Encoding': 'gzip' },
      });
      expect(res.status, `unexpected status for ${path}`).toBe(200);
      expect(res.headers.get('content-encoding'), `expected no gzip on ${path}`).toBeNull();
    }
  });

  it('sets proper Cache-Control headers: private no-cache for read APIs, public+CDN for config, no-store for sensitive paths', async () => {
    const cfg = await req('/api/config');
    expect(cfg.headers.get('cache-control')).toContain('public');
    expect(cfg.headers.get('cdn-cache-control')).toContain('public');

    const rec1 = await req('/api/recommend?includePinned=0', { cookie: aliceCookie });
    expect(rec1.status).toBe(200);
    expect(rec1.headers.get('cache-control')).toBe('private, no-cache');
    const etag = rec1.headers.get('etag');
    expect(etag).toMatch(/^W\/"/);
    const recJson = (await rec1.json()) as { data: { pinned: unknown[]; items: unknown[] } };
    expect(recJson.data.pinned).toEqual([]);
    expect(recJson.data.items.length).toBeGreaterThan(0);

    const rec304 = await req('/api/recommend?includePinned=0', {
      cookie: aliceCookie,
      headers: { 'If-None-Match': etag! },
    });
    expect(rec304.status).toBe(304);
    expect((await rec304.arrayBuffer()).byteLength).toBe(0);

    // Idle chat delta poll also returns stable ETag -> 304 Not Modified (0 bytes)
    const chat1 = await req('/api/chat/messages?room=public&limit=20', { cookie: aliceCookie });
    expect(chat1.status).toBe(200);
    const chatEtag = chat1.headers.get('etag');
    expect(chatEtag).toMatch(/^W\/"/);
    const chat304 = await req('/api/chat/messages?room=public&limit=20', {
      cookie: aliceCookie,
      headers: { 'If-None-Match': chatEtag! },
    });
    expect(chat304.status).toBe(304);
    expect((await chat304.arrayBuffer()).byteLength).toBe(0);

    const sess = await req('/api/auth/get-session', { cookie: aliceCookie });
    expect(sess.headers.get('cache-control')).toBe('no-store');

    const adminOv = await req('/api/admin/overview', { cookie: adminCookie });
    expect(adminOv.headers.get('cache-control')).toBe('no-store');
  });

  it('includes unreadMessages and unreadNotifications in /api/bootstrap without duplicating session.user', async () => {
    const res = await req('/api/bootstrap', { cookie: aliceCookie });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      user: { id: string } | null;
      session: { id: string; user?: unknown } | null;
      unreadMessages: number;
      unreadNotifications: number;
      blocks: Array<{ slug: string; postCount: number }>;
    };
    expect(body.user?.id).toBe(aliceId);
    expect(body.session?.user).toBeUndefined();
    expect(body.unreadNotifications).toBeGreaterThanOrEqual(1);
    expect(body.blocks.find((b) => b.slug === 'general')?.postCount).toBe(2);
  });

  it('supports incremental delta polling on GET /api/messages/with/:peerId?after=...&afterId=...', async () => {
    const t1 = new Date('2026-12-06T10:00:00.000Z');
    const t2 = new Date('2026-12-06T10:01:00.000Z');
    await handle.db.insert(directMessages).values([
      { id: 'dm_1', senderId: bobId, recipientId: aliceId, content: '第一条私信', isRead: false, createdAt: t1 },
      { id: 'dm_2', senderId: bobId, recipientId: aliceId, content: '第二条私信', isRead: false, createdAt: t2 },
    ]);

    const initial = await req(`/api/messages/with/${bobId}`, { cookie: aliceCookie });
    expect(initial.status).toBe(200);
    const initialBody = (await initial.json()) as { data: { items: Array<{ id: string; createdAt: string }> } };
    expect(initialBody.data.items.map((m) => m.id)).toEqual(['dm_1', 'dm_2']);

    // Polling with last message cursor returns empty delta
    const emptyDelta = await req(
      `/api/messages/with/${bobId}?after=${encodeURIComponent(t2.toISOString())}&afterId=dm_2`,
      { cookie: aliceCookie }
    );
    expect(emptyDelta.status).toBe(200);
    const emptyBody = (await emptyDelta.json()) as { data: { items: Array<{ id: string }> } };
    expect(emptyBody.data.items).toEqual([]);

    // Polling after dm_1 returns only dm_2
    const partialDelta = await req(
      `/api/messages/with/${bobId}?after=${encodeURIComponent(t1.toISOString())}&afterId=dm_1`,
      { cookie: aliceCookie }
    );
    const partialBody = (await partialDelta.json()) as { data: { items: Array<{ id: string }> } };
    expect(partialBody.data.items.map((m) => m.id)).toEqual(['dm_2']);
  });

  it('pages older DMs with tied timestamps and only reads delivered rows', async () => {
    const createdAt = new Date('2026-12-09T00:00:00Z');
    await handle.db.insert(directMessages).values(Array.from({ length: 101 }, (_, i) => ({
      id: 'history_' + String(i).padStart(3, '0'), senderId: bobId,
      recipientId: adminId, content: 'history', isRead: false, createdAt,
    })));
    const page = async (query = '') => {
      const res = await req('/api/messages/with/' + bobId + query, { cookie: adminCookie });
      expect(res.status).toBe(200);
      return (await res.json()).data;
    };
    const recent = await page();
    expect(recent.items).toHaveLength(100);
    expect(recent).toMatchObject({ hasMore: true, remainingUnread: 1 });
    expect(recent.items[0].id).toBe('history_001');
    const older = await page('?before=' + createdAt.toISOString() + '&beforeId=history_001');
    expect(older.items.map((m: { id: string }) => m.id)).toEqual(['history_000']);
    expect(older).toMatchObject({ hasMore: false, remainingUnread: 0 });
  });

  it('paginates 501 replies without losing a neighbouring root or reply names', async () => {
    const parentId = '800000000001';
    const rootId = 'c_10000000000000000000';
    const other = 'c_20000000000000000000';
    const fixture = { parentId, authorId: bobId, content: 'reply', status: 'published' as const };
    await handle.db.insert(posts).values([{ ...fixture, id: rootId, authorId: aliceId }, { ...fixture, id: other }]);
    const replyId = (i: number) => 'c_3' + String(i).padStart(19, '0');
    const targets: Record<number, string> = { 0: replyId(10), 10: replyId(110), 500: replyId(0) };
    await handle.db.insert(posts).values(Array.from({ length: 501 }, (_, i) => ({
      ...fixture, id: replyId(i), authorId: i === 110 ? adminId : bobId,
      rootCommentId: rootId, isAnonymous: i === 10,
      // Preview 0–9 and page 10–109 both refer to the first reply of the following page.
      replyToId: targets[i] ?? rootId,
      createdAt: new Date(1_700_000_000_000 + i),
    })));
    const get = async (query = '') => {
      const res = await req('/api/post/comments?postId=' + parentId + query, { cookie: aliceCookie });
      expect(res.status).toBe(200);
      return (await res.json()).data;
    };
    const initial = await get();
    expect(initial.items).toHaveLength(2);
    const root = initial.items.find((row: {id: string}) => row.id === rootId);
    const all = [...root.replies];
    let offset = root.nextReplyOffset;
    for (let n = 0; offset !== null && n < 6; n++) {
      const { items } = await get('&rootId=' + rootId + '&replyOffset=' + offset);
      all.push(...items[0].replies);
      offset = items[0].nextReplyOffset;
    }
    expect(offset).toBeNull();
    expect(all.map(r => r.id)).toEqual(Array.from({ length: 501 }, (_, i) => replyId(i)));
    expect(all[0].replyToName).toBe('匿名用户');
    expect(all[10].replyToName).toBe(adminId);
    expect(all[500].replyToName).toBe(bobId);
  });

  it('searches past 30 results and totals all own post views independent of the loaded page', async () => {
    await handle.db.insert(posts).values(Array.from({ length: 31 }, (_, i) => ({
      id: String(910000 + i), authorId: adminId, title: 'paginationfixture',
      content: 'paginationfixture', status: 'published' as const, viewCount: 3,
    })));
    const search = async (offset: number) =>
      (await (await req('/api/search?q=paginationfixture&limit=30&offset=' + offset)).json()).data;
    const first = await search(0);
    const last = await search(first.nextOffset);
    expect(last.items).toHaveLength(1);
    expect(new Set([...first.items, ...last.items].map(r => r.id)).size).toBe(31);
    const profile = await req('/api/user/profile?id=' + adminId, { cookie: adminCookie });
    expect((await profile.json()).data.totalViews).toBe(93);
  });

  it('filters and ranks personal and hot search results before pagination', async () => {
    await handle.db.insert(posts).values(Array.from({ length: 120 }, (_, i) => ({
      id: String(940000 + i), authorId: aliceId, title: 'rankingfixture-' + i,
      content: 'reading club', status: 'published' as const, blockId: 'b_perf',
      createdAt: new Date(Date.now() - i * 60_000), likeCount: i, viewCount: i === 90 ? 500 : 1,
    })));
    const firstId = async (url: string) => {
      const response = await req(url, { cookie: aliceCookie });
      expect(response.status).toBe(200);
      return (await response.json()).data.items[0].id;
    };
    const mine = '/api/post?mine=1&limit=1&q=rankingfixture';
    expect(await firstId(mine + '-90')).toBe('940090');
    expect(await firstId(mine + '&sort=latest')).toBe('940000');
    expect(await firstId(mine + '&sort=likes')).toBe('940119');
    expect(await firstId(mine + '&sort=views')).toBe('940090');
    expect(await firstId('/api/search?q=rankingfixture&limit=1&sort=hot')).toBe('940119');
  });

  it('batches IP access logs in memory and flushes accurately for admin queries', async () => {
    const testIp = '198.51.100.200';
    for (let i = 0; i < 4; i += 1) {
      const r = await req('/api/health', { ip: testIp });
      expect(r.status).toBe(200);
    }

    await flushIpAccessLogs(handle.db);
    const rows = await handle.db.select().from(ipAccessLogs).where(eq(ipAccessLogs.ip, testIp));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.hitCount).toBe(4);
  });

  it('deduplicates concurrent GET requests and reuses ETag 304 responses in frontend apiRequest', async () => {
    clearApiCache();
    let calls = 0;
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      calls += 1;
      const hdrs = (init?.headers ?? {}) as Record<string, string>;
      if (hdrs['If-None-Match'] === 'W/"abc-1"') {
        return new Response(null, { status: 304, headers: { ETag: 'W/"abc-1"' } });
      }
      return new Response(JSON.stringify({ success: true, data: { items: [1, 2, 3] } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json', ETag: 'W/"abc-1"' },
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    try {
      // 1. Two concurrent identical GETs coalesce into a single fetch
      const [a, b] = await Promise.all([
        apiRequest<{ items: number[] }>('/api/recommend?limit=10'),
        apiRequest<{ items: number[] }>('/api/recommend?limit=10'),
      ]);
      expect(calls).toBe(1);
      expect(a).toEqual({ items: [1, 2, 3] });
      expect(b).toEqual({ items: [1, 2, 3] });

      // 2. Subsequent GET sends If-None-Match and transparently handles 304
      const c = await apiRequest<{ items: number[] }>('/api/recommend?limit=10');
      expect(calls).toBe(2);
      expect(c).toEqual({ items: [1, 2, 3] });
      const secondHeaders = fetchMock.mock.calls[1]![1]?.headers as Record<string, string>;
      expect(secondHeaders['If-None-Match']).toBe('W/"abc-1"');

      // 3. A POST write invalidates the ETag cache
      await apiRequest('/api/like', { method: 'POST', body: { id: '1' } });
      await apiRequest('/api/recommend?limit=10');
      const afterWriteHeaders = fetchMock.mock.calls[3]![1]?.headers as Record<string, string>;
      expect(afterWriteHeaders['If-None-Match']).toBeUndefined();
    } finally {
      clearApiCache();
      vi.unstubAllGlobals();
    }
  });
});
