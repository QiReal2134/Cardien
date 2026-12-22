// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createApp, nextTick, type App, type Component } from 'vue';
import { createMemoryHistory, createRouter, RouterView } from 'vue-router';
import { createPinia, setActivePinia } from 'pinia';
import { api, type PostItem } from '@web/api/client';
import { useAuthStore } from '@web/stores/auth';
import { usePrefsStore } from '@web/stores/prefs';
import { useSiteStore } from '@web/stores/site';
import { confirmState, resolveConfirm } from '@web/composables/useConfirm';
import Compose from '@web/views/compose/ComposeView.vue';
import Detail from '@web/views/post/PostDetailView.vue';
import Archives from '@web/views/blog/ArchivesView.vue';
import Series from '@web/views/blog/SeriesView.vue';
import Management from '@web/views/admin/PagesExtensionsView.vue';

let app: App | undefined;
const article = { id: '123', title: '标题', content: '正文', createdAt: '2026-09-01T00:00:00Z' };
const get = (selector: string) => document.querySelector<HTMLInputElement>(selector)!;
const button = (label: string) => [...document.querySelectorAll('button')].find(b => b.textContent?.trim() === label)!;
function fill(selector: string, value: string) {
  const field = get(selector);
  field.value = value;
  field.dispatchEvent(new Event('input', { bubbles: true }));
}
async function flush() {
  await nextTick();
  await vi.advanceTimersByTimeAsync(50);
  await nextTick();
}
async function mount(view: Component, path: string) {
  const router = createRouter({ history: createMemoryHistory(), routes: [
    { path: '/:any(.*)*', component: view },
    { path: '/post/:id', component: view === Detail ? Detail : { render: () => null } },
  ] });
  await router.push(path);
  app = createApp(RouterView);
  if (view === Management) {
    for (const tag of ['t-button','t-card','t-tag','t-input','t-textarea','t-alert']) {
      app.component(tag, { template: tag === 't-button' ? '<button><slot/></button>' : '<div><slot/></div>' });
    }
  }
  app.use(router).mount(document.body.appendChild(document.createElement('div')));
  await flush();
}
beforeEach(() => {
  vi.useFakeTimers();
  setActivePinia(createPinia());
  useAuthStore().applySessionUser({ id: 'author', name: '作者', permissions: '31', role: 'user', exp: 0, level: 1 });
  const site = useSiteStore();
  site.bootstrapped = true;
  site.blocks = [{ id: 'general', slug: 'home', name: '综合' }];
  vi.spyOn(site, 'refreshBlocks').mockResolvedValue(undefined);
});
afterEach(() => {
  resolveConfirm(false);
  app?.unmount();
  app = undefined;
  vi.restoreAllMocks();
  vi.useRealTimers();
  document.body.replaceChildren();
  localStorage.clear();
});

it('keeps untouched GFM source across visual mode, paragraph edits and autosave', async () => {
  const md = '正文\n\n| A | B |\n|---|---|\n| 1 | 2 |\n\n- [x] A\n- [ ] B\n  - child\n\n~~~js\na\n\n\nb\n~~~';
  await mount(Compose, '/compose');
  fill('#compose-body', md);
  button('可视化').click();
  await flush();
  get('.wysiwyg-surface').dispatchEvent(new Event('blur'));
  button('源码').click();
  await flush();
  expect(get('#compose-body').value).toBe(md);
  button('可视化').click();
  await flush();
  expect(get('.wysiwyg-surface').getAttribute('contenteditable')).toBe('true');
  expect(get('.wysiwyg-surface p').closest('[contenteditable=false]')).toBeNull();
  get('.wysiwyg-surface p').textContent = '新段落';
  get('.wysiwyg-surface').dispatchEvent(new Event('input', { bubbles: true }));
  button('源码').click();
  await flush();
  const expected = md.replace('正文', '新段落');
  expect(get('#compose-body').value).toBe(expected);
  await vi.advanceTimersByTimeAsync(600);
  expect(usePrefsStore().readComposeDraft('author')?.content).toBe(expected);
});

it('preserves definitions, HTML and other paragraphs when a paragraph changes', async () => {
  const md = '第一段\n\n[ref]: /articles\n\n<div>原文</div>\n\n末段';
  await mount(Compose, '/compose');
  fill('#compose-body', md);
  button('可视化').click();
  await flush();
  const field = get('.wysiwyg-surface');
  expect(field.getAttribute('contenteditable')).toBe('true');
  get('.wysiwyg-surface p:last-child').textContent = '末段已改';
  field.dispatchEvent(new Event('input', { bubbles: true }));
  button('源码').click();
  await flush();
  expect(get('#compose-body').value).toBe(md + '已改');
});

it('round-trips compose metadata and clears it together', async () => {
  await mount(Compose, '/compose');
  fill('#compose-body', '正文');
  fill('[aria-label="文章标签"]', 'ABC');
  fill('[aria-label="专题合集"]', '专题1');
  fill('[placeholder="SEO 标题"]', '搜索标题');
  fill('[type="datetime-local"]', '2099-05-01T01:00');
  await vi.advanceTimersByTimeAsync(600);
  expect(usePrefsStore().readComposeDraft('author')).toMatchObject({
    tagsText: 'ABC', seriesName: '专题1', seoMetaTitle: '搜索标题', scheduledAtLocal: '2099-05-01T01:00',
  });
  button('清空草稿').click();
  resolveConfirm(true);
  await flush();
  expect(get('[aria-label="专题合集"]').value).toBe('');
  expect(get('[type="datetime-local"]').value).toBe('');
  expect(get('[placeholder="SEO 标题"]').value).toBe('');
  expect(usePrefsStore().readComposeDraft('author')).toBeNull();
});

async function edit(post: Partial<PostItem>) {
  vi.spyOn(api, 'getPost').mockResolvedValue({ post: { ...article, ...post }, isOwner: true });
  const send = vi.spyOn(api, 'updatePost').mockReturnValue(new Promise(() => {}));
  await mount(Compose, '/compose?edit=123');
  return send;
}

it.each(['pending','published','folded'] as const)('retains %s on ordinary save and allows clearing metadata', async status => {
  const send = await edit({ status, slug: 'slug', seriesName: '专题', customSeo: { metaTitle: 'old' },
    scheduledAt: '2020-01-01T00:00:00Z' });
  fill('[aria-label="专题合集"]', '');
  fill('[aria-label="自定义链接 slug"]', '');
  fill('[placeholder="SEO 标题"]', '');
  button('保存修改').click();
  const payload = send.mock.calls[0]![0];
  expect(payload).toMatchObject({ tags: [], slug: null, seriesName: null, customSeo: null });
  expect(payload).not.toHaveProperty('status');
  expect(payload).not.toHaveProperty('scheduledAt');
});

it.each([['保存草稿','draft'],['发布','published']])('cloud draft requires a distinct %s action', async (label, status) => {
  const send = await edit({ status: 'draft' });
  button(label).click();
  expect(send.mock.calls[0]?.[0].status).toBe(status);
});

it('confirms withdrawal and caps the mixed media collection before upload', async () => {
  const send = await edit({ status: 'published', mediaIds: Array.from({length:9}, (_,i) => String(i)),
    media: [{ id: '8', mediaKind: 'file', originalName: 'test.txt', url: '/test.txt' }] });
  expect(button('附件/音视频').disabled).toBe(true);
  button('移除').click();
  await flush();
  expect(button('附件/音视频').disabled).toBe(false);
  button('撤回为草稿').click();
  expect(confirmState.open).toBe(true);
  resolveConfirm(false);
  await flush();
  expect(send).not.toHaveBeenCalled();
});

it.each(['slug', '123'])('uses the canonical id to paginate replies from %s', async id => {
  vi.spyOn(api, 'getPost').mockResolvedValue({ post: { ...article } });
  const load = vi.spyOn(api, 'getComments').mockResolvedValue({ items: [
    { id: '456', postId: '123', content: 'root', createdAt: article.createdAt, nextReplyOffset: 10 },
  ] });
  await mount(Detail, '/post/' + id);
  button('加载更多回复').click();
  expect(load).toHaveBeenLastCalledWith('123', { rootId: '456', replyOffset: 10 });
});

it.each(['archives','series'])('merges %s groups at page boundaries', async kind => {
  const items = [{ ...article }, { ...article, id: '124' }];
  const load = kind === 'archives'
    ? vi.spyOn(api, 'listArchives').mockImplementation(async cursor => ({
      archives: [{ key: '2026-09', year: 2026, month: 9, items: cursor ? items : [article] }],
      totalPosts: 2, nextCursor: cursor ? null : 'next',
    }))
    : vi.spyOn(api, 'listSeries').mockImplementation(async cursor => ({
      series: [{ name: '专题', count: 2, items: cursor ? items : [article] }], nextCursor: cursor ? null : 'next',
    }));
  await mount(kind === 'archives' ? Archives : Series, '/' + kind);
  button('加载更多').click();
  await flush();
  expect(load).toHaveBeenLastCalledWith('next');
  expect(document.querySelectorAll('section')).toHaveLength(1);
  expect(document.querySelectorAll('li')).toHaveLength(2);
  expect(button('加载更多')).toBeUndefined();
});

it('isolates newsletter failures and confirms page deletion by name', async () => {
  vi.spyOn(api, 'adminNewsletterStats').mockRejectedValue(new Error());
  vi.spyOn(api, 'adminListExtensions').mockResolvedValue({ extensions: [] });
  vi.spyOn(api, 'adminListPages').mockResolvedValue({ pages: [{ id: '1', title: '测试页', slug: 'page' }] });
  const remove = vi.spyOn(api, 'adminDeletePage').mockResolvedValue({ deleted: true });
  await mount(Management, '/admin/extensions');
  expect(button('重试')).toBeTruthy();
  button('删除').click();
  expect(confirmState.message).toBe('测试页');
  expect(remove).not.toHaveBeenCalled();
  resolveConfirm(true);
  await flush();
  expect(remove).toHaveBeenCalledWith('1');
});
