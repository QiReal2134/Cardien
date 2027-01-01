// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { createPinia } from 'pinia';
import { createApp, h } from 'vue';
import { createMemoryHistory, createRouter } from 'vue-router';
import { PERM } from '@shared/permissions';
import { useAuthStore } from '@web/stores/auth';
import AdminLayout from '@web/views/admin/AdminLayout.vue';

it('lets keyboard users skip the admin navigation without changing the route', async () => {
  const pinia = createPinia();
  useAuthStore(pinia).applySessionUser({
    id: '1', name: '管理员', role: 'admin', permissions: String(PERM.ACCESS_ADMIN), level: 1, exp: 0,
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
