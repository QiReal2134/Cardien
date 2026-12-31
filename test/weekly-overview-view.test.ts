// @vitest-environment jsdom
import { createPinia } from 'pinia';
import { createApp, nextTick } from 'vue';
import { expect, it, vi } from 'vitest';
import { api } from '@web/api/client';
import Overview from '@web/views/admin/OverviewView.vue';

it('shows the seven-day reporting window, invited registrations, distinct authors and return definition', async () => {
  const load = vi.spyOn(api, 'adminOverview').mockResolvedValue({
    weekly: {
      startDate: '2026-01-26', endDate: '2026-02-01', newUsers: 12, invitedUsers: 3,
      postingUsers: 5, returningUsers: 0,
    },
  });
  const root = document.createElement('div');
  const app = createApp(Overview).use(createPinia());
  for (const tag of ['t-card', 't-button', 't-alert', 't-tag']) {
    app.component(tag, { template: '<div><slot /></div>' });
  }
  try {
    app.mount(root);
    await vi.waitFor(() => expect(root.querySelector('#weekly-heading')?.textContent).toContain('01-26 至 02-01'));
    await nextTick();
    expect([...root.querySelectorAll('.weekly dl > div')].map(el => el.textContent?.trim()))
      .toEqual(['新增注册12', '受邀注册3', '发帖人数5', '回访人数0 注册次日起访问']);
  } finally {
    app.unmount();
    load.mockRestore();
  }
});
