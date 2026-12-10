<script setup lang="ts">
import { computed, defineAsyncComponent, nextTick, onMounted, onUnmounted, ref, watch } from 'vue';
import { RouterLink, useRoute, useRouter } from 'vue-router';
import { api } from '@web/api/client';
import { useAuthStore } from '@web/stores/auth';
import { usePrefsStore } from '@web/stores/prefs';
import { useSiteStore } from '@web/stores/site';
import { useDmStore } from '@web/stores/dm';
import { useMediaQuery } from '@web/composables/useMediaQuery';
import {
  onSystemNotificationClick,
  registerNotificationServiceWorker,
  setupAutoPermissionRequest,
} from '@web/utils/system-notification';
import { formatRelativeTime } from '@web/utils/format';
import IconSvg, { type IconName } from '@web/components/IconSvg.vue';
import AvatarBadge from '@web/components/AvatarBadge.vue';
import ToastHost from '@web/components/ToastHost.vue';
import DmPopupHost from '@web/components/DmPopupHost.vue';

const AuthModal = defineAsyncComponent(() => import('@web/components/AuthModal.vue'));
const FeedbackModal = defineAsyncComponent(() => import('@web/components/FeedbackModal.vue'));

const route = useRoute();
const router = useRouter();
const auth = useAuthStore();
const prefs = usePrefsStore();
const site = useSiteStore();
const dm = useDmStore();

const searchOpen = ref(Boolean(route.query.q));
const searchInput = ref<HTMLInputElement | null>(null);
const searchText = ref(String(route.query.q || ''));

const unreadMessages = computed(() => site.unreadMessages);
const unreadNotifications = computed(() => site.unreadNotifications);
const feedbackOpen = ref(false);
const feedbackMounted = ref(false);
const authModalMounted = ref(auth.authModalOpen);

watch(
  () => auth.authModalOpen,
  (open) => {
    if (open) authModalMounted.value = true;
  }
);

watch(feedbackOpen, (open) => {
  if (open) feedbackMounted.value = true;
});

function openFeedback() {
  if (!auth.isLoggedIn) {
    auth.openAuthModal('login');
    return;
  }
  feedbackOpen.value = true;
}
const notifOpen = ref(false);
const notifRef = ref<HTMLElement | null>(null);
const notifBtnRef = ref<HTMLButtonElement | null>(null);
const notifLoading = ref(false);
const notifError = ref('');
const notifItems = ref<Array<{ id: string; title: string; body: string; link: string | null; isRead: boolean; createdAt: string }>>([]);

async function refreshUnread(force = false) {
  await site.refreshUnread(force);
}

async function loadNotifications() {
  notifLoading.value = true;
  notifError.value = '';
  try {
    const res = await api.listNotifications();
    notifItems.value = res.items || [];
  } catch (err) {
    notifError.value = err instanceof Error ? err.message : '加载通知失败';
  } finally {
    notifLoading.value = false;
  }
}

async function toggleNotifications() {
  if (!auth.isLoggedIn) {
    auth.openAuthModal('login');
    return;
  }
  notifOpen.value = !notifOpen.value;
  if (notifOpen.value) {
    await loadNotifications();
  }
}

async function markAllNotificationsRead() {
  try {
    await api.markNotificationsRead();
    site.unreadNotifications = 0;
    notifItems.value = notifItems.value.map((n) => ({ ...n, isRead: true }));
  } catch (err) {
    site.notify(err instanceof Error ? err.message : '标记已读失败', 'error');
  }
}

async function openNotification(n: { id: string; link: string | null; isRead: boolean }) {
  if (!n.isRead) {
    const prevUnread = site.unreadNotifications;
    n.isRead = true;
    site.unreadNotifications = Math.max(0, prevUnread - 1);
    void api.markNotificationsRead(n.id).catch(() => {
      n.isRead = false;
      site.unreadNotifications = prevUnread;
    });
  }
  notifOpen.value = false;
  if (n.link) {
    await router.push(n.link);
  }
}

const softAllowedRoute = computed(
  () =>
    site.config.loginWall === 'soft' &&
    (route.path.startsWith('/post/') || route.path.startsWith('/messages') || route.path.startsWith('/toys'))
);

const shouldBlockByWall = computed(
  () =>
    site.wallBlocked &&
    !auth.isLoggedIn &&
    route.path !== '/setup' &&
    !softAllowedRoute.value
);

watch(
  () => route.query.q,
  (val) => {
    const q = typeof val === 'string' ? val : '';
    searchText.value = q;
    if (q) searchOpen.value = true;
  }
);

watch(
  () => [route.query.invite, site.bootstrapped, auth.isLoggedIn] as const,
  ([rawInvite, bootstrapped, loggedIn]) => {
    if (!bootstrapped) return;
    const code = typeof rawInvite === 'string' ? rawInvite.trim() : '';
    if (!code) return;
    const nextQuery = { ...route.query };
    delete nextQuery.invite;
    void router.replace({ path: route.path, query: nextQuery, hash: route.hash });
    if (!loggedIn) {
      auth.pendingInviteCode = code;
      auth.openAuthModal('register');
    }
  },
  { immediate: true }
);

interface NavItem {
  id: string;
  label: string;
  to: string;
  icon: IconName;
  match: (path: string) => boolean;
}

const topLinks: Array<{ id?: string; label: string; to: string; match: (p: string) => boolean }> = [
  { label: '首页', to: '/', match: (p) => p === '/' },
  { label: '文章', to: '/articles', match: (p) => p === '/articles' || p.startsWith('/post/') },
  { label: '板块', to: '/boards', match: (p) => p === '/boards' },
  { id: 'messages', label: '私信', to: '/messages', match: (p) => p.startsWith('/messages') },
  { label: '玩具', to: '/toys', match: (p) => p.startsWith('/toys') },
  { label: '鸣谢', to: '/credits', match: (p) => p === '/credits' },
];

/* Phone layout: bottom tab bar is capped at 5 destinations; everything else lives in the topbar "more" sheet. */
const isMobile = useMediaQuery('(max-width: 767px)');

const mobileTabItems: NavItem[] = [
  { id: 'feed', label: '首页', to: '/', icon: 'home', match: (p) => p === '/' },
  { id: 'articles', label: '文章', to: '/articles', icon: 'article', match: (p) => p === '/articles' || p.startsWith('/post/') },
  { id: 'boards', label: '板块', to: '/boards', icon: 'grid', match: (p) => p === '/boards' },
  { id: 'messages', label: '私信', to: '/messages', icon: 'mail', match: (p) => p.startsWith('/messages') },
  { id: 'me', label: '我的', to: '/me', icon: 'user', match: (p) => p === '/me' },
];

const moreLinks = computed<NavItem[]>(() => {
  const list: NavItem[] = [
    { id: 'toys', label: '玩具', to: '/toys', icon: 'sparkles', match: (p) => p.startsWith('/toys') },
    { id: 'saved', label: '收藏', to: '/saved', icon: 'bookmark', match: (p) => p === '/saved' },
    { id: 'credits', label: '鸣谢', to: '/credits', icon: 'award', match: (p) => p === '/credits' },
  ];
  if (auth.canAdmin('overview')) {
    list.push({
      id: 'admin',
      label: '管理后台',
      to: '/admin',
      icon: 'shield',
      match: (p) => p.startsWith('/admin'),
    });
  }
  return list;
});

const moreOpen = ref(false);
const moreRef = ref<HTMLElement | null>(null);
const moreBtnRef = ref<HTMLButtonElement | null>(null);

function closeMore() {
  moreOpen.value = false;
}

/* The FAB would cover the chat / DM send buttons and the reading area, so it only shows on list pages. */
const showComposeFab = computed(
  () => !/^\/(compose|chat|messages|post|setup|admin|toys)/.test(route.path)
);

const themeIcon = computed<IconName>(() => (prefs.themePref === 'dark' ? 'sun' : 'moon'));
const themeLabel = computed(() =>
  prefs.themePref === 'dark' ? '切换到浅色模式' : '切换到深色模式'
);

const isScrolled = ref(false);
const showBackTop = ref(false);

function onWindowScroll() {
  const y = window.scrollY || 0;
  isScrolled.value = y > 8;
  showBackTop.value = y > 480;
}

function scrollToTop() {
  const reduced =
    document.documentElement.getAttribute('data-motion') === 'reduce' ||
    window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  window.scrollTo({ top: 0, behavior: reduced ? 'auto' : 'smooth' });
}

const shouldFocusSearch = ref(false);

function openSearch() {
  shouldFocusSearch.value = true;
  if (searchOpen.value) {
    searchInput.value?.focus();
    shouldFocusSearch.value = false;
    return;
  }
  searchOpen.value = true;
}

function onSearchAfterEnter() {
  if (shouldFocusSearch.value) {
    searchInput.value?.focus();
    shouldFocusSearch.value = false;
  }
}

function submitSearch() {
  const q = searchText.value.trim();
  router.push({ path: '/articles', query: q ? { q } : {} });
}

function onSearchEsc() {
  if (searchText.value) {
    searchText.value = '';
    return;
  }
  clearSearch();
}

function clearSearch() {
  searchText.value = '';
  searchOpen.value = false;
  if ((route.path === '/' || route.path === '/articles') && route.query.q) {
    const nextQuery = { ...route.query };
    delete nextQuery.q;
    router.push({ path: route.path, query: nextQuery });
  }
}

function onGlobalKeydown(e: KeyboardEvent) {
  if (e.key === 'Escape' && (notifOpen.value || moreOpen.value)) {
    const returnTo = notifOpen.value ? notifBtnRef.value : moreBtnRef.value;
    notifOpen.value = false;
    moreOpen.value = false;
    void nextTick(() => returnTo?.focus());
    return;
  }
  if (document.querySelector('[aria-modal="true"]')) {
    return;
  }
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
    e.preventDefault();
    openSearch();
    return;
  }
  const activeEl = document.activeElement as HTMLElement | null;
  const activeTag = activeEl?.tagName;
  if (
    e.key === '/' &&
    !e.ctrlKey &&
    !e.metaKey &&
    !e.altKey &&
    activeTag !== 'INPUT' &&
    activeTag !== 'TEXTAREA' &&
    activeTag !== 'SELECT' &&
    !activeEl?.isContentEditable
  ) {
    e.preventDefault();
    openSearch();
  }
}

function onGlobalPointerDown(e: PointerEvent) {
  const target = e.target as Node;
  if (notifOpen.value && notifRef.value && !notifRef.value.contains(target)) {
    notifOpen.value = false;
  }
  if (moreOpen.value && moreRef.value && !moreRef.value.contains(target)) {
    moreOpen.value = false;
  }
}

const railRef = ref<HTMLElement | null>(null);
const railIndicator = ref<{ x: number; y: number; w: number; h: number; visible: boolean }>({
  x: 0,
  y: 0,
  w: 40,
  h: 40,
  visible: false,
});

const topNavRef = ref<HTMLElement | null>(null);
const toptabIndicator = ref<{ x: number; w: number; visible: boolean }>({
  x: 0,
  w: 0,
  visible: false,
});

function updateRailIndicator() {
  const rail = railRef.value;
  if (!rail) return;
  const active = rail.querySelector<HTMLElement>('.rail-btn[aria-current="page"]');
  if (!active || active.offsetParent === null) {
    railIndicator.value = { ...railIndicator.value, visible: false };
    return;
  }
  const railRect = rail.getBoundingClientRect();
  const activeRect = active.getBoundingClientRect();
  railIndicator.value = {
    x: activeRect.left - railRect.left,
    y: activeRect.top - railRect.top,
    w: activeRect.width,
    h: activeRect.height,
    visible: true,
  };
}

function updateTopTabIndicator() {
  const nav = topNavRef.value;
  if (!nav) return;
  const active = nav.querySelector<HTMLElement>('.ds-toptab[aria-current="page"]');
  if (!active || active.offsetParent === null) {
    toptabIndicator.value = { ...toptabIndicator.value, visible: false };
    return;
  }
  const navRect = nav.getBoundingClientRect();
  const activeRect = active.getBoundingClientRect();
  toptabIndicator.value = {
    x: activeRect.left - navRect.left,
    w: activeRect.width,
    visible: true,
  };
}

function updateNavIndicators() {
  updateRailIndicator();
  updateTopTabIndicator();
}

watch(
  () => [route.fullPath, auth.isLoggedIn, auth.user?.role] as const,
  ([nextPath], [prevPath]) => {
    notifOpen.value = false;
    moreOpen.value = false;
    const leavingOrEnteringMessages =
      nextPath.startsWith('/messages') || Boolean(prevPath?.startsWith('/messages'));
    void refreshUnread(leavingOrEnteringMessages);
    void nextTick(updateNavIndicators);
  },
  { flush: 'post' }
);

watch(isMobile, () => {
  moreOpen.value = false;
  void nextTick(updateNavIndicators);
});

let navResizeObserver: ResizeObserver | null = null;
let navIndicatorRaf = 0;

function scheduleNavIndicators() {
  if (navIndicatorRaf) return;
  navIndicatorRaf = requestAnimationFrame(() => {
    navIndicatorRaf = 0;
    updateNavIndicators();
  });
}

/* 正在浏览某个会话时不再弹窗打扰 */
dm.setSuppress(
  (peerId: string) => route.path.startsWith('/messages') && String(route.query.peer || '') === peerId
);

let stopAutoPermission: (() => void) | null = null;
let stopNotifClick: (() => void) | null = null;

watch(
  () => auth.isLoggedIn,
  (loggedIn) => {
    if (loggedIn) {
      dm.start();
      void registerNotificationServiceWorker();
    } else {
      dm.stop();
    }
  }
);

onMounted(() => {
  window.addEventListener('keydown', onGlobalKeydown);
  window.addEventListener('pointerdown', onGlobalPointerDown);
  window.addEventListener('scroll', onWindowScroll, { passive: true });
  window.addEventListener('resize', updateNavIndicators, { passive: true });
  document.addEventListener('visibilitychange', dm.onVisibilityChange);
  onWindowScroll();
  void nextTick(updateNavIndicators);
  if (typeof ResizeObserver !== 'undefined') {
    navResizeObserver = new ResizeObserver(() => scheduleNavIndicators());
    if (railRef.value) navResizeObserver.observe(railRef.value);
    if (topNavRef.value) navResizeObserver.observe(topNavRef.value);
  }
  stopNotifClick = onSystemNotificationClick(({ url, notificationId }) => {
    if (notificationId) {
      dm.dismiss(notificationId);
      void dm.markRead(notificationId);
    }
    void router.push(url || '/messages');
  });
  stopAutoPermission = setupAutoPermissionRequest(
    () => auth.isLoggedIn && prefs.systemNotificationEnabled
  );
  if (auth.isLoggedIn) {
    dm.start();
    void registerNotificationServiceWorker();
  }
});
onUnmounted(() => {
  window.removeEventListener('keydown', onGlobalKeydown);
  window.removeEventListener('pointerdown', onGlobalPointerDown);
  window.removeEventListener('scroll', onWindowScroll);
  window.removeEventListener('resize', updateNavIndicators);
  document.removeEventListener('visibilitychange', dm.onVisibilityChange);
  stopAutoPermission?.();
  stopAutoPermission = null;
  stopNotifClick?.();
  stopNotifClick = null;
  navResizeObserver?.disconnect();
  navResizeObserver = null;
  if (navIndicatorRaf) {
    cancelAnimationFrame(navIndicatorRaf);
    navIndicatorRaf = 0;
  }
  dm.setSuppress(null);
  dm.stop();
});
</script>

<template>
  <div class="min-h-dvh flex flex-col">
    <!-- Full-Width Sticky Liquid Glass Topbar (Functional Layer Only) -->
    <header
      class="ds-topbar-glass sticky top-0 z-40 h-14 px-4 sm:px-5 flex items-center justify-between gap-3 transition-shadow duration-200"
      :style="isScrolled ? { boxShadow: '0 2px 16px rgba(0, 0, 0, 0.06)' } : undefined"
    >
      <div class="flex items-center gap-4 sm:gap-5 min-w-0">
        <RouterLink to="/" class="flex items-center gap-2 min-w-0 no-underline text-[var(--ds-color-text)]">
          <img src="/logo.svg" alt="" width="28" height="28" class="rounded-[7px] shrink-0" />
          <span class="text-[1rem] font-semibold tracking-[-0.015em] truncate max-w-[116px] sm:max-w-none">
            {{ site.config.siteName }}
          </span>
        </RouterLink>

        <nav
          ref="topNavRef"
          class="hidden md:inline-flex ds-toptab-group"
          :class="{ 'has-indicator': toptabIndicator.visible }"
          aria-label="顶部导航"
        >
          <div
            class="toptab-indicator"
            aria-hidden="true"
            :style="{
              opacity: toptabIndicator.visible ? 1 : 0,
              width: `${toptabIndicator.w}px`,
              transform: `translate3d(${toptabIndicator.x}px, 0, 0)`,
            }"
          />
          <RouterLink
            v-for="link in topLinks"
            :key="link.to"
            :to="link.to"
            class="ds-toptab gap-1.5"
            :aria-current="link.match(route.path) ? 'page' : undefined"
            :aria-label="link.id === 'messages' && unreadMessages > 0 ? `私信（${unreadMessages} 条未读）` : undefined"
          >
            <span>{{ link.label }}</span>
            <span
              v-if="link.id === 'messages' && unreadMessages > 0"
              aria-hidden="true"
              class="px-1.5 min-w-[18px] h-[18px] rounded-full text-[0.6875rem] font-semibold tabular-nums inline-flex items-center justify-center leading-none"
              style="background: var(--ds-color-danger-solid); color: #ffffff"
            >
              {{ unreadMessages > 99 ? '99+' : unreadMessages }}
            </span>
          </RouterLink>
        </nav>
      </div>

      <!-- Right Minimal Utility Icons -->
      <div class="flex items-center gap-1 sm:gap-1.5 shrink-0">
        <Transition name="ds-pop" mode="out-in" @after-enter="onSearchAfterEnter">
          <form
            v-if="searchOpen"
            key="search-form"
            class="flex items-center gap-1.5 h-9 pl-3 pr-1.5 rounded-full border border-[var(--ds-color-border)] max-sm:fixed max-sm:inset-x-3 max-sm:top-2 max-sm:z-50 max-sm:h-10 sm:w-[232px] focus-within:border-[var(--ds-color-focus)] focus-within:ring-2 focus-within:ring-[var(--ds-color-focus-ring)] transition-shadow"
            style="background: var(--ds-color-surface)"
            @submit.prevent="submitSearch"
          >
            <IconSvg name="search" :size="15" class="text-[var(--ds-color-text-3)] shrink-0" />
            <input
              ref="searchInput"
              v-model="searchText"
              type="search"
              aria-label="搜索文章"
              placeholder="搜索文章…"
              class="flex-1 min-w-0 bg-transparent border-0 outline-none text-[0.8125rem] max-sm:text-[16px] text-[var(--ds-color-text)]"
              @keydown.esc="onSearchEsc"
            />
            <button
              type="button"
              class="w-8 h-8 rounded-full inline-flex items-center justify-center border-0 bg-transparent text-[var(--ds-color-text-3)] hover:bg-[var(--ds-color-surface-soft)] hover:text-[var(--ds-color-text)] cursor-pointer transition-colors"
              aria-label="关闭搜索"
              @click="clearSearch"
            >
              <IconSvg name="x" :size="13" />
            </button>
          </form>
          <button
            v-else
            key="search-trigger"
            type="button"
            class="ds-btn ds-btn--ghost !rounded-full !w-9 !h-9 !p-0"
            title="搜索"
            aria-label="搜索"
            @click="openSearch"
          >
            <IconSvg name="search" :size="18" />
          </button>
        </Transition>

        <RouterLink
          to="/saved"
          class="ds-btn ds-btn--ghost !rounded-full !w-9 !h-9 !p-0 no-underline !hidden md:!inline-flex"
          title="收藏"
          aria-label="收藏"
        >
          <IconSvg name="bookmark" :size="18" />
        </RouterLink>

        <div ref="notifRef" class="relative">
          <button
            ref="notifBtnRef"
            type="button"
            class="relative ds-btn ds-btn--ghost !rounded-full !w-9 !h-9 !p-0"
            :title="unreadNotifications > 0 ? `通知（${unreadNotifications} 条未读）` : '通知'"
            :aria-label="unreadNotifications > 0 ? `通知（${unreadNotifications} 条未读）` : '通知'"
            :aria-expanded="notifOpen"
            aria-haspopup="menu"
            aria-controls="topbar-notif-menu"
            @click="toggleNotifications"
          >
            <IconSvg name="bell" :size="18" />
            <Transition name="ds-pop">
              <span
                v-if="unreadNotifications > 0"
                aria-hidden="true"
                class="absolute top-1.5 right-1.5 w-2 h-2 rounded-full"
                style="background: var(--ds-color-danger-solid)"
              />
            </Transition>
          </button>

          <Transition name="ds-pop">
            <div
              v-if="notifOpen"
              id="topbar-notif-menu"
              role="menu"
              aria-label="通知"
              class="ds-popover absolute right-0 mt-2 w-[310px] max-w-[calc(100vw-24px)] rounded-[var(--ds-radius-lg)] overflow-hidden z-50 max-sm:fixed max-sm:inset-x-3 max-sm:top-14 max-sm:mt-0 max-sm:w-auto max-sm:max-w-none"
            >
            <div class="px-3.5 py-2.5 border-b border-[var(--ds-color-border)] flex items-center justify-between">
              <span class="text-[0.875rem] font-semibold">通知</span>
              <button
                v-if="unreadNotifications > 0"
                type="button"
                class="text-[0.75rem] border-0 bg-transparent text-[var(--ds-color-brand-text)] cursor-pointer"
                @click="markAllNotificationsRead"
              >
                全部已读
              </button>
            </div>
            <div class="max-h-[320px] overflow-y-auto">
              <Transition name="ds-fade" mode="out-in">
                <div v-if="notifLoading" key="notif-loading" class="p-6 text-center text-[0.8125rem] text-[var(--ds-color-text-3)]">
                  加载中…
                </div>
                <div v-else-if="notifError" key="notif-error" class="p-5 text-center flex flex-col items-center gap-2">
                  <span class="text-[0.8125rem] text-[var(--ds-color-danger)]">{{ notifError }}</span>
                  <button type="button" class="ds-btn ds-btn--sm" @click="loadNotifications">重试</button>
                </div>
                <div v-else-if="!notifItems.length" key="notif-empty" class="p-6 text-center text-[0.8125rem] text-[var(--ds-color-text-3)]">
                  暂无通知
                </div>
                <div v-else key="notif-list" class="divide-y divide-[var(--ds-color-border)]">
                  <button
                    v-for="n in notifItems"
                    :key="n.id"
                    type="button"
                    role="menuitem"
                    class="w-full px-3.5 py-2.5 border-0 text-left flex flex-col gap-0.5 cursor-pointer transition-colors hover:bg-[var(--ds-color-surface-soft)]"
                    :class="n.isRead ? 'bg-transparent' : 'bg-[var(--ds-color-brand-soft)]'"
                    @click="openNotification(n)"
                  >
                    <div class="flex items-center justify-between gap-2">
                      <span class="text-[0.8125rem] font-semibold text-[var(--ds-color-text)] truncate">{{ n.title }}</span>
                      <span class="text-[0.75rem] text-[var(--ds-color-text-3)] tabular-nums shrink-0">{{ formatRelativeTime(n.createdAt) }}</span>
                    </div>
                    <span v-if="n.body" class="text-[0.75rem] text-[var(--ds-color-text-3)] line-clamp-2">{{ n.body }}</span>
                  </button>
                </div>
              </Transition>
            </div>
            </div>
          </Transition>
        </div>

        <button
          type="button"
          class="ds-btn ds-btn--ghost !rounded-full !w-9 !h-9 !p-0 !hidden md:!inline-flex"
          :title="themeLabel"
          :aria-label="themeLabel"
          @click="prefs.cycleTheme($event)"
        >
          <Transition name="ds-icon-swap" mode="out-in">
            <IconSvg :key="themeIcon" :name="themeIcon" :size="18" />
          </Transition>
        </button>

        <button
          type="button"
          class="ds-btn ds-btn--ghost !rounded-full !w-9 !h-9 !p-0 !hidden md:!inline-flex"
          title="快捷反馈问题"
          aria-label="快捷反馈问题"
          @click="openFeedback"
        >
          <IconSvg name="bug" :size="18" />
        </button>

        <RouterLink
          to="/compose"
          class="ds-btn ds-btn--ghost !rounded-full !w-9 !h-9 !p-0 no-underline !hidden md:!inline-flex"
          title="发帖"
          aria-label="发帖"
        >
          <IconSvg name="pen" :size="18" />
        </RouterLink>

        <Transition name="ds-pop">
          <RouterLink
            v-if="auth.canAdmin('overview')"
            to="/admin"
            class="ds-btn ds-btn--ghost !rounded-full !w-9 !h-9 !p-0 no-underline !hidden md:!inline-flex"
            title="管理后台"
            aria-label="管理后台"
          >
            <IconSvg name="shield" :size="18" />
          </RouterLink>
        </Transition>

        <!-- Mobile-only "more" sheet: everything that used to crowd the phone topbar / tab bar -->
        <div ref="moreRef" class="relative md:!hidden">
          <button
            ref="moreBtnRef"
            type="button"
            class="ds-btn ds-btn--ghost !rounded-full !w-9 !h-9 !p-0"
            title="更多"
            aria-label="更多"
            :aria-expanded="moreOpen"
            aria-haspopup="menu"
            aria-controls="topbar-more-menu"
            @click="moreOpen = !moreOpen"
          >
            <IconSvg name="more" :size="18" />
          </button>

          <Transition name="ds-pop">
            <div
              v-if="moreOpen"
              id="topbar-more-menu"
              role="menu"
              aria-label="更多"
              class="ds-popover absolute right-0 mt-2 w-[216px] max-w-[calc(100vw-24px)] rounded-[var(--ds-radius-lg)] overflow-hidden z-50 py-1"
            >
              <RouterLink
                v-for="item in moreLinks"
                :key="item.id"
                :to="item.to"
                role="menuitem"
                class="flex items-center gap-2.5 px-3.5 py-2.5 text-[0.875rem] no-underline text-[var(--ds-color-text)] hover:bg-[var(--ds-color-surface-soft)] transition-colors"
                :aria-current="item.match(route.path) ? 'page' : undefined"
                @click="closeMore"
              >
                <IconSvg :name="item.icon" :size="18" class="text-[var(--ds-color-text-3)]" />
                <span>{{ item.label }}</span>
              </RouterLink>

              <div class="my-1 h-px" style="background: var(--ds-color-border)" aria-hidden="true" />

              <button
                type="button"
                role="menuitem"
                class="w-full flex items-center gap-2.5 px-3.5 py-2.5 text-[0.875rem] border-0 bg-transparent text-left text-[var(--ds-color-text)] hover:bg-[var(--ds-color-surface-soft)] cursor-pointer transition-colors"
                @click="closeMore(); prefs.cycleTheme($event)"
              >
                <IconSvg :name="themeIcon" :size="18" class="text-[var(--ds-color-text-3)]" />
                <span>切换主题</span>
              </button>
              <button
                type="button"
                role="menuitem"
                class="w-full flex items-center gap-2.5 px-3.5 py-2.5 text-[0.875rem] border-0 bg-transparent text-left text-[var(--ds-color-text)] hover:bg-[var(--ds-color-surface-soft)] cursor-pointer transition-colors"
                @click="closeMore(); openFeedback()"
              >
                <IconSvg name="bug" :size="18" class="text-[var(--ds-color-text-3)]" />
                <span>快捷反馈问题</span>
              </button>
            </div>
          </Transition>
        </div>

        <Transition name="ds-fade" mode="out-in">
          <RouterLink
            v-if="auth.isLoggedIn && auth.user"
            key="topbar-avatar"
            to="/me"
            class="ml-1 inline-flex items-center rounded-full no-underline hover:opacity-90 transition-opacity"
            :title="auth.user.name"
            aria-label="个人主页"
          >
            <AvatarBadge
              :name="auth.user.name"
              :avatar-url="auth.user.avatarUrl"
              :role="auth.user.role"
              :level="auth.user.level"
              :name-color="auth.user.nameColor"
              size="md"
            />
          </RouterLink>

          <button
            v-else
            key="topbar-login"
            type="button"
            class="ml-1 ds-btn ds-btn--primary ds-btn--sm"
            @click="auth.openAuthModal('login')"
          >
            登录
          </button>
        </Transition>
      </div>
    </header>

    <!-- Mobile Bottom TabBar (5 tabs max; desktop uses single Topbar nav) -->
    <aside v-if="isMobile" ref="railRef" class="rail" aria-label="主导航">
      <div
        class="rail-indicator"
        aria-hidden="true"
        :style="{
          opacity: railIndicator.visible ? 1 : 0,
          width: `${railIndicator.w}px`,
          height: `${railIndicator.h}px`,
          transform: `translate3d(${railIndicator.x}px, ${railIndicator.y}px, 0)`,
        }"
      />

      <nav class="rail-nav" aria-label="主要导航">
        <RouterLink
          v-for="item in mobileTabItems"
          :key="item.id"
          :to="item.to"
          class="rail-btn"
          :title="item.label"
          :aria-label="item.label"
          :aria-current="item.match(route.path) ? 'page' : undefined"
        >
          <IconSvg :name="item.icon" :size="22" />
          <span class="rail-label">{{ item.label }}</span>
          <span
            v-if="item.id === 'messages' && unreadMessages > 0"
            aria-hidden="true"
            class="absolute top-1.5 left-1/2 ml-[6px] w-2 h-2 rounded-full"
            style="background: var(--ds-color-danger-solid)"
          />
        </RouterLink>
      </nav>
    </aside>

    <!-- Main Workspace -->
    <div class="app-page flex-1">
      <Transition name="ds-expand">
        <div
          v-if="site.setupRequired && route.path !== '/setup'"
          class="max-w-[1160px] mx-auto px-4 sm:px-6 pt-4"
        >
          <div
            class="p-3.5 rounded-[var(--ds-radius-md)] border flex items-center justify-between gap-3 flex-wrap"
            style="background: var(--ds-color-accent-soft); border-color: var(--ds-color-accent)"
          >
            <strong class="text-[0.875rem]">站点尚未初始化</strong>
            <RouterLink to="/setup" class="ds-btn ds-btn--primary ds-btn--sm no-underline">
              初始化
            </RouterLink>
          </div>
        </div>
      </Transition>

      <main class="px-3 sm:px-6 py-4 sm:py-5">
        <Transition name="ds-expand">
          <div
            v-if="softAllowedRoute && !auth.isLoggedIn"
            class="max-w-[1160px] mx-auto mb-4 px-4 py-2.5 rounded-[var(--ds-radius-md)] border flex items-center justify-between gap-3 flex-wrap text-[0.8125rem]"
            style="background: var(--ds-color-brand-soft); border-color: color-mix(in srgb, var(--ds-color-brand) 30%, transparent)"
          >
            <span>登录后可参与互动</span>
            <button type="button" class="ds-btn ds-btn--primary ds-btn--sm" @click="auth.openAuthModal('login')">
              登录
            </button>
          </div>
        </Transition>

        <Transition name="ds-fade" mode="out-in">
          <div
            v-if="shouldBlockByWall"
            key="login-wall"
            class="max-w-[440px] mx-auto my-10 ds-card p-6 sm:p-8 text-center flex flex-col items-center gap-4"
          >
            <img src="/logo.svg" alt="" width="48" height="48" class="rounded-[10px]" />
            <h1 class="text-[1.25rem] font-semibold">{{ site.config.siteName }}</h1>
            <p v-if="site.config.siteIntro" class="text-[0.875rem] text-[var(--ds-color-text-3)] leading-relaxed">
              {{ site.config.siteIntro }}
            </p>
            <div class="flex items-center gap-2.5">
              <button type="button" class="ds-btn ds-btn--primary ds-btn--lg" @click="auth.openAuthModal('login')">
                登录
              </button>
              <button type="button" class="ds-btn ds-btn--lg" @click="auth.openAuthModal('register')">
                注册
              </button>
            </div>
          </div>

          <div v-else key="main-slot">
            <slot />
          </div>
        </Transition>
      </main>
    </div>

    <!-- Floating Circular '+' Compose FAB (Mobile Only; Desktop uses Topbar) -->
    <Transition name="ds-pop">
      <RouterLink
        v-if="showComposeFab"
        to="/compose"
        class="fab-compose md:!hidden"
        title="发帖"
        aria-label="发帖"
      >
        <IconSvg name="plus" :size="24" />
      </RouterLink>
    </Transition>

    <!-- Back to Top Button (Appears after scrolling down) -->
    <Transition name="ds-pop">
      <button
        v-if="showBackTop"
        type="button"
        class="ds-glass back-top fixed right-4 sm:right-5 z-30 w-10 h-10 rounded-full inline-flex items-center justify-center cursor-pointer transition-all hover:-translate-y-0.5 active:scale-95"
        :class="route.path === '/compose' ? 'back-top--compose' : ''"
        style="color: var(--ds-color-text-2)"
        title="回到顶部"
        aria-label="回到顶部"
        @click="scrollToTop"
      >
        <IconSvg name="arrow-up" :size="18" />
      </button>
    </Transition>

    <AuthModal v-if="authModalMounted" />
    <FeedbackModal v-if="feedbackMounted" :open="feedbackOpen" @close="feedbackOpen = false" />
    <DmPopupHost />
    <ToastHost />
  </div>
</template>

<style scoped>
.back-top {
  bottom: 28px;
}
@media (max-width: 767px) {
  .back-top {
    bottom: calc(var(--ds-tabbar, 60px) + 72px + env(safe-area-inset-bottom));
  }
  .back-top--compose {
    bottom: calc(var(--ds-tabbar, 60px) + 12px + env(safe-area-inset-bottom));
  }
}

.ds-toptab-group {
  position: relative;
}
.ds-toptab {
  position: relative;
  z-index: 1;
}
.ds-toptab-group.has-indicator .ds-toptab[aria-current='page'],
.ds-toptab-group.has-indicator .ds-toptab[aria-current='page']:hover {
  background: transparent;
  box-shadow: none;
}
.toptab-indicator {
  position: absolute;
  top: 3px;
  left: 0;
  height: 30px;
  z-index: 0;
  pointer-events: none;
  border-radius: var(--ds-radius-pill);
  background: var(--ds-topbar-pill-active);
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.08), inset 0 0.5px 0 var(--ds-topbar-glass-highlight);
  transition: transform 260ms var(--ds-ease),
    width 260ms var(--ds-ease),
    opacity var(--dur-fast) var(--ds-ease);
  will-change: transform, width, opacity;
}
</style>
