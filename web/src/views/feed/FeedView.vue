<script setup lang="ts">
import { watch } from 'vue';
import { RouterLink } from 'vue-router';
import { useAuthStore } from '@web/stores/auth';
import { useSiteStore } from '@web/stores/site';
import { usePostNavigation } from '@web/composables/usePostNavigation';
import PostStream from '@web/components/PostStream.vue';
import IconSvg from '@web/components/IconSvg.vue';
import { PlayLinks } from '@web/installed';

const props = withDefaults(defineProps<{ mode?: 'feed' | 'boards' | 'saved' }>(), { mode: 'feed' });
const auth = useAuthStore();
const site = useSiteStore();
const { activeBlock, postKind, searchQuery, sortBy, articles, selectBlock, clearSearch } = usePostNavigation();

watch([() => props.mode, () => site.loading], ([mode, booting]) => {
  if (mode === 'boards' && !booting) void site.refreshBlocks();
}, { immediate: true });
</script>

<template>
  <div v-if="mode === 'boards'" class="board-directory ds-mobile-flat stream-surface">
    <header class="stream-heading">
      <h1>板块</h1>
      <PlayLinks />
    </header>
    <div v-if="site.blocksError" class="ds-state" role="alert">
      <p class="text-[var(--ds-color-danger)]">{{ site.blocksError }}</p>
      <button type="button" class="ds-btn ds-btn--sm" @click="site.refreshBlocks(true)">
        <IconSvg name="refresh" :size="14" /> 重试
      </button>
    </div>
    <p v-if="(site.loading || site.blocksLoading) && !site.blocks.length" role="status" class="ds-state">加载中…</p>
    <p v-else-if="!site.blocks.length && !site.blocksError" role="status" class="ds-state">暂无板块</p>
    <nav v-if="site.blocks.length" class="board-grid" aria-label="板块目录">
      <RouterLink to="/articles" class="board-link board-all">
        <IconSvg name="article" :size="19" />
        全部帖子 <IconSvg name="chevron-right" :size="16" class="ml-auto" />
      </RouterLink>
      <RouterLink v-for="b in site.blocks" :key="b.id" :to="articles(b.slug)" class="board-link">
        <span class="board-symbol" aria-hidden="true">
          <IconSvg v-if="b.isPrivate" name="lock" :size="18" />
          <template v-else>#</template>
        </span>
        <span class="min-w-0 flex-1">
          <span class="flex items-center gap-2 flex-wrap">
            <strong class="font-semibold">{{ b.name }}</strong>
            <span v-if="b.isPrivate" class="ds-badge">私密</span>
            <span v-if="b.isAnonymous" class="ds-badge">匿名</span>
          </span>
          <span v-if="b.description" class="board-description">{{ b.description }}</span>
        </span>
        <span v-if="b.postCount != null" class="board-count">{{ b.postCount }} 帖</span>
        <IconSvg name="chevron-right" :size="15" />
      </RouterLink>
    </nav>
  </div>
  <div v-else-if="mode === 'saved' && !auth.isLoggedIn" class="ds-mobile-flat ds-state">
    <IconSvg name="bookmark" :size="26" />
    <h1 class="text-base font-semibold text-[var(--ds-color-text)]">收藏</h1>
    <p v-if="site.loading" role="status">加载中…</p>
    <button v-else type="button" class="ds-btn ds-btn--primary" @click="auth.openAuthModal('login')">登录</button>
  </div>
  <PostStream v-else :mode="mode" :post-kind="postKind" :sort="sortBy" :block="activeBlock" :query="searchQuery"
    @block="selectBlock" @clear="clearSearch" v-slot="{ total }">
    <h1 v-if="mode === 'feed'" class="sr-only">{{ site.config.siteName }}</h1>
    <div class="feed-heading" :class="searchQuery || mode === 'saved' ? 'stream-heading' : 'feed-tools'">
      <h1 v-if="mode === 'saved'">收藏</h1>
      <h2 v-else-if="searchQuery" data-search-heading tabindex="-1">搜索结果<span class="sr-only">「{{ searchQuery }}」</span>
        <span v-if="total != null" class="stream-total">{{ total }} 条</span>
      </h2>
      <button v-if="searchQuery" type="button" class="stream-query" :aria-label="`${searchQuery}，清除搜索`" @click="clearSearch">
        <span class="truncate">{{ searchQuery }}</span><IconSvg name="x" :size="16" />
      </button>
      <PlayLinks v-else-if="mode === 'feed'" />
    </div>
  </PostStream>
</template>

<style scoped>
.feed-tools { display: flex; align-items: center; padding-inline: var(--stream-gutter); }
.feed-heading h2 { flex: none; }
.feed-heading .stream-query { justify-content: flex-end; }
.board-grid {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  margin-inline: var(--stream-gutter);
  gap: 10px 16px;
}
.board-link {
  display: flex;
  gap: 12px;
  align-items: center;
  min-width: 0;
  border-radius: var(--ds-radius-md);
  background: var(--ds-color-surface-soft);
  padding: 18px 14px;
  font-size: var(--ds-text-md);
  text-decoration: none;
  overflow-wrap: anywhere;
}
.board-link:hover, .board-link:focus-visible { background: var(--ds-color-brand-soft); color: var(--ds-color-brand-strong); }
.board-link > svg, .board-description, .board-count { color: var(--ds-color-text-3); }
.board-link > svg, .board-count { flex-shrink: 0; }
.board-all { grid-column: 1 / -1; padding-block: 16px; font-weight: 500; color: var(--ds-color-brand-strong); background: var(--ds-color-brand-soft); }
.board-all:hover { background: var(--ds-color-field-hover); }
.board-all > svg:first-child { width: 36px; color: var(--ds-color-brand-text); }
.board-symbol {
  display: grid;
  place-items: center;
  width: 36px;
  height: 36px;
  flex: none;
  background: var(--ds-color-brand-soft);
  color: var(--ds-color-brand-text);
  border-radius: var(--ds-radius-md);
  font: var(--td-font-weight-semibold) var(--ds-text-lg)/1 var(--ds-font);
}
.board-description { display: block; margin-top: 3px; font-size: var(--ds-text-sm); }
.board-count { font-size: var(--ds-text-xs); font-variant-numeric: tabular-nums; }
@media (min-width: 48rem) {
  .board-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); padding-bottom: 20px; }
}
</style>
