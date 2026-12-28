import { readFileSync } from 'node:fs';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '@server/app';
import { createPgliteDb, type PgliteDbHandle } from '@server/db/client';
import { normalizeConfig } from '@server/db/queries/config';
import { blocks, posts } from '@server/db/schema';
import { MemoryKvStore } from '@server/services/cache-kv';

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
  const app = createApp({ db: dbh.db, kv: new MemoryKvStore(), pageTemplate: readFileSync(new URL('../web/index.html', import.meta.url), 'utf8'),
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
  return { api, owner, reader, app };
}
describe('personal blog mode', () => {
  it('bootstraps a writable blog, enforces author roles while preserving comments, visibility and forum history', async () => {
    const { api, owner, reader, app } = await setup('blog');
    const [board] = await dbh.db.select().from(blocks);
    expect(board).toMatchObject({ name: '文章', isPrivate: false });
    for (const [cookie, canPost] of [[reader, false], [owner, true]] as const) {
      expect((await api('bootstrap', undefined, cookie)).json.blocks[0].canPost).toBe(canPost);
      expect((await api('block/list', undefined, cookie)).json.data.blocks[0].canPost).toBe(canPost);
    }
    const article = { title: '山中来信', content: '这是一篇记录旅行的文章。', block: board.slug };
    expect((await api('post', article, reader)).status).toBe(403);
    const created = await api('post', article, owner);
    expect(created.status).toBe(200);
    const id = created.json.data.id;
    const comment = await api('post/comments', { postId: id, content: '谢谢分享这段记录。' }, reader);
    expect(comment.status).toBe(200);
    if (comment.json.data.status === 'pending') {
      expect((await api('admin/post-status', { id: comment.json.data.id, action: 'approve' }, owner)).status).toBe(200);
    }
    expect((await api('post?ownerOnly=1&sort=latest')).json.data.items.map((p: { id: string }) => p.id)).toEqual([id]);
    expect((await api('post', { ...article, title: '私密日记', visibility: 'private' }, owner)).status).toBe(200);
    expect(await (await app.request(origin + '/')).text()).not.toContain('私密日记');
    expect(await (await app.request(origin + '/post/' + id)).text()).toContain('BlogPosting');
    expect(await (await app.request(origin + '/sitemap.xml')).text()).not.toContain('/boards');
    expect((await api('admin/config', { siteMode: 'forum' }, owner)).status).toBe(200);
    expect((await api('block/list', undefined, reader)).json.data.blocks[0].canPost).toBe(true);
    const forumPost = await api('post', { ...article, title: '读者的论坛旧帖' }, reader);
    expect(forumPost.status).toBe(200);
    if (forumPost.json.data.status === 'pending') {
      expect((await api('admin/post-status', { id: forumPost.json.data.id, action: 'approve' }, owner)).status).toBe(200);
    }
    expect((await api('admin/config', { siteMode: 'blog' }, owner)).status).toBe(200);
    expect((await api('post?ownerOnly=1&sort=latest')).json.data.items.map((p: { id: string }) => p.id)).toEqual([id]);
    expect((await api('post?id=' + forumPost.json.data.id)).status).toBe(200);
    expect(await (await app.request(origin + '/')).text()).not.toContain('读者的论坛旧帖');
    const [p] = await dbh.db.select().from(posts).where(eq(posts.id, id));
    expect(p.commentCount).toBe(1);
  });

  it('upgrades an empty legacy forum to a blog without changing the visibility of any existing board', async () => {
    expect(normalizeConfig({}).siteMode).toBe('forum');
    const { api, owner } = await setup();
    await dbh.db.insert(blocks).values({ id: 'closed', slug: 'articles', name: '内部', isPrivate: true });
    await api('bootstrap'); // prime cache before switching
    expect((await api('admin/config', { siteMode: 'blog' }, owner, 'PUT')).status).toBe(200);
    const boot = (await api('bootstrap')).json;
    expect(boot.config.siteMode).toBe('blog');
    expect(boot.blocks).toHaveLength(1);
    expect(boot.blocks[0]).toMatchObject({ isPrivate: false, name: '文章' });
    expect(boot.blocks[0].id).not.toBe('closed');
    expect((await api('post', { title: '第一篇文章', content: '新博客首次发表文章。' }, owner)).status).toBe(200);
  });

  it('renders /series SSR page with joined users and blocks without leaking private boards or non-owner posts', async () => {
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
    const blogRes = await app.request(origin + '/series');
    expect(blogRes.status).toBe(200);
    const blogHtml = await blogRes.text();
    expect(blogHtml).toContain('公开专题');
    expect(blogHtml).not.toContain('读者专题');
    expect(blogHtml).not.toContain('私密专题');
  });
});
