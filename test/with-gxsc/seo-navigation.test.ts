// @vitest-environment jsdom
import { expect, it } from 'vitest';
import { effectScope, nextTick, reactive } from 'vue';
import { createPinia, setActivePinia } from 'pinia';
import { createMemoryHistory, createRouter } from 'vue-router';
import { installPageMetadata, setPostMetadata } from '@web/utils/seo';
import { useSiteStore } from '@web/stores/site';
import type { PostItem } from '@web/api/client';
import { GAME_INSTALLED, FORUM_PLUGINS, LEGACY_PLUGINS, type PluginFlags } from '@shared/plugins';
import type { SiteConfig } from '@shared/constants';

type SiteConfigWithPlugins = SiteConfig & { plugins?: PluginFlags };

it('keeps one canonical and removes public metadata on private navigation or visibility changes', async () => {
  setActivePinia(createPinia());
  const site = useSiteStore();
  site.bootstrapped = true;
  site.config.siteName = '测试社区';
  site.config.loginWall = 'none';
  site.blocks = [
    { id: '1', name: '生活', slug: 'life', isPrivate: false },
    { id: '2', name: '内部讨论', slug: 'closed', isPrivate: true },
  ];
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/:pathMatch(.*)*', component: { render: () => null } }],
  });
  const scope = effectScope();
  const canonical = () => document.head.querySelector('link[rel="canonical"]')?.getAttribute('href');
  const checkPrivate = () => {
    expect(canonical()).toBeUndefined();
    expect(document.head.querySelector('meta[name="robots"]')?.getAttribute('content')).toContain('noindex');
    expect(document.head.innerHTML).not.toMatch(/ld\+json|og:title|内部讨论|公开标题|私密标题/);
  };
  try {
    document.head.innerHTML = '<meta name="site-origin" content="https://wall.example">';
    scope.run(() => installPageMetadata(router));
    await router.push('/articles?block=life&sort=hot');
    expect(canonical()).toBe('https://wall.example/articles?block=life');
    expect(document.title).toBe('生活 · 测试社区');
    await router.push('/articles?block=closed');
    checkPrivate();
    await router.push('/post/123');
    const post = reactive<PostItem>({
      id: '123', title: '公开标题', content: '</script><img src=x>', isAnonymous: true,
      authorRealName: '真实姓名', authorName: '真实姓名', publiclyVisible: true,
      createdAt: '2026-01-01T00:00:00Z', publishedAt: '2026-03-01T00:00:00Z', status: 'published', visibility: 'public',
    });
    setPostMetadata(post);
    await nextTick();
    expect(canonical()).toBe('https://wall.example/post/123');
    expect(document.title).toBe('公开标题 · 测试社区');
    expect(document.head.querySelector('meta[property="article:published_time"], meta[name="article:published_time"]')?.getAttribute('content')).toBe(post.publishedAt);
    expect(document.head.querySelector('script[type="application/ld+json"]')?.textContent).toContain('"datePublished":"2026-03-01T00:00:00Z"');
    expect(document.head.innerHTML).not.toContain('真实姓名');
    expect(document.querySelector('img')).toBeNull();
    post.visibility = 'private';
    await nextTick();
    checkPrivate();
    await router.push('/post/456');
    setPostMetadata({ ...post, id: '456', visibility: 'public', title: '私密标题', publiclyVisible: false });
    await nextTick();
    checkPrivate();
    await router.push('/messages');
    checkPrivate();
    await router.push('/articles');
    expect(document.head.querySelectorAll('link[rel="canonical"]')).toHaveLength(1);
    expect(canonical()).toBe('https://wall.example/articles');
    site.config.loginWall = 'hard';
    await nextTick();
    checkPrivate();
  } finally {
    scope.stop();
    document.head.replaceChildren();
  }
});

it('omits canonical and metadata for disabled game and toys routes', async () => {
  setActivePinia(createPinia());
  const site = useSiteStore();
  site.bootstrapped = true;
  site.config.siteName = '测试社区';
  site.config.loginWall = 'none';
  (site.config as SiteConfigWithPlugins).plugins = { ...FORUM_PLUGINS };
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/game', component: { render: () => null }, meta: { title: '游戏' } },
      { path: '/toys', component: { render: () => null }, meta: { title: '小工具' } },
      { path: '/toys/transfer/:code?', component: { render: () => null }, meta: { title: '文件快传' } },
      { path: '/:pathMatch(.*)*', component: { render: () => null } },
    ],
  });
  const scope = effectScope();
  const canonical = () => document.head.querySelector('link[rel="canonical"]')?.getAttribute('href');
  const expectNoindex = () => {
    expect(canonical()).toBeUndefined();
    expect(document.head.querySelector('meta[name="robots"]')?.getAttribute('content')).toContain('noindex');
    expect(document.head.innerHTML).not.toMatch(/ld\+json|og:title/);
    expect(document.title).toBe('测试社区');
  };
  try {
    document.head.innerHTML = '<meta name="site-origin" content="https://forum.example">';
    scope.run(() => installPageMetadata(router));
    await router.push('/game');
    expectNoindex();
    await router.push('/toys');
    expectNoindex();
    await router.push('/toys/transfer/ABCD');
    expectNoindex();

    (site.config as SiteConfigWithPlugins).plugins = { ...FORUM_PLUGINS, toys: true };
    await router.push('/toys');
    await nextTick();
    expect(canonical()).toBe('https://forum.example/toys');
    expect(document.title).toBe('小工具 · 测试社区');
    await router.push('/game');
    expectNoindex();

    (site.config as SiteConfigWithPlugins).plugins = { ...LEGACY_PLUGINS };
    await nextTick();
    if (GAME_INSTALLED) {
      expect(canonical()).toBe('https://forum.example/game');
      expect(document.title).toBe('游戏 · 测试社区');
    } else expectNoindex();
  } finally {
    scope.stop();
    document.head.replaceChildren();
  }
});
