import { extensionRoutes, extensionAdminRoutes } from '@web/installed';
import { createRouter, createWebHistory, type RouteRecordRaw } from 'vue-router';
import type { AdminCapKey } from '@shared/permissions';
import { isPluginEnabled, type PluginId } from '@shared/plugins';
import { useAuthStore } from '@web/stores/auth';
import { useSiteStore } from '@web/stores/site';
import FeedView from '@web/views/feed/FeedView.vue';

declare module 'vue-router' {
  interface RouteMeta {
    layout?: 'app' | 'admin';
    adminCap?: AdminCapKey;
    plugin?: PluginId;
    title?: string;
  }
}

const routes: RouteRecordRaw[] = [
  {
    path: '/',
    name: 'feed',
    component: FeedView,
    props: { mode: 'feed' },
    meta: { layout: 'app', title: '首页' },
  },
  {
    path: '/articles',
    name: 'articles',
    component: () => import('@web/views/articles/ArticlesView.vue'),
    meta: { layout: 'app', title: '帖子' },
  },
  {
    path: '/boards',
    name: 'boards',
    component: FeedView,
    props: { mode: 'boards' },
    meta: { layout: 'app', title: '板块' },
  },
  {
    path: '/saved',
    name: 'saved',
    component: FeedView,
    props: { mode: 'saved' },
    meta: { layout: 'app', title: '收藏' },
  },
  {
    path: '/me',
    name: 'me',
    component: () => import('@web/views/me/MeView.vue'),
    meta: { layout: 'app', title: '我的' },
  },
  {
    path: '/invites',
    name: 'invites',
    component: () => import('@web/views/me/InviteView.vue'),
    meta: { layout: 'app', title: '邀请同学', plugin: 'invites' },
  },
  {
    path: '/post/:id',
    name: 'post-detail',
    component: () => import('@web/views/post/PostDetailView.vue'),
    meta: { layout: 'app', title: '帖子详情' },
  },
  {
    path: '/compose',
    name: 'compose',
    component: () => import('@web/views/compose/ComposeView.vue'),
    meta: { layout: 'app', title: '发布新帖' },
  },
  {
    path: '/tags',
    name: 'tags',
    component: () => import('@web/views/blog/TagsView.vue'),
    meta: { layout: 'app', title: '标签' },
  },
  {
    path: '/tags/:slug',
    name: 'tag-detail',
    component: () => import('@web/views/blog/TagsView.vue'),
    meta: { layout: 'app', title: '标签' },
  },
  {
    path: '/archives',
    name: 'archives',
    component: () => import('@web/views/blog/ArchivesView.vue'),
    meta: { layout: 'app', title: '归档' },
  },
  {
    path: '/series',
    name: 'series',
    component: () => import('@web/views/blog/SeriesView.vue'),
    meta: { layout: 'app', title: '专题' },
  },
  {
    path: '/page/:slug',
    name: 'custom-page',
    component: () => import('@web/views/blog/CustomPageView.vue'),
    meta: { layout: 'app', title: '页面' },
  },
  ...extensionRoutes,
  {
    path: '/privacy',
    name: 'privacy',
    component: () => import('@web/views/LegalView.vue'),
    props: { doc: 'privacy' },
    meta: { layout: 'app', title: '隐私政策' },
  },
  {
    path: '/guidelines',
    name: 'guidelines',
    component: () => import('@web/views/LegalView.vue'),
    props: { doc: 'guidelines' },
    meta: { layout: 'app', title: '社区规则' },
  },
  {
    path: '/credits',
    name: 'credits',
    component: () => import('@web/views/credits/CreditsView.vue'),
    meta: { layout: 'app', title: '鸣谢' },
  },
  {
    path: '/messages',
    name: 'messages',
    component: () => import('@web/views/messages/MessagesView.vue'),
    meta: { layout: 'app', title: '私信' },
  },
  {
    path: '/setup',
    name: 'setup',
    component: () => import('@web/views/setup/SetupView.vue'),
    meta: { layout: 'app', title: '站点初始化' },
  },
  // ALL /admin/* routes are strictly lazy-loaded so TDesign Vue Next is NEVER in foreground chunks!
  {
    path: '/admin-retry',
    name: 'admin-retry',
    component: () => import('@web/views/admin/AdminRetry.vue'),
    meta: { layout: 'app', title: '后台加载失败' },
  },
  {
    path: '/admin',
    component: () => import('@web/views/admin/AdminLayout.vue'),
    meta: { layout: 'admin', adminCap: 'overview', title: '管理后台' },
    redirect: '/admin/overview',
    children: [
      ...extensionAdminRoutes,
      {
        path: 'overview',
        name: 'admin-overview',
        component: () => import('@web/views/admin/OverviewView.vue'),
        meta: { layout: 'admin', adminCap: 'overview', title: '后台概览' },
      },
      {
        path: 'review',
        name: 'admin-review',
        component: () => import('@web/views/admin/ReviewQueueView.vue'),
        meta: { layout: 'admin', adminCap: 'moderatePost', title: '快审工作台' },
      },
      {
        path: 'words',
        name: 'admin-words',
        component: () => import('@web/views/admin/WordsView.vue'),
        meta: { layout: 'admin', adminCap: 'forbiddenWords', title: '违禁词库' },
      },
      {
        path: 'users',
        name: 'admin-users',
        component: () => import('@web/views/admin/UsersView.vue'),
        meta: { layout: 'admin', adminCap: 'manageUsers', title: '用户与权限' },
      },
      {
        path: 'config',
        name: 'admin-config',
        component: () => import('@web/views/admin/ConfigView.vue'),
        meta: { layout: 'admin', adminCap: 'manageConfig', title: '站点配置' },
      },
      {
        path: 'blocks',
        name: 'admin-blocks',
        component: () => import('@web/views/admin/BlocksView.vue'),
        meta: { layout: 'admin', adminCap: 'manageBlocks', title: '板块管理' },
      },
      {
        path: 'extensions',
        name: 'admin-extensions',
        component: () => import('@web/views/admin/PagesExtensionsView.vue'),
        meta: { layout: 'admin', adminCap: 'manageConfig', title: '页面与扩展' },
      },
    ],
  },
  {
    path: '/:pathMatch(.*)*',
    redirect: '/',
  },
];

export const router = createRouter({
  history: createWebHistory(),
  routes,
  scrollBehavior(_to, _from, savedPosition) {
    if (savedPosition) return savedPosition;
    return { top: 0 };
  },
});

router.beforeEach(async (to) => {
  const site = useSiteStore();
  const auth = useAuthStore();
  const requiredCap = to.meta.adminCap;
  const requiredPlugin = to.meta.plugin;
  const wantsChatRoom = to.name === 'messages' && Boolean(to.query.room);

  if (!site.bootstrapped) {
    const wantsHot = (to.name === 'feed' || to.name === 'articles') && to.query.sort === 'hot';
    if (requiredCap || requiredPlugin || wantsChatRoom || wantsHot || to.name === 'compose') {
      await site.loadBootstrap();
    } else {
      // Do not block foreground route chunks & data fetches on /api/bootstrap
      void site.loadBootstrap();
    }
  }

  // A failed bootstrap does not establish that the visitor is a guest.
  if (requiredCap && !site.bootstrapped) {
    await site.loadBootstrap();
    if (!site.bootstrapped) return { name: 'admin-retry', replace: true };
  }

  if (to.name === 'compose' && site.config.siteMode === 'blog' && (!auth.isLoggedIn || auth.user?.role !== 'super_admin')) {
    return { path: '/', replace: true };
  }

  if (requiredPlugin) {
    if (!isPluginEnabled(site.config, requiredPlugin)) {
      return { path: requiredCap && auth.canAdmin('overview') ? '/admin/overview' : '/', replace: true };
    }
    if (to.name === 'chat') {
      return { path: '/messages', query: { room: '1' }, replace: true };
    }
  }

  if (wantsChatRoom && !isPluginEnabled(site.config, 'chat')) {
    const nextQuery = { ...to.query };
    delete nextQuery.room;
    return { path: '/messages', query: nextQuery, replace: true };
  }

  // Unified capability guard using `@shared/permissions` `canAdminCap` (fixes P1-8)
  if (requiredCap) {
    if (!auth.isLoggedIn) {
      auth.pendingAdminPath = to.fullPath;
      auth.openAuthModal('login', '请先登录管理员账号');
      return '/';
    }
    if (!auth.canAdmin(requiredCap)) {
      if (requiredCap !== 'overview' && auth.canAdmin('overview')) {
        site.notify('当前账号无权访问该后台子模块', 'warning');
        return '/admin/overview';
      }
      site.notify('当前账号无权访问管理后台', 'error');
      return '/';
    }
  }

  return true;
});

const prefetchedRoutes = new Set<string>();

function isPrefetchFriendlyConnection(): boolean {
  if (typeof navigator === 'undefined') return false;
  const conn = (navigator as Navigator & {
    connection?: { saveData?: boolean; effectiveType?: string };
  }).connection;
  if (!conn) return true;
  if (conn.saveData) return false;
  if (conn.effectiveType === '2g' || conn.effectiveType === 'slow-2g') return false;
  return true;
}

function scheduleIdle(task: () => void, timeoutMs = 2000): void {
  if (typeof window === 'undefined') return;
  const win = window as Window & {
    requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
  };
  if (typeof win.requestIdleCallback === 'function') {
    win.requestIdleCallback(task, { timeout: timeoutMs });
  } else {
    window.setTimeout(task, 1200);
  }
}

export function prefetchRouteByName(name: string): void {
  if (!name || prefetchedRoutes.has(name)) return;
  if (!isPrefetchFriendlyConnection()) return;
  const record = router.getRoutes().find((r) => r.name === name);
  const plugin = record?.meta?.plugin;
  if (plugin) {
    const site = useSiteStore();
    if (!site.bootstrapped || !isPluginEnabled(site.config, plugin)) return;
  }
  const loader = record?.components?.default;
  if (typeof loader === 'function') {
    prefetchedRoutes.add(name);
    try {
      void Promise.resolve((loader as () => unknown)()).catch(() => {
        prefetchedRoutes.delete(name);
      });
    } catch {
      prefetchedRoutes.delete(name);
    }
  }
}

const ARTICLE_LISTS = new Set(['feed', 'articles', 'saved', 'me']);
let foregroundPrefetchScheduled = false;

router.afterEach((to) => {
  if (typeof document === 'undefined') return;
  if (ARTICLE_LISTS.has(String(to.name)) && !foregroundPrefetchScheduled) {
    foregroundPrefetchScheduled = true;
    scheduleIdle(() => prefetchRouteByName('post-detail'));
  } else if (to.meta.layout === 'admin') {
    scheduleIdle(() => {
      prefetchRouteByName('admin-overview');
      prefetchRouteByName('admin-review');
    });
  }
});

export default router;
