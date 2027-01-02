// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createApp, h, nextTick, ref, type App, type Component } from 'vue';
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
import ReviewQueue from '@web/views/admin/ReviewQueueView.vue';
import AuthModal from '@web/components/AuthModal.vue';
import FeedbackModal from '@web/components/FeedbackModal.vue';
import ReportModal from '@web/components/ReportModal.vue';
import { feedbackPage } from '@shared/feedback-page';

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
  if (view === Management || view === ReviewQueue) {
    for (const tag of ['t-button','t-card','t-tag','t-input','t-textarea','t-alert','t-radio-group','t-radio-button']) {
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
  vi.unstubAllGlobals();
  vi.useRealTimers();
  document.body.replaceChildren();
  localStorage.clear();
});

it('keeps queue shortcuts usable after approval without stealing focus during a request', async () => {
  vi.spyOn(api, 'adminReviewQueue').mockResolvedValue({
    items: ['1', '2', '3'].map(id => ({ ...article, id, status: 'pending' as const })),
  });
  const approve = vi.spyOn(api, 'adminPostStatus').mockResolvedValue({ updated: true });
  await mount(ReviewQueue, '/admin/review');
  const rows = document.querySelectorAll<HTMLButtonElement>('.review-row');
  const shortcut = () => document.activeElement!.dispatchEvent(
    new KeyboardEvent('keydown', { key: 'a', altKey: true, bubbles: true, cancelable: true }),
  );
  rows[0].focus();
  shortcut();
  await flush();
  expect(document.activeElement).toBe(rows[1]);

  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  approve.mockImplementationOnce(async () => { await pending; return { updated: true }; });
  shortcut();
  await nextTick();
  const other = document.body.appendChild(document.createElement('button'));
  other.focus();
  finish();
  await flush();
  expect(approve.mock.calls.map(([payload]) => payload.postId)).toEqual(['1', '2']);
  expect(document.activeElement).toBe(other);
});

it.each([
  ['/toys/transfer/example?from=here#test', '/toys/transfer'],
  ['/?q=example', '/'],
  ['/messages?peer=example', '/messages'],
  ['/post/example', '/post'],
  ['/future/example', undefined],
  ['/toys/future/example', undefined],
])('limits automatic feedback context for %s to a known page', (path, expected) => {
  expect(feedbackPage(path)).toBe(expected);
});

function expectInvalid(id: string, message: string) {
  const control = get('#' + id);
  expect(document.activeElement).toBe(control);
  expect(control.getAttribute('aria-invalid')).toBe('true');
  const error = get('#' + control.getAttribute('aria-describedby'));
  expect(error.getAttribute('role')).toBe('alert');
  expect(error.textContent).toContain(message);
}

it('focuses the invalid feedback field and clears only its own error on edit', async () => {
  const send = vi.spyOn(api, 'submitFeedback');
  await mount({ render: () => h(FeedbackModal, { open: true }) }, '/');
  fill('#feedback-title', '短');
  button('提交反馈').click();
  await flush();
  expectInvalid('feedback-title', '标题至少');
  fill('#feedback-content', '问题');
  await flush();
  expectInvalid('feedback-title', '标题至少');
  fill('#feedback-title', '标题');
  await flush();
  expect(get('[role=alert]')).toBeNull();
  button('提交反馈').click();
  await flush();
  expectInvalid('feedback-content', '问题描述至少');
  expect(send).not.toHaveBeenCalled();
});

it('focuses the selected reset channel and allows a single email reset until failure or success', async () => {
  const auth = useAuthStore();
  auth.applySessionUser(null);
  useSiteStore().config.registrationMode = 'email';
  vi.spyOn(api, 'listOAuthProviders').mockResolvedValue({ providers: [] });
  let reject!: () => void;
  const reset = vi.spyOn(api, 'resetPasswordByEmail')
    .mockImplementationOnce(() => new Promise((_, fail) => { reject = () => fail(new Error('offline')); }))
    .mockResolvedValueOnce({ reset: true });
  auth.openAuthModal('login');
  await mount(AuthModal, '/');
  button('忘记密码').click();
  await flush();
  expect(document.activeElement).toBe(get('#auth-email'));
  button('手机验证').click();
  await flush();
  expect(document.activeElement).toBe(get('#auth-phone'));
  button('获取验证码').click();
  await flush();
  expectInvalid('auth-phone', '11 位手机号');
  button('邮箱验证').click();
  await flush();
  expect(get('[role=alert]')).toBeNull();
  expect(document.activeElement).toBe(get('#auth-email'));
  fill('#auth-email', 'example@school.test');
  button('重置密码').click();
  await flush();
  expectInvalid('auth-email-code', '6 位邮箱验证码');
  fill('#auth-email-code', '123456');
  fill('#auth-password', 'example-test');
  button('重置密码').click();
  get('form').dispatchEvent(new Event('submit', { cancelable: true }));
  await flush();
  expect(reset).toHaveBeenCalledTimes(1);
  expect(button('提交中…').disabled).toBe(true);
  reject();
  await flush();
  expect(get('.ds-form-error').textContent).toContain('操作失败');
  expect(get('#auth-email').value).toBe('example@school.test');
  button('重置密码').click();
  await flush();
  expect(reset).toHaveBeenCalledTimes(2);
  expect(auth.authModalTab).toBe('login');
  expect(get('#auth-password').value).toBe('');
});

it.each(['success', 'failure'])('ignores a late report %s when the target changes', async result => {
  const targetId = ref('first');
  const close = vi.fn();
  const submitted = vi.fn();
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  const report = vi.spyOn(api, 'submitReport').mockImplementationOnce(async () => {
    await pending;
    if (result === 'failure') throw new Error('offline');
    return { reported: true };
  }).mockResolvedValueOnce({ reported: true });
  await mount({ render: () => h(ReportModal, {
    open: true, targetId: targetId.value, targetType: 'post', onClose: close, onSubmitted: submitted,
  }) }, '/');
  fill('#report-detail', '第一条');
  button('确认举报').click();
  await flush();
  expect(get('fieldset').disabled).toBe(true);
  targetId.value = 'second';
  await flush();
  expect(get('#report-detail').value).toBe('');
  fill('#report-detail', '第二条');
  finish();
  await flush();
  expect(get('[role=alert]')).toBeNull();
  expect(submitted).not.toHaveBeenCalled();
  expect(close).not.toHaveBeenCalled();
  button('确认举报').click();
  await flush();
  expect(report).toHaveBeenLastCalledWith(expect.objectContaining({ targetId: 'second', detail: '第二条' }));
  expect(close).toHaveBeenCalledTimes(1);
});

async function mountFeedback() {
  const open = ref(true);
  const sent = vi.fn();
  await mount({
    render: () => h(FeedbackModal, {
      open: open.value, onClose: () => { open.value = false; }, onSubmitted: sent,
    }),
  }, '/toys/transfer/example?from=here#test');
  expect(get('code').textContent).toBe('/toys/transfer');
  fill('#feedback-title', '反馈测试');
  fill('#feedback-content', '首次提交的内容，必须保留直到送达。');
  get('[type="submit"]').click();
  await flush();
  return { open, sent };
}

it.each(['success', 'failure'])('ignores a late feedback %s after reopening the form', async result => {
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  const send = vi.spyOn(api, 'submitFeedback').mockImplementationOnce(async () => {
    await pending;
    if (result === 'failure') throw new Error('offline');
    return { issueId: 'first', deliveredCount: 1, message: 'ok' };
  });
  const { open, sent } = await mountFeedback();
  expect(send.mock.calls[0][0].pageUrl).toBe('/toys/transfer');
  button('取消').click();
  await flush();
  open.value = true;
  await flush();
  fill('#feedback-title', '第二份反馈');
  finish();
  await flush();
  expect(open.value).toBe(true);
  expect(get('#feedback-title').value).toBe('第二份反馈');
  expect(get('[role="alert"]')).toBeNull();
  expect(sent).not.toHaveBeenCalled();
});

it('preserves failed feedback in memory until a successful retry', async () => {
  vi.spyOn(api, 'submitFeedback')
    .mockResolvedValueOnce({ issueId: 'first', deliveredCount: 0, message: '' })
    .mockResolvedValueOnce({ issueId: 'retry', deliveredCount: 1, message: '' });
  const { open, sent } = await mountFeedback();
  expect(get('[role="alert"]').textContent).toContain('未送达');
  expect(sent).not.toHaveBeenCalled();
  button('取消').click();
  await flush();
  open.value = true;
  await flush();
  expect(get('#feedback-content').value).toContain('首次提交的内容');
  get('[type="submit"]').click();
  await flush();
  expect(sent).toHaveBeenCalledWith('retry');
  expect(open.value).toBe(false);
  open.value = true;
  await flush();
  expect(get('#feedback-content').value).toBe('');
});

it('traps edit history focus and restores the persistent menu trigger on Escape', async () => {
  vi.spyOn(api, 'getPost').mockResolvedValue({ post: article, isOwner: true });
  vi.spyOn(api, 'getComments').mockResolvedValue({ items: [] });
  vi.spyOn(api, 'listPostRevisions').mockResolvedValue({ revisions: [] });
  vi.spyOn(HTMLElement.prototype, 'getClientRects').mockReturnValue([new DOMRect()] as unknown as DOMRectList);
  await mount(Detail, '/post/123');
  const trigger = get('[aria-label="更多操作"]');
  trigger.click();
  await flush();
  button('编辑历史').focus();
  button('编辑历史').click();
  await flush();
  const close = get('[role="dialog"][aria-label="编辑历史"] button');
  expect(document.activeElement).toBe(close);
  for (const shiftKey of [false, true]) {
    const tab = new KeyboardEvent('keydown', { key: 'Tab', shiftKey, bubbles: true, cancelable: true });
    close.dispatchEvent(tab);
    expect(tab.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(close);
  }
  close.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await flush();
  expect(document.activeElement).toBe(trigger);
  expect(trigger.getAttribute('aria-expanded')).toBe('false');
});

it('keeps untouched GFM source across visual mode, paragraph edits and autosave', async () => {
  const md = '正文\n\n| A | B |\n|---|---|\n| 1 | 2 |\n\n- [x] A\n- [ ] B\n  - child\n\n~~~js\na\n\n\nb\n~~~';
  await mount(Compose, '/compose?postKind=article');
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
  await mount(Compose, '/compose?postKind=article');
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
  await mount(Compose, '/compose?postKind=article');
  fill('#compose-body', '正文');
  fill('[aria-label="标签"]', 'ABC');
  fill('[aria-label="专题合集"]', '专题1');
  fill('[id="seo-title"]', '搜索标题');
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
  expect(get('[id="seo-title"]').value).toBe('');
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
    tags: [{ id: 'ml', slug: 'machine-learning', name: 'Machine Learning', color: '#376bb3' }],
    scheduledAt: '2020-01-01T00:00:00Z' });
  fill('[aria-label="标签"]', '');
  fill('[aria-label="专题合集"]', '');
  fill('[aria-label="自定义链接 slug"]', '');
  fill('[id="seo-title"]', '');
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

it('omits untouched metadata and media so a title edit cannot overwrite newer values', async () => {
  const customSeo = { metaTitle: 'Example', canonicalUrl: 'https://example.test/original' };
  const mediaIds = ['audio', 'image'];
  const send = await edit({ status: 'published', customSeo, mediaIds,
    tags: [{ id: 'ml', slug: 'machine-learning', name: 'Machine Learning', color: '#376bb3' }],
    media: [{ id: 'audio', mediaKind: 'audio', url: '/song.ogg' }, { id: 'image', mediaKind: 'image', url: '/pic.jpg' }],
  });
  fill('#compose-title', 'Revised');
  button('保存修改').click();
  expect(send.mock.calls[0]![0]).toStrictEqual({ id: '123', title: 'Revised' });
});

it('does not send an empty PATCH after undoing an edit', async () => {
  const send = await edit({ status: 'published' });
  fill('#compose-title', 'Revised');
  fill('#compose-title', article.title);
  button('保存修改').click();
  await flush();
  expect(send).not.toHaveBeenCalled();
});

it('sends selected visibility together with a changed allow list', async () => {
  const send = await edit({ status: 'published', visibility: 'selected', allowedUserIds: ['reader1'] });
  fill('#compose-allow', 'reader1, reader2');
  button('保存修改').click();
  expect(send.mock.calls[0]![0]).toStrictEqual({
    id: '123', visibility: 'selected', allowedUserIds: ['reader1', 'reader2'],
  });
});

it('keeps the full precision schedule on a title-only save', async () => {
  const send = await edit({ status: 'scheduled', scheduledAt: '2099-05-01T01:00:37.123Z' });
  fill('#compose-title', 'Revised');
  button('定时发布').click();
  expect(send.mock.calls[0]![0]).toStrictEqual({ id: '123', title: 'Revised' });
});

it('requests immediate publication when the author clears a schedule', async () => {
  const send = await edit({ status: 'scheduled', scheduledAt: '2099-05-01T01:00:37.123Z' });
  fill('[type="datetime-local"]', '');
  await flush();
  button('立即发布').click();
  expect(send.mock.calls[0]![0]).toStrictEqual({ id: '123', status: 'published' });
});

it('sends the status when withdrawing an otherwise unmodified post', async () => {
  const send = await edit({ status: 'published' });
  button('撤回为草稿').click();
  await flush();
  resolveConfirm(true);
  await flush();
  expect(send.mock.calls[0]![0]).toStrictEqual({ id: '123', status: 'draft' });
});

it('keeps the relative order of audio and images when a different attachment is removed', async () => {
  const send = await edit({ status: 'published', mediaIds: ['file', 'audio', 'image'], media: [
    { id: 'file', mediaKind: 'file', url: '/file.txt' },
    { id: 'audio', mediaKind: 'audio', url: '/song.ogg' },
    { id: 'image', mediaKind: 'image', url: '/pic.jpg' },
  ] });
  button('移除').click();
  await flush();
  button('保存修改').click();
  expect(send.mock.calls[0]![0].mediaIds).toEqual(['audio', 'image']);
});

it('sends an empty media list when the last image is removed', async () => {
  const send = await edit({ status: 'published', mediaIds: ['image'],
    media: [{ id: 'image', mediaKind: 'image', url: '/pic.jpg' }] });
  get('[aria-label="移除图片"]').click();
  await flush();
  button('保存修改').click();
  expect(send.mock.calls[0]![0].mediaIds).toEqual([]);
});

it('preserves the original canonical URL when editing SEO and adding a tag', async () => {
  const canonicalUrl = 'https://example.test/original';
  const send = await edit({ status: 'published', customSeo: { canonicalUrl },
    tags: [{ id: 'ml', slug: 'machine-learning', name: 'Machine Learning', color: '#376bb3' }] });
  fill('[id="seo-title"]', 'Updated');
  fill('[aria-label="标签"]', 'Machine Learning, Vue');
  button('保存修改').click();
  expect(send.mock.calls[0]![0]).toMatchObject({ customSeo: { canonicalUrl, metaTitle: 'Updated' }, tags: ['Machine Learning', 'Vue'] });
});
