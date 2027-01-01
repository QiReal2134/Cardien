<script setup lang="ts">
import { RouterLink, useRoute } from 'vue-router';

defineProps<{ hot: boolean }>();
const route = useRoute();

function tab(hot: boolean) {
  const query = { ...route.query };
  if (hot) query.sort = 'hot';
  else delete query.sort;
  return { path: route.path, query };
}
</script>

<template>
  <nav class="feed-tabs ds-segment" aria-label="帖子排序">
    <RouterLink :to="tab(false)" :aria-current="hot ? 'false' : 'page'">最新</RouterLink>
    <RouterLink :to="tab(true)" :aria-current="hot ? 'page' : 'false'">热门</RouterLink>
  </nav>
</template>

<style scoped>
.feed-tabs {
  flex: none;
  margin-block: 5px;
}
</style>
