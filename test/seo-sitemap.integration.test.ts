import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '@server/app';
import { createPgliteDb, type PgliteDbHandle } from '@server/db/client';
import { blocks, posts, siteConfig, users } from '@server/db/schema';
import { MemoryKvStore } from '@server/services/cache-kv';
import { hashPassword } from '@server/services/password';
import { MemoryStorageService } from '@server/services/storage-r2';

const ORIGIN = 'https://xn--ehq42h.cn';
const SETUP_TOKEN = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718';

async function createHarness(siteOrigin = ORIGIN) {
  const dbHandle: PgliteDbHandle = await createPgliteDb({ applySchema: true });
  const kv = new MemoryKvStore();
  const app = createApp({
    db: dbHandle.db,
    kv,
    storage: new MemoryStorageService(),
    smsSender: { send: async () => ({}) },
    env: {
      NODE_ENV: 'production',
      SETUP_TOKEN,
      SITE_ORIGIN: siteOrigin,
      IP_RATE_LIMIT: 500,
    },
  });

  async function initSite(loginWall: 'none' | 'soft' | 'hard' = 'none') {
    const res = await app.request(`${ORIGIN}/api/setup/initialize`, {
      method: 'POST',
      headers: {
        'EO-Connecting-IP': '203.0.113.50',
        Origin: ORIGIN,
        'Sec-Fetch-Site': 'same-origin',
        'Content-Type': 'application/json',
        'x-setup-token': SETUP_TOKEN,
      },
      body: JSON.stringify({
        siteName: '三初校园墙',
        adminName: '站长',
        adminUsername: 'owner01',
        adminPassword: 'Password123!',
        loginWall,
      }),
    });
    expect(res.status).toBe(200);
  }

  return { dbHandle, kv, app, initSite };
}

describe('SEO Sitemap Endpoint (GET /sitemap.xml)', () => {
  let h: Awaited<ReturnType<typeof createHarness>>;

  beforeEach(async () => {
    h = await createHarness();
  });

  afterEach(async () => {
    await h.dbHandle.close();
  });

  it('returns valid XML with public routes and only public published non-private-block posts', async () => {
    await h.initSite('none');
    const now = new Date();

    await h.dbHandle.db.insert(users).values([
      {
        id: 'usr_sm_ok',
        username: 'smok',
        name: '正常同学',
        passwordHash: await hashPassword('Password123!'),
        role: 'user',
        isBanned: false,
      },
      {
        id: 'usr_sm_ban',
        username: 'smban',
        name: '封禁同学',
        passwordHash: await hashPassword('Password123!'),
        role: 'user',
        isBanned: true,
      },
    ]);

    await h.dbHandle.db.insert(blocks).values([
      {
        id: 'blk_pub',
        slug: 'square',
        name: '校园广场',
        description: '',
        isAnonymous: false,
        isPrivate: false,
        sortOrder: 1,
        createdAt: now,
      },
      {
        id: 'blk_priv',
        slug: 'secret',
        name: '私密板块',
        description: '',
        isAnonymous: false,
        isPrivate: true,
        sortOrder: 2,
        createdAt: now,
      },
    ]);

    await h.dbHandle.db.insert(posts).values([
      {
        id: '100000000001',
        authorId: 'usr_sm_ok',
        blockId: 'blk_pub',
        title: '公开已发布',
        content: 'ok',
        visibility: 'public',
        status: 'published',
        createdAt: now,
        updatedAt: now,
      },
      {
        id: '100000000002',
        authorId: 'usr_sm_ok',
        blockId: 'blk_pub',
        title: '仅自己可见',
        content: 'private',
        visibility: 'private',
        status: 'published',
        createdAt: now,
        updatedAt: now,
      },
      {
        id: '100000000003',
        authorId: 'usr_sm_ok',
        blockId: 'blk_priv',
        title: '私密板块帖子',
        content: 'priv block',
        visibility: 'public',
        status: 'published',
        createdAt: now,
        updatedAt: now,
      },
      {
        id: '100000000004',
        authorId: 'usr_sm_ok',
        blockId: 'blk_pub',
        title: '待审帖子',
        content: 'pending',
        visibility: 'public',
        status: 'pending',
        createdAt: now,
        updatedAt: now,
      },
      {
        id: '100000000005',
        authorId: 'usr_sm_ban',
        blockId: 'blk_pub',
        title: '封禁作者帖子',
        content: 'banned',
        visibility: 'public',
        status: 'published',
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'c_comment_1',
        parentId: '100000000001',
        authorId: 'usr_sm_ok',
        blockId: 'blk_pub',
        title: '',
        content: '评论不应入sitemap',
        visibility: 'public',
        status: 'published',
        createdAt: now,
        updatedAt: now,
      },
    ]);

    const res = await h.app.request(`${ORIGIN}/sitemap.xml`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/xml; charset=utf-8');
    expect(res.headers.get('cache-control')).toBe('public, max-age=3600');

    const xml = await res.text();
    expect(xml).toContain('<?xml version="1.0" encoding="UTF-8"?>');
    expect(xml).toContain('<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">');
    expect(xml).toContain(`<loc>${ORIGIN}/</loc>`);
    expect(xml).toContain(`<loc>${ORIGIN}/articles</loc>`);
    expect(xml).toContain(`<loc>${ORIGIN}/toys</loc>`);
    expect(xml).toContain(`<loc>${ORIGIN}/privacy</loc>`);
    expect(xml).toContain(`<loc>${ORIGIN}/guidelines</loc>`);
    expect(xml).toContain(`<loc>${ORIGIN}/post/100000000001</loc>`);

    expect(xml).not.toContain('100000000002');
    expect(xml).not.toContain('100000000003');
    expect(xml).not.toContain('100000000004');
    expect(xml).not.toContain('100000000005');
    expect(xml).not.toContain('c_comment_1');
  });

  it('restricts sitemap to root "/" when loginWall is hard', async () => {
    await h.initSite('hard');
    const now = new Date();
    const [owner] = await h.dbHandle.db.select({ id: users.id }).from(users).limit(1);
    await h.dbHandle.db.insert(posts).values({
      id: '200000000001',
      authorId: owner!.id,
      title: '硬墙下的帖子',
      content: 'hidden',
      visibility: 'public',
      status: 'published',
      createdAt: now,
      updatedAt: now,
    });

    const res = await h.app.request(`${ORIGIN}/sitemap.xml`);
    expect(res.status).toBe(200);
    const xml = await res.text();
    expect(xml).toContain(`<loc>${ORIGIN}/</loc>`);
    expect(xml).not.toContain('/articles');
    expect(xml).not.toContain('/post/200000000001');
  });

  it('falls back to https://xn--ehq42h.cn when SITE_ORIGIN is empty', async () => {
    const hEmpty = await createHarness('');
    try {
      const res = await hEmpty.app.request('http://localhost/sitemap.xml');
      expect(res.status).toBe(200);
      const xml = await res.text();
      expect(xml).toContain('<loc>https://xn--ehq42h.cn/</loc>');
      expect(xml).toContain('<loc>https://xn--ehq42h.cn/articles</loc>');
    } finally {
      await hEmpty.dbHandle.close();
    }
  });
});
