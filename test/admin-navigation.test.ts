// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { createPinia } from 'pinia';
import { createApp, h, nextTick } from 'vue';
import { createMemoryHistory, createRouter } from 'vue-router';
import { ADMIN_PERMISSIONS, PERM } from '@shared/permissions';
import { DESKTOP_QUERY } from '@web/composables/useMediaQuery';
import { useAuthStore } from '@web/stores/auth';
import AdminLayout from '@web/views/admin/AdminLayout.vue';

async function mountAdmin(permissions: bigint = PERM.ACCESS_ADMIN) {
  const pinia = createPinia();
  useAuthStore(pinia).applySessionUser({
    id: '1', name: '管理员', role: 'admin', permissions: String(permissions), level: 1, exp: 0,
  });
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/:rest(.*)*', component: { render: () => h('button', '刷新') } }],
  });
  await router.push('/admin/overview');
  const app = createApp(AdminLayout);
  app.component('t-alert', { render: () => null });
  app.component('t-button', { render: () => null });
  const host = document.body.appendChild(document.createElement('div'));
  app.use(pinia).use(router).mount(host);
  return { app, router, host };
}

it('lets keyboard users skip the admin navigation without changing the route', async () => {
  const { app, router, host } = await mountAdmin();
  try {
    const skip = host.querySelector<HTMLAnchorElement>('a[href],button')!;
    const main = host.querySelector('main')!;
    expect(skip.textContent).toBe('跳到正文');
    expect(skip.hash).toBe('#' + main.id);
    main.scrollIntoView = vi.fn();
    skip.focus();
    skip.click();
    expect(document.activeElement).toBe(main);
    expect(main.scrollIntoView).toHaveBeenCalledWith({ block: 'start' });
    expect(router.currentRoute.value.fullPath).toBe('/admin/overview');
  } finally {
    app.unmount();
    host.remove();
  }
});

it('closes the mobile menu on Escape, focus exit, navigation and resizing', async () => {
  const desktop = new EventTarget();
  vi.stubGlobal('matchMedia', (query: string) => query === DESKTOP_QUERY ? desktop : new EventTarget());
  const { app, router, host } = await mountAdmin(ADMIN_PERMISSIONS);
  try {
    const toggle = host.querySelector<HTMLButtonElement>('button[aria-controls="admin-menu"]')!;
    const main = host.querySelector('main')!;
    const open = async () => {
      toggle.click();
      await nextTick();
      const first = host.querySelector('#admin-menu button')!;
      expect(document.activeElement).toBe(first);
      return first;
    };
    const closed = async () => {
      await nextTick();
      expect(toggle.getAttribute('aria-expanded')).toBe('false');
      await vi.waitFor(() => expect(host.querySelector('#admin-menu')).toBeNull());
    };
    const first = await open();
    first.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await closed();
    expect(document.activeElement).toBe(toggle);

    await open();
    main.focus();
    await closed();
    expect(document.activeElement).toBe(main);

    await open();
    [...host.querySelectorAll<HTMLButtonElement>('#admin-menu button')].find(b => b.textContent?.trim() === '用户')!.click();
    await closed();
    expect(router.currentRoute.value.path).toBe('/admin/users');
    expect(document.activeElement).toBe(main);

    await open();
    desktop.dispatchEvent(Object.assign(new Event('change'), { matches: true }));
    await closed();
    expect(document.activeElement).toBe(main);
  } finally {
    app.unmount();
    host.remove();
    vi.unstubAllGlobals();
  }
});
