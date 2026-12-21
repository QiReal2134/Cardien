<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { RouterLink, useRoute } from 'vue-router';
import { api, ApiError, type PostItem, type TagItem } from '@web/api/client';
import { formatRelativeTime } from '@web/utils/format';
import { extractPlainExcerpt } from '@web/utils/text';

const route = useRoute();
const activeSlug = computed(() => (typeof route.params.slug === 'string' ? route.params.slug.trim().toLowerCase() : ''));

const tags = ref<TagItem[]>([]);
const posts = ref<PostItem[]>([]);
const loading = ref(true);
const error = ref('');

async function load() {
  loading.value = true;
  error.value = '';
  try {
    const tagRes = await api.listTags();
    tags.value = tagRes.tags || [];
    if (activeSlug.value) {
      const postRes = await api.listPosts({ tag: activeSlug.value, limit: 50 });
      posts.value = postRes.items || [];
    } else {
      posts.value = [];
    }
  } catch (err) {
    error.value = err instanceof ApiError ? err.message : '加载失败';
  } finally {
    loading.value = false;
  }
}

onMounted(load);
watch(activeSlug, load);
</script>

<template>
  <div class="blog-page ds-mobile-flat">
    <header class="page-head">
      <div class="flex items-center justify-between gap-3">
        <h1>{{ activeSlug ? `#${tags.find(t => t.slug === activeSlug)?.name || activeSlug}` : '标签' }}</h1>
        <RouterLink v-if="activeSlug" to="/tags" class="ds-btn ds-btn--sm">全部标签</RouterLink>
      </div>
    </header>

    <p v-if="loading" class="state-msg">加载中…</p>
    <p v-else-if="error" class="state-msg text-[var(--ds-color-danger)]">{{ error }}</p>

    <template v-else>
      <div v-if="!activeSlug" class="tag-cloud">
        <p v-if="!tags.length" class="state-msg">暂无标签</p>
        <RouterLink
          v-for="t in tags"
          :key="t.id"
          :to="`/tags/${encodeURIComponent(t.slug)}`"
          class="tag-chip"
        >
          <span class="tag-dot" :style="{ background: t.color }" />
          <span>{{ t.name }}</span>
          <span class="tag-count">{{ t.postCount ?? 0 }}</span>
        </RouterLink>
      </div>

      <div v-else class="post-list">
        <p v-if="!posts.length" class="state-msg">该标签下暂无公开内容</p>
        <RouterLink
          v-for="p in posts"
          :key="p.id"
          :to="`/post/${p.slug || p.id}`"
          class="post-row"
        >
          <div class="post-title">{{ p.title || '无标题' }}</div>
          <p class="post-excerpt">{{ extractPlainExcerpt(p.content, 120) }}</p>
          <div class="post-meta">
            <span>{{ p.authorName || '匿名用户' }}</span>
            <span>{{ formatRelativeTime(p.publishedAt || p.createdAt) }}</span>
          </div>
        </RouterLink>
      </div>
    </template>
  </div>
</template>

<style scoped>
.blog-page { padding: 20px var(--stream-gutter); max-width: 820px; margin-inline: auto; }
.page-head { margin-bottom: 20px; border-bottom: 1px solid var(--ds-color-border); padding-bottom: 12px; }
.page-head h1 { font-size: var(--ds-text-xl); font-weight: 600; }
.state-msg { padding: 40px 12px; text-align: center; color: var(--ds-color-text-3); font-size: var(--ds-text-sm); }
.tag-cloud { display: flex; flex-wrap: wrap; gap: 10px; }
.tag-chip {
  display: inline-flex; align-items: center; gap: 8px;
  padding: 8px 14px; border-radius: var(--ds-radius-pill);
  border: 1px solid var(--ds-color-border); background: var(--ds-color-surface);
  font-size: var(--ds-text-sm); text-decoration: none; color: var(--ds-color-text);
}
.tag-chip:hover { border-color: var(--ds-color-brand); color: var(--ds-color-brand-text); }
.tag-dot { width: 8px; height: 8px; border-radius: 50%; }
.tag-count { font-size: var(--ds-text-xs); color: var(--ds-color-text-3); font-variant-numeric: tabular-nums; }
.post-list { display: flex; flex-direction: column; }
.post-row {
  padding: 16px 4px; border-bottom: 1px solid var(--ds-color-border);
  text-decoration: none; color: inherit; display: flex; flex-direction: column; gap: 6px;
}
.post-row:hover .post-title { color: var(--ds-color-brand-text); }
.post-title { font-size: var(--ds-text-md); font-weight: 600; }
.post-excerpt { font-size: var(--ds-text-sm); color: var(--ds-color-text-3); }
.post-meta { display: flex; gap: 12px; font-size: var(--ds-text-xs); color: var(--ds-color-muted); }
</style>
