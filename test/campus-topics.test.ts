// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createApp, nextTick, type App } from 'vue';
import { createMemoryHistory, createRouter, RouterView } from 'vue-router';
import { createPinia, setActivePinia } from 'pinia';
import { api, type PostItem } from '@web/api/client';
import { confirmState, resolveConfirm } from '@web/composables/useConfirm';
import { useAuthStore } from '@web/stores/auth';
import { usePrefsStore } from '@web/stores/prefs';
import { useSiteStore } from '@web/stores/site';
import { campusBoard, campusQuestions, campusTopic, questionOfDay } from '@web/utils/campus-topics';
import Feed from '@web/views/feed/FeedView.vue';
import Compose from '@web/views/compose/ComposeView.vue';
import AppRoot from '@web/App.vue';

vi.mock('@web/layouts/AppShell.vue', () => ({ default: { template: '<slot />' } }));

const reader = { id: 'reader', name: '读者', permissions: '31', role: 'user' as const, exp: 0, level: 1 };
const midnight = Date.parse('2026-09-02T00:00:00+08:00');
let app: App | undefined;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(midnight);
  setActivePinia(createPinia());
  useAuthStore().applySessionUser(reader);
  const site = useSiteStore();
  site.bootstrapped = true;
  site.config.campusTopicsEnabled = true;
  site.config.allowAnonymous = true;
  site.config.plugins.recommend = true;
  site.config.plugins.polls = false;
  site.blocks = [
    { id: 'secret', slug: 'secret', name: '失物招领', isPrivate: true },
    { id: 'closed', slug: 'closed', name: '失物招领', canPost: false },
    { id: 'anon', slug: 'anon', name: '树洞', isAnonymous: true },
    { id: 'general', slug: 'general', name: '讨论' },
    { id: 'lost', slug: 'lost', name: '失物招领' },
  ];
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

async function mount(path: string, withRoot = false) {
  const router = createRouter({ history: createMemoryHistory(), routes: [
    { path: '/', name: 'feed', component: Feed },
    { path: '/compose', name: 'compose', component: Compose },
    { path: '/:rest(.*)*', component: { render: () => null } },
  ] });
  await router.push(path);
  app = createApp(withRoot ? AppRoot : RouterView);
  app.use(router).mount(document.body.appendChild(document.createElement('div')));
  await vi.advanceTimersByTimeAsync(100);
  return router;
}

function typeInto(selector: string, value: string) {
  const field = document.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector)!;
  field.value = value;
  field.dispatchEvent(new Event('input', { bubbles: true }));
  return field;
}

it('changes the question at Shanghai midnight and cycles through every question once', () => {
  const before = questionOfDay(midnight - 1);
  expect(questionOfDay(midnight)).not.toEqual(before);
  expect(questionOfDay(midnight - 1, 1)).toEqual(questionOfDay(midnight));
  const cycle = campusQuestions.map((_, offset) => questionOfDay(midnight, offset).id);
  expect(new Set(cycle).size).toBe(campusQuestions.length);
  expect(questionOfDay(midnight, cycle.length).id).toBe(cycle[0]);
});

it('resets a shuffled question at Shanghai midnight while the homepage stays visible', async () => {
  vi.setSystemTime(midnight - 1_000);
  vi.spyOn(api, 'listPosts').mockResolvedValue({ items: [] });
  await mount('/');
  const shuffle = document.querySelector<HTMLButtonElement>('.shuffle')!;
  shuffle.click();
  shuffle.click();
  await nextTick();
  expect(document.querySelector('.question')?.textContent).toContain(questionOfDay(midnight - 1, 2).title);
  await vi.advanceTimersByTimeAsync(900);
  expect(document.querySelector('.question')?.textContent).toContain(questionOfDay(midnight).title);
});

it('accepts only enabled templates and selects writable public boards', () => {
  const boards = useSiteStore().blocks;
  expect(campusTopic(['story'], true, true, true)).toBeUndefined();
  expect(campusTopic('story', false, true, true)).toBeUndefined();
  expect(campusTopic('poll', true, true, false)).toBeUndefined();
  expect(campusTopic('poll', true, true, true)?.options?.length).toBeGreaterThan(1);
  expect(campusTopic('anonymous', true, false, true)).toBeUndefined();
  expect(campusBoard(boards, campusTopic('anonymous', true, true, false)!)?.id).toBe('anon');
  const lost = campusTopic('lost', true, true, false)!;
  expect(campusBoard(boards, lost)?.id).toBe('lost');
  expect(campusBoard(boards.slice(0, 4), lost)?.id).toBe('general');
  expect(campusBoard(boards.slice(0, 3), lost)).toBeUndefined();
});

it('requests latest on the homepage and reuses only a published public discussion', async () => {
  const post: PostItem = {
    id: 'public', title: questionOfDay(midnight).title, content: '午休', createdAt: new Date().toISOString(),
    blockId: 'general', status: 'published', visibility: 'public',
  };
  const list = vi.spyOn(api, 'listPosts').mockResolvedValue({ items: [
    { ...post, id: 'hidden', blockId: 'secret' },
    { ...post, id: 'unknown', blockId: 'unlisted' },
    { ...post, id: 'not-public', publiclyVisible: false },
    { ...post, id: 'pending', status: 'pending' },
    { ...post, id: 'restricted', visibility: 'selected' },
    post,
  ] });
  await mount('/');
  expect(list).toHaveBeenCalledWith(expect.objectContaining({ sort: 'latest' }));
  expect(document.querySelector('a.question')?.getAttribute('href')).toBe('/post/public');
  document.querySelector<HTMLButtonElement>('.shuffle')!.click();
  await nextTick();
  expect(document.querySelector('button.question')?.textContent).toContain(questionOfDay(midnight, 1).title);
  expect(document.querySelector('.starters')?.textContent).not.toContain('发起投票');
  useSiteStore().config.allowAnonymous = false;
  await nextTick();
  expect(document.querySelector('.starters')?.textContent).not.toContain('匿名投稿');
});

it('collapses quick templates on Escape and opens a template after expanding again', async () => {
  vi.spyOn(api, 'listPosts').mockResolvedValue({ items: [] });
  const router = await mount('/');
  const toggle = document.querySelector<HTMLButtonElement>('.starter-toggle')!;
  const starters = document.getElementById(toggle.getAttribute('aria-controls')!)!;
  expect(toggle.ariaExpanded).toBe('false');
  expect(getComputedStyle(starters).display).toBe('none');
  toggle.click();
  await nextTick();
  expect(toggle.ariaExpanded).toBe('true');
  expect(getComputedStyle(starters).display).not.toBe('none');
  const lost = Array.from(starters.querySelectorAll('button')).find(b => b.textContent?.trim() === '失物招领')!;
  lost.focus();
  lost.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await nextTick();
  expect(toggle.ariaExpanded).toBe('false');
  expect(getComputedStyle(starters).display).toBe('none');
  expect(document.activeElement).toBe(toggle);
  toggle.click();
  await nextTick();
  lost.click();
  await vi.advanceTimersByTimeAsync(100);
  expect(router.currentRoute.value.fullPath).toBe('/compose?topic=lost');
  expect(document.querySelector<HTMLSelectElement>('#compose-block')?.value).toBe('lost');
});

it('resumes a guest answer after login and keeps the question text out of the URL', async () => {
  const auth = useAuthStore();
  auth.applySessionUser(null);
  vi.spyOn(api, 'listPosts').mockResolvedValue({ items: [] });
  const router = await mount('/');
  document.querySelector<HTMLButtonElement>('button.question')!.click();
  await nextTick();
  expect(auth.authModalOpen).toBe(true);
  auth.applySessionUser(reader);
  auth.closeAuthModal();
  await vi.advanceTimersByTimeAsync(100);
  const question = questionOfDay(midnight);
  expect(router.currentRoute.value.fullPath).toBe(`/compose?topic=${question.id}`);
  expect(document.querySelector<HTMLInputElement>('#compose-title')?.value).toBe(question.title);
  expect(usePrefsStore().readComposeDraft(reader.id)).toBeNull();
});

it('keeps a separate unfinished draft intact through template edits and unmount', async () => {
  const prefs = usePrefsStore();
  prefs.saveComposeDraft(reader.id, {
    blockId: 'general', title: '原稿', content: '未完成', visibility: 'public',
    isAnonymous: false, allowedUserIdsText: '', pollEnabled: false, pollOptions: ['', ''],
  });
  const original = prefs.readComposeDraft(reader.id);
  await mount('/compose?topic=lost');
  expect(document.querySelector<HTMLSelectElement>('#compose-block')?.value).toBe('lost');
  expect(document.querySelector<HTMLTextAreaElement>('#compose-body')?.value).toBe('');
  typeInto('#compose-body', '操场捡到一串钥匙');
  await vi.advanceTimersByTimeAsync(800);
  app!.unmount();
  app = undefined;
  expect(prefs.readComposeDraft(reader.id)).toEqual(original);
});

it('restores edits after reloading the same public template and keeps autosave active', async () => {
  await mount('/compose?topic=lost&postKind=article');
  typeInto('#compose-title', '捡到钥匙');
  typeInto('#compose-body', '操场东侧');
  await vi.advanceTimersByTimeAsync(600);
  app!.unmount();
  document.body.replaceChildren();
  await mount('/compose?topic=lost');
  expect(document.querySelector<HTMLInputElement>('#compose-title')?.value).toBe('捡到钥匙');
  expect(document.querySelector<HTMLTextAreaElement>('#compose-body')?.value).toBe('操场东侧');
  typeInto('#compose-body', '操场东侧看台');
  await vi.advanceTimersByTimeAsync(600);
  expect(usePrefsStore().readComposeDraft(reader.id)?.content).toBe('操场东侧看台');
});

it('switches templates on the same route and guards unsaved anonymous text', async () => {
  const prefs = usePrefsStore();
  vi.spyOn(prefs, 'initThemeListener').mockImplementation(() => {});
  prefs.setReduceMotion(true);
  const router = await mount('/compose?topic=lost', true);
  await router.push('/compose?topic=anonymous');
  await vi.advanceTimersByTimeAsync(100);
  expect(document.querySelector<HTMLInputElement>('.compose-choice input[type=checkbox]')?.checked).toBe(true);
  typeInto('#compose-body', '匿名内容');
  const leave = router.push('/compose?topic=lost');
  await vi.advanceTimersByTimeAsync(100);
  expect(confirmState.open).toBe(true);
  resolveConfirm(false);
  await leave;
  expect(router.currentRoute.value.query.topic).toBe('anonymous');
  expect(document.querySelector<HTMLTextAreaElement>('#compose-body')?.value).toBe('匿名内容');
  expect(prefs.readComposeDraft(reader.id)).toBeNull();
});

it('does not open a signed editor or overwrite an existing draft from a disabled anonymous link', async () => {
  const prefs = usePrefsStore();
  prefs.saveComposeDraft(reader.id, {
    blockId: 'general', title: '原稿', content: '未完成', visibility: 'public',
    isAnonymous: false, allowedUserIdsText: '', pollEnabled: false, pollOptions: ['', ''],
  });
  useSiteStore().config.allowAnonymous = false;
  await mount('/compose?topic=anonymous');
  expect(document.body.textContent).toContain('匿名投稿未开启');
  expect(document.querySelector('#compose-body')).toBeNull();
  expect(prefs.readComposeDraft(reader.id)?.title).toBe('原稿');
});

it('never saves anonymous text locally or submits it under a name when anonymity is switched off', async () => {
  const create = vi.spyOn(api, 'createPost');
  await mount('/compose?topic=anonymous');
  expect(document.querySelector<HTMLSelectElement>('#compose-block')?.value).toBe('anon');
  expect(document.querySelector('#compose-title')).toBeNull();
  const body = typeInto('#compose-body', '匿名内容');
  await vi.advanceTimersByTimeAsync(800);
  expect(usePrefsStore().readComposeDraft(reader.id)).toBeNull();
  useSiteStore().config.allowAnonymous = false;
  await nextTick();
  body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true }));
  await vi.advanceTimersByTimeAsync(100);
  expect(create).not.toHaveBeenCalled();
  expect(document.body.textContent).toContain('匿名发布已关闭');
  expect(body.value).toBe('匿名内容');
});

it('keeps the anonymous template anonymous when the user clears the draft and starts over', async () => {
  await mount('/compose?topic=anonymous');
  typeInto('#compose-body', '第一稿');
  await nextTick();
  Array.from(document.querySelectorAll('button')).find(b => b.textContent?.trim() === '清空草稿')!.click();
  resolveConfirm(true);
  await vi.advanceTimersByTimeAsync(100);
  expect(document.querySelector<HTMLTextAreaElement>('#compose-body')?.value).toBe('');
  expect(document.querySelector<HTMLSelectElement>('#compose-block')?.value).toBe('anon');
  expect(document.querySelector<HTMLInputElement>('.compose-choice input[type=checkbox]')?.checked).toBe(true);
  typeInto('#compose-body', '第二稿');
  await vi.advanceTimersByTimeAsync(600);
  expect(usePrefsStore().readComposeDraft(reader.id)).toBeNull();
});
