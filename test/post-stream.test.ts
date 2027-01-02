// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { createApp, effectScope, h, nextTick, reactive, type App, type EffectScope } from 'vue';
import { createMemoryHistory, createRouter } from 'vue-router';
import { api, ApiError, type PostItem } from '@web/api/client';
import { usePostStream, type StreamFilter } from '@web/composables/usePostStream';
import { usePostNavigation } from '@web/composables/usePostNavigation';
import { useAuthStore } from '@web/stores/auth';
import { useSiteStore } from '@web/stores/site';
import { GXSC_INSTALLED } from '@shared/plugins';

let app: App | undefined;
let scope: EffectScope;
function post(id: string): PostItem {
  return { id, postKind: 'article', content: id, createdAt: '2026-12-01T12:00:00Z', bookmarked: true };
}
function mountList(overrides: Partial<StreamFilter> = {}) {
  const filter = reactive<StreamFilter>({ mode: 'articles', sort: 'latest', query: '', block: '', ...overrides });
  const list = scope.run(() => usePostStream(filter))!;
  return { filter, list };
}
async function flush() {
  await nextTick();
  await Promise.resolve();
  await nextTick();
}
function deferred<T>() {
  let resolve!: (input: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

beforeEach(() => {
  scope = effectScope();
  setActivePinia(createPinia());
  useAuthStore().applySessionUser({ id: 'reader', name: '访客', role: 'user', level: 1, exp: 0, permissions: '31' });
  useSiteStore().bootstrapped = true;
});
afterEach(() => {
  app?.unmount();
  app = undefined;
  scope.stop();
  vi.restoreAllMocks();
  localStorage.clear();
});

it('keeps the board and enabled sort on search, and removes only q on clear', async () => {
  const router = createRouter({ history: createMemoryHistory(), routes: [
    { path: '/articles', component: {} }, { path: '/', component: {} },
  ] });
  await router.push('/articles?sort=hot&block=share&q=old');
  let nav!: ReturnType<typeof usePostNavigation>;
  app = createApp({ setup() { nav = usePostNavigation(); return () => h('div'); } });
  app.use(router).mount(document.createElement('div'));
  const sort = GXSC_INSTALLED ? { sort: 'hot' } : {};
  expect(nav.articles(nav.activeBlock.value, '新词')).toEqual({
    path: '/articles', query: { block: 'share', ...sort, q: '新词' },
  });
  expect(nav.articles('club').query).toEqual({ block: 'club', q: 'old', ...sort });
  const cleared = new Promise<void>(resolve => router.afterEach(() => resolve()));
  nav.clearSearch();
  await cleared;
  expect(router.currentRoute.value.query).toEqual({ block: 'share', sort: 'hot' });
  await router.push('/?postKind=moment');
  expect(nav.articles('share', '文')).toEqual({ path: '/articles', query: { block: 'share', postKind: 'moment', q: '文' } });
});

it('waits for bootstrap, then filters the feed and search before pagination', async () => {
  const site = useSiteStore();
  site.bootstrapped = false;
  site.loading = true;
  const get = vi.spyOn(api, 'listPosts').mockResolvedValue({ items: [post('first')] });
  const search = vi.spyOn(api, 'search').mockResolvedValue({ items: [post('second')], hasMore: false, nextOffset: null });
  const { list, filter } = mountList({ mode: 'feed', postKind: 'moment' });
  expect(list.busy.value).toBe(true);
  expect(get).not.toHaveBeenCalled();
  site.bootstrapped = true;
  site.loading = false;
  await flush();
  expect(get).toHaveBeenCalledOnce();
  expect(get).toHaveBeenCalledWith(expect.objectContaining({ postKind: 'moment', sort: 'latest' }));
  filter.postKind = 'article';
  filter.query = '读书';
  await flush();
  expect(search).toHaveBeenCalledWith(expect.objectContaining({ postKind: 'article', q: '读书' }));
  expect(list.items.value.map(p => p.id)).toEqual(['second']);
});

it('uses the core ranking for typed pages with an older recommendation plugin', async () => {
  const recommend = vi.spyOn(api, 'getRecommend').mockResolvedValue({ items: [{ ...post('legacy'), postKind: undefined }] });
  const get = vi.spyOn(api, 'listPosts')
    .mockResolvedValueOnce({ items: [post('1')], hasMore: true, nextOffset: 1 })
    .mockResolvedValueOnce({ items: [post('2')], hasMore: false });
  const { list } = mountList({ sort: 'hot', postKind: 'moment' });
  await flush();
  list.loadMore();
  await flush();
  expect(recommend).toHaveBeenCalledOnce();
  expect(get).toHaveBeenLastCalledWith(expect.objectContaining({ postKind: 'moment', sort: 'likes', offset: 1 }));
  expect(list.items.value.map(p => p.id)).toEqual(['1', '2']);
});

it('does not replace newer results or counts when an old search finishes last', async () => {
  const first = deferred<Awaited<ReturnType<typeof api.search>>>();
  const search = vi.spyOn(api, 'search').mockReturnValueOnce(first.promise)
    .mockResolvedValueOnce({ items: [post('new')], hasMore: false, nextOffset: null, total: 1 });
  const { list, filter } = mountList({ query: 'old', block: 'share', sort: 'hot' });
  filter.query = 'new';
  await flush();
  expect(search).toHaveBeenLastCalledWith({ block: 'share', sort: 'hot', q: 'new', offset: 0, limit: 30 });
  first.resolve({ items: [post('old')], hasMore: true, nextOffset: 30, total: 40 });
  await flush();
  expect(list.items.value.map(p => p.id)).toEqual(['new']);
  expect(list.total.value).toBe(1);
  expect(list.hasMore.value).toBe(false);
});

it('removes a confirmed bookmark without skipping the first row of the shifted next page', async () => {
  const get = vi.spyOn(api, 'listPosts')
    .mockResolvedValueOnce({ items: [post('a'), post('b')], hasMore: true, nextOffset: 2 })
    .mockResolvedValueOnce({ items: [post('c')], hasMore: false, nextOffset: null });
  const { list } = mountList({ mode: 'saved' });
  await flush();
  list.removeSaved(list.items.value[0]!);
  list.loadMore();
  await flush();
  expect(get).toHaveBeenLastCalledWith({ saved: 1, limit: 30, offset: 1 });
  expect(list.items.value.map(p => p.id)).toEqual(['b', 'c']);
  list.removeSaved(list.items.value[0]!);
  list.removeSaved(list.items.value[0]!);
  expect(list.items.value).toEqual([]);
});

it('restarts an in-flight saved page at the corrected offset and ignores its stale response', async () => {
  const late = deferred<Awaited<ReturnType<typeof api.listPosts>>>();
  const get = vi.spyOn(api, 'listPosts')
    .mockResolvedValueOnce({ items: [post('a'), post('b')], hasMore: true, nextOffset: 2 })
    .mockReturnValueOnce(late.promise)
    .mockResolvedValueOnce({ items: [post('c'), post('d')], hasMore: false, nextOffset: null });
  const { list } = mountList({ mode: 'saved' });
  await flush();
  list.loadMore();
  list.removeSaved(list.items.value[0]!);
  await flush();
  expect(get).toHaveBeenLastCalledWith(expect.objectContaining({ offset: 1 }));
  late.resolve({ items: [post('old')], hasMore: true, nextOffset: 4 });
  await flush();
  expect(list.items.value.map(p => p.id)).toEqual(['b', 'c', 'd']);
  expect(list.busy.value).toBe(false);
});

it('keeps loaded rows on failure, retries the cursor and stops a repeated cursor', async () => {
  const get = vi.spyOn(api, 'getRecommend')
    .mockResolvedValueOnce({ items: [post('a')], hasMore: true, nextCursor: 'next' })
    .mockRejectedValueOnce(new ApiError('刷新失败', { status: 500 }))
    .mockResolvedValueOnce({ items: [post('a'), post('b'), post('b')], hasMore: true, nextCursor: 'next' });
  const { list } = mountList({ mode: 'feed', sort: 'hot' });
  await flush();
  list.loadMore();
  await flush();
  expect(list.items.value.map(p => p.id)).toEqual(['a']);
  expect(list.moreError.value).toBe('刷新失败');
  list.loadMore();
  await flush();
  expect(get).toHaveBeenLastCalledWith(expect.objectContaining({ cursor: 'next' }));
  expect(list.items.value.map(p => p.id)).toEqual(['a', 'b']);
  expect(list.moreError.value).toBe('');
  expect(list.hasMore.value).toBe(false);
});

it('admits a saved post again after removal or refresh while deduplicating each page', async () => {
  vi.spyOn(api, 'listPosts')
    .mockResolvedValueOnce({ items: [post('a'), post('b')], hasMore: true, nextOffset: 2 })
    .mockResolvedValueOnce({ items: [post('b'), post('a'), post('a')] })
    .mockResolvedValueOnce({ items: [post('a'), post('a')] });
  const { list } = mountList({ mode: 'saved' });
  await flush();
  list.removeSaved(list.items.value[0]);
  await list.load(false);
  expect(list.items.value.map(p => p.id)).toEqual(['b', 'a']);
  await list.load();
  expect(list.items.value.map(p => p.id)).toEqual(['a']);
});

it('discards the previous account’s pending saved response on logout', async () => {
  const late = deferred<Awaited<ReturnType<typeof api.listPosts>>>();
  vi.spyOn(api, 'listPosts').mockReturnValue(late.promise);
  const { list } = mountList({ mode: 'saved' });
  useAuthStore().applySessionUser(null);
  await flush();
  late.resolve({ items: [post('old')] });
  await flush();
  expect(list.items.value).toEqual([]);
  expect(list.busy.value).toBe(false);
});
