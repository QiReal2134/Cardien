<script setup lang="ts">
// IMPORTANT: TDesign base stylesheet is imported ONLY inside the lazy-loaded /admin chunk,
// keeping the foreground bundle 100% free of TDesign CSS & JS!
import 'tdesign-vue-next/es/style/index.css';

import { computed, ref } from 'vue';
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

// Every tab strictly gated by unified `@shared/permissions` `canAdminCap` (fixes P1-8!)
const allTabs: AdminNavItem[] = [
  { to: '/admin/overview', label: '概览', cap: 'overview' },
  { to: '/admin/review', label: '内容审核', cap: 'moderatePost' },
  { to: '/admin/words', label: '违禁词', cap: 'forbiddenWords' },
  { to: '/admin/users', label: '用户', cap: 'manageUsers' },
  { to: '/admin/config', label: '站点配置', cap: 'manageConfig' },
];

const visibleTabs = computed(() =>
  allTabs.filter((tab) => auth.canAdmin(tab.cap))
);

const currentTab = computed(() =>
  allTabs.find((tab) => route.path.startsWith(tab.to)) ?? visibleTabs.value[0]
);
</script>

<template>
  <div class="min-h-dvh flex" style="background: var(--ds-color-bg); color: var(--ds-color-text)">
    <!-- Desktop Sidebar -->
    <aside
      class="hidden md:flex w-[232px] shrink-0 flex-col border-r border-[var(--ds-color-border)] p-4 gap-3 sticky top-0 h-dvh"
      style="background: var(--ds-color-surface)"
    >
      <RouterLink to="/" class="flex items-center gap-2.5 px-2 py-1 no-underline text-[var(--ds-color-text)]">
        <img src="/logo.svg" alt="" width="30" height="30" class="rounded-[6px]" />
        <div class="min-w-0">
          <div class="text-[0.875rem] font-semibold truncate">{{ site.config.siteName }}</div>
          <div class="text-[0.6875rem] text-[var(--ds-color-text-3)]">管理后台</div>
        </div>
      </RouterLink>

      <nav class="flex-1 flex flex-col gap-1 mt-2" aria-label="后台菜单">
        <RouterLink
          v-for="tab in visibleTabs"
          :key="tab.to"
          :to="tab.to"
          class="w-full h-10 px-3 rounded-[var(--ds-radius-md)] flex items-center text-[0.875rem] no-underline transition-colors"
          :style="
            route.path.startsWith(tab.to)
              ? { background: 'var(--ds-color-brand-soft)', color: 'var(--ds-color-brand-text)', fontWeight: 600 }
              : { color: 'var(--ds-color-text-2)' }
          "
        >
          {{ tab.label }}
        </RouterLink>
      </nav>

      <div class="pt-3 border-t border-[var(--ds-color-border)] flex flex-col gap-2">
        <div v-if="auth.user" class="flex items-center gap-2 px-1">
          <AvatarBadge :name="auth.user.name" :role="auth.user.role" :level="auth.user.level" size="sm" />
          <div class="min-w-0 flex-1">
            <div class="text-[0.8125rem] font-semibold truncate">{{ auth.user.name }}</div>
            <div class="text-[0.6875rem] text-[var(--ds-color-text-3)]">{{ auth.user.role }}</div>
          </div>
        </div>
        <t-button variant="outline" block size="small" @click="router.push('/')">
          返回校园墙前台
        </t-button>
      </div>
    </aside>

    <!-- Main Admin Area -->
    <div class="flex-1 min-w-0 flex flex-col">
      <header
        class="sticky top-0 z-20 h-14 px-4 sm:px-6 border-b border-[var(--ds-color-border)] flex items-center justify-between gap-3 backdrop-blur-md"
        style="background: var(--ds-glass-bg)"
      >
        <div class="flex items-center gap-3 min-w-0">
          <t-button
            class="md:!hidden"
            variant="outline"
            size="small"
            @click="mobileMenuOpen = !mobileMenuOpen"
          >
            菜单
          </t-button>
          <h1 class="text-[1rem] font-semibold leading-tight truncate">
            {{ currentTab?.label || '管理后台' }}
          </h1>
        </div>

        <div class="flex items-center gap-2 shrink-0">
          <t-button variant="outline" size="small" @click="prefs.cycleTheme()">
            主题：{{ prefs.themePref === 'dark' ? '深色' : '浅色' }}
          </t-button>
          <t-button class="md:!hidden" variant="text" size="small" @click="router.push('/')">
            前台
          </t-button>
        </div>
      </header>

      <!-- Mobile Dropdown Menu -->
      <div
        v-if="mobileMenuOpen"
        class="md:hidden border-b border-[var(--ds-color-border)] p-3 flex flex-wrap gap-2"
        style="background: var(--ds-color-surface)"
      >
        <t-button
          v-for="tab in visibleTabs"
          :key="tab.to"
          size="small"
          :theme="route.path.startsWith(tab.to) ? 'primary' : 'default'"
          :variant="route.path.startsWith(tab.to) ? 'base' : 'outline'"
          @click="mobileMenuOpen = false; router.push(tab.to)"
        >
          {{ tab.label }}
        </t-button>
      </div>

      <!-- Access Denied Guard Fallback -->
      <main class="p-4 sm:p-6 max-w-[1360px] w-full mx-auto flex-1">
        <t-alert
          v-if="!auth.isLoggedIn"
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
          theme="error"
          message="无管理后台访问权限"
        >
          <template #operation>
            <t-button size="small" variant="outline" @click="router.push('/')">返回首页</t-button>
          </template>
        </t-alert>

        <RouterView v-else />
      </main>
    </div>

    <AuthModal />
    <ToastHost />
  </div>
</template>
