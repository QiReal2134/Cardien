<script setup lang="ts">
import { RouterLink } from 'vue-router';
import { api } from '@web/api/client';
import { useBlogGroups } from '@web/composables/useBlogGroups';

const { groups: series, loading, error, cursor, load } = useBlogGroups(
  api.listSeries, page => page.series, group => group.name,
);
</script>

<template>
  <div class="blog-page ds-mobile-flat">
    <header class="page-head">
      <h1>专题合集</h1>
    </header>
    <p v-if="!loading && !error && !series.length" class="state-msg">暂无专题</p>
    <div v-else class="series-grid">
      <section v-for="s in series" :key="s.name" class="series-card">
        <div class="flex items-center justify-between gap-2 mb-3">
          <h2>{{ s.name }}</h2>
          <span class="ds-badge">{{ s.count }} 篇</span>
        </div>
        <ol>
          <li v-for="(item, idx) in s.items" :key="item.id">
            <span class="idx">{{ idx + 1 }}.</span>
            <RouterLink :to="`/post/${item.slug || item.id}`"><span class="text-xs text-[var(--ds-color-text-3)] mr-2">{{ item.postKind === 'moment' ? '说说' : '长文' }}</span>{{ item.title }}</RouterLink>
          </li>
        </ol>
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
.page-head { margin-bottom: 24px; }
.page-head h1 { font-size: var(--ds-text-xl); font-weight: 600; }
.state-msg { padding: 40px 12px; text-align: center; color: var(--ds-color-text-3); font-size: var(--ds-text-sm); }
.series-grid { display: grid; gap: 16px; }
.series-card {
  padding: 18px;
  border-radius: var(--ds-radius-md); background: var(--ds-color-surface-soft);
}
.series-card h2 { font-size: var(--ds-text-lg); font-weight: 600; overflow-wrap: anywhere; }
.series-card ol { display: flex; flex-direction: column; gap: 8px; }
.series-card li { display: flex; align-items: baseline; gap: 8px; font-size: var(--ds-text-sm); }
.series-card .idx { font-variant-numeric: tabular-nums; color: var(--ds-color-muted); }
.series-card a { color: var(--ds-color-text); text-decoration: none; overflow-wrap: anywhere; }
.series-card a:hover { color: var(--ds-color-brand-text); }
</style>
