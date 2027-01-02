// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { createApp, h, nextTick, type App } from 'vue';
import { createPinia, setActivePinia } from 'pinia';
import { createMemoryHistory, createRouter, RouterView } from 'vue-router';
import { GXSC_INSTALLED } from '@shared/plugins';
import { api, ApiError } from '@web/api/client';
import { useSiteStore } from '@web/stores/site';
import AppShell from '@web/layouts/AppShell.vue';
import FeedView from '@web/views/feed/FeedView.vue';
import ArticlesView from '@web/views/articles/ArticlesView.vue';

vi.mock('@web/router', () => ({ prefetchRouteByName: vi.fn() }));

let app: App | undefined;
const get = <T extends HTMLElement = HTMLElement>(selector: string) => document.querySelector<T>(selector)!;
const empty = { items: [], total: 0, hasMore: false, nextOffset: null };
const post = { id: '12', title: '学习工具', content: '笔记', createdAt: '2026-01-01T00:00:00Z' };

async function mountHome(path = '/', mobile = false) {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: !mobile && query.startsWith('(min-width:'),
    addEventListener: vi.fn(), removeEventListener: vi.fn(),
  }));
  const pinia = createPinia();
  setActivePinia(pinia);
  const site = useSiteStore();
  site.bootstrapped = true;
  site.blocks = [{ id: '1', name: '交流', slug: 'share' }];
  Object.assign(site.config.plugins, { checkin: false, game: false, toys: false, recommend: GXSC_INSTALLED });
  vi.spyOn(api, 'listPages').mockResolvedValue({ pages: [] });
  vi.spyOn(api, 'listWidgets').mockResolvedValue({ widgets: [] });
  vi.spyOn(api, 'getRecommend').mockResolvedValue({ items: [post] });
  vi.spyOn(api, 'listPosts').mockResolvedValue({ items: [post] });
  const search = vi.spyOn(api, 'search').mockResolvedValue(empty);
  const router = createRouter({ history: createMemoryHistory(), routes: [
    { path: '/', name: 'feed', component: FeedView },
    { path: '/articles', name: 'articles', component: ArticlesView },
    { path: '/:rest(.*)*', component: { render: () => null } },
  ] });
  await router.push(path);
  app = createApp({ render: () => h(AppShell, null, { default: () => h(RouterView) }) });
  app.use(pinia).use(router).mount(document.body.appendChild(document.createElement('div')));
  await nextTick();
  return { router, search };
}

afterEach(() => {
  app?.unmount();
  app = undefined;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
  localStorage.clear();
});

function key(el: Element, key: string, ctrlKey = false) {
  el.dispatchEvent(new KeyboardEvent('keydown', { key, ctrlKey, bubbles: true, cancelable: true }));
}

function edit(text: string) {
  const input = get<HTMLInputElement>('input[type=search]');
  input.value = text;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  return input;
}

it('skips the side navigation, ignores slash, and still opens search with Ctrl+K', async () => {
  await mountHome();
  const skip = get<HTMLAnchorElement>('.skip-link');
  const content = get(skip.hash);
  content.scrollIntoView = vi.fn();
  skip.click();
  expect(document.activeElement).toBe(content);
  expect(content.querySelector('.community-nav')).toBeNull();
  await vi.waitFor(() => expect(get('.post-row h3 a')).toBeTruthy());
  const title = get('.post-row h3 a');
  expect(content.querySelector('a')?.textContent).toBe('全部');
  title.focus();
  key(title, '/');
  await nextTick();
  expect(document.activeElement).toBe(title);
  key(title, 'k', true);
  await nextTick();
  expect(document.activeElement).toBe(get('input[type=search]'));
});

it('updates keyboard scroll clearance when the sticky filters change height', async () => {
  let resizeFilters!: () => void;
  vi.stubGlobal('ResizeObserver', class {
    constructor(private resize: () => void) {}
    observe(el: HTMLElement) {
      if (el.matches('.wall-filters')) resizeFilters = this.resize;
    }
    disconnect() {}
  });
  await mountHome('/', true);
  for (const height of [96, 60]) {
    Object.defineProperty(get('.wall-filters'), 'offsetHeight', { configurable: true, value: height });
    resizeFilters();
    await nextTick();
    expect(get('.post-stream').style.getPropertyValue('--stream-filters-height')).toBe(height + 'px');
  }
});

it('focuses the submitted query and reports only the current result count, including zero', async () => {
  const { search } = await mountHome();
  let finish!: (value: Awaited<ReturnType<typeof api.search>>) => void;
  search.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  edit('工具').form!.requestSubmit();
  await vi.waitFor(() => expect(document.activeElement?.matches('[data-search-heading]')).toBe(true));
  const status = get('.post-stream [role=status]');
  expect(status.textContent).toBe('搜索中…');
  expect(document.activeElement?.textContent).toContain('工具');
  finish({ ...empty, items: [post], total: 1 });
  await vi.waitFor(() => expect(status.textContent).toBe('搜索结果 1 条'));
  expect(get('.stream-query').getAttribute('aria-label')).toBe('工具，清除搜索');
  edit('空结果').form!.requestSubmit();
  await vi.waitFor(() => expect(status.textContent).toBe('搜索结果 0 条'));
  expect(document.activeElement?.textContent).toContain('空结果');
  expect(get('.post-stream [role=status]')).toBe(status);
  if (GXSC_INSTALLED) {
    expect([...document.querySelectorAll('.sort-tabs button')].map(el => el.textContent)).toEqual(['最新', '热门']);
    expect(get('.sort-tabs [aria-selected=true]').textContent).toBe('最新');
  } else {
    expect(get('.sort-tabs')).toBeNull();
  }
});

it('keeps board and sort on cancel and explicit clear, restoring the compact trigger', async () => {
  const { router, search } = await mountHome('/articles?block=share&sort=hot&q=old', true);
  for (const action of ['escape', 'close', 'empty']) {
    get('button[aria-label="搜索"]').click();
    await nextTick();
    expect(get<HTMLInputElement>('input[type=search]').value).toBe('old');
    const input = edit(action === 'empty' ? '  ' : 'draft');
    if (action === 'escape') key(input, 'Escape');
    else if (action === 'empty') input.form!.requestSubmit();
    else get('[aria-label="关闭搜索"]').click();
    await nextTick();
    expect(document.activeElement).toBe(get('button[aria-label="搜索"]'));
    expect(router.currentRoute.value.query).toEqual({ block: 'share', sort: 'hot', q: 'old' });
  }
  expect(search).toHaveBeenCalledTimes(1);
  get('.stream-query').click();
  await vi.waitFor(() => expect(router.currentRoute.value.query).toEqual({ block: 'share', sort: 'hot' }));
  expect(document.activeElement).toBe(get('button[aria-label="搜索"]'));
});

it('clears an empty search from its result while keeping the selected board and type', async () => {
  const { router } = await mountHome('/articles?block=share&postKind=moment&q=空结果', true);
  await vi.waitFor(() => expect(get('.stream-state button')?.textContent).toBe('清除搜索'));
  get('.stream-state button').click();
  await vi.waitFor(() => expect(router.currentRoute.value.query).toEqual({ block: 'share', postKind: 'moment' }));
  expect(document.activeElement).toBe(get('button[aria-label="搜索"]'));
});

it('keeps the query through a failed search and returns focus to the heading on retry', async () => {
  const { search } = await mountHome('/', true);
  search.mockRejectedValueOnce(new ApiError('暂时不可用', { status: 503 }))
    .mockResolvedValueOnce({ ...empty, items: [post], total: 1 });
  get('button[aria-label="搜索"]').click();
  await nextTick();
  edit('工具').form!.requestSubmit();
  await vi.waitFor(() => expect(get('.post-stream [role=alert] button')).toBeTruthy());
  const retry = get('.post-stream [role=alert] button');
  retry.focus();
  retry.click();
  await vi.waitFor(() => expect(get('.post-stream [role=status]').textContent).toBe('搜索结果 1 条'));
  expect(document.activeElement).toBe(get('[data-search-heading]'));
  expect(search).toHaveBeenLastCalledWith(expect.objectContaining({ q: '工具' }));
});
