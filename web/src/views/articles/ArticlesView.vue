<script setup lang="ts">
import { computed, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { usePostNavigation } from '@web/composables/usePostNavigation';
import { useSiteStore } from '@web/stores/site';
import PostStream from '@web/components/PostStream.vue';
import IconSvg from '@web/components/IconSvg.vue';

const route = useRoute();
const router = useRouter();
const site = useSiteStore();
const { activeBlock, postKind, searchQuery, sortBy, recommendEnabled, selectBlock, clearSearch } = usePostNavigation();
const activeBlockInfo = computed(() => site.blocks.find(b => b.slug === activeBlock.value));
const sortListRef = ref<HTMLElement | null>(null);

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
</script>

<template>
  <PostStream mode="articles" :post-kind="postKind" :sort="sortBy" :block="activeBlock" :query="searchQuery"
    @block="selectBlock" @clear="clearSearch" v-slot="{ total }">
    <h1 v-if="!activeBlock && !searchQuery" class="sr-only">全部帖子</h1>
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
      <div v-if="recommendEnabled" ref="sortListRef" class="sort-tabs ds-segment" role="tablist" aria-label="排序方式"
        @keydown.left.prevent="moveSort" @keydown.right.prevent="moveSort">
        <button type="button" role="tab" value="latest" :aria-selected="sortBy === 'latest'"
          :tabindex="sortBy === 'latest' ? 0 : -1" @click="selectSort('latest')">最新</button>
        <button type="button" role="tab" value="hot" :aria-selected="sortBy === 'hot'"
          :tabindex="sortBy === 'hot' ? 0 : -1" @click="selectSort('hot')">热门</button>
      </div>
      <p v-if="activeBlockInfo?.description && !searchQuery">{{ activeBlockInfo.description }}</p>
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
</style>
