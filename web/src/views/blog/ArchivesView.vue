<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { RouterLink } from 'vue-router';
import { api, ApiError } from '@web/api/client';

const totalPosts = ref(0);
const archives = ref<Array<{
  year: number;
  month: number;
  key: string;
  items: Array<{ id: string; slug?: string | null; title: string; seriesName?: string | null; createdAt: string }>;
}>>([]);
const loading = ref(true);
const error = ref('');

onMounted(async () => {
  try {
    const res = await api.listArchives();
    totalPosts.value = res.totalPosts || 0;
    archives.value = res.archives || [];
  } catch (err) {
    error.value = err instanceof ApiError ? err.message : '加载失败';
  } finally {
    loading.value = false;
  }
});
</script>

<template>
  <div class="blog-page ds-mobile-flat">
    <header class="page-head">
      <h1>归档</h1>
      <span v-if="!loading" class="text-sm text-[var(--ds-color-text-3)]">共 {{ totalPosts }} 篇</span>
    </header>
    <p v-if="loading" class="state-msg">加载中…</p>
    <p v-else-if="error" class="state-msg text-[var(--ds-color-danger)]">{{ error }}</p>
    <p v-else-if="!archives.length" class="state-msg">暂无归档内容</p>
    <div v-else class="archive-groups">
      <section v-for="group in archives" :key="group.key" class="archive-group">
        <h2>{{ group.year }} 年 {{ String(group.month).padStart(2, '0') }} 月 <span class="text-xs font-normal text-[var(--ds-color-text-3)]">({{ group.items.length }})</span></h2>
        <ul>
          <li v-for="item in group.items" :key="item.id">
            <time>{{ item.createdAt.slice(5, 10) }}</time>
            <RouterLink :to="`/post/${item.slug || item.id}`">{{ item.title }}</RouterLink>
            <span v-if="item.seriesName" class="ds-badge">{{ item.seriesName }}</span>
          </li>
        </ul>
      </section>
    </div>
  </div>
</template>

<style scoped>
.blog-page { padding: 20px var(--stream-gutter); max-width: 820px; margin-inline: auto; }
.page-head { display: flex; align-items: baseline; justify-content: space-between; margin-bottom: 20px; border-bottom: 1px solid var(--ds-color-border); padding-bottom: 12px; }
.page-head h1 { font-size: var(--ds-text-xl); font-weight: 600; }
.state-msg { padding: 40px 12px; text-align: center; color: var(--ds-color-text-3); font-size: var(--ds-text-sm); }
.archive-groups { display: flex; flex-direction: column; gap: 24px; }
.archive-group h2 { font-size: var(--ds-text-md); font-weight: 600; margin-bottom: 10px; }
.archive-group ul { display: flex; flex-direction: column; gap: 8px; padding-left: 8px; border-left: 2px solid var(--ds-color-border); }
.archive-group li { display: flex; align-items: center; gap: 12px; padding-left: 12px; font-size: var(--ds-text-sm); }
.archive-group time { font-family: var(--ds-mono); font-size: var(--ds-text-xs); color: var(--ds-color-muted); flex: none; }
.archive-group a { color: var(--ds-color-text); text-decoration: none; font-weight: 500; }
.archive-group a:hover { color: var(--ds-color-brand-text); }
</style>
