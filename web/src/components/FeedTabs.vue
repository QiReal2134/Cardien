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
  <nav class="feed-tabs" aria-label="帖子排序">
    <RouterLink :to="tab(false)" :aria-current="hot ? 'false' : 'page'">最新</RouterLink>
    <RouterLink :to="tab(true)" :aria-current="hot ? 'page' : 'false'">热门</RouterLink>
  </nav>
</template>

<style scoped>
.feed-tabs {
  display: flex;
  align-self: stretch;
  gap: 22px;
  margin-inline-start: -4px;
}
.feed-tabs a {
  display: inline-flex;
  justify-content: center;
  align-items: center;
  min-height: 48px;
  min-width: 44px;
  position: relative;
  color: var(--ds-color-muted);
  font-size: var(--ds-text-md);
  text-decoration: none;
}
.feed-tabs a:hover { color: var(--ds-color-text); }
.feed-tabs a:focus-visible { outline-offset: -4px; }
.feed-tabs a[aria-current="page"] {
  color: var(--ds-color-brand-text);
  font-weight: 600;
}
.feed-tabs a[aria-current="page"]::after {
  content: '';
  position: absolute;
  bottom: -1px;
  width: 2em;
  height: 3px;
  background: var(--ds-color-accent);
}
@media (forced-colors: active) {
  .feed-tabs a[aria-current="page"] { text-decoration: underline; }
}
@media (min-width: 48rem) {
  .feed-tabs a { font-size: 1.125rem; }
}
</style>
