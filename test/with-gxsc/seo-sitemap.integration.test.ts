import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '@server/app';
import { createPgliteDb, type PgliteDbHandle } from '@server/db/client';
import { saveSiteConfig } from '@server/db/queries/config';
import { blocks, posts, users } from '@server/db/schema';
import { MemoryKvStore } from '@server/services/cache-kv';
import { hashPassword } from '@server/services/password';
import { MemoryStorageService } from '@server/services/storage-r2';
import { GAME_INSTALLED, FORUM_PLUGINS } from '@shared/plugins';

const ORIGIN = 'https://forum.example';
const SETUP_TOKEN = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718';

async function createHarness(siteOrigin = ORIGIN) {
  const dbHandle: PgliteDbHandle = await createPgliteDb({ applySchema: true });
  const kv = new MemoryKvStore();
  const app = createApp({
    pageTemplate: readFileSync(new URL('../../web/index.html', import.meta.url), 'utf8'),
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

  async function initSite(
    loginWall: 'none' | 'soft' | 'hard' = 'none',
    preset: 'forum' | 'legacy' = 'forum',
  ) {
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
        siteName: 'Cardien',
        adminName: '站长',
        adminUsername: 'owner01',
        adminPassword: 'Password123!',
        loginWall,
        preset,
      }),
    });
    expect(res.status).toBe(200);
  }

  return { dbHandle, kv, app, initSite };
}

describe('SEO · public HTML and discovery endpoints', () => {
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
        name: '正常用户',
        passwordHash: await hashPassword('Password123!'),
        role: 'user',
        isBanned: false,
      },
      {
        id: 'usr_sm_ban',
        username: 'smban',
        name: '封禁用户',
        passwordHash: await hashPassword('Password123!'),
        role: 'user',
        isBanned: true,
      },
    ]);

    await h.dbHandle.db.insert(blocks).values([
      {
        id: 'blk_pub',
        slug: 'square',
        name: '综合广场',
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
    expect(xml).toContain(`<loc>${ORIGIN}/boards</loc>`);
    expect(xml).toContain(`<loc>${ORIGIN}/privacy</loc>`);
    expect(xml).toContain(`<loc>${ORIGIN}/guidelines</loc>`);
    expect(xml).toContain(`<loc>${ORIGIN}/post/100000000001</loc>`);
    expect(xml).not.toContain(`<loc>${ORIGIN}/toys</loc>`);
    expect(xml).not.toContain(`<loc>${ORIGIN}/game</loc>`);

    expect(xml).not.toContain('100000000002');
    expect(xml).not.toContain('100000000003');
    expect(xml).not.toContain('100000000004');
    expect(xml).not.toContain('100000000005');
    expect(xml).not.toContain('c_comment_1');

    const home = await (await h.app.request('/')).text();
    expect(home).toContain('<a href="/post/100000000001">公开已发布</a>');
    expect(home).not.toContain('私密板块帖子');
    const boards = await (await h.app.request('/boards')).text();
    expect(boards).toContain('综合广场');
    expect(boards).not.toContain('私密板块');
    expect(xml).toContain(`<loc>${ORIGIN}/articles?block=square</loc>`);
    expect(xml).not.toContain('block=secret');
    const board = await (await h.app.request('/articles?sort=hot&block=square')).text();
    expect(board).toContain('<h1>综合广场</h1>');
    expect(board).toContain(`rel="canonical" href="${ORIGIN}/articles?block=square"`);
    expect(board).toContain('公开已发布');
    const hidden = await (await h.app.request('/articles?block=secret')).text();
    expect(hidden).not.toMatch(/canonical|私密板块/);
    for (const id of ['100000000002', '100000000003', '100000000004', '100000000005', '100000000006']) {
      const res = await h.app.request('/post/' + id);
      expect(res.headers.get('X-Robots-Tag')).toContain('noindex');
      expect(await res.text()).not.toMatch(/canonical|ld\+json|仅自己可见|私密板块帖子|待审帖子|封禁作者帖子/);
    }
  });

  it('serves a crawlable anonymous post without leaking the identity or interpreting HTML', async () => {
    await h.initSite();
    const [owner] = await h.dbHandle.db.select().from(users).limit(1);
    const title = '寻物 & 招领 </title><script>oops()</script>';
    await h.dbHandle.db.insert(posts).values({
      id: '123', authorId: owner!.id, title, isAnonymous: true,
      content: '**公园** 找到一串钥匙 </script><img src=x> $&',
    });
    const res = await h.app.request('https://other.example/post/123?utm_source=test');
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toContain('no-store');
    const html = await res.text();
    expect(html).toContain(`rel="canonical" href="${ORIGIN}/post/123"`);
    expect(html).toContain('property="og:type" content="article"');
    expect(html).toContain('name="twitter:card"');
    expect(html).toContain('<article><h1>寻物 &amp; 招领');
    expect(html).not.toMatch(/other\.example|utm_source|<script>oops|<img src=x>|seo-head|seo-body/);
    expect(html).not.toContain(owner!.name);
    expect(html).not.toContain(owner!.id);
    const graph = JSON.parse(html.match(/type="application\/ld\+json">(.+?)<\/script>/)![1]!)['@graph'];
    expect(graph).toContainEqual(expect.objectContaining({
      '@type': 'DiscussionForumPosting', headline: title,
      author: { '@type': 'Person', name: '匿名用户' },
      text: expect.stringContaining('公园 找到一串钥匙'),
    }));
    const [row] = await h.dbHandle.db.select().from(posts);
    expect(row!.viewCount).toBe(0);
    const api = await h.app.request(`${ORIGIN}/api/post?id=123`, { headers: { 'EO-Connecting-IP': '203.0.113.50' } });
    expect(await api.json()).toMatchObject({ data: { post: { publiclyVisible: true } } });
  });

  it('publishes working canonical documents, not search results, codes or app-only URLs', async () => {
    await h.initSite('none', 'legacy');
    const xml = await (await h.app.request('/sitemap.xml')).text();
    for (const path of ['/', '/articles', '/boards', '/toys', ...(GAME_INSTALLED ? ['/game'] : []), '/privacy', '/guidelines']) {
      const res = await h.app.request(path);
      const html = await res.text();
      expect(xml).toContain(`<loc>${ORIGIN}${path}</loc>`);
      expect(res.status).toBe(200);
      expect(html).toContain(`rel="canonical" href="${ORIGIN}${path}"`);
      expect(html.match(/<title>/g)).toHaveLength(1);
      expect(html).toContain('<h1>');
      if (path === '/privacy') expect(html).toContain('未成年人保护');
      if (path === '/guidelines') expect(html).toContain('账号处置与申诉');
    }
    expect((await h.app.request('/invites')).status).toBe(200);
    for (const path of ['/invites', '/messages', '/admin/users', '/toys/transfer/ABCD', '/?q=test', '/articles?block=secret']) {
      const res = await h.app.request(path);
      expect(res.headers.get('X-Robots-Tag')).toContain('noindex');
      expect(await res.text()).not.toMatch(/canonical|ld\+json|ABCD|secret/);
    }
    expect((await h.app.request('/not-a-page')).status).toBe(404);
    const missing = await h.app.request('/api/not-a-page', { headers: { 'EO-Connecting-IP': '203.0.113.50' } });
    expect(missing.headers.get('content-type')).toContain('application/json');
  });

  it('omits disabled game and toys pages from sitemap, llms.txt, nav, metadata and direct URLs', async () => {
    await h.initSite('none', 'forum');

    const xml = await (await h.app.request(`${ORIGIN}/sitemap.xml`)).text();
    expect(xml).toContain(`<loc>${ORIGIN}/</loc>`);
    expect(xml).toContain(`<loc>${ORIGIN}/articles</loc>`);
    expect(xml).toContain(`<loc>${ORIGIN}/boards</loc>`);
    expect(xml).not.toMatch(/\/toys|\/game/);

    const llms = await (await h.app.request(`${ORIGIN}/llms.txt`)).text();
    expect(llms).toContain(`${ORIGIN}/articles`);
    expect(llms).toContain(`${ORIGIN}/boards`);
    expect(llms).not.toMatch(/\/toys|\/game|小工具|游戏/);

    const home = await (await h.app.request(`${ORIGIN}/`)).text();
    expect(home).toContain('href="/articles"');
    expect(home).not.toMatch(/href="\/toys"|href="\/game"/);

    for (const path of ['/toys', '/game', '/toys/transfer/ABCD']) {
      const res = await h.app.request(`${ORIGIN}${path}`);
      expect(res.status).toBe(404);
      expect(res.headers.get('X-Robots-Tag')).toContain('noindex');
      const html = await res.text();
      expect(html).toContain('content="noindex, nofollow"');
      expect(html).not.toMatch(/canonical|ld\+json|og:title|<h1>小工具<\/h1>|<h1>游戏<\/h1>/);
    }

    await saveSiteConfig(h.dbHandle.db, { plugins: { ...FORUM_PLUGINS, game: true } }, true, h.kv);

    const xmlGameOnly = await (await h.app.request(`${ORIGIN}/sitemap.xml`)).text();
    if (!GAME_INSTALLED) {
      expect(xmlGameOnly).not.toContain('/game');
      expect((await h.app.request('/game')).status).toBe(404);
      return;
    }
    expect(xmlGameOnly).toContain(`<loc>${ORIGIN}/game</loc>`);
    expect(xmlGameOnly).not.toContain('/toys');

    const llmsGameOnly = await (await h.app.request(`${ORIGIN}/llms.txt`)).text();
    expect(llmsGameOnly).toContain(`${ORIGIN}/game`);
    expect(llmsGameOnly).not.toContain('/toys');

    const gameRes = await h.app.request(`${ORIGIN}/game`);
    expect(gameRes.status).toBe(200);
    expect(await gameRes.text()).toContain(`rel="canonical" href="${ORIGIN}/game"`);

    const toysRes = await h.app.request(`${ORIGIN}/toys`);
    expect(toysRes.status).toBe(404);
    expect(toysRes.headers.get('X-Robots-Tag')).toContain('noindex');
  });

  it('does not enumerate posts behind a soft wall', async () => {
    await h.initSite('soft');
    const [owner] = await h.dbHandle.db.select().from(users).limit(1);
    await h.dbHandle.db.insert(posts).values({ id: '789', authorId: owner!.id, title: '软墙历史', content: '历史内容' });
    for (const path of ['/', '/sitemap.xml', '/llms.txt', '/post/789']) {
      const body = await (await h.app.request(path)).text();
      expect(body).not.toMatch(/\/articles|\/boards|\/post\/789|软墙历史|历史内容/);
    }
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
    const locked = await h.app.request('/post/200000000001');
    expect(locked.headers.get('X-Robots-Tag')).toContain('noindex');
    expect(await locked.text()).not.toContain('硬墙下的帖子');
    expect(await (await h.app.request('/llms.txt')).text()).not.toContain('/articles');
    const home = await (await h.app.request('/')).text();
    expect(home).toContain('href="/privacy"');
    expect(home).not.toContain('硬墙下的帖子');
    const policy = await h.app.request('/privacy');
    expect(policy.headers.get('X-Robots-Tag')).toContain('noindex');
    expect(await policy.text()).toContain('<title>隐私政策 · Cardien</title>');
  });

  it('falls back to the request origin when SITE_ORIGIN is empty', async () => {
    const hEmpty = await createHarness('');
    try {
      const res = await hEmpty.app.request('http://localhost/sitemap.xml');
      expect(res.status).toBe(200);
      const xml = await res.text();
      expect(xml).toContain('<loc>http://localhost/</loc>');
      expect(xml).toContain('<loc>http://localhost/articles</loc>');
      expect(xml).not.toContain('xn--ehq42h.cn');
      expect(await (await hEmpty.app.request('/robots.txt')).text()).toContain('Sitemap: http://localhost/sitemap.xml');
    } finally {
      await hEmpty.dbHandle.close();
    }
  });
});
