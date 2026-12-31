// @vitest-environment jsdom
import { createApp, h, nextTick, type App } from 'vue';
import { createPinia, setActivePinia } from 'pinia';
import { createMemoryHistory, createRouter } from 'vue-router';
import { afterEach, expect, it, vi } from 'vitest';
import { api } from '@web/api/client';
import { useAuthStore } from '@web/stores/auth';
import { useSiteStore } from '@web/stores/site';
import AppShell from '@web/layouts/AppShell.vue';

vi.mock('@web/router', () => ({ prefetchRouteByName: vi.fn() }));

let app: App | undefined;
const field = () => document.querySelector<HTMLInputElement>('#auth-invite');
const status = () => document.querySelector('#invite-status')?.textContent;

async function mount(path: string, enabled = true, ready = true) {
  vi.stubGlobal('matchMedia', () => ({
    matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn(),
  }));
  const pinia = createPinia();
  setActivePinia(pinia);
  const site = useSiteStore();
  const auth = useAuthStore();
  site.bootstrapped = ready;
  site.applyConfig({ registrationMode: 'account', requireInviteCode: false,
    plugins: { invites: enabled, checkin: false, game: false, toys: false } });
  vi.spyOn(api, 'listPages').mockResolvedValue({ pages: [] });
  vi.spyOn(api, 'listWidgets').mockResolvedValue({ widgets: [] });
  vi.spyOn(api, 'listOAuthProviders').mockResolvedValue({ providers: [] });
  const check = vi.spyOn(api, 'checkInvite').mockResolvedValue({ valid: true });
  const router = createRouter({ history: createMemoryHistory(), routes: [
    { path: '/', name: 'feed', component: { render: () => null } },
    { path: '/:rest(.*)*', component: { render: () => null } },
  ] });
  await router.push(path);
  app = createApp({ render: () => h(AppShell) });
  app.use(pinia).use(router).mount(document.body.appendChild(document.createElement('div')));
  return { router, auth, site, check };
}

afterEach(() => {
  app?.unmount();
  app = undefined;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
  localStorage.clear();
});

it.each([
  ['/?sort=hot#invite=join2026', '/?sort=hot'],
  ['/?invite=join2026&sort=hot#more', '/?sort=hot#more'],
])('prefills after bootstrap, scrubs only the invitation and checks it once on %s', async (path, clean) => {
  const { router, auth, site, check } = await mount(path, true, false);
  expect(auth.authModalOpen).toBe(false);
  site.bootstrapped = true;
  await vi.waitFor(() => expect(field()?.value).toBe('JOIN2026'), { timeout: 4000 });
  expect(router.currentRoute.value.fullPath).toBe(clean);
  expect(auth.pendingInviteCode).toBe('');
  expect(document.querySelector('#auth-phone')).toBeNull();
  expect(document.querySelector<HTMLInputElement>('#auth-agree')?.checked).toBe(false);
  await vi.waitFor(() => expect(status()).toContain('邀请码可用'), { timeout: 2000 });
  expect(check).toHaveBeenCalledExactlyOnceWith('JOIN2026');
});

it('keeps optional entry compact, ignores stale results and clears invitations when disabled', async () => {
  const { auth, site, check } = await mount('/');
  auth.openAuthModal('register');
  await vi.waitFor(() => expect(document.querySelector('#auth-nickname')).toBeTruthy());
  expect(field()).toBeNull();
  const expand = [...document.querySelectorAll('button')].find(b => b.textContent === '填写邀请码')!;
  expand.click();
  await nextTick();
  await nextTick();
  expect(document.activeElement).toBe(field());
  let resolveFirst!: (result: { valid: boolean }) => void;
  check.mockReturnValueOnce(new Promise(resolve => { resolveFirst = resolve; }))
    .mockResolvedValueOnce({ valid: false });
  const enter = (value: string) => {
    field()!.value = value;
    field()!.dispatchEvent(new Event('input', { bubbles: true }));
  };
  enter('FIRST');
  await vi.waitFor(() => expect(check).toHaveBeenCalledTimes(1));
  enter('SECOND');
  await vi.waitFor(() => expect(field()?.getAttribute('aria-invalid')).toBe('true'));
  resolveFirst({ valid: true });
  await nextTick();
  await nextTick();
  expect(status()).toContain('失效');
  site.applyConfig({ plugins: { invites: false } });
  await nextTick();
  expect(field()).toBeNull();
  site.applyConfig({ plugins: { invites: true }, requireInviteCode: true });
  await nextTick();
  expect(field()?.required).toBe(true);
  expect(field()?.value).toBe('');
});

it.each([['/#invite=JOIN2026', false], ['/#invite=one%20two', true], ['/?invite=a&invite=b', true]] as const)(
  'drops disabled or malformed invitations without opening registration on %s', async (path, enabled) => {
    const { router, auth, check } = await mount(path, enabled);
    await vi.waitFor(() => expect(router.currentRoute.value.fullPath).toBe('/'));
    expect(auth.authModalOpen).toBe(false);
    expect(check).not.toHaveBeenCalled();
  },
);
