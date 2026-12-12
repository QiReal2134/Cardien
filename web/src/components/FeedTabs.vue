<script setup lang="ts">
import { RouterLink } from 'vue-router';

defineProps<{ hot: boolean }>();
</script>

<template>
  <nav class="feed-tabs" aria-label="帖子排序">
    <RouterLink to="/" :aria-current="hot ? 'page' : undefined">热门</RouterLink>
    <RouterLink to="/articles" :aria-current-value="hot ? 'false' : 'page'">最新</RouterLink>
  </nav>
</template>

<style scoped>
.feed-tabs {
  display: flex;
  gap: 24px;
}
.feed-tabs a {
  display: inline-flex;
  align-items: center;
  min-height: 52px;
  position: relative;
  color: var(--ds-color-muted);
  font-size: var(--ds-text-md);
  text-decoration: none;
}
.feed-tabs a:hover, .feed-tabs a[aria-current="page"] {
  color: var(--ds-color-text);
}
.feed-tabs a[aria-current="page"] {
  font-weight: 600;
}
.feed-tabs a[aria-current="page"]::after {
  content: '';
  position: absolute;
  inset: auto 0 -1px;
  height: 2px;
  background: currentColor;
}
</style>
