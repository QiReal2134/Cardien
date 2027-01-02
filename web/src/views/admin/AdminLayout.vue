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
import { DESKTOP_QUERY, useMediaQuery } from '@web/composables/useMediaQuery';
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

const mainContent = ref<HTMLElement | null>(null);
const mobileMenuOpen = ref(false);
const menuButton = ref<HTMLButtonElement | null>(null);
const mobileMenuRef = ref<HTMLElement | null>(null);
const desktopMenu = useMediaQuery(DESKTOP_QUERY);

function skipToContent() {
  mobileMenuOpen.value = false;
  mainContent.value?.focus({ preventScroll: true });
  mainContent.value?.scrollIntoView({ block: 'start' });
}

function toggleMenu() {
  mobileMenuOpen.value = !mobileMenuOpen.value;
  if (mobileMenuOpen.value) {
    void nextTick(() => mobileMenuRef.value?.querySelector('button')?.focus());
  }
}

function closeMenu() {
  mobileMenuOpen.value = false;
  menuButton.value?.focus();
}

async function selectTab(to: string) {
  // Leave a visible return target if a navigation guard asks for confirmation.
  closeMenu();
  await router.push(to);
  if (route.path === to) mainContent.value?.focus({ preventScroll: true });
}

function onAdminOutside(e: Event) {
  if (!mobileMenuOpen.value || !(e.target instanceof Node)) return;
  if (!menuButton.value?.contains(e.target) && !mobileMenuRef.value?.contains(e.target)) mobileMenuOpen.value = false;
}

watch(desktopMenu, (desktop) => {
  if (!desktop || !mobileMenuOpen.value) return;
  mobileMenuOpen.value = false;
  mainContent.value?.focus({ preventScroll: true });
});

watch(
  () => route.fullPath,
  () => {
    mobileMenuOpen.value = false;
  }
);

onMounted(() => {
  window.addEventListener('focusin', onAdminOutside);
  window.addEventListener('pointerdown', onAdminOutside);
});

onUnmounted(() => {
  window.removeEventListener('focusin', onAdminOutside);
  window.removeEventListener('pointerdown', onAdminOutside);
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
    <a class="skip-link" href="#admin-content" @click.prevent="skipToContent">跳到正文</a>
    <aside class="hidden md:flex w-[204px] xl:w-[224px] shrink-0 flex-col bg-[var(--ds-color-surface)] p-4 gap-4 sticky top-0 h-dvh overflow-y-auto">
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

      <div class="pt-3 flex flex-col gap-2">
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
      <div class="sticky top-0 z-20 admin-bar" @keydown.esc="mobileMenuOpen && closeMenu()">
        <header class="admin-header flex items-center justify-between gap-2">
          <div class="flex items-center gap-2.5 min-w-0">
            <button v-if="visibleTabs.length" ref="menuButton" class="admin-action inline-flex md:hidden" type="button"
              :aria-expanded="mobileMenuOpen" aria-label="切换管理菜单" aria-controls="admin-menu" @click="toggleMenu">
              <IconSvg name="grid" :size="20" />
            </button>
            <h1 class="text-lg font-semibold truncate">{{ currentTab?.label || '管理后台' }}</h1>
          </div>
          <div class="flex items-center gap-1 shrink-0">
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
          v-if="mobileMenuOpen" ref="mobileMenuRef"
          id="admin-menu" data-admin-menu
          class="absolute inset-x-0 top-full max-h-[calc(100dvh-5rem)] overflow-y-auto md:hidden rounded-b-[var(--ds-radius-lg)] p-3 grid grid-cols-2 gap-2"
          style="background: var(--ds-color-popover)"
        >
          <button v-for="tab in visibleTabs" :key="tab.to" type="button" class="admin-link"
            :aria-current="route.path.startsWith(tab.to) ? 'page' : undefined"
            @click="selectTab(tab.to)">
            <IconSvg :name="tab.icon" :size="18" /> {{ tab.label }}
          </button>
        </div>
      </Transition>

      </div>

      <!-- Access Denied Guard Fallback -->
      <main id="admin-content" ref="mainContent" tabindex="-1" class="admin-content w-full flex-1 min-w-0">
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

          <div v-else key="admin-view">
            <RouterView v-slot="{ Component }">
              <Transition name="ds-page" mode="out-in" :css="!prefs.motionReduced">
                <component :is="Component" :key="route.path" />
              </Transition>
            </RouterView>
          </div>
        </Transition>
      </main>
    </div>

    <AuthModal />
    <ToastHost />
  </div>
</template>

<style>
@import "tdesign-vue-next/es/style/index.css" layer(tdesign);

/* Dialogs and select menus are teleported outside the admin shell. */
:is(.admin-shell, .admin-edit-dialog, .t-select__dropdown) {
  --td-bg-color-container: var(--ds-color-surface);
  --td-bg-color-container-hover: var(--ds-color-field-hover);
  --td-bg-color-secondarycontainer: var(--ds-color-surface-soft);
  --td-bg-color-secondarycontainer-hover: var(--ds-color-field-hover);
  --td-bg-color-specialcomponent: var(--ds-color-field);
  --td-text-color-placeholder: var(--ds-color-text-3);
  --td-text-color-disabled: #686c75;
  --td-success-color: #136644;
  --td-warning-color: #914100;
  --td-error-color: #b02d2c;
  --admin-gutter: clamp(16px, 2vw, 36px);
  --admin-header-height: 60px;
  --td-brand-color: var(--ds-color-brand-text);
  --td-brand-color-hover: var(--ds-color-brand-text);
  --td-brand-color-light: var(--ds-color-brand-soft);
  --td-comp-size-m: var(--ds-control-md);
  --td-comp-size-xl: var(--ds-control-lg);
  --td-font-body-medium: var(--td-font-weight-regular) var(--ds-text-sm)/var(--td-line-height-body-medium) var(--ds-font);
  font-family: var(--ds-font);
}
:root[data-theme="dark"] :is(.admin-shell, .admin-edit-dialog, .t-select__dropdown) {
  --td-text-color-placeholder: #bcbec8;
  --td-text-color-disabled: #adafbb;
  --td-success-color: #75dfb0;
  --td-warning-color: #ffc079;
  --td-error-color: #ff9e98;
}
.t-select__dropdown .t-popup__content {
  --td-bg-color-container-hover: var(--ds-color-surface);
  background: var(--ds-color-popover);
  box-shadow: none;
}
.t-select__dropdown .t-select-option.t-is-selected:not(.t-is-disabled) {
  background: var(--ds-color-brand);
  color: var(--ds-color-on-brand);
}
:is(.admin-shell, .admin-edit-dialog) :is(.t-input, .t-textarea__inner, .t-input-number__decrease, .t-input-number__increase) {
  border: 0;
  box-shadow: none;
  border-radius: var(--ds-radius-control);
}
:is(.admin-shell, .admin-edit-dialog) :is(.t-input-number__decrease, .t-input-number__increase):where(:not(.t-is-disabled)) {
  background: var(--td-bg-color-specialcomponent);
}
:is(.admin-shell, .admin-edit-dialog) :is(.t-input, .t-textarea__inner, .t-input-number):where(:hover) {
  --td-bg-color-specialcomponent: var(--ds-color-field-hover);
}
:is(.admin-shell, .admin-edit-dialog) :is(.t-input--focused, .t-textarea__inner:focus) {
  --td-bg-color-specialcomponent: var(--ds-color-brand-soft);
}
:is(.admin-shell, .admin-edit-dialog) .t-input__limit-number { background: transparent; }
:is(.admin-shell, .admin-edit-dialog) .t-input__inner:focus-visible { outline: none; }
:is(.admin-shell, .admin-edit-dialog) :is(.t-input:has(:focus-visible), .t-textarea__inner:focus-visible) {
  outline: 2px solid var(--ds-color-focus);
  outline-offset: 1px;
}
:is(.admin-shell, .admin-edit-dialog) .t-input:has([aria-invalid="true"]) {
  --td-bg-color-specialcomponent: var(--ds-color-danger-soft);
  outline-color: var(--ds-color-danger);
}
:is(.admin-shell, .admin-edit-dialog) .t-button {
  min-height: var(--ds-control-md);
  padding-inline: 14px;
  border: 0;
  border-radius: var(--ds-radius-control);
  font: var(--td-font-weight-medium) var(--ds-text-sm)/1.4 var(--ds-font);
  transition: background-color var(--dur-fast) var(--ds-ease), color var(--dur-fast) var(--ds-ease);
}
:is(.admin-shell, .admin-edit-dialog) .t-button.t-size-s {
  min-height: var(--ds-control-sm);
  padding-inline: 11px;
  border-radius: var(--ds-radius-sm);
  font-size: var(--ds-text-xs);
}
:is(.admin-shell, .admin-edit-dialog) .t-button.t-size-l {
  min-height: var(--ds-control-lg);
  padding-inline: 18px;
  border-radius: var(--ds-radius-md);
  font-size: var(--ds-text-base);
}
:is(.admin-shell, .admin-edit-dialog) .t-button.t-button--variant-text {
  padding-inline: 8px;
}
:is(.admin-shell, .admin-edit-dialog) .t-button:is(.t-button--shape-square, .t-button--shape-circle) {
  padding-inline: 0;
}
:is(.admin-shell, .admin-edit-dialog) .t-button.t-button--variant-text.t-is-disabled {
  color: var(--td-text-color-disabled);
  background: transparent;
  opacity: .75;
}
:is(.admin-shell, .admin-edit-dialog) .t-button--variant-outline:not(:disabled) {
  color: var(--ds-color-text-2);
  background: var(--ds-color-field);
}
:is(.admin-shell, .admin-edit-dialog) .t-button--variant-outline.t-button--theme-primary:not(:disabled) {
  color: var(--ds-color-brand-strong);
  background: var(--ds-color-brand-soft);
}
:is(.admin-shell, .admin-edit-dialog) .t-button--variant-outline.t-button--theme-danger:not(:disabled) {
  color: var(--ds-color-danger);
  background: var(--ds-color-danger-soft);
}
:is(.admin-shell, .admin-edit-dialog) .t-button--variant-base:not(.t-button--theme-default):not(:disabled) {
  color: var(--action-fg, #fff);
  background: var(--action-bg);
  font-weight: var(--td-font-weight-semibold);
}
:is(.admin-shell, .admin-edit-dialog) .t-button--theme-primary {
  --action-bg: var(--ds-color-brand);
  --action-fg: var(--ds-color-on-brand);
}
:is(.admin-shell, .admin-edit-dialog) .t-button--theme-success { --action-bg: #10714c; }
:is(.admin-shell, .admin-edit-dialog) .t-button--theme-danger { --action-bg: var(--ds-color-danger-solid); }
:is(.admin-shell, .admin-edit-dialog) .t-button--theme-warning { --action-bg: #964308; }
:is(.admin-shell, .admin-edit-dialog) .t-button:focus-visible {
  outline: 2px solid var(--ds-color-focus);
  outline-offset: 2px;
}
@media (hover: hover) {
  :is(.admin-shell, .admin-edit-dialog) .t-button--theme-primary:hover:not(:disabled) {
    --action-bg: var(--ds-color-brand-hover);
  }
  :is(.admin-shell, .admin-edit-dialog) :is(.t-button--variant-outline, .t-button--variant-text):hover:not(:disabled) {
    background: var(--ds-color-field-hover);
    color: var(--ds-color-text);
  }
  :is(.admin-shell, .admin-edit-dialog) .t-button--theme-danger:is(.t-button--variant-outline, .t-button--variant-text):hover:not(:disabled) {
    color: var(--ds-color-on-danger);
    background: var(--ds-color-danger-solid);
  }
}
.admin-shell .t-radio__input {
  border: 0;
  background: var(--ds-color-muted);
}
.admin-shell .t-radio.t-is-checked .t-radio__input { background: var(--ds-color-brand); }
.admin-shell .t-radio__input::after { background: var(--ds-color-on-brand); }
/* Use the button itself to show selection, including when radio options wrap. */
.admin-shell .t-radio-group.t-radio-group--filled {
  padding: 3px;
  gap: 2px;
  border-radius: var(--ds-radius-md);
  background: var(--ds-color-field);
}
.admin-shell .t-radio-group--filled .t-radio-group__bg-block,
.admin-shell .t-radio-group--filled .t-radio-button::before { display: none; }
.admin-shell .t-radio-group.t-radio-group--filled .t-radio-button {
  min-height: var(--ds-control-sm);
  padding-inline: 8px;
  border-radius: var(--ds-radius-control);
  color: var(--ds-color-text-2);
  font: var(--td-font-weight-medium) var(--ds-text-sm)/1.4 var(--ds-font);
  cursor: pointer;
}
.admin-shell .t-radio-group--filled .t-radio-button.t-is-disabled {
  opacity: .55;
  cursor: not-allowed;
}
.admin-shell .t-radio-group--filled .t-radio-button:hover:not(.t-is-disabled) {
  color: var(--ds-color-brand-strong);
}
.admin-shell .t-radio-group--filled .t-radio-button:has(:focus-visible) {
  outline: 2px solid var(--ds-color-focus);
  outline-offset: -2px;
}
.admin-shell .t-radio-group.t-radio-group--filled .t-radio-button.t-is-checked {
  color: var(--ds-color-brand-strong);
  background: var(--ds-color-surface);
  font-weight: var(--td-font-weight-semibold);
}
@media (forced-colors: active) {
  .admin-shell .t-radio-group--filled .t-radio-button.t-is-checked { text-decoration: underline; }
}
@media (max-width: 767px) {
  :is(.admin-shell, .admin-edit-dialog) { --td-comp-size-m: var(--ds-control-touch); }
  :is(.admin-shell, .admin-edit-dialog) .t-button,
  :is(.admin-shell, .admin-edit-dialog) .t-button:is(.t-size-s, .t-size-l),
  .admin-shell .t-radio-group.t-radio-group--filled .t-radio-button {
    min-width: var(--ds-control-touch);
    min-height: var(--ds-control-touch);
  }
  :is(.admin-shell, .admin-edit-dialog) :is(.t-input__inner, .t-textarea__inner) { font-size: 1rem; }
  .admin-edit-dialog .t-input { padding-inline: 6px; }
}
.admin-shell .t-textarea__limit { color: var(--td-text-color-placeholder); }
</style>

<style scoped>
@media (max-width: 767px) {
  .admin-shell { --admin-gutter: 12px; }
}
.admin-header {
  background: var(--ds-color-surface);
  min-height: var(--admin-header-height);
  padding-inline: var(--admin-gutter);
}
.admin-content {
  padding: var(--admin-gutter);
  scroll-margin-top: var(--admin-header-height);
}
.admin-content:focus-visible { outline-offset: -2px; }
.admin-action {
  min-width: var(--ds-control-touch);
  min-height: var(--ds-control-touch);
  padding-inline: 8px;
  border-radius: var(--ds-radius-control);
  align-items: center;
  justify-content: center;
  cursor: pointer;
  color: var(--ds-color-text-2);
}
.admin-action:hover, .admin-action[aria-expanded="true"] {
  color: var(--ds-color-brand-strong);
  background: var(--ds-color-surface-soft);
}
.admin-link {
  display: flex;
  align-items: center;
  min-height: 44px;
  gap: 10px;
  padding-inline: 12px;
  font-size: var(--ds-text-sm);
  font-weight: 500;
  border-radius: var(--ds-radius-control);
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
  border: 0;
  box-shadow: none;
  border-radius: var(--ds-radius-md);
}
.admin-content :deep(.t-card__title) { font-size: var(--ds-text-md); font-weight: 600; }
.admin-content :deep(.t-table th) {
  background: var(--ds-color-surface-sink);
  color: var(--ds-color-text-2);
  font-size: var(--ds-text-xs);
  font-weight: 600;
}
.admin-content :deep(.t-table :is(td, th)) { padding-block: 12px; }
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
.admin-content :deep(.t-card__header + .t-card__body) { padding-top: 0; }
</style>
