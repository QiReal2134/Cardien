<script setup lang="ts">
import { RouterLink } from 'vue-router';

defineProps<{ hot: boolean }>();
</script>

<template>
  <nav class="feed-tabs" aria-label="帖子排序">
    <RouterLink to="/" :aria-current="hot ? 'page' : 'false'">热门</RouterLink>
    <RouterLink to="/articles" :aria-current="hot ? 'false' : 'page'">最新</RouterLink>
  </nav>
</template>

<style scoped>
.feed-tabs {
  display: flex;
  align-self: stretch;
  gap: 20px;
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
  inset: auto 5px -1px;
  height: 3px;
  border-radius: 2px 2px 0 0;
  background: var(--ds-color-indicator);
}
@media (min-width: 48rem) {
  .feed-tabs a { font-size: var(--ds-text-lg); }
}
</style>
