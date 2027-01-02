// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { api, ApiError } from '@web/api/client';
import { useAuthStore } from '@web/stores/auth';
import { useSiteStore } from '@web/stores/site';

const user = { id: 'reader', name: '读者', role: 'user' as const, permissions: '31', exp: 0, level: 1 };
const board = { id: 'b_share', slug: 'share', name: '交流', postCount: 1 };

function pending<T>() {
  let finish!: (value: T) => void;
  const promise = new Promise<T>(resolve => { finish = resolve; });
  return { promise, finish };
}

beforeEach(() => {
  setActivePinia(createPinia());
  useAuthStore().applySessionUser(user);
});
afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
});

it.each(['switch', 'logout', 'expire'] as const)('ignores a late profile save after %s', async change => {
  const auth = useAuthStore();
  const late = pending<Awaited<ReturnType<typeof api.updateProfile>>>();
  vi.spyOn(api, 'updateProfile').mockReturnValue(late.promise);
  const save = auth.updateProfile({ nickname: '旧名字' });
  if (change === 'switch') auth.applySessionUser({ ...user, id: 'second' });
  else if (change === 'expire') auth.markSessionExpired();
  else {
    vi.spyOn(api, 'logout').mockResolvedValue({ loggedOut: true });
    await auth.explicitLogout();
  }
  late.finish({ updated: true, user: { ...user, name: '旧名字' } });
  await save;
  expect(auth.currentUid).toBe(change === 'switch' ? 'second' : change === 'expire' ? user.id : null);
  expect(auth.isLoggedIn).toBe(change === 'switch');
  expect(auth.user?.name).not.toBe('旧名字');
});

it('clears the loading state when a bootstrap is invalidated without a replacement', async () => {
  const site = useSiteStore();
  const late = pending<Awaited<ReturnType<typeof api.bootstrap>>>();
  vi.spyOn(api, 'bootstrap').mockReturnValue(late.promise);
  const read = site.loadBootstrap();
  expect(site.loading).toBe(true);
  useAuthStore().markSessionExpired();
  late.finish({ user, blocks: [board] });
  await read;
  expect(site.loading).toBe(false);
  expect(site.blocks).toEqual([]);
  expect(useAuthStore().sessionExpired).toBe(true);
});

it('orders background polls, explicit refresh and local read actions together', async () => {
  const site = useSiteStore();
  const first = pending<Awaited<ReturnType<typeof api.getUnreadCounts>>>();
  const third = pending<Awaited<ReturnType<typeof api.getUnreadCounts>>>();
  const get = vi.spyOn(api, 'getUnreadCounts')
    .mockReturnValueOnce(first.promise)
    .mockResolvedValueOnce({ unreadMessages: 2, unreadNotifications: 3 })
    .mockReturnValueOnce(third.promise);
  const poll = site.pullUnread();
  await site.refreshUnread(true);
  expect(get).toHaveBeenLastCalledWith({ fresh: true });
  first.finish({ unreadMessages: 8, unreadNotifications: 9 });
  expect(await poll).toBe(false);
  expect([site.unreadMessages, site.unreadNotifications]).toEqual([2, 3]);
  const late = site.pullUnread();
  site.syncUnreadCounts(0, 0);
  third.finish({ unreadMessages: 2, unreadNotifications: 3 });
  expect(await late).toBe(false);
  expect([site.unreadMessages, site.unreadNotifications]).toEqual([0, 0]);
});

it('ignores a stopped poll and a response from the previous reader', async () => {
  const site = useSiteStore();
  vi.spyOn(api, 'getUnreadCounts').mockResolvedValue({ unreadMessages: 4, unreadNotifications: 7 });
  expect(await site.pullUnread(() => false)).toBe(false);
  const late = site.pullUnread();
  useAuthStore().applySessionUser({ ...user, id: 'other' });
  expect(await late).toBe(false);
  expect([site.unreadMessages, site.unreadNotifications]).toEqual([0, 0]);
});

it('deduplicates directory loads and prioritizes a forced refresh after publishing', async () => {
  const site = useSiteStore();
  const first = pending<Awaited<ReturnType<typeof api.listBlocks>>>();
  const list = vi.spyOn(api, 'listBlocks').mockReturnValueOnce(first.promise)
    .mockResolvedValueOnce({ blocks: [{ ...board, postCount: 2 }] });
  const reads = [site.refreshBlocks(), site.refreshBlocks()];
  expect(list).toHaveBeenCalledOnce();
  expect(site.blocksLoading).toBe(true);
  await site.refreshBlocks(true);
  expect(list).toHaveBeenLastCalledWith({ fresh: true });
  first.finish({ blocks: [board] });
  await Promise.all(reads);
  await site.refreshBlocks();
  expect(list).toHaveBeenCalledTimes(2);
  expect(site.blocks[0]?.postCount).toBe(2);
  expect(site.blocksLoading).toBe(false);
});

it('keeps the directory available on failure and treats a successful empty result as fresh', async () => {
  const site = useSiteStore();
  site.blocks = [board];
  const list = vi.spyOn(api, 'listBlocks')
    .mockRejectedValueOnce(new ApiError('板块加载失败', { status: 503 }))
    .mockResolvedValueOnce({ blocks: [] });
  await site.refreshBlocks();
  expect(site.blocksError).toBe('板块加载失败');
  expect(site.blocks).toEqual([board]);
  await site.refreshBlocks(true);
  await site.refreshBlocks();
  expect(site.blocksError).toBe('');
  expect(site.blocks).toEqual([]);
  expect(list).toHaveBeenCalledTimes(2);
});

it('keeps an empty bootstrap directory and ignores stale site modes when restoring public metadata', async () => {
  const site = useSiteStore();
  const first = pending<Awaited<ReturnType<typeof api.listBlocks>>>();
  const list = vi.spyOn(api, 'listBlocks').mockReturnValueOnce(first.promise);
  const late = site.refreshBlocks();
  vi.spyOn(api, 'bootstrap').mockResolvedValue({
    config: { loginWall: 'none', siteIntro: '山水之间' },
    user: null, blocks: [],
  });
  await site.loadBootstrap();
  first.finish({ blocks: [board] });
  await late;
  await site.refreshBlocks();
  expect(list).toHaveBeenCalledOnce();
  expect(site.blocks).toEqual([]);
  expect(site.blocksLoading).toBe(false);
  const key = 'cardien.site_meta.v1';
  const meta = JSON.parse(localStorage.getItem(key)!);
  expect(meta).not.toHaveProperty('siteMode');
  localStorage.setItem(key, JSON.stringify({ ...meta, siteMode: 'blog' }));
  setActivePinia(createPinia());
  expect(useSiteStore().config).toMatchObject({ siteMode: 'forum', siteIntro: '山水之间' });
});
