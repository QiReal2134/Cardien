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

const cursor = ref<string | null>(null);
async function load() {
  loading.value = true;
  error.value = '';
  try {
    const res = await api.listArchives(cursor.value ?? undefined);
    totalPosts.value = res.totalPosts || 0;
    const groups = new Map(archives.value.map(group => [group.key, group]));
    for (const group of res.archives) {
      const existing = groups.get(group.key);
      if (!existing) groups.set(group.key, group);
      else {
        const seen = new Set(existing.items.map(item => item.id));
        existing.items.push(...group.items.filter(item => !seen.has(item.id)));
      }
    }
    archives.value = [...groups.values()];
    cursor.value = res.nextCursor ?? null;
  } catch (err) {
    error.value = err instanceof ApiError ? err.message : '加载失败';
  } finally {
    loading.value = false;
  }
}
onMounted(load);
</script>

<template>
  <div class="blog-page ds-mobile-flat">
    <header class="page-head">
      <h1>归档</h1>
      <span v-if="archives.length || (!loading && !error)" class="text-sm text-[var(--ds-color-text-3)]">共 {{ totalPosts }} 篇</span>
    </header>
    <p v-if="!loading && !error && !archives.length" class="state-msg">暂无归档内容</p>
    <div v-else class="archive-groups">
      <section v-for="group in archives" :key="group.key" class="archive-group">
        <h2>{{ group.year }} 年 {{ String(group.month).padStart(2, '0') }} 月</h2>
        <ul>
          <li v-for="item in group.items" :key="item.id">
            <time>{{ item.createdAt.slice(5, 10) }}</time>
            <RouterLink :to="`/post/${item.slug || item.id}`">{{ item.title }}</RouterLink>
            <span v-if="item.seriesName" class="archive-series">{{ item.seriesName }}</span>
          </li>
        </ul>
      </section>
    </div>
    <div v-if="loading || error || cursor" class="flex justify-center items-center gap-2 py-4">
      <span v-if="loading" role="status">加载中…</span>
      <template v-else>
        <span v-if="error" role="alert" class="text-[var(--ds-color-danger)]">{{ error }}</span>
        <button type="button" class="ds-btn ds-btn--soft" @click="load">{{ error ? '重试' : '加载更多' }}</button>
      </template>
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
.archive-group li {
  display: grid;
  grid-template-columns: 3.25rem minmax(0, 1fr);
  align-items: baseline;
  gap: 2px 12px;
  padding-block: 10px;
  overflow-wrap: anywhere;
}
.archive-group li + li { border-top: 1px solid var(--ds-color-border); }
.archive-group time, .archive-series { font-size: var(--ds-text-xs); color: var(--ds-color-muted); }
.archive-series { grid-column: 2; }
.archive-group a { color: var(--ds-color-text); text-decoration: none; font-weight: var(--td-font-weight-medium); }
.archive-group a:hover { color: var(--ds-color-brand-text); }
</style>
