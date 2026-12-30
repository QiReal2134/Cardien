<script setup lang="ts">
import { useRoute } from 'vue-router';
import { useSiteStore } from '@web/stores/site';

const site = useSiteStore();
const target = useRoute().redirectedFrom;
const retryPath = target?.meta.adminCap ? target.fullPath : '/admin/overview';
</script>

<template>
  <div class="ds-card p-6 flex items-center justify-center gap-3" role="alert">
    后台加载失败
    <RouterLink class="ds-btn ds-btn--sm" :to="retryPath" replace :aria-busy="site.loading">
      {{ site.loading ? '加载中…' : '重试' }}
    </RouterLink>
  </div>
</template>
