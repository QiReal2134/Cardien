import { readFileSync } from 'node:fs';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '@server/app';
import { createPgliteDb, type PgliteDbHandle } from '@server/db/client';
import { normalizeConfig, SITE_CONFIG_CACHE_KEY, SITE_CONFIG_KEY } from '@server/db/queries/config';
import { blocks, posts, siteConfig } from '@server/db/schema';
import { MemoryKvStore } from '@server/services/cache-kv';
import { api as webApi } from '@web/api/client';

const origin = 'https://blog.example.test';
const setupToken = 'blog-test-012345678901234567890123456789';
let dbh: PgliteDbHandle;
const background: Promise<unknown>[] = [];
afterEach(async () => {
  // Posting may return while the publication outbox is still using PGlite.
  while (background.length) await Promise.allSettled(background.splice(0));
  await dbh?.close();
});
async function setup(siteMode?: 'blog' | 'forum') {
  dbh = await createPgliteDb({ applySchema: true });
  const kv = new MemoryKvStore();
  const app = createApp({ db: dbh.db, kv, pageTemplate: readFileSync(new URL('../web/index.html', import.meta.url), 'utf8'),
    waitUntil: task => background.push(task),
    env: { NODE_ENV: 'test', SETUP_TOKEN: setupToken, SITE_ORIGIN: origin, IP_RATE_LIMIT: 500 } });
  async function api(path: string, body?: object, cookie = '', method = body ? 'POST' : 'GET') {
    const res = await app.request(origin + '/api/' + path, { method,
      headers: { Origin: origin, 'Content-Type': 'application/json', Cookie: cookie, 'x-setup-token': setupToken },
      body: body && JSON.stringify(body) });
    return { status: res.status, json: await res.json(), cookie: res.headers.get('set-cookie')?.split(';')[0] ?? '' };
  }
  const init = await api('setup/initialize', { adminUsername: 'owner01', adminPassword: 'OwnerPass123!', siteMode, siteName: '河岸手记' });
  expect(init.status).toBe(200);
  const owner = (await api('auth/login', { account: 'owner01', password: 'OwnerPass123!' })).cookie;
  const reader = (await api('auth/register', { nickname: '读者', username: 'reader', password: 'ReaderPass123!' })).cookie;
  expect(owner && reader).not.toBe('');
  return { api, owner, reader, app, kv };
}
describe('campus wall compatibility', () => {
  it.each(['wizard', 'import'])('creates a default board only for interactive legacy setup (%s)', async source => {
    dbh = await createPgliteDb({ applySchema: true });
    const app = createApp({
      db: dbh.db, kv: new MemoryKvStore(),
      env: { NODE_ENV: 'test', SETUP_TOKEN: setupToken, SITE_ORIGIN: origin },
    });
    const payload = { setupToken, adminUsername: 'owner01', adminPassword: 'OwnerPass123!', preset: 'legacy' as const };
    const request = (path: string, init?: RequestInit) => app.request(origin + path, {
      ...init, headers: { Origin: origin, 'Content-Type': 'application/json' },
    });
    if (source === 'wizard') {
      const mock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (path, init) => request(String(path), init));
      try {
        expect(await webApi.setupInitialize(payload)).toMatchObject({ initialized: true, config: { registrationMode: 'sms' } });
      } finally { mock.mockRestore(); }
      expect(await dbh.db.select().from(blocks)).toMatchObject([{ slug: 'general', isPrivate: false }]);
    } else {
      const response = await request('/api/setup/initialize', { method: 'POST', body: JSON.stringify(payload) });
      expect(response.status).toBe(200);
      expect(await dbh.db.select().from(blocks)).toEqual([]);
    }
  });

  it('ignores old mode fields and keeps member posts, comments and board routes available', async () => {
    const { api, owner, reader, app } = await setup('blog');
    const [board] = await dbh.db.select().from(blocks);
    expect(board).toMatchObject({ name: '综合讨论', isPrivate: false });
    for (const [cookie, canPost] of [[reader, true], [owner, true], ['', false]] as const) {
      expect((await api('bootstrap', undefined, cookie)).json.blocks[0].canPost).toBe(canPost);
      expect((await api('block/list', undefined, cookie)).json.data.blocks[0].canPost).toBe(canPost);
    }
    const article = { title: '山中来信', content: '这是一篇记录**旅行**的文章。', block: board.slug };
    const created = await api('post', article, owner);
    expect(created.status).toBe(200);
    const id = created.json.data.id;
    const comment = await api('post/comments', { postId: id, content: '谢谢分享这段记录。' }, reader);
    expect(comment.status).toBe(200);
    if (comment.json.data.status === 'pending') {
      expect((await api('admin/post-status', { id: comment.json.data.id, action: 'approve' }, owner)).status).toBe(200);
    }
    expect((await api('post', { ...article, title: '私密日记', visibility: 'private' }, owner)).status).toBe(200);
    expect(await (await app.request(origin + '/')).text()).not.toContain('私密日记');
    expect(await (await app.request(origin + '/post/' + id)).text()).toContain('DiscussionForumPosting');
    expect((await api('admin/config', { siteMode: 'blog' }, owner)).status).toBe(200);
    expect((await api('bootstrap')).json.config.siteMode).toBe('forum');
    expect((await api('block/list', undefined, reader)).json.data.blocks[0].canPost).toBe(true);
    const moment = await api('post', { postKind: 'moment', content: '操场的樱花开了。\n**春天** & 春游', block: board.slug }, reader);
    expect(moment.status).toBe(200);
    const momentId = moment.json.data.id;
    if (moment.json.data.status === 'pending') {
      expect((await api('admin/post-status', { id: momentId, action: 'approve' }, owner)).status).toBe(200);
    }
    for (const path of ['/', '/articles', '/rss.xml', '/atom.xml']) {
      const response = await app.request(origin + path);
      expect(response.status).toBe(200);
      const html = await response.text();
      expect(html).toContain('操场的樱花开了');
      expect(html).toContain('山中来信');
      expect(html).not.toContain('私密日记');
      if (path.endsWith('.xml')) {
        expect(html).toContain('**春天**');
        expect(html).toContain(path === '/rss.xml' ? '<strong>旅行</strong>' : '&lt;strong&gt;旅行&lt;/strong&gt;');
        expect(html).not.toMatch(/strong(?:>|&gt;)春天/);
      }
    }
    const sitemap = await (await app.request(origin + '/sitemap.xml')).text();
    expect(sitemap).toContain('/boards');
    expect(sitemap).toContain('/post/' + momentId);
    const detail = await (await app.request(origin + '/post/' + momentId)).text();
    expect(detail).toContain('<h1>说说</h1>');
    expect(detail).toContain('操场的樱花开了。<br>**春天** &amp; 春游');
    expect(await (await app.request(origin + '/?postKind=article')).text()).toContain('noindex');
    const [p] = await dbh.db.select().from(posts).where(eq(posts.id, id));
    expect(p.commentCount).toBe(1);
  });

  it('reads an existing blog configuration as a campus wall without changing boards or privacy', async () => {
    expect(normalizeConfig({}).siteMode).toBe('forum');
    const { api, owner, reader, kv } = await setup();
    await dbh.db.update(blocks).set({ slug: 'articles', name: '文章' }).where(eq(blocks.slug, 'general'));
    await dbh.db.insert(blocks).values({ id: 'closed', slug: 'closed', name: '内部', isPrivate: true });
    const [stored] = await dbh.db.select().from(siteConfig).where(eq(siteConfig.key, SITE_CONFIG_KEY));
    await dbh.db.update(siteConfig).set({ value: { ...stored.value, siteMode: 'blog', siteIntro: '旧站简介' } })
      .where(eq(siteConfig.key, SITE_CONFIG_KEY));
    await kv.delete(SITE_CONFIG_CACHE_KEY);
    const boot = (await api('bootstrap', undefined, reader)).json;
    expect(boot.config).toMatchObject({ siteMode: 'forum', siteIntro: '旧站简介' });
    expect(boot.blocks).toHaveLength(1);
    expect(boot.blocks[0]).toMatchObject({ isPrivate: false, name: '文章', canPost: true });
    expect((await api('post', { title: '来自旧站', content: '你好。', block: 'articles' }, reader)).status).toBe(200);
    expect((await api('admin/config', { siteMode: 'blog' }, owner, 'PUT')).status).toBe(200);
    expect(await dbh.db.select().from(blocks)).toHaveLength(2);
    expect((await api('bootstrap')).json.blocks).toHaveLength(1);
  });

  it('includes members in series and archives without leaking private boards', async () => {
    const { api, owner, reader, app } = await setup('forum');
    await dbh.db.insert(blocks).values([
      { id: 'pub-b', slug: 'public-b', name: '公开', isPrivate: false },
      { id: 'priv-b', slug: 'private-b', name: '私密', isPrivate: true },
    ]);
    const pubPost = await api('post', { title: '公开专题帖', content: '内容公开。', block: 'public-b', seriesName: '公开专题' }, owner);
    expect(pubPost.status).toBe(200);
    const privPost = await api('post', { title: '私密专题帖', content: '内容私密。', block: 'priv-b', seriesName: '私密专题' }, owner);
    expect(privPost.status).toBe(200);
    const readerPost = await api('post', { title: '读者专题帖', content: '读者内容。', block: 'public-b', seriesName: '读者专题' }, reader);
    expect(readerPost.status).toBe(200);
    for (const res of [pubPost, privPost, readerPost]) {
      if (res.json.data.status === 'pending') {
        expect((await api('admin/post-status', { id: res.json.data.id, action: 'approve' }, owner)).status).toBe(200);
      }
    }

    const forumRes = await app.request(origin + '/series');
    expect(forumRes.status).toBe(200);
    const forumHtml = await forumRes.text();
    expect(forumHtml).toContain('公开专题');
    expect(forumHtml).toContain('读者专题');
    expect(forumHtml).not.toContain('私密专题');

    expect((await api('admin/config', { siteMode: 'blog' }, owner, 'PUT')).status).toBe(200);
    for (const path of ['series', 'archives']) {
      const groups = (await api(path)).json.data[path] as { items: { title: string; postKind: string }[] }[];
      const items = groups.flatMap(group => group.items);
      expect(items).toHaveLength(2);
      expect(items).toContainEqual(expect.objectContaining({ title: '读者专题帖', postKind: 'article' }));
      expect(items).toContainEqual(expect.objectContaining({ title: '公开专题帖', postKind: 'article' }));
    }
  });
});
