import { createRouter, createWebHistory, type RouteRecordRaw } from 'vue-router';
import type { AdminCapKey } from '@shared/permissions';
import { useAuthStore } from '@web/stores/auth';
import { useSiteStore } from '@web/stores/site';

declare module 'vue-router' {
  interface RouteMeta {
    layout?: 'app' | 'admin';
    adminCap?: AdminCapKey;
    title?: string;
  }
}

const routes: RouteRecordRaw[] = [
  {
    path: '/',
    name: 'feed',
    component: () => import('@web/views/feed/FeedView.vue'),
    props: { mode: 'feed' },
    meta: { layout: 'app', title: '首页' },
  },
  {
    path: '/articles',
    name: 'articles',
    component: () => import('@web/views/articles/ArticlesView.vue'),
    meta: { layout: 'app', title: '文章' },
  },
  {
    path: '/boards',
    name: 'boards',
    component: () => import('@web/views/feed/FeedView.vue'),
    props: { mode: 'boards' },
    meta: { layout: 'app', title: '板块' },
  },
  {
    path: '/saved',
    name: 'saved',
    component: () => import('@web/views/feed/FeedView.vue'),
    props: { mode: 'saved' },
    meta: { layout: 'app', title: '收藏' },
  },
  {
    path: '/me',
    name: 'me',
    component: () => import('@web/views/feed/FeedView.vue'),
    props: { mode: 'me' },
    meta: { layout: 'app', title: '我的' },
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
    path: '/chat',
    name: 'chat',
    component: () => import('@web/views/chat/ChatView.vue'),
    meta: { layout: 'app', title: '校园聊天室' },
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
    path: '/admin',
    component: () => import('@web/views/admin/AdminLayout.vue'),
    meta: { layout: 'admin', adminCap: 'overview', title: '管理后台' },
    redirect: '/admin/overview',
    children: [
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
        path: 'titles',
        name: 'admin-titles',
        component: () => import('@web/views/admin/TitlesView.vue'),
        meta: { layout: 'admin', adminCap: 'manageUsers', title: '称号库' },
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

  if (!site.bootstrapped) {
    await site.loadBootstrap();
  }

  // Unified capability guard using `@shared/permissions` `canAdminCap` (fixes P1-8)
  const requiredCap = to.meta.adminCap;
  if (requiredCap) {
    if (!auth.isLoggedIn) {
      auth.openAuthModal('login', '请先登录具备管理权限的账号');
      return true;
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

router.afterEach((to) => {
  if (typeof document === 'undefined') return;
  const site = useSiteStore();
  const siteName = site.config.siteName || 'Cardien';
  const pageTitle = to.meta.title;
  document.title = pageTitle ? `${pageTitle} · ${siteName}` : siteName;
});

export default router;
