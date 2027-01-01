<script setup lang="ts">
import { computed, defineAsyncComponent, nextTick, onMounted, onUnmounted, provide, ref, watch } from 'vue';
import { RouterLink, useRoute, useRouter } from 'vue-router';
import { siteDescription } from '@shared/seo';
import { isPluginEnabled } from '@shared/plugins';
import { prefetchRouteByName } from '@web/router';
import { api, ApiError, type CustomPageItem } from '@web/api/client';
import { useAuthStore } from '@web/stores/auth';
import { usePrefsStore } from '@web/stores/prefs';
import { useSiteStore } from '@web/stores/site';
import { useDmStore } from '@web/stores/dm';
import { searchFocusKey, usePostNavigation } from '@web/composables/usePostNavigation';
import { DESKTOP_QUERY, useMediaQuery } from '@web/composables/useMediaQuery';
import {
  onSystemNotificationClick,
  registerNotificationServiceWorker,
  setupAutoPermissionRequest,
} from '@web/utils/system-notification';
import { formatRelativeTime } from '@web/utils/format';
import { sanitizeInternalPath } from '@web/utils/text';
import IconSvg, { type IconName } from '@web/components/IconSvg.vue';
import CommunityLayout from '@web/components/CommunityLayout.vue';
import { getVisiblePlayLinks, preloadGameAssets } from '@web/installed';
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
const blog = computed(() => site.config.siteMode === 'blog');
watch(() => [site.bootstrapped, blog.value, route.name] as const, ([ready, active, name]) => {
  if (ready && active && (name === 'boards' || name === 'articles')) {
    void router.replace({ path: '/', query: route.query.q ? { q: route.query.q } : {} });
  }
}, { immediate: true });

const { activeBlock, articles, searchQuery, clearSearch: clearSearchQuery } = usePostNavigation();
const composeTo = computed(() => activeBlock.value
  ? { path: '/compose', query: { block: activeBlock.value } }
  : '/compose');
const searchOpen = ref(false);
const searchTrigger = ref<HTMLButtonElement | null>(null);
const mainContent = ref<HTMLElement | null>(null);
const searchInput = ref<HTMLInputElement | null>(null);
const searchText = ref(searchQuery.value);
const searchShortcut = /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘ K' : 'Ctrl K';
const pendingSearch = ref('');
provide(searchFocusKey, { pending: pendingSearch, focusControl: focusSearchControl });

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
  // The menu item disappears. Let either dialog restore focus to the persistent button.
  closeMore();
  moreBtnRef.value?.focus({ preventScroll: true });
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
const notifMarking = ref(false);
let notifSeq = 0;
const notifError = ref('');
const notifItems = ref<Array<{ id: string; title: string; body: string; link: string | null; isRead: boolean; createdAt: string }>>([]);

async function loadNotifications() {
  const seq = ++notifSeq;
  const owner = auth.currentUid;
  const current = () => seq === notifSeq && auth.isLoggedIn && auth.currentUid === owner;
  notifLoading.value = true;
  notifError.value = '';
  try {
    const res = await api.listNotifications();
    if (current()) notifItems.value = res.items || [];
  } catch (err) {
    if (current()) notifError.value = err instanceof Error ? err.message : '加载通知失败';
  } finally {
    if (current()) notifLoading.value = false;
  }
}

async function toggleNotifications() {
  if (!auth.isLoggedIn) {
    auth.openAuthModal('login');
    return;
  }
  closeMore();
  notifOpen.value = !notifOpen.value;
  if (notifOpen.value) {
    void nextTick(() => notifRef.value?.querySelector<HTMLElement>('[role="dialog"]')?.focus({ preventScroll: true }));
    await loadNotifications();
  }
}

async function markAllNotificationsRead() {
  if (notifMarking.value || notifLoading.value || !auth.isLoggedIn) return;
  const owner = auth.currentUid;
  const current = () => auth.isLoggedIn && auth.currentUid === owner;
  notifMarking.value = true;
  try {
    await api.markNotificationsRead();
    if (!current()) return;
    ++notifSeq;
    notifLoading.value = false;
    site.syncUnreadCounts(site.unreadMessages, 0);
    notifItems.value = notifItems.value.map(n => ({ ...n, isRead: true }));
    dm.dismissAll();
    if (notifOpen.value) notifBtnRef.value?.focus({ preventScroll: true });
  } catch (err) {
    if (current()) site.notify(err instanceof Error ? err.message : '标记已读失败', 'error');
  } finally {
    if (current()) notifMarking.value = false;
  }
}

function openNotification(n: { id: string; link: string | null; isRead: boolean }) {
  if (!n.isRead) {
    n.isRead = true;
    dm.dismiss(n.id);
    void dm.markRead(n.id).then(ok => {
      if (!ok) n.isRead = false;
    });
  }
  notifOpen.value = false;
  if (n.link) void router.push(sanitizeInternalPath(n.link, '/messages'));
  else notifBtnRef.value?.focus({ preventScroll: true });
}

const softAllowedRoute = computed(
  () =>
    site.config.loginWall === 'soft' &&
    (route.path.startsWith('/post/') ||
      route.path.startsWith('/messages') ||
      (isPluginEnabled(site.config, 'toys') && route.path.startsWith('/toys')) ||
      (isPluginEnabled(site.config, 'game') && route.path.startsWith('/game')))
);

const shouldBlockByWall = computed(
  () =>
    site.wallBlocked &&
    !auth.isLoggedIn &&
    route.path !== '/setup' &&
    route.name !== 'privacy' && route.name !== 'guidelines' &&
    !softAllowedRoute.value
);

watch(
  () => [route.path, searchQuery.value] as const,
  ([, q]) => {
    pendingSearch.value = '';
    searchText.value = q;
    searchOpen.value = false;
  }
);

watch(
  () => [route.hash, route.query.invite, site.bootstrapped, auth.isLoggedIn] as const,
  ([hash, legacyInvite, bootstrapped, loggedIn]) => {
    // New links keep the code out of HTTP requests. Accept existing query links too.
    const fromHash = hash.startsWith('#invite=');
    if (!bootstrapped || (!fromHash && legacyInvite === undefined)) return;
    const raw = fromHash ? hash.slice('#invite='.length) : legacyInvite;
    const code = typeof raw === 'string' ? raw.trim() : '';
    const nextQuery = { ...route.query };
    delete nextQuery.invite;
    void router.replace({ path: route.path, query: nextQuery, hash: fromHash ? '' : hash });
    if (loggedIn || !site.isPluginEnabled('invites')) return;
    if (!/^[a-z0-9_-]{1,128}$/i.test(code)) {
      site.notify('邀请链接无效', 'warning');
      return;
    }
    auth.pendingInviteCode = code.toUpperCase();
    auth.openAuthModal('register');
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

function prefetchGameEntry() {
  if (!site.isPluginEnabled('game')) return;
  prefetchRouteByName('game');
  preloadGameAssets();
}

const desktop = useMediaQuery(DESKTOP_QUERY);
const isMobile = computed(() => !desktop.value);
function prefetchPlayLink(id: string) {
  if (id === 'game') prefetchGameEntry();
}
const visiblePlayLinks = computed(() => blog.value ? [] : getVisiblePlayLinks(site.config));

const mobileTabItems: NavItem[] = [
  { id: 'feed', label: '首页', to: '/', icon: 'home', match: (p) => p === '/' || p.startsWith('/post/') || (p === '/articles' && !route.query.block) },
  { id: 'boards', label: '板块', to: '/boards', icon: 'grid', match: (p) => p === '/boards' || (p === '/articles' && Boolean(route.query.block)) },
  { id: 'messages', label: '私信', to: '/messages', icon: 'mail', match: (p) => p.startsWith('/messages') },
  { id: 'me', label: '我的', to: '/me', icon: 'user', match: (p) => p === '/me' },
];

const navTabs = computed(() => mobileTabItems.filter(item => !blog.value || item.id !== 'boards'));
const topLinks = computed(() => navTabs.value.filter(item => item.id !== 'me'));
const mobileChat = computed(() => isMobile.value && route.name === 'messages' && !shouldBlockByWall.value);
// On phones conversation, reading and writing views own their top action bar.
const ownHeader = computed(() => mobileChat.value || (
  isMobile.value && !shouldBlockByWall.value &&
  (route.name === 'post-detail' || (route.name === 'compose' && auth.isLoggedIn))
));
const communityPage = computed(() => ['feed', 'boards', 'articles', 'post-detail', 'saved', 'credits', 'tags', 'tag-detail', 'archives', 'series', 'custom-page'].includes(String(route.name)));
const skipTarget = computed(() => communityPage.value && !blog.value && !shouldBlockByWall.value
  ? '#community-content' : '#main-content');

function skipToContent() {
  const content = mainContent.value?.querySelector<HTMLElement>(skipTarget.value) ?? mainContent.value;
  content?.focus({ preventScroll: true });
  content?.scrollIntoView({ block: 'start' });
}

const wide = useMediaQuery('(min-width: 1280px)');
const workspace = computed(() => !blog.value && wide.value && communityPage.value && !shouldBlockByWall.value);
const flatPage = computed(() => communityPage.value || route.path.startsWith('/toys/') || ['compose', 'me', 'messages', 'toys', 'privacy', 'guidelines'].includes(String(route.name)));

const navCustomPages = ref<CustomPageItem[]>([]);
let navPagesSeq = 0;
let shellUnmounted = false;

function loadNavCustomPages() {
  const seq = ++navPagesSeq;
  if (site.wallBlocked || (!auth.isLoggedIn && site.config.loginWall !== 'none')) {
    navCustomPages.value = [];
    return;
  }
  if (typeof api.listPages !== 'function') return;
  void api.listPages().then((res) => {
    if (shellUnmounted || seq !== navPagesSeq) return;
    navCustomPages.value = res.pages || [];
  }).catch((err) => {
    if (!shellUnmounted && seq === navPagesSeq && err instanceof ApiError && err.code === 'LOGIN_WALL_REQUIRED') {
      navCustomPages.value = [];
    }
  });
}

watch(
  [() => auth.isLoggedIn, () => site.wallBlocked, () => site.config.loginWall],
  loadNavCustomPages,
  { immediate: true }
);
const customNavLinks = computed(() => {
  const fromConfig = Array.isArray(site.config.customNavLinks) ? site.config.customNavLinks : [];
  const fromPages = navCustomPages.value
    .filter((p) => p.showInNav !== false)
    .map((p) => ({
      id: `page-${p.id}`,
      label: p.title,
      url: `/page/${p.slug}`,
      newTab: false,
    }));
  return [...fromPages, ...fromConfig];
});

const moreLinks = computed<NavItem[]>(() => {
  const list: NavItem[] = [];
  const directLinks = route.name === 'boards' || (route.name === 'feed' && !searchQuery.value);
  if (isMobile.value && (!directLinks || shouldBlockByWall.value)) {
    list.push(...visiblePlayLinks.value);
  }
  if (!workspace.value) {
    list.push({ id: 'saved', label: '收藏', to: '/saved', icon: 'bookmark', match: (p) => p === '/saved' });
  }
  list.push(
    { id: 'tags', label: '标签', to: '/tags', icon: 'flag', match: (p) => p.startsWith('/tags') },
    { id: 'archives', label: '归档', to: '/archives', icon: 'calendar', match: (p) => p === '/archives' },
    { id: 'series', label: '专题', to: '/series', icon: 'article', match: (p) => p === '/series' },
  );
  for (const nav of customNavLinks.value) {
    if (nav.url.startsWith('/') && !nav.newTab) {
      list.push({
        id: nav.id,
        label: nav.label,
        to: nav.url,
        icon: 'article',
        match: (p) => p === nav.url,
      });
    }
  }
  list.push({ id: 'credits', label: '鸣谢', to: '/credits', icon: 'award', match: (p) => p === '/credits' });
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

const externalNavLinks = computed(() =>
  customNavLinks.value.filter((n) => !n.url.startsWith('/') || n.newTab)
);
const headerNavLinks = computed(() => blog.value ? customNavLinks.value : externalNavLinks.value);
const customNav = ref<HTMLElement | null>(null);

// Keep the unshown links measurable when fonts, search or the available width change.
// All custom destinations remain available in the More menu.
watch([customNav, headerNavLinks], ([nav], _, cleanup) => {
  if (!nav || typeof ResizeObserver === 'undefined') return;
  const links = Array.from(nav.querySelectorAll('a'));
  const observer = new ResizeObserver(() => {
    const edge = nav.getBoundingClientRect().right;
    const firstHidden = links.findIndex(link => link.getBoundingClientRect().right > edge);
    links.forEach((link, index) => {
      const fits = firstHidden < 0 || index < firstHidden;
      if (!fits && link === document.activeElement) moreBtnRef.value?.focus({ preventScroll: true });
      link.toggleAttribute('data-fits', fits);
    });
  });
  observer.observe(nav);
  links.forEach(link => observer.observe(link));
  cleanup(() => observer.disconnect());
}, { flush: 'post' });

const moreOpen = ref(false);
const moreRef = ref<HTMLElement | null>(null);
const moreBtnRef = ref<HTMLButtonElement | null>(null);

async function toggleMore() {
  notifOpen.value = false;
  moreOpen.value = !moreOpen.value;
  if (!moreOpen.value) return;
  await nextTick();
  moreRef.value?.querySelector<HTMLElement>('[role=menuitem]')?.focus({ preventScroll: true });
}

function moveMenuFocus(event: KeyboardEvent) {
  const items = moreRef.value?.querySelectorAll<HTMLElement>('[role=menuitem]');
  if (!items?.length) return;
  const index = Array.from(items).findIndex(item => item === document.activeElement);
  const increment = event.key === 'ArrowDown' ? 1 : -1;
  items[(index + increment + items.length) % items.length]?.focus();
}

function closeMore() {
  moreOpen.value = false;
}

const themeIcon = computed<IconName>(() => (prefs.themePref === 'dark' ? 'sun' : 'moon'));
const themeLabel = computed(() =>
  prefs.themePref === 'dark' ? '切换到浅色模式' : '切换到深色模式'
);

const showBackTop = ref(false);

function onWindowScroll() {
  const y = window.scrollY || 0;
  showBackTop.value = y > 480;
}

function scrollToTop() {
  const reduced =
    document.documentElement.getAttribute('data-motion') === 'reduce' ||
    window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  window.scrollTo({ top: 0, behavior: reduced ? 'auto' : 'smooth' });
}

function openSearch() {
  if (ownHeader.value) return;
  pendingSearch.value = '';
  closeMore();
  notifOpen.value = false;
  if (!workspace.value) searchOpen.value = true;
  void nextTick(() => searchInput.value?.focus({ preventScroll: true }));
}

async function submitSearch() {
  const q = searchText.value.trim();
  if (!q) return cancelSearch();
  searchText.value = q;
  await router.push(articles(activeBlock.value, q));
  if (searchQuery.value !== q || shouldBlockByWall.value) return;
  searchOpen.value = false;
  // The page transition may mount the results after router.push resolves.
  pendingSearch.value = q;
}

function focusSearchControl() {
  void nextTick(() => (workspace.value ? searchInput : searchTrigger).value?.focus({ preventScroll: true }));
}

function cancelSearch() {
  searchText.value = searchQuery.value;
  searchOpen.value = false;
  focusSearchControl();
}

function clearSearch() {
  searchText.value = '';
  searchOpen.value = false;
  void clearSearchQuery();
  focusSearchControl();
}

function escapeSearch(e: KeyboardEvent) {
  if (e.isComposing) return;
  e.preventDefault();
  cancelSearch();
}

function onGlobalKeydown(e: KeyboardEvent) {
  if (e.defaultPrevented || e.isComposing) return;
  if (e.key === 'Escape' && (notifOpen.value || moreOpen.value)) {
    const returnTo = notifOpen.value ? notifBtnRef.value : moreBtnRef.value;
    notifOpen.value = false;
    moreOpen.value = false;
    void nextTick(() => returnTo?.focus());
    return;
  }
  if (ownHeader.value || document.querySelector('[aria-modal="true"]')) {
    return;
  }
  if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'k') {
    e.preventDefault();
    openSearch();
  }
}

function onOutsideInteraction(e: Event) {
  const target = e.target as Node;
  if (pendingSearch.value) pendingSearch.value = '';
  if (searchOpen.value && !workspace.value && searchInput.value?.form &&
      !searchInput.value.form.contains(target) && !searchTrigger.value?.contains(target)) {
    searchOpen.value = false;
    searchText.value = searchQuery.value;
  }
  if (notifOpen.value && notifRef.value && !notifRef.value.contains(target)) {
    notifOpen.value = false;
  }
  if (moreOpen.value && moreRef.value && !moreRef.value.contains(target)) {
    moreOpen.value = false;
  }
}

watch(
  () => [route.fullPath, auth.isLoggedIn, auth.user?.role] as const,
  ([nextPath], [prevPath]) => {
    notifOpen.value = false;
    moreOpen.value = false;
    const leavingOrEnteringMessages =
      nextPath.startsWith('/messages') || Boolean(prevPath?.startsWith('/messages'));
    void site.refreshUnread(leavingOrEnteringMessages);
  },
  { flush: 'post' }
);

watch(isMobile, () => {
  moreOpen.value = false;
});

/* 正在浏览某个会话时不再弹窗打扰 */
dm.setSuppress(
  (peerId: string) => route.path.startsWith('/messages') && String(route.query.peer || '') === peerId
);

let stopAutoPermission: (() => void) | null = null;
let stopNotifClick: (() => void) | null = null;

watch(
  () => auth.isLoggedIn ? auth.currentUid : null,
  (uid) => {
    feedbackOpen.value = false;
    feedbackMounted.value = false;
    ++notifSeq;
    notifItems.value = [];
    notifError.value = '';
    notifOpen.value = notifLoading.value = notifMarking.value = false;
    dm.stop();
    if (uid) {
      dm.start();
      void registerNotificationServiceWorker();
    }
  }
);

onMounted(() => {
  window.addEventListener('keydown', onGlobalKeydown);
  window.addEventListener('pointerdown', onOutsideInteraction);
  window.addEventListener('focusin', onOutsideInteraction);
  window.addEventListener('scroll', onWindowScroll, { passive: true });
  document.addEventListener('visibilitychange', dm.onVisibilityChange);
  onWindowScroll();
  stopNotifClick = onSystemNotificationClick(({ url, notificationId }) => {
    if (notificationId) {
      dm.dismiss(notificationId);
      void dm.markRead(notificationId);
    }
    void router.push(sanitizeInternalPath(url, '/messages'));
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
  shellUnmounted = true;
  ++navPagesSeq;
  ++notifSeq;
  window.removeEventListener('keydown', onGlobalKeydown);
  window.removeEventListener('pointerdown', onOutsideInteraction);
  window.removeEventListener('focusin', onOutsideInteraction);
  window.removeEventListener('scroll', onWindowScroll);
  document.removeEventListener('visibilitychange', dm.onVisibilityChange);
  stopAutoPermission?.();
  stopAutoPermission = null;
  stopNotifClick?.();
  stopNotifClick = null;
  dm.setSuppress(null);
  dm.stop();
});
</script>

<template>
  <div class="min-h-dvh flex flex-col" :class="{ workspace, 'community-shell': communityPage && !shouldBlockByWall, 'blog-shell': blog && communityPage }">
    <a :href="skipTarget" class="skip-link" @click.prevent="skipToContent">跳到正文</a>
    <header v-if="!ownHeader" class="site-header sticky top-0 z-40 h-14 flex items-center justify-between gap-3 border-b border-[var(--ds-color-border)] bg-[var(--ds-color-surface)]">
      <div class="flex items-center gap-3 lg:gap-5 min-w-0" :inert="isMobile && searchOpen">
        <RouterLink to="/" :aria-label="site.config.siteName" class="site-identity flex items-center gap-2 min-w-0 no-underline text-[var(--ds-color-text)]">
          <img src="/logo.svg" alt="" width="28" height="28" class="rounded-[7px] shrink-0" />
          <span class="text-[1rem] font-semibold tracking-[-0.015em] truncate max-w-[116px] sm:max-w-none max-[340px]:hidden">
            {{ site.config.siteName }}
          </span>
        </RouterLink>

        <nav
          v-if="!workspace && !isMobile"
          class="hidden md:inline-flex ds-toptab-group"
          aria-label="顶部导航"
        >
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
          <span v-if="visiblePlayLinks.length" class="play-divider" aria-hidden="true" />
          <RouterLink
            v-for="link in visiblePlayLinks"
            :key="link.id"
            :to="link.to"
            class="ds-toptab play-tab"
            :aria-current="link.match(route.path) ? 'page' : undefined"
            @pointerenter="prefetchPlayLink(link.id)"
            @focus="prefetchPlayLink(link.id)"
          >
            {{ link.label }}
          </RouterLink>
          <template v-if="blog">
            <RouterLink to="/tags" class="ds-toptab play-tab" :aria-current="route.path.startsWith('/tags') ? 'page' : undefined">标签</RouterLink>
            <RouterLink to="/archives" class="ds-toptab play-tab" :aria-current="route.path === '/archives' ? 'page' : undefined">归档</RouterLink>
            <RouterLink to="/series" class="ds-toptab play-tab" :aria-current="route.path === '/series' ? 'page' : undefined">专题</RouterLink>
          </template>
          <div v-if="headerNavLinks.length" ref="customNav" class="custom-nav">
            <template v-for="nav in headerNavLinks" :key="nav.id">
              <a
                v-if="!nav.url.startsWith('/') || nav.newTab"
                :href="nav.url"
                target="_blank"
                rel="noopener noreferrer"
                class="ds-toptab play-tab"
              >
                {{ nav.label }}
              </a>
              <RouterLink
                v-else
                :to="nav.url"
                class="ds-toptab play-tab"
                :aria-current="route.path === nav.url ? 'page' : undefined"
              >
                {{ nav.label }}
              </RouterLink>
            </template>
          </div>
        </nav>
      </div>

      <!-- Right Minimal Utility Icons -->
      <div class="site-actions flex items-center gap-1 sm:gap-1.5 shrink-0">
        <form
          v-if="workspace || searchOpen"
          role="search"
          class="header-search flex items-center gap-1.5 h-9 pl-3 pr-1.5 rounded-[var(--ds-radius-sm)] border border-[var(--ds-color-border)] md:w-[232px] transition-shadow"
          @submit.prevent="submitSearch"
          @keydown.esc.stop="escapeSearch"
        >
          <IconSvg name="search" :size="15" class="text-[var(--ds-color-text-3)] shrink-0" />
          <input
            ref="searchInput"
            v-model="searchText"
            type="search" maxlength="100" enterkeyhint="search"
            aria-keyshortcuts="Control+K Meta+K"
            :aria-label="blog ? '搜索文章' : activeBlock ? '搜索当前板块' : '搜索帖子'"
            :placeholder="blog ? '搜索文章' : activeBlock ? '搜索当前板块' : '搜索帖子'"
            class="flex-1 min-w-0 bg-transparent border-0 outline-none text-[0.8125rem] max-sm:text-[16px] text-[var(--ds-color-text)]"
          />
          <kbd v-if="workspace && !searchText && !searchQuery" aria-hidden="true" class="search-key">{{ searchShortcut }}</kbd>
          <button
            v-else
            type="button"
            class="w-8 h-8 rounded-full inline-flex items-center justify-center border-0 bg-transparent text-[var(--ds-color-text-3)] hover:bg-[var(--ds-color-surface-soft)] hover:text-[var(--ds-color-text)] cursor-pointer transition-colors"
            :aria-label="workspace ? (searchQuery ? '清除搜索' : '清空输入') : '关闭搜索'"
            @click="workspace ? clearSearch() : cancelSearch()"
          >
            <IconSvg name="x" :size="13" />
          </button>
        </form>
        <button
          v-else
          ref="searchTrigger"
          type="button"
          class="ds-btn ds-btn--ghost ds-btn--icon"
          aria-keyshortcuts="Control+K Meta+K"
          title="搜索"
          aria-label="搜索"
          @click="openSearch"
        >
          <IconSvg name="search" :size="20" />
        </button>

        <div v-if="auth.isLoggedIn" ref="notifRef" :inert="isMobile && searchOpen" class="relative">
          <button
            ref="notifBtnRef"
            type="button"
            class="relative ds-btn ds-btn--ghost ds-btn--icon"
            :title="unreadNotifications > 0 ? `通知（${unreadNotifications} 条未读）` : '通知'"
            :aria-label="unreadNotifications > 0 ? `通知（${unreadNotifications} 条未读）` : '通知'"
            :aria-expanded="notifOpen"
            aria-haspopup="dialog"
            aria-controls="topbar-notif-menu"
            @click="toggleNotifications"
          >
            <IconSvg name="bell" :size="20" />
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
              role="dialog" tabindex="-1"
              aria-label="通知"
              class="ds-popover absolute right-0 mt-2 w-[310px] max-w-[calc(100vw-24px)] rounded-[var(--ds-radius-lg)] overflow-hidden z-50 max-sm:fixed max-sm:inset-x-3 max-sm:top-14 max-sm:mt-0 max-sm:w-auto max-sm:max-w-none"
            >
            <div class="px-3.5 py-2.5 border-b border-[var(--ds-color-border)] flex items-center justify-between">
              <span class="text-[0.875rem] font-semibold">通知</span>
              <button
                v-if="unreadNotifications > 0"
                type="button"
                class="text-[0.75rem] border-0 bg-transparent text-[var(--ds-color-brand-text)] cursor-pointer"
                :disabled="notifLoading || notifMarking"
                @click="markAllNotificationsRead"
              >
                全部已读
              </button>
            </div>
            <div class="max-h-[min(320px,calc(100dvh-152px))] overflow-y-auto">
              <Transition name="ds-fade" mode="out-in">
                <div v-if="notifLoading" key="notif-loading" role="status" class="p-6 text-center text-[0.8125rem] text-[var(--ds-color-text-3)]">
                  加载中…
                </div>
                <div v-else-if="notifError" key="notif-error" role="alert" class="p-5 text-center flex flex-col items-center gap-2">
                  <span class="text-[0.8125rem] text-[var(--ds-color-danger)]">{{ notifError }}</span>
                  <button type="button" class="ds-btn ds-btn--sm" @click="loadNotifications">重试</button>
                </div>
                <div v-else-if="!notifItems.length" key="notif-empty" role="status" class="p-6 text-center text-[0.8125rem] text-[var(--ds-color-text-3)]">
                  暂无通知
                </div>
                <div v-else key="notif-list" class="divide-y divide-[var(--ds-color-border)]">
                  <button
                    v-for="n in notifItems"
                    :key="n.id"
                    type="button"
                    :disabled="notifMarking"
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

        <RouterLink
          v-if="(!blog || (auth.isLoggedIn && auth.user?.role === 'super_admin' && (route.name !== 'feed' || !!searchQuery))) && route.name !== 'compose' && (!isMobile || (['/', '/articles', '/saved', '/boards', '/me'].includes(route.path) && !searchOpen))"
          :to="composeTo"
          class="compose-link ds-btn no-underline"
          :class="isMobile ? 'ds-btn--ghost' : 'ds-btn--primary'"
          :title="blog ? '写文章' : '发帖'"
          :aria-label="blog ? '写文章' : '发帖'"
        >
          <IconSvg name="pen" :size="isMobile ? 20 : 16" />
          <span class="hidden md:inline">{{ blog ? '写文章' : '发帖' }}</span>
        </RouterLink>

        <div ref="moreRef" class="relative" :inert="isMobile && searchOpen">
          <button
            ref="moreBtnRef"
            type="button"
            class="ds-btn ds-btn--ghost ds-btn--icon"
            title="更多"
            aria-label="更多"
            :aria-expanded="moreOpen"
            aria-haspopup="menu"
            aria-controls="topbar-more-menu"
            @click="toggleMore"
          >
            <IconSvg name="more" :size="20" />
          </button>

          <Transition name="ds-pop">
            <div
              v-if="moreOpen"
              id="topbar-more-menu"
              @keydown.down.prevent="moveMenuFocus"
              @keydown.up.prevent="moveMenuFocus"
              role="menu"
              aria-label="更多"
              class="ds-popover more-menu absolute right-0 mt-2 w-[216px] max-w-[calc(100vw-24px)] rounded-[var(--ds-radius-lg)] overflow-hidden z-50 py-1"
            >
              <RouterLink
                v-for="item in moreLinks"
                :key="item.id"
                :to="item.to"
                role="menuitem"
                class="flex items-center gap-2.5 px-3.5 py-2.5 text-[0.875rem] no-underline text-[var(--ds-color-text)] hover:bg-[var(--ds-color-surface-soft)] transition-colors"
                :aria-current="item.match(route.path) ? 'page' : 'false'"
                @pointerenter="item.id === 'game' && prefetchGameEntry()"
                @focus="item.id === 'game' && prefetchGameEntry()"
                @click="closeMore"
              >
                <IconSvg :name="item.icon" :size="18" class="text-[var(--ds-color-text-3)]" />
                <span>{{ item.label }}</span>
              </RouterLink>

              <a
                v-for="nav in externalNavLinks"
                :key="nav.id"
                :href="nav.url"
                target="_blank"
                rel="noopener noreferrer"
                role="menuitem"
                class="flex items-center gap-2.5 px-3.5 py-2.5 text-[0.875rem] no-underline text-[var(--ds-color-text)] hover:bg-[var(--ds-color-surface-soft)] transition-colors"
                @click="closeMore"
              >
                <IconSvg name="article" :size="18" class="text-[var(--ds-color-text-3)]" />
                <span>{{ nav.label }}</span>
              </a>

              <div class="my-1 h-px" style="background: var(--ds-color-border)" aria-hidden="true" />

              <button
                type="button"
                role="menuitem"
                class="w-full flex items-center gap-2.5 px-3.5 py-2.5 text-[0.875rem] border-0 bg-transparent text-left text-[var(--ds-color-text)] hover:bg-[var(--ds-color-surface-soft)] cursor-pointer transition-colors"
                @click="closeMore(); prefs.cycleTheme($event)"
              >
                <IconSvg :name="themeIcon" :size="18" class="text-[var(--ds-color-text-3)]" />
                <span>{{ themeLabel }}</span>
              </button>
              <button
                type="button"
                role="menuitem"
                class="w-full flex items-center gap-2.5 px-3.5 py-2.5 text-[0.875rem] border-0 bg-transparent text-left text-[var(--ds-color-text)] hover:bg-[var(--ds-color-surface-soft)] cursor-pointer transition-colors"
                @click="openFeedback"
              >
                <IconSvg name="bug" :size="18" class="text-[var(--ds-color-text-3)]" />
                <span>反馈问题</span>
              </button>
            </div>
          </Transition>
        </div>

        <Transition v-if="!isMobile || !auth.isLoggedIn" name="ds-fade" mode="out-in">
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
            :inert="isMobile && searchOpen"
            type="button"
            class="ml-1 ds-btn ds-btn--sm" :class="isMobile || route.name !== 'compose' ? 'ds-btn--ghost' : 'ds-btn--primary'"
            @click="auth.openAuthModal('login')"
          >
            登录
          </button>
        </Transition>
      </div>
    </header>

    <!-- Compact navigation for phones -->
    <nav v-if="isMobile" class="rail" aria-label="主要导航">
      <RouterLink
        v-for="item in navTabs"
        :key="item.id"
        :to="item.to"
        class="rail-btn"
        :title="item.label"
        :aria-label="item.id === 'messages' && unreadMessages ? '私信，' + unreadMessages + ' 条未读' : item.label"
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

    <!-- Main Workspace -->
    <div class="app-page flex-1" :class="{ 'app-page--flat': flatPage, 'min-h-dvh!': ownHeader }">
      <Transition name="ds-expand">
        <div
          v-if="site.setupRequired && route.path !== '/setup'"
          class="max-w-[var(--ds-workspace-width)] mx-auto px-4 sm:px-6 pt-4"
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

      <main id="main-content" ref="mainContent" tabindex="-1" :class="mobileChat ? '' : flatPage ? 'px-3 md:px-6 md:py-5' : 'px-3 py-4 sm:px-6 sm:py-5'">
        <Transition name="ds-expand">
          <div
            v-if="softAllowedRoute && !auth.isLoggedIn && route.name !== 'messages'"
            class="max-w-[var(--ds-workspace-width)] mx-auto mb-4 px-4 py-2.5 rounded-[var(--ds-radius-md)] border flex items-center justify-between gap-3 flex-wrap text-[0.8125rem]"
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
            class="max-w-[440px] mx-auto my-10 ds-card ds-mobile-guest p-6 sm:p-8 text-center flex flex-col items-center gap-4"
          >
            <img src="/logo.svg" alt="" width="48" height="48" class="rounded-[10px]" />
            <h1 class="text-[1.25rem] font-semibold">{{ site.config.siteName }}</h1>
            <p v-if="site.config.siteIntro" class="text-[0.875rem] text-[var(--ds-color-text-3)] leading-relaxed">
              {{ siteDescription(site.config) }}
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
            <CommunityLayout v-if="communityPage"><slot /></CommunityLayout>
            <slot v-else />
          </div>
        </Transition>
        <footer v-if="(route.name === 'feed' && !workspace) || route.name === 'privacy' || route.name === 'guidelines'"
          class="py-5 text-center text-xs text-[var(--ds-color-text-3)]">
          <p v-if="route.name === 'feed' && !blog && !shouldBlockByWall && site.config.siteIntro"
            class="mx-auto mb-2 max-w-[36rem] px-4 leading-relaxed">{{ siteDescription(site.config) }}</p>
          <RouterLink to="/privacy">隐私政策</RouterLink>
          <span aria-hidden="true"> · </span>
          <RouterLink to="/guidelines">社区规则</RouterLink>
          <template v-if="site.config.loginWall === 'none'">
            <span aria-hidden="true"> · </span>
            <a href="/rss.xml" target="_blank" rel="noopener">RSS</a>
          </template>
        </footer>
      </main>
    </div>

    <!-- Back to Top Button (Appears after scrolling down) -->
    <Transition name="ds-pop">
      <button
        v-if="showBackTop && !isMobile"
        type="button"
        class="ds-popover back-top fixed right-4 sm:right-5 z-30 w-10 h-10 rounded-full inline-flex items-center justify-center cursor-pointer transition-transform active:scale-95"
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
#main-content:focus { outline: 2px solid var(--ds-color-focus); outline-offset: -2px; }
.community-shell {
  --reading-width: 812px;
  --aside-width: clamp(240px, 22vw, 268px);
  --workspace-gap: clamp(20px, 2.35vw, 36px);
}
.blog-shell { background: var(--ds-color-surface); }
.community-shell:not(.blog-shell) .site-identity span {
  color: var(--ds-color-brand-text);
  font-weight: var(--td-font-weight-semibold);
  letter-spacing: 0;
}
.workspace {
  --nav-width: clamp(184px, 14.5vw, 204px);
  --shell-width: calc(var(--nav-width) + var(--workspace-gap) + var(--reading-width));
  --page-inset: max(24px, (100% - var(--shell-width)) / 2);
}
.workspace:has(.community--with-aside) {
  --shell-width: min(var(--ds-workspace-width), calc(var(--nav-width) + var(--reading-width) + var(--aside-width) + 2 * var(--workspace-gap)));
}
.workspace .site-header {
  display: grid;
  grid-template-columns: var(--nav-width) minmax(0, 1fr);
  gap: var(--workspace-gap);
  padding-inline: var(--page-inset);
}
.workspace .site-identity { gap: 10px; padding-inline-start: 10px; }
.workspace .site-identity span { font-size: var(--td-font-size-title-large); }
.workspace .header-search {
  position: static;
  width: min(50%, 416px);
  height: var(--ds-control-md);
  margin-right: auto;
  padding-inline: 12px 8px;
  background: var(--ds-color-surface-soft);
  border-color: transparent;
  border-radius: var(--ds-radius-control);
  box-shadow: none;
}
.workspace .header-search:focus-within { background: var(--ds-color-surface); }
.workspace .header-search input { font-size: var(--ds-text-sm); }
.header-search input::placeholder { color: var(--ds-color-muted); opacity: 1; }
.header-search { background: var(--ds-color-surface); }
.header-search input:focus-visible { outline: none; }
.header-search input::-webkit-search-cancel-button { display: none; }
.site-header .header-search:focus-within {
  border-color: var(--ds-color-focus);
  box-shadow: 0 0 0 2px var(--ds-color-brand-soft);
}
.header-search:focus-within .search-key { visibility: hidden; }
.search-key {
  display: grid;
  place-items: center;
  padding-inline: 5px;
  white-space: nowrap;
  height: 20px;
  color: var(--ds-color-muted);
  font: 12px var(--ds-mono);
  border: 1px solid var(--ds-color-border);
  border-radius: 4px;
}
.workspace .app-page > main {
  padding-inline: var(--page-inset);
}
.community-shell:not(.blog-shell) .app-page > main:has(.post-stream, .board-directory) { padding-top: 0; }

.site-header {
  padding-inline: max(12px, (100% - var(--ds-workspace-width)) / 2);
}
@media (min-width: 640px) {
  .site-header {
    padding-inline: max(24px, (100% - var(--ds-workspace-width)) / 2);
  }
}
.back-top {
  bottom: 28px;
}
.site-header:has(.ds-toptab-group) .site-identity {
  flex: none;
  max-width: min(18vw, 18rem);
}
.ds-toptab-group { min-width: 0; }
.custom-nav {
  display: flex;
  min-width: 0;
  gap: inherit;
  overflow: clip;
}
.custom-nav a { flex: none; }
.custom-nav a:not([data-fits]) { visibility: hidden; }
.custom-nav a:focus-visible { outline-offset: -3px; }
.play-divider {
  height: 16px;
  margin-inline: 6px;
  border-left: 1px solid var(--ds-color-border-hover);
}
.play-tab {
  font-size: var(--ds-text-sm);
  padding-inline: 11px;
}
.play-tab:not(:hover):not([aria-current]) {
  color: var(--ds-color-muted);
}
.more-menu {
  max-height: calc(100dvh - 76px - env(safe-area-inset-bottom));
  overflow-y: auto;
}
.more-menu [role="menuitem"] > svg { flex: none; }
.more-menu [role="menuitem"] > span { overflow-wrap: anywhere; }
.more-menu [aria-current="page"] {
  color: var(--ds-color-brand-strong);
  background: var(--ds-color-brand-soft);
}
.site-actions .ds-btn--icon[aria-expanded="true"] {
  background: var(--ds-color-brand-soft);
  color: var(--ds-color-brand-strong);
}
@media (min-width: 48rem) {
  .compose-link { order: 1; margin-inline: 6px 2px; }
  .site-actions > :last-child { order: 2; }
  .site-actions > :last-child:is(button) { font-size: var(--ds-text-sm); color: var(--ds-color-text); }
  .site-actions > :last-child:is(.ds-btn--primary) { color: var(--ds-color-on-brand); }
}
@media (min-width: 48rem) and (max-width: 1279px) {
  .header-search {
    position: absolute;
    top: calc(100% + 4px);
    right: 24px;
    box-shadow: var(--ds-shadow-pop);
  }
}
@media (width < 48rem) {
  .site-header { gap: 6px; height: 56px; padding-inline: 16px 8px; }
  .site-actions { gap: 0; }
  .site-actions .header-search { border: 1px solid var(--ds-color-border); }
  .site-actions .ds-btn--ghost { color: var(--ds-color-text-2); }
  .site-actions .compose-link { padding: 0; color: var(--ds-color-brand-text); }
  .site-actions .more-menu { position: fixed; top: 52px; right: 12px; }
  .site-actions .header-search { position: absolute; inset: 6px 12px; width: auto; height: 44px; z-index: 2; }
  .header-search input { font-size: 16px; }
  .site-actions .compose-link { background: var(--ds-color-brand-soft); border-radius: var(--ds-radius-md); }
  .site-actions .compose-link:active { background: var(--ds-color-surface-sink); }
  .site-actions > .ds-btn--ghost:not(.compose-link) { padding-inline: 4px; color: var(--ds-color-brand-text); }
  .site-actions :is(.ds-btn, a, button):not([role="menuitem"]) {
    min-width: 44px;
    min-height: 44px;
    margin-left: 0;
    justify-content: center;
  }
  .site-actions [role="menuitem"] { min-height: 44px; }
  .site-header > div:first-child { overflow: hidden; }
  .site-header > div:first-child > a { gap: 5px; min-height: 44px; min-width: 44px; }
}
@media (min-width: 48rem) and (max-width: 919px) {
  .ds-toptab-group .ds-toptab { padding-inline: 6px; }
}
</style>
