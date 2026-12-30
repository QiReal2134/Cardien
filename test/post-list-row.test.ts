// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { createApp, h, nextTick, reactive, type App } from 'vue';
import { createMemoryHistory, createRouter } from 'vue-router';
import type { PostItem } from '@web/api/client';
import PostListRow from '@web/components/PostListRow.vue';

let app: App | undefined;

async function mountRow(overrides: Partial<PostItem> = {}) {
  const post = reactive<PostItem>({
    id: '123', title: '今天的晚霞', content: '学校操场', createdAt: new Date().toISOString(),
    authorId: '7', authorName: '小林', authorAvatarUrl: '/avatar.png', authorIsVerified: true,
    ...overrides,
  });
  const onAuthor = vi.fn();
  const onBookmark = vi.fn(() => { post.bookmarked = !post.bookmarked; });
  const onReport = vi.fn();
  const onPreview = vi.fn();
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/:pathMatch(.*)*', component: { render: () => null } }],
  });
  await router.push('/articles');
  app = createApp({
    render: () => h(PostListRow, { post, query: '晚霞', onAuthor, onBookmark, onReport, onPreview }),
  });
  app.use(router);
  app.mount(document.body.appendChild(document.createElement('div')));
  const trigger = document.querySelector<HTMLButtonElement>('button[aria-label^="更多操作"]')!;
  async function open() {
    trigger.click();
    await nextTick();
    await nextTick();
    return Array.from(document.querySelectorAll<HTMLButtonElement>('[role="group"][aria-label^="更多操作"] button'));
  }
  return { post, onAuthor, onBookmark, onReport, onPreview, trigger, open, router };
}

afterEach(() => {
  app?.unmount();
  document.body.replaceChildren();
});

it('keeps bookmark and report in the overflow and restores focus after each action', async () => {
  const { open, trigger, onBookmark, onReport, router } = await mountRow();
  expect(document.body.textContent).not.toMatch(/收藏|举报/);
  const [save, report] = await open();
  expect(save.textContent?.trim()).toBe('收藏');
  expect(report.textContent?.trim()).toBe('举报');
  expect(document.activeElement).toBe(save);
  save.click();
  await nextTick();
  expect(onBookmark).toHaveBeenCalledOnce();
  expect(trigger.getAttribute('aria-expanded')).toBe('false');
  expect(document.activeElement).toBe(trigger);
  const [remove, flag] = await open();
  expect(remove.textContent?.trim()).toBe('取消收藏');
  flag.click();
  await nextTick();
  expect(onReport).toHaveBeenCalledOnce();
  expect(document.activeElement).toBe(trigger);
  expect(router.currentRoute.value.path).toBe('/articles');
});

it('returns focus before the chosen action opens a dialog and does not steal it back', async () => {
  const { trigger, open, onReport } = await mountRow();
  const dialogButton = document.body.appendChild(document.createElement('button'));
  let focusWhenOpening: Element | null = null;
  onReport.mockImplementation(() => {
    focusWhenOpening = document.activeElement;
    dialogButton.focus();
  });
  const [, report] = await open();
  report.click();
  await nextTick();
  expect(focusWhenOpening).toBe(trigger);
  expect(document.activeElement).toBe(dialogButton);
  expect(trigger.getAttribute('aria-expanded')).toBe('false');
});

it('closes the overflow with Escape or an outside tap without acting on the post', async () => {
  const { trigger, open, onBookmark, onReport } = await mountRow();
  const [first] = await open();
  first.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await nextTick();
  expect(document.activeElement).toBe(trigger);
  expect(trigger.getAttribute('aria-expanded')).toBe('false');
  await open();
  document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }));
  await nextTick();
  expect(trigger.getAttribute('aria-expanded')).toBe('false');
  expect(onBookmark).not.toHaveBeenCalled();
  expect(onReport).not.toHaveBeenCalled();
});

it('omits profile access, personal avatars and verification for anonymous authors', async () => {
  await mountRow({ isAnonymous: true, authorRole: 'admin' });
  const header = document.querySelector('article header')!;
  expect(header.textContent).toContain('匿名用户');
  expect(header.textContent).not.toContain('小林');
  expect(header.querySelector('button, img, [role="img"]')).toBeNull();
  expect(header.querySelector('[data-tone]')).toBeNull();
});

it('gives missing avatars a stable tone without overriding an actual image', async () => {
  await mountRow({ authorAvatarUrl: null });
  const initial = document.querySelector('article header .av[data-tone]')!;
  expect(initial.textContent?.trim()).toBe('小');
  expect(initial.getAttribute('style')).toContain('--av-color');
});

it('preserves author, thumbnail, highlight and comment links on the shared row', async () => {
  const { onAuthor, onPreview } = await mountRow({ media: [{ id: '1', url: '/photo.jpg' }] });
  document.querySelector<HTMLButtonElement>('article header button')!.click();
  document.querySelector<HTMLButtonElement>('button[aria-label="预览图片，《今天的晚霞》"]')!.click();
  expect(onAuthor).toHaveBeenCalledWith('7');
  expect(document.querySelector('article header .av[data-tone]')).toBeNull();
  expect(onPreview).toHaveBeenCalledWith('/photo.jpg');
  expect(document.querySelector('article mark')?.textContent).toBe('晚霞');
  expect(document.querySelector('a[aria-label="评论，《今天的晚霞》，0 条评论"]')?.getAttribute('href')).toBe('/post/123#comments');
});

it('identifies the post and current counts even when the action icons are read separately', async () => {
  const { post, trigger, open } = await mountRow({ likeCount: 28, commentCount: 2, blockName: '日常' });
  const like = document.querySelector('button[aria-pressed]')!;
  expect(like.getAttribute('aria-label')).toBe('点赞，《今天的晚霞》，28 个赞');
  expect(like.getAttribute('aria-pressed')).toBe('false');
  expect(document.querySelector('a[href$="#comments"]')?.getAttribute('aria-label')).toBe('评论，《今天的晚霞》，2 条评论');
  post.liked = true;
  post.likeCount = 29;
  await nextTick();
  expect(like.getAttribute('aria-pressed')).toBe('true');
  expect(like.getAttribute('aria-label')).toBe('点赞，《今天的晚霞》，29 个赞');
  expect(trigger.getAttribute('aria-label')).toBe('更多操作，《今天的晚霞》');
  await open();
  expect(document.querySelector('.post-overflow')?.getAttribute('aria-label')).toBe(trigger.getAttribute('aria-label'));
  expect(document.querySelector('.post-board')?.textContent).toContain('日常');
  expect(document.querySelector('.post-overflow')?.textContent).not.toContain('日常');
});
