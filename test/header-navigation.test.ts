// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { createApp, nextTick, type App } from 'vue';
import { createPinia, setActivePinia } from 'pinia';
import { createMemoryHistory, createRouter } from 'vue-router';
import { api, type PostItem } from '@web/api/client';
import AppShell from '@web/layouts/AppShell.vue';
import { useAuthStore } from '@web/stores/auth';
import { useSiteStore } from '@web/stores/site';

vi.mock('@web/router', () => ({ prefetchRouteByName: vi.fn() }));

let app: App | undefined;
const more = () => document.querySelector<HTMLButtonElement>('button[aria-controls="topbar-more-menu"]')!;

async function mountHeader(loggedIn = false, wide = false, posts: PostItem[] = []) {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query.startsWith('(min-width:') && (wide || !query.includes('1280')), addEventListener: vi.fn(), removeEventListener: vi.fn(),
  }));
  const pinia = createPinia();
  setActivePinia(pinia);
  const site = useSiteStore();
  site.bootstrapped = true;
  site.config.loginWall = 'none';
  if (loggedIn) {
    useAuthStore().applySessionUser({ id: '1', name: 'User', role: 'user', permissions: '0', level: 1, exp: 0 });
  }
  vi.spyOn(api, 'listPosts').mockResolvedValue({ items: posts });
  vi.spyOn(api, 'listPages').mockResolvedValue({ pages: [] });
  vi.spyOn(api, 'listWidgets').mockResolvedValue({ widgets: [] });
  vi.spyOn(api, 'listOAuthProviders').mockResolvedValue({ providers: [] });
  const router = createRouter({ history: createMemoryHistory(), routes: [
    { path: '/', name: 'feed', component: { render: () => null } },
    ...['toys', 'messages', 'game', 'me', 'compose'].map(name => ({
      path: '/' + name, name, component: { render: () => null },
    })),
    { path: '/:rest(.*)*', component: { render: () => null } },
  ] });
  await router.push('/');
  app = createApp(AppShell);
  app.use(pinia).use(router).mount(document.body.appendChild(document.createElement('div')));
  await nextTick();
  return { site, router };
}

afterEach(() => {
  app?.unmount();
  app = undefined;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
  localStorage.clear();
});

it('keeps the desktop forum search and side navigation mounted across feature pages', async () => {
  const { router } = await mountHeader(false, true);
  const search = document.querySelector('header input[type="search"]');
  const nav = document.querySelector('nav[aria-label="主要导航"]');
  expect(search).toBeTruthy();
  expect(nav).toBeTruthy();
  for (const path of ['/toys', '/messages', '/game', '/me', '/compose', '/']) {
    await router.push(path);
    expect(document.querySelector('header input[type="search"]')).toBe(search);
    expect(document.querySelector('nav[aria-label="主要导航"]')).toBe(nav);
    expect(document.querySelector('nav[aria-label="顶部导航"]')).toBeNull();
    expect(document.querySelector('.skip-link')?.getAttribute('href')).toBe('#community-content');
  }
});

it('only ranks published public posts from open boards and hides the ranking behind a login wall', async () => {
  const entry: PostItem = {
    id: '1', title: '公开活动', content: '公开活动', createdAt: '2026-01-01', blockId: 'public',
    status: 'published', visibility: 'public', likeCount: 10,
  };
  const { site } = await mountHeader(false, true, [
    entry, { ...entry, id: '2', blockId: 'members' }, { ...entry, id: '3', publiclyVisible: false },
    { ...entry, id: '4', likeCount: 0 }, { ...entry, id: '5', status: 'pending' },
  ]);
  site.blocks = [
    { id: 'public', name: '公开', slug: 'public' },
    { id: 'members', name: '内部', slug: 'members', isPrivate: true },
  ];
  await nextTick();
  await nextTick();
  expect(api.listPosts).toHaveBeenCalledWith({ sort: 'likes', limit: 5 });
  const selector = '[aria-label="校园热榜"]';
  expect([...document.querySelectorAll(selector + ' a')].map(link => link.getAttribute('href'))).toEqual(['/post/1']);
  site.config.loginWall = 'hard';
  await nextTick();
  expect(document.querySelector(selector)).toBeNull();
});

it('keeps only fully fitting links in the header and all destinations in More', async () => {
  let resize!: () => void;
  vi.stubGlobal('ResizeObserver', class {
    constructor(private notify: () => void) {}
    observe(el: Element) { if (el.matches('.custom-nav')) resize = this.notify; }
    disconnect() {}
  });
  const { site } = await mountHeader();
  site.config.customNavLinks = [
    { id: 'about', label: '关于本站', url: '/page/about' },
    { id: 'external', label: 'W'.repeat(24), url: 'https://example.com/' },
  ];
  await nextTick();
  const nav = document.querySelector<HTMLElement>('.custom-nav')!;
  const [first, second] = nav.querySelectorAll('a');
  vi.spyOn(first, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 80, 56));
  vi.spyOn(second, 'getBoundingClientRect').mockReturnValue(new DOMRect(82, 0, 300, 56));
  const bounds = vi.spyOn(nav, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 382, 56));
  resize();
  expect(second.hasAttribute('data-fits')).toBe(true);
  second.focus();
  bounds.mockReturnValue(new DOMRect(0, 0, 280, 56));
  resize();
  expect(first.hasAttribute('data-fits')).toBe(true);
  expect(second.hasAttribute('data-fits')).toBe(false);
  expect(document.activeElement).toBe(more());
  more().click();
  await nextTick();
  expect(document.querySelector('[role="menu"] a[href="/page/about"]')).toBeTruthy();
  expect(document.querySelector('[role="menu"] a[href="https://example.com/"][target="_blank"]')).toBeTruthy();
});

it.each([false, true])('returns focus to More on Escape from feedback or login (member = %s)', async loggedIn => {
  await mountHeader(loggedIn);
  more().click();
  await nextTick();
  const feedback = [...document.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]')]
    .find(el => el.textContent?.includes('反馈问题'))!;
  feedback.focus();
  feedback.click();
  await vi.waitFor(() => expect(document.activeElement?.closest('[aria-modal="true"]')?.getAttribute('aria-label'))
    .toBe(loggedIn ? '快捷问题反馈' : '用户认证'), { timeout: 5000 });
  document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await nextTick();
  expect(document.activeElement).toBe(more());
  expect(more().getAttribute('aria-expanded')).toBe('false');
});
