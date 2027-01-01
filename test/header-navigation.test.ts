// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { createApp, nextTick, type App } from 'vue';
import { createPinia, setActivePinia } from 'pinia';
import { createMemoryHistory, createRouter } from 'vue-router';
import { api } from '@web/api/client';
import AppShell from '@web/layouts/AppShell.vue';
import { useAuthStore } from '@web/stores/auth';
import { useSiteStore } from '@web/stores/site';

vi.mock('@web/router', () => ({ prefetchRouteByName: vi.fn() }));

let app: App | undefined;
const more = () => document.querySelector<HTMLButtonElement>('button[aria-controls="topbar-more-menu"]')!;

async function mountHeader(loggedIn = false) {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query.startsWith('(min-width:'), addEventListener: vi.fn(), removeEventListener: vi.fn(),
  }));
  const pinia = createPinia();
  setActivePinia(pinia);
  const site = useSiteStore();
  site.bootstrapped = true;
  site.config.loginWall = 'none';
  site.config.siteMode = 'blog';
  if (loggedIn) {
    useAuthStore().applySessionUser({ id: '1', name: 'User', role: 'user', permissions: '0', level: 1, exp: 0 });
  }
  vi.spyOn(api, 'listPages').mockResolvedValue({ pages: [] });
  vi.spyOn(api, 'listWidgets').mockResolvedValue({ widgets: [] });
  vi.spyOn(api, 'listOAuthProviders').mockResolvedValue({ providers: [] });
  const router = createRouter({ history: createMemoryHistory(), routes: [
    { path: '/', name: 'feed', component: { render: () => null } },
    { path: '/:rest(.*)*', component: { render: () => null } },
  ] });
  await router.push('/');
  app = createApp(AppShell);
  app.use(pinia).use(router).mount(document.body.appendChild(document.createElement('div')));
  await nextTick();
  return site;
}

afterEach(() => {
  app?.unmount();
  app = undefined;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
  localStorage.clear();
});

it('keeps only fully fitting links in the header and all destinations in More', async () => {
  let resize!: () => void;
  vi.stubGlobal('ResizeObserver', class {
    constructor(private notify: () => void) {}
    observe(el: Element) { if (el.matches('.custom-nav')) resize = this.notify; }
    disconnect() {}
  });
  const site = await mountHeader();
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
