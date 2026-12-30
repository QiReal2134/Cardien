import { expect, it } from 'vitest';
import { readFile } from 'node:fs/promises';
import { eq } from 'drizzle-orm';
import { createApp } from '@server/app';
import { createPgliteDb } from '@server/db/client';
import { SITE_CONFIG_CACHE_KEY, SITE_CONFIG_KEY } from '@server/db/queries/config';
import { siteConfig } from '@server/db/schema';
import { MemoryKvStore } from '@server/services/cache-kv';
import { MemoryStorageService } from '@server/services/storage-r2';
import { GAME_INSTALLED, GXSC_INSTALLED, PLUGIN_DEFINITIONS, type PluginId } from '@shared/plugins';

// This file ships in the independent core; import only public core contracts.
it('runs a complete forum lifecycle with the installed component set', async () => {
  const db = await createPgliteDb({ applySchema: true });
  const kv = new MemoryKvStore();
  const origin = 'https://core.example.test';
  const setupToken = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718';
  const app = createApp({ db: db.db, kv, storage: new MemoryStorageService(),
    env: { NODE_ENV: 'production', SITE_ORIGIN: origin, SETUP_TOKEN: setupToken, IP_RATE_LIMIT: 500 },
  });
  async function request(path: string, body?: unknown, cookie = '', method = body === undefined ? 'GET' : 'POST') {
    const res = await app.request(origin + path, { method,
      headers: { Cookie: cookie, Origin: origin, 'Sec-Fetch-Site': 'same-origin',
        'EO-Connecting-IP': '203.0.113.26', 'Content-Type': 'application/json',
        ...(path === '/api/setup/initialize' ? { 'x-setup-token': setupToken } : {}),
      }, body: body === undefined ? undefined : JSON.stringify(body),
    });
    const json = await res.json();
    return { status: res.status, data: json.data ?? json, cookie: res.headers.get('set-cookie')?.split(';')[0] };
  }
  const ids: PluginId[] = ['game', 'toys', 'chat', 'checkin', 'levels', 'invites', 'polls', 'recommend'];
  try {
    expect((await request('/api/setup/initialize', { siteMode: 'forum', adminUsername: 'coreowner', adminPassword: 'OwnerPass123!' })).status).toBe(200);
    const admin = await request('/api/auth/login', { account: 'coreowner', password: 'OwnerPass123!' });
    expect(admin.cookie).toBeTruthy();
    const patch = (body: unknown) => request('/api/admin/config', body, admin.cookie, 'PUT');
    expect((await patch({ moderationMode: 'normal' })).status).toBe(200);
    expect((await request('/api/admin/blocks', { slug: 'core-news', name: '社区消息' }, admin.cookie)).status).toBe(200);
    expect((await request('/api/auth/register', { nickname: '核心读者', username: 'corereader', password: 'ReaderPass123!' })).status).toBe(200);
    const reader = await request('/api/auth/login', { account: 'corereader', password: 'ReaderPass123!' });
    expect(reader.cookie).toBeTruthy();
    const source = '## 本周安排\n\n周三**照常开放**。\n\n- [ ] 借书\n\n[阅览室](/articles)';
    const post = await request('/api/post', { block: 'core-news', title: '图书馆开放', content: source }, reader.cookie);
    expect(post.status).toBe(200);
    const id = post.data.id as string;
    expect((await request('/api/post?id=' + id)).data.post).toMatchObject({ title: '图书馆开放', content: source });
    const revised = source.replace('[ ]', '[x]') + '\n\n| 日期 | 时间 |\n| --- | --- |\n| 周三 | 9:00 |';
    expect((await request('/api/post', { id, content: revised }, reader.cookie, 'PATCH')).status).toBe(200);
    expect((await request('/api/post?id=' + id)).data.post).toMatchObject({ title: '图书馆开放', content: revised });
    expect((await request('/api/post/comments', { postId: id, content: '收到通知' }, reader.cookie)).status).toBe(200);
    expect((await request('/api/post?id=' + id)).data.post.commentCount).toBe(1);

    const overview = await request('/api/admin/overview', undefined, admin.cookie);
    expect(overview.status).toBe(200);
    const { dailyTrend, trend, trends, kpi } = overview.data;
    expect(dailyTrend).toHaveLength(30);
    expect(trend).toEqual(dailyTrend.slice(-7));
    expect(trends['7d']).toEqual(trend.map((day: { count: number }) => day.count));
    expect(trends['30d']).toHaveLength(7);
    expect(trends['30d'].reduce((sum: number, n: number) => sum + n, 0)).toBe(1);
    // Comments must not inflate daily or monthly root-post counts.
    expect(kpi.totalPosts).toBe(1);
    expect(dailyTrend.reduce((sum: number, day: { count: number }) => sum + day.count, 0)).toBe(1);
    expect(dailyTrend.at(-1).count).toBe(kpi.postsToday);
    for (let i = 1; i < dailyTrend.length; i++) {
      expect(Date.parse(dailyTrend[i].date) - Date.parse(dailyTrend[i - 1].date)).toBe(86_400_000);
    }

    expect((await request('/api/search?q=' + encodeURIComponent('图书馆'))).data.items).toContainEqual(expect.objectContaining({ id }));
    expect((await request('/api/post/pin', { id }, admin.cookie)).status).toBe(200);
    expect((await request('/api/recommend/pin', { targetType: 'post', targetId: id }, admin.cookie, 'DELETE')).status).toBe(200);

    const config = (await request('/api/config')).data;
    const active = ids.filter(id => id === 'game' ? GAME_INSTALLED : GXSC_INSTALLED);
    expect(PLUGIN_DEFINITIONS.map(d => d.id).sort()).toEqual(active.sort());
    expect((await request('/api/game/lobby', undefined, admin.cookie)).status).toBe(404);
    expect((await patch({ plugins: { game: true } })).status).toBe(GAME_INSTALLED ? 200 : 400);
    if (GAME_INSTALLED) {
      await kv.delete(SITE_CONFIG_CACHE_KEY);
      expect((await request('/api/game/lobby', undefined, admin.cookie)).status).toBe(200);
      expect((await patch({ plugins: { game: false } })).status).toBe(200);
    }
    if (GXSC_INSTALLED) {
      const manifest = JSON.parse(await readFile(new URL('../GXSC-plugin/manifest.json', import.meta.url), 'utf8'));
      expect(manifest).toMatchObject({
        id: 'GXSC-plugin', cardienApi: 1,
        entries: { server: 'server/index.ts', shared: 'shared/index.ts', web: 'web/index.ts' },
      });
      expect(config.plugins).toEqual({ game: false, toys: false, chat: false, checkin: false, levels: true, invites: true, polls: true, recommend: true });
      expect((await request('/api/recommend')).status).toBe(200);
      expect((await patch({ plugins: { recommend: false } })).status).toBe(200);
      expect((await request('/api/recommend')).status).toBe(404);
      expect((await patch({ plugins: { recommend: true } })).status).toBe(200);
      expect((await request('/api/recommend')).status).toBe(200);
    } else {
      const disabled = Object.fromEntries(ids.map(key => [key, false]));
      expect(config.plugins).toEqual(disabled);
      expect(post.data.expAwarded).toBe(0);
      const paths = ['/api/chat/rooms', '/api/checkin/status', '/api/toys/quizzes', '/api/game/lobby', '/api/auth/invites', '/api/admin/titles', '/api/recommend'];
      for (const path of paths) expect((await request(path, undefined, admin.cookie)).status).toBe(404);
      expect((await request('/api/vote/cast', { postId: id, optionIndex: 0 }, reader.cookie)).status).toBe(404);
      expect((await request('/api/post', { block: 'core-news', title: '调查', content: '选择时间', pollOptions: ['上午', '下午'] }, reader.cookie)).status).toBe(404);
      expect((await patch({ plugins: { polls: true } })).status).toBe(400);
      expect((await patch({ requireInviteCode: true })).status).toBe(400);
      // Simulate removing the component from a populated database. No save in core
      // may erase its dormant settings or silently reopen invite-only registration.
      const where = eq(siteConfig.key, SITE_CONFIG_KEY);
      const [row] = await db.db.select().from(siteConfig).where(where);
      const dormant = { chat: true, polls: false, invites: true };
      await db.db.update(siteConfig).set({ value: { ...row.value, requireInviteCode: true, plugins: dormant } }).where(where);
      await kv.delete(SITE_CONFIG_CACHE_KEY);
      expect((await request('/api/config')).data.plugins).toEqual(disabled);
      expect((await patch({ siteIntro: '核心独立站点' })).status).toBe(200);
      expect((await db.db.select().from(siteConfig).where(where))[0].value.plugins).toEqual(GAME_INSTALLED ? { ...dormant, game: false } : dormant);
      const signup = { nickname: '新成员', password: 'AnotherPass123!' };
      expect((await request('/api/auth/register', signup)).status).toBe(403);
      expect((await request('/api/auth/register', { ...signup, inviteCode: 'AABBCCDD' })).status).toBe(403);
    }
  } finally {
    await db.close();
  }
});
