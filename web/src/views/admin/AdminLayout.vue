<script setup lang="ts">
// IMPORTANT: TDesign base stylesheet is imported ONLY inside the lazy-loaded /admin chunk,
// keeping the foreground bundle 100% free of TDesign CSS & JS!
import IconSvg, { type IconName } from '@web/components/IconSvg.vue';

import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue';
import { RouterLink, RouterView, useRoute, useRouter } from 'vue-router';
import { hasGxscPlugin } from '@web/installed';
import type { PluginId } from '@shared/plugins';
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
  plugin?: PluginId;
  extension?: boolean;
  icon: IconName;
}

const route = useRoute();
const router = useRouter();
const auth = useAuthStore();
const prefs = usePrefsStore();
const site = useSiteStore();

const mobileMenuOpen = ref(false);
function toggleMenu() {
  mobileMenuOpen.value = !mobileMenuOpen.value;
  if (mobileMenuOpen.value) {
    void nextTick(() => mobileMenuRef.value?.querySelector<HTMLButtonElement>('[data-admin-menu] button')?.focus());
  }
}
const mobileMenuRef = ref<HTMLElement | null>(null);
function onAdminKeydown(e: KeyboardEvent) {
  if (e.key === 'Escape' && mobileMenuOpen.value) {
    mobileMenuOpen.value = false;
    mobileMenuRef.value?.querySelector<HTMLButtonElement>('[aria-controls="admin-menu"]')?.focus();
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
});

onUnmounted(() => {
  window.removeEventListener('keydown', onAdminKeydown);
  window.removeEventListener('pointerdown', onAdminPointerDown);
});

// Keep menu visibility and route guards on the same capabilities.
const allTabs: AdminNavItem[] = [
  { to: '/admin/overview', icon: 'monitor', label: '概览', cap: 'overview' },
  { to: '/admin/review', icon: 'shield', label: '内容审核', cap: 'moderatePost' },
  { to: '/admin/words', icon: 'flag', label: '违禁词', cap: 'forbiddenWords' },
  { to: '/admin/blocks', icon: 'grid', label: '板块', cap: 'manageBlocks' },
  { to: '/admin/users', icon: 'users', label: '用户', cap: 'manageUsers' },
  { to: '/admin/titles', icon: 'award', label: '称号库', cap: 'manageTitles', plugin: 'levels' },
  { to: '/admin/extensions', icon: 'article', label: '页面与扩展', cap: 'manageConfig' },
  { to: '/admin/plugins', icon: 'grid', label: 'GXSC 扩展', cap: 'manageConfig', extension: true },
  { to: '/admin/config', icon: 'settings', label: '站点配置', cap: 'manageConfig' },
];

const visibleTabs = computed(() =>
  allTabs.filter((tab) => auth.canAdmin(tab.cap) && (!tab.extension || hasGxscPlugin) && (!tab.plugin || site.isPluginEnabled(tab.plugin)))
);

const currentTab = computed(() =>
  allTabs.find((tab) => route.path.startsWith(tab.to)) ?? visibleTabs.value[0]
);

const hasCurrentRouteCap = computed(() => {
  if (route.meta.plugin && !site.isPluginEnabled(route.meta.plugin)) return false;
  const cap = route.meta.adminCap as AdminCapKey | undefined;
  return cap ? auth.canAdmin(cap) : auth.canAdmin('overview');
});

const roleLabel = computed(() => {
  if (auth.user?.role === 'super_admin') return '站长';
  if (auth.user?.role === 'admin') return '管理员';
  return '普通用户';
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

</script>

<template>
  <div class="min-h-dvh flex admin-shell" style="background: var(--ds-color-bg); color: var(--ds-color-text)">
    <aside class="hidden md:flex w-[204px] xl:w-[224px] shrink-0 flex-col border-r border-[var(--ds-color-border)] bg-[var(--ds-color-surface)] p-4 gap-4 sticky top-0 h-dvh overflow-y-auto">
      <RouterLink to="/" class="flex items-center gap-2.5 px-2 py-1 no-underline text-[var(--ds-color-text)]">
        <img src="/logo.svg" alt="" width="30" height="30" class="rounded-[6px]" />
        <div class="min-w-0">
          <div class="text-[0.875rem] font-semibold truncate">{{ site.config.siteName }}</div>
          <div class="text-[0.75rem] text-[var(--ds-color-text-3)]">管理后台</div>
        </div>
      </RouterLink>

      <nav class="flex-1 flex flex-col gap-1 mt-2" aria-label="后台菜单">
        <RouterLink v-for="tab in visibleTabs" :key="tab.to" :to="tab.to" class="admin-link">
          <IconSvg :name="tab.icon" :size="18" />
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
      </div>
    </aside>

    <!-- Main Admin Area -->
    <div class="flex-1 min-w-0 flex flex-col">
      <div ref="mobileMenuRef" class="sticky top-0 z-20 admin-bar">
        <header class="admin-header flex items-center justify-between gap-2">
          <div class="flex items-center gap-2.5 min-w-0">
            <button v-if="visibleTabs.length" class="admin-action inline-flex md:hidden" type="button"
              :aria-expanded="mobileMenuOpen" aria-label="切换管理菜单" aria-controls="admin-menu" @click="toggleMenu">
              <IconSvg name="grid" :size="20" />
            </button>
            <h1 class="text-lg font-semibold truncate">{{ currentTab?.label || '管理后台' }}</h1>
          </div>
          <div class="flex items-center gap-3 shrink-0">
            <button type="button" class="admin-action inline-flex" @click="prefs.cycleTheme($event)"
              :aria-label="prefs.resolvedTheme === 'dark' ? '切换浅色' : '切换深色'">
              <IconSvg :name="prefs.resolvedTheme === 'dark' ? 'sun' : 'moon'" :size="19" />
            </button>
            <RouterLink class="admin-action inline-flex gap-1 text-sm" to="/">
              <IconSvg name="back" :size="16" /> 前台
            </RouterLink>
          </div>
        </header>

      <!-- Mobile Dropdown Menu -->
      <Transition name="ds-slide-down">
        <div
          v-if="mobileMenuOpen"
          id="admin-menu" data-admin-menu
          class="absolute inset-x-0 top-full max-h-[calc(100dvh-5rem)] overflow-y-auto shadow-lg md:hidden border-b border-[var(--ds-color-border)] p-3 grid grid-cols-2 gap-2"
          style="background: var(--ds-color-surface)"
        >
          <button v-for="tab in visibleTabs" :key="tab.to" type="button" class="admin-link"
            :aria-current="route.path.startsWith(tab.to) ? 'page' : undefined"
            @click="mobileMenuOpen = false; router.push(tab.to)">
            <IconSvg :name="tab.icon" :size="18" /> {{ tab.label }}
          </button>
        </div>
      </Transition>

      </div>

      <!-- Access Denied Guard Fallback -->
      <main class="admin-content w-full flex-1 min-w-0">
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
            <Transition name="ds-page" mode="out-in" :css="!prefs.motionReduced">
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

<style>
@import "tdesign-vue-next/es/style/index.css" layer(tdesign);

/* Keep text and solid-button palettes distinct, including on dark surfaces. */
.admin-shell {
  --td-text-color-placeholder: #646872;
  --td-text-color-disabled: #686c75;
  --td-success-color: #136644;
  --td-warning-color: #914100;
  --td-error-color: #b02d2c;
  --admin-gutter: clamp(16px, 2vw, 36px);
  --td-brand-color: var(--ds-color-brand-text);
  --td-brand-color-hover: var(--ds-color-brand-text);
  --td-brand-color-light: var(--ds-color-brand-soft);
}
:root[data-theme="dark"] .admin-shell {
  --td-text-color-placeholder: #bcbec8;
  --td-text-color-disabled: #adafbb;
  --td-success-color: #75dfb0;
  --td-warning-color: #ffc079;
  --td-error-color: #ff9e98;
}
.admin-shell .t-button--variant-base:not(.t-button--theme-default):not(:disabled) {
  color: var(--action-fg, #fff);
  background: var(--action-bg);
  border-color: var(--action-bg);
}
.admin-shell .t-button--theme-primary {
  --action-bg: var(--ds-color-brand);
  --action-fg: var(--ds-color-on-brand);
}
.admin-shell .t-button--theme-success { --action-bg: #10714c; }
.admin-shell .t-button--theme-danger { --action-bg: #b72d33; }
.admin-shell .t-button--theme-warning { --action-bg: #964308; }
.admin-shell .t-button--variant-base:not(.t-button--theme-default):hover:not(:disabled) {
  filter: brightness(.9);
}
.admin-shell :is(.t-button--variant-outline, .t-button--variant-text):hover:not(:disabled) {
  color: var(--ds-color-text);
  background: var(--ds-color-surface-soft);
}
.admin-shell :is(.t-table th, .t-textarea__limit) { color: var(--td-text-color-placeholder); }
</style>

<style scoped>
@media (max-width: 767px) {
  .admin-shell { --admin-gutter: 12px; }
  .admin-content :deep(.t-button) { min-height: 44px; min-width: 44px; }
}
.admin-header {
  background: var(--ds-color-surface);
  border-bottom: 1px solid var(--ds-color-border);
  min-height: 60px;
  padding-inline: var(--admin-gutter);
}
.admin-content { padding: var(--admin-gutter); }
.admin-action {
  min-width: 44px;
  min-height: 44px;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  color: var(--ds-color-text-2);
}
.admin-action:hover { color: var(--ds-color-brand-text); }
.admin-link {
  display: flex;
  align-items: center;
  min-height: 44px;
  gap: 12px;
  padding-inline: 14px;
  font-size: .9375rem;
  border-radius: var(--ds-radius-sm);
  color: var(--ds-color-text-2);
  cursor: pointer;
}
.admin-link:hover { background: var(--ds-color-surface-soft); }
.admin-link[aria-current="page"] {
  color: var(--ds-color-brand-strong);
  background: var(--ds-color-brand-soft);
  font-weight: 600;
}
.admin-content :deep(.t-card) {
  min-width: 0;
  border: 1px solid var(--ds-color-border);
  box-shadow: none;
  border-radius: var(--ds-radius-md);
}
.admin-content :deep(.t-card__title) { font-size: 1rem; font-weight: 600; }
.admin-content :deep(.t-table th) { background: var(--ds-color-surface-soft); font-weight: 500; }
.admin-content :deep(.t-table :is(td, th)) { padding-block: 12px; border-color: var(--ds-color-border); }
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
