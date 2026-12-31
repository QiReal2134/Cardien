// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createApp, h, nextTick, type App } from 'vue';
import { createPinia, setActivePinia } from 'pinia';
import { createMemoryHistory, createRouter } from 'vue-router';
import { api, type PostItem } from '@web/api/client';
import PostListRow from '@web/components/PostListRow.vue';
import PostDetail from '@web/views/post/PostDetailView.vue';
import { useSiteStore } from '@web/stores/site';
import { canOfferShare } from '@web/utils/post-share';

const post: PostItem = {
  id: '123', title: '食堂投票', content: '今天吃**什么**？', createdAt: '2026-12-30T00:00:00Z',
  visibility: 'public', status: 'published', publiclyVisible: true, isAnonymous: true,
  authorName: '隐藏昵称', authorRealName: '后台昵称', authorId: 'hidden-id',
};
let app: App;
const buttons = (text: string) => Array.from(document.querySelectorAll('button')).filter(b => b.textContent?.trim() === text);
const fillText = vi.fn();
const revoke = vi.fn();

beforeEach(() => {
  setActivePinia(createPinia());
  useSiteStore().bootstrapped = true;
  vi.spyOn(api, 'getPost').mockResolvedValue({ post, loginWall: 'none' });
  vi.spyOn(api, 'getComments').mockResolvedValue({ items: [] });
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
    fillText, fillRect() {}, beginPath() {}, moveTo() {}, lineTo() {}, fill() {},
    measureText: (text: string) => ({ width: text.length * 50 }),
  } as unknown as CanvasRenderingContext2D);
  vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation((cb, type) => cb(new Blob(['card'], { type })));
  vi.stubGlobal('URL', class extends URL {
    static createObjectURL = () => 'blob:preview';
    static revokeObjectURL = revoke;
  });
});

afterEach(() => {
  app?.unmount();
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

async function mountPost(detail: boolean) {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/post/:id', component: PostDetail }, { path: '/articles', component: PostListRow },
      { path: '/compose', component: { render: () => null } }],
  });
  await router.push(detail ? '/post/123?ref=unshared#comments' : '/articles');
  app = createApp({
    render: () => detail ? h(PostDetail) : h(PostListRow, { post: { ...post, publiclyVisible: undefined }, query: '' }),
  });
  app.use(router).mount(document.body.appendChild(document.createElement('div')));
  return router;
}

async function openShare(detail = false) {
  const router = await mountPost(detail);
  const trigger = document.querySelector<HTMLButtonElement>('button[aria-label^="更多操作"]');
  if (!detail) trigger!.click();
  await vi.waitFor(() => expect(buttons('分享')).toHaveLength(1));
  buttons('分享')[0].click();
  await vi.waitFor(() => expect(document.querySelector('[role="dialog"][aria-label="分享帖子"]')).toBeTruthy());
  return { trigger, router };
}

it.each([
  { visibility: 'private' }, { visibility: 'selected' }, { status: 'pending' }, { status: 'draft' },
  { status: 'folded' }, { status: 'scheduled' }, { publiclyVisible: false }, { visibility: undefined },
] as Partial<PostItem>[])('hides sharing for restricted posts %o', changes => {
  expect(canOfferShare({ ...post, ...changes })).toBe(false);
});

it('rechecks public status from the list, renders only anonymous details and restores focus', async () => {
  const { trigger, router } = await openShare();
  expect(api.getPost).toHaveBeenCalledWith('123', { fresh: true });
  expect(document.querySelector('a[download="post-123.png"]')?.getAttribute('href')).toBe('blob:preview');
  const labels = fillText.mock.calls.map(([text]) => text);
  expect(labels).toEqual(expect.arrayContaining(['匿名用户', '今天吃什么？']));
  expect(labels.join('')).not.toMatch(/昵称|hidden-id/);
  expect(router.currentRoute.value.path).toBe('/articles');
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  await nextTick();
  expect(document.activeElement).toBe(trigger);
  expect(revoke).toHaveBeenCalledWith('blob:preview');
});

it.each([false, undefined])('never exposes an unconfirmed post or link (%s)', async publiclyVisible => {
  vi.mocked(api.getPost).mockResolvedValue({ post: { ...post, publiclyVisible } });
  await openShare();
  expect(document.body.textContent).toContain('此帖无法公开分享');
  expect(buttons('复制链接')).toHaveLength(0);
  expect(fillText).not.toHaveBeenCalled();
});

it('offers a fresh share check after the owner makes a private post public', async () => {
  vi.mocked(api.getPost).mockResolvedValueOnce({
    post: { ...post, visibility: 'private', publiclyVisible: false }, isOwner: true,
  });
  vi.spyOn(api, 'updatePostVisibility').mockResolvedValue({ id: post.id, visibility: 'public', allowedCount: 0 });
  vi.spyOn(useSiteStore(), 'refreshBlocks').mockResolvedValue(undefined);
  await mountPost(true);
  await vi.waitFor(() => expect(document.querySelector('button[aria-label="更多操作"]')).toBeTruthy());
  expect(buttons('分享')).toHaveLength(0);
  document.querySelector<HTMLButtonElement>('button[aria-label="更多操作"]')!.click();
  await nextTick();
  buttons('可见范围')[0].click();
  await vi.waitFor(() => expect(buttons('保存')).toHaveLength(1));
  document.querySelector<HTMLInputElement>('input[type=radio][value=public]')!.click();
  buttons('保存')[0].click();
  await vi.waitFor(() => expect(buttons('分享')).toHaveLength(1));
  buttons('分享')[0].click();
  await vi.waitFor(() => expect(api.getPost).toHaveBeenLastCalledWith(post.id, { fresh: true }));
});

it('keeps a link-only fallback behind the login wall, including manual copy', async () => {
  useSiteStore().config.loginWall = 'soft';
  await openShare(true);
  expect(fillText).not.toHaveBeenCalled();
  buttons('复制链接')[0].click();
  await vi.waitFor(() => expect(document.activeElement?.getAttribute('aria-label')).toBe('帖子链接'));
  const field = document.activeElement as HTMLInputElement;
  expect(field.value).toBe(`${location.origin}/post/123`);
  expect(field.selectionEnd).toBe(field.value.length);
});

it.each(['soft', 'hard', undefined] as const)('requires up-to-date confirmation before rendering a card (%s)', async loginWall => {
  useSiteStore().config.loginWall = 'none';
  vi.mocked(api.getPost).mockResolvedValue({ post, loginWall });
  await openShare();
  expect(fillText).not.toHaveBeenCalled();
  expect(buttons('复制链接')).toHaveLength(1);
  expect(document.querySelector('a[download]')).toBeNull();
});

it('sends only the image through supported native share and copies a clean link', async () => {
  const share = vi.fn();
  const writeText = vi.fn();
  vi.stubGlobal('navigator', { share, canShare: () => true, clipboard: { writeText } });
  await openShare();
  buttons('分享')[0].click();
  expect(share).toHaveBeenCalledWith({ files: [expect.objectContaining({ name: 'post-123.png', type: 'image/png' })] });
  buttons('复制链接')[0].click();
  expect(writeText).toHaveBeenCalledWith(`${location.origin}/post/123`);
});
