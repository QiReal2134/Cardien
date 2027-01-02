// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createApp, defineComponent, h, nextTick, ref, type App, type Component } from 'vue';
import { createMemoryHistory, createRouter, RouterView } from 'vue-router';
import { createPinia, setActivePinia } from 'pinia';
import { MAX_POST_CONTENT_LENGTH } from '@shared/constants';
import { api, ApiError, type AdminOverviewData } from '@web/api/client';
import { useAuthStore } from '@web/stores/auth';
import { usePrefsStore } from '@web/stores/prefs';
import { useSiteStore } from '@web/stores/site';
import { auditActionLabel } from '@web/utils/audit-action';
import AuthModal from '@web/components/AuthModal.vue';
import PostingTrend from '@web/views/admin/PostingTrend.vue';
import Compose from '@web/views/compose/ComposeView.vue';
import Messages from '@web/views/messages/MessagesView.vue';
import PostDetail from '@web/views/post/PostDetailView.vue';

let app: App | undefined;
const user = { id: 'reader', name: '读者', permissions: '31', role: 'user' as const, exp: 0, level: 1 };
const root = () => document.body.appendChild(document.createElement('div'));
const get = <T extends HTMLElement = HTMLElement>(selector: string) => document.querySelector<T>(selector)!;
async function flush() {
  await nextTick();
  await vi.advanceTimersByTimeAsync(100);
  await nextTick();
}
function fill(selector: string, value: string) {
  const el = get<HTMLInputElement | HTMLTextAreaElement>(selector);
  el.value = value;
  el.dispatchEvent(new Event('input', { bubbles: true }));
  return el;
}
function key(el: Element, key: string, extra: KeyboardEventInit = {}) {
  el.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...extra }));
}
async function mount(view: Component, path: string) {
  const router = createRouter({ history: createMemoryHistory(), routes: [
    { path: '/:any(.*)*', component: view },
    { path: '/post/:id', name: 'post-detail', component: view === PostDetail ? PostDetail : { render: () => null } },
  ] });
  await router.push(path);
  app = createApp(RouterView);
  app.use(router).mount(root());
  await flush();
  return router;
}

beforeEach(() => {
  vi.useFakeTimers();
  setActivePinia(createPinia());
  useAuthStore().applySessionUser(user);
  const site = useSiteStore();
  site.bootstrapped = true;
  site.config.plugins.chat = false;
  site.blocks = [
    { id: 'general', slug: 'home', name: '综合' },
    { id: 'b_share', slug: 'share', name: '交流' },
    { id: 'b_closed', slug: 'closed', name: '归档', canPost: false },
  ];
});
afterEach(() => {
  app?.unmount();
  app = undefined;
  vi.restoreAllMocks();
  vi.useRealTimers();
  document.body.replaceChildren();
  localStorage.clear();
});

it.each([['share', 'b_share'], ['closed', 'general'], ['missing', 'general']])(
  'prefills only a writable board from /compose?block=%s', async (slug, id) => {
    await mount(Compose, '/compose?block=' + slug);
    expect(get<HTMLSelectElement>('#compose-block').value).toBe(id);
  }
);

it('keeps the saved board and text ahead of the entry board', async () => {
  usePrefsStore().saveComposeDraft(user.id, {
    blockId: 'general', title: '草稿', content: '未完成', visibility: 'public',
    isAnonymous: false, allowedUserIdsText: '', pollEnabled: false, pollOptions: ['', ''],
  });
  await mount(Compose, '/compose?block=share');
  expect(get<HTMLInputElement>('#compose-title').value).toBe('草稿');
  expect(get<HTMLSelectElement>('#compose-block').value).toBe('general');
  expect(get<HTMLTextAreaElement>('#compose-body').value).toBe('未完成');
});

it('starts a title-free moment and submits the visible content without article metadata', async () => {
  const create = vi.spyOn(api, 'createPost').mockReturnValue(new Promise(() => {}));
  await mount(Compose, '/compose?block=share');
  expect(get('.kind-options [aria-pressed=true]').textContent?.trim()).toBe('说说');
  expect(get('#compose-title')).toBeNull();
  expect(get('.mode-switch')).toBeNull();
  expect(get('#seo-title')).toBeNull();
  const body = get<HTMLTextAreaElement>('#compose-body');
  key(body, 'Enter', { ctrlKey: true });
  await flush();
  expect(document.activeElement).toBe(body);
  expect(get('#compose-error').textContent).toBe('请填写说说内容');
  fill('#compose-body', '操场见！');
  key(body, 'Enter', { ctrlKey: true, isComposing: true });
  expect(create).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(600);
  expect(usePrefsStore().readComposeDraft(user.id)).toMatchObject({ postKind: 'moment', content: '操场见！' });
  key(body, 'Enter', { ctrlKey: true });
  const payload = create.mock.calls[0][0];
  expect(payload).toMatchObject({ postKind: 'moment', blockId: 'b_share', content: '操场见！', tocEnabled: false });
  expect(payload).not.toHaveProperty('title');
});

it('switches between editors without losing text and requires a title for a long post', async () => {
  const create = vi.spyOn(api, 'createPost').mockReturnValue(new Promise(() => {}));
  await mount(Compose, '/compose?postKind=moment');
  fill('#compose-body', '明天的赛程');
  const [moment, article] = document.querySelectorAll<HTMLButtonElement>('.kind-options button');
  article.click();
  await flush();
  expect(get<HTMLTextAreaElement>('#compose-body').value).toBe('明天的赛程');
  expect(get('.mode-switch')).toBeTruthy();
  key(get('#compose-body'), 'Enter', { ctrlKey: true });
  await flush();
  expect(document.activeElement).toBe(get('#compose-title'));
  expect(create).not.toHaveBeenCalled();
  fill('#compose-title', '运动会');
  moment.click();
  await flush();
  expect(get('#compose-title')).toBeNull();
  expect(get<HTMLTextAreaElement>('#compose-body').value).toBe('明天的赛程');
  article.click();
  await flush();
  expect(get<HTMLInputElement>('#compose-title').value).toBe('运动会');
  key(get('#compose-body'), 'Enter', { ctrlKey: true });
  expect(create).toHaveBeenCalledWith(expect.objectContaining({
    postKind: 'article', title: '运动会', content: '明天的赛程',
  }));
});

it('keeps a different local draft intact when opening an explicit moment', async () => {
  const prefs = usePrefsStore();
  prefs.saveComposeDraft(user.id, {
    blockId: 'general', title: '草稿', content: '未完成', visibility: 'public',
    isAnonymous: false, allowedUserIdsText: '', pollEnabled: false, pollOptions: ['', ''],
  });
  await mount(Compose, '/compose?postKind=moment');
  expect(get<HTMLTextAreaElement>('#compose-body').value).toBe('');
  fill('#compose-body', '新说说');
  await vi.advanceTimersByTimeAsync(600);
  expect(prefs.readComposeDraft(user.id)).toMatchObject({ title: '草稿', content: '未完成' });
});

it('edits a saved moment without displaying or sending its generated title', async () => {
  vi.spyOn(api, 'getPost').mockResolvedValue({ post: { id: '123', title: '系统摘要', content: '原文',
    postKind: 'moment', createdAt: '2026-09-01T00:00:00Z', status: 'published' }, isOwner: true });
  const update = vi.spyOn(api, 'updatePost').mockReturnValue(new Promise(() => {}));
  await mount(Compose, '/compose?edit=123&postKind=article');
  expect(get('.kind-options')).toBeNull();
  expect(get('#compose-title')).toBeNull();
  expect(get('h1').textContent).toContain('编辑说说');
  expect(document.body.textContent).not.toContain('系统摘要');
  key(fill('#compose-body', '新内容'), 'Enter', { ctrlKey: true });
  expect(update).toHaveBeenCalledWith({ id: '123', content: '新内容' });
});

it('requires explicit removal before publishing a restored poll when polls are disabled', async () => {
  useSiteStore().config.plugins.polls = false;
  usePrefsStore().saveComposeDraft(user.id, {
    blockId: 'general', title: '投票', content: '选一个', visibility: 'public',
    isAnonymous: false, allowedUserIdsText: '', pollEnabled: true, pollOptions: ['甲', '乙'],
  });
  const create = vi.spyOn(api, 'createPost').mockReturnValue(new Promise(() => {}));
  await mount(Compose, '/compose');
  key(get('#compose-body'), 'Enter', { ctrlKey: true });
  await flush();
  expect(create).not.toHaveBeenCalled();
  expect(document.body.textContent).toContain('投票已关闭');
  const poll = [...document.querySelectorAll('label')].find(el => el.textContent?.includes('投票'))!;
  poll.querySelector('input')!.click();
  await flush();
  key(get('#compose-body'), 'Enter', { ctrlKey: true });
  expect(create).toHaveBeenCalledOnce();
  expect(create.mock.calls[0]?.[0]).not.toHaveProperty('pollOptions');
});

it('requires a new choice instead of silently moving a draft from a closed board', async () => {
  const create = vi.spyOn(api, 'createPost');
  usePrefsStore().saveComposeDraft(user.id, {
    blockId: 'b_closed', title: '草稿', content: '未完成', visibility: 'public',
    isAnonymous: false, allowedUserIdsText: '', pollEnabled: false, pollOptions: ['', ''],
  });
  await mount(Compose, '/compose?block=share');
  const board = get<HTMLSelectElement>('#compose-block');
  expect(board.selectedOptions[0]?.textContent).toContain('请选择板块');
  key(get('#compose-body'), 'Enter', { ctrlKey: true });
  await flush();
  expect(create).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(board);
  expect(board.getAttribute('aria-invalid')).toBe('true');
  expect(get('#compose-error').textContent).toBe('请选择板块');
  expect(get<HTMLTextAreaElement>('#compose-body').value).toBe('未完成');
});

it('drops a queued draft save when the reader changes before the debounce fires', async () => {
  const prefs = usePrefsStore();
  const save = vi.spyOn(prefs, 'saveComposeDraft');
  await mount(Compose, '/compose');
  fill('#compose-body', '这份草稿还没保存');
  useAuthStore().applySessionUser({ ...user, id: 'second' });
  await vi.advanceTimersByTimeAsync(850);
  expect(get<HTMLTextAreaElement>('#compose-body').value).toBe('');
  expect(save).not.toHaveBeenCalled();
  expect(prefs.readComposeDraft(user.id)).toBeNull();
  expect(prefs.readComposeDraft('second')).toBeNull();
});

it('keeps keyboard focus with the selected auth tab and never toggles consent', async () => {
  const auth = useAuthStore();
  auth.applySessionUser(null);
  auth.openAuthModal('login');
  await mount(AuthModal, '/');
  const loginTab = get('[role=tab][aria-selected=true]');
  const registerTab = get('[role=tab][aria-selected=false]');
  loginTab.focus();
  key(loginTab, 'ArrowRight', { isComposing: true });
  await flush();
  expect(document.activeElement).toBe(loginTab);
  for (const [event, tab] of [['ArrowRight', registerTab], ['ArrowRight', loginTab],
    ['End', registerTab], ['Home', loginTab], ['ArrowLeft', registerTab]] as const) {
    key(document.activeElement!, event);
    await flush();
    expect(document.activeElement).toBe(tab);
    expect(tab.tabIndex).toBe(0);
    expect(get('[role=tab][aria-selected=false]').tabIndex).toBe(-1);
  }
  expect(get<HTMLInputElement>('#auth-agree').checked).toBe(false);
  key(registerTab, 'Escape', { isComposing: true });
  expect(auth.authModalOpen).toBe(true);
  key(registerTab, 'Escape');
  expect(auth.authModalOpen).toBe(false);
});

it('formats the current selection, respects IME and enforces the same limit as the textarea', async () => {
  const create = vi.spyOn(api, 'createPost');
  await mount(Compose, '/compose?postKind=article');
  fill('#compose-title', '测试');
  const input = fill('#compose-body', '今天读书');
  input.setSelectionRange(2, 4);
  key(input, 'b', { ctrlKey: true });
  await flush();
  expect(input.value).toBe('今天**读书**');
  expect(input.value.slice(input.selectionStart!, input.selectionEnd!)).toBe('读书');
  key(input, 'i', { metaKey: true });
  await flush();
  expect(input.value).toBe('今天***读书***');
  key(input, 'Enter', { ctrlKey: true, isComposing: true });
  expect(create).not.toHaveBeenCalled();
  const full = '文'.repeat(MAX_POST_CONTENT_LENGTH);
  fill('#compose-body', full);
  key(input, 'b', { ctrlKey: true });
  await flush();
  expect(input.value).toBe(full);
  expect(input.getAttribute('aria-invalid')).toBe('true');
  expect(get('#compose-error').textContent).toContain(String(MAX_POST_CONTENT_LENGTH));
});

it('preserves selected text across preview and keeps rendered tables and tasks accessible', async () => {
  await mount(Compose, '/compose?postKind=article');
  const input = fill('#compose-body', '## 阅读\n\n- [x] 签到\n\n| 日期 | 活动 |\n| --- | --- |\n| 周五 | 分享 |');
  await flush();
  input.setSelectionRange(3, 5);
  const modes = document.querySelectorAll<HTMLButtonElement>('.mode-switch button');
  modes[1].click();
  await flush();
  expect(get('.compose-preview h2').textContent).toBe('阅读');
  expect(get('.compose-preview input:checked').getAttribute('aria-label')).toBe('签到');
  expect(get('.compose-preview .table-scroll td').textContent).toBe('周五');
  modes[0].click();
  await flush();
  expect(get('#compose-body')).toBe(input);
  expect([input.selectionStart, input.selectionEnd]).toEqual([3, 5]);
  expect(document.activeElement).toBe(input);
});

it('keeps formatting and typing undoable, and forgets history on an account change', async () => {
  await mount(Compose, '/compose?postKind=article');
  const input = fill('#compose-body', '阅读\n写作');
  input.select();
  get('[data-tool="bullet"]').click();
  await flush();
  expect(input.value).toBe('- 阅读\n- 写作');
  key(input, 'z', { ctrlKey: true });
  await flush();
  expect(input.value).toBe('阅读\n写作');
  key(input, 'z', { metaKey: true, shiftKey: true });
  await flush();
  expect(input.value).toBe('- 阅读\n- 写作');
  useAuthStore().applySessionUser({ ...user, id: 'second' });
  await flush();
  const next = get<HTMLTextAreaElement>('#compose-body');
  key(next, 'z', { ctrlKey: true });
  await flush();
  expect(next.value).toBe('');
  expect(get<HTMLButtonElement>('[data-tool="undo"]').disabled).toBe(true);
});

it('keeps composition intact and supports mobile line breaks without a keydown event', async () => {
  const create = vi.spyOn(api, 'createPost');
  await mount(Compose, '/compose?postKind=article');
  fill('#compose-title', '活动');
  const input = fill('#compose-body', '1. 读');
  await flush();
  input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
  input.value = '1. 读书';
  input.dispatchEvent(new InputEvent('input', { isComposing: true, bubbles: true }));
  key(input, 'Enter', { ctrlKey: true });
  key(input, 'Enter');
  expect(create).not.toHaveBeenCalled();
  input.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
  await flush();
  expect(input.value).toBe('1. 读书');
  const lineBreak = new InputEvent('beforeinput', { inputType: 'insertLineBreak', bubbles: true, cancelable: true });
  input.dispatchEvent(lineBreak);
  await flush();
  expect(lineBreak.defaultPrevented).toBe(true);
  expect(input.value).toBe('1. 读书\n2. ');
  key(input, 'z', { ctrlKey: true });
  await flush();
  expect(input.value).toBe('1. 读书');
  key(input, 'z', { ctrlKey: true });
  await flush();
  expect(input.value).toBe('1. 读');
});

it('opens a link dialog for the selection, validates the URL, and restores the editor', async () => {
  await mount(Compose, '/compose?postKind=article');
  const input = fill('#compose-body', '活动');
  input.select();
  key(input, 'k', { ctrlKey: true });
  await flush();
  const url = get<HTMLInputElement>('[role=dialog] input[inputmode=url]');
  expect(document.activeElement).toBe(url);
  const form = get('[role=dialog] form');
  form.dispatchEvent(new Event('submit', { cancelable: true }));
  await flush();
  expect(url.getAttribute('aria-invalid')).toBe('true');
  fill('[role=dialog] input[inputmode=url]', '/articles');
  form.dispatchEvent(new Event('submit', { cancelable: true }));
  await flush();
  expect(document.querySelector('[role=dialog]')).toBeNull();
  expect(input.value).toBe('[活动](/articles)');
  expect(document.activeElement).toBe(input);
});

it.each(['type', 'switch'])('ignores a delayed file read after a %s', async change => {
  await mount(Compose, '/compose?postKind=article');
  let finish!: (data: ArrayBuffer) => void;
  const pending = new Promise<ArrayBuffer>(resolve => { finish = resolve; });
  const picker = get<HTMLInputElement>('.editor input[type=file]');
  Object.defineProperty(picker, 'files', { value: [{ name: '旧文章.md', size: 20, arrayBuffer: () => pending }] });
  picker.dispatchEvent(new Event('change'));
  if (change === 'switch') useAuthStore().applySessionUser({ ...user, id: 'second' });
  await flush();
  fill('#compose-body', '新的草稿');
  finish(new TextEncoder().encode('# 旧标题\n\n旧正文').buffer);
  await flush();
  expect(get<HTMLInputElement>('#compose-title').value).toBe('');
  expect(get<HTMLTextAreaElement>('#compose-body').value).toBe('新的草稿');
});

it('does not replace a new writer’s draft or navigate on late publish success', async () => {
  let finish!: (value: Awaited<ReturnType<typeof api.createPost>>) => void;
  vi.spyOn(api, 'createPost').mockReturnValue(new Promise(resolve => { finish = resolve; }));
  const router = await mount(Compose, '/compose?block=share&postKind=article');
  fill('#compose-title', '第一份草稿');
  const input = fill('#compose-body', '正文');
  key(input, 'Enter', { ctrlKey: true });
  expect(api.createPost).toHaveBeenCalledWith(expect.objectContaining({ blockId: 'b_share', content: '正文' }));
  useAuthStore().applySessionUser({ ...user, id: 'second' });
  await flush();
  fill('#compose-title', '第二份草稿');
  await vi.advanceTimersByTimeAsync(550);
  finish({ status: 'published', post: { id: '12', content: '正文', createdAt: new Date().toISOString() } });
  await flush();
  expect(router.currentRoute.value.path).toBe('/compose');
  expect(usePrefsStore().readComposeDraft('second')?.title).toBe('第二份草稿');
});

const detail = { id: '12', title: '测试主题', content: '正文', createdAt: '2026-12-12T07:00:00Z' };

it('offers a single in-place retry after a transient post failure', async () => {
  let finish!: (result: Awaited<ReturnType<typeof api.getPost>>) => void;
  const load = vi.spyOn(api, 'getPost')
    .mockRejectedValueOnce(new ApiError('请求超时', { status: 408 }))
    .mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  vi.spyOn(api, 'getComments').mockResolvedValue({ items: [] });
  const router = await mount(PostDetail, '/post/12');
  expect(get('[role=alert]').textContent).toContain('请求超时');
  const retry = get<HTMLButtonElement>('[role=alert] button');
  expect(retry.textContent).toContain('重试');
  retry.click();
  retry.click();
  await flush();
  expect(load).toHaveBeenCalledTimes(2);
  expect(get('[role=status]').textContent).toContain('加载中');
  finish({ post: { ...detail } });
  await flush();
  expect(router.currentRoute.value.fullPath).toBe('/post/12');
  expect(get('article').textContent).toContain(detail.title);
  expect(get('[role=alert]')).toBeNull();
});

it('keeps the return action when a post is inaccessible', async () => {
  vi.spyOn(api, 'getPost').mockRejectedValue(new ApiError('无权查看', { status: 403 }));
  vi.spyOn(api, 'getComments').mockResolvedValue({ items: [] });
  await mount(PostDetail, '/post/12');
  expect(get('[role=alert] button').textContent).toBe('返回首页');
});

it.each(['评论', '回复'])('keeps an opted-in %s draft editable if anonymous posting closes', async kind => {
  const site = useSiteStore();
  site.config.allowAnonymous = true;
  const rootComment = { id: 'c1', postId: detail.id, content: '集合地点？', createdAt: detail.createdAt };
  vi.spyOn(api, 'getPost').mockResolvedValue({ post: { ...detail } });
  vi.spyOn(api, 'getComments').mockResolvedValue({ items: [rootComment] });
  const send = vi.spyOn(api, 'createComment').mockResolvedValue({ status: 'pending', comment: rootComment });
  await mount(PostDetail, '/post/12');
  const reply = kind === '回复';
  if (reply) {
    get('.comment-actions .post-action').click();
    await flush();
  }
  const draft = fill(reply ? 'textarea[data-reply]' : '[aria-label="评论内容"]', '操场门口');
  const form = draft.closest('form')!;
  const checkbox = form.querySelector<HTMLInputElement>('input[type=checkbox]')!;
  const submit = form.querySelector<HTMLButtonElement>('button[type=submit]')!;
  checkbox.click();
  await nextTick();
  site.config.allowAnonymous = false;
  await nextTick();
  expect(form.textContent).toContain('匿名' + kind + '已关闭');
  expect(submit.disabled).toBe(true);
  key(draft, 'Enter', { ctrlKey: true });
  expect(send).not.toHaveBeenCalled();
  expect(draft.value).toBe('操场门口');
  checkbox.click();
  await nextTick();
  expect(submit.disabled).toBe(false);
  submit.click();
  await flush();
  expect(send).toHaveBeenCalledExactlyOnceWith({
    postId: detail.id, content: '操场门口', isAnonymous: false, ...(reply ? { replyToId: rootComment.id } : {}),
  });
});

it('refreshes guest article state on first sign-in even when guest bootstrap finished late', async () => {
  const auth = useAuthStore();
  auth.applySessionUser(null);
  auth.initialized = false;
  const load = vi.spyOn(api, 'getPost').mockResolvedValueOnce({ post: { ...detail, bookmarked: false } })
    .mockResolvedValue({ post: { ...detail, bookmarked: true } });
  vi.spyOn(api, 'getComments').mockResolvedValue({ items: [] });
  await mount(PostDetail, '/post/12');
  auth.applySessionUser(null);
  await flush();
  expect(load).toHaveBeenCalledOnce();
  fill('[aria-label="评论内容"]', '登录后发送');
  auth.applySessionUser(user);
  await flush();
  expect(load).toHaveBeenCalledTimes(2);
  expect(document.body.textContent).toContain('已收藏');
  expect(get<HTMLTextAreaElement>('[aria-label="评论内容"]').value).toBe('登录后发送');
});

it('does not apply a delayed comment or its reward to another reader', async () => {
  vi.spyOn(api, 'getPost').mockImplementation(async () => ({ post: { ...detail } }));
  vi.spyOn(api, 'getComments').mockImplementation(async () => ({ items: [] }));
  let finish!: (value: Awaited<ReturnType<typeof api.createComment>>) => void;
  const send = vi.spyOn(api, 'createComment').mockReturnValue(new Promise(resolve => { finish = resolve; }));
  await mount(PostDetail, '/post/12');
  const field = '[aria-label="评论内容"]';
  const draft = fill(field, '上一位读者的留言');
  key(draft, 'Enter', { ctrlKey: true, repeat: true });
  key(draft, 'Enter', { ctrlKey: true, isComposing: true });
  expect(send).not.toHaveBeenCalled();
  key(draft, 'Enter', { ctrlKey: true });
  expect(send).toHaveBeenCalledOnce();
  useAuthStore().applySessionUser({ ...user, id: 'second' });
  await flush();
  expect(get<HTMLTextAreaElement>(field).value).toBe('');
  fill(field, '第二位读者的草稿');
  finish({ comment: { id: 'c1', postId: '12', content: '上一位读者的留言', createdAt: detail.createdAt },
    status: 'published', expAwarded: 5 });
  await flush();
  expect(get<HTMLTextAreaElement>(field).value).toBe('第二位读者的草稿');
  expect(get('#comments').textContent).not.toContain('上一位读者的留言');
  expect(useAuthStore().user?.exp).toBe(0);
  expect(useSiteStore().toasts).toHaveLength(0);
});

const peers = [
  { peerId: 'a', peerName: '山林', peerUsername: 'wood', lastMessage: '周日见' },
  { peerId: 'b', peerName: '河岸', lastMessage: '资料已经整理好' },
].map(peer => ({ ...peer, peerLevel: 1, peerNameColor: null, lastAt: '2026-12-10T13:00:00Z', unreadCount: 0 }));

it.each([0, 2])('keeps %i unread after opening a thread before the conversation list arrives', async remainingUnread => {
  let finish!: (res: Awaited<ReturnType<typeof api.listConversations>>) => void;
  vi.spyOn(api, 'listConversations').mockReturnValue(new Promise(resolve => { finish = resolve; }));
  vi.spyOn(useSiteStore(), 'refreshUnread').mockResolvedValue(undefined);
  vi.spyOn(api, 'getConversationMessages').mockResolvedValue({
    peer: { id: 'a', name: '山林', level: 1, nameColor: null },
    items: [{ id: 'm1', senderId: 'a', recipientId: user.id, isRead: true, content: '周日见', createdAt: peers[0].lastAt }],
    hasMore: remainingUnread > 0, remainingUnread,
  });
  await mount(Messages, '/messages?peer=a');
  finish({ items: peers.map(peer => ({ ...peer, unreadCount: 3 })) });
  await flush();
  const rows = document.querySelectorAll('.conversation');
  expect(rows[0].querySelector('[aria-label$="条未读"]')?.textContent?.trim() ?? '0').toBe(String(remainingUnread));
  expect(rows[1].querySelector('[aria-label$="条未读"]')?.textContent?.trim()).toBe('3');
});

it('filters conversations by name, available username and preview without refetching', async () => {
  const list = vi.spyOn(api, 'listConversations').mockResolvedValue({ items: peers });
  await mount(Messages, '/messages');
  const selector = '[aria-label="筛选会话"]';
  for (const [q, name] of [['山林', '山林'], [' @WOOD ', '山林'], ['整理好', '河岸']] as const) {
    fill(selector, q);
    await flush();
    expect(document.querySelectorAll('.conversation')).toHaveLength(1);
    expect(get('.conversation').textContent).toContain(name);
  }
  key(fill(selector, '纸飞机'), 'Escape', { isComposing: true });
  await flush();
  expect(get('[role=status]').textContent).toContain('未找到会话');
  key(get(selector), 'Escape');
  await flush();
  expect(document.querySelectorAll('.conversation')).toHaveLength(2);
  expect(list).toHaveBeenCalledOnce();
  const opener = get<HTMLButtonElement>('aside [aria-expanded]');
  opener.click();
  await flush();
  const recipient = get('[aria-label="对方用户名或昵称"]');
  expect(document.activeElement).toBe(recipient);
  key(recipient, 'Escape', { isComposing: true });
  await flush();
  expect(opener.getAttribute('aria-expanded')).toBe('true');
  key(recipient, 'Escape');
  await flush();
  expect(document.activeElement).toBe(opener);
});

function trend(overview: AdminOverviewData) {
  app = createApp(() => h(PostingTrend, { overview, loading: false }));
  app.component('t-card', { template: '<div><slot name="actions" /><slot /></div>' });
  app.mount(root());
}
const dailyTrend = Array.from({ length: 30 }, (_, i) => ({
  date: '2026-11-' + String(i + 1).padStart(2, '0'), count: i + 1,
}));

it('exposes period controls when data arrives after the card has detected its slots', async () => {
  const overview = ref<AdminOverviewData | null>(null);
  app = createApp(() => h(PostingTrend, { overview: overview.value, loading: !overview.value }));
  app.component('t-card', defineComponent({
    setup(_, { slots }) {
      // TCard decides once on mount whether to render its actions container.
      const hasActions = Boolean(slots.actions);
      return () => h('div', [hasActions ? slots.actions?.() : null, slots.default?.()]);
    },
  }));
  app.mount(root());
  expect(document.querySelector('.periods')).toBeNull();
  overview.value = { dailyTrend };
  await nextTick();
  expect(document.querySelectorAll('.periods button')).toHaveLength(2);
  get<HTMLButtonElement>('.periods button:last-child').click();
  await nextTick();
  expect(document.querySelectorAll('ol li')).toHaveLength(30);
});

it('switches daily intervals, sums actual counts and announces exact selected values', async () => {
  trend({ dailyTrend });
  const slider = get<HTMLInputElement>('[aria-label="每日发帖量"]');
  expect(slider.max).toBe('6');
  expect(get('.trend-stats strong').textContent).toBe('189');
  get<HTMLButtonElement>('.periods button:last-child').click();
  await nextTick();
  expect(slider.max).toBe('29');
  expect(get('.trend-stats strong').textContent).toBe('465');
  expect(document.querySelectorAll('ol li')).toHaveLength(30);
  fill('input[type=range]', '0');
  await nextTick();
  expect(slider.getAttribute('aria-valuetext')).toBe('2026-11-01，1 帖');
  get<HTMLButtonElement>('.periods button:first-child').click();
  await nextTick();
  expect(slider.getAttribute('aria-valuetext')).toBe('2026-11-30，30 帖');
});

it('supports a seven-day legacy server and preserves unknown extension actions', () => {
  trend({ trend: dailyTrend.slice(-7) });
  expect(document.querySelector('.periods')).toBeNull();
  expect(document.querySelectorAll('ol li')).toHaveLength(7);
  expect(auditActionLabel('pin_post')).toBe('置顶帖子');
  expect(auditActionLabel('custom_extension_action')).toBe('custom_extension_action');
});
