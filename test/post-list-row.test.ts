// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { createApp, h, nextTick, reactive, type App } from 'vue';
import { createMemoryHistory, createRouter } from 'vue-router';
import { extractPlainExcerpt } from '@shared/excerpt';
import type { PostItem } from '@web/api/client';
import PostListRow from '@web/components/PostListRow.vue';

let app: App | undefined;

async function mountRow(overrides: Partial<PostItem> = {}, showPoll = true, feed = false) {
  const post = reactive<PostItem>({
    id: '123', title: '今天的晚霞', content: '学校操场', createdAt: new Date().toISOString(),
    authorId: '7', authorName: '小林', authorAvatarUrl: '/avatar.png', authorIsVerified: true,
    ...overrides,
  });
  const onAuthor = vi.fn();
  const onBlock = vi.fn();
  const onLike = vi.fn();
  const onBookmark = vi.fn(() => { post.bookmarked = !post.bookmarked; });
  const onReport = vi.fn();
  const onPreview = vi.fn();
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/:pathMatch(.*)*', component: { render: () => null } }],
  });
  await router.push('/articles');
  app = createApp({
    render: () => h(PostListRow, { post, query: feed ? '' : '晚霞', feed, showPoll, onAuthor, onBlock, onLike, onBookmark, onReport, onPreview }),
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
  return { post, onAuthor, onBlock, onLike, onBookmark, onReport, onPreview, trigger, open, router };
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

it('puts the author and time before the message, with board and interactions after it', async () => {
  const { post } = await mountRow({ title: '', content: '今天的晚霞', blockName: '日常' });
  const row = document.querySelector('article')!;
  const heading = row.querySelector('h3')!;
  expect(heading.textContent?.trim()).toBe('今天的晚霞');
  const link = heading.querySelector<HTMLAnchorElement>('a[href="/post/123"]')!;
  expect(link.querySelector('mark')?.textContent).toBe('晚霞');
  link.focus();
  expect(document.activeElement).toBe(link);
  for (const selector of ['header', 'time', 'button[aria-label^="更多操作"]']) {
    expect(row.querySelector(selector)!.compareDocumentPosition(heading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  }
  for (const selector of ['footer .post-board', 'footer button[aria-pressed]', 'footer a[href$="#comments"]']) {
    expect(heading.compareDocumentPosition(row.querySelector(selector)!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  }
  expect(row.querySelector('p')).toBeNull();
  post.content = '学校操场的**晚霞**';
  post.title = '今天的晚霞';
  await nextTick();
  expect(row.querySelector('p')?.textContent).toBe('学校操场的晚霞');
  expect(row.querySelector('p mark')?.textContent).toBe('晚霞');
});

it('keeps the full interaction totals accessible when large numbers are abbreviated', async () => {
  await mountRow({ likeCount: 25400, commentCount: 300000000 });
  const like = document.querySelector('button[aria-pressed]')!;
  const comments = document.querySelector('a[href$="#comments"]')!;
  expect(like.textContent?.trim()).toBe('2.5万');
  expect(comments.textContent?.trim()).toBe('3亿');
  expect(like.getAttribute('aria-label')).toContain('25400 个赞');
  expect(comments.getAttribute('aria-label')).toContain('300000000 条评论');
});

it('keeps single-photo dimensions and places the preview between text and actions', async () => {
  const { onPreview } = await mountRow({ media: [{ id: 'pic', url: '/pic.jpg', width: 600, height: 900 }] });
  const photo = document.querySelector<HTMLImageElement>('.post-images img')!;
  expect([photo.width, photo.height]).toEqual([600, 900]);
  expect(document.querySelector('article p')!.compareDocumentPosition(photo) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(photo.compareDocumentPosition(document.querySelector('article footer')!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  photo.click();
  expect(onPreview).toHaveBeenCalledExactlyOnceWith('/pic.jpg');
});

it('keeps the feed cover, board and inline expansion independent from opening the post', async () => {
  const content = '傍晚的操场很热闹。'.repeat(10) + '明天见！';
  const { onBlock, onPreview, router } = await mountRow({
    postKind: 'article', blockName: '日常', content, media: [{ id: '1', url: '/sky.jpg' }],
  }, true, true);
  const row = document.querySelector('article')!;
  const button = row.querySelector<HTMLButtonElement>('footer .read-toggle')!;
  expect(row.querySelector('.post-summary')?.textContent).not.toContain('明天见');
  row.querySelector<HTMLButtonElement>('.post-meta .post-board')!.click();
  row.querySelector<HTMLButtonElement>('.post-body--cover .post-images button')!.click();
  expect(onBlock).toHaveBeenCalledOnce();
  expect(onPreview).toHaveBeenCalledExactlyOnceWith('/sky.jpg');
  button.click();
  await vi.dynamicImportSettled();
  await nextTick();
  expect(row.querySelector('.expanded-content')?.textContent).toContain('明天见');
  expect(row.querySelector('.post-body--cover')).toBeNull();
  button.click();
  await nextTick();
  expect(row.querySelector('.post-body--cover')).toBeTruthy();
  expect(router.currentRoute.value.path).toBe('/articles');
});

it('starts keyboard reading at the expanded heading without stealing focus from another control', async () => {
  await mountRow({ postKind: 'article', content: '开幕式'.repeat(50) }, true, true);
  const toggle = document.querySelector<HTMLButtonElement>('.read-toggle')!;
  toggle.focus();
  toggle.click();
  await nextTick();
  await nextTick();
  expect(document.activeElement).toBe(document.querySelector('.post-title a'));
  toggle.focus();
  toggle.click();
  await nextTick();
  toggle.click();
  const save = document.querySelector<HTMLButtonElement>('.save-action')!;
  save.focus();
  await nextTick();
  await nextTick();
  expect(document.activeElement).toBe(save);
});

it('shows an unclipped short feed message once and expands a longer one in place', async () => {
  const { post } = await mountRow({ postKind: 'moment', content: '操场见！' }, true, true);
  expect(document.querySelector('.post-message')?.textContent).toBe('操场见！');
  expect(document.querySelector('.read-toggle, .post-summary')).toBeNull();
  post.content = '一\n二\n三\n四\n五\n六';
  await nextTick();
  expect(document.querySelector('.post-message')?.textContent).not.toContain('六');
  document.querySelector<HTMLButtonElement>('.read-toggle')!.click();
  await nextTick();
  expect(document.querySelector('.post-message')?.textContent).toBe(post.content);
});

it('keeps board and like clicks separate from opening or selecting the post text', async () => {
  const { router, onBlock, onLike } = await mountRow({ blockName: '日常' });
  const navigate = vi.spyOn(router, 'push');
  document.querySelector<HTMLButtonElement>('button.post-board')!.click();
  document.querySelector<HTMLButtonElement>('button[aria-pressed]')!.click();
  expect(onBlock).toHaveBeenCalledOnce();
  expect(onLike).toHaveBeenCalledOnce();
  const excerpt = document.querySelector<HTMLParagraphElement>('article p')!;
  const selection = window.getSelection()!;
  selection.selectAllChildren(excerpt);
  excerpt.click();
  selection.removeAllRanges();
  expect(navigate).not.toHaveBeenCalled();
  excerpt.click();
  expect(navigate).toHaveBeenCalledExactlyOnceWith('/post/123');
});

it('renders long untitled messages once, including matches beyond the short action label', async () => {
  const content = '刚刚下课，从教学楼一路走到操场，发现好多人都停下来抬头看天空。原来今天的云变成了粉色，晚霞好美。';
  await mountRow({ title: '  ', content });
  const link = document.querySelector('article h3 a')!;
  expect(link.textContent).toBe(content);
  expect(link.querySelector('mark')?.textContent).toBe('晚霞');
  expect(document.querySelector('article p')).toBeNull();
});

it('preserves underscores in mentioned names in article and inline comment excerpts', async () => {
  const content = '请 @小_方 和 @_同学_ 查看 **通知** 与 _说明_';
  const expected = '请 @小_方 和 @_同学_ 查看 通知 与 说明';
  expect(extractPlainExcerpt(content, 120)).toBe(expected);
  await mountRow({ title: '下课后', postKind: 'article', content });
  expect(document.querySelector('article p')?.textContent).toBe(expected);
});

it('keeps intentional line breaks in a message without affecting one-line excerpts', async () => {
  const content = '西馆三号场  \r\n\r\n**七点**  还差一人\n带拍子来';
  const summary = '西馆三号场 七点 还差一人 带拍子来';
  expect(extractPlainExcerpt(content, 160)).toBe(summary);
  const { post } = await mountRow({ title: '', content });
  expect(document.querySelector('article h3 a')?.textContent).toBe('西馆三号场\n七点 还差一人\n带拍子来');
  post.title = '今晚打球';
  await nextTick();
  expect(document.querySelector('article p')?.textContent).toBe(summary);
});

it('allows selection inside an untitled link without interfering with Enter or a later click', async () => {
  const { router } = await mountRow({ title: '', content: '今天的晚霞好美' });
  const navigate = vi.spyOn(router, 'push');
  const link = document.querySelector<HTMLAnchorElement>('article h3 a')!;
  const mark = link.querySelector('mark')!;
  const selection = window.getSelection()!;
  const pointerClick = () => mark.dispatchEvent(new MouseEvent('click', { detail: 1, bubbles: true, cancelable: true }));
  selection.selectAllChildren(mark);
  pointerClick();
  expect(navigate).not.toHaveBeenCalled();
  link.click();
  expect(navigate).toHaveBeenCalledExactlyOnceWith('/post/123');
  selection.removeAllRanges();
  navigate.mockClear();
  pointerClick();
  expect(navigate).toHaveBeenCalledExactlyOnceWith('/post/123');
});

it('previews each visible photo independently and skips non-image attachments', async () => {
  const { onPreview, router } = await mountRow({ media: [
    { id: 'file', url: '/notes.pdf', mimeType: 'application/pdf' },
    { id: 'unavailable', mediaKind: 'image', url: null },
    ...['a', 'b', 'c', 'd'].map(id => ({ id, url: `/${id}.jpg`, mimeType: 'image/jpeg' })),
  ] });
  const photos = document.querySelectorAll<HTMLButtonElement>('button[aria-label^="预览"]');
  const navigate = vi.spyOn(router, 'push');
  expect(photos).toHaveLength(3);
  expect(photos[1].getAttribute('aria-label')).toContain('第 2 张图片');
  photos[1].click();
  expect(photos[2].textContent).toContain('共 4 张');
  expect(onPreview).toHaveBeenCalledExactlyOnceWith('/b.jpg', ['/a.jpg', '/b.jpg', '/c.jpg', '/d.jpg']);
  expect(navigate).not.toHaveBeenCalled();
});

it('shows only available poll totals and distinguishes multiple choice', async () => {
  const { post } = await mountRow({ poll: { multiple: true, options: [{ text: '甲' }, { text: '乙' }] } });
  const summary = document.querySelector('.post-poll')!;
  expect(summary.textContent).toContain('多选投票');
  expect(summary.textContent).toContain('2 个选项');
  expect(summary.textContent).not.toContain('0 票');
  post.poll!.totalVotes = 0;
  await nextTick();
  expect(summary.textContent).toContain('0 票');
});

it('hides poll data when the plugin is disabled', async () => {
  await mountRow({ poll: { options: [{ text: '甲' }, { text: '乙' }], totalVotes: 12 } }, false);
  expect(document.querySelector('.post-poll')).toBeNull();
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
