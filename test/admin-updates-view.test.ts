// @vitest-environment jsdom
import { createPinia } from 'pinia';
import { createApp, type App } from 'vue';
import { afterEach, expect, it, vi } from 'vitest';
import { api, type UpdateCheckResult, type UpdateComponent, type UpdateStatusPayload } from '@web/api/client';
import { confirmState, resolveConfirm } from '@web/composables/useConfirm';
import { useAuthStore } from '@web/stores/auth';
import Overview from '@web/views/admin/OverviewView.vue';

const installed = vi.hoisted(() => ({ gxsc: false, game: false }));
vi.mock('@shared/plugins', async (original) => ({
  ...await original<typeof import('@shared/plugins')>(),
  get GXSC_INSTALLED() { return installed.gxsc; },
  get GAME_INSTALLED() { return installed.game; },
}));

let app: App;
const host = document.createElement('div');
const status: UpdateStatusPayload = {
  component: 'gxsc', state: 'success', step: null, message: null, requestId: 'previous',
  startedAt: null, finishedAt: null, updatedAt: null, fromVersion: '1.3.5', toVersion: '1.3.6',
  logTail: 'previous log', stale: false,
};

function result(component: UpdateComponent): UpdateCheckResult {
  return {
    component, repo: '', currentVersion: '1.0.0', latestVersion: '1.1.0', hasUpdate: true,
    reachable: true, error: null, checkedAt: '', releaseUrl: null, releaseName: null,
    publishedAt: null, notes: null, assetUrl: 'https://github.com/example/bundle.tar.gz',
  };
}

async function mount({ gxsc = true, game = true, owner = true, configured = true } = {}) {
  vi.useFakeTimers();
  Object.assign(installed, { gxsc, game });
  const pinia = createPinia();
  vi.spyOn(useAuthStore(pinia), 'canAdmin').mockImplementation(cap => owner && cap === 'manageConfig');
  vi.spyOn(api, 'adminOverview').mockResolvedValue({});
  const read = vi.spyOn(api, 'adminUpdateStatus').mockResolvedValue({ configured, status });
  const check = vi.spyOn(api, 'adminCheckUpdate').mockImplementation(async (component = 'core') => result(component));
  const apply = vi.spyOn(api, 'adminApplyUpdate').mockResolvedValue({
    triggered: true,
    request: { component: 'game', id: 'next', requestedAt: '', requestedBy: '', targetTag: 'v1.1.0' },
  });
  app = createApp(Overview).use(pinia);
  for (const tag of ['t-card', 't-tag', 't-alert']) {
    app.component(tag, { template: '<div><slot /></div>' });
  }
  app.component('t-button', { template: '<button><slot /></button>' });
  app.mount(host);
  await vi.advanceTimersByTimeAsync(0);
  return { read, check, apply };
}

afterEach(() => {
  app?.unmount();
  resolveConfirm(false);
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function button(label: string) {
  return [...host.querySelectorAll('button')].find(b => b.textContent?.trim() === label);
}

async function click(label: string) {
  button(label)!.click();
  await vi.advanceTimersByTimeAsync(0);
}

it('offers all three updates, confirms Game, locks other actions and rechecks the combination on success', async () => {
  const { check, apply, read } = await mount();
  expect(host.textContent).toContain('上次更新');
  await click('查看日志');
  expect(host.textContent).toContain('previous log');
  for (const label of ['Cardien', 'GXSC-plugin', 'Game-plugin']) {
    await click(`检查 ${label} 更新`);
    expect(button(`更新 ${label}`)?.disabled).toBe(false);
  }
  await click('更新 Game-plugin');
  expect(confirmState.title).toBe('更新 Game-plugin');
  expect(confirmState.message).toContain('v1.1.0');
  expect(apply).not.toHaveBeenCalled();
  resolveConfirm(true);
  await vi.advanceTimersByTimeAsync(0);
  expect(apply).toHaveBeenCalledWith({ component: 'game', targetTag: 'v1.1.0' });
  expect(button('更新 Cardien')?.disabled).toBe(true);
  expect(host.textContent).not.toContain('上次更新');
  read.mockResolvedValue({
    configured: true, status: { ...status, requestId: 'next', component: 'game', fromVersion: '1.0.0', toVersion: '1.1.0', logTail: 'new log' },
  });
  check.mockClear().mockImplementation(async (component = 'core') => ({
    ...result(component), currentVersion: '1.1.0', hasUpdate: false,
  }));
  await vi.advanceTimersByTimeAsync(2000);
  expect(check.mock.calls).toEqual([['core'], ['gxsc'], ['game']]);
  expect(host.textContent).toContain('Game-plugin · 更新完成');
  expect(host.textContent).not.toContain('new log');
  expect(button('检查 Game-plugin 更新')?.disabled).toBe(false);
});

it('lets a Game-only site retry a missing combination without offering an incompatible update', async () => {
  const { check } = await mount({ gxsc: false });
  expect(button('检查 GXSC-plugin 更新')).toBeUndefined();
  check.mockResolvedValueOnce({ ...result('game'), assetUrl: null });
  await click('检查 Game-plugin 更新');
  expect(host.textContent).toContain('v1.1.0 暂无匹配安装包');
  expect(button('更新 Game-plugin')).toBeUndefined();
  await click('检查 Game-plugin 更新');
  expect(button('更新 Game-plugin')?.disabled).toBe(false);
});

it('hides uninstalled Game and disables apply when the runner is unavailable', async () => {
  await mount({ game: false, configured: false });
  expect(button('检查 Game-plugin 更新')).toBeUndefined();
  await click('检查 GXSC-plugin 更新');
  expect(button('更新 GXSC-plugin')?.disabled).toBe(true);
  expect(host.textContent).toContain('自动更新未部署');
});

it('keeps update checks and history owner-only', async () => {
  const { read } = await mount({ owner: false });
  expect(read).not.toHaveBeenCalled();
  expect(button('检查 Game-plugin 更新')).toBeUndefined();
  expect(button('查看日志')).toBeUndefined();
});
