// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { createApp, nextTick, type App } from 'vue';
import { createMemoryHistory, createRouter, RouterView } from 'vue-router';
import { api, ApiError, type CommentItem, type PostItem } from '@web/api/client';
import PostStream from '@web/components/PostStream.vue';
import { useAuthStore } from '@web/stores/auth';
import { useSiteStore } from '@web/stores/site';

const reader = { id: 'reader', name: '小林', permissions: '31', role: 'user' as const, level: 1, exp: 0 };
const createdAt = '2026-12-01T09:00:00Z';
const moment: PostItem = {
  id: '12', postKind: 'moment', title: '系统生成的摘要', content: '操场见！', createdAt, commentCount: 2,
};
const article: PostItem = {
  ...moment, postKind: 'article', title: '运动会记录', content: '开幕式', contentTruncated: true,
};
const comment: CommentItem = {
  id: 'c1', postId: moment.id, content: '几点集合？', createdAt, authorName: '小林',
};
let app: App | undefined;
const find = <T extends HTMLElement = HTMLElement>(selector: string) => document.querySelector<T>(selector)!;
const commentsLink = () => find<HTMLAnchorElement>('footer a[href$="#comments"]');
const toggle = () => find<HTMLButtonElement>('.read-toggle');
const input = () => find<HTMLTextAreaElement>('.inline-thread textarea');
const send = () => find<HTMLButtonElement>('.inline-thread button[type="submit"]').click();

beforeEach(() => {
  setActivePinia(createPinia());
  useAuthStore().applySessionUser(reader);
  const site = useSiteStore();
  site.bootstrapped = true;
  site.config.allowAnonymous = true;
  vi.spyOn(api, 'getComments').mockResolvedValue({ items: [] });
});

afterEach(() => {
  app?.unmount();
  app = undefined;
  vi.restoreAllMocks();
  document.body.replaceChildren();
  localStorage.clear();
});

// Use the actual feed so comment totals, account changes and row reuse are exercised together.
async function mountWall(post = moment) {
  const list = vi.spyOn(api, 'listPosts').mockImplementation(async () => ({ items: [{ ...post }] }));
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/articles', name: 'articles', component: PostStream,
        props: { mode: 'articles', sort: 'latest', block: '', query: '' } },
      { path: '/:pathMatch(.*)*', component: { render: () => null } },
    ],
  });
  await router.push('/articles');
  const navigate = vi.spyOn(router, 'push');
  app = createApp(RouterView);
  app.use(router).mount(document.body.appendChild(document.createElement('div')));
  await vi.waitFor(() => expect(find('article')).toBeTruthy());
  return { list, navigate };
}

async function openThread() {
  commentsLink().click();
  await vi.dynamicImportSettled();
  await nextTick();
  expect(commentsLink().getAttribute('aria-expanded')).toBe('true');
}

async function typeComment(text: string) {
  input().value = text;
  input().dispatchEvent(new Event('input', { bubbles: true }));
  await nextTick();
}

it('renders a moment once as plain text, without exposing its generated title or anonymous author', async () => {
  const content = '同学们 <今天>\n操场见！';
  await mountWall({ ...moment, content, isAnonymous: true, authorName: '小林', authorId: '7', authorAvatarUrl: '/lin.jpg' });
  const row = find('article[data-kind="moment"]');
  expect(row.textContent).toContain('说说');
  expect(row.textContent).not.toContain(moment.title);
  expect(row.textContent).not.toContain('小林');
  expect(row.querySelector('header button, header img, .post-summary')).toBeNull();
  expect(find('.post-body').textContent?.trim()).toBe(content);
});

it('expands a multiline moment locally and returns to its collapsed preview', async () => {
  const content = '一\n二\n三\n四\n五\n六\n七';
  const getPost = vi.spyOn(api, 'getPost');
  const { navigate } = await mountWall({ ...moment, content });
  expect(find('.post-message').textContent).not.toContain('七');
  toggle().click();
  await nextTick();
  expect(find('.post-message').textContent).toBe(content);
  toggle().click();
  await nextTick();
  expect(find('.post-message').textContent).not.toContain('七');
  expect(getPost).not.toHaveBeenCalled();
  expect(navigate).not.toHaveBeenCalled();
});

it('retries a truncated article in place, discards a mismatched response and renders the full Markdown', async () => {
  const load = vi.spyOn(api, 'getPost')
    .mockRejectedValueOnce(new ApiError('无权查看', { status: 403 }))
    .mockResolvedValueOnce({ post: { ...article, id: '99', content: '其他人的正文' } })
    .mockResolvedValue({ post: { ...article, content: '开幕式\n\n**比赛结果**', contentTruncated: false } });
  const { navigate } = await mountWall(article);
  expect(find('article[data-kind="article"]').textContent).toContain('长文');
  expect(find('.post-title').textContent).toBe(article.title);
  expect(find('.post-summary').textContent).toContain('开幕式');
  for (const attempt of [1, 2]) {
    toggle().click();
    await nextTick();
    await vi.waitFor(() => expect(toggle().textContent).toContain('重试'));
    expect(load).toHaveBeenCalledTimes(attempt);
    expect(toggle().disabled).toBe(false);
    expect(toggle().getAttribute('aria-expanded')).toBe('false');
    expect(document.body.textContent).not.toContain('其他人的正文');
  }
  toggle().click();
  await vi.waitFor(() => expect(toggle().getAttribute('aria-expanded')).toBe('true'));
  await vi.dynamicImportSettled();
  expect(find('.expanded-content').textContent).toContain('比赛结果');
  expect(find('.expanded-content strong')?.textContent).toBe('比赛结果');
  expect(find('.post-summary')).toBeNull();
  toggle().click();
  await nextTick();
  expect(find('.expanded-content')).toBeNull();
  expect(find('.post-summary').textContent).toContain('开幕式');
  expect(navigate).not.toHaveBeenCalled();
});

it('loads replies only on demand and offers guests a login instead of a comment form', async () => {
  useAuthStore().applySessionUser(null);
  const { navigate } = await mountWall();
  expect(api.getComments).not.toHaveBeenCalled();
  await openThread();
  expect(api.getComments).toHaveBeenCalledExactlyOnceWith(moment.id, { limit: 3 });
  expect(input()).toBeNull();
  expect(find('.inline-thread a').getAttribute('href')).toBe('/post/12#comments');
  find('.thread-login').click();
  expect(useAuthStore().authModalOpen).toBe(true);
  expect(navigate).not.toHaveBeenCalled();
});

it('hides the composer on denied access and retries comments without leaving the wall', async () => {
  vi.mocked(api.getComments).mockRejectedValueOnce(new ApiError('无权查看', { status: 403 }))
    .mockResolvedValueOnce({ items: [comment] });
  const { navigate } = await mountWall();
  await openThread();
  expect(find('.inline-thread [role=alert]').textContent).toContain('无权查看');
  expect(input()).toBeNull();
  find('.inline-thread [role=alert] button').click();
  await vi.waitFor(() => expect(find('.inline-thread li')?.textContent).toContain(comment.content));
  expect(input()).toBeTruthy();
  expect(navigate).not.toHaveBeenCalled();
});

it('ignores composing and repeated Enter before sending one inline comment by shortcut', async () => {
  const create = vi.spyOn(api, 'createComment').mockResolvedValue({ status: 'published', comment });
  await mountWall();
  await openThread();
  await typeComment(comment.content);
  const enter = (opts: KeyboardEventInit) => input().dispatchEvent(
    new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...opts })
  );
  expect(enter({ ctrlKey: true, isComposing: true })).toBe(true);
  expect(enter({ metaKey: true, repeat: true })).toBe(true);
  expect(enter({})).toBe(true);
  expect(create).not.toHaveBeenCalled();
  expect(enter({ metaKey: true })).toBe(false);
  expect(create).toHaveBeenCalledExactlyOnceWith({ postId: moment.id, content: comment.content, isAnonymous: false });
});

it('lets delegated controls handle inline comment text without opening the post', async () => {
  vi.mocked(api.getComments).mockResolvedValue({ items: [
    { ...comment, authorId: '7', content: '谢谢 @小雨' },
    { ...comment, id: 'c2', isAnonymous: true, authorId: '8' },
  ] });
  const { navigate } = await mountWall();
  await openThread();
  expect(document.querySelectorAll('[data-comment-author]')).toHaveLength(1);
  const body = find('[data-comment-body]');
  expect(body.textContent).toBe('谢谢 @小雨');
  const delegated = vi.fn();
  find('.post-stream').addEventListener('click', delegated);
  body.click();
  expect(delegated).toHaveBeenCalledOnce();
  expect(navigate).not.toHaveBeenCalled();
});

it('preserves the collapsed draft, sends anonymously and counts a published comment exactly once', async () => {
  const create = vi.spyOn(api, 'createComment').mockResolvedValue({
    status: 'published', comment: { ...comment, isAnonymous: true },
  });
  const { navigate } = await mountWall();
  await openThread();
  await typeComment('  ' + comment.content + '  ');
  find('.inline-thread input[type=checkbox]').click();
  commentsLink().click();
  await nextTick();
  expect(commentsLink().getAttribute('aria-expanded')).toBe('false');
  await openThread();
  expect(input().value.trim()).toBe(comment.content);
  expect(api.getComments).toHaveBeenCalledOnce();
  send();
  send();
  await vi.waitFor(() => expect(commentsLink().textContent?.trim()).toBe('3'));
  expect(create).toHaveBeenCalledExactlyOnceWith({ postId: '12', content: comment.content, isAnonymous: true });
  expect(input().value).toBe('');
  expect(find('.inline-thread li').textContent).toContain('匿名用户');
  expect(find('.inline-thread li').textContent).not.toContain('小林');
  expect(navigate).not.toHaveBeenCalled();
});

it('keeps failed input for retry and does not display or count a pending comment', async () => {
  vi.spyOn(api, 'createComment').mockRejectedValueOnce(new ApiError('发送失败', { status: 500 }))
    .mockResolvedValueOnce({ status: 'pending', comment });
  await mountWall();
  await openThread();
  await typeComment(comment.content);
  send();
  await vi.waitFor(() => expect(useSiteStore().toasts.at(-1)?.message).toContain('发送失败'));
  expect(input().value).toBe(comment.content);
  send();
  await vi.waitFor(() => expect(useSiteStore().toasts.at(-1)?.message).toContain('审核'));
  expect(input().value).toBe('');
  expect(find('.inline-thread li')).toBeNull();
  expect(commentsLink().textContent?.trim()).toBe('2');
});

it('never silently sends a signed comment if anonymous posting closes after opt-in', async () => {
  const create = vi.spyOn(api, 'createComment').mockResolvedValue({ status: 'published', comment });
  await mountWall();
  await openThread();
  await typeComment(comment.content);
  find('.inline-thread input[type=checkbox]').click();
  await nextTick();
  useSiteStore().config.allowAnonymous = false;
  await nextTick();
  expect(find('.inline-thread label [role=status]').textContent).toContain('匿名评论已关闭');
  expect(find<HTMLButtonElement>('.inline-thread button[type=submit]').disabled).toBe(true);
  send();
  await nextTick();
  expect(create).not.toHaveBeenCalled();
  expect(input().value).toBe(comment.content);
  find('.inline-thread input[type=checkbox]').click();
  await nextTick();
  send();
  expect(create).toHaveBeenCalledExactlyOnceWith({ postId: moment.id, content: comment.content, isAnonymous: false });
});

it('clears the previous account’s private state and ignores late replies when the same post reloads', async () => {
  useAuthStore().applySessionUser({ ...reader, role: 'super_admin' });
  vi.mocked(api.getComments).mockResolvedValueOnce({ items: [{ ...comment, isAnonymous: true, authorRealName: '小杉' }] });
  let finish!: (result: Awaited<ReturnType<typeof api.createComment>>) => void;
  vi.spyOn(api, 'createComment').mockReturnValue(new Promise(resolve => { finish = resolve; }));
  const { list } = await mountWall();
  await openThread();
  expect(find('.inline-thread li').textContent).toContain('小杉');
  await typeComment('上一位的草稿');
  send();
  expect(api.createComment).toHaveBeenCalledOnce();
  list.mockResolvedValueOnce({ items: [{ ...moment, content: '另一个用户的列表' }] });
  useAuthStore().applySessionUser({ ...reader, id: 'second' });
  await vi.waitFor(() => expect(find('article')?.textContent).toContain('另一个用户的列表'));
  expect(document.body.textContent).not.toContain('小杉');
  if (commentsLink().getAttribute('aria-expanded') !== 'true') await openThread();
  expect(input().value).toBe('');
  finish({ status: 'published', comment: { ...comment, content: '上一位的草稿' }, expAwarded: 5 });
  await nextTick();
  await nextTick();
  expect(document.body.textContent).not.toContain('上一位的草稿');
  expect(commentsLink().textContent?.trim()).toBe('2');
  expect(useAuthStore().user?.exp).toBe(0);
});

it('does not reuse a late full-text response after a different reader loads the same article', async () => {
  let finish!: (result: Awaited<ReturnType<typeof api.getPost>>) => void;
  const load = vi.spyOn(api, 'getPost').mockReturnValueOnce(new Promise(resolve => { finish = resolve; }))
    .mockRejectedValue(new ApiError('无权查看', { status: 403 }));
  const { list } = await mountWall(article);
  toggle().click();
  expect(load).toHaveBeenCalledOnce();
  list.mockResolvedValueOnce({ items: [{ ...article, content: '公开摘要' }] });
  useAuthStore().applySessionUser({ ...reader, id: 'second' });
  await vi.waitFor(() => expect(find('.post-summary')?.textContent).toContain('公开摘要'));
  finish({ post: { ...article, content: '之前可读的内容', contentTruncated: false } });
  await vi.dynamicImportSettled();
  await nextTick();
  expect(document.body.textContent).not.toContain('之前可读的内容');
  toggle().click();
  await vi.waitFor(() => expect(toggle().textContent).toContain('重试'));
  expect(load).toHaveBeenCalledTimes(2);
  expect(document.body.textContent).not.toContain('之前可读的内容');
});
