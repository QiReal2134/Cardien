<script setup lang="ts">
import { computed, onUnmounted, ref, watch } from 'vue';
import { RouterLink, useRoute } from 'vue-router';
import { api, ApiError, type PostItem, type TagItem } from '@web/api/client';
import { displayAuthorName, formatRelativeTime } from '@web/utils/format';
import { extractPlainExcerpt } from '@web/utils/text';

const PAGE_LIMIT = 50;

const route = useRoute();
const activeSlug = computed(() => (typeof route.params.slug === 'string' ? route.params.slug.trim().toLowerCase() : ''));

const tags = ref<TagItem[]>([]);
const posts = ref<PostItem[]>([]);
const loading = ref(true);
const loadingMore = ref(false);
const hasMore = ref(false);
const nextOffset = ref<number | null>(null);
const error = ref('');
const moreError = ref('');

let loadSeq = 0;
let isUnmounted = false;

function appendUniquePosts(prev: PostItem[], incoming: PostItem[]): PostItem[] {
  const seen = new Set(prev.map((p) => p.id));
  const next = [...prev];
  for (const p of incoming) {
    if (!seen.has(p.id)) {
      seen.add(p.id);
      next.push(p);
    }
  }
  return next;
}

async function load() {
  const slug = activeSlug.value;
  const seq = ++loadSeq;
  loading.value = true;
  loadingMore.value = false;
  error.value = '';
  moreError.value = '';
  hasMore.value = false;
  nextOffset.value = null;
  try {
    const [tagRes, postRes] = await Promise.all([
      api.listTags(),
      slug ? api.listPosts({ tag: slug, limit: PAGE_LIMIT, offset: 0 }) : Promise.resolve(null),
    ]);
    if (isUnmounted || seq !== loadSeq) return;
    tags.value = tagRes.tags || [];
    if (postRes) {
      const fetched = postRes.items || postRes.posts || [];
      posts.value = fetched;
      nextOffset.value = postRes.nextOffset ?? null;
      hasMore.value = Boolean(postRes.hasMore && postRes.nextOffset != null && fetched.length > 0);
    } else {
      posts.value = [];
    }
  } catch (err) {
    if (isUnmounted || seq !== loadSeq) return;
    error.value = err instanceof ApiError ? err.message : '加载失败';
  } finally {
    if (!isUnmounted && seq === loadSeq) {
      loading.value = false;
    }
  }
}

async function loadMore() {
  const slug = activeSlug.value;
  if (!slug || loading.value || loadingMore.value || !hasMore.value) return;
  const seq = loadSeq;
  loadingMore.value = true;
  moreError.value = '';
  try {
    const offset = nextOffset.value ?? posts.value.length;
    const postRes = await api.listPosts({ tag: slug, limit: PAGE_LIMIT, offset });
    if (isUnmounted || seq !== loadSeq) return;
    const fetched = postRes.items || postRes.posts || [];
    const merged = appendUniquePosts(posts.value, fetched);
    const added = merged.length - posts.value.length;
    posts.value = merged;
    nextOffset.value = postRes.nextOffset ?? null;
    hasMore.value = Boolean(postRes.hasMore && postRes.nextOffset != null && fetched.length > 0 && added > 0);
  } catch (err) {
    if (isUnmounted || seq !== loadSeq) return;
    moreError.value = err instanceof ApiError ? err.message : '加载失败';
  } finally {
    if (!isUnmounted && seq === loadSeq) {
      loadingMore.value = false;
    }
  }
}

watch(activeSlug, () => { void load(); }, { immediate: true });
onUnmounted(() => {
  isUnmounted = true;
  ++loadSeq;
});
</script>

<template>
  <div class="blog-page ds-mobile-flat">
    <header class="page-head">
      <div class="flex items-center justify-between gap-3">
        <h1>{{ activeSlug ? `#${tags.find(t => t.slug === activeSlug)?.name || activeSlug}` : '标签' }}</h1>
        <RouterLink v-if="activeSlug" to="/tags" class="ds-btn ds-btn--ghost ds-btn--sm">全部标签</RouterLink>
      </div>
    </header>

    <p v-if="loading" class="state-msg">加载中…</p>
    <div v-else-if="error" class="state-msg flex flex-col items-center gap-3">
      <p role="alert" class="text-[var(--ds-color-danger)]">{{ error }}</p>
      <button type="button" class="ds-btn ds-btn--sm" @click="load">重试</button>
    </div>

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
            <span>{{ displayAuthorName(p) }}</span>
            <span>{{ formatRelativeTime(p.publishedAt || p.createdAt) }}</span>
          </div>
        </RouterLink>
        <div v-if="hasMore" class="py-4 text-center flex flex-col items-center gap-2">
          <p v-if="moreError" role="alert" class="text-sm text-[var(--ds-color-danger)]">{{ moreError }}</p>
          <button type="button" class="ds-btn ds-btn--soft ds-btn--sm" :disabled="loadingMore" @click="loadMore">
            {{ loadingMore ? '加载中…' : moreError ? '重试' : '加载更多' }}
          </button>
        </div>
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
  padding: 6px 12px; border-radius: var(--ds-radius-control);
  min-height: var(--ds-control-md); background: var(--ds-color-surface-soft); overflow-wrap: anywhere;
  font-size: var(--ds-text-sm); text-decoration: none; color: var(--ds-color-text);
}
.tag-chip:hover { background: var(--ds-color-brand-soft); color: var(--ds-color-brand-strong); }
@media (width < 48rem) { .tag-chip { min-height: var(--ds-control-touch); } }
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
