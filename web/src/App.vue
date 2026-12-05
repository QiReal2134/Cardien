<script setup lang="ts">
import { computed, onMounted } from 'vue';
import { RouterView, useRoute } from 'vue-router';
import { usePrefsStore } from '@web/stores/prefs';
import { useSiteStore } from '@web/stores/site';
import AppShell from '@web/layouts/AppShell.vue';

const route = useRoute();
const prefs = usePrefsStore();
const site = useSiteStore();

const isAdminRoute = computed(() => route.meta.layout === 'admin');

onMounted(() => {
  prefs.initThemeListener();
  if (!site.bootstrapped) {
    void site.loadBootstrap();
  }
});
</script>

<template>
  <RouterView v-if="isAdminRoute" />
  <AppShell v-else>
    <RouterView />
  </AppShell>
</template>
