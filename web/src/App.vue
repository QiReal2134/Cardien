<script setup lang="ts">
import { computed, defineAsyncComponent, onMounted } from 'vue';
import { RouterView, useRoute } from 'vue-router';
import { usePrefsStore } from '@web/stores/prefs';
import { useSiteStore } from '@web/stores/site';
import AppShell from '@web/layouts/AppShell.vue';

const ConfirmModal = defineAsyncComponent(() => import('@web/components/ConfirmModal.vue'));

const route = useRoute();
const prefs = usePrefsStore();
const site = useSiteStore();

const isRouteReady = computed(() => route.matched.length > 0);
const isAdminRoute = computed(() =>
  route.matched.length > 0
    ? route.meta.layout === 'admin'
    : typeof window !== 'undefined' && window.location.pathname.startsWith('/admin')
);

onMounted(() => {
  prefs.initThemeListener();
  if (!site.bootstrapped) {
    void site.loadBootstrap();
  }
});
</script>

<template>
  <RouterView v-if="isAdminRoute && isRouteReady" />
  <AppShell v-else-if="!isAdminRoute">
    <RouterView v-slot="{ Component }">
      <Transition name="ds-page" mode="out-in">
        <component :is="Component" :key="route.name === 'compose' ? 'compose:' + (route.query.edit || '') : route.path" />
      </Transition>
    </RouterView>
  </AppShell>
  <ConfirmModal />
</template>
