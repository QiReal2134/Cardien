<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { RouterLink } from 'vue-router';
import { api, ApiError } from '@web/api/client';

const series = ref<Array<{
  name: string;
  count: number;
  items: Array<{ id: string; slug?: string | null; title: string; createdAt: string }>;
}>>([]);
const loading = ref(true);
const error = ref('');

onMounted(async () => {
  try {
    const res = await api.listSeries();
    series.value = res.series || [];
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
      <h1>专题合集</h1>
    </header>
    <p v-if="loading" class="state-msg">加载中…</p>
    <p v-else-if="error" class="state-msg text-[var(--ds-color-danger)]">{{ error }}</p>
    <p v-else-if="!series.length" class="state-msg">暂无专题</p>
    <div v-else class="series-grid">
      <section v-for="s in series" :key="s.name" class="series-card">
        <div class="flex items-center justify-between gap-2 mb-3">
          <h2>{{ s.name }}</h2>
          <span class="ds-badge">{{ s.count }} 篇</span>
        </div>
        <ol>
          <li v-for="(item, idx) in s.items" :key="item.id">
            <span class="idx">{{ idx + 1 }}.</span>
            <RouterLink :to="`/post/${item.slug || item.id}`">{{ item.title }}</RouterLink>
          </li>
        </ol>
      </section>
    </div>
  </div>
</template>

<style scoped>
.blog-page { padding: 20px var(--stream-gutter); max-width: 820px; margin-inline: auto; }
.page-head { margin-bottom: 20px; border-bottom: 1px solid var(--ds-color-border); padding-bottom: 12px; }
.page-head h1 { font-size: var(--ds-text-xl); font-weight: 600; }
.state-msg { padding: 40px 12px; text-align: center; color: var(--ds-color-text-3); font-size: var(--ds-text-sm); }
.series-grid { display: grid; gap: 16px; }
.series-card {
  padding: 18px; border: 1px solid var(--ds-color-border);
  border-radius: var(--ds-radius-md); background: var(--ds-color-surface);
}
.series-card h2 { font-size: var(--ds-text-md); font-weight: 600; }
.series-card ol { display: flex; flex-direction: column; gap: 8px; }
.series-card li { display: flex; align-items: baseline; gap: 8px; font-size: var(--ds-text-sm); }
.series-card .idx { font-family: var(--ds-mono); color: var(--ds-color-muted); }
.series-card a { color: var(--ds-color-text); text-decoration: none; }
.series-card a:hover { color: var(--ds-color-brand-text); }
</style>
