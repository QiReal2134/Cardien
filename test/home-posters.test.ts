// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { createApp, h, nextTick, type App } from 'vue';
import { createPinia, setActivePinia } from 'pinia';
import { createMemoryHistory, createRouter, RouterView } from 'vue-router';
import { api } from '@web/api/client';
import { useSiteStore } from '@web/stores/site';
import CommunityLayout from '@web/components/CommunityLayout.vue';
import FeedView from '@web/views/feed/FeedView.vue';
import ArticlesView from '@web/views/articles/ArticlesView.vue';

let app: App | undefined;
const rows = () => [...document.querySelectorAll('[data-article], .home-poster')]
  .map(el => el.getAttribute('data-article') ?? 'poster');

async function mountHome(desktop: boolean, ids = ['1', '2', '3']) {
  const listeners = new Set<(event: { matches: boolean }) => void>();
  vi.stubGlobal('matchMedia', (query: string) => {
    const track = query === '(min-width: 1024px)';
    return {
      matches: track && desktop,
      addEventListener: (_: string, fn: () => void) => track && listeners.add(fn),
      removeEventListener: (_: string, fn: () => void) => listeners.delete(fn),
    };
  });
  const pinia = createPinia();
  setActivePinia(pinia);
  const site = useSiteStore();
  site.bootstrapped = true;
  site.config.plugins.recommend = false;
  site.config.plugins.checkin = false;
  site.config.posterEnabled = true;
  site.config.posterSlides = [{ url: '/poster-default.png', link: '' }];
  const items = ids.map(id => ({ id, title: `Post ${id}`, content: '', createdAt: '2026-01-01T00:00:00Z' }));
  vi.spyOn(api, 'listWidgets').mockResolvedValue({ widgets: [] });
  const list = vi.spyOn(api, 'listPosts').mockResolvedValue({ items });
  vi.spyOn(api, 'search').mockResolvedValue({ items, total: items.length, hasMore: false, nextOffset: null });
  const router = createRouter({ history: createMemoryHistory(), routes: [
    { path: '/', name: 'feed', component: FeedView },
    { path: '/articles', name: 'articles', component: ArticlesView },
    { path: '/:rest(.*)*', component: { render: () => null } },
  ] });
  await router.push('/');
  app = createApp({ render: () => h(CommunityLayout, null, { default: () => h(RouterView) }) });
  app.use(pinia).use(router).mount(document.body.appendChild(document.createElement('div')));
  await vi.waitFor(() => expect(document.querySelector('.home-poster img')).toBeTruthy());
  return { site, router, list, resize: (matches: boolean) => listeners.forEach(fn => fn({ matches })) };
}

afterEach(() => {
  app?.unmount();
  app = undefined;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
  localStorage.clear();
});

it('moves one poster between the sidebar and feed without refetching or reordering posts', async () => {
  const { site, resize, list } = await mountHome(true);
  expect(document.querySelector('aside > :first-child img')?.getAttribute('src')).toBe('/poster-default.png');
  await vi.waitFor(() => expect(rows()).toEqual(['1', '2', '3', 'poster']));
  resize(false);
  await nextTick();
  expect(rows()).toEqual(['1', '2', 'poster', '3']);
  expect(document.querySelector('aside')).toBeNull();
  site.config.posterEnabled = false;
  await vi.waitFor(() => expect(rows()).toEqual(['1', '2', '3']));
  site.config.posterEnabled = true;
  site.config.posterSlides = [{ url: '', link: '' }];
  resize(true);
  await nextTick();
  expect(document.querySelector('aside')).toBeNull();
  // The desktop ranking uses the same endpoint as the main feed.
  expect(list.mock.calls.filter(([query]) => query?.sort !== 'likes')).toHaveLength(1);
});

it.each([true, false])('keeps search and article lists free of posters (desktop %s)', async desktop => {
  const { router } = await mountHome(desktop, ['1']);
  await vi.waitFor(() => expect(rows()).toEqual(['1', 'poster']));
  for (const path of ['/?q=music', '/articles']) {
    await router.push(path);
    await vi.waitFor(() => expect(rows()).toEqual(['1']));
  }
});

it('keeps the empty mobile homepage and its poster visible together', async () => {
  await mountHome(false, []);
  expect(rows()).toEqual(['poster']);
  expect(document.querySelector('.stream-state')?.textContent).toContain('暂无动态');
});
