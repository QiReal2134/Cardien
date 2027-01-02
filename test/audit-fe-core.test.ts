// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, effectScope, h, nextTick, type App, type Component } from 'vue';
import { createMemoryHistory, createRouter, RouterView } from 'vue-router';
import { createPinia, setActivePinia } from 'pinia';
import { api, ApiError, type PostItem } from '@web/api/client';
import { useAuthStore } from '@web/stores/auth';
import { useSiteStore } from '@web/stores/site';
import { confirmState, resolveConfirm } from '@web/composables/useConfirm';
import { sanitizeInternalPath, sanitizeUrl } from '@web/utils/text';
import { extractMarkdownToc, renderSafeMarkdown } from '@web/utils/markdown';
import { installPageMetadata, setCustomPageMetadata } from '@web/utils/seo';
import AppShell from '@web/layouts/AppShell.vue';
import AuthModal from '@web/components/AuthModal.vue';
import MarkdownBody from '@web/components/MarkdownBody.vue';
import MeView from '@web/views/me/MeView.vue';
import PostDetailView from '@web/views/post/PostDetailView.vue';
import MessagesView from '@web/views/messages/MessagesView.vue';
import CustomPageView from '@web/views/blog/CustomPageView.vue';
import TagsView from '@web/views/blog/TagsView.vue';

vi.mock('@web/router', () => ({ prefetchRouteByName: vi.fn() }));

let activeApp: App | undefined;
const baseUser = {
  id: 'u_alice',
  name: 'Alice',
  username: 'alice',
  role: 'user' as const,
  permissions: '31',
  exp: 10,
  level: 1,
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flush() {
  await nextTick();
  await vi.advanceTimersByTimeAsync(100);
  await nextTick();
}

function findButton(label: string): HTMLButtonElement | undefined {
  return [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === label);
}

function setInput(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  el.value = value;
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

function stubMatchMedia(desktop = true) {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: desktop && query.startsWith('(min-width:'),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
}

async function mountWithRouter(
  view: Component,
  initialPath: string,
  extraRoutes: Array<{ path: string; name?: string; component: Component; meta?: Record<string, unknown> }> = [],
) {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      ...extraRoutes,
      { path: '/post/:id', name: 'post-detail', component: view === PostDetailView ? PostDetailView : { render: () => null } },
      { path: '/:any(.*)*', component: view },
    ],
  });
  await router.push(initialPath);
  const host = document.body.appendChild(document.createElement('div'));
  activeApp = createApp(RouterView);
  activeApp.use(router).mount(host);
  await flush();
  return { router, host };
}

beforeEach(() => {
  vi.useFakeTimers();
  setActivePinia(createPinia());
  stubMatchMedia(true);
  const site = useSiteStore();
  site.bootstrapped = true;
  site.config.siteName = 'Cardien测试';
  site.config.loginWall = 'none';
  site.config.plugins.chat = false;
  site.config.plugins.checkin = false;
  site.config.plugins.game = false;
  site.config.plugins.toys = false;
});

afterEach(() => {
  resolveConfirm(false);
  activeApp?.unmount();
  activeApp = undefined;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  document.body.replaceChildren();
  document.head.replaceChildren();
  document.title = '';
  localStorage.clear();
});

describe('FC-1 + FEA-4: sanitizeUrl local storage media whitelist & API bypass blocks', () => {
  it('allows exact normalized read-only local-public and local-private media URLs for images', () => {
    const pub = '/api/upload/local-public/approved/public/2026/05/abc_1-2.webp';
    const priv = '/api/upload/local-private/eyJvcCI6ImdldCJ9.AbC_123-xyz';
    expect(sanitizeUrl(pub, true)).toBe(pub);
    expect(sanitizeUrl(priv, true)).toBe(priv);

    const html = renderSafeMarkdown(`![pub](${pub})\n![priv](${priv})`);
    expect(html).toContain(`src="${pub}"`);
    expect(html).toContain(`src="${priv}"`);
    expect(html).toContain('referrerpolicy="no-referrer"');
  });

  it('keeps blocking /api/*, traversal, percent-encoding, double slashes, query/hash, and write endpoints', () => {
    const blocked = [
      '/api',
      '/api/auth/logout',
      '/./api/auth/logout',
      '/%61pi/auth/logout',
      '/./api/upload/local-public/approved/public/a.png',
      '/%61pi/upload/local-public/approved/public/a.png',
      '/API/upload/local-public/approved/public/a.png',
      '/api/upload/local-public/approved/public/../../auth/logout',
      '/api/upload/local-public/approved/public/a/../b.png',
      '/api/upload/local-public/approved/public/..%2fauth/logout',
      '/api/upload/local-public/approved/public/a//b.png',
      '/api/upload/local-public/approved/public/a.png?x=1',
      '/api/upload/local-public/approved/public/a.png#frag',
      '/api/upload/local-public/approved/public/',
      '/api/upload/local-public/quarantine/a.png',
      '/api/upload/local-put/eyJvcCI6InB1dCJ9.sig',
      '/api/upload/local-private/a/b',
      '/api/upload/local-private/..',
      '/api/upload/local-private/tok.sig?foo=1',
      '/api/upload/local-private/tok.sig#hash',
    ];
    for (const url of blocked) {
      expect(sanitizeUrl(url, true), `expected blocked: ${url}`).toBe('');
    }
    expect(sanitizeInternalPath('/api/upload/local-public/approved/public/a.png')).toBe('/messages');
  });
});

describe('FC-2: MeView postCoverUrl filters non-images, sanitizes URLs, and sets no-referrer', () => {
  it('skips video/file attachments and unsafe URLs, rendering only safe image thumbnails with referrerpolicy', async () => {
    useAuthStore().applySessionUser(baseUser);
    vi.spyOn(api, 'getUserProfile').mockResolvedValue({ user: baseUser, stats: { posts: 2, likes: 0 } });
    vi.spyOn(api, 'listPosts').mockResolvedValue({
      items: [
        {
          id: 'p1',
          title: '混合附件帖',
          content: '正文',
          createdAt: '2026-09-01T00:00:00Z',
          media: [
            { id: 'm1', mediaKind: 'video', mimeType: 'video/mp4', url: 'https://cdn.example/huge.mp4' },
            { id: 'm2', mediaKind: 'image', mimeType: 'image/png', url: '/api/auth/logout' },
            {
              id: 'm3',
              mediaKind: 'image',
              mimeType: 'image/webp',
              url: '/api/upload/local-public/approved/public/2026/ok.webp',
            },
          ],
        },
        {
          id: 'p2',
          title: '纯文件帖',
          content: '只有 PDF',
          createdAt: '2026-09-01T00:00:00Z',
          media: [{ id: 'm4', mimeType: 'application/pdf', url: 'https://cdn.example/huge.pdf' }],
        },
      ],
      hasMore: false,
      nextOffset: null,
    });

    await mountWithRouter(MeView, '/me');
    const articles = [...document.querySelectorAll('article[data-article]')];
    expect(articles).toHaveLength(2);
    const img1 = articles[0]!.querySelector('img');
    expect(img1).not.toBeNull();
    expect(img1?.getAttribute('src')).toBe('/api/upload/local-public/approved/public/2026/ok.webp');
    expect(img1?.getAttribute('referrerpolicy')).toBe('no-referrer');
    expect(articles[1]!.querySelector('img')).toBeNull();
  });
});

describe('FC-3 (FE): PostDetailView loadMoreReplies enforces soft wall and LOGIN_WALL_REQUIRED modal', () => {
  it('opens AuthModal on soft login wall without fetching more replies', async () => {
    const auth = useAuthStore();
    auth.applySessionUser(null);
    const site = useSiteStore();
    site.config.loginWall = 'soft';

    vi.spyOn(api, 'getPost').mockResolvedValue({
      post: { id: '101', title: '公开帖', content: '正文', createdAt: '2026-09-01T00:00:00Z' },
    });
    const getComments = vi.spyOn(api, 'getComments').mockResolvedValue({
      items: [
        {
          id: 'c1',
          postId: '101',
          content: '主评论',
          createdAt: '2026-09-01T00:00:00Z',
          replies: [],
          nextReplyOffset: 10,
        },
      ],
    });

    await mountWithRouter(PostDetailView, '/post/101');
    expect(getComments).toHaveBeenCalledTimes(1);
    findButton('加载更多回复')!.click();
    await flush();
    expect(getComments).toHaveBeenCalledTimes(1);
    expect(auth.authModalOpen).toBe(true);
  });

  it('opens AuthModal when loadMoreReplies catches LOGIN_WALL_REQUIRED', async () => {
    const auth = useAuthStore();
    auth.applySessionUser(null);
    const site = useSiteStore();
    site.config.loginWall = 'none';

    vi.spyOn(api, 'getPost').mockResolvedValue({
      post: { id: '102', title: '帖子', content: '正文', createdAt: '2026-09-01T00:00:00Z' },
    });
    vi.spyOn(api, 'getComments')
      .mockResolvedValueOnce({
        items: [
          {
            id: 'c1',
            postId: '102',
            content: '主评论',
            createdAt: '2026-09-01T00:00:00Z',
            replies: [],
            nextReplyOffset: 10,
          },
        ],
      })
      .mockRejectedValueOnce(new ApiError('请先登录', { status: 401, code: 'LOGIN_WALL_REQUIRED' }));

    await mountWithRouter(PostDetailView, '/post/102');
    findButton('加载更多回复')!.click();
    await flush();
    expect(auth.authModalOpen).toBe(true);
    expect(site.toasts).toHaveLength(0);
  });
});

it('keeps existing comment markup and renders a replaced reply on pagination', async () => {
  const root = { postId: '103', id: 'c1', content: '**root**', createdAt: '2026-09-01T00:00:00Z' };
  const reply = { ...root, id: 'r1', content: '_original_' };
  vi.spyOn(api, 'getPost').mockResolvedValue({ post: { ...root, id: root.postId } });
  vi.spyOn(api, 'getComments')
    .mockResolvedValueOnce({ items: [{ ...root, replies: [reply], nextReplyOffset: 1 }] })
    .mockResolvedValueOnce({ items: [{ ...root, replies: [{ ...reply, content: '_revised_' }] }] });
  await mountWithRouter(PostDetailView, '/post/103');
  expect(document.querySelector('#comments em')?.textContent).toBe('original');
  findButton('加载更多回复')!.click();
  await flush();
  expect(document.querySelector('#comments strong')?.textContent).toBe('root');
  expect(document.querySelector('#comments em')?.textContent).toBe('revised');
});

describe('FC-4: site.loadBootstrap does not mark bootstrapped=true on 408/429', () => {
  it('keeps bootstrapped=false on 408 TIMEOUT and 429 RATE_LIMITED', async () => {
    const site = useSiteStore();
    site.bootstrapped = false;

    vi.spyOn(api, 'bootstrap').mockRejectedValueOnce(
      new ApiError('请求超时', { status: 408, code: 'TIMEOUT' }),
    );
    await site.loadBootstrap({ force: true });
    expect(site.bootstrapped).toBe(false);

    vi.spyOn(api, 'bootstrap').mockRejectedValueOnce(
      new ApiError('请求过于频繁', { status: 429, code: 'RATE_LIMITED' }),
    );
    await site.loadBootstrap({ force: true });
    expect(site.bootstrapped).toBe(false);

    vi.spyOn(api, 'bootstrap').mockRejectedValueOnce(
      new ApiError('参数无效', { status: 400, code: 'BAD_REQUEST' }),
    );
    await site.loadBootstrap({ force: true });
    expect(site.bootstrapped).toBe(true);
  });
});

describe('FC-5 & FC-8: AuthModal email registration copy/toast and credential clearing on close', () => {
  it('uses email login copy and shows created.username toast in email registration mode', async () => {
    const auth = useAuthStore();
    const site = useSiteStore();
    site.config.registrationMode = 'email';
    vi.spyOn(api, 'listOAuthProviders').mockResolvedValue({ providers: [] });
    vi.spyOn(site, 'loadBootstrap').mockResolvedValue(undefined);
    vi.spyOn(auth, 'register').mockResolvedValue({
      ...baseUser,
      name: 'Alice Zhang',
      username: 'alice_zhang_1',
    });

    auth.openAuthModal('login');
    const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/:any(.*)*', component: { render: () => null } }] });
    await router.push('/');
    activeApp = createApp(AuthModal);
    activeApp.use(router).mount(document.body.appendChild(document.createElement('div')));
    await flush();

    const accountLabel = document.querySelector('label[for="auth-account"]');
    const accountInput = document.querySelector<HTMLInputElement>('#auth-account')!;
    expect(accountLabel?.textContent?.trim()).toBe('邮箱或用户名');
    expect(accountInput.placeholder).toBe('邮箱或用户名');
    expect(accountInput.maxLength).toBe(255);

    auth.authModalTab = 'register';
    await flush();
    setInput(document.querySelector('#auth-nickname')!, 'Alice Zhang');
    setInput(document.querySelector('#auth-email')!, 'alice@example.edu');
    setInput(document.querySelector('#auth-email-code')!, '123456');
    setInput(document.querySelector('#auth-password')!, 'SecretPass123');
    document.querySelector<HTMLInputElement>('#auth-agree')!.click();
    await flush();
    document.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
    await flush();

    expect(site.toasts.some((t) => t.message.includes('alice_zhang_1'))).toBe(true);
  });

  it('clears typed password, showPassword toggle, and credentials when closed without submitting', async () => {
    const auth = useAuthStore();
    vi.spyOn(api, 'listOAuthProviders').mockResolvedValue({ providers: [] });

    auth.openAuthModal('login');
    const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/:any(.*)*', component: { render: () => null } }] });
    await router.push('/');
    activeApp = createApp(AuthModal);
    activeApp.use(router).mount(document.body.appendChild(document.createElement('div')));
    await flush();

    const accountInput = document.querySelector<HTMLInputElement>('#auth-account')!;
    const pwdInput = document.querySelector<HTMLInputElement>('#auth-password')!;
    setInput(accountInput, 'alice');
    setInput(pwdInput, 'TopSecret123');
    document.querySelector<HTMLButtonElement>('button[aria-label="显示密码"]')!.click();
    await flush();
    expect(pwdInput.type).toBe('text');

    auth.closeAuthModal();
    await flush();

    auth.openAuthModal('login');
    await flush();
    expect(document.querySelector<HTMLInputElement>('#auth-account')!.value).toBe('');
    const reopenedPwd = document.querySelector<HTMLInputElement>('#auth-password')!;
    expect(reopenedPwd.value).toBe('');
    expect(reopenedPwd.type).toBe('password');
  });
});

describe('FC-7: PostDetailView renders newly submitted reply even if reply box closes mid-flight', () => {
  it('updates v-memo comment block by replacing root.replies reference', async () => {
    useAuthStore().applySessionUser(baseUser);
    vi.spyOn(api, 'getPost').mockResolvedValue({
      post: { id: '200', title: '讨论帖', content: '正文', createdAt: '2026-09-01T00:00:00Z', commentCount: 1 },
    });
    vi.spyOn(api, 'getComments').mockResolvedValue({
      items: [
        { id: 'c_root', postId: '200', content: '主评论', createdAt: '2026-09-01T00:00:00Z', replies: [] },
      ],
    });
    const pendingReply = deferred<Awaited<ReturnType<typeof api.createComment>>>();
    vi.spyOn(api, 'createComment').mockReturnValue(pendingReply.promise);

    await mountWithRouter(PostDetailView, '/post/200');
    findButton('回复')!.click();
    await flush();
    const replyBox = document.querySelector<HTMLTextAreaElement>('textarea[data-reply]')!;
    setInput(replyBox, '中途收起后仍应显示');
    await flush();
    replyBox.closest('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
    await nextTick();

    // Close reply composer while POST /api/post/comments is still in flight
    findButton('取消')!.click();
    await flush();
    expect(document.querySelector('textarea[data-reply]')).toBeNull();

    pendingReply.resolve({
      status: 'published',
      comment: {
        id: 'c_reply_1',
        postId: '200',
        replyToId: 'c_root',
        content: '中途收起后仍应显示',
        authorName: 'Alice',
        createdAt: '2026-09-01T00:01:00Z',
      },
    });
    await flush();
    expect(document.querySelector('#comments')?.textContent).toContain('中途收起后仍应显示');
  });
});

describe('FC-9 & VFE-2: MeView account-switch cleanup, owner guards, and OAuth unbind confirmation', () => {
  it('clears OAuth/email state on account switch, drops stale bindEmail, and confirms OAuth unbind', async () => {
    const auth = useAuthStore();
    auth.applySessionUser(baseUser);
    vi.spyOn(api, 'getUserProfile').mockResolvedValue({ user: baseUser, stats: { posts: 0, likes: 0 } });
    vi.spyOn(api, 'listPosts').mockResolvedValue({ items: [], hasMore: false, nextOffset: null });
    vi.spyOn(api, 'listOAuthProviders').mockResolvedValue({ providers: [{ id: 'github', label: 'GitHub' }] });
    vi.spyOn(api, 'listOAuthAccounts').mockResolvedValue({
      accounts: [{ id: 'oa_1', provider: 'github', providerUsername: 'alice-gh', createdAt: '2026-09-01T00:00:00Z' }],
    });

    const pendingUnbind = deferred<{ unbound: boolean }>();
    const unbindSpy = vi.spyOn(api, 'unbindOAuthAccount').mockReturnValue(pendingUnbind.promise);
    const pendingBind = deferred<{ email: string; emailVerified: boolean }>();
    vi.spyOn(api, 'bindEmail').mockReturnValue(pendingBind.promise);

    await mountWithRouter(MeView, '/me');
    findButton('设置')!.click();
    await flush();
    expect(document.body.textContent).toContain('alice-gh');

    // VFE-2: unbind requires danger confirmation and disables button while pending
    const unbindBtn = findButton('解绑')!;
    unbindBtn.click();
    await flush();
    expect(confirmState.open).toBe(true);
    expect(confirmState.danger).toBe(true);
    expect(unbindSpy).not.toHaveBeenCalled();

    // Cancel first
    resolveConfirm(false);
    await flush();
    expect(unbindSpy).not.toHaveBeenCalled();

    // Confirm and verify double-submit lock
    unbindBtn.click();
    await flush();
    resolveConfirm(true);
    await flush();
    expect(unbindSpy).toHaveBeenCalledTimes(1);
    expect(unbindBtn.disabled).toBe(true);
    pendingUnbind.resolve({ unbound: true });
    await flush();
    expect(document.body.textContent).not.toContain('alice-gh');

    // Start email bind as User A, then switch to User B before it resolves
    setInput(document.querySelector<HTMLInputElement>('[aria-label="绑定邮箱"]')!, 'alice@example.edu');
    setInput(document.querySelector<HTMLInputElement>('[aria-label="邮箱验证码"]')!, '654321');
    findButton('绑定')!.click();
    await nextTick();

    auth.applySessionUser({ ...baseUser, id: 'u_bob', name: 'Bob', username: 'bob', email: null });
    await flush();
    pendingBind.resolve({ email: 'alice@example.edu', emailVerified: true });
    await flush();

    // User B must not inherit User A's email or inputs
    expect(auth.user?.email).toBeNull();
    findButton('设置')!.click();
    await flush();
    expect(document.querySelector<HTMLInputElement>('[aria-label="绑定邮箱"]')!.value).toBe('');
    expect(document.querySelector<HTMLInputElement>('[aria-label="邮箱验证码"]')!.value).toBe('');
  });
});

describe('FC-10: AppShell navCustomPages and CommunityLayout sidebarWidgets track login wall', () => {
  it('fetches pages & widgets after SPA login behind hard wall and clears them on logout', async () => {
    const auth = useAuthStore();
    const site = useSiteStore();
    auth.applySessionUser(null);
    site.config.loginWall = 'hard';
    site.wallBlocked = true;

    const listPages = vi.spyOn(api, 'listPages').mockResolvedValue({
      pages: [{ id: 'pg1', slug: 'about', title: '关于本站', content: 'hi', showInNav: true }],
    });
    const listWidgets = vi.spyOn(api, 'listWidgets').mockResolvedValue({
      widgets: [{ id: 'w1', name: '公告', slot: 'sidebar', title: '侧栏公告', content: '欢迎' }],
    });

    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/', name: 'feed', component: { render: () => h('div', 'home') } },
        { path: '/:rest(.*)*', component: { render: () => h('div') } },
      ],
    });
    await router.push('/');
    activeApp = createApp({ render: () => h(AppShell, null, { default: () => h(RouterView) }) });
    activeApp.use(router).mount(document.body.appendChild(document.createElement('div')));
    await flush();

    expect(listPages).not.toHaveBeenCalled();
    expect(listWidgets).not.toHaveBeenCalled();

    // Sign in and lift wallBlocked (matching AuthModal -> loadBootstrap flow)
    auth.applySessionUser(baseUser);
    site.wallBlocked = false;
    await flush();

    expect(listPages).toHaveBeenCalledTimes(1);
    expect(listWidgets).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).toContain('侧栏公告');
    await vi.waitFor(() => expect(document.querySelector('.sidebar-widget .md-prose')?.textContent).toContain('欢迎'));

    // Open "更多" menu to confirm custom nav page is present
    document.querySelector<HTMLButtonElement>('button[aria-label="更多"]')!.click();
    await flush();
    expect(document.body.textContent).toContain('关于本站');

    // Logout -> immediately clears custom pages & sidebar widgets
    auth.applySessionUser(null);
    site.wallBlocked = true;
    await flush();
    expect(document.body.textContent).not.toContain('侧栏公告');
    expect(document.querySelector('.sidebar-widget .md-prose')).toBeNull();
    document.querySelector<HTMLButtonElement>('button[aria-label="更多"]')!.click();
    await flush();
    expect(document.body.textContent).not.toContain('关于本站');
  });

  it('refetches CommunityLayout sidebarWidgets after SPA login on a soft-wall allowed route', async () => {
    const auth = useAuthStore();
    const site = useSiteStore();
    auth.applySessionUser(null);
    site.config.loginWall = 'soft';
    site.wallBlocked = true;

    vi.spyOn(api, 'listPages').mockResolvedValue({ pages: [] });
    const listWidgets = vi.spyOn(api, 'listWidgets').mockResolvedValue({
      widgets: [{ id: 'w2', name: '通知', slot: 'sidebar', title: '软墙侧栏', content: '登录后可见' }],
    });

    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/post/:id', name: 'post-detail', component: { render: () => h('div', 'post') } },
        { path: '/:rest(.*)*', component: { render: () => h('div') } },
      ],
    });
    await router.push('/post/123');
    activeApp = createApp({ render: () => h(AppShell, null, { default: () => h(RouterView) }) });
    activeApp.use(router).mount(document.body.appendChild(document.createElement('div')));
    await flush();

    // CommunityLayout is mounted on soft-allowed /post/123, but blocked while guest
    expect(listWidgets).not.toHaveBeenCalled();
    expect(document.body.textContent).not.toContain('软墙侧栏');

    // Login while staying on /post/123 -> CommunityLayout refetches widgets
    auth.applySessionUser(baseUser);
    site.wallBlocked = false;
    await flush();
    expect(listWidgets).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).toContain('软墙侧栏');
  });
});

describe('FC-11: MessagesView and PostDetailView user-lookup prompts & candidate fallback', () => {
  it('omits phone prompt for regular users and avoids dangling @ when candidate.username is absent', async () => {
    const auth = useAuthStore();
    auth.applySessionUser(baseUser);
    vi.spyOn(api, 'listConversations').mockResolvedValue({ items: [] });
    vi.spyOn(api, 'sendDirectMessage').mockRejectedValueOnce(
      new ApiError('存在多位同名用户', {
        status: 409,
        details: {
          candidates: [
            { id: 'u2', name: '小明' },
            { id: 'u3', name: '小明', username: 'xiaoming_2' },
          ],
        },
      }),
    );

    await mountWithRouter(MessagesView, '/messages');
    findButton('新私信')!.click();
    await flush();

    const recipientInput = document.querySelector<HTMLInputElement>('form input.ds-input')!;
    expect(recipientInput.placeholder).toBe('对方用户名或昵称');
    expect(recipientInput.placeholder).not.toContain('手机号');

    setInput(recipientInput, '小明');
    setInput(document.querySelector<HTMLInputElement>('[aria-label="新私信内容"]')!, '你好');
    recipientInput.closest('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
    await flush();

    const candidateTexts = [...document.querySelectorAll('form button.ds-btn.min-h-11')]
      .map((b) => b.textContent?.trim())
      .filter((t) => t && t.startsWith('小明'));
    expect(candidateTexts).toEqual(['小明', '小明 · @xiaoming_2']);

    // super_admin sees phone prompt (reactive update on the already-open form)
    auth.applySessionUser({ ...baseUser, role: 'super_admin' });
    await flush();
    expect(document.querySelector<HTMLInputElement>('form input.ds-input')!.placeholder).toContain('手机号');
  });

  it('omits phone from PostDetailView selected-visibility placeholder and error for non-super_admin', async () => {
    const auth = useAuthStore();
    auth.applySessionUser(baseUser);
    vi.spyOn(api, 'getPost').mockResolvedValue({
      post: { id: '301', title: '可见范围测试', content: '正文', createdAt: '2026-09-01T00:00:00Z', visibility: 'public' },
      isOwner: true,
    });
    vi.spyOn(api, 'getComments').mockResolvedValue({ items: [] });

    await mountWithRouter(PostDetailView, '/post/301');
    document.querySelector<HTMLButtonElement>('[aria-label="更多操作"]')!.click();
    await flush();
    findButton('可见范围')!.click();
    await flush();

    const selectedRadio = [...document.querySelectorAll<HTMLInputElement>('input[type="radio"]')].find(
      (r) => r.value === 'selected',
    )!;
    selectedRadio.click();
    await flush();

    const allowInput = document.querySelector<HTMLInputElement>('[aria-label="指定可见用户"]')!;
    expect(allowInput.placeholder).toBe('用户名 / 昵称 / 用户 ID');
    expect(allowInput.placeholder).not.toContain('手机号');

    findButton('保存')!.click();
    await flush();
    expect(document.body.textContent).toContain('请填写至少一位用户的用户名、昵称或 ID');
    expect(document.body.textContent).not.toContain('手机号');
  });
});

describe('FC-12: PostDetailView revision error/retry and confirmed guarded rollback', () => {
  it('shows error + retry on revision load failure and requires confirmation + disables buttons on rollback', async () => {
    const auth = useAuthStore();
    auth.applySessionUser(baseUser);
    vi.spyOn(api, 'getPost').mockResolvedValue({
      post: { id: '401', title: '版本测试', content: '当前正文', createdAt: '2026-09-01T00:00:00Z' },
      isOwner: true,
    });
    vi.spyOn(api, 'getComments').mockResolvedValue({ items: [] });
    const listRevs = vi
      .spyOn(api, 'listPostRevisions')
      .mockRejectedValueOnce(new ApiError('修订加载异常', { status: 503 }))
      .mockResolvedValueOnce({
        revisions: [
          { id: 'rev1', version: 1, title: '旧版一', content: 'v1', summary: '', createdAt: '2026-09-01T00:00:00Z' },
          { id: 'rev2', version: 2, title: '旧版二', content: 'v2', summary: '润色', createdAt: '2026-09-01T01:00:00Z' },
        ],
      });
    const pendingRollback = deferred<{ rolledBack: boolean; version: number; title: string; content: string }>();
    const rollbackSpy = vi.spyOn(api, 'rollbackPostRevision').mockReturnValue(pendingRollback.promise);

    await mountWithRouter(PostDetailView, '/post/401');
    document.querySelector<HTMLButtonElement>('[aria-label="更多操作"]')!.click();
    await flush();
    findButton('编辑历史')!.click();
    await flush();

    // Error state shown instead of "暂无修订记录"
    expect(document.body.textContent).toContain('修订加载异常');
    expect(document.body.textContent).not.toContain('暂无修订记录');

    // Retry reloads revisions
    findButton('重试')!.click();
    await flush();
    expect(listRevs).toHaveBeenCalledTimes(2);
    const rollbackBtns = [...document.querySelectorAll('button')].filter(
      (b) => b.textContent?.trim() === '恢复此版本',
    );
    expect(rollbackBtns).toHaveLength(2);

    // Click rollback -> requires confirmAction first
    rollbackBtns[0]!.click();
    await flush();
    expect(confirmState.open).toBe(true);
    expect(rollbackSpy).not.toHaveBeenCalled();

    resolveConfirm(true);
    await flush();
    expect(rollbackSpy).toHaveBeenCalledWith('401', 'rev1');
    // Both rollback buttons disabled while request is in flight
    const dialogRollbackBtns = [...document.querySelectorAll('[aria-label="编辑历史"] button')].filter((b) =>
      b.textContent?.includes('恢复'),
    );
    expect(dialogRollbackBtns.every((b) => (b as HTMLButtonElement).disabled)).toBe(true);

    // Account switch mid-flight prevents stale toast
    auth.applySessionUser({ ...baseUser, id: 'u_other', name: 'Other' });
    await flush();
    pendingRollback.resolve({ rolledBack: true, version: 1, title: '旧版一', content: 'v1' });
    await flush();
    expect(useSiteStore().toasts.some((t) => t.message.includes('已恢复'))).toBe(false);
  });
});

describe('FC-13: extractMarkdownToc stays 100% synced with renderSafeMarkdown md-h-N IDs', () => {
  it('matches Setext, blockquote, raw HTML, empty headings, and 4-backtick fences', () => {
    const md = [
      'Intro',
      '---',
      '',
      '> ## Blockquote Note',
      '',
      '<h2>Raw HTML Info</h2>',
      '',
      '<h2></h2>',
      '',
      '````md',
      '```sh',
      '# Not a heading inside 4-backtick fence',
      '```',
      '````',
      '',
      '## Real `Section` **One**',
      '',
      '### Deep Section',
    ].join('\n');

    const html = renderSafeMarkdown(md);
    const tpl = document.createElement('template');
    tpl.innerHTML = html;
    const domHeadings = [...tpl.content.querySelectorAll('h1, h2, h3, h4, h5, h6')]
      .map((el) => ({
        id: el.getAttribute('id') || '',
        level: Number(el.tagName.slice(1)),
        text: (el.textContent || '').replace(/\s+/g, ' ').trim(),
      }))
      .filter((hItem) => Boolean(hItem.text));

    const toc = extractMarkdownToc(md);
    expect(toc).toEqual(domHeadings);
    expect(toc).toEqual([
      { id: 'md-h-0', level: 2, text: 'Intro' },
      { id: 'md-h-1', level: 2, text: 'Blockquote Note' },
      { id: 'md-h-2', level: 2, text: 'Raw HTML Info' },
      // md-h-3 is the empty <h2></h2>, so the next visible heading MUST be md-h-4!
      { id: 'md-h-4', level: 2, text: 'Real Section One' },
      { id: 'md-h-5', level: 3, text: 'Deep Section' },
    ]);
  });
});

describe('FC-14: MeView slug links & postsFilter preserve useReadingPosition state', () => {
  it('uses the body once for short posts, including older rows without a title or type', async () => {
    useAuthStore().applySessionUser(baseUser);
    vi.spyOn(api, 'getUserProfile').mockResolvedValue({ user: baseUser, stats: { posts: 2, likes: 0 } });
    const createdAt = '2026-09-01T00:00:00Z';
    vi.spyOn(api, 'listPosts').mockResolvedValue({ items: [
      { id: '45', postKind: 'moment', title: '系统生成标题', content: '读书会 #1 **笔记**', createdAt },
      { id: '46', title: '', content: '**操场见**', createdAt },
    ] });
    const { host } = await mountWithRouter(MeView, '/me');
    const rows = host.querySelectorAll('[data-article]');
    expect(rows).toHaveLength(2);
    expect(rows[0]!.querySelector('h3')!.textContent?.trim()).toBe('读书会 #1 **笔记**');
    expect(rows[1]!.querySelector('h3')!.textContent?.trim()).toBe('操场见');
    for (const row of rows) {
      expect(row.textContent).toContain('说说');
      expect(row.querySelector('p')).toBeNull();
    }
  });

  it('distinguishes an empty drafts filter from a failed search and an empty timeline', async () => {
    useAuthStore().applySessionUser(baseUser);
    vi.spyOn(api, 'getUserProfile').mockResolvedValue({ user: baseUser, stats: { posts: 1, likes: 0 } });
    vi.spyOn(api, 'listPosts').mockResolvedValue({ items: [], hasMore: false, nextOffset: null });
    const { host } = await mountWithRouter(MeView, '/me');
    expect(host.textContent).toContain('暂无帖子');

    const filter = host.querySelector<HTMLSelectElement>('select[aria-label="状态筛选"]')!;
    filter.value = 'drafts';
    filter.dispatchEvent(new Event('change', { bubbles: true }));
    await flush();
    expect(host.textContent).toContain('暂无草稿或定时发布');
    expect(host.textContent).not.toContain('暂无帖子');

    setInput(host.querySelector<HTMLInputElement>('input[aria-label="搜索当前列表"]')!, '关键词');
    await nextTick();
    await vi.advanceTimersByTimeAsync(300);
    await flush();
    expect(host.textContent).toContain('未找到帖子');
    expect(host.textContent).not.toContain('暂无草稿或定时发布');
  });

  it('matches slugged post links via data-article-slug and restores postsFilter on back', async () => {
    useAuthStore().applySessionUser(baseUser);
    vi.spyOn(api, 'getUserProfile').mockResolvedValue({ user: baseUser, stats: { posts: 1, likes: 0 } });
    const slugPost: PostItem = {
      id: '42',
      slug: 'hello-world',
      title: '带 slug 的文章',
      content: '正文',
      status: 'published',
      createdAt: '2026-09-01T00:00:00Z',
    };
    const listPosts = vi.spyOn(api, 'listPosts').mockResolvedValue({
      items: [slugPost],
      hasMore: false,
      nextOffset: null,
    });
    const scrollBySpy = vi.spyOn(window, 'scrollBy').mockImplementation(() => {});

    const { router } = await mountWithRouter(MeView, '/me', [
      { path: '/me', name: 'me', component: MeView },
      { path: '/post/:id', name: 'post-detail', component: { render: () => h('div', 'detail') } },
    ]);
    await router.push('/me');
    await flush();

    const filterSelect = document.querySelector<HTMLSelectElement>('select[aria-label="状态筛选"]')!;
    filterSelect.value = 'drafts';
    filterSelect.dispatchEvent(new Event('change', { bubbles: true }));
    await flush();
    expect(listPosts).toHaveBeenLastCalledWith(expect.objectContaining({ drafts: 1 }));

    const row = document.querySelector<HTMLElement>('article[data-article="42"]')!;
    expect(row).not.toBeNull();
    expect(row.dataset.articleSlug).toBe('hello-world');
    vi.spyOn(row, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 120, 400, 80));

    const historyPos = window.history.state?.position;
    await router.push('/post/hello-world');
    await flush();

    // Simulate returning to the exact history entry
    window.history.replaceState({ ...window.history.state, position: historyPos }, '');
    await router.push('/me');
    await flush();

    expect(document.querySelector<HTMLSelectElement>('select[aria-label="状态筛选"]')!.value).toBe('drafts');
    expect(scrollBySpy).toHaveBeenCalledWith({ top: -120, behavior: 'auto' });
  });
});

describe('FC-15 & VFE-3: CustomPageView/seo, TagsView pagination/author, MarkdownBody copy catch', () => {
  it('CustomPageView updates document.title via setCustomPageMetadata, ignores stale loads, and retries on error', async () => {
    const site = useSiteStore();
    site.config.siteName = '河岸手记';
    site.config.loginWall = 'none';

    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/page/:slug', name: 'custom-page', component: CustomPageView, meta: { title: '页面' } },
        { path: '/', name: 'feed', component: { render: () => h('div', 'home') } },
      ],
    });
    const scope = effectScope();
    document.head.innerHTML = '<meta name="site-origin" content="https://blog.example">';
    scope.run(() => installPageMetadata(router));

    const firstReq = deferred<{ page: { id: string; slug: string; title: string; summary?: string; content: string } }>();
    const getPage = vi
      .spyOn(api, 'getPage')
      .mockReturnValueOnce(firstReq.promise)
      .mockRejectedValueOnce(new ApiError('网络波动', { status: 503 }))
      .mockResolvedValueOnce({
        page: { id: 'p2', slug: 'faq', title: '常见问题', summary: '解答', content: '内容' },
      });

    try {
      await router.push('/page/about');
      activeApp = createApp(RouterView);
      activeApp.use(router).mount(document.body.appendChild(document.createElement('div')));
      await flush();

      // Navigate away before /page/about resolves -> late resolution must NOT overwrite document.title
      await router.push('/page/faq');
      await flush();
      firstReq.resolve({ page: { id: 'p1', slug: 'about', title: '关于我们', content: '简介' } });
      await flush();
      expect(document.title).not.toContain('关于我们');

      // Error state shows retry button
      expect(document.body.textContent).toContain('网络波动');
      findButton('重试')!.click();
      await flush();
      expect(getPage).toHaveBeenCalledTimes(3);
      expect(document.title).toBe('常见问题 · 河岸手记');

      // Reactive site update must NOT clobber title back to "页面 · 河岸手记"
      site.blocks = [{ id: 'b1', slug: 'life', name: '生活', isPrivate: false }];
      await flush();
      expect(document.title).toBe('常见问题 · 河岸手记');
    } finally {
      setCustomPageMetadata(null);
      scope.stop();
    }
  });

  it('TagsView renders displayAuthorName, paginates past 50 posts, and supports retry', async () => {
    vi.spyOn(api, 'listTags').mockResolvedValue({
      tags: [{ id: 't1', slug: 'vue', name: 'Vue', color: '#42b883', postCount: 52 }],
    });
    const listPosts = vi
      .spyOn(api, 'listPosts')
      .mockRejectedValueOnce(new ApiError('标签列表异常', { status: 503 }))
      .mockResolvedValueOnce({
        items: [
          {
            id: 'p1',
            title: '匿名帖',
            content: '内容一',
            isAnonymous: true,
            authorName: '匿名用户',
            authorRealName: '站长可见真名',
            createdAt: '2026-09-01T00:00:00Z',
          },
        ],
        hasMore: true,
        nextOffset: 50,
      })
      .mockResolvedValueOnce({
        items: [
          {
            id: 'p51',
            title: '第五十一篇',
            content: '内容二',
            authorName: 'Bob',
            createdAt: '2026-09-02T00:00:00Z',
          },
        ],
        hasMore: false,
        nextOffset: null,
      });

    await mountWithRouter(TagsView, '/tags/vue', [
      { path: '/tags', name: 'tags', component: TagsView },
      { path: '/tags/:slug', name: 'tag-detail', component: TagsView },
    ]);

    expect(document.body.textContent).toContain('标签列表异常');
    findButton('重试')!.click();
    await flush();

    // VFE-3: displayAuthorName renders real name suffix when provided for super_admin
    expect(document.body.textContent).toContain('匿名用户（站长可见真名）');

    // FC-15: pagination past 50 posts
    findButton('加载更多')!.click();
    await flush();
    expect(listPosts).toHaveBeenLastCalledWith({ tag: 'vue', limit: 50, offset: 50 });
    expect(document.body.textContent).toContain('第五十一篇');
    expect(findButton('加载更多')).toBeUndefined();
  });

  it('MarkdownBody handles rejected navigator.clipboard.writeText without unhandled rejection', async () => {
    const unhandled = vi.fn();
    window.addEventListener('unhandledrejection', unhandled);
    vi.stubGlobal('navigator', {
      ...navigator,
      clipboard: { writeText: vi.fn().mockRejectedValue(new Error('Permission denied')) },
    });

    try {
      activeApp = createApp(() => h(MarkdownBody, { source: '```ts\nconst x = 1;\n```' }));
      activeApp.mount(document.body.appendChild(document.createElement('div')));
      await flush();

      const copyBtn = document.querySelector<HTMLButtonElement>('.md-code-copy')!;
      expect(copyBtn.textContent).toBe('复制');
      copyBtn.click();
      await flush();

      expect(copyBtn.textContent).toBe('复制失败');
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener('unhandledrejection', unhandled);
    }
  });
});
