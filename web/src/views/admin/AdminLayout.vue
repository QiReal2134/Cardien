<script setup lang="ts">
// IMPORTANT: TDesign base stylesheet is imported ONLY inside the lazy-loaded /admin chunk,
// keeping the foreground bundle 100% free of TDesign CSS & JS!
import 'tdesign-vue-next/es/style/index.css';

import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue';
import { RouterLink, RouterView, useRoute, useRouter } from 'vue-router';
import type { AdminCapKey } from '@shared/permissions';
import { useAuthStore } from '@web/stores/auth';
import { usePrefsStore } from '@web/stores/prefs';
import { useSiteStore } from '@web/stores/site';
import ToastHost from '@web/components/ToastHost.vue';
import AuthModal from '@web/components/AuthModal.vue';
import AvatarBadge from '@web/components/AvatarBadge.vue';

interface AdminNavItem {
  to: string;
  label: string;
  cap: AdminCapKey;
}

const route = useRoute();
const router = useRouter();
const auth = useAuthStore();
const prefs = usePrefsStore();
const site = useSiteStore();

const mobileMenuOpen = ref(false);
const mobileMenuRef = ref<HTMLElement | null>(null);
const sidebarNavRef = ref<HTMLElement | null>(null);
const pillTop = ref(0);
const pillHeight = ref(0);
const pillVisible = ref(false);
const pillAnimated = ref(false);
let sidebarResizeObserver: ResizeObserver | null = null;

function updateNavPill(animate = true) {
  const nav = sidebarNavRef.value;
  if (!nav) {
    pillVisible.value = false;
    return;
  }
  const activeEl = nav.querySelector<HTMLElement>('[data-active="true"]');
  if (!activeEl || activeEl.offsetHeight === 0) {
    pillVisible.value = false;
    return;
  }
  pillAnimated.value = animate && pillVisible.value;
  pillTop.value = activeEl.offsetTop;
  pillHeight.value = activeEl.offsetHeight;
  pillVisible.value = true;
}

const pillStyle = computed(() => ({
  transform: `translate3d(0, ${pillTop.value}px, 0)`,
  height: `${pillHeight.value}px`,
  opacity: pillVisible.value ? 1 : 0,
  transition: pillAnimated.value
    ? 'transform 240ms cubic-bezier(0.22, 1, 0.36, 1), height 240ms cubic-bezier(0.22, 1, 0.36, 1), opacity 180ms cubic-bezier(0.22, 1, 0.36, 1)'
    : 'none',
}));

function onAdminKeydown(e: KeyboardEvent) {
  if (e.key === 'Escape' && mobileMenuOpen.value) {
    mobileMenuOpen.value = false;
  }
}

function onAdminPointerDown(e: PointerEvent) {
  if (mobileMenuOpen.value && mobileMenuRef.value && !mobileMenuRef.value.contains(e.target as Node)) {
    mobileMenuOpen.value = false;
  }
}

watch(
  () => route.fullPath,
  () => {
    mobileMenuOpen.value = false;
  }
);

onMounted(() => {
  window.addEventListener('keydown', onAdminKeydown);
  window.addEventListener('pointerdown', onAdminPointerDown);
  void nextTick(() => updateNavPill(false));
  if (typeof ResizeObserver !== 'undefined' && sidebarNavRef.value) {
    sidebarResizeObserver = new ResizeObserver(() => {
      updateNavPill(false);
    });
    sidebarResizeObserver.observe(sidebarNavRef.value);
  }
});

onUnmounted(() => {
  window.removeEventListener('keydown', onAdminKeydown);
  window.removeEventListener('pointerdown', onAdminPointerDown);
  sidebarResizeObserver?.disconnect();
  sidebarResizeObserver = null;
});

// Every tab strictly gated by unified `@shared/permissions` `canAdminCap` (fixes P1-8!)
const allTabs: AdminNavItem[] = [
  { to: '/admin/overview', label: '概览', cap: 'overview' },
  { to: '/admin/review', label: '内容审核', cap: 'moderatePost' },
  { to: '/admin/words', label: '违禁词', cap: 'forbiddenWords' },
  { to: '/admin/users', label: '用户', cap: 'manageUsers' },
  { to: '/admin/titles', label: '称号库', cap: 'manageTitles' },
  { to: '/admin/config', label: '站点配置', cap: 'manageConfig' },
  { to: '/admin/blocks', label: '板块', cap: 'manageBlocks' },
];

const visibleTabs = computed(() =>
  allTabs.filter((tab) => auth.canAdmin(tab.cap))
);

const currentTab = computed(() =>
  allTabs.find((tab) => route.path.startsWith(tab.to)) ?? visibleTabs.value[0]
);

const hasCurrentRouteCap = computed(() => {
  const cap = route.meta.adminCap as AdminCapKey | undefined;
  return cap ? auth.canAdmin(cap) : auth.canAdmin('overview');
});

const roleLabel = computed(() => {
  if (auth.user?.role === 'super_admin') return '站长 (SuperAdmin)';
  if (auth.user?.role === 'admin') return '管理员 (Admin)';
  return '普通用户 (User)';
});

watch(
  [() => auth.isLoggedIn, () => route.path, hasCurrentRouteCap],
  ([loggedIn, path, allowed]) => {
    if (loggedIn && auth.canAdmin('overview') && !allowed && path !== '/admin/overview') {
      void router.replace('/admin/overview');
    }
  },
  { immediate: true }
);

watch(
  [() => route.path, () => visibleTabs.value.length],
  () => {
    void nextTick(() => updateNavPill(true));
  }
);
</script>

<template>
  <div class="min-h-dvh flex" style="background: var(--ds-color-bg); color: var(--ds-color-text)">
    <!-- Desktop Sidebar (Functional Layer Liquid Glass) -->
    <aside
      class="ds-glass hidden md:flex w-[232px] shrink-0 flex-col !border-0 !border-r !border-[var(--ds-glass-border)] !rounded-none !shadow-none p-4 gap-3 sticky top-0 h-dvh"
    >
      <RouterLink to="/" class="flex items-center gap-2.5 px-2 py-1 no-underline text-[var(--ds-color-text)]">
        <img src="/logo.svg" alt="" width="30" height="30" class="rounded-[6px]" />
        <div class="min-w-0">
          <div class="text-[0.875rem] font-semibold truncate">{{ site.config.siteName }}</div>
          <div class="text-[0.75rem] text-[var(--ds-color-text-3)]">管理后台</div>
        </div>
      </RouterLink>

      <nav ref="sidebarNavRef" class="relative flex-1 flex flex-col gap-1 mt-2" aria-label="后台菜单">
        <div aria-hidden="true" class="admin-nav-pill" :style="pillStyle" />
        <RouterLink
          v-for="tab in visibleTabs"
          :key="tab.to"
          :to="tab.to"
          :data-active="route.path.startsWith(tab.to) ? 'true' : undefined"
          :aria-current="route.path.startsWith(tab.to) ? 'page' : undefined"
          class="relative z-10 w-full h-10 px-3 rounded-[var(--ds-radius-md)] flex items-center text-[0.875rem] no-underline transition-colors"
          :style="
            route.path.startsWith(tab.to)
              ? { color: 'var(--ds-color-brand-text)', fontWeight: 600 }
              : { color: 'var(--ds-color-text-2)' }
          "
        >
          {{ tab.label }}
        </RouterLink>
      </nav>

      <div class="pt-3 border-t border-[var(--ds-color-border)] flex flex-col gap-2">
        <div v-if="auth.user" class="flex items-center gap-2 px-1">
          <AvatarBadge :name="auth.user.name" :avatar-url="auth.user.avatarUrl" :role="auth.user.role" :level="auth.user.level" size="sm" />
          <div class="min-w-0 flex-1">
            <div class="text-[0.8125rem] font-semibold truncate">{{ auth.user.name }}</div>
            <div class="text-[0.75rem] text-[var(--ds-color-text-3)]">{{ roleLabel }}</div>
          </div>
        </div>
        <t-button variant="outline" block size="small" @click="router.push('/')">
          返回校园墙前台
        </t-button>
      </div>
    </aside>

    <!-- Main Admin Area -->
    <div ref="mobileMenuRef" class="flex-1 min-w-0 flex flex-col">
      <header
        class="ds-topbar-glass sticky top-0 z-20 h-14 px-3 sm:px-6 flex items-center justify-between gap-2"
      >
        <div class="flex items-center gap-2.5 min-w-0">
          <t-button
            v-if="visibleTabs.length"
            class="md:!hidden"
            variant="outline"
            size="small"
            :aria-expanded="mobileMenuOpen"
            aria-label="切换管理菜单"
            @click="mobileMenuOpen = !mobileMenuOpen"
          >
            菜单
          </t-button>
          <h1 class="text-[1rem] font-semibold leading-tight truncate">
            {{ currentTab?.label || '管理后台' }}
          </h1>
        </div>

        <div class="flex items-center gap-2 shrink-0">
          <t-button variant="outline" size="small" @click="prefs.cycleTheme($event)">
            <span class="hidden sm:inline">主题：</span>{{ prefs.themePref === 'dark' ? '深色' : '浅色' }}
          </t-button>
          <t-button class="md:!hidden" variant="text" size="small" @click="router.push('/')">
            前台
          </t-button>
        </div>
      </header>

      <!-- Mobile Dropdown Menu -->
      <Transition name="ds-slide-down">
        <div
          v-if="mobileMenuOpen"
          class="md:hidden border-b border-[var(--ds-color-border)] p-3 grid grid-cols-2 gap-2"
          style="background: var(--ds-color-surface)"
        >
          <t-button
            v-for="tab in visibleTabs"
            :key="tab.to"
            size="small"
            block
            :theme="route.path.startsWith(tab.to) ? 'primary' : 'default'"
            :variant="route.path.startsWith(tab.to) ? 'base' : 'outline'"
            :aria-current="route.path.startsWith(tab.to) ? 'page' : undefined"
            @click="mobileMenuOpen = false; router.push(tab.to)"
          >
            {{ tab.label }}
          </t-button>
        </div>
      </Transition>

      <!-- Access Denied Guard Fallback -->
      <main class="admin-content p-3 sm:p-6 max-w-[1360px] w-full mx-auto flex-1">
        <Transition name="ds-fade" mode="out-in">
          <t-alert
            v-if="!auth.isLoggedIn"
            key="admin-guest"
            theme="warning"
            message="请先登录管理员账号"
            class="mb-4"
          >
            <template #operation>
              <t-button size="small" theme="primary" @click="auth.openAuthModal('login')">登录</t-button>
            </template>
          </t-alert>

          <t-alert
            v-else-if="!auth.canAdmin('overview')"
            key="admin-denied"
            theme="error"
            message="无管理后台访问权限"
          >
            <template #operation>
              <t-button size="small" variant="outline" @click="router.push('/')">返回首页</t-button>
            </template>
          </t-alert>

          <t-alert
            v-else-if="!hasCurrentRouteCap"
            key="admin-sub-denied"
            theme="warning"
            message="无当前模块访问权限"
          >
            <template #operation>
              <t-button size="small" variant="outline" @click="router.replace('/admin/overview')">返回概览</t-button>
            </template>
          </t-alert>

          <RouterView v-else key="admin-view" v-slot="{ Component }">
            <Transition name="ds-page" mode="out-in">
              <component :is="Component" :key="route.path" />
            </Transition>
          </RouterView>
        </Transition>
      </main>
    </div>

    <AuthModal />
    <ToastHost />
  </div>
</template>

<style scoped>
.admin-nav-pill {
  position: absolute;
  top: 0;
  left: 0;
  right: 0;
  z-index: 0;
  pointer-events: none;
  border-radius: var(--ds-radius-md);
  background: var(--ds-color-brand-soft);
  will-change: transform, height, opacity;
}
@media (max-width: 767px) {
  .admin-content :deep(.t-card__header) {
    flex-wrap: wrap;
    gap: 10px;
    padding: 16px;
  }
  .admin-content :deep(.t-card__title) { white-space: nowrap; }
  .admin-content :deep(.t-card__actions) { max-width: 100%; margin-left: 0; }
  .admin-content :deep(.t-card__body) { padding: 16px; }
}
</style>
