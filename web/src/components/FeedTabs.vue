<script setup lang="ts">
import { ref, watch } from 'vue';
import { RouterLink, useRoute } from 'vue-router';
import { POST_KIND_LABELS, type PostKind } from '@shared/post-kind';
import { usePostNavigation } from '@web/composables/usePostNavigation';
import { useSiteStore } from '@web/stores/site';
import IconSvg from './IconSvg.vue';

defineProps<{ showSort: boolean; saved: boolean }>();
const emit = defineEmits<{ height: [pixels: number] }>();
const site = useSiteStore();
const { postKind, activeBlock, recommendEnabled, sortBy, selectBlock } = usePostNavigation();
const filters = ref<HTMLElement | null>(null);
const blockListRef = ref<HTMLElement | null>(null);
const route = useRoute();

function tab(hot: boolean) {
  const query = { ...route.query };
  if (hot) query.sort = 'hot';
  else delete query.sort;
  return { path: route.path, query };
}
function byKind(kind?: PostKind) {
  const query = { ...route.query };
  if (kind) query.postKind = kind;
  else delete query.postKind;
  return { path: route.path, query };
}

// Only move the horizontal strip. scrollIntoView would also move the document.
function revealBlock() {
  const strip = blockListRef.value;
  const active = strip?.querySelector<HTMLElement>('[aria-pressed="true"]');
  if (!strip || !active || !strip.clientWidth) return;
  const left = active.offsetLeft - 8;
  const right = left + active.offsetWidth + 16;
  if (left < strip.scrollLeft) strip.scrollLeft = left;
  else if (right > strip.scrollLeft + strip.clientWidth) strip.scrollLeft = right - strip.clientWidth;
}
watch([blockListRef, activeBlock, () => site.blocks], revealBlock, { flush: 'post' });
watch([filters, blockListRef], ([el, strip], _, cleanup) => {
  if (!el || typeof ResizeObserver === 'undefined') return;
  const observer = new ResizeObserver(() => {
    emit('height', el.offsetHeight);
    revealBlock();
  });
  observer.observe(el);
  if (strip) observer.observe(strip);
  cleanup(() => observer.disconnect());
}, { flush: 'post' });
</script>

<template>
  <div ref="filters" class="wall-filters">
    <div class="wall-bar">
      <nav class="wall-kinds" aria-label="动态类型">
        <RouterLink :to="byKind()" :aria-current="!postKind ? 'page' : 'false'">全部</RouterLink>
        <RouterLink v-for="(label, kind) in POST_KIND_LABELS" :key="kind" :to="byKind(kind)"
          :aria-current="postKind === kind ? 'page' : 'false'">{{ label }}</RouterLink>
      </nav>
      <nav v-if="showSort && recommendEnabled" class="feed-tabs ds-segment" aria-label="帖子排序">
        <RouterLink :to="tab(false)" :aria-current="sortBy !== 'hot' ? 'page' : 'false'">最新</RouterLink>
        <RouterLink :to="tab(true)" :aria-current="sortBy === 'hot' ? 'page' : 'false'">热门</RouterLink>
      </nav>
      <RouterLink v-else-if="!saved && showSort" class="write-link"
        :to="{ path: '/compose', query: { block: activeBlock || undefined, postKind: postKind || 'article' } }">
        <IconSvg :name="postKind === 'moment' ? 'comment' : 'pen'" :size="16" />
        {{ postKind === 'moment' ? '发说说' : '写长文' }}
      </RouterLink>
    </div>
    <div v-if="!saved && site.blocks.length" class="xl:hidden">
      <div ref="blockListRef" role="group" aria-label="板块筛选" class="board-strip no-scrollbar">
        <button type="button" :aria-pressed="!activeBlock" @click="selectBlock('')">全部板块</button>
        <button v-for="b in site.blocks" :key="b.id" type="button" :aria-pressed="activeBlock === b.slug"
          :title="b.name" @click="selectBlock(b.slug)">
          <IconSvg v-if="b.isPrivate" name="lock" :size="13" />
          <span class="truncate">{{ b.name }}</span>
        </button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.wall-filters {
  position: sticky;
  top: var(--ds-topbar);
  z-index: 12;
  background: var(--ds-color-surface);
}
.wall-bar, .wall-kinds, .wall-kinds a, .write-link { display: flex; align-items: center; }
.wall-bar {
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 0 var(--ds-space-2);
  padding: var(--ds-space-2) var(--stream-gutter);
}
.wall-kinds { gap: var(--ds-space-3); margin-inline-start: -6px; }
.wall-kinds a, .write-link {
  justify-content: center;
  min-height: var(--ds-control-touch);
  min-width: var(--ds-control-touch);
  color: var(--ds-color-text-3);
  text-decoration: none;
  white-space: nowrap;
  transition: color var(--dur-fast) var(--ds-ease);
}
.wall-kinds a { position: relative; font-size: var(--ds-text-md); }
.wall-kinds a:hover { color: var(--ds-color-brand-text); }
.wall-kinds a[aria-current="page"] {
  color: var(--ds-color-brand-strong);
  font-weight: var(--td-font-weight-semibold);
}
.wall-kinds a[aria-current="page"]::after {
  content: '';
  position: absolute;
  inset-block-end: var(--ds-space-1);
  width: 1.25em;
  height: 3px;
  border-radius: var(--ds-radius-pill);
  background: var(--ds-color-indicator);
}
.write-link { gap: 6px; color: var(--ds-color-brand-text); font-weight: var(--td-font-weight-medium); font-size: var(--ds-text-sm); }
.write-link:hover { color: var(--ds-color-brand-strong); }
.feed-tabs { flex: none; }
@media (width < 48rem) {
  .wall-bar { padding: var(--ds-space-1) calc(var(--ds-space-3) + var(--stream-gutter)) 0; }
  .wall-kinds { gap: var(--ds-space-2); }
}
@media (max-width: 374px) {
  .wall-kinds { gap: 2px; }
  .feed-tabs a { padding-inline: 6px; }
}
.board-strip {
  display: flex;
  align-items: center;
  position: relative;
  gap: 4px;
  padding-inline: calc(var(--stream-gutter) - 10px);
  padding-bottom: var(--ds-space-1);
  overflow-x: auto;
  overscroll-behavior-inline: contain;
  background: var(--ds-color-surface);
}
@media (width < 48rem) {
  .board-strip { padding-inline: calc(var(--ds-space-3) + var(--stream-gutter) - 10px); }
}
.board-strip button {
  position: relative;
  isolation: isolate;
  display: inline-flex;
  gap: 4px;
  padding-inline: 10px;
  justify-content: center;
  align-items: center;
  min-height: var(--ds-control-touch);
  min-width: var(--ds-control-touch);
  flex: none;
  font-size: var(--ds-text-sm);
  white-space: nowrap;
  cursor: pointer;
  color: var(--ds-color-text-3);
}
.board-strip button { max-width: min(70%, 18em); }
.board-strip button:focus-visible { outline-offset: -3px; }
.board-strip button:hover { color: var(--ds-color-brand-text); }
.board-strip button[aria-pressed="true"] {
  font-weight: var(--td-font-weight-semibold);
  color: var(--ds-color-brand-strong);
}
.board-strip button[aria-pressed="true"]::after {
  content: '';
  position: absolute;
  inset: 7px 0;
  border-radius: var(--ds-radius-control);
  background: var(--ds-color-brand-soft);
  z-index: -1;
}
@media (forced-colors: active) {
  .wall-kinds a[aria-current="page"], .board-strip button[aria-pressed="true"] {
    text-decoration: underline;
  }
}
</style>
