<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { usePostNavigation } from '@web/composables/usePostNavigation';
import { useSiteStore } from '@web/stores/site';
import PostStream from '@web/components/PostStream.vue';
import FeedTabs from '@web/components/FeedTabs.vue';
import IconSvg from '@web/components/IconSvg.vue';

const route = useRoute();
const router = useRouter();
const site = useSiteStore();
const { activeBlock, searchQuery, sortBy, recommendEnabled, selectBlock, clearSearch } = usePostNavigation();
const activeBlockInfo = computed(() => site.blocks.find(b => b.slug === activeBlock.value));
const sortListRef = ref<HTMLElement | null>(null);
const blockListRef = ref<HTMLElement | null>(null);

function selectSort(value: 'latest' | 'hot') {
  if (value === sortBy.value) return;
  const query = { ...route.query };
  if (value === 'latest') delete query.sort;
  else query.sort = value;
  void router.replace({ path: route.path, query });
}

function moveSort() {
  if (!recommendEnabled.value) return;
  const next = sortBy.value === 'latest' ? 'hot' : 'latest';
  selectSort(next);
  sortListRef.value?.querySelector<HTMLButtonElement>(`button[value="${next}"]`)?.focus();
}

// Only move the horizontal strip. scrollIntoView would also move the document.
function revealBlock() {
  const strip = blockListRef.value;
  const active = strip?.querySelector<HTMLElement>('[aria-pressed="true"]');
  if (!strip || !active || !strip.clientWidth) return;
  const left = active.offsetLeft;
  const right = left + active.offsetWidth;
  if (left < strip.scrollLeft) strip.scrollLeft = left;
  else if (right > strip.scrollLeft + strip.clientWidth) strip.scrollLeft = right - strip.clientWidth;
}
watch([blockListRef, activeBlock, () => site.blocks], revealBlock, { flush: 'post' });
watch(blockListRef, (el, _, cleanup) => {
  if (!el || typeof ResizeObserver === 'undefined') return;
  const observer = new ResizeObserver(revealBlock);
  observer.observe(el);
  cleanup(() => observer.disconnect());
});
</script>

<template>
  <PostStream mode="articles" :sort="sortBy" :block="activeBlock" :query="searchQuery"
    @block="selectBlock" @clear="clearSearch" v-slot="{ total }">
    <div v-if="!activeBlock && !searchQuery" class="stream-heading feed-heading">
      <h1 class="sr-only">全部帖子</h1>
      <FeedTabs v-if="recommendEnabled" :hot="sortBy === 'hot'" />
      <h2 v-else>最新</h2>
    </div>
    <div v-else class="stream-heading article-heading">
      <div class="min-w-0">
        <h1 :data-search-heading="searchQuery ? '' : undefined" :tabindex="searchQuery ? -1 : undefined">
          {{ activeBlockInfo?.name || (searchQuery ? '搜索结果' : '全部帖子') }}
          <span v-if="searchQuery" class="sr-only">「{{ searchQuery }}」{{ activeBlockInfo ? '搜索结果' : '' }}</span>
          <span v-if="searchQuery && total != null" class="stream-total">{{ total }} 条</span>
        </h1>
        <button v-if="searchQuery" type="button" class="stream-query" :aria-label="`${searchQuery}，清除搜索`" @click="clearSearch">
          <IconSvg name="search" :size="15" /><span class="truncate">{{ searchQuery }}</span>
          <IconSvg name="x" :size="15" />
        </button>
      </div>
      <div v-if="recommendEnabled" ref="sortListRef" class="sort-tabs" role="tablist" aria-label="排序方式"
        @keydown.left.prevent="moveSort" @keydown.right.prevent="moveSort">
        <button type="button" role="tab" value="hot" :aria-selected="sortBy === 'hot'"
          :tabindex="sortBy === 'hot' ? 0 : -1" @click="selectSort('hot')">热门</button>
        <button type="button" role="tab" value="latest" :aria-selected="sortBy === 'latest'"
          :tabindex="sortBy === 'latest' ? 0 : -1" @click="selectSort('latest')">最新</button>
      </div>
      <p v-if="activeBlockInfo?.description && !searchQuery">{{ activeBlockInfo.description }}</p>
    </div>
    <div v-if="site.blocks.length" class="xl:hidden">
      <div ref="blockListRef" role="group" aria-label="板块筛选" class="board-strip no-scrollbar">
        <button type="button" :aria-pressed="!activeBlock" @click="selectBlock('')">全部</button>
        <button v-for="b in site.blocks" :key="b.id" type="button" :aria-pressed="activeBlock === b.slug"
          :title="b.name" @click="selectBlock(b.slug)">
          <IconSvg v-if="b.isPrivate" name="lock" :size="13" />
          <span class="truncate">{{ b.name }}</span>
        </button>
      </div>
    </div>
  </PostStream>
</template>

<style scoped>
.article-heading {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  row-gap: 0;
  padding-block: 6px;
  overflow-wrap: anywhere;
}
.article-heading p {
  grid-column: 1 / -1;
  margin-block: 0 6px;
  font-size: var(--ds-text-sm);
  color: var(--ds-color-text-3);
}
@media (max-width: 767px) {
  .article-heading p { display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
}
.article-heading .stream-query { margin-block: 0 -7px; }
.sort-tabs, .board-strip { display: flex; align-items: center; }
.sort-tabs { flex: none; margin-right: -6px; gap: 4px; }
.board-strip {
  position: relative;
  gap: 16px;
  margin-inline: var(--stream-gutter);
  overflow-x: auto;
  border-bottom: 1px solid var(--ds-color-border);
}
.sort-tabs button, .board-strip button {
  position: relative;
  display: inline-flex;
  gap: 4px;
  justify-content: center;
  align-items: center;
  min-height: 44px;
  min-width: 44px;
  flex: none;
  font-size: var(--ds-text-sm);
  white-space: nowrap;
  cursor: pointer;
  color: var(--ds-color-text-3);
}
.board-strip button { max-width: min(70%, 18em); }
.board-strip button:focus-visible { outline-offset: -3px; }
.sort-tabs button:hover, .board-strip button:hover { color: var(--ds-color-text); }
[aria-selected="true"], [aria-pressed="true"] { font-weight: 600; }
.sort-tabs button[aria-selected="true"], .board-strip button[aria-pressed="true"] {
  color: var(--ds-color-brand-text);
}
.sort-tabs button[aria-selected="true"]::after,
.board-strip button[aria-pressed="true"]::after {
  content: '';
  position: absolute;
  inset: auto 0 0;
  height: 2px;
  background: var(--ds-color-indicator);
}
</style>
