<script setup lang="ts">
import { computed, onMounted } from 'vue';
import { RouterView, useRoute } from 'vue-router';
import { usePrefsStore } from '@web/stores/prefs';
import { useSiteStore } from '@web/stores/site';
import AppShell from '@web/layouts/AppShell.vue';
import ConfirmModal from '@web/components/ConfirmModal.vue';

const route = useRoute();
const prefs = usePrefsStore();
const site = useSiteStore();

const isRouteReady = computed(() => route.matched.length > 0);
const isAdminRoute = computed(() => route.meta.layout === 'admin');

onMounted(() => {
  prefs.initThemeListener();
  if (!site.bootstrapped) {
    void site.loadBootstrap();
  }
});
</script>

<template>
  <Transition v-if="isRouteReady" name="ds-page" mode="out-in">
    <RouterView v-if="isAdminRoute" key="admin-shell" />
    <AppShell v-else key="app-shell">
      <RouterView v-slot="{ Component }">
        <Transition name="ds-page" mode="out-in">
          <component :is="Component" :key="route.path" />
        </Transition>
      </RouterView>
    </AppShell>
  </Transition>
  <ConfirmModal />
</template>
