import { afterAll, beforeAll, expect, it } from 'vitest';
import { createApp } from '@server/app';
import { createPgliteDb, type PgliteDbHandle } from '@server/db/client';
import { blocks, posts, users } from '@server/db/schema';
import { MemoryStorageService } from '@server/services/storage-r2';

const origin = 'https://campus.example.test';
const setup = 'c'.repeat(48);
let handle: PgliteDbHandle;
let app: ReturnType<typeof createApp>;
let cookie = '';

async function request(path: string, body?: object, method = body ? 'POST' : 'GET', status = 200) {
  const response = await app.request(`${origin}/api/${path}`, {
    method,
    headers: {
      Cookie: cookie, Origin: origin, 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json',
      'EO-Connecting-IP': '192.0.2.22', 'x-setup-token': setup,
    },
    body: body && JSON.stringify(body),
  });
  if (path === 'auth/login') cookie = response.headers.get('set-cookie')?.split(';')[0] || '';
  const result = await response.json();
  expect(response.status, result.error?.message).toBe(status);
  return result.data;
}

beforeAll(async () => {
  handle = await createPgliteDb({ applySchema: true });
  const { db } = handle;
  app = createApp({
    db, storage: new MemoryStorageService(),
    env: { NODE_ENV: 'production', SITE_ORIGIN: origin, SETUP_TOKEN: setup, IP_RATE_LIMIT: 100 },
  });
  const password = 'ExampleCampus42!';
  await request('setup/initialize', {
    siteMode: 'forum', siteName: 'Campus', adminUsername: 'owner', adminPassword: password,
  });
  await request('auth/login', { account: 'owner', password });
  await request('admin/config', { allowAnonymous: false }, 'PUT');
  const [owner] = await db.select({ id: users.id }).from(users);
  await db.insert(blocks).values({ id: 'campus', slug: 'campus', name: '校园' });
  const base = {
    authorId: owner.id, blockId: 'campus', content: '校园活动', visibility: 'public' as const, status: 'published' as const,
  };
  await db.insert(posts).values([
    { ...base, id: '810001', title: '旧公告', isPinned: true, createdAt: new Date('2026-01-02T00:00:00Z') },
    { ...base, id: '810002', title: '新讨论', createdAt: new Date('2026-01-03T00:00:00Z') },
    { ...base, id: '810003', title: '刚发布的旧草稿', createdAt: new Date('2026-01-01T00:00:00Z'), publishedAt: new Date('2026-01-04T00:00:00Z') },
  ]);
});

afterAll(async () => { await handle?.close(); });

it('paginates latest by publication time, leaving old pins intact for legacy readers', async () => {
  const feed = 'post?block=campus&limit=2';
  const first = await request(`${feed}&sort=latest`);
  expect(first.items.map((item: { id: string }) => item.id)).toEqual(['810003', '810002']);
  expect(first.items[0]).toMatchObject({ status: 'published', visibility: 'public', blockId: 'campus' });
  expect(first.nextOffset).toBe(2);
  const second = await request(`${feed}&sort=latest&offset=${first.nextOffset}`);
  expect(second.items).toMatchObject([{ id: '810001', isPinned: true }]);
  expect(second.hasMore).toBe(false);
  expect((await request(feed)).items[0].id).toBe('810001');
});

it('rejects explicitly anonymous posts and replies instead of silently publishing signed content', async () => {
  const anonymous = { content: '匿名内容', isAnonymous: true };
  await request('post', { ...anonymous, block: 'campus', title: '树洞' }, 'POST', 403);
  await request('post/comments', { ...anonymous, postId: '810002' }, 'POST', 403);
  expect(await handle.db.select({ id: posts.id }).from(posts)).toHaveLength(3);
});

it('returns the current login wall for public post shares even to a signed-in reader', async () => {
  const detail = 'post?id=810002';
  expect(await request(detail)).toMatchObject({ loginWall: 'none', post: { publiclyVisible: true } });
  try {
    await request('admin/config', { loginWall: 'hard' }, 'PUT');
    expect(await request(detail)).toMatchObject({ loginWall: 'hard', post: { publiclyVisible: true } });
  } finally {
    await request('admin/config', { loginWall: 'none' }, 'PUT');
  }
});
