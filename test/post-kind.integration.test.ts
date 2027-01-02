import { readFileSync } from 'node:fs';
import { eq } from 'drizzle-orm';
import { expect, it } from 'vitest';
import { createApp } from '@server/app';
import { createPgliteDb } from '@server/db/client';
import { SITE_CONFIG_KEY } from '@server/db/queries/config';
import { blocks, posts, sessions, siteConfig, users } from '@server/db/schema';
import { exportDatabaseBackup } from '@server/services/backup';
import { MemoryKvStore } from '@server/services/cache-kv';
import { randomToken, sha256Hex } from '@server/services/password';
import { ALL_PERMISSIONS } from '@shared/permissions';
import { isKnownMigrationApplied } from '../scripts/migrate-runtime';

it('retains old titles on upgrade and backs up both formats after repeat migration', async () => {
  const h = await createPgliteDb({ applySchema: true });
  try {
    const tag = '0026_post_kind';
    await h.client.exec(`ALTER TABLE posts DROP COLUMN post_kind;
      INSERT INTO users(id, name, username, password_hash) VALUES ('student', '同学', 'student', 'unused');
      INSERT INTO posts(id, author_id, title, content) VALUES ('1', 'student', '旧标题', '旧内容');`);
    expect(await isKnownMigrationApplied(h.db, tag)).toBe(false);
    const migration = readFileSync(`drizzle/${tag}.sql`, 'utf8');
    await h.client.exec(migration);
    expect(await isKnownMigrationApplied(h.db, tag)).toBe(true);
    await h.db.insert(posts).values({ id: '2', authorId: 'student', postKind: 'moment', content: '新说说' });
    await h.client.exec(migration);
    const backup = await exportDatabaseBackup(h.db, { id: 'student', name: '同学' });
    expect(backup.tables.posts).toMatchObject([
      { id: '1', postKind: 'article', title: '旧标题', content: '旧内容' },
      { id: '2', postKind: 'moment', content: '新说说' },
    ]);
  } finally { await h.close(); }
});

it('publishes, edits and filters moments and articles without exposing private content', async () => {
  const h = await createPgliteDb({ applySchema: true });
  const { db } = h;
  const origin = 'https://campus.example.test';
  const token = randomToken();
  const pending: Promise<unknown>[] = [];
  const app = createApp({
    db, kv: new MemoryKvStore(), waitUntil: task => pending.push(task),
    env: { NODE_ENV: 'test', SITE_ORIGIN: origin, IP_RATE_LIMIT: 500 },
  });
  async function api(path: string, body?: object, method = body ? 'POST' : 'GET', status = 200) {
    const res = await app.request(origin + '/api/' + path, {
      method, body: body && JSON.stringify(body),
      headers: {
        Origin: origin, 'Content-Type': 'application/json',
        Cookie: body ? 'cardien_session=' + token : '',
      },
    });
    const result = await res.json();
    expect(res.status, result.error?.message).toBe(status);
    return result.data;
  }
  try {
    await db.insert(siteConfig).values({ key: SITE_CONFIG_KEY, initialized: true, value: { allowAnonymous: true, loginWall: 'none' } });
    await db.insert(users).values({
      id: 'owner', name: '校友', username: 'owner', passwordHash: 'unused', role: 'super_admin', permissions: ALL_PERMISSIONS,
    });
    await db.insert(sessions).values({
      id: 's', userId: 'owner', tokenHash: sha256Hex(token), expiresAt: new Date(Date.now() + 3_600_000),
    });
    await db.insert(blocks).values({ id: 'campus', name: '校园', slug: 'campus' });
    const moment = { postKind: 'moment', block: 'campus', content: '今天天气很好，去操场走走。', isAnonymous: true };
    const first = await api('post', moment);
    expect(first.post).toMatchObject({ postKind: 'moment', title: moment.content, tocEnabled: false });
    const { id } = first;
    const content = '操场上有场篮球赛！';
    expect(await api('post', { id, content }, 'PATCH')).toMatchObject({ postKind: 'moment', title: content });
    await api('post', { id, postKind: 'article', title: '不能改为长文' }, 'PATCH', 400);
    expect((await api('post?id=' + id)).post).toMatchObject({ postKind: 'moment', content, authorId: null });
    const article = { block: 'campus', title: '操场训练计划', content: '跑步训练先热身。' };
    expect((await api('post', article)).post).toMatchObject({ title: article.title, postKind: 'article' });
    await api('post', { ...article, title: '', postKind: 'article' }, 'POST', 400);
    await api('post', { ...moment, content: '  ' }, 'POST', 400);
    await api('post', { ...moment, postKind: 'invalid' }, 'POST', 400);
    await api('post', { ...moment, content: '在操场遇见老朋友。', visibility: 'private' });
    await api('post', { ...moment, content: '操场见！', status: 'draft' });
    await db.update(posts).set({ isPinned: true }).where(eq(posts.id, id));
    expect(await api('post?block=campus&postKind=moment&limit=1')).toMatchObject({
      items: [{ id, postKind: 'moment', title: content, authorId: null }], hasMore: false,
    });
    expect((await api('post?postKind=article')).items).toMatchObject([{ postKind: 'article', title: article.title }]);
    expect(await api('search?q=操场&sort=hot&postKind=moment')).toMatchObject({
      items: [{ id, postKind: 'moment', authorId: null }], total: 1,
    });
    expect((await api('search?q=操场')).total).toBe(2);
  } finally {
    while (pending.length) await Promise.allSettled(pending.splice(0));
    await h.close();
  }
});
